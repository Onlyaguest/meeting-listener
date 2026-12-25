// A single host's opt-in mic sample, scoped to one demo. No global voice catalogue entry.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { encode } from '@msgpack/msgpack';
import { config, toolsEnabled } from './config.mjs';
import zh from '../public/locales/zh.mjs';
import en from '../public/locales/en.mjs';
import ja from '../public/locales/ja.mjs';
import ko from '../public/locales/ko.mjs';

const rate = 16000;
const bytesPerSecond = rate * 2;
export const liveVoiceId = 'room_sample';
export const roomVoiceAvailable = () => Boolean(toolsEnabled() && process.env.FISH_API_KEY);
const fail = (status, message) => Object.assign(new Error(message), { status });

async function readMic(req) {
  if (req.headers['content-type'] !== 'application/octet-stream') throw fail(415, '需要麦克风采样');
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 25 * bytesPerSecond) throw fail(413, '采样过长');
    parts.push(chunk);
  }
  if (length % 2 || length < 10 * bytesPerSecond) throw fail(400, zh['e.shortVoice']);
  const pcm = Buffer.concat(parts);
  // Reject silence before sending an audio request. Count voiced 20 ms frames.
  let voiced = 0;
  for (let i = 0; i + 640 <= length; i += 640) {
    let energy = 0;
    for (let j = i; j < i + 640; j += 2) energy += pcm.readInt16LE(j) ** 2;
    if (energy / 320 > 220 ** 2) voiced++;
  }
  if (voiced < 225) throw fail(400, zh['e.shortVoice']);
  return pcmWave(pcm);
}

export function pcmWave(pcm) {
  const length = pcm.length;
  const wav = Buffer.alloc(44 + length);
  wav.write('RIFF');
  wav.writeUInt32LE(length + 36, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(bytesPerSecond, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(length, 40);
  pcm.copy(wav, 44);
  return wav;
}

export async function synthesize(sample, text, format) {
  const response = await fetch('https://api.fish.audio/v1/tts', {
    method:'POST', redirect:'error',
    signal: AbortSignal.any([sample.cancel.signal, AbortSignal.timeout(20000)]),
    headers: { Authorization: 'Bearer ' + process.env.FISH_API_KEY, model:'s3-pro', 'Content-Type':'application/msgpack' },
    body: encode({
      text, format, latency:'low', ...(format === 'pcm' ? {sample_rate:rate} : {}),
      references: [{ audio:sample.audio, text:sample.script }],
    }),
  });
  if (!response.ok || !response.body || !/^audio\//i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw fail(502, zh['e.sample']);
  }
  return response;
}

export function releaseVoice(m) {
  const sample = m.voiceSample;
  if (!sample) return;
  sample.cancel.abort();
  sample.audio.fill(0);
  m.voiceSample = null;
}

export async function previewVoice(m, req, res, language) {
  if (!m.discovery || !roomVoiceAvailable()) throw fail(409, zh['e.sample']);
  if (m.status !== 'listening' || m.startingDemo || m.sampling) throw fail(409, '会议状态已改变');
  if (req.headers['x-voice-consent'] !== 'self-only') throw fail(403, '请本人确认采样');
  if (Date.now() - (m.lastPreview || 0) < 3000) throw fail(429, '请稍等几秒重试');
  m.sampling = true;
  try {
    const script = decodeURIComponent(req.headers['x-sample-transcript'] || '').trim();
    if (script.length < 10 || script.length > 420) throw fail(400, zh['e.shortVoice']);
    const audio = await readMic(req);
    if (m.status !== 'listening') throw fail(409,'会议已结束');
    m.lastPreview = Date.now();
    releaseVoice(m);
    const dict = language === 'en' ? en : language === 'ja' ? ja : language === 'ko' ? ko : zh;
    const sample = {
      audio, script, id:randomBytes(12).toString('hex'),
      auth:randomBytes(32).toString('hex'), cancel:new AbortController(), inFlight:0,
    };
    m.voiceSample = sample;
    const reply = await synthesize(sample, dict['sample.example'], 'mp3');
    const preview = Buffer.from(await reply.arrayBuffer());
    if (!preview.length || m.status !== 'listening' || m.voiceSample !== sample) throw fail(409, zh['e.sample']);
    res.writeHead(200,{'Content-Type':'audio/mpeg','Cache-Control':'no-store','X-Sample-Id':sample.id});
    res.end(preview);
  } catch (e) {
    releaseVoice(m);
    throw e.status ? e : fail(502, zh['e.sample']);
  } finally { m.sampling = false; }
}

export function roomVoiceSettings(m, sampleId) {
  const sample = m.voiceSample;
  if (!roomVoiceAvailable() || !sample || sample.id !== sampleId || m.sampling || !m.discovery)
    throw fail(409, zh['e.sample']);
  return {
    vendor:'generic_http', url:config.publicBaseUrl + '/tools/room-voice/' + m.id,
    headers:{ Authorization: 'Bearer ' + sample.auth },
    params:{model:'s3-pro',voice:'meeting',response_format:'pcm',sample_rate:rate},
  };
}

// Agora's OpenAI-compatible TTS callback. The opaque bearer belongs to this meeting only.
export async function roomSpeech(m, req, res, readBody) {
  const sample = m?.voiceSample;
  const sent = Buffer.from(req.headers.authorization || '');
  const auth = sample && Buffer.from('Bearer ' + sample.auth);
  if (!auth || auth.length !== sent.length || !timingSafeEqual(auth, sent) ||
      !(m.startingDemo || m.status === 'demo') || m.status === 'ended') throw fail(403, 'Forbidden');
  const body = await readBody(req);
  if (typeof body.input !== 'string' || !body.input.trim() || body.input.length > 2000)
    throw fail(400, 'Invalid speech input');
  if (sample.inFlight >= 6) throw fail(429, 'Busy');
  sample.inFlight++;
  try {
    const audio = await synthesize(sample, body.input, 'pcm');
    res.writeHead(200, {'Content-Type':'audio/pcm','Cache-Control':'no-store'});
    await pipeline(Readable.fromWeb(audio.body), res);
    m.synthesized = (m.synthesized || 0) + 1;
  } catch {
    if (!res.headersSent && !res.destroyed) throw fail(502, 'Speech synthesis failed');
  } finally { sample.inFlight--; }
}
