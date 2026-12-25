// 实测：一个声网智能体能不能同时听到两个人说话。
// 两个无头浏览器页面 = 两个人（A、B），各自用「假麦克风」按剧本说话，智能体只旁听；
// 最后拉智能体的对话历史，看 A、B 说的话是不是都进去了。
//
// 用法：先 npm start，再
//   node tests/multi-live.mjs <方案> [clips目录]
// 方案：
//   single  只订阅 A（对照组，预期只听到 A）
//   both    remote_rtc_uids 填 A、B 两个（文档写「目前只支持一个」，实测看会不会报错）
//   star    remote_rtc_uids 填 ["*"]（订阅频道里所有人）
//   mix     A 的浏览器把自己的麦克风 + 收到的 B 的声音混成一路，用第三个身份发出去，智能体只听这一路
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { config, isAgoraReady } from '../lib/config.mjs';
import { buildToken, buildJoinPayload, leaveAgent, getHistory } from '../lib/agora.mjs';

const plan = process.argv[2] || 'star';
const CLIPS = process.argv[3] || 'tests/clips';
const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3456}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const clip = (n) => fs.readFileSync(path.join(CLIPS, `${n}.wav`)).toString('base64');

if (!isAgoraReady()) { console.log('缺 AGORA_APP_ID / AGORA_APP_CERTIFICATE'); process.exit(1); }

const channel = `multi-${plan}-${Date.now().toString(36)}`;
const UID = { A: 1001, B: 1002, MIX: 1009, AGENT: 2001 };
const listenTo = { single: ['1001'], singleB: ['1002'], both: ['1001', '1002'], star: ['*'], mix: ['1009'] }[plan];
if (!listenTo) { console.log('未知方案', plan); process.exit(1); }

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});

async function openPerson(who) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log(`[${who} pageerror]`, e.message));
  await page.evaluateOnNewDocument(() => {
    const ctx = new AudioContext({ sampleRate: 48000 });
    const dest = ctx.createMediaStreamDestination();
    window.__ctx = ctx;
    window.__dest = dest;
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
  });
  await page.goto(`${BASE}/healthz`);
  await page.addScriptTag({ url: '/vendor/AgoraRTC.js' });
  return page;
}

async function joinRtc(page, uid, { mixFrom = null, mixUid = null } = {}) {
  return page.evaluate(async ({ appId, channel, uid, token, mixFrom, mixUid, mixToken }) => {
    AgoraRTC.setLogLevel(3);
    const c = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
    window.__heard = {};
    c.on('user-published', async (u, type) => {
      await c.subscribe(u, type);
      if (type !== 'audio') return;
      window.__heard[u.uid] = true;
      // 混音方案：把收到的 B 的声音接进混音器
      if (mixFrom && String(u.uid) === String(mixFrom) && window.__mixDest) {
        window.__ctx.createMediaStreamSource(new MediaStream([u.audioTrack.getMediaStreamTrack()])).connect(window.__mixDest);
      }
    });
    await c.join(appId, channel, token, uid);
    const mic = await AgoraRTC.createMicrophoneAudioTrack({ AEC: false, ANS: false, AGC: false });
    await c.publish([mic]);
    window.__client = c;
    if (mixUid) {
      // 第二个身份：只发「A 的麦克风 + B 的声音」混出来的一路，不订阅任何人
      window.__mixDest = window.__ctx.createMediaStreamDestination();
      window.__ctx.createMediaStreamSource(window.__dest.stream).connect(window.__mixDest);
      const c2 = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
      await c2.join(appId, channel, mixToken, mixUid);
      const mixTrack = AgoraRTC.createCustomAudioTrack({ mediaStreamTrack: window.__mixDest.stream.getAudioTracks()[0] });
      await c2.publish([mixTrack]);
      window.__mixClient = c2;
    }
    return true;
  }, {
    appId: config.agoraAppId, channel, uid, token: buildToken(channel, uid),
    mixFrom, mixUid, mixToken: mixUid ? buildToken(channel, mixUid) : '',
  });
}

async function startAgent() {
  const persona = {
    systemPrompt: '你在旁听一场会议，不参与讨论。不管听到什么，只回复一个字：嗯。',
    greeting: '',
    voice: 'pro_male',
    lang: 'zh',
  };
  const payload = buildJoinPayload({ name: `multi-${plan}-${Date.now()}`, channel, agentUid: UID.AGENT, userUid: UID.A, persona });
  payload.properties.remote_rtc_uids = listenTo;
  const res = await fetch(`${config.agoraApiBase}/projects/${config.agoraAppId}/join`, {
    method: 'POST',
    headers: { Authorization: `agora token=${buildToken(channel, UID.AGENT)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

let agentId = '';
try {
  const pA = await openPerson('A');
  const pB = await openPerson('B');
  await joinRtc(pB, UID.B);
  await joinRtc(pA, UID.A, plan === 'mix' ? { mixFrom: UID.B, mixUid: UID.MIX } : {});
  console.log(`[${ts()}] A、B 已进频道 ${channel}，方案 ${plan}，智能体订阅 ${JSON.stringify(listenTo)}`);

  const r = await startAgent();
  console.log(`[${ts()}] 启动智能体 → HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  if (r.status !== 200) throw new Error('智能体没起来');
  agentId = r.body.agent_id;
  await sleep(6000); // 等它进频道、订阅好

  const script = [['A', pA, 'mA1'], ['B', pB, 'mB1'], ['A', pA, 'mA2'], ['B', pB, 'mB2']];
  for (const [who, page, name] of script) {
    const d = await page.evaluate((b) => window.__say(b), clip(name));
    console.log(`[${ts()}] ${who} 说 ${name}（${d.toFixed(1)}s）`);
    await sleep(d * 1000 + 3500);
  }
  await sleep(Number(process.env.TAIL_MS || 3000)); // 最后一句说完再等一会儿，让识别收尾

  const h = await getHistory(agentId);
  const users = (h.contents || []).filter((c) => c.role === 'user').map((c) => c.content);
  console.log('\n== 智能体听到的（用户发言）==');
  users.forEach((u) => console.log('  ·', u));
  const all = users.join(' ');
  const hitA = /口腔|诊所|门店|杭州/.test(all) || /女声|普通话|温柔/.test(all);
  const hitB = /洗牙|回访|第三天/.test(all) || /复查|半年/.test(all);
  console.log(`\n结论：听到 A ${hitA ? '✓' : '✗'}　听到 B ${hitB ? '✓' : '✗'}`);
} catch (e) {
  console.log('出错：', e.message);
} finally {
  if (agentId) await leaveAgent(agentId).then(() => console.log(`[${ts()}] 智能体已退出`)).catch((e) => console.log('退出失败', e.message));
  await browser.close();
}
