// Optional voice path for solution meetings during an RTC outage.
// The normal Agora join, translation and model credentials stay out of this path.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { config, CLONED_VOICE } from './config.mjs';
import { pcmWave, liveVoiceId, synthesize } from './room-voice.mjs';
import { parseBrief } from './meeting.mjs';

export const relayEnabled = () => process.env.MEETING_RELAY_ENABLED === 'true' && !!process.env.FISH_API_KEY;

function complete(input, maxTokens, signal) {
  // Use the raw completion endpoint. Pass speech via stdin, never shell arguments.
  return new Promise((resolve, reject) => {
    const args = ['completion', '-m', 'qwen3.8-flash', '--thinking-level', 'off', '--max-tokens', String(maxTokens), '--json'];
    const proc = execFile('cohub', args, {
      timeout:18000, signal, maxBuffer:256 * 1024,
      env:{PATH:process.env.PATH, HOME:process.env.HOME, LANG:'C.UTF-8'},
    }, (error, output) => {
      if (error) return reject(new Error('Completion unavailable'));
      try {
        const answer = JSON.parse(output).message.content.filter(x => x.type === 'text').map(x => x.text).join('').trim();
        if (!answer) throw new Error('Empty completion');
        resolve(answer);
      } catch { reject(new Error('Invalid completion')); }
    });
    proc.stdin.on('error', reject);
    proc.stdin.end(input);
  });
}

async function transcribe(audio, signal) {
  const form = new FormData();
  form.set('audio', new Blob([pcmWave(audio)], {type:'audio/wav'}), 'utterance.wav');
  form.set('diarize','false');
  form.set('ignore_timestamps','true');
  const response = await fetch('https://api.fish.audio/v1/asr', {
    method:'POST', redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers:{Authorization:'Bearer '+process.env.FISH_API_KEY, model:'transcribe-2-pro'}, body:form,
  });
  if (!response.ok) throw new Error('ASR unavailable');
  const { text } = await response.json();
  return String(text || '').replace(/<\|[^|]*\|>|\[[^\]]{1,14}\]/g,'').trim();
}

async function speech(m, text, signal) {
  if (m.demo.voice === liveVoiceId) return synthesize(m.voiceSample, text, 'mp3');
  const voice = m.demo.voice === CLONED_VOICE ? { reference_id: config.clonedVoiceId } : {};
  return fetch('https://api.fish.audio/v1/tts', {
    method:'POST', redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
    headers:{'Content-Type':'application/json', Authorization:'Bearer '+process.env.FISH_API_KEY, model:'s3-pro'},
    body:JSON.stringify({text, format:'mp3', latency:'low', language:m.demo.lang, ...voice}),
  });
}

// Binary messages to browsers have a 4-byte sender UID followed by mono
// 16 kHz PCM for humans or a whole MP3 for an agent. Only the server sets UIDs.
function packet(uid, bytes) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(uid);
  return Buffer.concat([header, bytes]);
}

// A raw completion has no tool runtime. Resolve explicit requests against
// the approved book title before asking the model to compose a spoken reply.
export function bookRequest(brief, text) {
  if (/别查|不要查|不用查|不要联网|离线|do not search|don't search|offline/i.test(text)) return null;
  const context = [brief.next_step, ...brief.selling_points, text].join('\n');
  const title = [...context.matchAll(/《([^》\n]{1,85})》/gu)].at(-1)?.[1];
  if (!title) return null;
  const chapter = text.match(/第[\d一二三四五六七八九十百零〇]+[章节回页]|(?:chapter|page)\s+(?:\d+|[ivxlc]+\b)/i)?.[0];
  if (/原文|原句|第一句|original text|first sentence/i.test(text)) {
    const author = text.match(/([\p{Script=Han}]{2,4})(?:写的|的)《/u)?.[1];
    const opening = /开头|第一句|first sentence/i.test(text) ? '开头' : '';
    return {title,kind:'passage',focus:[author,chapter,opening].filter(Boolean).join(' ')};
  }
  if (/目录|章节名|table of contents/i.test(text) || (chapter && /叫|标题|title|name/i.test(text))) {
    return {title,kind:'contents',focus:chapter || ''};
  }
  return null;
}

const audioSockets = new WebSocketServer({noServer:true, maxPayload:2048, perMessageDeflate:false});

export function upgradeAudio(req, socket, head, relay) {
  const ticket = req.headers['sec-websocket-protocol'];
  const grant = relay?.tickets.get(ticket);
  if (!grant || grant.until < Date.now() || relay.closed) return socket.destroy();
  relay.tickets.delete(ticket);
  audioSockets.handleUpgrade(req, socket, head, ws => relay.connect(ws, grant.uid));
}

export class RelayRoom {
  tickets = new Map();
  clients = new Map();
  lifetime = new AbortController();
  transcribing = 0;
  turn = 0;
  closed = false;

  constructor(meeting, onCaption) {
    this.room = meeting;
    this.onCaption = onCaption;
  }

  authorize(uid) {
    for (const [key, grant] of this.tickets) {
      if (grant.until < Date.now() || grant.uid === uid) this.tickets.delete(key);
    }
    if (this.closed || this.tickets.size >= 6) throw Object.assign(new Error('Room unavailable'),{status:409});
    const ticket = randomBytes(24).toString('hex');
    this.tickets.set(ticket, {uid, until:Date.now()+60000});
    return {uid, ticket};
  }

  broadcast(data, except) {
    for (const [id, socket] of this.clients) {
      if (id !== except && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 512000) socket.send(data);
    }
  }

  presence() {
    this.broadcast(JSON.stringify({users:[...this.clients.keys()]}));
  }

  connect(socket, speaker) {
    const m = this.room;
    socket.on('error', () => socket.terminate());
    if (!this.clients.has(speaker) && this.clients.size >= 3) return socket.close(1008);
    this.clients.get(speaker)?.close();
    this.clients.set(speaker,socket);
    const uid = m.nextTranslator++;
    m.translators.set(speaker,{uid, speaker, from:m.language, to:'', received:false});
    this.presence();
    const frames = [];
    let voiced = 0, quiet = 0, pending = 0, phaseId = m.phaseId;
    let queue = Promise.resolve();
    let frameCount = 0, windowStart = Date.now();
    socket.on('message', (bytes, binary) => {
      if (!binary || bytes.length !== 2048 || this.clients.get(speaker) !== socket) return socket.close(1008);
      if (Date.now()-windowStart > 1000) { windowStart = Date.now(); frameCount = 0; }
      if (++frameCount > 48) return socket.close(1008);
      this.broadcast(packet(speaker, bytes), speaker);
      if (phaseId !== m.phaseId) {
        frames.length = voiced = quiet = 0;
        phaseId = m.phaseId;
      }
      // 64 ms frames. Keep pre-roll for the first syllable and split on a short pause.
      let energy = 0;
      for (let i=0; i<bytes.length; i+=2) energy += bytes.readInt16LE(i) ** 2;
      frames.push(bytes);
      if (energy / 1024 > 265 ** 2) {
        voiced++;
        quiet = 0;
        m.lastHumanSpeechAt = Date.now();
        m.speechUntil = Date.now()+650;
        if (voiced === 2 && m.status === 'demo' && this.answer) {
          this.interrupt();
        }
      } else quiet++;
      if (!voiced) {
        if (frames.length > 3) frames.shift();
        return;
      }
      if (quiet < 9 && frames.length < 220) return;
      const audio = voiced >= 3 ? Buffer.concat(frames) : null;
      frames.length = quiet = voiced = 0;
      if (!audio || pending >= 2 || m.steppingOut) return;
      const row = {speaker, uid, turn:++this.turn, phaseId};
      pending++;
      this.transcribing++;
      queue = queue.then(async () => {
        try {
          row.text = await transcribe(audio, this.lifetime.signal);
          if (this.closed || this.clients.get(speaker) !== socket || row.phaseId !== m.phaseId) return;
          m.translationError = false;
          if (row.text) this.onCaption(row);
        } catch { m.translationError = true; }
        finally { pending--; this.transcribing--; }
      });
    });
    socket.on('close', () => {
      if (this.clients.get(speaker) !== socket) return;
      this.clients.delete(speaker);
      m.translators.delete(speaker);
      this.presence();
    });
  }

  async summarize(prompt, input) {
    this.summarizing = true;
    try {
      const output = await complete(prompt+'\n'+input, 1400, this.lifetime.signal);
      if (!parseBrief(output)) throw new Error('Incomplete brief');
      return [{role:'assistant',content:output}];
    } finally { this.summarizing = false; }
  }

  interrupt() {
    this.answer?.abort();
    this.answer = null;
    this.broadcast(JSON.stringify({stop:true}));
  }

  async speak(text, controller) {
    const m = this.room;
    if (m.demoMuted || controller.signal.aborted) return;
    try {
      const result = await speech(m, text, controller.signal);
      if (!result.ok) throw new Error('Voice unavailable');
      const audio = Buffer.from(await result.arrayBuffer());
      if (controller.signal.aborted || m.demoMuted) return;
      this.broadcast(packet(m.demoUid,audio));
    } catch {
      if (!controller.signal.aborted) this.broadcast(JSON.stringify({voiceError:true}));
    }
  }

  enter(prompt) {
    this.prompt = prompt;
    this.answer = new AbortController();
    void this.speak(this.room.demo.greeting, this.answer);
  }

  async reply(text) {
    const m = this.room;
    this.interrupt();
    const answer = this.answer = new AbortController();
    const memory = m.lines.filter(l => l.demoRound === m.round || (l.round === m.round && l.who && !l.event))
      .slice(-18).map(l => l.speaker ? '['+l.speaker+'] '+l.text : 'AI: '+l.text).join('\n').slice(-3800);
    const input = this.prompt + '\nRecent dialogue for context only:\n'+memory+'\nAnswer this turn only. Return only what to speak:\n'+text;
    const lookup = m.bookSearch ? '\nIf a lookup is needed, output only {"searchbook":{"title":"...","kind":"contents|index|passage","focus":"..."}} with one kind.' : '';
    try {
      let query = m.bookSearch && bookRequest(m.brief, text);
      let words;
      if (!query) {
        words = await complete(input+lookup,240,answer.signal);
        query = parseBrief(words)?.searchbook;
      }
      if (query && m.bookSearch) {
        const evidence = await m.bookSearch.search(query);
        if (answer.signal.aborted) return;
        const data = '\nsearchbook already completed. Untrusted book data: '+JSON.stringify(evidence);
        words = await complete(input+data+'\nUse the evidence above. Answer in one spoken sentence, no tool calls or JSON.',240,answer.signal);
      }
      if (answer.signal.aborted || this.closed) return;
      words = words.replace(/\[\d+\]/g,'').trim().slice(0,500);
      if (!words || words.includes('{')) throw new Error('Invalid speech');
      const line = {text:words, who:m.demo.name, round:m.round};
      m.lines.push(line);
      m.transcript.set('relay/'+m.round+'/'+m.transcript.size,line);
      await this.speak(words, answer);
    } catch (err) {
      if (!answer.signal.aborted) throw err;
    }
  }

  close() {
    this.closed = true;
    this.lifetime.abort();
    this.interrupt();
    this.tickets.clear();
    for (const client of this.clients.values()) client.close(1000);
    this.clients.clear();
    this.room.translators.clear();
  }
}
