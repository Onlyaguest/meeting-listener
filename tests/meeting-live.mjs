// 会议模式真机端到端：主持人（带口令）开会 → 同事扫邀请链接进来 → 两人按剧本聊需求再闲聊
// → 看需求卡有没有被造物师填好 → 主持人点「在会议里试听」→ 新助手进会议开口、回答问题。
// 用法：先 npm start，再 node tests/meeting-live.mjs [clips目录] [截图目录]
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';

const CLIPS = process.argv[2] || 'tests/clips';
const SHOTS = process.argv[3] || '';
const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3456}`;
const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
const CODE = process.env.ACCESS_CODE ?? (fs.existsSync(envFile) ? (fs.readFileSync(envFile, 'utf8').match(/^ACCESS_CODE=(.*)$/m) || [])[1] || '' : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const clip = (n) => fs.readFileSync(path.join(CLIPS, `${n}.wav`)).toString('base64');

const launch = () => puppeteer.launch({
  executablePath: process.env.CHROME || '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const fakeMic = () => {
  const ctx = new AudioContext({ sampleRate: 48000 });
  const dest = ctx.createMediaStreamDestination();
  window.__say = async (b64) => {
    await ctx.resume();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const buf = await ctx.decodeAudioData(bytes.buffer);
    const src = ctx.createBufferSource();
    src.buffer = buf; src.connect(dest); src.start();
    return buf.duration;
  };
  navigator.mediaDevices.getUserMedia = async () => { await ctx.resume(); return dest.stream; };
};

// 两个独立浏览器：同事那边没有口令 cookie，只凭邀请链接
const bHost = await launch();
const bGuest = await launch();
const host = await bHost.newPage();
const guest = await bGuest.newPage();
for (const p of [host, guest]) { await p.evaluateOnNewDocument(fakeMic); p.on('pageerror', (e) => console.log('[pageerror]', e.message)); }
await host.setViewport({ width: 1440, height: 1000 });
await guest.setViewport({ width: 390, height: 844, isMobile: true });
if (process.env.DARK) for (const p of [host, guest]) await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
const shot = async (p, name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, name) }); };

let ok = true;
try {
  if (CODE) {
    await host.goto(BASE + '/');
    await host.type('input[name=code]', CODE);
    await Promise.all([host.waitForNavigation(), host.click('button')]);
  }
  await host.goto(`${BASE}/meeting.html?new=1&mode=demo&lang=${encodeURIComponent(process.env.TEST_LANG || 'zh')}`, { waitUntil: 'networkidle0' });
  await host.click('#btnEnter');
  await host.waitForSelector('#room:not([hidden])', { timeout: 20000 });
  const invite = await host.$eval('#inviteUrl', (el) => el.value);
  console.log(`[${ts()}] 主持人开会，邀请链接 ${invite.replace(/t=\w+/, 't=…')}`);

  const noCode = await guest.goto(`${BASE}/`);
  console.log(`[${ts()}] 同事不带口令打开首页 → HTTP ${noCode.status()}（应为 401）`);
  await guest.goto(invite, { waitUntil: 'networkidle0' });
  await guest.click('#btnEnter');
  await guest.waitForSelector('#room:not([hidden])', { timeout: 20000 });
  console.log(`[${ts()}] 同事凭邀请链接进会议`);
  await sleep(5000);

  const script = [[host, 'gA1'], [guest, 'gB1'], [host, 'gA2'], [guest, 'gB2'], [host, 'gA3'], [guest, 'gB3']];
  let lastNeedAt = 0;
  for (const [p, name] of script) {
    const d = await p.evaluate((b) => window.__say(b), clip(name));
    console.log(`[${ts()}] ${p === host ? '主持人' : '同事'} 说 ${name}（${d.toFixed(1)}s）`);
    await sleep(d * 1000 + 2500);
    if (name === 'gB2') lastNeedAt = Date.now();
  }

  // 等需求卡填好
  let brief;
  for (let i = 0; i < 40; i++) {
    brief = await host.evaluate(() => window.__zm.meeting.brief);
    if (brief.ready && brief.goal && new RegExp(process.env.MEET_EXPECT || '复查').test(JSON.stringify(brief))) break;
    await sleep(1000);
  }
  console.log(`[${ts()}] 需求卡（最后一句需求说完后 ${((Date.now() - lastNeedAt) / 1000).toFixed(1)}s）：`);
  console.log(JSON.stringify(brief, null, 1));
  const lines = await host.evaluate(() => window.__zm.meeting.lines.map((l) => l.text));
  console.log('会议字幕：\n  ' + lines.join('\n  '));
  const guestSees = await guest.evaluate(() => window.__zm.meeting.brief.goal);
  console.log(`同事那边也看得到需求卡：${guestSees ? '是' : '否'}；同事页能不能操作：${await guest.$eval('#hostActions', (e) => !e.hidden)}`);
  await shot(host, '会议-需求卡-主持人.png');
  await shot(guest, '会议-同事手机.png');

  // 试听：新助手进会议
  const tTry = Date.now();
  await host.click('#btnTry');
  await host.waitForFunction(() => window.__zm.meeting.status === 'demo', { timeout: 20000 });
  const demoUid = await host.evaluate(() => String(window.__zm.meeting.demoUid));
  let heardAt = 0;
  for (let i = 0; i < 80 && !heardAt; i++) {
    const lv = await host.evaluate((u) => window.__zm.tracks.get(u)?.getVolumeLevel?.() || 0, demoUid);
    if (lv > 0.04) heardAt = Date.now();
    await sleep(150);
  }
  console.log(`[${ts()}] 点「试听」到新助手开口：${heardAt ? ((heardAt - tTry) / 1000).toFixed(1) + 's' : '没听到'}`);
  await sleep(7000);
  const d = await host.evaluate((b) => window.__say(b), clip('q2'));
  await sleep(d * 1000 + 9000);
  const after = await host.evaluate(() => window.__zm.meeting);
  console.log(`新助手：${after.demo.name} · ${after.demo.voiceLabel}\n开场白：${after.demo.greeting}`);
  console.log('进会议后的字幕：\n  ' + after.lines.slice(-4).map((l) => `${l.who ? l.who + '：' : ''}${l.text}`).join('\n  '));
  await shot(host, '会议-新助手进会议.png');
} catch (e) {
  ok = false;
  console.log('出错：', e.message);
} finally {
  await host.click('#btnLeave').catch(() => {});
  await sleep(1500);
  await bHost.close();
  await bGuest.close();
  process.exitCode = ok ? 0 : 1;
}
