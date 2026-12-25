// Agora V2V DataStream. Messages may arrive out of sequence or multiple times.
const decode = new TextDecoder();

export function createCaptionReceiver(onUpdate, { sourceOnly = false } = {}) {
  const pending = new Map();
  const turns = new Map();
  return (uid, bytes) => {
    if (!Number.isInteger(Number(uid)) || !(bytes instanceof Uint8Array) || bytes.length > 16384) return;
    try {
      const [id, index, count, data] = decode.decode(bytes).split('|');
      const n = Number(count), i = Number(index);
      if (!id || !data || !Number.isInteger(n) || n < 1 || n > 64 || !Number.isInteger(i) || i < 1 || i > n) return;
      const packet = uid + '/' + id;
      const now = Date.now();
      for (const [key, p] of pending) if (p.expires < now) pending.delete(key);
      const p = pending.get(packet) || { parts: new Map(), n, expires: now + 12000 };
      if (p.n !== n) return;
      p.parts.set(i, data);
      if (p.parts.size < n) {
        if (pending.size >= 96) pending.delete(pending.keys().next().value);
        pending.set(packet,p);
        return;
      }
      pending.delete(packet);
      const encoded = Array.from({length:n},(_,j)=>p.parts.get(j+1)).join('');
      const msg = JSON.parse(decode.decode(Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0))));
      if (!['user.transcription','user.translation'].includes(msg.object) || msg.turn_id == null || !msg.stream_id) return;
      const translated = msg.object === 'user.translation';
      const key = uid + '/' + msg.turn_id;
      const row = turns.get(key) || {
        key, uid: Number(uid), speaker: Number(msg.stream_id), turn: String(msg.turn_id),
        text:'', translated:'', final:false,
      };
      if (row.final || row.speaker !== Number(msg.stream_id)) return;
      if (translated) {
        if (msg.transcript_text) row.text = msg.transcript_text.trim();
        row.translated = String(msg.text || '').trim();
        row.translationDone = msg.final === true;
      } else if (!row.transcriptionDone) {
        row.text = String(msg.text || '').trim();
        row.transcriptionDone = msg.final === true;
      }
      row.final = Boolean(row.text && ((sourceOnly && row.transcriptionDone) || (row.translationDone && row.translated)));
      turns.set(key,row);
      if (turns.size > 180) turns.delete(turns.keys().next().value);
      onUpdate({...row});
    } catch { /* Skip malformed frames without interrupting the room. */ }
  };
}
