// 会中/通话录制与路演材料包导出（浏览器端实时混音 + 可选录屏 + 自带播放器的单文件 HTML 复盘卡）
import { locale, t } from './i18n.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function pickMime(withVideo) {
  const candidates = withVideo
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error || new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 12000);
}

function buildMarkdown(snap) {
  const zh = snap.lang !== 'en';
  const out = [];
  out.push(`# ${snap.title}`);
  out.push(`- ${zh ? '时间' : 'Recorded'}: ${snap.recordedAt}`);
  if (snap.duration) out.push(`- ${zh ? '录制时长' : 'Duration'}: ${snap.duration}`);
  if (snap.agentName) out.push(`- ${zh ? '生成角色' : 'Agent'}: ${snap.agentName}${snap.agentRole ? ' · ' + snap.agentRole : ''}`);
  out.push('');
  if (snap.solutionRows?.length) {
    out.push(`## ${zh ? '一、方案与需求要点' : '1. Solution & Brief'}`);
    for (const [k, v] of snap.solutionRows) out.push(`- **${k}**：${v}`);
    out.push('');
  }
  if (snap.diffs?.length) {
    out.push(`## ${zh ? '二、会中迭代修改对照' : '2. In-Call Revision Diffs'}`);
    for (const d of snap.diffs) out.push(`- **${d.label}**：~~${d.before || (zh ? '空' : 'empty')}~~ → **${d.after || (zh ? '已清空' : 'cleared')}**`);
    out.push('');
  }
  out.push(`## ${zh ? '三、完整对话实录' : '3. Full Conversation Transcript'}`);
  if (!snap.lines?.length) {
    out.push(zh ? '（暂无对话字幕）' : '(No transcript captured)');
  } else {
    for (const l of snap.lines) {
      if (l.system) out.push(`\n> ${l.text}\n`);
      else out.push(`- **${l.who}**：${l.text}${l.translated ? `  \n  *${l.translated}*` : ''}`);
    }
  }
  out.push('');
  return out.join('\n');
}

function buildReviewHtml(snap, mediaDataUrl, isVideo) {
  const zh = snap.lang !== 'en';
  const mediaTag = !mediaDataUrl
    ? `<p class="empty">${zh ? '本次仅导出了文字实录（未录制音视频轨）。' : 'Transcript-only export (no audio/video recorded).'}</p>`
    : isVideo
      ? `<video controls playsinline src="${mediaDataUrl}"></video>`
      : `<audio controls src="${mediaDataUrl}"></audio>`;
  const solHtml = snap.solutionRows?.length
    ? `<section class="card"><h2>${zh ? '方案与需求锚点' : 'Shared Brief & Solution Anchor'}</h2><dl>${snap.solutionRows
        .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
        .join('')}</dl></section>`
    : '';
  const diffHtml = snap.diffs?.length
    ? `<section class="card"><h2>${zh ? '同场调整前后对照' : 'In-Meeting Revision Diff'}</h2><dl class="diff">${snap.diffs
        .map((d) => `<dt>${esc(d.label)}</dt><dd><del>${esc(d.before)}</del><ins>${esc(d.after)}</ins></dd>`)
        .join('')}</dl></section>`
    : '';
  const linesHtml = snap.lines?.length
    ? snap.lines
        .map((l) =>
          l.system
            ? `<div class="sys">${esc(l.text)}</div>`
            : `<div class="line ${l.ai ? 'ai' : 'human'}"><span class="who">${esc(l.who)}</span><p>${esc(l.text)}${
                l.translated ? `<small>${esc(l.translated)}</small>` : ''
              }</p></div>`
        )
        .join('')
    : `<p class="empty">${zh ? '暂无字幕记录' : 'No captions recorded'}</p>`;

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(snap.title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#faf3e6 radial-gradient(#e6dbc6 1.2px,transparent 1.3px) 0 0/22px 22px;color:#2b2118;font:16px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif}
main{max-width:820px;margin:0 auto;padding:28px 18px 56px}
header{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px;border-bottom:2px solid #2b2118;padding-bottom:12px;margin-bottom:20px}
header h1{margin:0;font-size:clamp(22px,4vw,30px);font-weight:900}
header span{font-size:13px;color:#6b5d4f;font-weight:600}
.card{background:#fffdf7;border:2px solid #2b2118;border-radius:20px;box-shadow:0 4px 0 #2b2118;padding:18px 20px;margin-bottom:18px}
.card h2{margin:0 0 12px;font-size:18px;font-weight:800}
audio,video{width:100%;display:block;border-radius:12px;margin-top:6px}
video{max-height:460px;background:#141413;border:1.5px solid #2b2118}
dl{margin:0;display:grid;grid-template-columns:130px 1fr;gap:8px 14px;font-size:15px}
dt{color:#6b5d4f;font-weight:700}
dd{margin:0;overflow-wrap:anywhere}
.diff del{color:#9a8b7a;margin-right:8px}
.diff ins{text-decoration:none;background:#dff4e6;padding:1px 6px;border-radius:6px;font-weight:700}
.lines{display:flex;flex-direction:column;gap:10px}
.line{padding:10px 14px;border-radius:16px;border:1.5px solid #2b2118;background:#faf3e6;max-width:88%}
.line.ai{align-self:flex-end;background:#fff6dc}
.line .who{display:block;font-size:12px;font-weight:700;color:#6b5d4f;margin-bottom:2px}
.line p{margin:0;overflow-wrap:anywhere}
.line small{display:block;margin-top:4px;color:#174d74;font-size:14px;font-weight:600}
.sys{text-align:center;font-size:13px;font-weight:700;color:#6b5d4f;padding:4px 0}
.empty{color:#6b5d4f;margin:0}
@media(max-width:600px){dl{grid-template-columns:1fr;gap:2px}dt{margin-top:6px}}
</style>
</head>
<body>
<main>
  <header>
    <h1>${esc(snap.title)}</h1>
    <span>${esc(snap.recordedAt)}${snap.duration ? ' · ' + esc(snap.duration) : ''}</span>
  </header>
  <section class="card">
    <h2>${zh ? (isVideo ? '现场录屏与通话原声' : '现场通话混音回放') : isVideo ? 'Screen & Call Recording' : 'Mixed Call Audio'}</h2>
    ${mediaTag}
  </section>
  ${solHtml}
  ${diffHtml}
  <section class="card">
    <h2>${zh ? '完整分人对话实录' : 'Conversation Transcript'}</h2>
    <div class="lines">${linesHtml}</div>
  </section>
</main>
</body>
</html>`;
}

export function createSessionRecorder({ mount, getRtc, getTracks, excludeUid, getSnapshot }) {
  let ctx = null;
  let dest = null;
  let recorder = null;
  let screenStream = null;
  let syncTimer = null;
  let tickTimer = null;
  let startedAt = 0;
  let lastDuration = '';
  let lastBlob = null;
  let lastIsVideo = false;
  let lastMime = '';
  let lastUrl = '';
  const connected = new Map(); // key -> { media, node }
  const chunks = [];
  const diffsSeen = [];

  mount.innerHTML = `
    <div class="rec-head">
      <strong data-rec="title"></strong>
      <span class="rec-badge" data-rec="state"></span>
    </div>
    <p class="rec-sub" data-rec="hint"></p>
    <div class="rec-actions">
      <button type="button" class="btn pill primary" data-rec="audioBtn"></button>
      <button type="button" class="btn pill" data-rec="screenBtn"></button>
      <button type="button" class="btn pill" data-rec="stopBtn" hidden></button>
      <button type="button" class="btn plain pill" data-rec="notesOnlyBtn"></button>
    </div>
    <div class="rec-result" data-rec="result" hidden>
      <audio controls data-rec="audioPreview" hidden></audio>
      <video controls playsinline data-rec="videoPreview" hidden></video>
      <div class="rec-downloads">
        <button type="button" class="btn pill primary" data-rec="dlPack"></button>
        <button type="button" class="btn pill" data-rec="dlMedia"></button>
        <button type="button" class="btn plain pill" data-rec="dlMd"></button>
      </div>
    </div>
  `;

  const q = (k) => mount.querySelector(`[data-rec="${k}"]`);

  function syncLabels() {
    const active = recorder && recorder.state !== 'inactive';
    q('title').textContent = t('rec.title');
    q('hint').textContent = t('rec.hint');
    q('audioBtn').textContent = t(lastBlob ? 'rec.restartAudio' : 'rec.startAudio');
    q('screenBtn').textContent = t('rec.startScreen');
    q('stopBtn').textContent = t('rec.stop');
    q('notesOnlyBtn').textContent = t('rec.exportNotes');
    q('dlPack').textContent = t('rec.dlPack');
    q('dlMedia').textContent = t(lastIsVideo ? 'rec.dlVideo' : 'rec.dlAudio');
    q('dlMd').textContent = t('rec.dlMd');
    if (!active) {
      q('state').textContent = lastBlob ? `${t('rec.ready')} · ${lastDuration}` : t('rec.idle');
      q('state').className = `rec-badge ${lastBlob ? 'ready' : ''}`;
    }
    q('audioBtn').hidden = active;
    q('screenBtn').hidden = active || !navigator.mediaDevices?.getDisplayMedia;
    q('stopBtn').hidden = !active;
  }

  function syncSources() {
    if (!ctx || !dest) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const want = new Map();
    const rtc = getRtc();
    const micMedia = rtc?.mic?.getMediaStreamTrack?.();
    if (micMedia && micMedia.readyState === 'live') want.set('local', micMedia);
    const tracks = getTracks();
    if (tracks) {
      for (const [uid, tr] of tracks.entries()) {
        if (excludeUid?.(uid)) continue;
        const m = tr?.getMediaStreamTrack?.();
        if (m && m.readyState === 'live') want.set(`remote:${uid}`, m);
      }
    }
    for (const [key, entry] of connected.entries()) {
      if (want.get(key) !== entry.media) {
        try { entry.node.disconnect(); } catch {}
        connected.delete(key);
      }
    }
    for (const [key, media] of want.entries()) {
      if (connected.has(key)) continue;
      try {
        const node = ctx.createMediaStreamSource(new MediaStream([media]));
        node.connect(dest);
        connected.set(key, { media, node });
      } catch {}
    }
  }

  function captureDiffs() {
    const snap = getSnapshot();
    for (const d of snap.currentDiffs || []) {
      const key = `${d.label}|${d.before}|${d.after}`;
      if (!diffsSeen.some((x) => x.key === key)) diffsSeen.push({ ...d, key });
    }
  }

  async function start(withScreen = false) {
    if (recorder && recorder.state !== 'inactive') return;
    if (typeof MediaRecorder === 'undefined') return;
    let display = null;
    if (withScreen) {
      try {
        display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 24 }, audio: false });
      } catch {
        return;
      }
    }
    ctx = new AudioContext();
    await ctx.resume().catch(() => {});
    dest = ctx.createMediaStreamDestination();
    // 保持静音底流，防止无人开口时部分浏览器挂起音轨时间轴
    const osc = ctx.createOscillator();
    const silent = ctx.createGain();
    silent.gain.value = 0.00001;
    osc.connect(silent).connect(dest);
    osc.start();

    syncSources();
    syncTimer = setInterval(() => {
      syncSources();
      captureDiffs();
    }, 450);

    const tracks = [...dest.stream.getAudioTracks()];
    if (display) {
      screenStream = display;
      const vTrack = display.getVideoTracks()[0];
      if (vTrack) {
        tracks.unshift(vTrack);
        vTrack.addEventListener('ended', () => stop(), { once: true });
      }
    }
    const stream = new MediaStream(tracks);
    const mime = pickMime(Boolean(display));
    chunks.length = 0;
    lastIsVideo = Boolean(display);
    lastMime = mime || (display ? 'video/webm' : 'audio/webm');
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    startedAt = Date.now();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onstop = () => {
      clearInterval(syncTimer);
      clearInterval(tickTimer);
      syncTimer = tickTimer = null;
      for (const e of connected.values()) {
        try { e.node.disconnect(); } catch {}
      }
      connected.clear();
      if (screenStream) {
        for (const tr of screenStream.getTracks()) tr.stop();
        screenStream = null;
      }
      ctx?.close().catch(() => {});
      ctx = dest = null;
      lastDuration = fmtDuration((Date.now() - startedAt) / 1000);
      lastBlob = chunks.length ? new Blob(chunks, { type: lastMime }) : null;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = lastBlob ? URL.createObjectURL(lastBlob) : '';
      q('result').hidden = !lastBlob;
      q('audioPreview').hidden = !lastBlob || lastIsVideo;
      q('videoPreview').hidden = !lastBlob || !lastIsVideo;
      if (lastBlob) {
        if (lastIsVideo) q('videoPreview').src = lastUrl;
        else q('audioPreview').src = lastUrl;
      }
      syncLabels();
    };

    recorder.start(1000);
    q('state').className = 'rec-badge live';
    const updateClock = () => {
      const sec = (Date.now() - startedAt) / 1000;
      q('state').textContent = `● ${t('rec.recording')} ${fmtDuration(sec)}`;
    };
    updateClock();
    tickTimer = setInterval(updateClock, 500);
    syncLabels();
  }

  function stop() {
    if (!recorder || recorder.state === 'inactive') return new Promise((r) => r());
    return new Promise((resolve) => {
      recorder.addEventListener('stop', () => resolve(), { once: true });
      try { recorder.stop(); } catch { resolve(); }
    });
  }

  function fullSnapshot() {
    captureDiffs();
    const snap = getSnapshot();
    const mergedDiffs = [...diffsSeen];
    for (const d of snap.currentDiffs || []) {
      const key = `${d.label}|${d.before}|${d.after}`;
      if (!mergedDiffs.some((x) => x.key === key)) mergedDiffs.push({ ...d, key });
    }
    return {
      ...snap,
      lang: locale,
      recordedAt: new Date().toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { hour12: false }),
      duration: lastDuration,
      diffs: mergedDiffs,
    };
  }

  q('audioBtn').onclick = () => start(false);
  q('screenBtn').onclick = () => start(true);
  q('stopBtn').onclick = () => stop();
  q('dlMedia').onclick = () => {
    if (!lastBlob) return;
    const ext = lastMime.includes('mp4') ? 'mp4' : 'webm';
    downloadBlob(lastBlob, `zaowushi-${lastIsVideo ? 'screen' : 'call'}-${stamp()}.${ext}`);
  };
  q('dlMd').onclick = () => {
    const md = buildMarkdown(fullSnapshot());
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `zaowushi-notes-${stamp()}.md`);
  };
  q('notesOnlyBtn').onclick = async () => {
    const snap = fullSnapshot();
    const html = buildReviewHtml(snap, '', false);
    downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `zaowushi-review-${stamp()}.html`);
  };
  q('dlPack').onclick = async () => {
    q('dlPack').disabled = true;
    try {
      const snap = fullSnapshot();
      const dataUrl = lastBlob ? await blobToDataUrl(lastBlob) : '';
      const html = buildReviewHtml(snap, dataUrl, lastIsVideo);
      downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `zaowushi-demo-pack-${stamp()}.html`);
    } finally {
      q('dlPack').disabled = false;
    }
  };

  syncLabels();

  return {
    get active() {
      return Boolean(recorder && recorder.state !== 'inactive');
    },
    get hasRecording() {
      return Boolean(lastBlob);
    },
    startAudio: () => start(false),
    stop,
    syncLabels,
    captureDiffs,
  };
}
