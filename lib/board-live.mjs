import { randomUUID } from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';

const sockets = new WebSocketServer({noServer:true, maxPayload:8192, perMessageDeflate:false});
const rooms = new WeakMap();

// Cohub keeps the same object for unchanged items, including arrow bindings.
// Record only the previous document and version, never mutable meeting rows.
function checkpoint(board) {
  return board && {version:board.version, items:board.document.items};
}

function send(ws, frame) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 512000) return ws.terminate();
  ws.send(frame);
}

export function publishBoard(meeting) {
  const room = rooms.get(meeting);
  const board = meeting.board;
  if (!room || !board || room.last?.version === board.version) return;
  const last = room.last;
  room.last = checkpoint(board);
  let message = {board};
  if (last) {
    const nodes = {};
    for (const [id,node] of Object.entries(board.document.items)) {
      if (last.items[id] !== node) nodes[id] = node;
    }
    const removed = Object.keys(last.items).filter(id => !board.document.items[id]);
    const items = board.items.filter(row => row.revision > last.version);
    message = {delta:{from:last.version, version:board.version, height:board.height,
      paused:board.paused, items, nodes, removed}};
  }
  const frame = JSON.stringify(message);
  for (const ws of room.clients) send(ws, frame);
  return message.delta;
}

// Only shapes of gestures cross this channel. Text, patches, permissions and
// durable item IDs are exclusively handled by the versioned board endpoint.
function point(value, height) {
  if (!Number.isFinite(value?.x) || !Number.isFinite(value.y)) return;
  return {x:Math.max(0,Math.min(value.x,960)), y:Math.max(0,Math.min(value.y,height))};
}

function preview(board, gesture, id) {
  const {height} = board;
  if (gesture?.kind === 'transform' && gesture.mode === 'translate' && gesture.items?.length === 1) {
    const item = gesture.items[0];
    const row = board.items.find(row => row.id === item?.itemId);
    const pos = point(item?.frame,height);
    if (!row?.text || !pos) return;
    const frame = {x:Math.min(pos.x,640), y:Math.min(pos.y,height-142), width:320, height:142, rotation:0};
    return {id,kind:'transform',mode:'translate',items:[{itemId:row.id,frame}],bounds:frame};
  }
  if (gesture?.kind === 'arrow') {
    const start = point(gesture.start,height);
    const current = point(gesture.current,height);
    if (start && current) return {id,itemId:id,kind:'arrow',start,current,color:'amber',size:4};
  }
  if (gesture?.kind === 'draw') {
    const {from,points} = gesture;
    if (!Number.isInteger(from) || from < 0 || from > 8192 ||
        !Array.isArray(points) || !points.length || points.length > 64) return;
    const samples = [];
    for (const sample of points) {
      const pos = point(sample,height);
      if (!pos || !Number.isFinite(sample.p)) return;
      samples.push({...pos,p:Math.max(0,Math.min(sample.p,1))});
    }
    return {id,itemId:id,kind:'draw',from,points:samples,color:'blue',size:4};
  }
}

function connect(ws, meeting) {
  const room = rooms.get(meeting) || {clients:new Set(), last:checkpoint(meeting.board)};
  rooms.set(meeting,room);
  room.clients.add(ws);
  const connectionId = randomUUID();
  let seq = 0, active, expiry, frames = 0, since = Date.now(), alive = true;
  function broadcast(update) {
    const frame = JSON.stringify({awareness:{connectionId,seq:++seq,update}});
    for (const other of room.clients) if (other !== ws) send(other,frame);
  }
  function cancel() {
    clearTimeout(expiry);
    if (active) broadcast({type:'gesture.cancel',gestureId:active});
    active = null;
  }
  const heartbeat = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  },20000);
  ws.on('pong', () => { alive = true; });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    clearInterval(heartbeat);
    room.clients.delete(ws);
    cancel();
    if (!room.clients.size) rooms.delete(meeting);
  });
  ws.on('message', (bytes,binary) => {
    if (Date.now()-since >= 1000) { since = Date.now(); frames = 0; }
    if (binary || ++frames > 100) return ws.close(1008);
    if (!meeting.board || !['listening','demo'].includes(meeting.status)) return;
    let value;
    try { value = JSON.parse(bytes); } catch { return ws.close(1008); }
    if (value === null) return cancel();
    const gesture = preview(meeting.board,value,active || 'live-'+connectionId+'-'+seq);
    if (!gesture) return;
    active = gesture.id;
    clearTimeout(expiry);
    expiry = setTimeout(cancel,4000);
    broadcast({type:'gesture',gesture});
  });
  if (meeting.board) send(ws,JSON.stringify({board:meeting.board}));
}

export function upgradeBoard(req, socket, head, meeting) {
  if (!meeting.discovery || meeting.status === 'ended' || rooms.get(meeting)?.clients.size >= 12) {
    return socket.destroy();
  }
  sockets.handleUpgrade(req,socket,head,ws => connect(ws,meeting));
}

export function closeBoard(meeting) {
  const room = rooms.get(meeting);
  if (room) for (const ws of room.clients) ws.close(1000);
}
