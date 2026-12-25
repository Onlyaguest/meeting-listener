import { layoutShapeLabel, resolveSceneArrow } from '@neta-art/cohub/board';
import { createBoardEditor } from '@neta-art/cohub/board/editor';
import { createBoardPresence } from '@neta-art/cohub/board/presence';
import { createBoardAssetManager, mountBoardStage } from '@neta-art/cohub/board/stage';
import { boardRenderTheme } from '@neta-art/cohub/board/render';
import { renderBoardExport } from '@neta-art/cohub/board/export';

const width = 960;
const clamp = (n, limit) => Math.round(Math.max(0, Math.min(n, limit)));

// Labels are local to the viewer. The shared document and portable JSON keep
// the original business text, independent of the interface language.
function displayDocument(board, t, previous, display) {
  const items = {...board.document.items};
  for (const row of board.items) {
    if (!row.text) continue;
    const item = items[row.id];
    if (previous?.document.items[row.id] === item) {
      items[row.id] = display.items[row.id];
      continue;
    }
    const source = row.manual || row.kind === 'note' ? t('wb.human') : t('wb.ai');
    const heading = row.confirmed ? '✓ ' + t('wb.confirmed') : t('wb.' + row.kind) + '  ·  ' + source;
    const body = row.kind === 'path' ? row.text.replace(/\s*[|｜]\s*/, ' → ') : row.text;
    const props = {...item.props, text:heading + '\n' + body};
    while (props.fontSize > 12 && layoutShapeLabel(props, item.size.width).height > item.size.height-14) {
      props.fontSize -= 2;
    }
    items[row.id] = {...item, props};
  }
  return {...board.document, items};
}

function strokePoints(samples, height) {
  // Bound long stylus strokes to the room protocol, retaining both endpoints.
  const count = Math.min(320, Math.max(2, samples.length));
  const points = [];
  for (let i=0; i<count; i++) {
    const point = samples[Math.round(i * (samples.length-1) / (count-1))];
    points.push(clamp(point.x, width), clamp(point.y, height));
  }
  return points;
}

export async function mount(host, initial, {t, change, openEditor, writable, preview}) {
  let board = initial;
  let shown = initial;
  let tool = 'select';
  let display = displayDocument(board, t);
  let pending = 0, lastSave, awareness, retiring;
  const moves = new Map();
  const peers = new Map();
  const key = 'meeting';
  const editor = createBoardEditor({
    document: display, key, initialTool:'select', touchRotation:false,
    activation: item => item.type === 'shape' ? 'tap' : 'select',
    onCommit(patch) {
      lastSave = save(patch);
      return lastSave;
    },
  });

  // The meeting assigns permanent stroke IDs. Retire the native preview when
  // the matching save settles, without cutting short the next gesture.
  const presence = createBoardPresence({editor, channel:{
    subscribe(handlers) {
      awareness = handlers.awareness;
      return () => { awareness = null; };
    },
    async updateAwareness(update) {
      if (update.type === 'gesture') {
        if (retiring) preview(null);
        retiring = null;
        preview(update.gesture);
      } else if (update.type === 'gesture.end' || update.type === 'gesture.cancel') {
        retiring = update;
        const clear = () => {
          if (retiring !== update) return;
          retiring = null;
          preview(null);
        };
        Promise.resolve(lastSave).then(clear,clear);
      }
    },
  }});
  function receive({connectionId,seq,update}) {
    if (update.type === 'gesture') peers.set(connectionId,{seq,id:update.gesture.id});
    else peers.delete(connectionId);
    awareness?.({payload:{connectionId, actorId:connectionId, actorName:'', seq, update}});
  }
  function clearPeers() {
    for (const [connectionId,{seq,id}] of peers) {
      receive({connectionId,seq:seq+1,update:{type:'gesture.cancel',gestureId:id}});
    }
  }

  function fit() {
    if (host.clientWidth) editor.setCamera({x:0, y:0, zoom:host.clientWidth / width});
  }
  function choose(next) {
    tool = next;
    if (editor.selection.length) editor.clearSelection();
    editor.tool = next === 'pen' ? 'draw' : next === 'erase' ? 'select' : next;
    if (next === 'pen' || next === 'arrow') {
      editor.activeStrokeSize = 4;
      editor.activeColor = next === 'pen' ? 'blue' : 'amber';
    }
  }

  // Keep the speculative document visible across rapid gestures. Older
  // replies must never roll back a newer stroke or interrupt an active drag.
  function reconcile() {
    if (pending || editor.gestureActive) return;
    moves.clear();
    shown = board;
    editor.loadDocument(display, key);
  }
  editor.subscribe(['interaction'], () => {
    if (!editor.gestureActive) queueMicrotask(reconcile);
  });

  async function move(op) {
    const prior = moves.get(op.id);
    if (prior) {
      const revision = await prior;
      if (!revision) return false;
      op.revision = Math.max(op.revision, revision);
    }
    return change(op);
  }

  async function save(patch) {
    const ids = Object.keys(patch.items || {});
    const id = ids[0];
    const node = editor.document.items[id];
    const row = shown.items.find(item => item.id === id);
    let op;
    if (ids.length === 1 && node && writable()) {
      if (row?.text && node.type === 'shape') {
        op = {
          action:'move', id, revision:row.revision,
          x:clamp(node.position.x, width-node.size.width),
          y:clamp(node.position.y, shown.height-node.size.height),
        };
      } else if (!row && node.type === 'draw') {
        const samples = node.props.points.map(p => ({x:p.x+node.position.x, y:p.y+node.position.y}));
        op = {action:'add', kind:'pen', points:strokePoints(samples, shown.height)};
      } else if (!row && node.type === 'arrow') {
        const {start, end} = resolveSceneArrow(editor.scene.get(id), editor.scene);
        op = {action:'add', kind:'arrow', points:strokePoints([start.point, end.point], shown.height)};
      }
    }
    pending++;
    try {
      if (op?.action === 'move') {
        const saved = move(op);
        moves.set(id,saved);
        await saved;
      } else if (op) await change(op);
    } finally {
      pending--;
      if (!editor.gestureActive && editor.selection.length) editor.clearSelection();
      reconcile();
    }
  }

  const source = {resolveFile:async () => null};
  const theme = {key:'light', ...boardRenderTheme('light')};
  theme.colors = {...theme.colors,
    blue:{...theme.colors.blue,stroke:0x264e71},
    amber:{...theme.colors.amber,stroke:0xbc4b20},
  };
  const stage = mountBoardStage(host, {
    editor, presence, source, assets:createBoardAssetManager(source), theme:() => theme,
    onSurfaceChange:fit,
    onPointer(phase, event, input) {
      if (phase !== 'down') return;
      if (!writable()) return false;
      if (tool === 'erase') {
        const hit = editor.itemAt(input.world);
        const row = board.items.find(item => item.id === hit?.id);
        if (row?.points) change({action:'erase', id:row.id, revision:row.revision});
        return false;
      }
      if (editor.interaction.type === 'idle') {
        if (editor.selection.length) editor.clearSelection();
        if (editor.tool !== (tool === 'pen' ? 'draw' : tool)) choose(tool);
      }
    },
    onActivate(item) {
      const row = board.items.find(entry => entry.id === item.id);
      if (row?.text) openEditor(row);
      editor.clearSelection();
      return true;
    },
  });
  if (!await stage.ready) {
    stage.destroy();
    presence.destroy();
    throw new Error('Cohub renderer unavailable');
  }
  fit();
  return {
    fit,
    choose,
    receive,
    clearPeers,
    hasPreview: () => peers.size > 0,
    active: visible => stage.setActive(visible),
    update(next, languageChanged) {
      if (next === board && !languageChanged) return;
      display = displayDocument(next, t, languageChanged ? null : board, display);
      board = next;
      reconcile();
    },
    png() {
      const result = renderBoardExport(stage.renderer, display, {
        colorScheme:'light', scale:2, padding:0,
        region:{kind:'rect', rect:{x:0, y:0, width, height:board.height}},
      });
      return result.canvas.toDataURL('image/png');
    },
  };
}
