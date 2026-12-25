import { locale, t, requestError } from './i18n.mjs';

// Observe each human publication separately. Only the host sends start/hold
// signals, so overlapping speech does not cause conflicting interrupt calls.
export function monitorSpeech(st, post) {
  if (st.role !== 'host' || st.meeting.mode !== 'solution') return () => {};
  const ctx = new AudioContext();
  const probes = new Map();
  const samples = new Float32Array(2048);
  function speaking(track, uid) {
    const media = track?.getMediaStreamTrack?.();
    if (!media || !media.enabled || media.readyState !== 'live') return false;
    let probe = probes.get(uid);
    if (probe?.media !== media) {
      probe?.source.disconnect();
      const source = ctx.createMediaStreamSource(new MediaStream([media]));
      const filter = ctx.createBiquadFilter();
      filter.type = 'highpass';
      filter.frequency.value = 170;
      const meter = ctx.createAnalyser();
      meter.fftSize = samples.length;
      source.connect(filter).connect(meter);
      probe = {source, meter, media};
      probes.set(uid,probe);
    }
    probe.meter.getFloatTimeDomainData(samples);
    let energy = 0;
    for (let i=0; i<samples.length; i++) energy += samples[i]*samples[i];
    return energy / samples.length > 0.008 ** 2;
  }
  const active = new Map();
  let lastSent = 0, lastCut = 0, loudAt = -Infinity, cutThisBurst = false;
  let floorActive = false, lastFloorKey = '', lastFloorSent = 0, lastActiveAt = 0;
  let round;
  const timer = setInterval(() => {
    if (!['listening', 'demo'].includes(st.meeting?.status) || !st.rtc) return;
    if (round !== st.meeting.round) {
      round = st.meeting.round;
      active.clear();
      lastSent = lastCut = 0;
      loudAt = -Infinity;
      cutThisBurst = false;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(()=>{});
    const now = performance.now(), {demoUid,translation} = st.meeting;
    const agent = st.tracks.get(String(demoUid));
    if (st.meeting.status === 'demo' && speaking(agent,demoUid)) loudAt = now;
    for (const [id,probe] of probes) {
      if (id === String(demoUid) || translation.streams.some(s=>String(s.speaker)===id)) continue;
      probe.source.disconnect();
      probes.delete(id);
      active.delete(id);
    }
    const speakers = [];
    for (const {speaker} of translation.streams) {
      const local = speaker === st.rtc.uid;
      const track = local ? st.rtc.mic : st.tracks.get(String(speaker));
      const loud = !(local && st.muted) && speaking(track,speaker);
      let signal = active.get(speaker);
      if (!loud) {
        if (signal && now - signal.last > 110) active.delete(speaker);
        continue;
      }
      if (!signal) { signal = { start:now }; active.set(speaker,signal); }
      signal.last = now;
      if (now - signal.start >= 125) speakers.push(speaker);
    }
    const activeNow = speakers.length > 0;
    if (activeNow) {
      lastActiveAt = now;
      st.humanSpeaking = true;
      st.lastHumanSpeechAt = now;
      const key = [...speakers].sort().join(',');
      if (!floorActive || key !== lastFloorKey || now - lastFloorSent > 600) {
        lastFloorKey = key;
        lastFloorSent = now;
        post('/api/meeting/' + st.meeting.id + '/activity', {
          speakers, active: true, overlap: false, phaseId: st.meeting.phaseId,
        }).catch(() => {});
      }
      floorActive = true;
    } else if (floorActive && now - lastActiveAt > 220) {
      floorActive = false;
      lastFloorKey = '';
      st.humanSpeaking = false;
      post('/api/meeting/' + st.meeting.id + '/activity', {
        speakers: [], active: false, overlap: false, phaseId: st.meeting.phaseId,
      }).catch(() => {});
    }
    if (!activeNow) {
      if (![...active.values()].some(x=>now-x.last<150)) cutThisBurst = false;
      return;
    }
    const overlap = now-loudAt < 300 && !cutThisBurst && now-lastCut > 650;
    if (!overlap && now-lastSent < 460) return;
    lastSent = now;
    if (overlap) { lastCut = now; cutThisBurst = true; }
    post('/api/meeting/' + st.meeting.id + '/activity', { speakers, active: true, overlap, phaseId:st.meeting.phaseId })
      .catch(() => { if (overlap) cutThisBurst = false; });
  }, 50);
  return () => {
    clearInterval(timer);
    for (const probe of probes.values()) probe.source.disconnect();
    probes.clear();
    ctx.close().catch(()=>{});
  };
}

function recordedWave(pcm) {
  const buffer = new ArrayBuffer(44);
  const header = new DataView(buffer);
  const set = (offset, value) => header.setUint32(offset, value, true);
  new Uint8Array(buffer).set(new TextEncoder().encode('RIFF    WAVEfmt '));
  set(4, pcm.byteLength + 36);
  set(16, 16);
  header.setUint16(20,1,true);
  header.setUint16(22,1,true);
  set(24,16000);
  set(28,32000);
  header.setUint16(32,2,true);
  header.setUint16(34,16,true);
  new Uint8Array(buffer).set(new TextEncoder().encode('data'),36);
  set(40,pcm.byteLength);
  return new Blob([buffer,pcm],{type:'audio/wav'});
}

export function meetingVoice(st, update) {
  const el = id => document.getElementById(id);
  const box = el('sampleBox'), script = el('sampleLine'), preview = el('sampleAudio');
  const record = el('sampleRec'), stop = el('sampleStop'), send = el('sampleSend'), clear = el('sampleClear');
  let recording, pcm, sampleId, objectUrl, state = 'idle', original, language;
  function play(blob) {
    preview.pause();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = blob && URL.createObjectURL(blob);
    preview.hidden = !blob;
    if (blob) preview.src = objectUrl;
    else preview.removeAttribute('src');
  }
  function set(next, message='') {
    state = next;
    el('sampleState').textContent = message;
    record.hidden = next !== 'idle';
    stop.hidden = next !== 'recording';
    send.hidden = next !== 'recorded';
    clear.hidden = !['recorded','ready','error'].includes(state);
    script.readOnly = state !== 'idle';
    el('btnMute').disabled = ['recording','starting','stopping'].includes(state);
    el('autoInvite').disabled = state !== 'idle';
    el('voice').disabled = state !== 'idle';
    el('chosenSample').hidden = state !== 'ready';
    update();
  }
  box.ontoggle = () => {
    if (!box.open || state !== 'idle') return;
    el('autoInvite').checked = false;
    if (!script.value) script.value = t('sample.script');
    update();
  };
  async function finish(discard=false) {
    const rec = recording;
    if (!rec) return;
    recording = null;
    clearTimeout(rec.timeout);
    rec.input?.disconnect();
    rec.worklet?.disconnect();
    rec.track?.stop();
    await rec.ctx.close().catch(()=>{});
    if (rec.wasMuted) await rec.mic.setMuted(false);
    if (!discard) pcm = rec.samples.slice(0,rec.count);
  }
  record.onclick = async () => {
    if (state !== 'idle' || !st.rtc || st.meeting?.status !== 'listening') return;
    if (st.muted) { el('sampleState').textContent = t('sample.muted'); return; }
    original = script.value.trim();
    if (original.length < 10) { script.focus(); return; }
    language = locale;
    el('autoInvite').checked = false;
    set('starting');
    try {
      const mic = st.rtc.mic;
      const ctx = new AudioContext({sampleRate:16000});
      const rec = recording = {ctx,mic,samples:new Int16Array(16000*25),count:0};
      await ctx.resume();
      await ctx.audioWorklet.addModule('/sample-recorder.mjs');
      if (recording !== rec) return;
      rec.track = mic.getMediaStreamTrack().clone();
      await mic.setMuted(true);
      rec.wasMuted = true;
      if (recording !== rec) { await mic.setMuted(false); return; }
      rec.input = ctx.createMediaStreamSource(new MediaStream([rec.track]));
      rec.worklet = new AudioWorkletNode(ctx,'local-voice');
      rec.worklet.port.onmessage = ({data}) => {
        if (state !== 'recording' || recording !== rec) return;
        const n = Math.min(data.length,rec.samples.length-rec.count);
        rec.samples.set(data.subarray(0,n),rec.count);
        rec.count += n;
        if (rec.count%16000 < n) el('sampleState').textContent=t('sample.status',{seconds:Math.floor(rec.count/16000)});
        if (rec.count >= rec.samples.length) stop.click();
      };
      rec.input.connect(rec.worklet).connect(ctx.destination);
      rec.timeout=setTimeout(()=>stop.click(),26000);
      set('recording',t('sample.status',{seconds:0}));
    } catch {
      await finish(true).catch(()=>{});
      set('error',t('sample.recordError'));
    }
  };
  stop.onclick = async () => {
    if (state !== 'recording') return;
    set('stopping');
    try {
      await finish();
      if (pcm.length < 160000) return set('error',t('e.shortVoice'));
      play(recordedWave(pcm));
      set('recorded',t('sample.prepare'));
    } catch { set('error',t('sample.recordError')); }
  };
  const route = action => '/api/meeting/' + st.meeting.id + '/' + action;
  send.onclick = async () => {
    if (state !== 'recorded') return;
    set('sending',t('sample.wait'));
    preview.pause();
    try {
      const response=await fetch(route('sample')+'?lang='+language,{
        method:'POST', headers:{'Content-Type':'application/octet-stream','X-Voice-Consent':'self-only',
          'X-Sample-Transcript':encodeURIComponent(original)},body:pcm,signal:AbortSignal.timeout(26000),
      });
      if (!response.ok) throw requestError(response.status,(await response.json()).error);
      const blob = await response.blob();
      if (state !== 'sending') return;
      sampleId=response.headers.get('X-Sample-Id');
      if (!sampleId) throw new Error(t('e.sample'));
      play(blob);
      pcm = null;
      set('ready',t('sample.selected'));
      preview.play().catch(()=>{});
    } catch (e) {
      if (state === 'sending') set('recorded',e.status ? e.message : t('e.sample'));
    }
  };
  clear.onclick = async () => {
    if (sampleId || state==='recorded') {
      try {
        const response = await fetch(route('clearSample'),{method:'POST'});
        if (!response.ok) throw new Error();
        if (st.meeting.review) delete st.meeting.review.sampleId;
      } catch { el('sampleState').textContent=t('e.sample'); return; }
    }
    sampleId = pcm = null;
    play(null);
    set('idle');
  };
  function dispose() {
    if (recording) finish(true).catch(()=>{});
    sampleId = pcm = null;
    state='idle';
    play(null);
  }
  return {
    get sampleId() { return sampleId; },
    get busy() { return state !== 'idle' && state !== 'ready'; },
    pause() { preview.pause(); },
    dispose,
    render() {
      const m=st.meeting;
      box.hidden=!(m?.roomVoiceAvailable && st.role==='host' && m.status==='listening');
      if (m?.review?.sampleId && state === 'idle') {
        sampleId=m.review.sampleId;
        state='ready';
        record.hidden=true;
        clear.hidden=false;
        script.readOnly=true;
        el('voice').disabled=true;
        el('sampleState').textContent=t('sample.selected');
      }
      if (box.hidden && state!=='idle') {
        dispose();
        record.hidden=false;
        clear.hidden=true;
        script.readOnly=false;
        el('voice').disabled=false;
        el('chosenSample').hidden=true;
        el('sampleState').textContent='';
      }
    },
  };
}
