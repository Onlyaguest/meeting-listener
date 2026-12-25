// The room keeps the same participant, meter and recorder interfaces on both paths.
export async function joinRelay(st, {uid,ticket}, notify) {
  const ctx = new AudioContext({sampleRate:16000});
  const output = new Map();
  let socket, mic, input, stopped = false, generation = 0;
  const client = {remoteUsers:[], leave};

  async function leave() {
    if (stopped) return;
    stopped = true;
    socket?.close();
    mic?.stop();
    input?.disconnect();
    for (const channel of output.values()) channel.close();
    st.tracks.clear();
    return ctx.close();
  }

  function channel(sender) {
    if (output.has(sender)) return output.get(sender);
    const gain = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    const track = dest.stream.getAudioTracks()[0];
    const analyser = ctx.createAnalyser();
    const samples = new Float32Array(512);
    gain.connect(analyser);
    gain.connect(dest);
    gain.connect(ctx.destination);
    const nodes = new Set();
    const out = {
      until:0,
      getMediaStreamTrack:()=>track,
      getVolumeLevel() {
        analyser.getFloatTimeDomainData(samples);
        return Math.max(...samples);
      },
      setVolume(value) { gain.gain.value = value/100; },
      play(buffer) {
        if (out.until > ctx.currentTime+0.6) out.stop();
        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.connect(gain);
        nodes.add(node);
        node.onended = () => nodes.delete(node);
        const start = Math.max(ctx.currentTime+0.015, out.until);
        node.start(start);
        out.until = start+buffer.duration;
      },
      stop() {
        for (const node of nodes) node.stop();
        nodes.clear();
        out.until = 0;
      },
      close() {
        out.stop();
        track.stop();
        gain.disconnect();
        st.tracks.delete(String(sender));
      },
    };
    output.set(sender,out);
    st.tracks.set(String(sender),out);
    return out;
  }

  async function receive({data}) {
    if (stopped) return;
    if (typeof data === 'string') {
      const event = JSON.parse(data);
      if (event.stop) {
        generation++;
        for (const [id, sound] of output) if (id < st.meeting.hostUid) sound.stop();
      }
      if (event.voiceError) notify('relay.voiceError');
      if (event.users) {
        client.remoteUsers = event.users.filter(id => id !== uid).map(uid => ({uid}));
        for (const [id,sound] of output) {
          if (id >= st.meeting.hostUid && !event.users.includes(id)) {
            sound.close();
            output.delete(id);
          }
        }
      }
      return;
    }
    const sender = new DataView(data).getUint32(0,true);
    if (sender < st.meeting.hostUid) {
      const turn = generation;
      const buffer = await ctx.decodeAudioData(data.slice(4));
      if (!stopped && turn === generation && !st.meeting.demoMuted) channel(sender).play(buffer);
    } else {
      const pcm = new Int16Array(data,4);
      const buffer = ctx.createBuffer(1,pcm.length,16000);
      const floats = buffer.getChannelData(0);
      for (let i=0; i<pcm.length; i++) floats[i] = pcm[i]/32768;
      channel(sender).play(buffer);
    }
  }

  try {
    await ctx.resume();
    await ctx.audioWorklet.addModule('/relay-input.mjs');
    const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    mic = stream.getAudioTracks()[0];
    const url = new URL('/api/meeting/'+st.meeting.id+'/audio',location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url,ticket);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = message => receive(message).catch(()=>notify('relay.voiceError'));
    await new Promise((resolve,reject)=>{
      const timeout = setTimeout(()=>socket.close(),10000);
      socket.onopen = () => { clearTimeout(timeout); resolve(); };
      socket.onclose = () => { clearTimeout(timeout); reject(new Error('relay.disconnected')); };
    });
    socket.onclose = () => {
      if (stopped) return;
      leave();
      notify('relay.disconnected');
    };
    input = new AudioWorkletNode(ctx,'relay-input');
    ctx.createMediaStreamSource(stream).connect(input);
    input.connect(ctx.destination);
    input.port.onmessage = ({data}) => {
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 64000) socket.send(data);
    };
    return {uid,client,mic:{
      getMediaStreamTrack:()=>mic,
      setEnabled(value) { mic.enabled = value; },
      close() { mic.stop(); },
    }};
  } catch (error) {
    leave();
    throw error;
  }
}
