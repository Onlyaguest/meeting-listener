// 真机端到端：无头 Chrome + 「假麦克风」按剧本说话，跟真的声网智能体走完整流程。
// 用法：先 npm start，再
//   node tests/e2e-live.mjs [builder|notes] [clips目录] [截图目录]
// 需要 puppeteer-core（devDependency）和本机 google-chrome。
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const scenario = process.argv[2] || 'builder';
const CLIPS = process.argv[3] || 'tests/clips';
const SHOTS = process.argv[4] || '';
const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3456}`;
const clip = (n) => fs.readFileSync(path.join(CLIPS, `${n}.wav`)).toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
if (process.env.DARK) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

// 用 WebAudio 造一个可编程麦克风：__say(base64 wav) 就是「用户开口」
await page.evaluateOnNewDocument(() => {
  const ctx = new AudioContext({ sampleRate: 48000 });
  const dest = ctx.createMediaStreamDestination();
  window.__say = async (b64) => {
    await ctx.resume();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const buf = await ctx.decodeAudioData(bytes.buffer);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(dest);
    src.start();
    return buf.duration;
  };
  const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (c && c.audio) { await ctx.resume(); return dest.stream; }
    return orig(c);
  };
  // 粗测对方声音的音高：区分男声/女声，用来确认「换声音」真的发生了
  window.__pitch = [];
  let attached = null;
  setInterval(() => {
    const tr = window.__zw?.remoteTrack;
    if (!tr || tr === attached) return;
    attached = tr;
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    ctx.createMediaStreamSource(new MediaStream([tr.getMediaStreamTrack()])).connect(an);
    const data = new Float32Array(an.fftSize);
    const iv = setInterval(() => {
      if (attached !== tr) return clearInterval(iv);
      an.getFloatTimeDomainData(data);
      let rms = 0; for (const v of data) rms += v * v; rms = Math.sqrt(rms / data.length);
      if (rms < 0.01) return;
      let best = 0, bestLag = 0;
      for (let lag = 48000 / 400; lag < 48000 / 70; lag++) {
        let s = 0; for (let i = 0; i < data.length - lag; i++) s += data[i] * data[i + lag];
        if (s > best) { best = s; bestLag = lag; }
      }
      const s = window.__zw?.session;
      const who = s ? (s.role === 'demo' ? s.demo?.name : '造物师') : '?';
      if (bestLag) window.__pitch.push({ who, f0: 48000 / bestLag });
    }, 60);
  }, 300);
});

const state = () => page.evaluate(() => ({
  agent: window.__zw?.agentState,
  quietMs: performance.now() - (window.__zw?.lastSpeakingAt || 0),
  role: window.__zw?.session?.role,
  status: window.__zw?.session?.status,
  level: window.__zw?.remoteTrack?.getVolumeLevel?.() || 0,
}));

async function waitQuiet(label, timeout = 25000) {
  const end = Date.now() + timeout;
  let spoke = false;
  while (Date.now() < end) {
    const s = await state();
    if (s.agent === 'speaking') spoke = true;
    if (spoke && s.agent !== 'speaking' && s.agent !== 'thinking' && s.quietMs > 1200) return true;
    await sleep(200);
  }
  console.log(`  [${ts()}] 等「${label}」说完超时`);
  return false;
}
async function waitFor(fn, label, timeout = 40000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn(await state())) return true; await sleep(250); }
  console.log(`  [${ts()}] 等「${label}」超时`);
  return false;
}
async function say(name) {
  const d = await page.evaluate((b) => window.__say(b), clip(name));
  console.log(`  [${ts()}] 用户说：${name}（${d.toFixed(1)}s）`);
  await sleep(d * 1000 + 300);
}
async function shot(name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}

const localeUrl = new URL(BASE);
localeUrl.searchParams.set('lang', process.env.TEST_LANG || 'zh');
const envFile = new URL('../.env', import.meta.url);
const CODE = process.env.ACCESS_CODE ?? ((fs.existsSync(envFile) && fs.readFileSync(envFile, 'utf8').match(/^ACCESS_CODE=(.*)$/m)) || [])[1] ?? '';
await page.goto(localeUrl.href, { waitUntil: 'networkidle0' });
if (CODE && await page.$('input[name=code]')) {
  await page.type('input[name=code]', CODE);
  await Promise.all([page.waitForNavigation(), page.click('button')]);
  await page.goto(localeUrl.href, { waitUntil: 'networkidle0' });
}
console.log(`[${ts()}] 打开 ${BASE}，场景 ${scenario}`);

async function mustConnect() {
  const ok = await waitFor((x) => Boolean(x.role), '接通', 20000);
  if (!ok) { console.log('接不通：', await page.evaluate(() => (window.__zwLog || []).join(' | ') + ' | ' + document.getElementById('toast').textContent)); await browser.close(); process.exit(1); }
}

if (scenario === 'builder') {
  await page.click('#btnBuilder');
  await mustConnect();
  await waitQuiet('造物师开场');
  await say('need');
  await waitQuiet('造物师追问');
  await say('tone');
  await waitQuiet('造物师复述');
  for (let i = 0; i < 3; i++) {
    const s = await state();
    if (s.role === 'demo' || s.status === 'ready_to_switch') break;
    await say('yes');
    const ok = await waitFor((x) => x.role === 'demo', '转接到新助手', 30000);
    if (ok) break;
  }
  await waitQuiet('新助手开场白');
  await shot('造物师-真机-转接后.png');
  await say('hello');
  await waitQuiet('新助手回答');
  await say('recall');
  await waitFor((x) => x.role === 'builder', '叫回造物师', 25000);
  await waitQuiet('造物师确认改法');
  for (let i = 0; i < 3; i++) {
    await say('ok');
    const ok = await waitFor((x) => x.role === 'demo', '改版后再转接', 30000);
    if (ok) break;
    await waitQuiet('造物师继续问');
  }
  await waitQuiet('改版助手开场白');
  await say('q2');
  await waitQuiet('改版助手回答');
  await shot('造物师-真机-改版后.png');
} else if (scenario === 'voice') {
  // 只测「换声音」：造物师开场 → 直接按一段需求开造 → 自动转接 → 对比前后音高
  await page.click('#btnBuilder');
  await mustConnect();
  await waitQuiet('造物师开场');
  await page.evaluate(() => fetch(`/api/session/${window.__zw.session.id}/build`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes: process?.env?.NOTES || '口腔诊所洗牙后回访，温柔女声，说中文' }) }));
  await waitFor((x) => x.role === 'demo', '转接', 20000);
  await waitQuiet('新助手开场白');
  await say('hello');
  await waitQuiet('新助手回答');
} else {
  await page.type('#notes', '新加坡一家英语培训机构，想给上周留过电话的家长打回访，约周末试听课。用英文，温柔女声。');
  await page.click('#btnNotes');
  await mustConnect();
  await waitQuiet('助手开场白', 30000);
  await shot('会议记录直通-真机.png');
  await say('hello_en');
  await waitQuiet('助手回答');
}

const report = await page.evaluate(() => {
  const st = window.__zw;
  const me = String(st?.rtc?.uid);
  void me;
  const lines = [...(st?.entries?.values() || [])].sort((a, b) => a.order - b.order).map((e) => `${e.marker ? e.marker + '\n' : ''}${e.name}：${e.text}`);
  const by = {};
  for (const p of window.__pitch) (by[p.who] ||= []).push(p.f0);
  const med = Object.fromEntries(Object.entries(by).map(([k, v]) => { v.sort((a, b) => a - b); return [k, { n: v.length, medianHz: Math.round(v[Math.floor(v.length / 2)]) }]; }));
  return { lines, log: window.__zwLog, gaps: window.__zwGaps, switches: st?.session?.switches, demo: st?.session?.demo, pitch: med };
});
console.log('\n== 字幕 ==\n' + report.lines.join('\n'));
console.log('\n== 过程 ==\n' + (report.log || []).join('\n'));
console.log('\n== 转接 ==', JSON.stringify(report.switches), '体感用时(秒)', JSON.stringify(report.gaps));
console.log('== 音高中位数 ==', JSON.stringify(report.pitch));
console.log('== 造出来的 ==', JSON.stringify(report.demo, null, 1)?.slice(0, 1500));
await page.click('#btnHangup').catch(() => {});
await sleep(1500);
await browser.close();
