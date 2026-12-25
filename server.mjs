// 造物师 · Voice Demo Builder —— 声网 Hack Day 2026 · 01 号「来都来了」
// 零框架 Node 服务：发 token、起/换/停声网对话式智能体、接声网工具回调、场景库。
import http from 'node:http';
import { interruptAgent } from './lib/agora.mjs';
import { liveVoiceId, roomVoiceAvailable, previewVoice, roomVoiceSettings, releaseVoice, roomSpeech } from './lib/room-voice.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { englishGreeting, englishReturn, englishScenarios, englishTrigger } from './lib/english.mjs';
import { languageCode, languages } from './public/locales/languages.mjs';
import {
  config, ROOT_DIR, voices, BUILDER_VOICE,
  CLONED_VOICE, isClonedVoiceReady, clonePreview, requestsPersonalVoice,
  isAgoraReady, isCustomLlmEnabled, isLlmByok, isTtsByok, toolsEnabled, isOutboundReady,
} from './lib/config.mjs';
import { handleCustomLlm } from './lib/custom-llm.mjs';
import { pendingMeeting, startRoamSync } from './lib/roam.mjs';
import { startNotionSync } from './lib/notion.mjs';
import { translationPair, startTranslation, stopTranslations, addCaptions, translatedAudio, canReadTranslations } from './lib/translation.mjs';
import { submitTranscript, buildToken, joinAgent, leaveAgent, updateAgent, speak, getHistory, dialPhone } from './lib/agora.mjs';
import {
  builderPrompt, demoPrompt, allTools, BUILDER_GREETING, RECALL_GREETING, RELAY_TRIGGER,
} from './lib/prompts.mjs';
import { generateConfig, normalizeConfig } from './lib/generator.mjs';
import { configFromArgs, argsToBrief } from './lib/presale.mjs';
import { extractBrief } from './lib/extract.mjs';
import { sceneConfig, sceneFields, sceneFromSolution } from './lib/scene.mjs';
import { createBookSearch } from './lib/book-search.mjs';
import { applyAgentPatch, boardPrompt, boardInstructions, confirmedNotes, createBoard, changeBoard, updateBoard } from './lib/whiteboard.mjs';
import { upgradeAudio, relayEnabled, RelayRoom } from './lib/relay-room.mjs';
import { closeBoard, publishBoard, upgradeBoard } from './lib/board-live.mjs';
import { beginReview, reviewPersona, reviewRequest, ingestReview, compareBriefs, carryTrial, returnPrompt } from './lib/meeting-review.mjs';
import { cleanSolution, digestSolution, rehearsalPersona, reviewSolution } from './lib/solution.mjs';
import { listenerPersona, emptyBrief, cleanBrief, digestHistory, briefToConfig, pickVoiceForBrief, voiceOptions, BRIEF_FIELDS, retainLimits } from './lib/meeting.mjs';

const DATA_FILE = process.env.USECASE_FILE || path.join(ROOT_DIR, 'data', 'usecases.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const NM = path.join(ROOT_DIR, 'node_modules');
const MEETING_ARCHIVE_DIR = process.env.MEETING_ARCHIVE_DIR || path.join(ROOT_DIR, '.meetings');
const syncMeeting = startRoamSync(MEETING_ARCHIVE_DIR, {
  graph: process.env.ROAM_GRAPH?.trim(),
  token: process.env.ROAM_TOKEN?.trim(),
  tokenFile: process.env.ROAM_TOKEN_FILE?.trim(),
  parentUid: process.env.ROAM_PARENT_UID?.trim(),
});
const syncNotion = startNotionSync(MEETING_ARCHIVE_DIR);
const VENDOR = {
  '/vendor/AgoraRTC.js': path.join(NM, 'agora-rtc-sdk-ng/AgoraRTC_N-production.js'),
  '/vendor/agora-rtm.js': path.join(NM, 'agora-rtm/agora-rtm.js'),
  '/vendor/toolkit.mjs': path.join(NM, 'agora-agent-client-toolkit/dist/index.mjs'),
};

const sessions = new Map();
const labCalls = new Map();
const rid = (n = 4) => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();

// ---------------- 场景库 ----------------
function cardToConfig(c, lang) {
  const translated = lang === 'en' && englishScenarios.get(c.id);
  if (translated) return briefToConfig({ ...translated, language: 'en' });
  return normalizeConfig({
    name: c.name,
    title: c.title,
    industry: c.industry,
    lang: c.lang || (String(c.language || '').startsWith('en') ? 'en' : 'zh'),
    voice: c.voice || (c.voiceHint === 'english' ? 'en_female' : c.voiceHint === 'pro_male' ? 'pro_male' : 'warm_female'),
    greeting: c.greeting,
    persona: c.persona || c.systemPrompt,
    talkingPoints: c.talkingPoints,
    source: 'library',
  });
}
function readUsecases() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return []; }
}
function writeUsecases(items) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(items, null, 2), 'utf8');
}
const publicCard = (c, lang) => ({ ...cardToConfig(c, lang), id: c.id, createdAt: c.createdAt, creator: c.creator, reuseCount: c.reuseCount || 0, note: c.note || '' });

// ---------------- 会话 ----------------
function baseUrl(req) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}
function log(s, type, detail = {}) {
  s.events.push({ t: now(), type, ...detail });
  if (s.events.length > 200) s.events.shift();
  console.log(`[${s.id}] ${type}`, JSON.stringify(detail).slice(0, 300));
}
const personaOf = (cfg) => ({ role: 'demo', systemPrompt: demoPrompt(cfg, { tools: toolsEnabled() }), greeting: cfg.greeting, voice: cfg.voice, lang: cfg.lang });
function builderPersona(lang, recall = null) {
  const en = lang === 'en';
  const greeting = en ? englishGreeting : BUILDER_GREETING;
  const returning = en ? englishReturn : RECALL_GREETING;
  return {
    role: 'builder', lang,
    systemPrompt: builderPrompt({ tools: toolsEnabled(), recall, lang }),
    greeting: recall ? returning(recall.name, recall.complaint) : greeting,
    voice: en ? languages[lang].builder : BUILDER_VOICE,
  };
}
// 每个角色只拿自己的工具：造物师只能造（buildagent），被造出来的助手只能叫回（callbuilder）
function toolsFor(s, persona) {
  if (s.kind === 'rehearsal' || !toolsEnabled()) return [];
  const want = persona.role === 'builder' ? 'buildagent' : 'callbuilder';
  return allTools({ lang: persona.lang, baseUrl: s.base, sessionId: s.id, secret: config.toolAuthSecret }).filter((t) => t.function.name === want);
}
function view(s) {
  return {
    id: s.id, channel: s.channel, userUid: s.userUid, agentUid: s.agentUid, agentId: s.agentId,
    mode: s.mode, role: s.role, status: s.status, lang: s.lang, kind: s.kind,
    builderLang: s.builderLang, relayTrigger: s.builderLang === 'en' ? englishTrigger : RELAY_TRIGGER,
    demo: s.demo, pending: s.pending, recall: s.recall, switches: s.switches,
    recallRequest: s.recallRequest || null, events: s.events.slice(-30), savedId: s.savedId || null,
  };
}

async function startCall(req, { kind, notes, usecaseId, useClone, lang, demoLang }) {
  const id = `s${rid()}`;
  const s = {
    id, kind, channel: `zw_${rid(3)}`, userUid: 10000 + Math.floor(Math.random() * 89999),
    agentUid: 1001, nextUid: 1002, agentId: null, mode: isAgoraReady() ? 'live' : 'mock', voice: null,
    role: 'builder', status: 'connecting', lang, builderLang: lang, demo: null, pending: null, recall: null,
    switches: [], events: [], createdAt: now(), base: baseUrl(req),
  };
  let persona;
  if (kind === 'rehearsal') {
    persona = rehearsalPersona(lang);
  } else if (kind === 'builder') {
    persona = builderPersona(lang);
  } else {
    let cfg;
    if (kind === 'try') {
      const items = readUsecases();
      const card = items.find((c) => c.id === usecaseId);
      if (!card) throw Object.assign(new Error('场景卡不存在'), { status: 404 });
      cfg = cardToConfig(card, demoLang);
      if (useClone) {
        if (!isClonedVoiceReady() || cfg.lang !== config.clonedVoiceLang) {
          throw Object.assign(new Error('当前场景请使用原声试打'), { status: 400 });
        }
        cfg = normalizeConfig({ ...cfg, voice: CLONED_VOICE });
      }
      s.tryOf = card.id;
    } else {
      if (!String(notes || '').trim()) throw Object.assign(new Error('请先贴会议记录或说一句需求'), { status: 400 });
      // 用会议旁听员的同一套提示词（线上模型）把纪要整理成需求卡，再按坐席模板展开；声网没配时退回关键词版
      const brief = isAgoraReady() ? await extractBrief(notes, { lang }).catch(() => null) : null;
      cfg = brief && brief.goal
        ? briefToConfig(brief, { voice: requestsPersonalVoice(notes, brief.language) ? CLONED_VOICE : '' })
        : await generateConfig({ notes, defaultLang: s.builderLang });
    }
    s.role = 'demo';
    s.demo = cfg;
    s.lang = cfg.lang;
    persona = personaOf(cfg);
  }
  const tools = toolsFor(s, persona);
  s.voice = persona.voice;
  const joined = await joinAgent({ name: `zw-${id}-1`, channel: s.channel, agentUid: s.agentUid, userUid: s.userUid, persona, tools });
  s.agentId = joined.agent_id;
  s.status = s.role;
  sessions.set(id, s);
  if (s.tryOf) {
    const items = readUsecases();
    const card = items.find(c => c.id === s.tryOf);
    if (card) {
      card.reuseCount = (card.reuseCount || 0) + 1;
      try { writeUsecases(items); } catch { log(s, 'reuse_count_failed'); }
    }
  }
  log(s, 'call_start', { kind, agentId: s.agentId, mode: joined.mode, tools: tools.length > 0 });
  return s;
}

async function restartAgent(s, persona) {
  const oldId = s.agentId;
  const uid = s.nextUid++;
  const tools = toolsFor(s, persona);
  // 先起新的，再停旧的：中间不会出现「没人接」
  const joined = await joinAgent({ name: `zw-${s.id}-${uid}`, channel: s.channel, agentUid: uid, userUid: s.userUid, persona, tools });
  s.agentId = joined.agent_id;
  s.agentUid = uid;
  await leaveAgent(oldId).catch((e) => log(s, 'leave_failed', { error: e.message }));
}

// 实测（12-09，音高对比）：update 能换人设，换不了声音 → 只有声音和语言都不变时才原地 update
function pickStrategy(s, persona) {
  if (config.switchStrategy !== 'auto') return config.switchStrategy;
  return persona.voice === s.voice && persona.lang === s.lang ? 'update' : 'restart';
}

// 预热：配置一好就把新智能体静默拉进频道（不说开场白），等造物师把交接的话说完，直接交棒
function prewarm(s, persona) {
  dropPrewarm(s);
  const uid = s.nextUid++;
  const tools = toolsFor(s, persona);
  const promise = joinAgent({ name: `zw-${s.id}-${uid}`, channel: s.channel, agentUid: uid, userUid: s.userUid, persona: { ...persona, greeting: '' }, tools })
    .then((j) => ({ ...j, uid }));
  promise.catch((e) => log(s, 'prewarm_failed', { error: e.message }));
  s.prewarm = { promise, systemPrompt: persona.systemPrompt, at: now() };
  log(s, 'prewarm_start', { uid });
}
function dropPrewarm(s) {
  if (!s.prewarm) return;
  const { promise } = s.prewarm;
  s.prewarm = null;
  promise.then((j) => leaveAgent(j.agent_id)).catch(() => {});
}

async function swapPersona(s, persona) {
  const t0 = now();
  let strategy = pickStrategy(s, persona);
  if (strategy === 'restart' && s.prewarm?.systemPrompt === persona.systemPrompt) {
    try {
      const j = await s.prewarm.promise;
      s.prewarm = null;
      const oldId = s.agentId;
      s.agentId = j.agent_id;
      s.agentUid = j.uid;
      await Promise.all([leaveAgent(oldId).catch(() => {}), speak(j.agent_id, persona.greeting)]);
      strategy = 'prewarm';
    } catch (e) {
      log(s, 'prewarm_handoff_failed', { error: e.message });
      s.prewarm = null;
    }
  }
  if (strategy === 'update') {
    try {
      await updateAgent(s.agentId, persona);
      await speak(s.agentId, persona.greeting);
    } catch (e) {
      log(s, 'update_failed_fallback_restart', { error: e.message });
      strategy = 'restart';
    }
  }
  if (strategy === 'restart') await restartAgent(s, persona);
  s.lang = persona.lang;
  s.voice = persona.voice;
  const rec = { strategy, ms: now() - t0, at: now() };
  s.switches.push(rec);
  return rec;
}

async function buildFromRelay(s, body) {
  // 中继模式（没有公网 HTTPS 时）：页面听到聆听者说「开造」，把通话文字发过来，这里生成配置
  let lines = Array.isArray(body.transcript) ? body.transcript : [];
  if (!lines.length) {
    const h = await getHistory(s.agentId).catch(() => ({ contents: [] }));
    lines = (h.contents || []).map((m) => ({ role: m.role, text: m.content }));
  }
  let userText = lines.filter((l) => l.role === 'user').map((l) => l.text).join('。');
  if (!userText) userText = lines.map(l => l.text).join('\n');
  // 造物师最后那句「……的助手，对吧？」是干净的需求摘要（用户原话有识别错字），放最前面
  const summary = [...lines].reverse().find((l) => l.role !== 'user' && /对吧|是吧|right\?/i.test(l.text))?.text || '';
  const notes = String(body.notes || [summary, userText].filter(Boolean).join('\n')).trim();
  log(s, 'relay_build_input', { lines: lines.length, chars: notes.length });
  const cfg = s.recall
    ? await generateConfig({ defaultLang: s.builderLang, previous: s.demo, complaint: summary || [s.recall.complaint, userText].filter(Boolean).join('；') })
    : await generateConfig({ notes, defaultLang: s.builderLang });
  markReady(s, cfg, 'relay');
  return cfg;
}

function markReady(s, cfg, via) {
  s.pending = cfg;
  s.status = 'ready_to_switch';
  log(s, 'config_ready', { via, name: cfg.name, lang: cfg.lang, voice: cfg.voice, source: cfg.source });
  const persona = personaOf(cfg);
  if (pickStrategy(s, persona) === 'restart') prewarm(s, persona);
}

async function switchToDemo(s) {
  if (!s.pending) throw Object.assign(new Error('还没有造好的助手'), { status: 409 });
  const cfg = s.pending;
  const rec = await swapPersona(s, personaOf(cfg));
  s.demo = cfg;
  s.pending = null;
  s.recall = null;
  s.recallRequest = null;
  s.role = 'demo';
  s.status = 'demo';
  log(s, 'switched_to_demo', { name: cfg.name, ...rec });
  return rec;
}

async function recallBuilder(s, complaint = '') {
  if (s.role === 'builder') { s.recallRequest = null; if (s.status === 'recall_requested') s.status = 'builder'; return { skipped: true }; }
  // 去掉「叫聆听者回来」这半句（常被识别成同音字），只留真正想改的内容
  const clean = String(complaint).replace(/^(?:please\s+)?(?:bring|call|get)(?:\s+the)?\s+(?:voice\s+)?builder\s+back[\s,!.]*/i, '').replace(/^[^，,。！!？?]*?(叫|请|让)?[^，,。]{0,4}回来[，,。！!\s]*/, '').trim();
  const recall = { name: s.demo?.name || '新助手', complaint: clean.slice(0, 200), persona: s.demo?.persona || '', brief: s.lastBrief, language: s.demo?.lang, voice: s.demo?.voice, at: now() };
  const rec = await swapPersona(s, builderPersona(s.builderLang, recall));
  s.recall = recall;
  s.recallRequest = null;
  s.role = 'builder';
  s.status = 'builder';
  log(s, 'recalled_builder', { complaint: recall.complaint, ...rec });
  return rec;
}

function saveUsecase(s, title) {
  const cfg = s.demo || s.pending;
  if (!cfg) throw Object.assign(new Error('还没有可以存的助手'), { status: 409 });
  if (s.savedId) return readUsecases().find((c) => c.id === s.savedId);
  const items = readUsecases();
  const card = {
    id: `uc-${rid(3)}`, ...cfg, title: String(title || cfg.title || `${cfg.industry} · ${cfg.name}`).slice(0, 40),
    creator: '通话现场创建', createdAt: new Date().toISOString().slice(0, 10), reuseCount: 0,
  };
  items.unshift(card);
  writeUsecases(items);
  s.savedId = card.id;
  log(s, 'saved_usecase', { id: card.id, title: card.title });
  return card;
}

async function hangup(s) {
  s.status = 'ended';
  dropPrewarm(s);
  await leaveAgent(s.agentId).catch(() => {});
  log(s, 'hangup');
}

// 30 分钟没动静的会话清掉（智能体本身也会 idle_timeout 自己退出）
setInterval(() => {
  for (const [id, s] of sessions) {
    if (now() - s.createdAt > 30 * 60 * 1000) { hangup(s).catch(() => {}); sessions.delete(id); }
  }
}, 60 * 1000).unref();

// ---------------- HTTP ----------------
function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 256 * 1024) throw Object.assign(new Error('请求太大'), { status: 413 }); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json' };

const pretty = (preset) => ({
  'gpt-6-luna': 'GPT-6 Luna', 'gpt-5.6-luna': 'GPT-5.6 Luna', 'gpt-4.1-mini': 'GPT-4.1 mini',
  openai_gpt_4o_mini: 'GPT-4o mini', openai_gpt_4_1_mini: 'GPT-4.1 mini', openai_gpt_5_mini: 'GPT-5 mini', openai_gpt_5_nano: 'GPT-5 nano',
  minimax_speech_2_6_turbo: 'MiniMax', minimax_speech_2_8_turbo: 'MiniMax 2.8', openai_tts_1: 'OpenAI TTS',
  deepgram_nova_3: 'Deepgram', deepgram_nova_2: 'Deepgram',
}[preset] || preset);

function statusInfo() {
  return {
    clone: isClonedVoiceReady() ? {
      label: config.clonedVoiceLabel, lang: config.clonedVoiceLang,
      preview: config.clonedTtsVendor === 'fishaudio' && fs.existsSync(clonePreview),
    } : null,
    agora: isAgoraReady() ? 'live' : 'mock',
    llm: isCustomLlmEnabled() ? `Custom LLM · ${config.customLlmModel}` : isLlmByok() ? `自带 · ${config.llmModel}` : `声网预置 · ${pretty(config.agoraLlmModel || config.llmPreset)}`,
    tts: isTtsByok() ? `自带 · ${config.ttsVendor}` : `声网预置 · ${pretty(config.ttsPreset)}`,
    asr: `声网预置 · ${pretty(config.asrPreset)}`,
    tools: toolsEnabled() ? 'on' : 'relay',
    meetingRelay: relayEnabled(),
    publicBaseUrl: config.publicBaseUrl || null,
    switchStrategy: config.switchStrategy,
    outbound: isOutboundReady() ? 'ready' : 'off',
    voices: voices.map(({ id, label, lang }) => ({ id, label, lang })),
    relayTrigger: RELAY_TRIGGER,
  };
}

// ---------------- 会议模式：多人会议里造物师只听不说，边听边整理需求卡 ----------------
const meetings = new Map();
const M_UID = { host: 20001, listener: 1500, demo: 1600, sipGateway: 9100 };

function meetingView(m, { host = false } = {}) {
  const brief = cleanBrief(m.overrides, m.brief);
  const { next_question, proposed_question, verify, test_line, ...fields } = brief;
  const { next_question: _n, proposed_question: _p, verify: _v, test_line: _t, ...autoFields } = m.brief;
  const v = {
    id: m.id, channel: m.channel, language: m.language, status: m.status, hostUid: M_UID.host, listenerUid: M_UID.listener, demoUid: m.demoUid || M_UID.demo,
    brief: fields, autoBrief: autoFields, fields: BRIEF_FIELDS, lines: m.lines.slice(-60),
    demo: m.demo, demoMuted: Boolean(m.demoMuted), call: m.call, voices: voiceOptions(), suggestedVoice: pickVoiceForBrief(brief),
    outbound: isOutboundReady(), updatedAt: m.updatedAt, events: m.events.slice(-20),
    humanSpeech: {
      active: Boolean(m.activeHumanSpeakers?.size),
      quietFor: m.lastHumanSpeechAt ? Math.max(0, now() - m.lastHumanSpeechAt) : null,
    },
  };
  if (m.discovery) {
    v.mode = 'solution';
    if (m.board) v.boardVersion = m.board.version;
    if (m.relay) {
      v.relay = true;
      v.outbound = false;
      v.voices = v.voices.filter(v => v.cloned);
      for (const lang of Object.keys(languages)) v.voices.push({id:'fish', lang, label:'Fish Audio'});
      v.suggestedVoice = 'fish';
    }
    v.round = m.round;
    v.phaseId = m.phaseId;
    v.reviewing = Boolean(m.review);
    v.fields = sceneFields;
    if (m.status === 'demo' && m.bookSearch) v.books = m.bookSearch.cards;
    if (host) {
      v.solution = m.solution;
      if (m.board) v.appliedNotes = m.appliedNotes || [];
      v.roomVoiceAvailable = roomVoiceAvailable();
      v.roomVoiceUsed = m.synthesized || 0;
      v.interruptions = [...(m.interruptions || [])];
      if (m.review) {
        const r = m.review;
        v.review = {
          name:r.name, example:r.example, base:r.base, sequence:r.sequence, processed:r.processed,
          waiting:r.processed !== r.sequence && !m.summaryError,
          failed:Boolean(m.summaryError), changes:compareBriefs(r.base,brief),
        };
        if (r.voice === liveVoiceId && m.voiceSample) v.review.sampleId = m.voiceSample.id;
        v.suggestedVoice = r.voice;
      }
    } else {
      // The host reviews the draft. Guests see the actual agent only after it is invited.
      v.brief = emptyBrief(m.language);
      v.autoBrief = emptyBrief(m.language);
      v.demo = m.demo ? { name:m.demo.name, voice:m.demo.voice, voiceLabel:m.demo.voiceLabel, greeting:m.demo.greeting } : null;
    }
  }
  if (m.separate) {
    v.translation = {
      target: m.translateTo, audio: Boolean(m.translateTo && canReadTranslations()),
      failed: Boolean(m.translationError || m.dialogueError || m.summaryError),
      received: [...m.translators.values()].filter(w => w.received).map(w => w.speaker),
      streams: [...m.translators.values()].map(({uid,speaker,from,to})=>({uid,speaker,from,to})),
    };
  }
  if (host) {
    v.invite = `/meeting.html?m=${m.id}&t=${m.inviteToken}`;
    if (m.relay) v.invite += '&backup=1';
    if (m.translateTo) v.invite += '&interpret=' + m.translateTo + '&source=' + m.language;
    v.coach = { next_question, proposed_question, verify, test_line };
  }
  return v;
}
function mlog(m, type, detail = {}) {
  m.events.push({ t: now(), type, ...detail });
  console.log(`[${m.id}] ${type}`, JSON.stringify(detail).slice(0, 300));
}

function archiveMeeting(m) {
  if (m.archivedAt) return;
  const lines = [...m.transcript.values()];
  const snapshot = {
    id: m.id,
    channel: m.channel,
    createdAt: m.createdAt,
    endedAt: now(),
    language: m.language,
    mode: m.discovery ? 'solution' : 'meeting',
    rounds: m.round,
    source: m.source,
    partial: Boolean(m.partial),
    reviewing: Boolean(m.review),
    brief: cleanBrief(m.overrides, m.brief),
    solution: m.solution,
    board: m.board,
    demo: m.demo,
    lines,
    revisions: m.revisions,
    events: m.events,
    humanSpeaking: {
      lastAt: m.lastHumanSpeechAt || null,
      finalUntil: m.humanSpeakingUntil || null,
    },
  };
  snapshot.roamPending = Boolean(pendingMeeting(snapshot));
  if (syncNotion && snapshot.roamPending) snapshot.notionPending = true;
  try {
    fs.mkdirSync(MEETING_ARCHIVE_DIR, { recursive: true, mode: 0o700 });
    const file = path.join(MEETING_ARCHIVE_DIR, m.id + '.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    m.archivedAt = now();
    if (snapshot.roamPending) syncMeeting(file);
    if (snapshot.notionPending) syncNotion(file);
  } catch (error) {
    console.error(`[${m.id}] archive_failed`, error.message);
  }
}
function rtcFor(m, uid) {
  if (m.relay) return m.relay.authorize(uid);
  return { appId: config.agoraAppId, channel: m.channel, uid, token: buildToken(m.channel, uid) };
}

// V2V can split a role name over several packets from one microphone.
function speakerTurns(lines) {
  const turns = [];
  for (const row of lines) {
    if (!row.speaker) continue;
    const last = turns.at(-1);
    if (!last || last.speaker !== row.speaker) turns.push({...row});
    else {
      last.text += ' ' + row.text;
      if (row.translated) last.translated += ' ' + row.translated;
    }
  }
  for (const turn of turns) turn.text = turn.text.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '');
  return turns;
}

function draftFromSpeech(m) {
  const speech = speakerTurns(m.lines).map(turn => turn.text).join('\n');
  m.brief = sceneFromSolution(m.solution, m.language, m.brief, speech);
}

function checkSceneRequest(m, fresh) {
  if (!m.discovery || !fresh.length) return;
  // The guest may name a book just before the host approves an existing draft.
  if (!m.brief.next_step || fresh.some(line => /《|》|书名/.test(line.text))) draftFromSpeech(m);
  if (m.reviewTimer) return;
  const recent = speakerTurns(m.lines.slice(-fresh.length - 2)).map(row => row.text).join('\n');
  if (!/助手|搭子|伙伴|主持|引导员|智能体|陪读|机器人|帮我|我们希望它|我们想让|扮演|演示|加入会议|\b(agent|bot|assistant|companion|coach|demo|moderator|facilitator|meeting host)\b/i.test(recent)) return;
  // The number of RTC tracks says nothing about whether a role was specified.
  // Set a deadline once, so continuous speech cannot postpone it indefinitely.
  m.reviewTimer = setTimeout(() => {
    m.reviewTimer = null;
    if (m.status !== 'listening' || m.review || m.startingDemo) return;
    const draft = m.solution;
    if (draft.demoState === 'cancel' || (draft.demoTask && draft.demoRole && draft.demoSkills)) return;
    queueBrief(m, true);
  }, 6500);
}

async function sendBrief(m, input) {
  if (!m.relay) return submitTranscript(m.listenerId, m.channel, input);
  const phase = m.phaseId;
  const review = m.review;
  const persona = review ? reviewPersona(m.language) : listenerPersona(m.language,true);
  const context = review ? '' : 'Prior brief: ' + JSON.stringify(m.solution) + '\n';
  const contents = await m.relay.summarize(persona.systemPrompt, context + input);
  if (phase !== m.phaseId || m.steppingOut || m.startingDemo) return;
  applyListenerHistory(m, {contents});
}

function queueBrief(m, finalReview = false) {
  if (!['listening', 'demo'].includes(m.status) || (!m.listenerId && !m.relay)) return;
  if (finalReview) m.recheckDraft = true;
  if (m.summaryTimer) return;
  const delay = Math.max(850, 3900 - (Date.now() - (m.lastSummary || 0)));
  m.summaryTimer = setTimeout(async () => {
    m.summaryTimer = null;
    const recheck = m.recheckDraft;
    m.recheckDraft = false;
    if (!['listening', 'demo'].includes(m.status) || m.startingDemo || (!m.listenerId && !m.relay)) return;
    if (m.relay?.summarizing) return queueBrief(m, recheck);
    if (m.review && m.status === 'listening') {
      const review = m.review;
      const sequence = review.sequence;
      if (review.processed === sequence) return;
      m.lastSummary = now();
      try {
        await sendBrief(m, reviewRequest(review));
      } catch {
        if (m.review === review && review.sequence === sequence) m.summaryError = true;
      }
      return;
    }
    const lines = m.lines.filter(l => l.speaker).slice(-48);
    const turns = m.discovery ? speakerTurns(lines) : lines;
    const shared = m.discovery && turns.length === 1;
    const transcript = turns.map(l => {
      const who = shared ? 'Mic' : l.speaker === M_UID.host ? 'Agora SA' : 'Guest ' + (l.speaker - M_UID.host);
      return who + ' · ' + (l.from === m.language ? l.text : l.translated + ' (' + l.text + ')');
    }).join('\n').slice(-2800);
    let prefix = m.language === 'en' ?
      'Cumulative transcript. Preserve the distinction between client requirements, open questions and SA proposals. Prepare a role demo when a concrete conversation is described. Return only JSON.\n' :
      '按时间排列的累计会议记录，括号为原话。客户要求、待核实问题、SA 建议要区分。有具体体验就同步填写 demoRole、demoTask、demoAudience、demoContext、demoGreeting 等演示字段。保留之前的有效约定及最后的更正，忽略闲聊，只返回中文 JSON。\n';
    if (!m.discovery) {
      prefix = m.language === 'en' ? 'Cumulative transcript. Return the updated brief as JSON.\n' : '按累计对话更新需求，只返回 JSON。\n';
    } else if (recheck) {
      prefix += m.language === 'en'
        ? 'Check for a requested conversational role even on a shared mic. Draft demoRole, demoAudience, demoTask, demoSkills and demoGreeting for a minimal trial. Leave them blank for casual chat, technical discussion alone or a cancelled request.\n'
        : '共用麦克风也可以提出角色要求。听到明确的互动角色，就按最小体验补齐 demoRole、demoAudience、demoTask、demoSkills 和 demoGreeting。纯技术商务讨论、闲聊或取消时留空。\n';
    }
    if (m.board && !m.board.paused) {
      prefix += boardPrompt+'\n';
    }
    m.lastSummary = Date.now();
    try {
      await sendBrief(m, prefix + transcript);
      if (!m.review) m.summaryError = false;
    } catch {
      if (['listening', 'demo'].includes(m.status)) m.summaryError = true;
    }
  }, delay);
}

function acceptsSpeech(m) {
  return m.status === 'listening' || (m.discovery && m.status === 'demo');
}

function humanQuiet(m, quietMs = 1500) {
  const last = m.lastHumanSpeechAt || 0;
  return !(m.activeHumanSpeakers?.size) &&
    (!last || now() - last >= quietMs) &&
    now() >= (m.humanSpeakingUntil || 0);
}

async function waitForHumanQuiet(m, quietMs = 1500, maxWaitMs = 12000) {
  const started = now();
  while (!humanQuiet(m, quietMs)) {
    if (now() - started >= maxWaitMs) {
      throw Object.assign(new Error('请等你们说完后再让 Agent 加入'), { status: 409 });
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
}

// Only the host relays voice activity for local and subscribed human tracks.
// Interrupt the shared cloud speaker once, while both ASR streams stay subscribed.
async function speechActivity(m, body) {
  if (!m.discovery || !['listening', 'demo'].includes(m.status) || m.steppingOut ||
      (body.phaseId != null && body.phaseId !== m.phaseId)) return false;
  const speakers = [...new Set(Array.isArray(body.speakers) ? body.speakers : [])]
    .filter(id => m.translators.has(id));
  const hasFloorState = body.active === true || body.active === false;
  if (!speakers.length && body.active !== false) return false;
  const active = body.active === true && speakers.length > 0;
  const previous = m.activeHumanSpeakers || new Set();
  if (hasFloorState && active) {
    m.activeHumanSpeakers = new Set(speakers);
    m.lastHumanSpeechAt = now();
    m.humanSpeakingUntil = now() + 720;
    if (!previous.size || [...previous].sort().join(',') !== [...speakers].sort().join(',')) {
      mlog(m, 'human_speech_start', { speakers });
    }
  } else if (hasFloorState) {
    if (previous.size) mlog(m, 'human_speech_end', { speakers: [...previous] });
    m.activeHumanSpeakers = new Set();
    m.humanSpeakingUntil = now() + 350;
  }
  if (!m.demoId || (m.status !== 'demo' && !m.startingDemo)) return false;
  const shouldInterrupt = body.overlap === true && (hasFloorState ? active : speakers.length > 0);
  if (!shouldInterrupt || m.interrupting || now() - (m.lastCut || 0) < 650) return true;
  const agent = m.demoId;
  const interruptedAt = now();
  m.lastCut = now();
  m.interrupting = true;
  try {
    if (m.relay) m.relay.interrupt();
    else await interruptAgent(agent, m.channel);
    if ((m.status === 'demo' || m.startingDemo) && m.demoId === agent) {
      m.interruptions ??= new Set();
      for (const id of speakers) m.interruptions.add(id);
      mlog(m, 'interrupted', { speakers, elapsed:now()-interruptedAt });
    }
  } finally { if (agent === m.demoId) m.interrupting = false; }
  return true;
}

// Join fragments until a short pause. Keep speaker labels in the prompt, not the spoken answer.
function queueDialogue(m, lines) {
  if (!lines.length || m.steppingOut) return;
  const agentId = m.demoId;
  for (const line of lines) {
    const speaker = line.speaker;
    const text = line.from === m.demo.lang || !line.translated ? line.text : line.translated;
    if (m.dialogue.at(-1)?.speaker === speaker) m.dialogue.at(-1).text += ' ' + text;
    else m.dialogue.push({ speaker, text });
  }
  if (!m.dialogue.length) return;
  clearTimeout(m.turnTimer);
  const deadline = now() + 5500;
  async function deliver() {
    if (m.status !== 'demo' || m.demoId !== agentId || m.steppingOut) return;
    const remaining = (m.speechUntil || 0) - now();
    if (((remaining > 0 || m.relay?.transcribing) && now() < deadline) || m.interrupting) {
      m.turnTimer = setTimeout(deliver, Math.max(remaining, 120));
      return;
    }
    const turn = m.dialogue.splice(0);
    // Preserve both turns even if one participant gave a very long answer.
    const grouped = new Map();
    for (const row of turn) {
      const pieces = grouped.get(row.speaker) || [];
      pieces.push(row.text);
      grouped.delete(row.speaker);
      grouped.set(row.speaker, pieces);
    }
    const budget = Math.floor(2450 / grouped.size);
    const text = [...grouped].map(([id,parts]) => '[' + id + '] ' + parts.join(' ').slice(-budget)).join('\n');
    try {
      if (m.relay) await m.relay.reply(text);
      else await submitTranscript(agentId, m.channel, text, {conversational:true});
      if (m.demoId !== agentId || m.steppingOut) return;
      for (const row of turn) {
        const stream = m.translators.get(row.speaker);
        if (stream) stream.received = true;
      }
      m.dialogueError = false;
    } catch {
      if (m.demoId === agentId) m.dialogueError = true;
    }
  }
  m.turnTimer = setTimeout(deliver, 580);
}

function applyListenerHistory(m, h) {
  if (m.review && m.status === 'listening') {
    if (m.startingDemo) return;
    const draft = ingestReview(m.review, h.contents || []);
    if (draft) {
      m.brief = draft;
      m.summaryError = false;
      m.updatedAt = now();
    }
    return;
  }
  if (m.discovery && ['listening', 'demo'].includes(m.status)) {
    const {solution} = digestSolution(h.contents, m.solution);
    const transcript = m.lines.map(line => [line.text, line.translated].join(' ')).join('\n');
    const reviewed = reviewSolution(solution, transcript, m.language);
    if (JSON.stringify(reviewed) !== JSON.stringify(m.solution)) m.updatedAt = now();
    if (!m.startingDemo) {
      m.solution = reviewed;
      updateBoard(m.board,reviewed);
      publishBoard(m);
      // Keep the confirmed role for step-out and rejoin. A reader's book
      // question can change the meeting summary, not the agent being reviewed.
      if (m.status === 'listening') draftFromSpeech(m);
    }
  } else if (m.status === 'listening') {
    const {brief, lines} = digestHistory(h.contents || [], m.brief);
    if (JSON.stringify(brief) !== JSON.stringify(m.brief) || lines.length !== m.lines.length) m.updatedAt = now();
    if (!m.separate) {
      m.lines = lines;
      archiveHistory(m, h.contents, 'listener');
    }
    m.brief = retainLimits(brief, m.lines, m.language);
  }
}

async function pollListener(m) {
  const agentId = m.listenerId;
  if (!agentId || m.pollingListener || m.steppingOut || !['listening', 'demo'].includes(m.status)) return;
  const current = () => agentId === m.listenerId && m.status !== 'ended';
  m.pollingListener = true;
  try {
    const h = await getHistory(agentId);
    if (!current() || m.steppingOut) return;
    m.listenerGoneCount = 0;
    applyListenerHistory(m, h);
  } catch (e) {
    if (!current() || m.steppingOut) return;
    m.listenerGoneCount = e.status === 404 || /not found|STOPPED/i.test(e.message) ? (m.listenerGoneCount || 0) + 1 : 0;
    if (m.listenerGoneCount >= 3) {
      m.status = 'listener_gone';
      m.bookSearch?.close();
      m.phaseId++;
      clearTimeout(m.feedbackTimeout);
      releaseVoice(m);
      clearInterval(m.timer);
      clearTimeout(m.summaryTimer);
      await stopTranslations(m);
      mlog(m, 'agent_gone', {role: 'listener'});
    }
  } finally {
    m.pollingListener = false;
  }
}

// Single-channel calls expose a rolling history instead of individual V2V captions.
function archiveHistory(m, contents, source) {
  for (const entry of contents || []) {
    if (!entry.content || !['user','assistant'].includes(entry.role)) continue;
    if (source === 'listener' && entry.role !== 'user') continue;
    const id = entry.turn_id ?? entry.speech_start_ms ?? entry.content;
    const row = { text:entry.content };
    if (entry.role === 'assistant') row.who = m.demo?.name || 'Agent';
    m.transcript.set(source + '/' + entry.role + '/' + id, row);
  }
}

function collectReplies(m, contents) {
  // The user messages here echo the V2V transcript that was sent through /think.
  for (const reply of contents || []) {
    if (reply.role !== 'assistant' || !reply.content || reply.content === m.demo.greeting) continue;
    const replyKey = m.round + ':' + (reply.turn_id ?? reply.speech_start_ms ?? reply.content);
    const existing = m.transcript.get(replyKey);
    if (existing) existing.text = reply.content;
    else {
      const line = {replyKey, text:reply.content, who:m.demo.name, round:m.round};
      m.transcript.set(replyKey, line);
      m.lines.push(line);
    }
  }
  if (m.lines.length > 90) m.lines.splice(0, m.lines.length - 90);
}

async function pollDemo(m) {
  const agentId = m.demoId;
  if (!agentId || m.pollingDemo || m.steppingOut || m.status !== 'demo') return;
  const current = () => agentId === m.demoId && m.status === 'demo';
  m.pollingDemo = true;
  try {
    const h = await getHistory(agentId);
    if (!current() || m.steppingOut) return;
    m.goneCount = 0;
    if (m.discovery) {
      collectReplies(m, h.contents);
      return;
    }
    archiveHistory(m, h.contents, 'demo');
    const demoLines = (h.contents || []).map(c => ({text:c.content, who:c.role === 'assistant' ? m.demo.name : ''}));
    m.lines = [...m.meetingLines, {text:'—— ' + m.demo.name + ' 进入会议 ——', who:'system'}, ...demoLines];
    m.updatedAt = now();
  } catch (e) {
    if (!current() || m.steppingOut) return;
    m.goneCount = e.status === 404 || /not found|STOPPED/i.test(e.message) ? (m.goneCount || 0) + 1 : 0;
    if (m.goneCount >= 3) {
      m.status = 'demo_gone';
      m.bookSearch?.close();
      m.phaseId++;
      clearTimeout(m.feedbackTimeout);
      releaseVoice(m);
      clearInterval(m.timer);
      clearTimeout(m.summaryTimer);
      await stopTranslations(m);
      mlog(m, 'agent_gone', {role: 'demo'});
    }
  } finally {
    m.pollingDemo = false;
  }
}

function receiveCaptions(m, rows) {
  if (acceptsSpeech(m)) {
    const added = addCaptions(m,rows);
    if (added) {
      m.updatedAt = now();
      const fresh = m.lines.slice(-added).filter(line => !line.beforeDemo);
      if (m.status === 'demo') {
        queueDialogue(m, fresh);
        if (!m.relay || (m.board && !m.board.paused)) queueBrief(m);
      }
      else if (m.review && !m.startingDemo) addFeedback(m,fresh);
      else if (!m.startingDemo) {
        queueBrief(m);
        checkSceneRequest(m, fresh);
      }
    }
  }
}

async function startMeeting(language, target, discovery, relay = false) {
  const id = `m${rid()}`;
  const m = {
    id, channel: `zwm_${rid(3)}`, inviteToken: rid(6), status: 'starting', nextGuest: M_UID.host + 1,
    translateTo: translationPair(language,target) ? target : '', translators:new Map(), nextTranslator:1750,
    discovery, solution: discovery ? cleanSolution({}) : null,
    round:0, phaseId:0, transcript:new Map(), revisions:[],
    language, listenerId: null, demoId: null, demoMuted: false, brief: emptyBrief(language), overrides: {}, lines: [], meetingLines: [], demo: null, call: null,
    events: [], createdAt: now(), updatedAt: now(), hostSeenAt: now(),
    activeHumanSpeakers: new Set(), lastHumanSpeechAt: 0, humanSpeakingUntil: 0,
  };
  // In solution meetings, independent speech streams continue across the agent handoff.
  m.separate = Boolean(m.translateTo || discovery);
  m.captionTarget = m.translateTo || (language === 'zh' ? 'en' : 'zh');
  if (relay) {
    if (!relayEnabled() || !discovery || target) throw Object.assign(new Error('Backup unavailable'), {status:409});
    m.source = 'relay';
    m.status = 'listening';
    m.relay = new RelayRoom(m, row => receiveCaptions(m, [row]));
    meetings.set(id,m);
    mlog(m,'meeting_start',{mode:m.source});
    return m;
  }
  if (m.separate) {
    try { await startTranslation(m, M_UID.host, language, m.captionTarget); }
    catch {
      const reason = discovery ? '分人字幕连接失败，请重新进入会议' : '同传暂不可用，请关闭同传后重试';
      throw Object.assign(new Error(reason), {status:503});
    }
  }
  let joined;
  try {
    joined = await joinAgent({
      name: `zwm-${id}-listen`, channel: m.channel, agentUid: M_UID.listener, userUid: M_UID.host,
      persona: listenerPersona(language, discovery),
      // In translation mode the listener only processes /think; avoid hearing speech twice.
      extra: {
        remoteUids: m.separate ? ['99001'] : ['*'],
        // No human UID is subscribed in /think mode. Host heartbeats govern cleanup.
        idleTimeout: m.separate ? 3660 : undefined,
        skipBraces: true, noInterrupt: true, maxTokens: 1000, temperature: 0.2,
      },
    });
  } catch (err) {
    await stopTranslations(m);
    throw err;
  }
  meetings.set(id, m);
  m.source = joined.mode;
  m.listenerId = joined.agent_id;
  m.status = 'listening';
  m.timer = setInterval(() => {
    pollListener(m);
    pollDemo(m);
  }, 2500);
  mlog(m, 'meeting_start', { listener: m.listenerId, mode: joined.mode });
  return m;
}

function resetDemoAudio(m) {
  clearTimeout(m.turnTimer);
  m.dialogue = [];
  m.speechUntil = m.lastCut = 0;
  m.dialogueError = m.interrupting = false;
  m.interruptions = new Set();
  for (const stream of m.translators.values()) stream.received = false;
}

async function stepOut(m) {
  const oldId = m.demoId;
  m.steppingOut = true;
  clearTimeout(m.turnTimer);
  let newId;
  try {
    // Stop the current utterance promptly. The demo is retired only after the
    // silent editor is ready, so a failed handoff can be retried in this room.
    const stop = m.relay ? m.relay.interrupt() : interruptAgent(oldId,m.channel).catch(()=>{});
    const listenerId = m.listenerId;
    if (!m.relay && !listenerId) {
      const listener = await joinAgent({
        name:'zwm-' + m.id + '-review-' + rid(2),
        channel:m.channel, agentUid:M_UID.listener, userUid:M_UID.host,
        persona:reviewPersona(m.language),
        extra:{remoteUids:['99001'],idleTimeout:3660,skipBraces:true,noInterrupt:true,maxTokens:900,temperature:0.2},
      });
      m.listenerId = listener.agent_id;
      newId = listener.agent_id;
    } else if (!m.relay) {
      await updateAgent(listenerId, { voice: m.demo?.voice, lang: m.language, systemPrompt: reviewPersona(m.language).systemPrompt });
    }
    await stop;
    if (m.status !== 'demo' || m.demoId !== oldId) throw Object.assign(new Error('会议已结束'),{status:409});
    await captureFinalHistory(m, oldId, 'demo');
    try { if (!m.relay) await leaveAgent(oldId); }
    catch (err) { if (err.status !== 404) throw err; }
    newId = null;
    if (m.status !== 'demo' || m.demoId !== oldId) throw Object.assign(new Error('会议已结束'),{status:409});
    m.review = beginReview(m);
    m.trialMemory = carryTrial(m);
    m.bookSearch?.close();
    m.bookSearch = null;
    m.demo = m.demoId = null;
    m.status = 'listening';
    m.phaseId++;
    m.overrides = {};
    m.goneCount = m.lastSummary = 0;
    m.summaryError = false;
    resetDemoAudio(m);
    m.lines.push({who:'system',event:'review',round:m.round,name:m.review.name,text:'—— ' + m.review.name + ' ——'});
    m.transcript.set('review/' + m.round, m.lines.at(-1));
    m.updatedAt = now();
    mlog(m,'review_start',{round:m.round});
  } finally {
    m.steppingOut = false;
    if (newId) await leaveAgent(newId).catch(()=>{});
  }
}

function addFeedback(m, rows) {
  if (!rows.length) return;
  const review = m.review;
  for (const row of rows) {
    const text = row.from === m.language || !row.translated ? row.text : row.translated;
    review.feedback.push({speaker:row.speaker,text:text.slice(0,480)});
  }
  review.feedback = review.feedback.slice(-36);
  review.sequence++;
  m.summaryError = false;
  clearTimeout(m.feedbackTimeout);
  m.feedbackTimeout = setTimeout(()=>{
    if (m.review === review && review.sequence !== review.processed) m.summaryError = true;
  },18000);
  queueBrief(m);
}

// Store only fields the host touched. Subsequent voice updates still fill all other fields.
function applyEdits(m, edits) {
  const changes = { ...edits };
  if ('next_step' in changes && !('goal' in changes)) changes.goal = changes.next_step;
  const cleaned = cleanBrief(changes, { ...m.brief, ...m.overrides });
  for (const field of Object.keys(changes)) {
    if ((Object.hasOwn(m.brief, field) || (m.discovery && field === 'skills')) && field !== 'ready') m.overrides[field] = cleaned[field];
  }
  return cleanBrief(m.overrides, m.brief);
}

async function confirmMeeting(m, body) {
  if (m.status === 'demo' || m.status === 'calling') throw Object.assign(new Error('已经造好了'), { status: 409 });
  if (m.review && (body.phaseId !== m.phaseId || body.reviewSequence !== m.review.sequence ||
      body.processed !== m.review.processed || (m.review.sequence !== m.review.processed && !m.summaryError) || body.phone)) {
    throw Object.assign(new Error('修改建议已更新，请核对后再邀请'), {status:409});
  }
  const edits = body.brief && typeof body.brief === 'object' ? body.brief : {};
  const brief = applyEdits(m, edits);
  if (!brief.goal && !brief.next_step) {
    const reason = m.discovery ? '请补一句希望 Agent 和谁一起做什么' : '还没听出「电话里让 AI 做什么」，先多聊两句或手动填上';
    throw Object.assign(new Error(reason), { status: 400 });
  }
  const preferredVoice = body.voice || m.review?.voice;
  const cfg = m.discovery ? sceneConfig(brief, preferredVoice) : briefToConfig(brief, { voice: body.voice });
  if (m.board) cfg.persona += boardInstructions(m.board, brief);
  const useRoomVoice = preferredVoice === liveVoiceId;
  if (m.relay && body.phone) throw Object.assign(new Error('Voice room only'), {status:409});
  if (m.relay && !useRoomVoice && (preferredVoice !== CLONED_VOICE || cfg.voice !== CLONED_VOICE)) {
    cfg.voice = 'fish';
    cfg.voiceLabel = 'Fish Audio';
  }
  const nextRound = m.round + 1;
  const demoUid = M_UID.demo + (m.round % 2);
  const changes = m.review ? compareBriefs(m.review.base, brief) : [];
  const approved = { ...m.approved };
  for (const {field,after} of changes) approved[field]=after;
  if (m.review && !changes.some(c => c.field==='greeting')) {
    cfg.greeting = cfg.lang==='en' ? 'I’m back. Let’s try that again.' : '我回来了。咱们再试一次吧。';
  }
  if (useRoomVoice && (!m.discovery || body.phone || !body.sampleId)) {
    throw Object.assign(new Error('请在本场方案会确认自己的声音'), { status:400 });
  }
  const roomTts = useRoomVoice ? roomVoiceSettings(m, body.sampleId) : undefined;
  if (roomTts) {
    cfg.voice = liveVoiceId;
    cfg.voiceLabel = cfg.lang === 'en' ? 'Live mic sample' : '本场采样';
    cfg.greeting = (cfg.lang === 'en' ? 'I’m an AI using the host’s sampled voice. ' : '我是用主持人现场音色说话的 AI。') + cfg.greeting;
  }
  const persona = { voice: cfg.voice, lang: cfg.lang, greeting: cfg.greeting,
    systemPrompt: m.review ? returnPrompt(cfg,m.trialMemory,approved) :
      m.discovery ? cfg.persona : demoPrompt(cfg, { tools: false, meeting: true }) };
  const phone = String(body.phone || '').replace(/[^\d+]/g, '');
  // Use the host-reviewed fields. A poll completing mid-join must not change that snapshot.
  m.meetingLines = m.lines.slice();

  // Do not start an Agent while either human is still holding the floor. The
  // browser reports speech activity for both participants, and this server
  // check closes the race between the countdown and the actual join request.
  await waitForHumanQuiet(m);

  if (phone) {
    if (!isOutboundReady()) throw Object.assign(new Error('还没配外呼主叫号码（SIP_FROM_NUMBER）。先点「在会议里试听」'), { status: 501 });
    if (!/^\+\d{8,15}$/.test(phone)) throw Object.assign(new Error('号码要带国家码，例如 +16505550123'), { status: 400 });
    const call = await dialPhone({ to: phone, channel: `zwc_${rid(3)}`, agentUid: 3001, persona, gatewayUid: String(M_UID.sipGateway) });
    m.call = { to: phone.slice(0, 4) + '****' + phone.slice(-2), agentId: call.agent_id || call.agentId || null, at: now() };
    m.status = 'calling';
    clearInterval(m.timer);
    mlog(m, 'dial', { to: m.call.to, voice: cfg.voice });
  } else {
    // 没有号码：新助手直接进这个会议房间，大家当场跟它聊
    const books = m.discovery && cfg.reading ? createBookSearch({
      baseUrl:config.publicBaseUrl, sessionId:m.id, apiKey:config.exaKey, lang:cfg.lang,
    }) : null;
    if (books) persona.systemPrompt += '\n' + books.instructions;
    const joined = m.relay ? {agent_id:'relay-' + nextRound} : await joinAgent({
      name: `zwm-${m.id}-demo-${nextRound}-${rid(2)}`, channel: m.channel, agentUid: demoUid, userUid: M_UID.host,
      persona: m.discovery ? {...persona, greeting:''} : persona,
      tools: books ? [books.definition] : [],
      extra: m.discovery
        ? { remoteUids:['99001'], idleTimeout:3660, maxTokens:books ? 300 : 160, temperature:0.5, roomTts }
        : { remoteUids:['*'] },
    }).catch(err => {
      if (roomTts) throw Object.assign(new Error('现场音色接入失败，请重试或取消。'), { status:502 });
      throw err;
    });
    if (m.status === 'ended') {
      if (!m.relay) await leaveAgent(joined.agent_id).catch(() => {});
      throw Object.assign(new Error('会议不存在或已结束'), {status: 404});
    }
    if (m.discovery) {
      m.demoId = joined.agent_id;
      // Joining can take longer than a normal pause. Check the floor again
      // before the first spoken word, and interrupt the greeting if someone
      // starts talking during this final handoff window.
      try {
        await waitForHumanQuiet(m, 1100, 8000);
        // Text-driven agents have no remote audio UID. Explicitly start the spoken opening.
        if (!m.relay) await speak(joined.agent_id, cfg.greeting);
        if (m.status === 'ended') throw Object.assign(new Error('会议不存在或已结束'), {status:404});
      } catch (error) {
        if (!m.relay) await leaveAgent(joined.agent_id).catch(() => {});
        m.demoId = null;
        throw error;
      }
      resetDemoAudio(m);
      m.summaryError = false;
      m.demoUid = demoUid;
      m.bookSearch = books;
      m.round = nextRound;
      m.phaseId++;
      m.lines.push({ text: '—— ' + cfg.name + ' ——', who:'system', event:'entered', round:m.round, name:cfg.name });
      m.transcript.set('entered/' + m.round, m.lines.at(-1));
      m.lines.push({ text:cfg.greeting, who:cfg.name, round:m.round });
      m.transcript.set('opening/' + m.round, m.lines.at(-1));
      if (m.review) {
        m.revisions.push({ round:m.round, changes });
        m.approved = approved;
        // Keep the host's private summary aligned with the version they accepted.
        Object.assign(m.solution, {
          demoRole:brief.customer, demoName:cfg.name, demoTask:brief.next_step,
          demoSkills:cfg.skills.join('；'), demoGreeting:cfg.greeting, demoAudience:brief.callee,
          demoLanguage:cfg.lang, demoStyle:brief.tone, demoLimits:brief.limits.join('；'),
          demoContext:brief.selling_points.join('；'),
          demoIdea:[brief.next_step,brief.limits.join('；'),brief.tone].filter(Boolean).join(' · '),
        });
      }
      m.review = null;
      clearTimeout(m.feedbackTimeout);
    }
    m.demoId = joined.agent_id;
    m.status = 'demo';
    m.goneCount = 0;
    mlog(m, 'demo_in_room', { name: cfg.name, voice: cfg.voice, round:m.round });
  }
  m.demo = cfg;
  m.demoMuted = false;
  m.relay?.enter(persona.systemPrompt);
  if (!useRoomVoice) releaseVoice(m);
  m.brief = brief;
  clearTimeout(m.summaryTimer);
  clearTimeout(m.reviewTimer);
  m.summaryTimer = m.reviewTimer = null;
  m.recheckDraft = false;
  if (m.separate && (!m.discovery || m.status !== 'demo')) {
    m.readouts?.clear();
    await stopTranslations(m);
  }
  // Keep the silent builder in the room. It will receive the review prompt
  // after the demo steps out and can prepare the next version in the same call.
  return m;
}

// A host can step out between two history polls. Read the final available turn before leave.
async function captureFinalHistory(m, id, role) {
  if (!id || m.source !== 'live') return;
  try {
    const {contents} = await getHistory(id, AbortSignal.timeout(2200));
    if (role === 'demo') {
      if (id !== m.demoId || !m.demo) return;
      if (m.discovery) collectReplies(m, contents);
      else archiveHistory(m, contents, 'demo');
    } else if (!m.discovery) {
      if (!m.separate) archiveHistory(m, contents, 'listener');
      m.brief = digestHistory(contents, m.brief).brief;
    } else if (m.review) {
      m.brief = ingestReview(m.review, contents || []) || m.brief;
    } else {
      const {solution} = digestSolution(contents, m.solution);
      const transcript = [...m.transcript.values()].filter(l => l.speaker)
        .map(l => [l.text,l.translated].join(' ')).join('\n');
      m.solution = reviewSolution(solution, transcript, m.language);
      updateBoard(m.board,m.solution);
      publishBoard(m);
    }
  } catch {
    m.partial = true;
    console.warn('[archive] Last history poll unavailable', role);
  }
}

async function endMeeting(m) {
  if (m.status === 'ended') return;
  clearInterval(m.timer);
  m.status = 'ended';
  if (m.relay) {
    m.relay.close();
    m.demoId = null;
  }
  m.bookSearch?.close();
  m.bookSearch = null;
  m.phaseId++;
  clearTimeout(m.feedbackTimeout);
  releaseVoice(m);
  m.readouts?.clear();
  clearTimeout(m.summaryTimer);
  clearTimeout(m.reviewTimer);
  clearTimeout(m.turnTimer);
  await Promise.all([
    captureFinalHistory(m, m.listenerId, 'listener'),
    captureFinalHistory(m, m.demoId, 'demo'),
  ]);
  closeBoard(m);
  await Promise.all([stopTranslations(m), leaveAgent(m.listenerId), leaveAgent(m.demoId)].map((p) => p.catch(() => {})));
  m.listenerId = null;
  m.demoId = null;
  mlog(m, 'meeting_end');
  archiveMeeting(m);
}

setInterval(() => {
  for (const [id, m] of meetings) {
    if (now() - m.createdAt > 60 * 60 * 1000 || (m.separate && now() - m.hostSeenAt > 100000)) {
      endMeeting(m).catch(() => {});
      meetings.delete(id);
    }
  }
}, 60 * 1000).unref();

async function handleMeeting(req, res, url, p, mth) {
  if (mth === 'POST' && p === '/api/meeting/start') {
    const body = await readBody(req);
    const m = await startMeeting(languageCode(body.lang), body.translateTo, body.mode === 'solution', body.relay === true);
    return send(res, 200, { meeting: meetingView(m, { host: true }), rtc: rtcFor(m, M_UID.host), role: 'host' });
  }
  const r = p.match(/^\/api\/meeting\/([\w-]+)(?:\/([\w-]+))?$/);
  if (!r) return false;
  const m = meetings.get(r[1]);
  if (!m) return send(res, 404, { error: '会议不存在或已结束' });
  const action = r[2] || '';
  const isGuest = url.searchParams.get('t') === m.inviteToken;
  if (req.zwHost && !isGuest) m.hostSeenAt = now();
  if (mth === 'GET' && !action) return send(res, 200, { meeting: meetingView(m, { host: !isGuest }) });
  if (action === 'board' && m.discovery && (isGuest || req.zwHost)) {
    if (mth === 'GET') return send(res,200,{board:m.board || null});
    if (mth !== 'POST') return send(res,405,{error:'POST required'});
    const op = await readBody(req);
    if (!acceptsSpeech(m)) return send(res,409,{error:'Meeting closed'});
    if (op?.action === 'open') {
      if (isGuest) return send(res,403,{error:'Host only'});
      if (!m.board) {
        m.board = createBoard();
        if (m.lines.some(l => l.speaker) && !m.review) queueBrief(m);
      }
    } else {
      if (!m.board) return send(res,409,{error:'Board closed'});
      try {
        if (op?.action === 'apply') {
          if (isGuest) return send(res,403,{error:'Host only'});
          const board = applyAgentPatch(m.board,op);
          if (!op.dryRun) publishBoard(m);
          return send(res,200,{board});
        }
        changeBoard(m.board,op,!isGuest);
      }
      catch (error) { return send(res,error.status || 400,{error:'Board update failed'}); }
      if (op.action === 'restore' || (op.action === 'pause' && !m.board.paused)) {
        updateBoard(m.board,m.solution);
        if (!m.review && m.lines.some(l => l.speaker)) queueBrief(m);
      }
    }
    const delta = publishBoard(m);
    if (delta && op.since === delta.from) return send(res,200,{delta});
    return send(res,200,{board:m.board});
  }
  if (mth === 'POST' && action === 'join') {
    if (m.status === 'ended') return send(res, 404, { error: '会议不存在或已结束' });
    if (req.zwHost && !isGuest) return send(res, 200, { meeting: meetingView(m, { host: true }), rtc: rtcFor(m, M_UID.host), role: 'host' });
    const uid = m.nextGuest++;
    if (m.separate && !m.relay && acceptsSpeech(m)) {
      const opts = await readBody(req);
      const source = !m.translateTo || opts.spoken === m.language ? m.language : m.translateTo;
      m.speakers ??= new Map();
      m.speakers.set(uid, source);
    }
    mlog(m, 'guest_join', { uid });
    return send(res, 200, { meeting: meetingView(m), rtc: rtcFor(m, uid), role: 'guest' });
  }
  if (mth === 'POST' && action === 'readout' && m.translateTo) {
    const {key}=await readBody(req);
    const audio=await translatedAudio(m,key).catch(()=>null);
    if (!audio) return send(res,404,{error:'Audio unavailable'});
    res.writeHead(200,{'Content-Type':'audio/mpeg','Content-Length':audio.length,'Cache-Control':'private, no-store'});
    return res.end(audio);
  }
  if (isGuest || !req.zwHost) return send(res, 403, { error: '只有主持人能操作' });
  if (mth === 'POST' && action === 'sample') {
    return previewVoice(m, req, res, url.searchParams.get('lang'));
  }
  const body = mth === 'POST' ? await readBody(req) : {};
  if (mth === 'POST' && action === 'demo-mute') {
    if (!m.discovery || m.status !== 'demo' || !m.demoId || body.phaseId !== m.phaseId) {
      return send(res,409,{error:'演示阶段已更新'});
    }
    m.demoMuted = body.muted === true;
    if (m.demoMuted && m.relay) m.relay.interrupt();
    else if (m.demoMuted) await interruptAgent(m.demoId, m.channel).catch(() => {});
    m.updatedAt = now();
    mlog(m, m.demoMuted ? 'demo_muted' : 'demo_unmuted');
    return send(res,200,{meeting:meetingView(m,{host:true})});
  }
  if (mth === 'POST' && action === 'review') {
    if (!m.discovery || m.status !== 'demo' || !m.demoId || m.steppingOut || m.startingDemo || body.phaseId !== m.phaseId)
      return send(res,409,{error:'会议阶段已更新'});
    await stepOut(m);
    return send(res,200,{meeting:meetingView(m,{host:true})});
  }
  if (mth === 'POST' && action === 'activity') {
    return send(res, 200, { accepted:await speechActivity(m, body) });
  }
  if (mth === 'POST' && action === 'clearSample') {
    if (m.startingDemo || m.sampling || m.status !== 'listening') return send(res,409,{error:'Busy'});
    releaseVoice(m);
    return send(res,200,{ok:true});
  }
  if (mth === 'POST' && action === 'interpret' && m.separate && !m.relay) {
    const speaker = Number(body.speaker);
    const from = m.speakers?.get(speaker);
    if (!from || !acceptsSpeech(m)) return send(res, 409, {error:'No active speaker'});
    if (body.stop) {
      await stopTranslations(m, speaker);
      m.speakers.delete(speaker);
    }
    else if (!m.translators.has(speaker)) {
      if (m.translators.size >= 3) return send(res, 409, {error:'Three speakers already connected'});
      try {
        await startTranslation(m, speaker, from, from === m.language ? m.captionTarget : m.language);
        m.translationError = false;
      } catch { m.translationError = true; }
    }
    return send(res, 200, {meeting:meetingView(m,{host:true})});
  }
  if (mth === 'POST' && action === 'captions' && m.separate && !m.relay) {
    receiveCaptions(m,body.rows);
    return send(res, 200, {ok:true});
  }
  if (mth === 'POST' && action === 'brief') {
    if (m.startingDemo || m.status !== 'listening' || (m.review && body.phaseId !== m.phaseId))
      return send(res, 409, { error: '会议阶段已更新' });
    if (body.boardNotes) {
      if (!m.board || body.phaseId !== m.phaseId || JSON.stringify(body.boardNotes) !== JSON.stringify(confirmedNotes(m.board))) {
        return send(res,409,{error:'Board updated'});
      }
      const materials = cleanBrief(body.brief || {},cleanBrief(m.overrides,m.brief)).selling_points;
      const prior = materials.filter(text=>!m.appliedNotes?.includes(text));
      const imported = body.boardNotes.filter(text=>!prior.includes(text));
      if (prior.length + imported.length > 12) return send(res,413,{error:'Too many notes'});
      applyEdits(m, {selling_points:[...prior,...imported]});
      m.appliedNotes = imported;
    } else applyEdits(m, body.brief || {});
    m.updatedAt = now();
    return send(res, 200, { meeting: meetingView(m, { host: true }) });
  }
  if (mth === 'POST' && action === 'confirm') {
    if (m.startingDemo || m.sampling || m.status !== 'listening') return send(res, 409, { error: '已经造好了' });
    m.startingDemo = true;
    try {
      await confirmMeeting(m, body);
      return send(res, 200, { meeting: meetingView(m, { host: true }) });
    } finally {
      m.startingDemo = false;
    }
  }
  if (mth === 'POST' && action === 'end') {
    if (m.separate && !m.relay && acceptsSpeech(m) && Array.isArray(body.rows)) {
      // Final captions can still be waiting for the dialogue debounce when the host leaves.
      addCaptions(m, body.rows.slice(0,30));
      addCaptions(m, body.rows.slice(30,60));
    }
    await endMeeting(m);
    return send(res, 200, { meeting: meetingView(m, { host: true }) });
  }
  return send(res, 404, { error: 'unknown action' });
}

// ---------- 口令门：设了 ACCESS_CODE 就只有知道口令的人能打开页面、开通话 ----------
// 声网云端的工具回调 /tools/* 不走口令（它们自带 X-Tool-Auth 暗号），健康检查 /healthz 也放行。
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const GATE_COOKIE = ACCESS_CODE ? crypto.createHash('sha256').update(`zw:${ACCESS_CODE}`).digest('hex').slice(0, 32) : '';
function passesGate(req, url) {
  if (!ACCESS_CODE) { req.zwHost = true; return true; }
  const p = url.pathname;
  if (p === '/healthz' || p.startsWith('/tools/')) return true;
  if (p === '/i18n.mjs' || p === '/solution.mjs' || p === '/captions.mjs' || /^\/locales\/[a-z-]+\.mjs$/.test(p)) return true;
  const cookie = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('zw_gate='));
  if (cookie === `zw_gate=${GATE_COOKIE}`) { req.zwHost = true; return true; }
  // A fresh host link must pass the gate before requesting microphone access.
  if (p === '/meeting.html' && url.searchParams.get('new') === '1') return false;
  // Guests can view their room and collaborate on its shared board.
  if (p === '/whiteboard.mjs' || p === '/whiteboard.css') return true;
  if (['/meeting.html', '/meeting.js', '/meeting-audio.mjs', '/relay-audio.mjs', '/relay-input.mjs', '/recorder.mjs', '/style.css'].includes(p) || p.startsWith('/vendor/') || p.startsWith('/art/')) return true;
  const mm = p.match(/^\/api\/meeting\/([\w-]+)(?:\/(join|readout|board))?$/);
  const m = mm && meetings.get(mm[1]);
  return Boolean(m && url.searchParams.get('t') === m.inviteToken && (req.method === 'GET' ? !mm[2] || mm[2] === 'board' : req.method === 'POST' && Boolean(mm[2])));
}
const GATE_PAGE = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title data-i18n="brand">聆听者</title><script type="module" src="/i18n.mjs"></script><style>
:root{color-scheme:light}
body{margin:0;min-height:100vh;display:grid;place-items:center;color:#2b2118;font:17px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;background:#faf3e6 radial-gradient(#e6dbc6 1.2px,transparent 1.3px) 0 0/22px 22px;-webkit-font-smoothing:antialiased}
form{background:#fffdf7;border:2px solid #2b2118;box-shadow:0 6px 0 #2b2118;border-radius:28px;padding:20px 26px 28px;width:min(380px,calc(100vw - 32px));box-sizing:border-box;text-align:center}
.art{width:260px;height:196px;margin:0 auto;background:url(/art/hero.webp) center/contain no-repeat}
h1{font-size:30px;font-weight:900;margin:6px 0 2px}p.sub{color:#6b5d4f;font-size:16px;margin:0 0 20px}
input{width:100%;box-sizing:border-box;font:inherit;padding:12px 14px;border:2px solid #2b2118;border-radius:14px;background:#fffbea;color:#2b2118;text-align:center;letter-spacing:.08em}
input:focus{outline:none;box-shadow:0 0 0 4px rgba(90,169,230,.35)}
button{margin-top:14px;width:100%;min-height:52px;font:inherit;font-weight:700;border:2px solid #2b2118;border-radius:16px;background:#f08a2c;color:#2b2118;cursor:pointer;box-shadow:0 4px 0 #2b2118;transition:transform .1s,box-shadow .1s}
button:active{transform:translateY(3px);box-shadow:0 1px 0 #2b2118}p.err{color:#b8321f;font-weight:700;font-size:15px;margin:14px 0 0}</style>
<style>#uiLanguage{font:600 15px/1.3 system-ui;color:#2b2118;background:#fffbea;border:2px solid;border-radius:18px;padding:7px 11px;cursor:pointer;display:block;margin-left:auto}.art{max-width:100%}body{margin:0}</style>
<form id="gate" method="post" action="/__gate">
<select id="uiLanguage" aria-label="界面语言"></select>
<div class="art" role="img" data-i18n-aria-label="heroAlt" aria-label="戴耳麦的笑脸小电脑和橘猫"></div>
<h1 data-i18n="brand">聆听者</h1><p class="sub" data-i18n="gateIntro">输入口令后继续</p>
<input name="code" type="password" autofocus autocomplete="current-password" data-i18n-aria-label="passcode" data-i18n-placeholder="passcode" aria-label="口令" placeholder="口令"><button data-i18n="continue">继续</button>__ERR__</form></html>`;
async function handleGate(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/__gate') {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 2000) break; }
    const code = new URLSearchParams(raw).get('code') || '';
    const ok = Buffer.byteLength(code) === Buffer.byteLength(ACCESS_CODE) && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(ACCESS_CODE));
    if (ok) {
      const dest = new URLSearchParams();
      for (const k of ['lang', 'demoLang']) {
        const lang = languageCode(url.searchParams.get(k), '');
        if (lang) dest.set(k, lang);
      }
      if (url.searchParams.has('try')) dest.set('try', url.searchParams.get('try').slice(0, 100));
      let page = '/';
      if (url.searchParams.get('new') === '1') {
        page = '/meeting.html';
        dest.set('new','1');
        if (url.searchParams.get('backup') === '1' && relayEnabled()) dest.set('backup','1');
        if (url.searchParams.get('mode') === 'demo') dest.set('mode','demo');
        const target = url.searchParams.get('translate');
        if (Object.hasOwn(languages, target)) dest.set('translate',target);
      }
      res.writeHead(303, { Location: dest.size ? page + '?' + dest : page, 'Set-Cookie': `zw_gate=${GATE_COOKIE}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
      return res.end();
    }
    await new Promise((r) => setTimeout(r, 800)); // 猜口令慢一点
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(GATE_PAGE.replace('__ERR__', '<p class="err" role="alert" data-i18n="wrongCode">口令不对，再试一次</p>'));
  }
  if (url.pathname.startsWith('/api/')) return send(res, 401, { error: '需要口令' });
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end(GATE_PAGE.replace('__ERR__', ''));
}

const route = (re, pathname) => pathname.match(re);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;
    if (m === 'POST' && p === '/llm/v1/chat/completions') {
      return await handleCustomLlm(req, res, readBody);
    }
    if (!passesGate(req, url)) return handleGate(req, res, url);
    const roomTts = p.match(/^\/tools\/room-voice\/(m[\da-f]+)$/);
    if (m === 'POST' && roomTts) return await roomSpeech(meetings.get(roomTts[1]), req, res, readBody);
    if (m === 'POST' && p === '/tools/book') {
      const room = meetings.get(url.searchParams.get('sid'));
      const books = room?.bookSearch;
      if (!books?.authorized(req.headers['x-tool-auth'])) return send(res, 401, {error:'unauthorized'});
      const args = await readBody(req);
      const active = () => room.status === 'demo' && !room.steppingOut && room.bookSearch === books;
      if (!active()) return send(res, 409, {error:'inactive'});
      const result = await books.search(args);
      if (!active()) return send(res, 409, {error:'inactive'});
      return send(res, 200, result);
    }

    if (m === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
    if (m === 'GET' && p === '/api/status') return send(res, 200, statusInfo());
    if (m === 'GET' && p === '/api/voice-preview') {
      if (!statusInfo().clone?.preview) return send(res, 404, { error: '暂无试听' });
      const mp3 = fs.readFileSync(clonePreview);
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), mp3.length - 1) : mp3.length - 1;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + mp3.length });
        return res.end();
      }
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'audio/mpeg', 'Content-Length': end - start + 1,
        'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + mp3.length } : {}),
      });
      return res.end(mp3.subarray(start, end + 1));
    }

    if (m === 'POST' && p === '/api/solution') {
      const body = await readBody(req);
      const notes = String(body.notes || '').trim();
      if (!notes) return send(res,400,{error:'请先贴会议记录或说一句需求'});
      if (notes.length > 3000) return send(res,413,{error:'请求太大'});
      if (!isAgoraReady()) return send(res,503,{error:'语音服务暂时无法连接，请稍后再试。'});
      const lang = languageCode(body.lang);
      const draft = await extractBrief(notes, { lang, discovery:true });
      return send(res,200,{solution:reviewSolution(draft,notes,lang)});
    }
    if (p.startsWith('/api/meeting/')) {
      const handled = await handleMeeting(req, res, url, p, m);
      if (handled !== false) return;
    }

    if (m === 'POST' && p === '/api/call/start') {
      const body = await readBody(req);
      const kind = ['builder', 'notes', 'try', 'rehearsal'].includes(body.kind) ? body.kind : 'builder';
      const lang = languageCode(body.lang);
      const s = await startCall(req, { kind, lang, demoLang: languageCode(body.demoLang, lang),
        notes: body.notes, usecaseId: body.usecaseId, useClone: body.useClone === true });
      return send(res, 200, {
        session: view(s),
        rtc: { appId: config.agoraAppId, channel: s.channel, uid: s.userUid, token: buildToken(s.channel, s.userUid) },
      });
    }

    let r;
    if ((r = route(/^\/api\/session\/([\w-]+)(?:\/(\w+))?$/, p))) {
      const s = sessions.get(r[1]);
      if (!s) return send(res, 404, { error: '通话不存在或已过期' });
      const action = r[2];
      if (m === 'GET' && !action) return send(res, 200, { session: view(s) });
      if (m !== 'POST') return send(res, 405, { error: 'method' });
      const body = await readBody(req);
      if (action === 'build') {
        if (s.status === 'ready_to_switch') return send(res, 200, { session: view(s), config: s.pending, duplicate: true });
        const cfg = await buildFromRelay(s, body);
        return send(res, 200, { session: view(s), config: cfg });
      }
      if (action === 'switch') { const rec = await switchToDemo(s); return send(res, 200, { session: view(s), switch: rec }); }
      if (action === 'recall') { const rec = await recallBuilder(s, body.complaint); return send(res, 200, { session: view(s), switch: rec }); }
      if (action === 'save') { const card = saveUsecase(s, body.title); return send(res, 200, { session: view(s), card: publicCard(card) }); }
      if (action === 'hangup') { await hangup(s); return send(res, 200, { session: view(s) }); }
      if (action === 'dial') {
        if (!isOutboundReady()) return send(res, 501, { error: '还没配外呼主叫号码（SIP_FROM_NUMBER），先用网页/扫码试打' });
        const to = String(body.phone || '').replace(/[^\d+]/g, '');
        if (!/^\+\d{8,15}$/.test(to)) return send(res, 400, { error: '手机号要带国家码，例如 +8613800000000' });
        const cfg = s.demo;
        if (!cfg) return send(res, 409, { error: '先造好助手再拨号' });
        const call = await dialPhone({ to, channel: `call_${rid(3)}`, agentUid: 3001, persona: personaOf(cfg) });
        log(s, 'dial', { to: to.slice(0, 4) + '****' + to.slice(-2) });
        return send(res, 200, { session: view(s), call });
      }
      return send(res, 404, { error: 'unknown action' });
    }

    // 声网云端回调（llm.tools）：必须公网 HTTPS，带 X-Tool-Auth
    if ((m === 'POST' && p.startsWith('/tools/')) || (m === 'GET' && p === '/tools/lab-result')) {
      if (req.headers['x-tool-auth'] !== config.toolAuthSecret) return send(res, 401, { ok: false, error: 'unauthorized' });
      // 提示词实验室：只记录工具参数，不碰真实会话（tests/prompt-lab.mjs 用）
      if (p === '/tools/lab') {
        const run = String(url.searchParams.get('sid') || '').slice(0, 64);
        const args = await readBody(req);
        const list = labCalls.get(run) || [];
        list.push({ tool: url.searchParams.get('tool') || '', args, at: now() });
        labCalls.set(run, list.slice(-20));
        return send(res, 200, url.searchParams.get('tool') === 'callbuilder' ? { ok: true } : { ready: true, name: args.name || '' });
      }
      if (p === '/tools/lab-result') return send(res, 200, { calls: labCalls.get(String(url.searchParams.get('sid') || '')) || [] });
      const s = sessions.get(url.searchParams.get('sid'));
      if (!s) return send(res, 404, { ok: false, error: '通话已结束' });
      const args = await readBody(req);
      log(s, `tool_${p.slice(7)}`, { args: Object.keys(args) });
      if (p === '/tools/buildagent') {
        if (s.role !== 'builder') return send(res, 409, { ok: false, error: '现在接电话的不是预演助手，不能造' });
        if (s.pending && s.status === 'ready_to_switch') return send(res, 200, { ready: true, name: s.pending.name });
        const filled = value => typeof value === 'string' && !/^(?:无|未定|none|unknown|n\/a)?$/i.test(value.trim());
        if (!filled(args.callee) || !filled(args.next_step)) {
          const next = s.builderLang === 'en' ? 'Propose a specific audience and goal, get approval, then retry.' : '请提一个接听对象和具体目标，得到同意后再试。';
          return send(res, 200, { ready: false, next });
        }
        args.language = languageCode(args.language, s.demo?.lang || s.builderLang);
        const cfg = configFromArgs(args, s.recall ? 'tool·改版' : 'tool');
        s.lastBrief = argsToBrief(args);
        markReady(s, cfg, 'tool');
        return send(res, 200, { ready: true, name: cfg.name, next: s.builderLang === 'en' ? 'Announce the handoff and stop speaking.' : '照话术说完，系统会自动转接' });
      }
      if (p === '/tools/callbuilder') {
        if (s.role !== 'demo') return send(res, 409, { ok: false, error: '你就是预演助手，不用叫回' });
        s.recallRequest = String(args.complaint || '').slice(0, 200) || (s.lang === 'en' ? 'I want to edit the agent' : '想调整一下');
        s.status = 'recall_requested';
        return send(res, 200, { ok: true, next: s.lang === 'en' ? 'Say only: Sure, getting the rehearsal assistant back.' : '只说「好，我请预演助手回来」' });
      }
      return send(res, 404, { ok: false, error: 'unknown tool' });
    }

    if (m === 'GET' && p === '/api/usecases') {
      const lang = languageCode(url.searchParams.get('lang'));
      return send(res, 200, { items: readUsecases().map(card => publicCard(card, lang)) });
    }

    if (m === 'GET' && p === '/api/qr') {
      const text = String(url.searchParams.get('u') || '').slice(0, 300);
      if (!/^https?:\/\//.test(text)) return send(res, 400, { error: 'u 必须是网址' });
      const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#141413', light: '#ffffff' } });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }

    if (m === 'GET' && VENDOR[p]) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(p)], 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(VENDOR[p]).pipe(res);
    }

    if (m === 'GET') {
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, rel);
      if (full.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return fs.createReadStream(full).pipe(res);
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[error]', err.message);
    send(res, err.status || 500, { error: err.message });
  }
});

server.on('upgrade', (req, socket, head) => {
  const {origin,host} = req.headers;
  if (!URL.canParse(origin) || new URL(origin).host !== host) return socket.destroy();
  const route = req.url.match(/^\/api\/meeting\/(m[\da-f]+)\/(audio|board)(?:\?.*)?$/);
  const meeting = route && meetings.get(route[1]);
  if (!meeting) return socket.destroy();
  if (route[2] === 'audio') return upgradeAudio(req,socket,head,meeting.relay);
  if (!passesGate(req,new URL(req.url,'http://x'))) return socket.destroy();
  upgradeBoard(req,socket,head,meeting);
});
server.listen(config.port, '0.0.0.0', () => {
  const st = statusInfo();
  console.log(`[聆听者] http://127.0.0.1:${config.port} · 声网 ${st.agora} · 大模型 ${st.llm} · 声音 ${st.tts} · 工具 ${st.tools}`);
});
