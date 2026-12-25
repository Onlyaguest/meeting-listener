import { showSolution } from './solution.mjs';
import { locale, localizedURL, onLocaleChange, t, voiceName, requestError, errorText } from './i18n.mjs';
import { languageCode } from './locales/languages.mjs';
import { createSessionRecorder } from './recorder.mjs';
// 造物师 · 浏览器端：声网 RTC（声音）+ RTM（字幕/状态）+ 官方 agent-client-toolkit
import { AgoraVoiceAI, AgoraVoiceAIEvents, TranscriptHelperMode } from '/vendor/toolkit.mjs';

const $ = (id) => document.getElementById(id);
const AgoraRTC = window.AgoraRTC;
const AgoraRTM = window.AgoraRTM;

const st = {
  status: null,
  session: null,
  rtc: null, // { client, mic, rtm, ai, appId, channel, uid }
  agentState: 'idle',
  lastSpeakingAt: 0,
  entries: new Map(), // 字幕：`${epoch}:${uid}:${turn}` -> { name, role, text, order }
  order: 0,
  epoch: 0,
  tracks: new Map(), // uid -> 远端音轨
  agentNames: new Map(), // uid -> 这个智能体是谁
  handled: new Set(),
  building: false,
  switching: false,
  recalling: false,
  readyAt: 0,
  switchT0: 0,
  items: [],
  pollTimer: null,
  muted: false,
};

// ---------------- 小工具 ----------------
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw requestError(res.status, data.error);
  return data;
}
function toast(text, ms = 3200) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function log(text) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${text}`;
  $('log').appendChild(li);
  li.scrollIntoView({ block: 'nearest' });
  window.__zwLog = (window.__zwLog || []).concat(text);
}
const voiceLabel = id => voiceName(id, st.status?.voices.find(v => v.id === id)?.label);
const params = new URLSearchParams(location.search);
const tryId = params.get('try');
const sharedLanguage = tryId ? languageCode(params.get('demoLang'), locale) : '';
const sampleAudio = $('sampleAudio');
const play = $('playSample');

function updatePlayer() {
  const on = !sampleAudio.paused && !sampleAudio.ended;
  play.setAttribute('aria-pressed', String(on));
  play.setAttribute('aria-label', t(on ? 'pauseVoice' : 'playVoice', { voice: t('my_voice') }));
}
sampleAudio.onplay = sampleAudio.onpause = updatePlayer;
sampleAudio.ontimeupdate = () => {
  $('sampleProgress').value = sampleAudio.duration ? sampleAudio.currentTime / sampleAudio.duration : 0;
};
sampleAudio.onended = () => { updatePlayer(); $('sampleProgress').value = 0; };
play.onclick = async () => {
  if (!sampleAudio.paused) return sampleAudio.pause();
  try { await sampleAudio.play(); }
  catch { updatePlayer(); toast(t('playError')); }
};

function renderStatus() {
  const s = st.status;
  if (!s) return;
  const describe = value => value.replace('声网预置', t('preset')).replace('自带', t('byok'));
  const pills = [
    [s.agora === 'live' ? 'ok' : 'warn', t('provider'), t(s.agora === 'live' ? 'online' : 'offline')],
    ['', t('model'), describe(s.llm)],
    ['', t('voice'), s.clone?.preview && locale === s.clone.lang ? 'Fish Audio · ' + t('my_voice') : describe(s.tts)],
    [s.tools === 'on' ? 'ok' : '', t('handoff'), t(s.tools === 'on' ? 'tools' : 'relay')],
  ];
  $('pills').innerHTML = pills.map(([c, k, v]) => `<span class="pill ${c}">${esc(k)} <b>${esc(v)}</b></span>`).join('');
}

function renderSample(items) {
  const personal = st.status?.clone?.preview && st.status.clone.lang === locale;
  const sample = items.find(c => c.id === (personal ? 'presale-edu' : 'presale-apac-en') && c.lang === locale);
  $('voiceSample').hidden = Boolean(tryId) || !sample || (!personal && st.status?.agora !== 'live');
  if ($('voiceSample').hidden) return;
  $('sampleLabel').textContent = personal ? t('my_voice') : t('nameMaya');
  document.querySelector('.sample-meta').textContent = t(personal ? 'sampleMeta' : 'enDemo');
  play.hidden = $('sampleProgress').hidden = !personal;
  if (personal && !sampleAudio.hasAttribute('src')) sampleAudio.src = '/api/voice-preview';
  updatePlayer();
  $('sampleTry').hidden = st.status?.agora !== 'live';
  $('sampleTry').textContent = t(personal ? 'sampleTry' : 'tryMaya');
  $('sampleTry').onclick = () => startCall({kind:'try', usecaseId:sample.id, demoLang:sample.lang, useClone:Boolean(personal)});
}

let cardsVersion = 0;
async function loadCards() {
  const version = ++cardsVersion;
  const { items } = await api('/api/usecases?lang=' + (sharedLanguage || locale));
  if (version !== cardsVersion) return;
  renderSample(items);
  if (tryId) {
    const card = items.find(x => x.id === tryId);
    if (card) showTryHero(card);
    else toast(t('e.missing'));
    return;
  }
  st.items = items;
  const tint = c => c.lang === 'en' ? 'var(--sky)' : c.voice?.endsWith('_male') ? 'var(--mint)' : 'var(--tangerine)';
  $('cards').innerHTML = items.map(c => `
    <article class="card">
      <span class="app-icon" style="background:${tint(c)}" aria-hidden="true">${esc(c.name.slice(0, 1))}</span>
      <h3>${esc(c.title)}</h3>
      <div class="meta">${esc(c.name)} · ${esc(voiceLabel(c.voice))} · ${t('reuse',{n:c.reuseCount})}</div>
      <blockquote>${esc(quote(c.greeting))}</blockquote>
      <div class="card-actions">
        <button class="btn primary pill" data-try="${esc(c.id)}">${t('tryCall')}</button>
        <button class="btn plain pill" data-qr="${esc(c.id)}">${t('scanCall')}</button>
      </div>
    </article>`).join('') || `<div class="cell hint">${t('emptyLibrary')}</div>`;
}

function quote(value) { return locale === 'zh' ? '「' + value + '」' : '“' + value + '”'; }

function tryUrl(id, lang = st.items?.find(c => c.id === id)?.lang || locale) {
  const query = new URLSearchParams({ try: id, lang: locale, demoLang: lang });
  return location.origin + '/?' + query;
}

function showTryHero(c) {
  $('entries').hidden = true;
  document.querySelector('.feature').hidden = true;
  $('notesSection').hidden = true;
  $('btnBuilderHero').hidden = true;
  document.querySelector('.hero .cta-row').hidden = true;
  document.querySelector('.hero .badge').textContent = t('shared');
  document.querySelector('.section-head').hidden = true;
  $('cards').hidden = true;
  document.querySelector('.large-title').textContent = t('sharedHero');
  document.querySelector('.large-sub').textContent = t('sharedDesc');
  const hero = $('tryHero');
  hero.hidden = false;
  hero.innerHTML = `<div class="hint">${esc(c.industry)}</div><h2>${esc(c.title)}</h2>
    <p>${esc(c.name)} · ${esc(voiceLabel(c.voice))}</p><p class="quote">${esc(quote(c.greeting))}</p>
    <button class="btn primary big" id="btnTryHero">${esc(t('connectTo',{name:c.name}))}</button>`;
  $('btnTryHero').onclick = () => startCall({kind:'try', usecaseId:c.id, demoLang:c.lang});
}

// ---------------- 通话 ----------------
async function startCall(payload) {
  if (st.session) return;
  $('sampleAudio').pause();
  const btns = document.querySelectorAll('#lobby .btn');
  btns.forEach((b) => { b.disabled = true; });
  try {
    if (!AgoraRTC || !AgoraRTM) throw new Error(t('sdkError'));
    toast(t(payload.kind === 'notes' ? 'makingNotes' : 'connecting'), 2000);
    const { session, rtc } = await api('/api/call/start', { lang: locale, ...payload });
    st.session = session;
    if (session.mode !== 'live') throw new Error(t('previewOnly'));
    enterCallView();
    await connect(rtc);
    startPolling();
  } catch (e) {
    toast(errorText(e), 5000);
    log(t('error') + ' · ' + errorText(e));
    if (st.session) await hangup(true);
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

async function connect({ appId, channel, uid, token }) {
  try { AgoraRTC.setParameter?.('ENABLE_AUDIO_PTS', true); } catch {}
  AgoraRTC.setLogLevel?.(3);
  const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
  client.on('user-published', async (user, type) => {
    if (type !== 'audio') return;
    await client.subscribe(user, 'audio');
    user.audioTrack.play();
    st.tracks.set(String(user.uid), user.audioTrack);
    log(t('agentEnter', {id:user.uid}));
  });
  client.on('user-left', (user) => { st.tracks.delete(String(user.uid)); log(t('agentLeft', {id:user.uid})); });

  const rtm = new AgoraRTM.RTM(appId, String(uid));
  await rtm.login({ token });
  await rtm.subscribe(channel);

  await client.join(appId, channel, token, uid);
  const mic = await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: true, AGC: true });
  await client.publish(mic);
  log(t('micOn'));

  st.rtc = { client, mic, rtm, ai: null, appId, channel, uid };
  window.__zw = st;
  await initToolkit();
  animateLevels();
}

// 官方 toolkit 按「说话人 + 轮次号」合并字幕；每换一个智能体轮次号从头数，所以换人前重置一次
async function initToolkit() {
  const { client, rtm, channel } = st.rtc;
  if (st.rtc.ai) { try { st.rtc.ai.unsubscribe(); st.rtc.ai.destroy(); } catch {} }
  st.epoch += 1;
  const ai = await AgoraVoiceAI.init({ rtcEngine: client, rtmEngine: rtm, renderMode: TranscriptHelperMode.TEXT });
  ai.on(AgoraVoiceAIEvents.TRANSCRIPT_UPDATED, onTranscript);
  ai.on(AgoraVoiceAIEvents.AGENT_STATE_CHANGED, (_, ev) => onAgentState(ev.state));
  ai.on(AgoraVoiceAIEvents.AGENT_ERROR, (_, err) => log(`${t('agentError')} · ${JSON.stringify(err).slice(0, 160)}`));
  ai.on(AgoraVoiceAIEvents.MESSAGE_ERROR, (_, err) => log(`${t('msgError')} · ${JSON.stringify(err).slice(0, 160)}`));
  ai.subscribeMessage(channel);
  st.rtc.ai = ai;
}

let callRecorder;
function ensureCallRecorder() {
  if (callRecorder) return;
  callRecorder = createSessionRecorder({
    mount: $('callRecorder'),
    getRtc: () => st.rtc,
    getTracks: () => st.tracks,
    getSnapshot: () => {
      const s = st.session || {};
      const d = s.demo || s.pending || {};
      const solutionRows = [];
      const pushRow = (k, v) => {
        const txt = Array.isArray(v) ? v.filter(Boolean).join(locale === 'zh' ? '；' : '; ') : String(v || '').trim();
        if (txt) solutionRows.push([k, txt]);
      };
      pushRow(t('name'), d.name);
      pushRow(t('scenario'), d.title || d.industry);
      pushRow(t('greeting'), d.greeting);
      pushRow(t('points'), d.talkingPoints);
      const lines = orderedEntries().map((e) => ({
        ai: !e.isUser,
        who: e.isUser ? t('me') : e.role === 'builder' ? t('brand') : e.name,
        text: e.text || '',
      }));
      return {
        title: t('rec.packTitle'),
        agentName: d.name || '',
        agentRole: d.title || '',
        solutionRows,
        currentDiffs: [],
        lines,
      };
    },
  });
}

function enterCallView() {
  ensureCallRecorder();
  $('lobby').hidden = true;
  $('call').hidden = false;
  $('transcript').innerHTML = '';
  $('log').innerHTML = '';
  $('saved').hidden = true;
  $('metric').hidden = true;
  st.metric = st.saved = null;
  st.muted = false;
  $('btnMute').setAttribute('aria-pressed', 'false');
  $('btnMute').classList.remove('on');
  $('btnMute').querySelector('.lbl').textContent = t('mute');
  st.entries = new Map();
  st.order = 0;
  st.handled.clear();
  st.nextMarker = null;
  st.tracks = new Map();
  st.agentNames = new Map();
  renderSession();
}

function currentPersona() {
  const s = st.session;
  if (s.role === 'demo' && s.demo) return { name: s.demo.name, role: 'demo' };
  return { name: t('brand'), role: 'builder' };
}

// 字幕里某个智能体是谁：按它在频道里的 uid 认人
function personaForUid(uid) {
  const s = st.session;
  if (st.agentNames.has(uid)) return st.agentNames.get(uid);
  if (String(s.agentUid) === uid) return currentPersona();
  // 还没正式交接、但已经开口的新智能体（预热的那个）
  if (s.role === 'builder') return { name: (s.pending || s.demo)?.name || t('agent'), role: 'demo' };
  return { name: t('brand'), role: 'builder' };
}

function onAgentState(state) {
  if (state === 'speaking' || st.agentState === 'speaking') st.lastSpeakingAt = performance.now();
  st.agentState = state;
  renderAgentState(state);
}
function renderAgentState(state) {
  const el = $('whoState');
  el.textContent = state ? t('state.' + state) : t('joining');
  el.className = `who-state ${state}`;
}

const isMine = (it) => String(it.uid) === String(st.rtc?.uid) || String(it.uid) === '0';

function onTranscript(items) {
  for (const it of items) {
    if (!it.text) continue;
    const isUser = isMine(it);
    // 智能体每个 uid 只出现一次，按 uid 认；用户的字幕由当前智能体识别，轮次号随智能体重来，所以加 epoch
    const key = isUser ? `${st.epoch}:u:${it.turn_id}` : `a:${it.uid}:${it.turn_id}`;
    let e = st.entries.get(key);
    if (!e) {
      const lab = isUser ? { name: t('me'), role: 'user' } : personaForUid(String(it.uid));
      e = { key, isUser, ...lab, order: st.order++ };
      if (!isUser && st.nextMarker) { e.marker = st.nextMarker; st.nextMarker = null; }
      st.entries.set(key, e);
    }
    if (isUser && (e.text !== it.text || e.status !== it.status)) st.lastUserAt = performance.now();
    e.text = it.text;
    e.status = it.status;
    checkTriggers(e);
  }
  renderTranscript();
}

function renderTranscript() {
  const box = $('transcript');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = [...st.entries.values()].sort((a, b) => a.order - b.order).map((e) =>
    `${e.marker ? `<div class="msg system">${esc(t(e.marker.id,e.marker))}</div>` : ''}<div class="msg ${e.isUser ? 'user' : `agent ${e.role}`} ${e.status === 0 ? 'partial' : ''}"><span class="by">${esc(e.isUser ? t('me') : e.role === 'builder' ? t('brand') : e.name)}</span>${esc(e.text)}</div>`).join('');
  if (atBottom) box.scrollTop = box.scrollHeight;
}
const orderedEntries = () => [...st.entries.values()].sort((a, b) => a.order - b.order);

// 页面中继：没有公网 HTTPS 时，靠字幕里的关键句推动「开造」和「叫回」
function checkTriggers(e) {
  const s = st.session;
  if (!s || s.kind === 'rehearsal' || st.handled.has(e.key)) return;
  const trigger = s.relayTrigger || st.status?.relayTrigger || '开造';
  if (!e.isUser && e.role === 'builder' && s.role === 'builder' && e.text.toLowerCase().includes(trigger) && !st.building && s.status === 'builder') {
    st.handled.add(e.key);
    relayBuild();
    return;
  }
  if (s.role !== 'demo' || st.recalling || st.recallTimer || s.status === 'ready_to_switch') return;
  const userAsks = e.isUser && e.status !== 0 && /聆听者|预演助手|造物师|物师|巫师|叫.{0,4}回来|builder back|listener back|rehearsal assistant back/i.test(e.text);
  const demoAgrees = !e.isUser && e.role === 'demo' && /请预演助手回来|请聆听者回来|getting the rehearsal assistant back|getting the listener back|getting the builder back/i.test(e.text);
  if (userAsks || demoAgrees) {
    st.handled.add(e.key);
    st.recallFrom = userAsks ? e.order : lastUserEntry()?.order ?? e.order;
    // 等用户把「哪里不满意」说完（1 秒没有新字、最后一句已定稿）再叫回，最多等 5 秒
    const t0 = performance.now();
    st.recallTimer = setInterval(() => {
      const last = lastUserEntry();
      const done = last && last.status !== 0 && performance.now() - (st.lastUserAt || 0) > 1500 && performance.now() - t0 > 2000;
      if (!done && performance.now() - t0 < 6000) return;
      clearInterval(st.recallTimer);
      st.recallTimer = null;
      const complaint = orderedEntries().filter((x) => x.isUser && x.order >= st.recallFrom).map((x) => x.text).join('');
      doRecall(complaint);
    }, 250);
  }
}

function lastUserEntry() {
  return orderedEntries().filter((x) => x.isUser).at(-1);
}

function transcriptLines(fromOrder = 0) {
  return orderedEntries().filter((e) => e.order >= fromOrder).map((e) => ({ role: e.isUser ? 'user' : 'assistant', text: e.text }));
}

async function relayBuild(notes) {
  st.building = true;
  renderForging();
  log(t('relayLog'));
  try {
    const lines = transcriptLines(st.session.recall ? st.recallOrder || 0 : 0);
    const r = await api(`/api/session/${st.session.id}/build`, { transcript: lines, notes });
    applySession(r.session);
  } catch (e) {
    toast(t('buildError')+' · '+errorText(e));
  } finally {
    st.building = false;
  }
}

async function doSwitch() {
  if (st.switching) return;
  st.switching = true;
  try {
    st.switchT0 = performance.now();
    st.nextMarker = { id: 'toAgent', name: st.session.pending?.name || t('agent') };
    const before = st.session.agentUid;
    const r = await api(`/api/session/${st.session.id}/switch`, {});
    if (r.session.agentUid !== before) await initToolkit();
    applySession(r.session);
    log(t('transferred',{name:r.session.demo.name,strategy:r.switch.strategy,ms:r.switch.ms}));
  } catch (e) {
    st.switchT0 = 0;
    toast(t('transferError')+' · '+errorText(e));
  } finally {
    st.switching = false;
  }
}

async function doRecall(complaint) {
  if (st.recalling) return;
  st.recalling = true;
  try {
    st.switchT0 = performance.now();
    st.nextMarker = { id: 'returned' };
    const before = st.session.agentUid;
    const r = await api(`/api/session/${st.session.id}/recall`, { complaint });
    if (r.session.agentUid !== before) await initToolkit();
    st.recallOrder = st.order;
    applySession(r.session);
    log(t('recall')+' · '+(complaint||''));
  } catch (e) {
    st.switchT0 = 0;
    toast(t('recallFail')+' · '+errorText(e));
  } finally {
    st.recalling = false;
  }
}

// 等造物师把「配好了…」说完再转接，最多等 10 秒
function maybeAutoSwitch() {
  const s = st.session;
  if (!s || s.status !== 'ready_to_switch' || st.switching) return;
  if (!st.readyAt) st.readyAt = performance.now();
  const t = performance.now();
  const quiet = st.agentState !== 'speaking' && t - st.lastSpeakingAt > 800;
  if ((quiet && t - st.readyAt > 1500) || t - st.readyAt > 10000) {
    st.readyAt = 0;
    doSwitch();
  }
}
function maybeAutoRecall() {
  const s = st.session;
  if (!s || s.role !== 'demo' || s.status !== 'recall_requested' || st.recalling) return;
  const t = performance.now();
  if (st.agentState !== 'speaking' && t - st.lastSpeakingAt > 500) doRecall(s.recallRequest);
}

function startPolling() {
  clearInterval(st.pollTimer);
  st.pollTimer = setInterval(async () => {
    if (!st.session) return;
    try {
      const { session } = await api(`/api/session/${st.session.id}`);
      if (session.status !== st.session.status || session.switches.length !== st.session.switches.length) applySession(session);
    } catch {}
  }, 1200);
  st.tick = setInterval(() => { maybeAutoSwitch(); maybeAutoRecall(); }, 200);
}

function applySession(s) {
  st.session = s;
  if (s.agentUid && !st.agentNames.has(String(s.agentUid))) st.agentNames.set(String(s.agentUid), currentPersona());
  if (s.status === 'ready_to_switch' && !st.readyAt) st.readyAt = performance.now();
  renderSession();
}

// ---------------- 渲染右侧「正在造」 ----------------
function renderSession() {
  const s = st.session;
  if (!s) return;
  const p = currentPersona();
  $('avatar').classList.toggle('demo', p.role === 'demo');
  $('avatarChar').textContent = p.name.slice(0, 1);
  $('whoName').textContent = p.name;
  const rehearsal = s.kind === 'rehearsal';
  $('steps').hidden = rehearsal;
  document.querySelector('.forge h3').textContent = t(rehearsal ? 'talkBuilder' : 'progress');
  if (rehearsal) {
    $('whoMeta').textContent = t('solution.rehearsal');
    $('cfg').innerHTML = '<p class="cfg-empty">' + esc(t('solution.rehearsalHint')) + '</p>';
    $('actions').replaceChildren();
    return;
  }
  $('whoMeta').textContent = p.role === 'demo'
    ? `${s.demo.industry} · ${voiceLabel(s.demo.voice)}`
    : (s.recall ? t('revising',{name:s.recall.name}) : t('builderHint'));

  const done = { talk: true, built: Boolean(s.pending || s.demo), switched: s.role === 'demo' || s.switches.length > 0, recall: Boolean(s.recall) };
  const now = s.status === 'ready_to_switch' ? 'switched' : s.role === 'demo' ? 'recall' : s.demo ? 'built' : 'talk';
  document.querySelectorAll('#steps li').forEach((li) => {
    const k = li.dataset.step;
    li.className = (done[k] && k !== now) ? 'done' : k === now ? 'now' : '';
  });

  const cfg = s.pending || s.demo;
  if (st.building && !s.pending) return renderForging();
  if (cfg) {
    $('cfg').innerHTML = `<div id="tryLine">${esc(t('coach.test'))} · ${esc(challenge(cfg))}</div><dl>
      <dt>${t('name')}</dt><dd class="big">${esc(cfg.name)}</dd>
      <dt>${t('scenario')}</dt><dd>${esc(cfg.title || cfg.industry)}</dd>
      <dt>${t('voice')}</dt><dd>${esc(voiceLabel(cfg.voice))} · ${t('lang.'+cfg.lang)}</dd>
      <dt>${t('greeting')}</dt><dd>${esc(quote(cfg.greeting))}</dd>
      <dt>${t('points')}</dt><dd>${cfg.talkingPoints.map(esc).join('<br>')}</dd>
      <dt>${t('source')}</dt><dd>${esc(sourceLabel(cfg.source))}</dd>
    </dl>`;
  } else {
    $('cfg').innerHTML = `<p class="cfg-empty">${s.recall ? t('changeHint') : t('emptyConfig')}</p>`;
  }

  const acts = [];
  if (s.role === 'builder' && s.status === 'builder') acts.push('<button class="btn" id="aBuild">' + t('buildNow') + '</button>');
  if (s.status === 'ready_to_switch') acts.push('<button class="btn accent" id="aSwitch">' + t('connectNow') + '</button>');
  if (s.role === 'demo') acts.push('<button class="btn" id="aRecall">' + t('recall') + '</button>');
  if (s.demo && !s.savedId && s.kind !== 'try') acts.push('<button class="btn primary" id="aSave">' + t('save') + '</button>');
  $('actions').innerHTML = acts.join('');
  $('aBuild') && ($('aBuild').onclick = () => relayBuild());
  $('aSwitch') && ($('aSwitch').onclick = () => doSwitch());
  $('aRecall') && ($('aRecall').onclick = () => doRecall(s.builderLang === 'en' ? 'I want to make a change' : '（点了按钮）想改一下'));
  $('aSave') && ($('aSave').onclick = saveCard);
}
function challenge(cfg) {
  const content = [cfg.industry, cfg.title, ...cfg.talkingPoints].join(' ');
  const key = /试听|教育|课程|trial class|education/i.test(content) ? 'lesson'
    : /保险|insurance/i.test(content) ? 'insurance'
    : /试驾|汽车|test drive|automotive/i.test(content) ? 'car'
    : /SaaS|whitepaper|白皮书/i.test(content) ? 'saas' : 'testDefault';
  return t('coach.' + key);
}
function sourceLabel(src = '') {
  if (src.startsWith('tool')) return t('sourceTool');
  if (src === 'llm') return t('sourceModel');
  if (src === 'library') return t('library');
  return t(src === 'meeting' ? 'sourceNotes' : 'sourceRule');
}
function renderForging() {
  $('cfg').innerHTML = `<div class="forging">${t('building')}</div>`;
}

async function saveCard() {
  const name = st.session.demo?.title || '';
  const title = prompt(t('savePrompt'), name);
  if (title === null) return;
  try {
    const { card, session } = await api(`/api/session/${st.session.id}/save`, { title });
    applySession(session);
    st.saved = card;
    renderSaved(card);
    toast(t('saved'));
  } catch (e) { toast(e.message); }
}

function renderSaved(card) {
  const url = tryUrl(card.id, card.lang);
  $('saved').hidden = false;
  $('saved').innerHTML = `<img alt="${t('scan')}" src="/api/qr?u=${encodeURIComponent(url)}">
    <p>${t('saved')}<br>${t('scanHint')}<br>${esc(url)}${window.isSecureContext ? '' : '<br><b>' + t('httpsHint') + '</b>'}</p>`;
}

function renderMetric({gap, last}) {
  $('metric').hidden = false;
  $('metric').innerHTML = `${t('timeToSpeak')} <b>${gap.toFixed(1)} ${t('seconds')}</b><br>
    ${last ? t(last.strategy) : ''} · ${t('apiTime')} ${last?.ms ?? '-'} ms`;
}

// ---------------- 音量光圈 ----------------
function animateLevels() {
  const ring = $('ring');
  const loop = () => {
    if (!st.rtc) return;
    const s = st.session;
    const tr = s ? st.tracks.get(String(s.agentUid)) : null;
    st.remoteTrack = tr || null;
    const lv = tr?.getVolumeLevel?.() || 0;
    let any = 0;
    for (const t of st.tracks.values()) any = Math.max(any, t.getVolumeLevel?.() || 0);
    if (any > 0.03) st.lastSpeakingAt = performance.now();
    ring.style.opacity = lv > 0.02 ? String(Math.min(1, 0.3 + lv * 2)) : '0';
    ring.style.transform = `scale(${1 + Math.min(0.25, lv * 0.6)})`;
    if (st.switchT0 && lv > 0.04 && !st.switching && !st.recalling) {
      const gap = (performance.now() - st.switchT0) / 1000;
      st.switchT0 = 0;
      const last = s.switches.at(-1);
      st.metric = {gap, last};
      renderMetric(st.metric);
      window.__zwGaps = (window.__zwGaps || []).concat(Number(gap.toFixed(2)));
      log(t('voiceGap',{seconds:gap.toFixed(1)}));
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

async function hangup(silent = false) {
  if (callRecorder?.active) await callRecorder.stop();
  clearInterval(st.pollTimer);
  clearInterval(st.tick);
  const s = st.session;
  st.session = null;
  try { st.rtc?.ai?.unsubscribe(); st.rtc?.ai?.destroy(); } catch {}
  try { st.rtc?.mic?.close(); } catch {}
  try { await st.rtc?.client?.leave(); } catch {}
  try { await st.rtc?.rtm?.logout(); } catch {}
  st.rtc = null;
  st.remoteTrack = null;
  clearInterval(st.recallTimer);
  st.recallTimer = null;
  if (s) api(`/api/session/${s.id}/hangup`, {}).catch(() => {});
  $('call').hidden = true;
  $('lobby').hidden = false;
  if (!silent) toast(t('callEnd'));
  loadCards();
}

// ---------------- 绑定 ----------------
let notesVersion = 0;
let lastSolution = null;
function invalidateNotes() {
  ++notesVersion;
  lastSolution = null;
  $('btnBrief').disabled = false;
  $('notesSolution').version = '';
  $('notesSolution').textContent = t('solution.notesEmpty');
}
$('notes').oninput = invalidateNotes;
$('btnBrief').onclick = async () => {
  const notes = $('notes').value.trim();
  if (!notes) return toast(t('notesNeeded'));
  const version = ++notesVersion;
  $('btnBrief').disabled = true;
  $('notesSolution').version = '';
  $('notesSolution').textContent = t('solution.pending');
  try {
    const result = await api('/api/solution', {lang:locale,notes});
    if (version !== notesVersion) return;
    lastSolution = result.solution;
    showSolution($('notesSolution'), lastSolution);
    $('notesSolution').scrollIntoView({block:'nearest',behavior:'smooth'});
  } catch (e) {
    if (version === notesVersion) $('notesSolution').textContent = errorText(e);
  } finally {
    if (version === notesVersion) $('btnBrief').disabled = false;
  }
};
$('btnBuilder').onclick = () => startCall({ kind: 'builder' });
$('btnBuilderHero').onclick = () => startCall({ kind: 'rehearsal' });
$('btnNotes').onclick = () => {
  const notes = $('notes').value.trim();
  if (!notes) return toast(t('notesNeeded'));
  startCall({ kind: 'notes', notes });
};
document.querySelectorAll('[data-sample]').forEach((b) => { b.onclick = () => { $('notes').value = b.dataset.sample; invalidateNotes(); }; });
$('cards').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.dataset.try) startCall({ kind: 'try', usecaseId: button.dataset.try, demoLang: st.items.find(c => c.id === button.dataset.try)?.lang });
  if (button.dataset.qr) {
    const url = tryUrl(button.dataset.qr);
    const card = button.closest('.card');
    if (card.querySelector('.qr')) return;
    card.insertAdjacentHTML('beforeend', `<div class="qr"><img alt="${t('qr')}" width="120" height="120" src="/api/qr?u=${encodeURIComponent(url)}"><p class="hint">${esc(url)}</p></div>`);
  }
});
$('btnHangup').onclick = () => hangup();
$('btnMute').onclick = async () => {
  if (!st.rtc) return;
  st.muted = !st.muted;
  await st.rtc.mic.setEnabled(!st.muted);
  $('btnMute').classList.toggle('on', st.muted);
  $('btnMute').setAttribute('aria-pressed', String(st.muted));
  $('btnMute').querySelector('.lbl').textContent = t(st.muted ? 'unmute' : 'mute');
};
window.addEventListener('beforeunload', () => { if (st.session) navigator.sendBeacon?.(`/api/session/${st.session.id}/hangup`, new Blob(['{}'], { type: 'application/json' })); });

function translateView() {
  callRecorder?.syncLabels();
  sampleAudio.pause();
  renderStatus();
  if (lastSolution) showSolution($('notesSolution'), lastSolution);
  else if (!$('btnBrief').disabled) invalidateNotes();
  if (st.session) {
    renderSession();
    renderTranscript();
    renderAgentState(st.agentState);
    $('btnMute').querySelector('.lbl').textContent = t(st.muted ? 'unmute' : 'mute');
    if (st.metric) renderMetric(st.metric);
    if (st.saved) renderSaved(st.saved);
  }
  loadCards().catch(e => toast(errorText(e)));
}
onLocaleChange(translateView);
st.status = await api('/api/status').catch(e => { toast(errorText(e)); return null; });
translateView();
