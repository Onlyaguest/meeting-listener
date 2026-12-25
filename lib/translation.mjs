// Each V2V task follows one human UID. RTC clients receive captions, never the REST credential.
import { randomBytes } from 'node:crypto';
import { config, isAgoraReady } from './config.mjs';
import { buildToken } from './agora.mjs';
import { languages } from '../public/locales/languages.mjs';

const base = new URL('/api/speech-to-speech-translation/v2/projects/', config.agoraApiBase).href;
const keywords = {
  zh: ['声网','呼叫中心','坐席','转人工','并发','CRM','CTI','SIP'],
  en: ['Agora','SaaS','BPO','CRM','CTI','SIP','contact center'],
  ja: ['Agora','コンタクトセンター','CRM','CTI','SIP','有人対応','同時通話'],
  ko: ['Agora','컨택센터','CRM','CTI','SIP','상담원 연결','동시 통화'],
};
const terms = [
  { zh: '控制论', en: 'cybernetics' }, { zh: '反馈', en: 'feedback' },
  { zh: '声网', en: 'Agora' }, { zh: '数据驻留', en: 'data residency' },
  { zh: '试驾', en: 'test drive' }, { zh: '外呼', en: 'outbound call' },
  { zh: '顾问', en: 'advisor' }, { zh: '呼叫中心', en: 'contact center' },
  { zh: '转人工', en: 'human handoff' }, { zh: '并发', en: 'concurrency' },
  { zh: '接口文档', en: 'interface documentation' }, { zh: '并发通话', en: 'concurrent calls' },
];

export function translationPair(source, target) {
  return Object.hasOwn(languages, source) && Object.hasOwn(languages, target) &&
    source !== target && typeof source === 'string' && typeof target === 'string';
}

export function translationPayload(channel, uid, speaker, from, to) {
  if (!translationPair(from, to)) throw new Error('Unsupported translation pair');
  const pairs = terms.filter(t => t[from] && t[to]).map(t => ({source:t[from], target:t[to]}));
  return {
    name:'zwv-' + randomBytes(8).toString('hex'), preset:'v2vt_base',
    properties:{
      channel, token:buildToken(channel,uid), agent_rtc_uid:String(uid),
      remote_rtc_uids:[String(speaker)], idle_timeout:120,
      advanced_features:{enable_rtm:false}, parameters:{data_channel:'datastream'},
      asr:{language:languages[from].tag, ...(keywords[from] ? {keywords:keywords[from]} : {})},
      translation:{language:languages[to].tag, ...(pairs.length ? {terms:pairs} : {}),
        context:'An Agora solutions architect and enterprise leaders discuss contact center architecture, integration, ROI and pilots. Preserve numbers, conditions and open questions.'},
      tts:{enable:false},
    },
  };
}

async function post(channel, uid, endpoint, payload) {
  const res = await fetch(base + config.agoraAppId + endpoint, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(12000),
    headers:{'Content-Type':'application/json', Authorization:'agora token=' + buildToken(channel,uid)},
    body:payload ? JSON.stringify(payload) : undefined,
  });
  if (!payload && res.status === 404) return {};
  if (!res.ok) throw new Error('V2V HTTP ' + res.status);
  return res.json();
}

export async function startTranslation(m, speaker, from, to) {
  if (!['listening','starting','demo'].includes(m.status) || m.translators.has(speaker)) return;
  const uid = m.nextTranslator++;
  const worker = {uid, from, to, speaker, id:null};
  m.translators.set(speaker, worker);
  try {
    const payload = translationPayload(m.channel, uid, speaker, from, to);
    const result = isAgoraReady() ? await post(m.channel,uid,'/join',payload) : {agent_id:'mock-' + uid};
    if (!result.agent_id) throw new Error('Missing V2V ID');
    worker.id = result.agent_id;
    if (!['listening','starting','demo'].includes(m.status) || m.translators.get(speaker) !== worker) await leave(m,worker);
  } catch (err) {
    if (m.translators.get(speaker) === worker) m.translators.delete(speaker);
    throw err;
  }
}

async function leave(m,worker) {
  if (!worker.id || worker.id.startsWith('mock-')) return;
  const close = () => post(m.channel,worker.uid,'/agents/' + encodeURIComponent(worker.id) + '/leave');
  try { await close(); }
  catch { await close().catch(()=>console.warn('[V2V] leave failed, waiting for idle timeout')); }
}

export async function stopTranslations(m, speaker) {
  const leaving = [...m.translators.values()].filter(w => speaker == null || w.speaker === speaker);
  for (const w of leaving) m.translators.delete(w.speaker);
  await Promise.all(leaving.map(w=>leave(m,w)));
}

// Only the host forwards final packets. Never put both an utterance and its translation into the brief.
export function addCaptions(m, rows) {
  if (!Array.isArray(rows)) return 0;
  m.transcript ??= new Map(m.lines.filter(l => l.key).map(l => [l.key, l]));
  let added=0;
  for (const row of rows.slice(0,30)) {
    const worker=m.translators.get(Number(row?.speaker));
    if (!worker || worker.uid !== Number(row.uid) || !/^[\w.-]{1,64}$/.test(String(row.turn ?? ''))) continue;
    const key = worker.uid + '/' + row.turn;
    const text=String(row.text || '').trim().slice(0,750);
    const translated=m.translateTo ? String(row.translated || '').trim().slice(0,750) : '';
    if (!/[\p{L}\p{N}]/u.test(text) || (m.translateTo && !translated) || m.transcript.has(key)) continue;
    const oldPhase = row.phaseId != null && row.phaseId !== m.phaseId;
    const beforeDemo = oldPhase || (row.phase && row.phase !== m.status) || Boolean(m.steppingOut);
    const line = {key,speaker:worker.speaker,from:worker.from,to:worker.to,text,translated,beforeDemo:Boolean(beforeDemo)};
    if (m.status === 'demo' && !beforeDemo) line.demoRound = m.round;
    // The UI and the live prompt use a rolling window. Archive every final turn once.
    m.transcript.set(key, line);
    m.lines.push(line);
    added++;
  }
  if (m.lines.length > 90) m.lines.splice(0,m.lines.length-90);
  return added;
}

// A translation is playable only after the host has received the final caption.
// The relay takes a turn key, never arbitrary text, and never uses a personal voice.
export function canReadTranslations() {
  return Boolean(process.env.FISH_API_KEY && isAgoraReady());
}

export async function translatedAudio(m, key) {
  if (!canReadTranslations() || !['listening','demo'].includes(m.status) || m.startingDemo || typeof key !== 'string') return null;
  const row = m.lines.find(l => l.key === key);
  if (!row?.translated || row.translated.length > 500) return null;
  if (!m.readouts) m.readouts = new Map();
  if (m.readouts.has(key)) return m.readouts.get(key);
  const audio = fetch('https://api.fish.audio/v1/tts', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
    headers:{Authorization:'Bearer ' + process.env.FISH_API_KEY, model:'s3-pro', 'Content-Type':'application/json'},
    body:JSON.stringify({ text:row.translated, language:row.to, latency:'low', format:'mp3' }),
  }).then(async response => {
    if (!response.ok) throw new Error('Translation audio unavailable');
    return Buffer.from(await response.arrayBuffer());
  });
  if (m.readouts.size >= 12) m.readouts.delete(m.readouts.keys().next().value);
  m.readouts.set(key, audio);
  return audio;
}

