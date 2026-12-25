import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const time = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const date = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai', month: 'long', year: 'numeric', day: 'numeric',
});

function dailyPage(timestamp) {
  const parts = Object.fromEntries(date.formatToParts(timestamp).map(p => [p.type, p.value]));
  const day = Number(parts.day);
  const suffix = day >= 11 && day <= 13 ? 'th' : ({1:'st', 2:'nd', 3:'rd'}[day % 10] || 'th');
  const uid = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', year: 'numeric',
  }).format(timestamp).replaceAll('/', '-');
  return { title: parts.month + ' ' + day + suffix + ', ' + parts.year, uid };
}

const fields = {
  outcome:'业务目标', baseline:'现状', stack:'现有系统', constraints:'约束',
  misunderstandings:'可能的理解偏差', alignment_question:'需要对齐的问题',
  unresolved:'待核实', agreed:'已确认的下一步',
  direction:'建议方案', pilot:'建议试点', ask:'建议追问', demoIdea:'建议演示',
};
const demoFields = {
  customer:'角色', callee:'对话对象', next_step:'目标', skills:'对话技能',
  must_ask:'必问', selling_points:'资料', objections:'异议处理', limits:'边界',
  tone:'口吻', greeting:'开场白', language:'语言', assistant_name:'名称',
};
function display(value) {
  return Array.isArray(value) ? value.join('、') : String(value ?? '').trim();
}
function describe(values, labels) {
  const result = [];
  for (const [key, label] of Object.entries(labels)) {
    const text = display(values?.[key]);
    if (text) result.push(label + ' · ' + text);
  }
  return result;
}

function lineText(row) {
  if (row.who === 'system') {
    if (row.event === 'review') return '—— 第 ' + row.round + ' 轮结束，讨论修改 ——';
    if (row.event === 'entered') return '—— 第 ' + row.round + ' 轮，' + row.name + ' 入会 ——';
    return row.text;
  }
  let speaker = row.who ? 'AI · ' + row.who : '参会者';
  if (row.speaker) speaker = row.speaker === 20001 ? '主持人' : '来宾 ' + (row.speaker - 20001);
  return speaker + '｜' + row.text + (row.translated ? '\n译文｜' + row.translated : '');
}

export function meetingSections(meeting) {
  const lines = meeting.lines.filter(l => typeof l.text === 'string' && l.text.trim());
  const human = lines.filter(l => !l.who);
  const summary = describe(meeting.solution, fields);
  const cards = (meeting.board?.items || []).filter(card => card.text);
  const topic = cards.find(card => card.kind === 'topic');
  for (const card of cards) {
    if (card.confirmed) summary.push('白板已确认 · ' + card.text);
  }
  const brief = meeting.brief?.goal || meeting.brief?.next_step || meeting.brief?.customer
    ? describe(meeting.brief, demoFields) : [];
  if (!summary.length && !brief.length && cards.length) {
    for (const card of cards) {
      const label = card.manual || card.kind === 'note' ? '白板记录' : '白板草稿';
      summary.push(label + ' · ' + card.text);
    }
  }
  if (!summary.length && !brief.length && human.length) {
    summary.push('会中简报尚未生成，以下为发言摘录');
    for (const line of new Set([human[0], human.at(-1)])) summary.push(lineText(line));
  }
  if (brief.length) {
    summary.push('**' + (meeting.reviewing ? '待确认的演示草稿' : '演示需求') + '**', ...brief);
  }
  const actions = {
    meeting_start:'开始会议', guest_join:'来宾加入', demo_in_room:'演示助手入场',
    interrupted:'打断演示助手', demo_muted:'静音演示助手', demo_unmuted:'恢复演示声音',
    review_start:'退场讨论修改', agent_gone:'助手离线', dial:'发起外呼', meeting_end:'结束会议',
  };
  const events = [];
  for (const e of meeting.events) {
    if (!Object.hasOwn(actions, e.type)) continue;
    const round = e.round ? ' · 第 ' + e.round + ' 轮' : '';
    const at = Number.isFinite(e.t) ? time.format(e.t) + '　' : '';
    events.push(at + actions[e.type] + round + (e.name ? ' · ' + e.name : ''));
    if (e.type !== 'demo_in_room') continue;
    const revision = meeting.revisions?.find(r => r.round === e.round);
    for (const change of revision?.changes || []) {
      if (!Object.hasOwn(demoFields, change.field)) continue;
      events.push(demoFields[change.field] + ' · ' + (display(change.before) || '空') + ' → ' + (display(change.after) || '空'));
    }
  }
  if (meeting.partial) events.unshift('原文可能有缺失，仅含已保存的字幕。');
  const title = meeting.solution?.outcome || meeting.brief?.next_step || topic?.text || human[0]?.text || '语音会议';
  const dateLabel = meeting.dateOnly || [
    new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Shanghai' }).format(meeting.createdAt),
    time.format(meeting.createdAt).slice(0,5) + '–' + time.format(meeting.endedAt).slice(0,5),
  ].join(' ');
  return {
    title: '[[聆听者]] ' + dateLabel + ' · ' + String(title).replace(/\s+/g,' ').slice(0,55),
    sections: [
      ['会议纪要', summary],
      ['分人原文', lines.map(lineText)],
      ['过程记录', events],
    ],
  };
}

// Reuse the same UIDs after partial batch writes, process restarts or lost responses.
function blockUid(meeting, label) {
  return createHash('sha256').update('listener/' + meeting.id + '/' + (meeting.createdAt ?? meeting.dateOnly) + '/' + label)
    .digest('base64url').slice(0,9);
}

async function request(graph, token, endpoint, body) {
  let url = new URL('https://api.roamresearch.com/api/graph/' + encodeURIComponent(graph) + '/' + endpoint);
  const headers = {
    'Content-Type':'application/json', Authorization:'Bearer ' + token, 'X-Authorization':'Bearer ' + token,
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, {
      method:'POST', headers, body:JSON.stringify(body), redirect:'manual', signal:AbortSignal.timeout(15000),
    });
    if ([301,302,307,308].includes(response.status)) {
      url = new URL(response.headers.get('location'), url);
      if (url.protocol !== 'https:' || !url.hostname.endsWith('.api.roamresearch.com')) {
        throw new Error('Unexpected Roam redirect');
      }
      continue;
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after')) || 8;
      await new Promise(resolve => setTimeout(resolve, Math.min(60000, Math.max(1000, retryAfter * 1000))));
      continue;
    }
    if (!response.ok) throw new Error('Roam HTTP ' + response.status);
    if (endpoint === 'write') {
      await response.text();
      return;
    }
    const data = await response.json();
    if (!Object.hasOwn(data, 'result')) throw new Error('Invalid Roam response');
    return data.result;
  }
  throw new Error('Too many Roam redirects');
}

export async function writeMeeting(meeting, { graph, token, parentUid }) {
  const post = (route, body) => request(graph, token, route, body);
  if (parentUid) {
    const rows = await post('q', {
      query:'[:find ?uid :in $ ?uid :where [?b :block/uid ?uid]]',
      args:[parentUid],
    });
    if (rows?.[0]?.[0] !== parentUid) throw new Error('Roam parent missing');
  } else {
    const page = dailyPage(meeting.createdAt ?? Date.parse(meeting.dateOnly));
    const rows = await post('q', {
      query:'[:find ?uid :in $ ?title :where [?p :node/title ?title] [?p :block/uid ?uid]]',
      args:[page.title],
    });
    if (!Array.isArray(rows)) throw new Error('Daily page lookup failed');
    if (!rows.length) await post('write', {action:'create-page', page});
    parentUid = rows[0]?.[0] || page.uid;
  }
  const {title, sections} = meetingSections(meeting);
  const root = blockUid(meeting, 'root');
  const create = (parent, uid, string, open) => ({
    action:'create-block', location:{'parent-uid':parent, order:'last'}, block:{uid, string, open},
  });
  const headings = [];
  const entries = [];
  for (const [i, [label, values]] of sections.entries()) {
    const section = blockUid(meeting, 'group' + i);
    headings.push(create(root, section, label, i === 0));
    for (const [j, value] of values.entries()) {
      entries.push(create(section, blockUid(meeting, i + '/' + j), value, false));
    }
  }
  const actions = [create(parentUid, root, title, false), ...headings, ...entries];
  async function existing() {
    const result = await post('pull', {
      eid:'[:block/uid "' + root + '"]',
      selector:'[:block/uid {:block/children [:block/uid {:block/children [:block/uid]}]}]',
    });
    const present = new Set();
    function visit(row) {
      if (!row) return;
      const uid = row[':block/uid'] ?? row.uid ?? row['block/uid'];
      if (uid) present.add(uid);
      for (const child of row[':block/children'] ?? row.children ?? row['block/children'] ?? []) visit(child);
    }
    visit(result);
    return present;
  }
  const before = await existing();
  for (const group of [actions.slice(0,1), headings, entries]) {
    const missing = group.filter(a => !before.has(a.block.uid));
    for (let i = 0; i < missing.length; i += 200) {
      const batch = missing.slice(i, i + 200);
      await post('write', batch.length === 1 ? batch[0] : {action:'batch-actions', actions:batch});
    }
  }
  const after = await existing();
  if (!actions.every(a => after.has(a.block.uid))) throw new Error('Roam verification pending');
  const links = await post('q', {
    query:'[:find ?uid :in $ ?parent ?uid :where [?p :block/uid ?parent] [?p :block/children ?b] [?b :block/uid ?uid]]',
    args:[parentUid,root],
  });
  if (links?.[0]?.[0] !== root) throw new Error('Roam parent verification pending');
  return { uid:root, parentUid, blocks:actions.length, url:'https://roamresearch.com/#/app/' + encodeURIComponent(graph) + '/page/' + root };
}

// Older meeting files have the source only on the meeting_start event.
export function pendingMeeting(snapshot) {
  const source = snapshot.source || snapshot.events?.find(e => e.type === 'meeting_start')?.mode;
  if (source !== 'live' && source !== 'relay') return null;
  if (!snapshot.lines?.some(l => !l.who && typeof l.text === 'string' && l.text.trim())) return null;
  if (snapshot.roamPending === false) return null;
  if (!snapshot.source) return {...snapshot, partial:true};
  return snapshot;
}

export function startRoamSync(directory, { graph, token, tokenFile, parentUid }) {
  if (!graph || (!token && !tokenFile)) return () => {};
  return startArchiveSync(directory, {
    service:'Roam', token, tokenFile, select:pendingMeeting,
    write:(meeting, credential) => writeMeeting(meeting, {graph, token:credential, parentUid}),
  });
}

// Separate queues and receipts so a failed destination never blocks another.
export function startArchiveSync(directory, {service, token, tokenFile, select, write}) {
  const suffix = '.' + service.toLowerCase();
  const tag = '[' + service + ']';
  const pending = new Set();
  let running = false;
  let retryAt = 0;
  let waitingForToken = false;
  async function drain() {
    if (running || !pending.size || Date.now() < retryAt) return;
    running = true;
    try {
      // A token file can arrive after the meeting ends. Check once per run
      // and keep the entire queue pending until the service has access.
      const credential = token || (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
      if (!credential) {
        if (!waitingForToken) console.warn(tag, 'waiting for readable token file');
        waitingForToken = true;
        return;
      }
      waitingForToken = false;
      for (const file of pending) {
        try {
          const receipt = file + suffix;
          if (!await fs.stat(receipt).catch(() => null)) {
            const meeting = select(JSON.parse(await fs.readFile(file,'utf8')));
            if (meeting) {
              // The writer can checkpoint an in-flight, non-idempotent request here.
              const info = await write(meeting, credential, receipt);
              await fs.writeFile(receipt + '.tmp', JSON.stringify(info), {mode:0o600, flush:true});
              await fs.rename(receipt + '.tmp', receipt);
              console.log(tag, 'verified', meeting.id, info.blocks);
            }
          }
          pending.delete(file);
        } catch (error) {
          const status = /^(?:Roam|Notion) HTTP \d+$|^Notion workspace mismatch$/.test(error.message) ? error.message : 'sync pending';
          console.warn(tag, path.basename(file), status);
          if (error.retryAfter) retryAt = Date.now() + error.retryAfter;
          if (/40[13]|429|503|529|workspace mismatch/.test(status)) break;
        }
      }
    } finally {
      running = false;
    }
  }
  fs.readdir(directory).then(async names => {
    const archived = [];
    const files = new Set(names);
    for (const name of files) {
      if (!/^m[a-f0-9]+\.json$/.test(name) || files.has(name + suffix)) continue;
      const file = path.join(directory, name);
      try {
        const meeting = select(JSON.parse(await fs.readFile(file, 'utf8')));
        if (meeting) archived.push({file, at:meeting.createdAt ?? Date.parse(meeting.dateOnly)});
      } catch {
        console.warn(tag, 'Unreadable archive', name);
      }
    }
    for (const {file} of archived.sort((a,b) => a.at - b.at)) pending.add(file);
    return drain();
  }).catch(error => {
    if (error.code !== 'ENOENT') console.warn(tag, 'Cannot read meeting archive');
  });
  setInterval(drain, 60000).unref();
  return file => { pending.add(file); void drain(); };
}
