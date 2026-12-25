// 仅在服务端运行。创建一次私密音色，之后重复使用同一个 reference_id。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { ROOT_DIR, clonePreview, config } from '../lib/config.mjs';

process.umask(0o077);
const key = process.env.FISH_API_KEY;
if (!key) throw new Error('请在服务端配置 FISH_API_KEY');
const model = process.env.CLONED_TTS_MODEL === 's3-pro' ? 's3-pro' : 's3-pro-free';
const source = process.argv[2] || '.voice/source.wav';
const envPath = path.join(ROOT_DIR, '.env');
const text = '您好，我是小树英语的智能语音助手。想邀请孩子来体验一节免费的外教课。您看这周六上午，还是下午方便？';

async function fish(route, options = {}) {
  const { headers, ...init } = options;
  const res = await fetch('https://api.fish.audio' + route, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: { ...headers, Authorization: 'Bearer ' + key },
  });
  if (!res.ok) {
    const code = res.headers.get('x-fish-error-code') || '';
    throw new Error('Fish ' + route.split('?')[0] + ' HTTP ' + res.status + ' ' + code);
  }
  return res;
}

async function getOrCreateVoice() {
  if (config.clonedTtsVendor === 'fishaudio' && config.clonedVoiceId) {
    return config.clonedVoiceId;
  }
  const bytes = fs.readFileSync(source);
  const title = 'Zaowushi ' + createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const { items } = await (await fish('/model?self=true&title=' + encodeURIComponent(title))).json();
  const existing = items.find(m => m.title === title && m.visibility === 'private');
  if (existing) return existing._id;
  const form = new FormData();
  for (const [k, v] of Object.entries({
    title, visibility: 'private', train_mode: 'fast', type: 'tts',
    enhance_audio_quality: 'false', generate_sample: 'false',
  })) form.append(k, v);
  form.append('voices', new Blob([bytes], { type: 'audio/wav' }), 'sample.wav');
  const response = await fish('/model', { method: 'POST', body: form });
  const model = await response.json();
  return model._id;
}

async function waitForVoice(id) {
  if (!/^[a-zA-Z0-9_-]{10,80}$/.test(id || '')) throw new Error('Fish 未返回有效的音色编号');
  for (let i = 0; i < 30; i++) {
    const model = await (await fish('/model/' + id)).json();
    if (model.visibility !== 'private') throw new Error('需要私密音色');
    if (model.state === 'trained') return;
    if (model.state === 'failed') throw new Error('克隆训练失败');
    await wait(2000);
  }
  throw new Error('训练还在进行，请稍后再运行同一命令');
}

async function preview(id) {
  const start = performance.now();
  const response = await fish('/v1/tts', {
    method: 'POST', headers: { 'Content-Type': 'application/json', model },
    body: JSON.stringify({ text, reference_id: id, format: 'mp3', latency: model === 's3-pro' ? 'low' : 'balanced' }),
  });
  const chunks = [];
  for await (const chunk of response.body) {
    if (!chunks.length) console.log('Fish 试听首包', Math.round(performance.now() - start), 'ms');
    chunks.push(chunk);
  }
  const mp3 = Buffer.concat(chunks);
  if (mp3.length < 2000 || !(mp3.toString('ascii', 0, 3) === 'ID3' ||
      (mp3[0] === 255 && (mp3[1] & 224) === 224))) throw new Error('未收到有效 MP3');
  fs.mkdirSync(path.dirname(clonePreview), { recursive: true, mode: 0o700 });
  const tmp = clonePreview + '.' + process.pid;
  fs.writeFileSync(tmp, mp3, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, clonePreview);
  console.log('售前试听已生成', mp3.length, 'bytes');
}

const id = await getOrCreateVoice();
await waitForVoice(id);
console.log('私密音色训练完成');
await preview(id);
const settings = {
  CLONED_TTS_VENDOR: 'fishaudio', CLONED_VOICE_ID: id, CLONED_VOICE_LANG: 'zh',
  CLONED_TTS_MODEL: model,
};
const old = fs.readFileSync(envPath, 'utf8');
const keep = old.split(/\r?\n/).filter(line => !Object.hasOwn(settings, line.split('=')[0].trim()));
const updated = keep.join('\n').trimEnd() + '\n' + Object.entries(settings).map(([k,v]) => k + '=' + v).join('\n') + '\n';
const tmp = envPath + '.' + process.pid + '.tmp';
fs.writeFileSync(tmp, updated, { flag: 'wx', mode: 0o600 });
fs.renameSync(tmp, envPath);
console.log('音色已配置，重启后生效。');
