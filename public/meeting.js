import { locale, localizedURL, onLocaleChange, t, requestError, errorText, voiceName } from './i18n.mjs';
import { languages, supported } from './locales/languages.mjs';
import { showSolution } from './solution.mjs';
import { createCaptionReceiver } from './captions.mjs';
import { meetingVoice, monitorSpeech } from './meeting-audio.mjs';
import { createSessionRecorder } from './recorder.mjs';
import { meetingBoard } from './whiteboard.mjs';
// 会议模式：多人进同一个声网频道；造物师旁听（不播它的声音），需求卡由服务端从它的记录里整理
const $ = (id) => document.getElementById(id);
const AgoraRTC = window.AgoraRTC;
const q = new URLSearchParams(location.search);
const st = { meeting: null, role: null, rtc: null, tracks: new Map(), muted: false, edited: new Set(), timer: null, prevBrief: {} };
let confirming = false;
let steppingOut = false;
let refreshId = 0;
let stopSpeechMonitor;
let peopleTimer;
let backup = q.get('backup') === '1';
let backupAvailable = backup;
const liveVoice = meetingVoice(st, () => { if (st.meeting) render(); });
let sessionRecorder;
window.__zm = st;
const board = meetingBoard(st, api, toast, addToDemo);

const CHECK = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function toast(t, ms = 3500) { const el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, ms); }
const tq = () => (q.get('t') ? `?t=${encodeURIComponent(q.get('t'))}` : '');
function applyDemoPlaybackMute() {
  const uid = st.meeting?.demoUid;
  if (!uid) return;
  const track = st.tracks.get(String(uid));
  if (track?.setVolume) track.setVolume(st.meeting.demoMuted ? 0 : 100);
}
async function api(path, body) {
  const res = await fetch(path + (path.includes('?') ? '' : tq()), body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw requestError(res.status,data.error);
  return data;
}

// ---------- 进会议 ----------
async function enter() {
  $('btnEnter').disabled = true;
  $('switchRoute').disabled = true;
  try {
    const r = q.get('new')
      ? await api('/api/meeting/start', {mode: backup ? 'solution' : $('meetingMode').value, lang: $('roomLanguage').value,
          relay:backup, translateTo: backup ? '' : $('translateTo').value})
      : await api(`/api/meeting/${q.get('m')}/join`, {spoken: $('roomLanguage').value});
    st.meeting = r.meeting;
    st.role = r.role;
    if (r.meeting.relay) {
      const {joinRelay} = await import('./relay-audio.mjs');
      st.rtc = await joinRelay(st,r.rtc,key=>{
        if (key === 'relay.disconnected') {
          stopSpeechMonitor?.();
          clearInterval(peopleTimer);
          clearInterval(st.timer);
          $('relayState').textContent = t(key);
        } else toast(t(key));
      });
      $('relayState').hidden = false;
      $('relayState').textContent = t('relay.notice');
    } else await joinRtc(r.rtc);
    stopSpeechMonitor = monitorSpeech(st, api);
    peopleTimer = setInterval(renderPeople, 400);
    if (r.role === 'host') history.replaceState(null, '', localizedURL(`/meeting.html?m=${r.meeting.id}`+(r.meeting.relay?'&backup=1':'')));
    $('entry').hidden = true;
    $('room').hidden = false;
    if (st.role === 'host') {
      showInvite();
      initMeetingRecorder();
    }
    render();
    st.timer = setInterval(refresh, 1500);
  } catch (e) {
    if (st.meeting && st.role === 'host' && q.get('new')) await endHost();
    stopSpeechMonitor?.();
    clearInterval(peopleTimer);
    st.rtc?.mic?.close();
    await st.rtc?.client?.leave().catch(() => {});
    st.meeting = st.rtc = null;
    if (q.get('new') && !backup && backupAvailable &&
        (e.code === 'CAN_NOT_GET_GATEWAY_SERVER' || e.status >= 500)) {
      $('gatewayError').hidden = false;
      backup = true;
      translateView();
    } else toast(e.message === 'relay.disconnected' ? t(e.message) : errorText(e), 6000);
    $('btnEnter').disabled = false;
    $('switchRoute').disabled = false;
  }
}

async function joinRtc({ appId, channel, uid, token }) {
  AgoraRTC.setLogLevel?.(3);
  const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
  st.rtc = {client, uid};
  if (st.meeting.translation) attachTranslation(client);
  client.on('user-published', async (user, type) => {
    if (type !== 'audio' || isTranslator(user.uid)) return;
    await client.subscribe(user, 'audio');
    st.tracks.set(String(user.uid), user.audioTrack);
    if (playback && Number(user.uid) >= st.meeting.hostUid) adjustOriginal(user.uid,user.audioTrack);
    // 造物师旁听员的声音不放出来（它本来也只回花括号里的记录，不会出声）
    if (String(user.uid) !== String(st.meeting.listenerUid)) {
      user.audioTrack.play();
      applyDemoPlaybackMute();
    }
    renderPeople();
  });
  client.on('user-joined', renderPeople);
  client.on('user-left', (u) => { st.tracks.delete(String(u.uid)); renderPeople(); });
  await client.join(appId, channel, token, uid);
  const mic = await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: true, AGC: true });
  st.rtc = { client, mic, uid };
  await client.publish(mic);
}

function showInvite() {
  const target = st.meeting.translation?.target;
  const url = localizedURL(st.meeting.invite, supported.includes(target) ? target : st.meeting.language || locale);
  $('invite').hidden = false;
  $('inviteUrl').value = url;
  $('inviteQr').src = `/api/qr?u=${encodeURIComponent(url)}`;
  $('copyInvite').onclick = $('inviteUrl').onclick = async () => {
    $('inviteUrl').select();
    try { await navigator.clipboard.writeText(url); toast(t('copy')); }
    catch { toast(t('review.copyManually')); }
  };
}

function acceptMeeting(meeting) {
  if (!st.meeting || st.meeting.id !== meeting.id || st.meeting.status === 'ended') return;
  if ((meeting.phaseId ?? 0) < (st.meeting.phaseId ?? 0)) return;
  if (st.meeting.mode !== 'solution' && st.meeting.status !== 'listening' && meeting.status === 'listening') return;
  if (meeting.phaseId !== st.meeting.phaseId) {
    draftSeen = 0;
    st.edited.clear();
    $('autoInvite').checked = false;
    delete $('demoPanel').dataset.playing;
    $('demoPanel').open = false;
    if (meeting.reviewing) $('sampleBox').open=false;
    if (meeting.reviewing && st.role==='host') {
      requestAnimationFrame(()=>$('reviewPanel').scrollIntoView({block:'nearest',behavior:'smooth'}));
    }
  }
  if (st.meeting.review && meeting.review && meeting.phaseId===st.meeting.phaseId &&
    (meeting.review.sequence < st.meeting.review.sequence ||
      meeting.review.processed < st.meeting.review.processed)) return;
  st.meeting = { ...meeting, invite: st.meeting.invite || meeting.invite };
  applyDemoPlaybackMute();
  render();
}

// ---------- 刷新 ----------
async function refresh() {
  const request = ++refreshId;
  try {
    const { meeting } = await api(`/api/meeting/${st.meeting.id}`);
    if (request > (st.lastRefresh || 0)) {
      st.lastRefresh=request;
      acceptMeeting(meeting);
    }
  } catch (e) {
    if (e.status === 404) { clearInterval(st.timer); toast(t('ended')); }
  }
}

const liveLines = new Map();
const pendingLines = new Map();
let sending = false;
let translationProblem = false;
let lastSpeech = 0;
let firstPending = 0;
let draftSeen = 0;
let flushTimer;
function receiveTurns(m) {
  return m && (m.status === 'listening' || (m.mode === 'solution' && m.status === 'demo'));
}
function isTranslator(uid) {
  return st.meeting?.translation && Number(uid) >= 1750 && Number(uid) < 20000;
}

async function flushFinal() {
  if (sending || !pendingLines.size || st.role !== 'host' || !receiveTurns(st.meeting)) return;
  // One spoken sentence can produce several final captions. Let the last
  // syllables arrive before sending a turn, even when two people overlap.
  clearTimeout(flushTimer);
  if (st.meeting.status === 'demo') {
    const now = performance.now();
    const pause = Math.min(lastSpeech + 650, firstPending + 6000) - now;
    if (pause > 0) {
      flushTimer = setTimeout(flushFinal, pause);
      return;
    }
  }
  const rows = [...pendingLines.values()].slice(0, 30);
  sending = true;
  try {
    await api(`/api/meeting/${st.meeting.id}/captions`, {rows});
    for (const row of rows) pendingLines.delete(row.key);
    translationProblem = false;
  } catch { translationProblem = true; }
  finally {
    sending = false;
    if (!translationProblem && pendingLines.size) flushFinal();
  }
}

function attachTranslation(client) {
  client.on('stream-message', createCaptionReceiver(row => {
    const m=st.meeting;
    if (!receiveTurns(m) || !isTranslator(row.uid)) return;
    const stream=m.translation.streams.find(w=>w.uid===row.uid && w.speaker===row.speaker);
    // DataStream may beat /interpret back to the host. The server validates both UIDs.
    if (!stream && st.role !== 'host') return;
    row.phase = liveLines.get(row.key)?.phase || m.status;
    row.phaseId = liveLines.get(row.key)?.phaseId ?? m.phaseId;
    if (row.final && !/[\p{L}\p{N}]/u.test(row.text)) {
      liveLines.delete(row.key);
      renderCaptions(m);
      return;
    }
    if (!m.translation.target) row.translated='';
    liveLines.set(row.key,row);
    if (liveLines.size>60) liveLines.delete(liveLines.keys().next().value);
    if (st.role === 'host') lastSpeech = performance.now();
    if (row.final && st.role==='host') {
      if (!pendingLines.size) firstPending = lastSpeech;
      if (pendingLines.size >= 60) pendingLines.delete(pendingLines.keys().next().value);
      pendingLines.set(row.key,row);
      flushFinal();
    }
    renderCaptions(m);
  }, { sourceOnly: !st.meeting.translation.target }));
  if (st.role!=='host') return;
  const sync = async (user, stop, retry = true) => {
    if (!receiveTurns(st.meeting) || Number(user.uid) <= st.meeting.hostUid) return;
    try {
      const result = await api(`/api/meeting/${st.meeting.id}/interpret`, {speaker:user.uid, stop});
      if (!receiveTurns(st.meeting)) return;
      if (result.meeting.phaseId === st.meeting.phaseId) st.meeting.translation = result.meeting.translation;
      if (!stop && !result.meeting.translation.streams.some(w => w.speaker === Number(user.uid))) {
        throw new Error('Missing speaker stream');
      }
      translationProblem = false;
    } catch {
      translationProblem = true;
      if (retry && !stop) setTimeout(() => {
        if (client.remoteUsers.some(u => u.uid === user.uid)) sync(user, false, false);
      }, 1600);
    }
  };
  client.on('user-published',(user,type)=>{if(type==='audio') sync(user,false);});
  client.on('user-left',user=>sync(user,true));
}

function speakerLabel(uid, m) {
  if (uid === Number(st.rtc?.uid)) return t('me');
  return uid === m.hostUid ? t('host') : t('guest',{n:String(uid).slice(-2)});
}

function renderCaptions(m) {
  const caps=$('caps');
  const bilingual=m.translation && receiveTurns(m);
  $('translationBar').hidden=!bilingual;
  if (!bilingual && playback) stopReadouts();
  if (bilingual) {
    const pair=m.translation.target ? t('v2v.lang.'+m.language)+' ↔ '+t('v2v.lang.'+m.translation.target) : t('scene.speakers');
    let status = pair;
    if (m.status === 'demo') {
      const heard = (m.translation.received || []).map(uid => speakerLabel(uid, m));
      const label = heard.length ? t('scene.received', { name:m.demo.name, who:heard.join(locale === 'zh' ? '、' : ', ') }) : t('scene.firstTurn');
      status = m.translation.target ? pair + ' · ' + label : label;
    }
    $('translationStatus').textContent = translationProblem || m.translation.failed ? t('scene.issue') : status;
    $('listenOption').hidden=!m.translation.audio;
    if ($('listenLocal').checked) { originalVolume(); enqueueReadouts(m.lines); }
    if (st.role==='host' && pendingLines.size) flushFinal();
  }
  const atBottom=caps.scrollHeight-caps.scrollTop-caps.clientHeight<60;
  const rows=[...m.lines];
  if (bilingual) {
    const saved=new Set(rows.map(l=>l.key));
    for (const [key,row] of liveLines) {
      if (saved.has(key)) liveLines.delete(key);
      else rows.push(row);
    }
  }
  const grouped = [];
  for (const row of rows) {
    const last = grouped.at(-1);
    if (row.speaker && last?.speaker === row.speaker && row.final !== false && last.final !== false && last.text.length < 110) {
      last.text += (row.from === 'zh' ? '' : ' ') + row.text;
      if (row.translated) last.translated += (row.to === 'zh' ? '' : ' ') + row.translated;
    } else grouped.push({...row});
  }
  caps.innerHTML=grouped.length ? grouped.slice(-60).map(l=>{
    if (l.who==='system') return `<div class="cap-sys">${esc(t(l.event==='review'?'review.left':'review.joined',{name:l.name||m.demo?.name||t('agent'),n:l.round||1}))}</div>`;
    const speaker = l.speaker && speakerLabel(l.speaker, m);
    return `<div class="cap ${l.who?'ai':''} ${l.final===false?'partial':''}">
      ${l.speaker?`<span class="speaker">${esc(speaker)}</span>`:''}
      ${l.who?`<b>${esc(l.who)}</b><br>`:''}${esc(l.text)}
      ${l.translated?`<span class="translation">${esc(l.translated)}</span>`:''}</div>`;
  }).join('') : `<div class="cap empty">${t('silentRoom')}</div>`;
  if (atBottom) caps.scrollTop=caps.scrollHeight;
}
// Play translated speech only on the receiving device. Never publish translated audio to RTC.
let playback;
function adjustOriginal(uid,track) {
  const speaker = st.meeting.translation?.streams.find(w => w.speaker === Number(uid));
  const lower = playback && speaker && speaker.from !== roomLanguage.value;
  track.setVolume(lower ? 12 : 100);
}
function originalVolume() {
  for (const [uid,track] of st.tracks) if (Number(uid) >= st.meeting.hostUid) adjustOriginal(uid,track);
}
function stopReadouts() {
  $('listenLocal').checked=false;
  if (!playback) return;
  playback.cancel.abort();
  playback.ctx.close().catch(()=>{});
  playback=null;
  originalVolume();
}
$('listenLocal').onchange=async () => {
  if (!$('listenLocal').checked) return stopReadouts();
  try {
    const ctx=new AudioContext();
    playback={ctx, played:new Set(st.meeting.lines.map(l=>l.key)), cancel:new AbortController(), until:0, queue:Promise.resolve()};
    await ctx.resume();
    if (playback?.ctx===ctx) originalVolume();
  } catch { stopReadouts(); toast(t('v2v.speechError')); }
};
function enqueueReadouts(lines) {
  const player=playback;
  if (!player) return;
  for (const row of lines) {
    if (!row.translated || player.played.has(row.key) || row.speaker===Number(st.rtc?.uid)) continue;
    if (row.from === roomLanguage.value) continue;
    player.played.add(row.key);
    const clip=fetch(`/api/meeting/${st.meeting.id}/readout${tq()}`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:row.key}),signal:player.cancel.signal,
    }).then(async res=>{
      if (!res.ok) throw new Error('audio');
      return player.ctx.decodeAudioData(await res.arrayBuffer());
    }).catch(()=>null);
    player.queue=player.queue.then(async()=>{
      const buf=await clip;
      if (player!==playback) return;
      if (!buf) { stopReadouts(); toast(t('v2v.speechError')); return; }
      const node=player.ctx.createBufferSource();
      node.buffer=buf;
      node.connect(player.ctx.destination);
      const when=Math.max(player.ctx.currentTime,player.until);
      node.start(when);
      player.until=when+buf.duration;
    });
  }
}

function renderPeople() {
  if (!st.rtc || !st.meeting) return;
  const c = st.rtc.client;
  const me = { uid: String(st.rtc.uid), name: t(st.role === 'host' ? 'hostMe' : 'me'), level: st.muted ? 0 : st.rtc.mic?.getVolumeLevel?.() || 0 };
  const others = c.remoteUsers.filter(u => !isTranslator(u.uid)).map((u) => {
    const id = String(u.uid);
    const name = id === String(st.meeting.listenerUid) ? t('listener') : id === String(st.meeting.demoUid) ? (st.meeting.demo?.name || t('agent')) : id === String(st.meeting.hostUid) ? t('host') : t('guest',{n:id.slice(-2)});
    const mutedDemo = st.meeting.demoMuted && id === String(st.meeting.demoUid);
    return { uid: id, name, level: mutedDemo ? 0 : st.tracks.get(id)?.getVolumeLevel?.() || 0, listener: id === String(st.meeting.listenerUid) };
  });
  if (st.meeting.relay && st.meeting.status === 'demo') others.push({ uid:st.meeting.demoUid, name:st.meeting.demo.name, level:0 });
  const participants = [me, ...others];
  if (st.meeting.status === 'listening' && participants.some(p => Number(p.uid) >= st.meeting.hostUid && p.level > 0.05)) {
    lastSpeech = performance.now();
  }
  updateAutoInvite();
  $('people').innerHTML = participants.map((p) => `<span class="person ${p.level > 0.05 && !p.listener ? 'talk' : ''} ${p.listener ? 'listener' : ''}"><i></i>${esc(p.name)}</span>`).join('');
}

// The host browser owns the switch and countdown. A conversation can prepare
// an in-room agent only. Phone calls have a separate, explicit action.
function updateAutoInvite() {
  const m = st.meeting;
  const countdown = $('joinCountdown');
  countdown.hidden = true;
  if (st.role !== 'host' || m?.mode !== 'solution' || m.status !== 'listening' || m.reviewing || confirming ||
      liveVoice.busy || liveVoice.sampleId || !$('autoInvite').checked || $('draftPreview').hidden || $('demoPanel').open) return;
  const speakers = new Set(m.translation.streams.map(w => w.speaker));
  const heard = m.lines.filter(line => speakers.has(line.speaker));
  if (!heard.some(l => l.speaker === m.hostUid) || !heard.some(l => l.speaker !== m.hostUid)) return;
  if (m.translation.failed || translationProblem || !m.brief.skills?.length || !m.brief.customer || !m.brief.callee) return;
  if (st.humanSpeaking) {
    countdown.hidden = false;
    countdown.textContent = t('scene.waitingForPeople');
    return;
  }
  const last = heard.at(-1);
  if (/(?:先别|暂时不|不要|取消|不用|等会再|等一下).{0,8}(?:加入|演示|进来|启动)|(?:do not|don't|cancel|wait to) (?:join|start|the demo)/i.test(last.text)) {
    $('autoInvite').checked = false;
    return;
  }
  const hostWords = heard.slice(-3).filter(l => l.speaker === m.hostUid).map(l => l.text).join('')
    .replace(/[\p{P}\s]/gu,'').toLowerCase();
  const done = last.speaker === m.hostUid && /(?:聊完了|说完了|准备好了)(?:请你?|可以)(?:加入|进来)(?:会议|房间)?(?:吧|了)?$|(?:weredone|wearedone)pleasejoin(?:us)?$/u.test(hostWords);
  const now = performance.now();
  if (!draftSeen) draftSeen = now;
  const ready = m.solution.demoRole && m.solution.demoTask && m.solution.demoSkills && m.solution.demoState !== 'cancel';
  countdown.hidden = false;
  if (!ready && !done) {
    countdown.textContent = t('scene.signal');
    return;
  }
  const lastHumanSpeech = Math.max(lastSpeech, st.lastHumanSpeechAt || 0);
  const when = done ? lastHumanSpeech + 1500 : Math.max(lastHumanSpeech + 1500, draftSeen + 6500);
  const seconds = Math.ceil((when - now) / 1000);
  if (seconds > 0) {
    countdown.textContent = seconds > 7 ? t('scene.signal') : t('scene.countdown',{s:seconds});
    return;
  }
  // A failed attempt is retried only by a fresh host action.
  $('autoInvite').checked = false;
  confirm(false);
}
$('autoInvite').onchange = () => {
  draftSeen = 0;
  updateAutoInvite();
};

function renderDraft() {
  const m = st.meeting;
  const discovery = m.mode === 'solution' && st.role === 'host';
  const preview = $('draftPreview');
  preview.hidden = true;
  if (!discovery) return;
  const fields = {...m.brief, ...collectEdits()};
  const available = Boolean(fields.next_step?.trim());
  $('ready').textContent = t(available ? 'scene.ready' : 'scene.wait');
  $('ready').className = available ? 'ready ok' : 'ready';
  $('btnTry').disabled = confirming || !available || liveVoice.busy || !!m.review?.waiting;
  $('btnTry').textContent = t(m.reviewing ? 'review.return' : 'scene.join');
  if (m.reviewing) renderReview(m, fields);
  if (m.reviewing || !available || m.status !== 'listening') {
    draftSeen = 0;
    return;
  }
  preview.hidden = false;
  const roleParts = new Set([fields.assistant_name, fields.customer].filter(Boolean));
  $('roleName').textContent = [...roleParts].join(' · ') || t('scene.ready');
  $('demoGoal').textContent = fields.next_step;
  const skills = Array.isArray(fields.skills) ? fields.skills.join(' · ') : fields.skills;
  $('demoSkills').textContent = skills ? t('scene.skills') + ' · ' + skills : '';
  $('demoSkills').hidden = !skills;
  if (confirming || !$('autoInvite').checked) $('joinCountdown').hidden = true;
  $('demoOpening').textContent = fields.greeting || '';
  $('inviteDemo').disabled = confirming || liveVoice.busy;
  $('inviteDemo').textContent = t(confirming ? 'scene.joining' : 'scene.join');
}
$('inviteDemo').onclick = () => confirm(false);
$('bringBack').onclick = () => confirm(false);
$('editReview').onclick = () => $('editDemo').click();
$('stepOut').onclick = async () => {
  if (steppingOut || confirming || st.role !== 'host' || st.meeting.status !== 'demo') return;
  steppingOut=true;
  render();
  try {
    const {meeting}=await api(`/api/meeting/${st.meeting.id}/review`,{phaseId:st.meeting.phaseId});
    acceptMeeting(meeting);
  } catch (e) {
    toast(errorText(e),5000);
    await refresh();
  } finally {
    steppingOut=false;
    render();
  }
};
$('toggleDemoMute').onclick = async () => {
  if (st.role !== 'host' || st.meeting?.status !== 'demo') return;
  try {
    const {meeting}=await api(`/api/meeting/${st.meeting.id}/demo-mute`, {
      muted: !st.meeting.demoMuted, phaseId: st.meeting.phaseId,
    });
    acceptMeeting(meeting);
  } catch (e) { toast(errorText(e),5000); }
};
$('editDemo').onclick = () => {
  $('autoInvite').checked = false;
  $('demoPanel').open = true;
  $('demoPanel').scrollIntoView({block:'start',behavior:'smooth'});
};

function renderReview(m, fields) {
  const r=m.review;
  if (!r) return;
  const text = v=>Array.isArray(v) ? v.join(locale==='zh'?'；':'; ') : String(v||'');
  const diff=[];
  for (const key of [...m.fields.map(([k])=>k),'assistant_name','greeting']) {
    const before=text(r.base[key]), after=text(fields[key]);
    if (before===after) continue;
    diff.push(`<dt>${esc(t('scene.'+key))}</dt><dd><del>${esc(before)}</del><ins>${esc(after||t('review.empty'))}</ins></dd>`);
  }
  $('reviewDiff').innerHTML=diff.join('');
  $('reviewStatus').textContent=t(r.waiting?'review.working':r.failed?'review.failed':
    diff.length?'review.changes':r.sequence?'review.noChanges':'review.prompt',{n:diff.length});
  $('reviewExample').textContent=r.example?t('review.example',{line:r.example}):'';
  $('bringBack').disabled=$('btnTry').disabled;
  $('btnTry').textContent=$('bringBack').textContent=t(confirming?'scene.joining':diff.length?'review.apply':'review.return');
}

function renderCoach() {
  const m = st.meeting;
  const coach = m.coach;
  const box = $('coach');
  box.hidden = m.mode === 'solution' || !coach || st.role !== 'host' || !['listening', 'demo'].includes(m.status);
  if (box.hidden) return;
  const b = { ...m.brief, ...collectEdits() };
  const active = m.status === 'listening';
  const goal = st.edited.has('next_step') ? b.next_step : b.next_step || b.goal;
  const check = coach.verify?.[0];
  const complete = Boolean(goal && b.callee);
  const info = [];
  if (active && goal) {
    info.push([t('coach.draft'), [b.customer, b.callee, goal].filter(Boolean).join(' · ')]);
    if (b.limits?.length) info.push([t('field.limits'), Array.isArray(b.limits) ? b.limits.join(' / ') : b.limits]);
  }
  if (active && (check || !complete)) {
    const fallback = !goal ? 'coach.goal' : 'coach.who';
    info.push([t(check ? 'coach.verify' : 'coach.ask'), check || coach.next_question || t(fallback)]);
  } else {
    const probe = coach.test_line || t('coach.testDefault');
    info.push([t('coach.test'), probe]);
  }
  const html = info.map(([heading, text]) => `<strong>${esc(heading)}</strong><p>${esc(text)}</p>`).join('');
  if ($('coachPlan').innerHTML !== html) $('coachPlan').innerHTML = html;
  const suggested = active && !confirming && complete && !check && !b.must_ask?.length &&
    !st.edited.has('must_ask') && coach.proposed_question;
  $('coachSuggest').hidden = !suggested;
  $('suggestion').textContent = suggested ? t('coach.suggest', { question: suggested }) : '';
  $('reviewTrial').hidden = !active || !complete;
}

$('reviewTrial').onclick = () => $('bf-greeting').scrollIntoView({ block: 'start', behavior: 'smooth' });
$('adopt').onclick = () => {
  const field = $('bf-must_ask');
  if (confirming || field.value.trim() || !st.meeting.coach?.proposed_question) return;
  field.value = st.meeting.coach.proposed_question;
  field.dispatchEvent(new Event('change'));
  renderCoach();
};

function renderBooks(cards) {
  const box = $('bookSources');
  const key = JSON.stringify([locale, cards]);
  if (!box || box.dataset.state === key) return;
  box.dataset.state = key;
  box.hidden = !cards;
  box.replaceChildren();
  if (!cards) return;
  if (!cards.length) box.textContent = t('book.ready');
  for (const card of cards) {
    const heading = document.createElement('strong');
    heading.textContent = t('book.' + card.status, { title:card.title, kind:t('book.' + card.kind) });
    box.append(heading);
    for (const link of card.links) {
      const a = document.createElement('a');
      a.href = link.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = link.name;
      a.textContent = link.source + ' ↗';
      box.append(a);
    }
  }
}

function render() {
  const m = st.meeting;
  const host = st.role === 'host';
  board.sync(m,host);
  $('statePill').hidden = false;
  $('statePill').textContent = t(m.reviewing && m.status==='listening' ? 'review.state' : 'status.' + m.status);
  $('btnMute').querySelector('.lbl').textContent = t(st.muted ? 'unmute' : 'mute');
  $('toggleDemoMute').hidden = st.role !== 'host' || m.status !== 'demo';
  $('toggleDemoMute').textContent = t(m.demoMuted ? 'scene.unmuteAgent' : 'scene.muteAgent');
  $('toggleDemoMute').setAttribute('aria-pressed', String(Boolean(m.demoMuted)));
  $('demoMuteHint').hidden = st.role !== 'host' || m.status !== 'demo';
  applyDemoPlaybackMute();
  renderPeople();
  renderCaptions(m);
  const discovery = m.mode === 'solution';
  liveVoice.render();
  $('solutionPanel').hidden = !discovery || !host;
  $('guestPanel').hidden = !discovery || host || m.status === 'demo' || m.reviewing;
  $('reviewPanel').hidden = !m.reviewing || m.status!=='listening';
  $('reviewHost').hidden = !host;
  $('reviewTitle').textContent=t('review.title',{n:m.round+1});
  $('reviewHint').textContent=t(host?'review.instruction':'review.guest');
  const demoPanel = $('demoPanel');
  demoPanel.hidden = discovery && !host;
  demoPanel.querySelector('summary').hidden = !discovery;
  if (!demoPanel.dataset.initialized) {
    demoPanel.open = !discovery;
    demoPanel.dataset.initialized = '1';
  }
  const active = discovery && m.status === 'demo';
  if (m.status === 'demo' && !discovery) demoPanel.open = true;
  if (active && !demoPanel.dataset.playing) {
    demoPanel.dataset.playing = '1';
    demoPanel.open = false;
    if (host) requestAnimationFrame(()=>$('activeScene').scrollIntoView({block:'nearest',behavior:'smooth'}));
  }
  $('activeScene').hidden = !active;
  renderBooks(active ? m.books : undefined);
  $('autoRow').hidden = m.status !== 'listening' || m.reviewing;
  $('sub').textContent=t(active?'scene.live':m.reviewing?'review.state':'sub');
  $('privateHint').textContent = t(active ? 'scene.private' : 'solution.private');
  if (active) {
    $('activeVoice').hidden = m.demo.voice !== 'room_sample';
    $('activeVoice').textContent = t('sample.live');
    $('cutStatus').hidden = !m.interruptions?.length;
    if (m.interruptions?.length) $('cutStatus').textContent = t('sample.cut', {
      who: m.interruptions.map(uid=>speakerLabel(uid,m)).join(locale === 'zh' ? '、' : ', '),
    });
    $('activeName').textContent = t('review.joined', {name:m.demo.name,n:m.round});
    $('pauseControls').hidden = !host;
    $('stepOut').disabled = steppingOut || confirming;
    $('stepOut').textContent = t(steppingOut?'review.leaving':'review.out');
    const streams=m.translation?.streams || [];
    $('speakerReceipt').innerHTML=streams.map(({speaker})=>{
      const sent=m.translation.received.includes(speaker);
      return `<span class="${sent?'sent':''}">${esc(t(sent?'review.sent':'review.pending',{who:speakerLabel(speaker,m)}))}</span>`;
    }).join('');
    $('activeOpening').textContent = m.demo.greeting;
  }
  $('cardSub').textContent = t(discovery ? 'scene.customize' : 'briefHint');
  if (discovery && host) showSolution($('liveSolution'), m.solution);
  $('listenCopy').textContent = active ? t('scene.talk', {name:m.demo.name}) :
    t(m.reviewing?'review.discuss':discovery?'listenHint':'solution.demoHint');

  const b = m.brief;
  if (discovery) {
    $('phone').closest('label').hidden = true;
    $('btnDial').hidden = true;
    $('outboundHint').hidden = true;
  }
  const remaining = (b.missing || []).map(label => label === '声音未确认' ? t('voiceMissing') : label);
  $('ready').className = b.ready ? 'ready ok' : 'ready';
  $('ready').textContent = t(b.ready ? 'enough' : 'listening') +
    (remaining.length ? ' · ' + t(b.ready ? 'optional' : 'missing') + ' · ' + remaining.join(locale==='zh' ? '、' : ', ') : '');

  const fields = [...m.fields.map(([k]) => k), 'assistant_name', 'greeting'];
  const box = $('brief');
  if (!box.dataset.built) {
    for (const k of fields) {
      const wrap = document.createElement('div');
      wrap.className = 'bf';
      wrap.dataset.k = k;
      const label = document.createElement('label');
      label.htmlFor = 'bf-' + k;
      label.append(document.createElement('span'), document.createElement('em'));
      const isList = ['language','voice_gender'].includes(k);
      const long = ['must_ask','skills','selling_points','objections','limits','greeting','next_step'].includes(k);
      const el = document.createElement(isList ? 'select' : long ? 'textarea' : 'input');
      el.id = 'bf-' + k;
      el.dataset.k = k;
      if (long) el.rows = 2;
      if (!host) { if (isList) el.disabled = true; else el.readOnly = true; }
      else {
        el.addEventListener('input', () => { st.edited.add(k); renderCoach(); renderDraft(); });
        el.addEventListener('change', () => {
          st.edited.add(k);
          if (discovery) $('autoInvite').checked = false;
          if (k === 'language') renderVoices(st.meeting, el.value);
          saveEdit(k, el.value);
        });
      }
      wrap.append(label, el);
      box.append(wrap);
    }
    box.dataset.built = '1';
  }
  for (const k of fields) {
    const el = $('bf-' + k);
    const wrap = el.closest('.bf');
    wrap.querySelector('label span').textContent = t((discovery ? 'scene.' : 'field.') + k);
    wrap.querySelector('em').textContent = st.edited.has(k) ? t('edited') : '';
    if (el.tagName === 'SELECT' && el.dataset.locale !== locale) {
      const value = el.value;
      el.replaceChildren();
      if (k === 'language') {
        for (const lang of supported) el.add(new Option(t('lang.' + lang), lang));
      } else {
        for (const [code,id] of [['未定','unknown'],['女','female'],['男','male']]) el.add(new Option(t(id), code));
      }
      if (value) el.value = value;
      el.dataset.locale = locale;
    }
    if (host) {
      if (el.tagName === 'SELECT') el.disabled = m.status !== 'listening';
      else el.readOnly = m.status !== 'listening';
    }
    if (document.activeElement === el || st.edited.has(k)) continue;
    const value = k === 'next_step' ? b.next_step || b.goal : b[k];
    const v = Array.isArray(value) ? value.join(locale === 'zh' ? '；' : '; ') : (value ?? '');
    if (el.value !== v) {
      el.value = v;
      if (JSON.stringify(st.prevBrief[k]) !== JSON.stringify(b[k])) {
        wrap.classList.remove('flash'); void wrap.offsetWidth; wrap.classList.add('flash');
      }
    }
  }
  st.prevBrief = b;
  renderDraft();
  renderCoach();
  $('hostActions').hidden = !host || m.status !== 'listening';
  if (host && m.status === 'listening') {
    renderVoices(m, $('bf-language').value || b.language);
    $('btnDial').disabled = confirming || !m.outbound || liveVoice.busy || Boolean(liveVoice.sampleId);
    $('outboundHint').textContent = t(m.outbound ? 'outboundHint' : 'noNumber');
  }
  const done = $('done');
  done.hidden = active || !['demo', 'calling'].includes(m.status);
  $('ready').hidden = active;
  if (['listener_gone', 'demo_gone'].includes(m.status)) {
    clearInterval(st.timer);
    $('cardSub').textContent = t('disconnected');
  }
  if (!done.hidden) {
    $('cardSub').textContent = t('built');
    const title = t(m.status === 'calling' ? 'calling' : 'entered', { name:m.demo.name, phone:m.call?.to });
    done.innerHTML = `<div class="check">${CHECK}</div><h3>${esc(title)}</h3>
      <p>${esc(voiceName(m.demo.voice,m.demo.voiceLabel))}</p><p>${esc(m.demo.greeting)}</p>
      ${m.status === 'demo' ? '<p>' + t('talkNow') + '</p>' : ''}`;
  }
}

function renderVoices(m, lang) {
  const sel = $('voice');
  const list = m.voices.filter(v => v.lang === lang);
  if (liveVoice.sampleId) list.unshift({id:'room_sample',label:t('room_sample')});
  const key = locale + '/' + lang + '/' + Boolean(liveVoice.sampleId);
  if (sel.dataset.built !== key) {
    const old = sel.value;
    sel.replaceChildren(...list.map(v => new Option(voiceName(v.id, v.label) + (v.cloned ? ' ★' : ''),v.id)));
    if (list.some(v => v.id === old)) sel.value = old;
    else delete sel.dataset.touched;
    sel.onchange = () => { sel.dataset.touched = '1'; };
    sel.dataset.built = key;
  }
  if (liveVoice.sampleId) sel.value = 'room_sample';
  else if (!sel.dataset.touched && list.some(v => v.id === m.suggestedVoice)) sel.value = m.suggestedVoice;
}

async function addToDemo(notes) {
  const input = $('bf-selling_points');
  const m=st.meeting;
  $('autoInvite').checked=false;
  const {meeting}=await api('/api/meeting/'+m.id+'/brief',{
    phaseId:m.phaseId,boardNotes:notes,brief:{selling_points:input.value},
  });
  if (st.meeting.phaseId !== m.phaseId) return;
  input.value=meeting.brief.selling_points.join(locale==='zh'?'；':'; ');
  st.edited.add('selling_points');
  acceptMeeting(meeting);
  toast(t('wb.used'));
}

async function saveEdit(k, v) {
  try {
    const { meeting } = await api(`/api/meeting/${st.meeting.id}/brief`, { phaseId:st.meeting.phaseId, brief: { [k]: v } });
    if (!confirming) acceptMeeting(meeting);
  } catch (e) { toast(e.message); }
}

function collectEdits() {
  const out = {};
  for (const k of st.edited) {
    const el = $('brief').querySelector(`[data-k="${k}"]:not(div)`);
    if (el) out[k] = el.value;
  }
  return out;
}

async function confirm(withPhone) {
  if (confirming || steppingOut || st.meeting?.review?.waiting || st.meeting?.status!=='listening') return;
  if (liveVoice.busy || (withPhone && liveVoice.sampleId)) return toast(t('sample.busy'));
  liveVoice.pause();
  const phone = withPhone ? $('phone').value.trim() : '';
  if (withPhone && !phone) return toast(t('enterNumber'));
  const current=st.meeting;
  confirming = true;
  renderDraft();
  stopReadouts();
  renderCoach();
  $('btnDial').disabled = true;
  $('btnTry').disabled = true;
  toast(t(withPhone ? 'buildingDial' : 'buildingJoin'));
  try {
    const { meeting } = await api(`/api/meeting/${st.meeting.id}/confirm`, {
      brief: collectEdits(), voice: liveVoice.sampleId ? 'room_sample' : $('voice').value,
      sampleId:liveVoice.sampleId, phone,
      phaseId:current.phaseId, reviewSequence:current.review?.sequence, processed:current.review?.processed,
    });
    acceptMeeting(meeting);
  } catch (e) {
    toast(errorText(e), 6000);
  } finally {
    confirming = false;
    $('stepOut').disabled = false;
    renderCoach();
    $('btnTry').disabled = false;
    renderDraft();
    $('btnDial').disabled = !st.meeting.outbound || Boolean(liveVoice.sampleId);
  }
}

async function endHost() {
  await api(`/api/meeting/${st.meeting.id}/end`, {rows:[...pendingLines.values()]}).catch(() => {});
}
window.addEventListener('pagehide', event => {
  if (event.persisted || !st.meeting?.translation || st.role !== 'host' || st.meeting.status === 'ended') return;
  navigator.sendBeacon('/api/meeting/' + st.meeting.id + '/end', JSON.stringify({rows:[...pendingLines.values()]}));
});
function initMeetingRecorder() {
  const mount = $('meetingRecorder');
  mount.hidden = false;
  sessionRecorder = createSessionRecorder({
    mount,
    getRtc: () => st.rtc,
    getTracks: () => st.tracks,
    excludeUid: (uid) => String(uid) === String(st.meeting?.listenerUid) || isTranslator(uid),
    getSnapshot: () => {
      const m = st.meeting || {};
      const discovery = m.mode === 'solution';
      const sol = m.solution || {};
      const b = { ...(m.brief || {}), ...collectEdits() };
      const solutionRows = [];
      const pushRow = (label, val) => {
        const txt = Array.isArray(val) ? val.filter(Boolean).join(locale === 'zh' ? '；' : '; ') : String(val || '').trim();
        if (txt) solutionRows.push([label, txt]);
      };
      if (discovery) {
        pushRow(t('solution.outcome'), sol.outcome);
        pushRow(t('solution.stack'), sol.stack);
        pushRow(t('solution.constraints'), sol.constraints);
        pushRow(t('solution.unresolved'), sol.unresolved);
        pushRow(t('solution.agreed'), sol.agreed);
        pushRow(t('solution.pilot'), sol.pilot);
        for (const item of board.cards()) pushRow(t('wb.title')+' · '+item.label, item.text);
      }
      pushRow(t((discovery ? 'scene.' : 'field.') + 'customer'), b.customer);
      pushRow(t((discovery ? 'scene.' : 'field.') + 'callee'), b.callee);
      pushRow(t((discovery ? 'scene.' : 'field.') + 'next_step'), b.next_step || b.goal);
      pushRow(t((discovery ? 'scene.' : 'field.') + 'limits'), b.limits);
      pushRow(t((discovery ? 'scene.' : 'field.') + 'greeting'), b.greeting);

      const currentDiffs = [];
      if (m.review?.base) {
        const textOf = (v) => (Array.isArray(v) ? v.join(locale === 'zh' ? '；' : '; ') : String(v || ''));
        for (const key of [...(m.fields || []).map(([k]) => k), 'assistant_name', 'greeting']) {
          const before = textOf(m.review.base[key]);
          const after = textOf(b[key]);
          if (before !== after) currentDiffs.push({ label: t('scene.' + key), before, after });
        }
      }

      const lines = (m.lines || []).map((l) => {
        if (l.who === 'system') {
          return {
            system: true,
            text: t(l.event === 'review' ? 'review.left' : 'review.joined', { name: l.name || m.demo?.name || t('agent'), n: l.round || 1 }),
          };
        }
        return {
          ai: Boolean(l.who),
          who: l.who || (l.speaker ? speakerLabel(l.speaker, m) : t('host')),
          text: l.text || '',
          translated: l.translated || '',
        };
      });

      return {
        title: t('rec.packTitle'),
        agentName: m.demo?.name || b.assistant_name || '',
        agentRole: b.customer || '',
        solutionRows,
        currentDiffs,
        lines,
      };
    },
  });
}

async function leave() {
  if (sessionRecorder?.active) await sessionRecorder.stop();
  clearInterval(st.timer);
  clearInterval(peopleTimer);
  stopSpeechMonitor?.();
  liveVoice.dispose();
  if (st.role === 'host' && st.meeting) {
    await endHost();
    st.meeting.status = 'ended';
  }
  stopReadouts();
  try { st.rtc?.mic.close(); await st.rtc?.client.leave(); } catch {}
  location.href = localizedURL(st.role === 'host' ? '/' : '/meeting.html?bye=1');
}

$('btnEnter').onclick = enter;
$('switchRoute').onclick = () => {
  backup = !backup;
  $('gatewayError').hidden = true;
  translateView();
};
$('btnDial').onclick = () => confirm(true);
$('btnTry').onclick = () => confirm(false);
$('btnLeave').onclick = leave;
$('btnMute').onclick = async () => {
  st.muted = !st.muted;
  await st.rtc?.mic.setEnabled(!st.muted);
  $('btnMute').classList.toggle('on', st.muted);
  $('btnMute').setAttribute('aria-pressed', String(st.muted));
  $('btnMute').querySelector('.lbl').textContent = t(st.muted ? 'unmute' : 'mute');
};

$('entry').hidden = false;
const roomLanguage = $('roomLanguage');
$('meetingModeRow').hidden = !q.get('new');
$('meetingMode').value = q.get('mode') === 'demo' ? 'demo' : 'solution';
const validLanguage = code => Object.hasOwn(languages, code);
const interpretedInvite = q.has('t') && validLanguage(q.get('interpret')) && validLanguage(q.get('source'));
const roomOptions = interpretedInvite ? [...new Set([q.get('interpret'),q.get('source')])] : supported;
for (const code of roomOptions) roomLanguage.add(new Option(languages[code].name, code));
const translateTo = $('translateTo');
function translateOptions() {
  const previous = translateTo.value || (!translateTo.dataset.touched && q.get('translate'));
  translateTo.replaceChildren(new Option(t('v2v.off'), ''));
  for (const code of Object.keys(languages)) {
    if (code !== roomLanguage.value) translateTo.add(new Option(t('v2v.lang.'+code),code));
  }
  if (validLanguage(previous) && previous !== roomLanguage.value) translateTo.value = previous;
  $('translationHint').hidden = !translateTo.value && !interpretedInvite;
}
translateTo.onchange = () => { translateTo.dataset.touched = '1'; $('translationHint').hidden = !translateTo.value; };
roomLanguage.onchange = () => { roomLanguage.dataset.touched = '1'; translateOptions(); };
function translateView() {
  sessionRecorder?.syncLabels();
  if (st.meeting) {
    if (st.meeting.relay) $('relayState').textContent=t('relay.notice');
    render();
    if (st.role === 'host') showInvite();
    return;
  }
  if (!roomLanguage.dataset.touched) roomLanguage.value = interpretedInvite ? q.get('interpret') : locale;
  $('statePill').hidden = true;
  translateOptions();
  $('roomLanguageRow').hidden = !(q.get('new') || interpretedInvite);
  $('translateRow').hidden = !q.get('new') || backup;
  $('meetingModeRow').hidden = !q.get('new') || backup;
  $('relayNotice').hidden = !backup;
  $('switchRoute').hidden = !backupAvailable || !q.get('new');
  $('switchRoute').textContent = t(backup?'relay.primary':'relay.switch');
  if (backup) $('translationHint').hidden = true;
  if (q.get('bye')) {
    $('entryTitle').textContent = t('leftMeeting');
    $('btnEnter').hidden = true;
    $('entryText').textContent = '';
  } else if (q.get('new')) {
    $('entryTitle').textContent = t('openMeeting');
    $('btnEnter').textContent = t(backup ? 'relay.enter' : 'openRoom');
    $('roomLanguageRow').hidden = false;
  } else if (q.get('m')) {
    $('entryTitle').textContent = t(q.get('t') ? 'invited' : 'returnRoom');
  }
}
translateView();
onLocaleChange(translateView);
if (q.get('new') && !backupAvailable) {
  api('/api/status').then(status => {
    backupAvailable = status.meetingRelay;
    if (!st.meeting) translateView();
  }).catch(()=>{});
}
