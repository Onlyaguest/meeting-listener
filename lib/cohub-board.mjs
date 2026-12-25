import { applyBoardPatchToDocument, layoutShapeLabel, parseBoardDocument } from '@neta-art/cohub/board';

const colors = {
  topic: ['#ffedb9', '#784916'],
  path: ['#d9f2e7', '#145e4c'],
  second: ['#dfedff', '#245786'],
  question: ['#ffe6d4', '#993e1f'],
  decision: ['#e8f3cb', '#41622b'],
  note: ['#fff3c9', '#854a1b'],
};

export function emptyDocument() {
  return parseBoardDocument({
    board: {background: {color: '#fffefa', pattern: 'dots'}},
    items: {},
  }).document;
}

function shape(card) {
  const {id, kind, text, x, y, manual = false, confirmed = false} = card;
  const [fill, stroke] = colors[id === 'boardPathB' ? 'second' : kind];
  const size = {width: 320, height: 142};
  const props = {geometry: 'rounded', text, fontSize: 24};
  while (props.fontSize > 12 && layoutShapeLabel(props, size.width).height > size.height-14) {
    props.fontSize -= 2;
  }
  return {
    type: 'shape', position: {x, y}, size, props,
    style: {radius: 16, fill, fillOpacity: 1, stroke: confirmed ? '#126042' : stroke, strokeWidth: confirmed ? 4 : 2},
    metadata: {kind, manual, confirmed},
  };
}

function stroke({kind, points}) {
  if (kind === 'arrow') {
    const [x, y, endX, endY] = points;
    return {
      type: 'arrow', props: {start: {x, y}, end: {x: endX, y: endY}},
      style: {stroke: '#bc4b20', strokeWidth: 4},
    };
  }
  const samples = [];
  for (let i = 0; i < points.length; i += 2) samples.push({x: points[i], y: points[i+1]});
  return {type: 'draw', position: {x: 0, y: 0}, props: {points: samples}, style: {stroke: '#264e71', strokeWidth: 4}};
}

// The room owns the schema. Neither the model nor a browser may supply executable
// items. Validate the complete patch before publishing any part of a new version.
export function patchDocument(document, changes) {
  const items = {};
  for (const row of changes) {
    if (row.remove) items[row.id] = null;
    else items[row.id] = row.points ? stroke(row) : shape(row);
  }
  const exists = id => Object.hasOwn(items, id) ? !!items[id] : !!document.items[id];
  for (const branch of ['boardPathA', 'boardPathB']) {
    const id = 'to-' + branch;
    const connected = exists('boardTopic') && exists(branch);
    if (connected && !document.items[id]) {
      items[id] = {
        type: 'arrow', z: -1, locked: true,
        props: {start: {item: 'boardTopic'}, end: {item: branch}},
        style: {stroke: branch === 'boardPathA' ? colors.path[1] : colors.second[1], strokeWidth: 3},
      };
    } else if (!connected && document.items[id]) items[id] = null;
  }
  const result = applyBoardPatchToDocument(document, {items});
  if (!result.ok) throw new Error('Invalid meeting board patch');
  return result.document;
}
