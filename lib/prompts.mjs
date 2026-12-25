
export const RELAY_TRIGGER = '开造';
export const RECALL_TRIGGER = /聆听者|预演助手|造物师/;

// 聆听者和旁听员的提示词正文在 prompt-texts.mjs（按 Prompt Co-Pilot 七段格式，迭代记录见参赛包「提示词迭代」）
export { builderPrompt, BUILDER_GREETING, RECALL_GREETING } from './prompt-texts.mjs';

// 新助手（售前坐席）的系统提示词：坐席标准模板 + 叫回造物师的隐藏规则
export { demoPrompt } from './presale.mjs';
import { buildTools } from './prompt-texts.mjs';

// ---------- 自定义工具（声网 llm.tools，官方格式：function + execution + server） ----------
export function tool({ name, description, properties, baseUrl, path, sessionId, secret, timeoutMs = 20000 }) {
  const body = Object.fromEntries(Object.keys(properties).map((k) => [k, `{{args.${k}}}`]));
  body.tool_call_id = '{{tool_call_id}}';
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required: Object.keys(properties) },
    },
    execution: { mode: 'sync' },
    server: {
      method: 'POST',
      url: `${baseUrl}${path}?sid=${encodeURIComponent(sessionId)}`,
      headers: { 'Content-Type': 'application/json', 'X-Tool-Auth': secret },
      body,
      timeout_ms: timeoutMs,
    },
  };
}

export function allTools({ baseUrl, sessionId, secret, lang = 'zh' }) {
  const common = { baseUrl, sessionId, secret };
  return [
    ...buildTools({ ...common, lang }),
    tool({
      ...common,
      name: 'callbuilder',
      path: '/tools/callbuilder',
      timeoutMs: 8000,
      description: lang === 'en' ? 'Bring the rehearsal assistant back when explicitly asked to revise the agent.' : '对方说「叫预演助手回来或叫聆听者回来或叫造物师回来」或想修改助手设定时调用。只有被造出来的助手用。',
      properties: { complaint: { type: 'string', description: lang === 'en' ? 'Requested change in one sentence' : '对方想改什么，一句话' } },
    }),
  ];
}
