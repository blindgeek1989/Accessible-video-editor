/* ============================================================
   FFmpegHandler — loads FFmpeg WASM, processes clips, and
   finalises video with burned captions and/or voiceover.
   Exposes a single global: FFmpegHandler
   ============================================================ */

const FFmpegHandler = (function () {
  'use strict';

  const CDN = 'https://cdn.jsdelivr.net/npm';
  const VER = { ffmpeg: '0.12.10', util: '0.12.1', core: '0.12.6' };

  let ffmpeg        = null;
  let fetchFile     = null;
  let toBlobURL     = null;
  let isLoaded      = false;
  let loadPromise   = null;
  let onProgressCallback = null;

  // ── Load ──────────────────────────────────────────────────
  async function load(onStatus) {
    if (isLoaded) return;
    if (loadPromise) return loadPromise;

    loadPromise = (async function () {
      onStatus('Downloading FFmpeg (~25 MB, cached after first load)…');

      const ffmpegMod = await import(`${CDN}/@ffmpeg/ffmpeg@${VER.ffmpeg}/dist/esm/index.js`);
      const utilMod   = await import(`${CDN}/@ffmpeg/util@${VER.util}/dist/esm/index.js`);

      fetchFile = utilMod.fetchFile;
      toBlobURL = utilMod.toBlobURL;
      ffmpeg    = new ffmpegMod.FFmpeg();

      ffmpeg.on('progress', function ({ progress }) {
        if (onProgressCallback) {
          onProgressCallback(Math.min(100, Math.round(progress * 100)));
        }
      });

      onStatus('Initialising FFmpeg core…');
      // classWorkerURL must be a same-origin URL: the browser blocks cross-origin
      // module Workers under COEP even with CORS headers.  The proxy file
      // (js/ffmpeg-worker.js) re-exports the CDN worker, which retains its own
      // import.meta.url so its relative sibling imports resolve correctly.
      // coreURL / wasmURL are still fetched via toBlobURL so the worker can
      // dynamic-import and load them without any COEP restrictions.
      const coreBase       = `${CDN}/@ffmpeg/core@${VER.core}/dist/umd`;
      const classWorkerURL = new URL('./js/ffmpeg-worker.js', document.baseURI).href;
      const coreURL        = await toBlobURL(`${coreBase}/ffmpeg-core.js`,   'text/javascript');
      const wasmURL        = await toBlobURL(`${coreBase}/ffmpeg-core.wasm`, 'application/wasm');
      await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });

      isLoaded = true;
      onStatus('FFmpeg ready.');
    })();

    return loadPromise;
  }

  // ── Fade helpers ──────────────────────────────────────────

  function buildFadeFilters(fadeIn, fadeOut) {
    const vParts = [];
    const aParts = [];
    if (fadeIn && fadeIn.duration > 0) {
      const st = Math.max(0, fadeIn.startTime).toFixed(3);
      vParts.push(`fade=t=in:st=${st}:d=${fadeIn.duration.toFixed(3)}`);
      aParts.push(`afade=t=in:st=${st}:d=${fadeIn.duration.toFixed(3)}`);
    }
    if (fadeOut && fadeOut.duration > 0) {
      const st = Math.max(0, fadeOut.startTime).toFixed(3);
      vParts.push(`fade=t=out:st=${st}:d=${fadeOut.duration.toFixed(3)}`);
      aParts.push(`afade=t=out:st=${st}:d=${fadeOut.duration.toFixed(3)}`);
    }
    return {
      vf: vParts.length ? vParts.join(',') : null,
      af: aParts.length ? aParts.join(',') : null,
    };
  }

  function appendFadeToComplex(parts, fadeIn, fadeOut, vLabel, aLabel) {
    let v = vLabel, a = aLabel, n = 0;
    if (fadeIn && fadeIn.duration > 0) {
      n++;
      const st = Math.max(0, fadeIn.startTime).toFixed(3);
      const d = fadeIn.duration.toFixed(3);
      parts.push(`[${v}]fade=t=in:st=${st}:d=${d}[fv${n}]`);
      parts.push(`[${a}]afade=t=in:st=${st}:d=${d}[fa${n}]`);
      v = `fv${n}`; a = `fa${n}`;
    }
    if (fadeOut && fadeOut.duration > 0) {
      n++;
      const st = Math.max(0, fadeOut.startTime).toFixed(3);
      const d = fadeOut.duration.toFixed(3);
      parts.push(`[${v}]fade=t=out:st=${st}:d=${d}[fv${n}]`);
      parts.push(`[${a}]afade=t=out:st=${st}:d=${d}[fa${n}]`);
      v = `fv${n}`; a = `fa${n}`;
    }
    return { vLabel: v, aLabel: a };
  }

  function buildClipArgs(inTime, duration, toPortrait, fadeIn, fadeOut) {
    const { vf: fadeVf, af: fadeAf } = buildFadeFilters(fadeIn, fadeOut);
    const args = ['-ss', String(inTime), '-i', 'input.mp4', '-t', String(duration)];

    if (toPortrait) {
      const overlayLabel = fadeVf ? '[vmid]' : '[v]';
      let fc =
        '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,' +
        'crop=1080:1920,boxblur=20:2[bg];' +
        '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];' +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2${overlayLabel}`;
      if (fadeVf) fc += `;[vmid]${fadeVf}[v]`;
      args.push('-filter_complex', fc, '-map', '[v]', '-map', '0:a?');
      if (fadeAf) args.push('-af', fadeAf);
    } else {
      args.push('-map', '0:v', '-map', '0:a?');
      if (fadeVf) args.push('-vf', fadeVf);
      if (fadeAf) args.push('-af', fadeAf);
    }

    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'output.mp4');
    return args;
  }

  function buildDeleteArgs(inTime, outTime, fadeIn, fadeOut) {
    const inT = inTime.toFixed(3);
    const outT = outTime.toFixed(3);
    const parts = [
      `[0:v]trim=end=${inT},setpts=PTS-STARTPTS[delv1]`,
      `[0:v]trim=start=${outT},setpts=PTS-STARTPTS[delv2]`,
      `[delv1][delv2]concat=n=2:v=1:a=0[delvc]`,
      `[0:a]atrim=end=${inT},asetpts=PTS-STARTPTS[dela1]`,
      `[0:a]atrim=start=${outT},asetpts=PTS-STARTPTS[dela2]`,
      `[dela1][dela2]concat=n=2:v=0:a=1[delac]`,
    ];
    const { vLabel, aLabel } = appendFadeToComplex(parts, fadeIn, fadeOut, 'delvc', 'delac');
    return [
      '-i', 'input.mp4',
      '-filter_complex', parts.join(';'),
      '-map', `[${vLabel}]`, '-map', `[${aLabel}]`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'output.mp4',
    ];
  }

  function buildInsertArgs(clipInTime, clipOutTime, insertSegment, fadeIn, fadeOut) {
    const cIn = clipInTime.toFixed(3);
    const cOut = clipOutTime.toFixed(3);
    const sIn = insertSegment.inTime.toFixed(3);
    const sOut = insertSegment.outTime.toFixed(3);
    const position = insertSegment.position || 'after';
    const parts = [
      `[0:v]trim=start=${cIn}:end=${cOut},setpts=PTS-STARTPTS[clipv]`,
      `[0:a]atrim=start=${cIn}:end=${cOut},asetpts=PTS-STARTPTS[clipa]`,
      `[0:v]trim=start=${sIn}:end=${sOut},setpts=PTS-STARTPTS[storev]`,
      `[0:a]atrim=start=${sIn}:end=${sOut},asetpts=PTS-STARTPTS[storea]`,
    ];
    if (position === 'before') {
      parts.push(`[storev][clipv]concat=n=2:v=1:a=0[cv]`);
      parts.push(`[storea][clipa]concat=n=2:v=0:a=1[ca]`);
    } else {
      parts.push(`[clipv][storev]concat=n=2:v=1:a=0[cv]`);
      parts.push(`[clipa][storea]concat=n=2:v=0:a=1[ca]`);
    }
    const { vLabel, aLabel } = appendFadeToComplex(parts, fadeIn, fadeOut, 'cv', 'ca');
    return [
      '-i', 'input.mp4',
      '-filter_complex', parts.join(';'),
      '-map', `[${vLabel}]`, '-map', `[${aLabel}]`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', 'output.mp4',
    ];
  }

  // ── Drawtext helpers ──────────────────────────────────────

  function escapeDrawtext(text) {
    return text
      .replace(/\\/g, '\\\\')   // backslash first
      .replace(/'/g, '’')  // straight apostrophe → typographic (avoids quote-end)
      .replace(/\n/g, '\\n')    // real newline → drawtext newline escape
      .replace(/%/g,  '%%');    // % is a strftime token in drawtext
  }

  /**
   * Build a chained FFmpeg drawtext filter for all caption segments.
   * Each segment is active only during its time window (enable expression).
   */
  function buildDrawtextFilter(segments, fontSize, position) {
    const fs  = Math.max(12, Math.min(72, Number(fontSize) || 24));
    const pad = Math.round(fs * 1.5);
    const yExpr = position === 'top' ? String(pad) : `h-th-${pad}`;

    return segments
      .filter(function (s) { return s.end > s.start && s.text.length > 0; })
      .map(function (s) {
        return [
          `drawtext=text='${escapeDrawtext(s.text)}'`,
          `fontsize=${fs}`,
          'fontcolor=white@1.0',
          'borderw=2',
          'bordercolor=black@1.0',
          'x=(w-tw)/2',
          `y=${yExpr}`,
          `enable='between(t,${s.start.toFixed(3)},${s.end.toFixed(3)})'`,
        ].join(':');
      })
      .join(',');
  }

  function getVoiceoverExt(mimeType) {
    if (!mimeType)               return 'webm';
    if (mimeType.includes('ogg'))  return 'ogg';
    if (mimeType.includes('mp4'))  return 'mp4';
    if (mimeType.includes('mpeg')) return 'mp3';
    if (mimeType.includes('wav'))  return 'wav';
    return 'webm';
  }

  // ── Process clip (Phase 2) ────────────────────────────────
  /**
   * @param {object}  opts
   * @param {File}    opts.file
   * @param {number}  opts.inTime
   * @param {number}  opts.duration
   * @param {boolean} opts.toPortrait
   * @param {function}opts.onStatus
   * @param {string}  [opts.mode='clip']        'clip' | 'delete'
   * @param {object}  [opts.insertSegment=null] {inTime,outTime,position:'before'|'after'}
   * @param {object}  [opts.fadeIn=null]        {startTime,duration} — output-relative seconds
   * @param {object}  [opts.fadeOut=null]       {startTime,duration} — output-relative seconds
   */
  async function processClip(opts) {
    const {
      file, inTime, duration, toPortrait, onStatus,
      mode = 'clip',
      insertSegment = null,
      fadeIn = null,
      fadeOut = null,
    } = opts;

    const outTime = inTime + duration;

    await load(onStatus);
    onProgressCallback = function (pct) { onStatus(`Processing video: ${pct}%`, pct); };

    onStatus('Reading video file…', null);
    await ffmpeg.writeFile('input.mp4', await fetchFile(file));

    let args;
    let suffix;

    if (mode === 'delete') {
      args   = buildDeleteArgs(inTime, outTime, fadeIn, fadeOut);
      suffix = '_deleted';
    } else if (insertSegment) {
      args   = buildInsertArgs(inTime, outTime, insertSegment, fadeIn, fadeOut);
      suffix = '_inserted';
    } else {
      args   = buildClipArgs(inTime, duration, toPortrait, fadeIn, fadeOut);
      suffix = toPortrait ? '_portrait' : '_clip';
    }

    onStatus('Processing… this may take a minute.', 0);
    await ffmpeg.exec(args);

    onStatus('Finalising…', 99);
    const data = await ffmpeg.readFile('output.mp4');

    try { await ffmpeg.deleteFile('input.mp4');  } catch (_) {}
    try { await ffmpeg.deleteFile('output.mp4'); } catch (_) {}
    onProgressCallback = null;

    const blob     = new Blob([data.buffer], { type: 'video/mp4' });
    const baseName = file.name.replace(/\.[^.]+$/, '');
    return { url: URL.createObjectURL(blob), filename: `${baseName}${suffix}.mp4` };
  }

  // ── Finalise (Phase 4) ────────────────────────────────────
  /**
   * @param {object}  opts
   * @param {string}  opts.clipUrl          - blob URL from Phase 2
   * @param {string}  opts.clipFilename     - filename from Phase 2 (for naming output)
   * @param {boolean} opts.burnCaptions     - burn drawtext captions into video
   * @param {Array}   opts.segments         - [{start,end,text}]
   * @param {number}  opts.fontSize         - caption font size in px
   * @param {string}  opts.captionPosition  - 'bottom' | 'top'
   * @param {Blob}    opts.voiceoverBlob    - recorded or uploaded audio blob (or null)
   * @param {string}  opts.voiceoverMimeType
   * @param {string}  opts.audioMode        - 'replace' | 'mix'
   * @param {function}opts.onStatus         - (message, pct?) callback
   */
  async function finalise(opts) {
    const {
      clipUrl, clipFilename,
      burnCaptions, segments, fontSize, captionPosition,
      voiceoverBlob, voiceoverMimeType, audioMode,
      onStatus,
    } = opts;

    await load(onStatus);

    onProgressCallback = function (pct) { onStatus(`Processing: ${pct}%`, pct); };

    const hasCaptions  = burnCaptions && segments && segments.length > 0;
    const hasVoiceover = !!voiceoverBlob;

    onStatus('Preparing files…', null);
    await ffmpeg.writeFile('fin_clip.mp4', await fetchFile(clipUrl));

    let voFilename = null;
    if (hasVoiceover) {
      voFilename = `voiceover.${getVoiceoverExt(voiceoverMimeType)}`;
      await ffmpeg.writeFile(voFilename, await fetchFile(voiceoverBlob));
    }

    // ── Build FFmpeg args ─────────────────────────────────
    const args = ['-i', 'fin_clip.mp4'];
    if (hasVoiceover) args.push('-i', voFilename);

    if (hasCaptions && hasVoiceover) {
      const dt = buildDrawtextFilter(segments, fontSize, captionPosition);
      if (audioMode === 'replace') {
        args.push('-filter_complex', `[0:v]${dt}[v]`);
        args.push('-map', '[v]', '-map', '1:a');
      } else {
        args.push(
          '-filter_complex',
          `[0:v]${dt}[v];[0:a][1:a]amix=inputs=2:duration=first:normalize=0[a]`
        );
        args.push('-map', '[v]', '-map', '[a]');
      }
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k');

    } else if (hasCaptions) {
      const dt = buildDrawtextFilter(segments, fontSize, captionPosition);
      args.push('-vf', dt);
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'copy');

    } else if (hasVoiceover) {
      if (audioMode === 'replace') {
        args.push('-map', '0:v', '-map', '1:a');
        args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k');
      } else {
        args.push('-filter_complex', '[0:a][1:a]amix=inputs=2:duration=first:normalize=0[a]');
        args.push('-map', '0:v', '-map', '[a]');
        args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k');
      }

    } else {
      // Nothing selected — re-mux with faststart
      args.push('-map', '0', '-c', 'copy');
    }

    args.push('-movflags', '+faststart', 'fin_output.mp4');

    onStatus('Creating final video… this may take a minute.', 0);
    await ffmpeg.exec(args);

    onStatus('Finalising…', 99);
    const data = await ffmpeg.readFile('fin_output.mp4');

    try { await ffmpeg.deleteFile('fin_clip.mp4');   } catch (_) {}
    try { await ffmpeg.deleteFile('fin_output.mp4'); } catch (_) {}
    if (voFilename) { try { await ffmpeg.deleteFile(voFilename); } catch (_) {} }
    onProgressCallback = null;

    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    const base = clipFilename.replace(/\.[^.]+$/, '').replace(/_(clip|portrait)$/, '');
    let suffix = '';
    if (hasCaptions && hasVoiceover) suffix = '_final';
    else if (hasCaptions)            suffix = '_captioned';
    else if (hasVoiceover)           suffix = '_voiced';

    return { url: URL.createObjectURL(blob), filename: `${base}${suffix}.mp4` };
  }

  return { load, processClip, finalise };
})();
