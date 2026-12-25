import { t, locale } from './i18n.mjs';

const WIDTH = 960, CARD_W = 320, CARD_H = 142;
const $ = id => document.getElementById(id);
// Canvas2D fallback for clients where the GPU stage cannot start.
const colors = {
  topic:['#fff0ba','#79511a'], path:['#ddf3ea','#17654e'],
  second:['#e1effe','#245b88'], question:['#ffe6d4','#9c4523'],
  decision:['#ebf4cf','#416329'], note:['#fff5ce','#864f1c'],
};
const clamp = (v,max) => Math.round(Math.min(max,Math.max(0,v)));
const label = item => t(item.confirmed ? 'wb.confirmed' : 'wb.' + item.kind);

function arrow(ctx, x, y, toX, toY, color, bend = false) {
  const angle = Math.atan2(toY-y,toX-x);
  const end = bend ? (x < toX ? 0 : Math.PI) : angle;
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(x,y);
  if (bend) {
    const mid = (x+toX)/2;
    ctx.bezierCurveTo(mid,y,mid,toY,toX,toY);
  } else ctx.lineTo(toX,toY);
  for (const side of [-1,1]) {
    ctx.moveTo(toX,toY);
    ctx.lineTo(toX-15*Math.cos(end+side*.53),toY-15*Math.sin(end+side*.53));
  }
  ctx.stroke();
}

function stroke(ctx, item) {
  const p = item.points;
  if (item.kind === 'arrow') return arrow(ctx,...p,'#bc4b20');
  ctx.beginPath();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#264e71';
  ctx.moveTo(p[0],p[1]);
  for (let i=2; i<p.length; i+=2) ctx.lineTo(p[i],p[i+1]);
  ctx.stroke();
}

function linesOf(ctx, text) {
  const lines = [];
  let line = '';
  for (const word of text.match(/[a-zA-Z0-9]+[ ]?|./gu) || []) {
    if (line && ctx.measureText(line+word).width > CARD_W-40) {
      lines.push(line);
      line = '';
    }
    line += word;
  }
  if (line) lines.push(line);
  return lines;
}

function drawCard(ctx, item, font) {
  const {x,y} = item;
  const [paper,ink] = colors[item.id === 'boardPathB' ? 'second' : item.kind];
  ctx.fillStyle = '#42341e22';
  ctx.beginPath();
  ctx.roundRect(x+2,y+5,CARD_W,CARD_H,16);
  ctx.fill();
  ctx.fillStyle = paper;
  ctx.strokeStyle = item.confirmed ? '#28664a' : ink;
  ctx.lineWidth = item.confirmed ? 3 : 2;
  ctx.beginPath();
  ctx.roundRect(x,y,CARD_W,CARD_H,16);
  ctx.fill();
  ctx.stroke();

  const parts = item.kind === 'path' ? item.text.split(/[|｜]/) : [];
  const branch = parts.length > 1 && parts[0].length <= 18 ? parts.shift().trim() : '';
  const text = branch ? parts.join(' ').trim() : item.text;
  ctx.fillStyle = ink;
  ctx.font = '700 17px '+font;
  const heading = item.confirmed && ['decision','question'].includes(item.kind) ? t('wb.note') : t('wb.'+item.kind);
  ctx.fillText(branch || heading,x+20,y+31,186);
  ctx.textAlign = 'right';
  ctx.font = '650 15px '+font;
  const source = item.manual || item.kind === 'note' ? t('wb.human') : t('wb.ai');
  ctx.fillText(item.confirmed ? '✓ '+t('wb.confirmed') : source, x+CARD_W-20,y+31,95);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#2b2118';
  let size = 26, lines;
  while (size >= 14) {
    ctx.font = '650 '+size+'px '+font;
    lines = linesOf(ctx,text);
    const orphan=lines.length>1 && lines.at(-1).trim().length===1;
    if ((lines.length*(size+4) <= 92 && !orphan) || size===14) break;
    size-=2;
  }
  const count = Math.min(lines.length, Math.floor(92/(size+4)));
  const top = y+83+size*.35-(count-1)*(size+4)/2;
  for (let i=0; i<count; i++) {
    const more = i===count-1 && count<lines.length;
    ctx.fillText(lines[i]+(more?'…':''),x+20,top+i*(size+4),CARD_W-40);
  }
}

function paint(canvas, items, preview) {
  const ctx=canvas.getContext('2d');
  const height=canvas.height/2;
  ctx.setTransform(2,0,0,2,0,0);
  ctx.fillStyle='#fffefa';
  ctx.fillRect(0,0,WIDTH,height);
  ctx.fillStyle='#e8e2d6';
  for(let x=12;x<WIDTH;x+=24) for(let y=12;y<height;y+=24) ctx.fillRect(x,y,2,2);
  ctx.lineCap=ctx.lineJoin='round';
  const cards=items.filter(i=>i.text).map(item=>preview?.id===item.id ? preview : item);
  const topic=cards.find(item=>item.kind==='topic');
  if(topic) for(const path of cards.filter(item=>item.kind==='path')){
    const forward=path.x>topic.x;
    const start=topic.x+(forward?CARD_W:0), end=path.x+(forward?-5:CARD_W+5);
    arrow(ctx,start,topic.y+CARD_H/2,end,path.y+CARD_H/2,colors[path.id==='boardPathB'?'second':'path'][1],true);
  }
  const font=getComputedStyle(canvas).fontFamily;
  for(const item of cards) drawCard(ctx,item,font);
  for(const item of items) if(item.points) stroke(ctx,item);
  if(preview?.points) stroke(ctx,preview);
}

function hitStroke(points, x, y) {
  for (let i=2;i<points.length;i+=2) {
    const ax=points[i-2], ay=points[i-1], dx=points[i]-ax, dy=points[i+1]-ay;
    const t=Math.min(1,Math.max(0,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy || 1)));
    if (Math.hypot(x-ax-dx*t,y-ay-dy*t) < 15) return true;
  }
  return false;
}

function mergeDelta(board, delta) {
  const rows=new Map(board.items.map(item=>[item.id,item]));
  const items={...board.document.items,...delta.nodes};
  for(const id of delta.removed) {
    rows.delete(id);
    delete items[id];
  }
  for(const row of delta.items) rows.set(row.id,row);
  return {
    version:delta.version, height:delta.height, paused:delta.paused,
    items:[...rows.values()], document:{...board.document,items},
  };
}

export function meetingBoard(state, api, toast, useNotes) {
  const surface=$('boardCanvas'), canvas=$('boardFallback'), panel=$('whiteboard'), editor=$('cardEditor');
  let data, version=-1, loading=false, tool='select', drag, edit, lastLocale, lastStatus;
  let stage, fallback=false;
  let socket, retryAt=0, backoff=1000, preloaded=false;
  const host=()=>state.role==='host';
  const writable=()=>['listening','demo'].includes(state.meeting.status);
  const confirmed=()=>[...new Set(data.items.filter(c=>c.confirmed).map(c=>c.text.replace(/[;；]/g,'，')))];
  const endpoint=()=>'/api/meeting/'+state.meeting.id+'/board';

  function showEmptyState() {
    $('boardEmpty').hidden=!!data?.items.length || !!drag || tool!=='select' || !!stage?.hasPreview?.();
  }

  function connect() {
    if (socket || Date.now()<retryAt || !writable() || !window.WebSocket) return;
    if (!preloaded) {
      const link=document.createElement('link');
      link.rel='modulepreload';
      link.href='/vendor/cohub-board.mjs';
      link.fetchPriority='low';
      document.head.append(link);
      preloaded=true;
    }
    const url=new URL(endpoint(),location.origin);
    url.protocol=location.protocol==='https:'?'wss:':'ws:';
    const token=new URLSearchParams(location.search).get('t');
    if (token) url.searchParams.set('t',token);
    try { socket=new WebSocket(url); }
    catch { retryAt=Date.now()+30000; return; }
    socket.onopen=()=>{ backoff=1000; };
    socket.onmessage=event=>{
      const message=JSON.parse(event.data);
      if (message.awareness) {
        stage?.receive(message.awareness);
        if (!data?.items.length) showEmptyState();
      } else receive(message);
    };
    socket.onclose=event=>{
      socket=null;
      retryAt=event.code===1000?Infinity:Date.now()+backoff;
      backoff=Math.min(30000,backoff*2);
      stage?.clearPeers();
      showEmptyState();
    };
  }

  function preview(gesture) {
    if (socket?.readyState===1 && (gesture===null || socket.bufferedAmount<64000)) {
      socket.send(JSON.stringify(gesture));
    }
  }

  function receive({board,delta}) {
    if (board) adopt(board);
    if (!delta || delta.version<=version) return;
    if (!data || delta.from!==version) return load();
    adopt(mergeDelta(data,delta));
  }

  async function startStage() {
    try {
      const {mount}=await import('/vendor/cohub-board.mjs');
      stage=await mount(surface,data,{t, change, openEditor, writable, preview});
      stage.active(!panel.hidden);
      stage.choose(tool);
      $('fitBoard').hidden=false;
      surface.dataset.engine='cohub';
    } catch (error) {
      console.warn('Cohub Board unavailable, using Canvas2D', error.message);
      fallback=true;
      surface.hidden=true;
      canvas.hidden=false;
    }
    draw();
  }

  function show(visible) {
    panel.hidden=!visible;
    $('room').classList.toggle('wb-open',visible);
    $('openBoard').hidden=visible;
    stage?.active(visible);
    if(visible) {
      $('boardIndex').open=window.innerWidth<600;
      draw();
    }
  }

  function draw() {
    if (!data) return;
    const languageChanged=lastLocale!==locale;
    lastLocale=locale;
    lastStatus=state.meeting.status;
    const items=data.items;
    surface.style.aspectRatio=WIDTH+' / '+data.height;
    const readOnly=!writable();
    showEmptyState();
    $('boardState').textContent=t(readOnly?'wb.ended':data.paused?'wb.paused':'wb.live');
    $('boardState').dataset.paused=String(data.paused || readOnly);
    $('boardHint').textContent=t(tool==='select'?'wb.hint':tool==='erase'?'wb.eraseHint':'wb.drawHint');
    $('pauseBoard').hidden=!host() || readOnly;
    $('pauseBoard').textContent=t(data.paused?'wb.resume':'wb.pause');
    $('useBoard').hidden=!host() || state.meeting.status!=='listening' || !(confirmed().length || state.meeting.appliedNotes?.length);
    $('newCard').disabled=readOnly;
    $('downloadBoard').disabled=!items.length || (!stage && !fallback);
    $('boardJson').disabled=!data.document || !items.length;
    for (const button of tools) button.disabled=readOnly;
    const list=$('boardIndex').querySelector('div');
    list.replaceChildren();
    for(const item of items.filter(c=>c.text)) {
      const entry=document.createElement('button');
      entry.type='button';
      entry.textContent=label(item)+' · '+item.text;
      entry.onclick=()=>openEditor(item);
      list.append(entry);
    }
    $('boardIndex').hidden=!list.childElementCount;
    if (stage) stage.update(data,languageChanged);
    else if (fallback) {
      if (canvas.height!==data.height*2) canvas.height=data.height*2;
      paint(canvas,items,drag?.preview);
    }
  }

  function adopt(next) {
    if (!next || next.version <= version) return;
    const first=!data;
    version=next.version;
    data=next;
    $('openBoard').textContent=t('wb.show');
    if (first) {
      show(true);
      startStage();
    }
    else draw();
  }

  async function load() {
    if(loading) return;
    loading=true;
    try { adopt((await api(endpoint())).board); }
    catch { toast(t('wb.failed')); }
    finally { loading=false; }
  }

  async function change(action) {
    if (!writable()) return false;
    try {
      const response=await api(endpoint(),{...action,since:version});
      await receive(response);
      if (action.action==='move') return response.delta?.version ?? response.board.version;
      return true;
    } catch(e) {
      const message=t(e.status===409?'wb.conflict':e.status===403?'wb.locked':e.status===413?'wb.full':'wb.failed');
      if (editor.open) $('cardHint').textContent=message;
      else toast(message);
      if (e.status===409) await load();
      return false;
    }
  }

  $('openBoard').onclick=async()=>{
    if (data) show(true);
    else if (host()) await change({action:'open'});
    else await load();
    if (!panel.hidden) panel.scrollIntoView({block:'nearest'});
  };
  $('hideBoard').onclick=()=>{
    show(false);
    $('roomCall').scrollIntoView({block:'nearest'});
  };
  $('pauseBoard').onclick=()=>change({action:'pause',paused:!data.paused});
  $('useBoard').onclick=async()=>{
    $('useBoard').disabled=true;
    try {
      await useNotes(confirmed());
      draw();
    } catch(e) {
      toast(t(e.status===409?'wb.conflict':e.status===413?'wb.full':'wb.failed'));
    } finally { $('useBoard').disabled=false; }
  };
  $('fitBoard').onclick=()=>stage?.fit();
  function download(extension, url) {
    const link=document.createElement('a');
    link.download='meeting-board-'+Date.now()+'.'+extension;
    link.href=url;
    link.click();
  }
  $('downloadBoard').onclick=()=>{
    try { download('png', stage ? stage.png() : canvas.toDataURL('image/png')); }
    catch { toast(t('wb.failed')); }
  };
  $('boardJson').onclick=()=>{
    const blob=new Blob([JSON.stringify(data.document,null,2)], {type:'application/json'});
    const url=URL.createObjectURL(blob);
    download('json',url);
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  };

  function openEditor(item) {
    edit=item;
    const locked=!writable() || (!host() && item?.confirmed);
    $('cardTitle').textContent=t(item?'wb.edit':'wb.new');
    $('cardText').value=item?.text || '';
    $('cardText').readOnly=!!locked;
    $('confirmRow').hidden=!host() || locked;
    $('cardConfirmed').checked=!!item?.confirmed;
    $('cardSave').hidden=!!locked;
    $('cardRemove').hidden=locked || !item || (item.kind!=='note' && !(host() && item.manual));
    $('cardRemove').textContent=t(item?.kind==='note'?'wb.remove':'wb.restore');
    $('cardHint').textContent=t(locked?'wb.locked':'wb.shared');
    editor.showModal();
    $('cardText').focus();
  }
  $('newCard').onclick=()=>openEditor(null);
  $('cardCancel').onclick=()=>editor.close();
  $('cardRemove').onclick=async()=>{
    if (await change({action:edit.kind==='note'?'erase':'restore',id:edit.id,revision:edit.revision})) editor.close();
  };
  $('boardForm').onsubmit=async e=>{
    e.preventDefault();
    const text=$('cardText').value.trim();
    if (!text || $('cardSave').disabled) return;
    const op=edit ? {action:'edit',id:edit.id,revision:edit.revision} : {action:'add',kind:'note'};
    $('cardSave').disabled=true;
    if (await change({...op,text,confirmed:host() && $('cardConfirmed').checked})) editor.close();
    $('cardSave').disabled=false;
  };

  const tools=panel.querySelectorAll('button[data-tool]');
  for(const button of tools) button.onclick=()=>{
    tool=surface.dataset.tool=canvas.dataset.tool=button.dataset.tool;
    stage?.choose(tool);
    for (const b of tools) b.setAttribute('aria-pressed',String(button===b));
    draw();
  };
  function position(event) {
    const r=canvas.getBoundingClientRect();
    return [clamp((event.clientX-r.left)*WIDTH/r.width,WIDTH),clamp((event.clientY-r.top)*data.height/r.height,data.height)];
  }
  canvas.onpointerdown=e=>{
    if(!writable() || drag || e.button!==0) return;
    const [x,y]=position(e);
    if (tool==='erase') {
      const hit=data.items.findLast(i=>i.points && hitStroke(i.points,x,y));
      if(hit) change({action:'erase',id:hit.id,revision:hit.revision});
      return;
    }
    let item;
    if(tool==='select'){
      item=data.items.findLast(i=>i.text && x>=i.x && y>=i.y && x<=i.x+CARD_W && y<=i.y+CARD_H);
      if(!item) return;
    }
    canvas.setPointerCapture(e.pointerId);
    drag={pointer:e.pointerId,x,y,item,preview:item ? {...item} : {kind:tool,points:[x,y,x,y]}};
    $('boardEmpty').hidden=true;
  };
  canvas.onpointermove=e=>{
    if(drag?.pointer!==e.pointerId) return;
    const [x,y]=position(e);
    const {preview,item}=drag;
    if(item) {
      preview.x=clamp(item.x+x-drag.x,WIDTH-CARD_W);
      preview.y=clamp(item.y+y-drag.y,data.height-CARD_H);
    } else if (tool==='arrow') preview.points=[drag.x,drag.y,x,y];
    else if(preview.points.length<640) preview.points.push(x,y);
    paint(canvas,data.items,preview);
  };
  canvas.onpointercancel=()=>{drag=null; draw();};
  canvas.onpointerup=async e=>{
    if(drag?.pointer!==e.pointerId) return;
    const {preview,item}=drag;
    drag=null;
    if (item) {
      const {id,revision,x,y}=preview;
      if(Math.hypot(item.x-x,item.y-y)<5) openEditor(item);
      else await change({action:'move',id,revision,x,y});
    } else await change({action:'add',...preview});
    draw();
  };

  return {
    sync(m, isHost) {
      if(m.mode!=='solution') return;
      connect();
      $('openBoard').textContent=t(data?'wb.show':'wb.open');
      $('openBoard').hidden=!!data && !panel.hidden || (!data && (!isHost || !writable()));
      if(m.boardVersion!=null && m.boardVersion>version) load();
      if(data && (lastLocale!==locale || lastStatus!==m.status)) draw();
    },
    cards:()=> (data?.items || []).filter(i=>i.text).map(i=>({label:label(i),text:i.text})),
  };
}
