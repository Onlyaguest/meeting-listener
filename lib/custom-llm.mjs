import { config, isCustomLlmEnabled } from './config.mjs';

const MAX_USER_ID = 160;

function cleanUserId(value) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return text.slice(0, MAX_USER_ID);
}

function contentWithUserId(content, userId) {
  const prefix = 'user_id: ' + userId;
  if (typeof content === 'string') return prefix + '\n' + content;
  if (!Array.isArray(content)) return prefix;
  const parts = content.map(part => ({ ...part }));
  const firstText = parts.findIndex(part => part && part.type === 'text' && typeof part.text === 'string');
  if (firstText >= 0) parts[firstText].text = prefix + '\n' + parts[firstText].text;
  else parts.unshift({ type: 'text', text: prefix });
  return parts;
}

export function injectUserIds(body) {
  const copy = { ...body };
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (messages) {
    copy.messages = messages.map(message => {
      if (!message || typeof message !== 'object') return message;
      const userId = cleanUserId(message.metadata?.user_id);
      if (!userId) return message;
      const next = { ...message, content: contentWithUserId(message.content, userId) };
      delete next.metadata;
      return next;
    });
  }
  if (body?.message && typeof body.message === 'object') {
    const userId = cleanUserId(body.message.metadata?.user_id);
    if (userId) {
      copy.message = { ...body.message, content: contentWithUserId(body.message.content, userId) };
      delete copy.message.metadata;
    }
  }
  return copy;
}

function expectedServiceKey() {
  const key = String(config.customLlmServiceKey || '').trim();
  if (!key) throw Object.assign(new Error('CUSTOM_LLM_SERVICE_KEY 未配置'), { status: 503 });
  return key;
}

function authorized(req) {
  const expected = expectedServiceKey();
  const header = String(req.headers.authorization || '');
  return header === 'Bearer ' + expected;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

export async function handleCustomLlm(req, res, readBody) {
  if (!isCustomLlmEnabled()) return sendJson(res, 404, { error: 'custom LLM 未启用' });
  try {
    if (!authorized(req)) return sendJson(res, 401, { error: 'custom LLM 鉴权失败' });
  } catch (error) {
    return sendJson(res, error.status || 503, { error: error.message });
  }

  const upstreamKey = String(config.customLlmUpstreamKey || '').trim();
  if (!upstreamKey) return sendJson(res, 503, { error: 'CUSTOM_LLM_UPSTREAM_API_KEY 未配置' });

  const body = injectUserIds(await readBody(req));
  body.model = config.customLlmModel;
  body.stream = true;

  const controller = new AbortController();
  const abort = () => controller.abort();
  req.on('close', abort);

  let upstream;
  try {
    upstream = await fetch(config.customLlmUpstreamUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + upstreamKey,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    return sendJson(res, 502, { error: 'custom LLM 上游连接失败', detail: error.message });
  }

  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 2000);
    return sendJson(res, upstream.status, { error: 'custom LLM 上游返回错误', detail });
  }

  const contentType = upstream.headers.get('content-type') || 'text/event-stream';
  res.writeHead(upstream.status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  try {
    for await (const chunk of upstream.body) {
      if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve));
    }
  } catch (error) {
    if (!controller.signal.aborted) console.error('[custom-llm] stream failed', error.message);
  } finally {
    req.off('close', abort);
    res.end();
  }
}

export function customLlmConfig() {
  if (!isCustomLlmEnabled()) return null;
  if (!config.publicBaseUrl.startsWith('https://')) {
    throw Object.assign(new Error('CUSTOM_LLM_ENABLED=true 时必须配置 HTTPS PUBLIC_BASE_URL'), { status: 503 });
  }
  const serviceKey = String(config.customLlmServiceKey || '').trim();
  const upstreamKey = String(config.customLlmUpstreamKey || '').trim();
  if (!serviceKey) throw Object.assign(new Error('CUSTOM_LLM_SERVICE_KEY 未配置'), { status: 503 });
  if (!upstreamKey) throw Object.assign(new Error('CUSTOM_LLM_UPSTREAM_API_KEY 未配置'), { status: 503 });
  const url = config.customLlmUrl || config.publicBaseUrl + '/llm/v1/chat/completions';
  if (!url.startsWith('https://')) throw Object.assign(new Error('CUSTOM_LLM_URL 必须是 HTTPS'), { status: 503 });
  return {
    url,
    apiKey: serviceKey,
    model: config.customLlmModel,
  };
}

