import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { meetingSections, pendingMeeting, startArchiveSync } from './roam.mjs';

const richText = content => [{type:'text', text:{content}}];
const idPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
// At most 70 × 1000 UTF-16 units per request, including JSON escape overhead.
const batchSize = 70;

function contentBlocks(sections) {
  const blocks = [];
  function add(type, text) {
    blocks.push({object:'block', type, [type]:{rich_text:richText(text)}});
  }
  for (const [heading, lines] of sections) {
    add('heading_2', heading);
    // Keep turns together and split long text at a Unicode character boundary.
    let paragraph = '';
    for (const line of lines) {
      const text = line.replace(/\r\n?/g,'\n').replace(/^\*\*(.+)\*\*$/, '$1');
      if (paragraph && paragraph.length + text.length + 1 > 1000) {
        add('paragraph', paragraph);
        paragraph = '';
      }
      if (paragraph) paragraph += '\n';
      for (const char of text) {
        if (paragraph.length + char.length > 1000) {
          add('paragraph', paragraph);
          paragraph = '';
        }
        paragraph += char;
      }
    }
    if (paragraph) add('paragraph', paragraph);
  }
  return blocks;
}

function notionClient(token) {
  return async (path, method = 'GET', body) => {
    const response = await fetch('https://api.notion.com/v1/' + path, {
      method, redirect:'error', signal:AbortSignal.timeout(60000),
      headers:{Authorization:'Bearer ' + token, 'Notion-Version':'2026-12-01', 'Content-Type':'application/json'},
      body:JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error('Notion HTTP ' + response.status);
      error.status = response.status;
      if (response.status === 503) {
        const data = await response.json().catch(() => null);
        error.committedId = data?.additional_data?.committed_resource_id;
      }
      if (response.status === 429 || response.status === 529) {
        error.retryAfter = (Number(response.headers.get('retry-after')) || 60) * 1000;
      }
      throw error;
    }
    return response.json();
  };
}

async function* children(request, id) {
  let cursor;
  do {
    const query = new URLSearchParams({page_size:'100'});
    if (cursor) query.set('start_cursor',cursor);
    const page = await request('blocks/' + id + '/children?' + query);
    yield* page.results;
    cursor = page.next_cursor;
    if (page.has_more && !cursor) throw new Error('Incomplete Notion listing');
  } while (cursor);
}

async function destination(request, {pageId, databaseId, dataSourceId}, title) {
  if (pageId) {
    for await (const item of children(request, pageId)) {
      if (item.child_page?.title === title) return {id:item.id};
    }
    return {parent:{page_id:pageId}, properties:{title:{title:richText(title)}}};
  }
  if (databaseId) {
    const database = await request('databases/' + databaseId);
    if (database.data_sources?.length !== 1) throw new Error('Select one Notion data source');
    dataSourceId = database.data_sources[0].id;
  }
  const source = 'data_sources/' + dataSourceId;
  const schema = await request(source);
  const property = Object.values(schema.properties).find(p => p.type === 'title');
  if (!property) throw new Error('Missing Notion title');
  const match = await request(source + '/query', 'POST', {
    filter:{property:property.id, title:{equals:title}}, page_size:2,
  });
  if (match.results.length > 1 || match.has_more) throw new Error('Ambiguous Notion page');
  if (match.results.length) return {id:match.results[0].id};
  return {parent:{data_source_id:dataSourceId}, properties:{[property.id]:{title:richText(title)}}};
}

// A timeout may follow a successful write. Locate the same page on every retry
// and accept only a matching prefix, so edits in Notion are never overwritten.
async function verifiedCount(request, id, blocks) {
  let count = 0;
  for await (const actual of children(request, id)) {
    const expected = blocks[count];
    const text = plainText(actual[actual.type]?.rich_text);
    if (expected?.type !== actual.type || text !== expected[actual.type].rich_text[0].text.content) {
      throw new Error('Notion content changed');
    }
    count++;
  }
  return count;
}

// Meeting Notes accepts Markdown only at creation. Keep even pasted Notion
// tags and links literal, and preserve speaker changes as hard line breaks.
function notesMarkdown(blocks) {
  return blocks.map(block => {
    const text = block[block.type].rich_text[0].text.content;
    if (block.type === 'heading_2') return '## ' + text;
    return text.split('\n').map(line => line.trim()).filter(Boolean)
      .map(line => line.replace(/[\\\x60*_{}[\]()<>#+.!|~$&:=@-]/g, '\\$&')).join('\\\n');
  }).join('\n\n');
}

function plainText(parts) {
  return parts?.map(part => part.plain_text).join('') ?? '';
}

async function verifyNotes(request, note, title, blocks) {
  const data = note?.meeting_notes;
  const notesId = data?.children?.notes_block_id;
  if (!data?.is_full_page || note.in_trash || !idPattern.test(notesId) || plainText(data.title) !== title) {
    throw new Error('Notion meeting not ready');
  }
  // Markdown import may wrap paragraphs differently. Compare each section's
  // heading and text in order, ignoring differences in whitespace only.
  const expected = blocks.map(b => [b.type, b[b.type].rich_text[0].text.content]);
  const actual = [];
  for await (const block of children(request, notesId)) {
    actual.push([block.type, plainText(block[block.type]?.rich_text)]);
  }
  function sections(entries) {
    const result = [];
    for (const [type, text] of entries) {
      if (type === 'heading_2') result.push([text, '']);
      else if (type === 'paragraph' && result.length) result.at(-1)[1] += text.replace(/\s/g, '');
      else throw new Error('Unexpected Notion meeting block');
    }
    return JSON.stringify(result);
  }
  if (sections(actual) !== sections(expected)) throw new Error('Incomplete Notion meeting');
  return actual.length;
}

async function recoverNote(request, key, title) {
  const page = await request('blocks/meeting_notes/query', 'POST', {
    filter:{property:'title', filter:{operator:'string_contains', value:{type:'exact', value:key}}},
    limit:2,
  });
  const [note] = page.results;
  if (page.has_more || page.results.length !== 1 || plainText(note.meeting_notes?.title) !== title) {
    throw new Error('Unconfirmed Notion meeting creation');
  }
  return note;
}

// Without a calendar event every POST creates another note. Claim the
// archive before sending any text and keep the claim across lost responses.
async function createOrResumeNote(request, body, workspaceId, key, receipt) {
  const checkpoint = receipt + '.tmp';
  const state = {workspaceId, key};
  const options = {mode:0o600, flush:true};
  async function remember(id) {
    if (!idPattern.test(id)) throw new Error('Invalid Notion meeting');
    await fs.writeFile(checkpoint + '.next', JSON.stringify({...state, id}), options);
    await fs.rename(checkpoint + '.next', checkpoint);
  }
  let claimed = true;
  try {
    await fs.writeFile(checkpoint, JSON.stringify(state), {...options, flag:'wx'});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    claimed = false;
  }
  // Another worker may already have moved its checkpoint into place.
  const previous = await fs.readFile(claimed ? receipt : checkpoint, 'utf8').catch(error => {
    if (claimed && error.code === 'ENOENT') return null;
    throw error;
  });
  if (previous !== null) {
    const saved = JSON.parse(previous);
    if (saved.workspaceId !== workspaceId || saved.key !== key) throw new Error('Notion checkpoint mismatch');
    if (idPattern.test(saved.id)) return request('blocks/' + saved.id);
    const note = await recoverNote(request, key, body.title);
    await remember(note.id);
    return note;
  }
  let note;
  try {
    const result = await request('meeting_notes', 'POST', body);
    note = result.meeting_note;
  } catch (error) {
    if (idPattern.test(error.committedId)) {
      await remember(error.committedId);
    } else if ([400,401,403,404,409,413,422,429,529].includes(error.status) ||
               ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)) {
      // Only an unambiguously rejected request is safe to send again.
      await fs.unlink(checkpoint);
    }
    throw error;
  }
  await remember(note?.id);
  return note;
}

async function writeNativeNote(request, workspace, title, key, blocks, receipt) {
  if (!receipt) throw new Error('Missing Notion receipt path');
  const workspaceId = workspace.replaceAll('-', '').toLowerCase();
  const body = {title, markdown:notesMarkdown(blocks), markdown_version:'v2'};
  if (Buffer.byteLength(JSON.stringify(body)) > 500000 || blocks.length > 1000) {
    throw new Error('Notion meeting exceeds request limits');
  }
  const {bot} = await request('users/me');
  if (bot?.owner?.type !== 'user' || bot.workspace_id?.replaceAll('-', '').toLowerCase() !== workspaceId) {
    throw new Error('Notion workspace mismatch');
  }
  const note = await createOrResumeNote(request, body, workspaceId, key, receipt);
  const count = await verifyNotes(request, note, title, blocks);
  return {id:note.id, workspaceId, key, blocks:count, url:'https://www.notion.so/' + note.id.replaceAll('-','')};
}

export async function writeNotionMeeting(meeting, settings, receipt) {
  const ids = [settings.pageId,settings.databaseId,settings.dataSourceId,settings.meetingsWorkspaceId].filter(Boolean);
  if (ids.length !== 1 || !idPattern.test(ids[0])) throw new Error('Invalid Notion destination');
  const request = notionClient(settings.token);
  const content = meetingSections(meeting);
  const key = createHash('sha256').update(meeting.id + '/' + (meeting.createdAt ?? meeting.dateOnly))
    .digest('hex').slice(0,10);
  const title = content.title.replace('[[聆听者]]', '聆听者') + ' · ' + key;
  const blocks = contentBlocks(content.sections);
  if (settings.meetingsWorkspaceId) {
    return writeNativeNote(request, settings.meetingsWorkspaceId, title, key, blocks, receipt);
  }
  const target = await destination(request, settings, title);
  let id = target.id;
  if (!id) {
    const page = await request('pages', 'POST', {...target, children:blocks.slice(0,batchSize)});
    id = page.id;
  }
  if (!idPattern.test(id)) throw new Error('Invalid Notion page');
  const count = await verifiedCount(request, id, blocks);
  if (count < Math.min(batchSize,blocks.length)) throw new Error('Notion page not ready');
  for (let i=count; i<blocks.length; i+=batchSize) {
    await request('blocks/' + id + '/children', 'PATCH', {children:blocks.slice(i,i+batchSize)});
  }
  if (count !== blocks.length && await verifiedCount(request, id, blocks) !== blocks.length) {
    throw new Error('Incomplete Notion page');
  }
  return {id, blocks:blocks.length, url:'https://www.notion.so/' + id.replaceAll('-','')};
}

export function startNotionSync(directory, env = process.env) {
  const token = env.NOTION_TOKEN?.trim();
  const tokenFile = env.NOTION_TOKEN_FILE?.trim();
  const target = {
    meetingsWorkspaceId:env.NOTION_MEETINGS_WORKSPACE_ID?.trim(),
    pageId:env.NOTION_PARENT_PAGE_ID?.trim(),
    databaseId:env.NOTION_DATABASE_ID?.trim(),
    dataSourceId:env.NOTION_DATA_SOURCE_ID?.trim(),
  };
  if ((!token && !tokenFile) || !Object.values(target).some(Boolean)) return null;
  const backfill = env.NOTION_BACKFILL === 'true';
  return startArchiveSync(directory, {
    service:'Notion', token, tokenFile,
    select: m => (m.notionPending ?? backfill) ? pendingMeeting(m) : null,
    write: (meeting, credential, receipt) => writeNotionMeeting(meeting, {...target, token:credential}, receipt),
  });
}
