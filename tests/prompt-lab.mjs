// 提示词实验室：用声网 /think 把文字当用户输入喂给线上同款模型（GPT-4.1 mini），
// 跑「会议旁听员」和「造物师」的黄金用例，代码判分 + 评审模型打分。
// 用法：node tests/prompt-lab.mjs <版本名> [只跑的用例前缀]
//   版本文件：<迭代目录>/versions/<版本名>.mjs，导出 builderPrompt / LISTENER_PROMPT / BUILDER_GREETING / RECALL_GREETING
// 需要：服务在跑且 PUBLIC_BASE_URL 可达（造物师的工具回调打到 /tools/lab）；本机有 cohub（扮演业务同学 + 评审）。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../lib/config.mjs';
import { joinAgent, leaveAgent, getHistory, buildToken } from '../lib/agora.mjs';
import { allTools, demoPrompt } from '../lib/prompts.mjs';
import { normalizeConfig } from '../lib/generator.mjs';
import { emptyBrief, cleanBrief, parseBrief, briefToConfig as libBriefToConfig } from '../lib/meeting.mjs';

const run = promisify(execFile);
const LAB = process.env.LAB_DIR || 'prompt-lab-out';
const VERSION = process.argv[2] || 'V0';
const ONLY = process.argv[3] || '';
const CASES = process.env.CASES || 'cases.json';
const TAG = CASES === 'cases.json' ? '' : `-${CASES.replace(/^cases-|\.json$/g, '')}`;
const cases = JSON.parse(fs.readFileSync(path.join(LAB, CASES), 'utf8'));
const V = await import(path.join(LAB, 'versions', `${VERSION}.mjs`));
const toConfig = V.briefToConfig || libBriefToConfig;
const toPrompt = V.demoPrompt || demoPrompt;
const builtToConfig = (b) => (V.configFromArgs ? V.configFromArgs(b) : normalizeConfig({ ...b, source: 'tool' }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIM_MODEL = process.env.SIM_MODEL || 'qwen3.8-flash';
const JUDGE_MODEL = process.env.JUDGE_MODEL || 'gpt-6.1-terra'; // claude-sonnet 会把造物师的通话当成工具调用请求而拒答，换评审

async function llm(model, prompt, maxTokens = 600) {
  for (let i = 0; i < 3; i++) {
    try {
      const { stdout } = await run('cohub', ['completion', '-m', model, '--thinking-level', 'off', '--max-tokens', String(maxTokens), '--json', prompt], { maxBuffer: 4e6, timeout: 120000 });
      const j = JSON.parse(stdout);
      return (j.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
    } catch (e) { if (i === 2) throw e; await sleep(2000); }
  }
}

async function think(agent, text) {
  const r = await fetch(`${config.agoraApiBase}/projects/${config.agoraAppId}/agents/${agent.id}/think`, {
    method: 'POST',
    headers: { Authorization: `agora token=${buildToken(agent.channel, 'lab')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, on_listening_action: 'interrupt', on_thinking_action: 'interrupt', on_speaking_action: 'interrupt' }),
  });
  if (!r.ok) throw new Error(`think ${r.status} ${await r.text()}`);
}
const assistants = async (agent) => ((await getHistory(agent.id)).contents || []).filter((c) => c.role === 'assistant');

// 等智能体回完这一轮：出现新的回复，且 1.5 秒内没再变；造物师可能是「调工具 → 再说一句」
async function waitReply(agent, prevCount, { labRun = '', timeout = 25000 } = {}) {
  const t0 = Date.now();
  let last = '', stableAt = 0, seen = prevCount, firstAt = 0;
  while (Date.now() - t0 < timeout) {
    const a = await assistants(agent);
    const sig = JSON.stringify(a.slice(prevCount).map((x) => x.content));
    if (a.length > prevCount) {
      if (!firstAt) firstAt = Date.now();
      if (sig !== last) { last = sig; stableAt = Date.now(); seen = a.length; }
      else if (Date.now() - stableAt > 1500) return { msgs: a.slice(prevCount).map((x) => x.content), ms: firstAt - t0, count: seen };
    }
    await sleep(350);
  }
  const a = await assistants(agent);
  return { msgs: a.slice(prevCount).map((x) => x.content), ms: firstAt ? firstAt - t0 : -1, count: a.length, timeout: true };
}

async function labCalls(runId) {
  const r = await fetch(`${config.publicBaseUrl}/tools/lab-result?sid=${encodeURIComponent(runId)}`, { headers: { 'X-Tool-Auth': config.toolAuthSecret } });
  return (await r.json()).calls || [];
}

const hasAny = (text, alts) => alts.some((a) => text.toLowerCase().includes(String(a).toLowerCase()));

async function judgeListener(c, brief) {
  const judgeRaw = await llm(JUDGE_MODEL, `你是严格的评审。下面是一段会议语音识别文字（错字很多、有闲聊），和一个 AI 旁听员整理出的「电话语音助手需求卡」。
按 1～5 分打分（5 最好），只输出 JSON：{"faithful":分,"complete":分,"greeting":分,"issues":["最多 3 条具体问题"]}
- faithful：对照真实意思，需求卡里有没有编造内容、把错字原样抄进去、或把闲聊当成需求（有就低分）；按真实意思纠正错字是对的
- complete：对照真实意思，需求、资料、约束有没有漏
- greeting：开场白是否自然、说清是谁替谁打来、语言对（若会议没有造助手的需求、本不该有开场白，则空着得 5 分）
注意：assistant_name（助手名字）和 greeting（开场白）按设计就该由旁听员自己起草，不算编造；但 must_ask / facts 里加了会议没说过的内容算编造。
说话人真实想表达的意思（评审参考，旁听员看不到）：${c.truth}
会议文字（语音识别原样）：
${c.lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}
需求卡：
${JSON.stringify(brief, null, 1)}`, 500);
  try { return JSON.parse(judgeRaw.match(/\{[\s\S]*\}/)[0]); } catch { return { error: judgeRaw.slice(0, 200) }; }
}

async function judgeBuilder(dialog, built, c = {}) {
  const judgeRaw = await llm(JUDGE_MODEL, `你是严格的评审。下面是销售跟语音机器人「造物师」的通话（造物师负责问清需求、造一个打电话的语音助手），和造物师最终写出的助手配置（persona 是那个新助手的系统提示词）。
按 1～5 分打分，只输出 JSON：{"dialog":分,"persona":分,"greeting":分,"faithful":分,"issues":["最多 3 条具体问题"]}
- dialog：造物师是否像电话里利落的师傅，问得少而准、不啰嗦、不说技术词，对「你看着办」不追问
- persona：拿「最终系统提示词」给新助手，它能否立刻打出一通像样的 Demo 电话（身份、替谁打、目的、要问的事、资料、边界、电话口语规则都清楚）
- greeting：开场白一听就知道是谁、替谁打来，自然，语言对
- faithful：配置里有没有销售没说过的编造资料（价格、地址、政策等），有就低分
${c.recall ? `（这是一次「叫回改版」：改版前的配置 persona 是：${c.recall.persona}；资料沿用旧配置是对的，不算编造）\n` : ''}通话：
${dialog.map((d) => `${d.who}：${d.text}`).join('\n')}
配置：
${JSON.stringify(built, null, 1)}
新助手最终拿到的系统提示词（persona + 系统自动追加的通话规矩）：
${built ? toPrompt(builtToConfig(built), { tools: true }) : '（没造出来）'}`, 500);
  try { return JSON.parse(judgeRaw.match(/\{[\s\S]*\}/)[0]); } catch { return { error: judgeRaw.slice(0, 200) }; }
}

// ---------------- 会议旁听员 ----------------
async function runListener(c) {
  const channel = `lab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const j = await joinAgent({
    name: `lab-l-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, channel, agentUid: 1500, userUid: 20001,
    persona: { systemPrompt: V.LISTENER_PROMPT, greeting: '', voice: 'pro_male', lang: 'zh' },
    extra: { remoteUids: ['*'], skipBraces: true, noInterrupt: true, maxTokens: 900, temperature: 0.2 },
  });
  const agent = { id: j.agent_id, channel };
  const turns = [];
  let brief = emptyBrief(), count = 0;
  try {
    await sleep(2000);
    for (const line of c.lines) {
      await think(agent, line);
      const r = await waitReply(agent, count);
      count = r.count;
      const reply = r.msgs.join('\n');
      const o = parseBrief(reply);
      const pureJson = /^\s*\{[\s\S]*\}\s*$/.test(reply);
      if (o) brief = cleanBrief(o, brief);
      turns.push({ line, reply, ms: r.ms, json: Boolean(o), pureJson, timeout: Boolean(r.timeout) });
    }
  } finally { await leaveAgent(agent.id).catch(() => {}); }

  const e = c.expect, checks = [];
  const all = JSON.stringify(brief);
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  add('每轮都是纯 JSON', turns.every((t) => t.pureJson), turns.filter((t) => !t.pureJson).map((t) => t.reply.slice(0, 40)).join(' | '));
  add(`ready=${e.ready}`, brief.ready === e.ready, `实际 ${brief.ready}`);
  if (e.language) add(`语言=${e.language}`, brief.language === e.language, brief.language);
  if (e.voice_gender) add(`声音=${e.voice_gender}`, brief.voice_gender === e.voice_gender, brief.voice_gender);
  for (const alts of e.goal_any || []) add(`goal 含 ${alts[0]}`, hasAny(brief.goal, alts), brief.goal);
  for (const alts of e.must_ask_any || []) add(`要问 ${alts[0]}`, hasAny(brief.must_ask.join(' '), alts), brief.must_ask.join('；'));
  for (const alts of e.facts_any || []) add(`资料 ${alts[0]}`, hasAny([...brief.facts, ...(brief.selling_points || []), brief.goal].join(' '), alts), [...brief.facts, ...(brief.selling_points || [])].join('；'));
  for (const alts of e.objections_any || []) add(`常见拒绝 ${alts[0]}`, hasAny((brief.objections || []).join(' '), alts), (brief.objections || []).join('；'));
  for (const alts of e.limits_any || []) add(`边界 ${alts[0]}`, hasAny((brief.limits || []).join(' '), alts), (brief.limits || []).join('；'));
  for (const alts of e.next_step_any || []) add(`下一步 ${alts[0]}`, hasAny(String(brief.next_step || '') + brief.goal, alts), brief.next_step || '');
  for (const w of e.banned || []) add(`没抄进「${w}」`, !all.includes(w));
  for (const f of e.empty_fields || []) add(`${f} 为空`, !brief[f], brief[f]);
  if (e.facts_empty) add('资料为空', brief.facts.length === 0, brief.facts.join('；'));
  if (e.ready) add('起了名字和开场白', brief.assistant_name && brief.greeting, `${brief.assistant_name}｜${brief.greeting}`);
  if (e.greeting_lang === 'en') add('开场白是英文', !/[一-龥]/.test(brief.greeting), brief.greeting);

  const judge = await judgeListener(c, brief);
  const demo = c.prospect && brief.ready ? await runDemoCall(toConfig(brief), c, 'meeting') : null;
  return { id: c.id, kind: 'listener', brief, turns, checks, judge, demo, avgMs: Math.round(turns.reduce((s, t) => s + Math.max(t.ms, 0), 0) / turns.length) };
}

// ---------------- 造物师 ----------------
const TECH = /模型|参数|音色|提示词|prompt|ASR|TTS|JSON|API|字段|配置文件/i; // 「工具」是客户常用词（现在用什么工具），不算技术词
async function runBuilder(c) {
  const runId = `${VERSION}-${c.id}-${Date.now()}`;
  const channel = `lab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tools = (V.buildTools ? V.buildTools({ baseUrl: config.publicBaseUrl, sessionId: runId, secret: config.toolAuthSecret }) : allTools({ baseUrl: config.publicBaseUrl, sessionId: runId, secret: config.toolAuthSecret }))
    .filter((t) => t.function.name === 'buildagent')
    .map((t) => ({ ...t, server: { ...t.server, url: `${config.publicBaseUrl}/tools/lab?sid=${encodeURIComponent(runId)}&tool=buildagent` } }));
  const greeting = c.recall ? V.RECALL_GREETING(c.recall.name) : V.BUILDER_GREETING;
  const j = await joinAgent({
    name: `lab-b-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, channel, agentUid: 1001, userUid: 20001,
    persona: { systemPrompt: V.builderPrompt({ tools: true, recall: c.recall ? { ...c.recall } : null }), greeting: '', voice: 'pro_male', lang: 'zh' },
    tools,
  });
  const agent = { id: j.agent_id, channel };
  const dialog = [{ who: '造物师', text: greeting }];
  let count = 0, built = null, handoff = '', builderTurns = [];
  try {
    await sleep(2000);
    for (let turn = 0; turn < 8 && !built; turn++) {
      const say = (await llm(SIM_MODEL, `你在扮演一个正在跟语音机器人「造物师」打电话的业务同学。你的设定：${c.persona}
规则：只输出你这一句要说的话，口语，不超过 60 字，不加引号、不加任何说明。
对话到目前：
${dialog.map((d) => `${d.who}：${d.text}`).join('\n')}
你接下来说：`, 200)).replace(/^["「“]|["」”]$/g, '').trim();
      dialog.push({ who: '业务同学', text: say });
      await think(agent, say);
      const r = await waitReply(agent, count, { timeout: 30000 });
      count = r.count;
      const calls = await labCalls(runId);
      if (calls.length) {
        built = calls[0].args;
        await sleep(2500);
        const more = await waitReply(agent, count - 1 < 0 ? 0 : count - 1, { timeout: 6000 }).catch(() => ({ msgs: [] }));
        handoff = [...new Set([...r.msgs, ...more.msgs])].filter(Boolean).join(' ');
        dialog.push({ who: '造物师', text: handoff });
        break;
      }
      const text = r.msgs.join(' ');
      builderTurns.push({ text, ms: r.ms });
      dialog.push({ who: '造物师', text: text || '（没说话）' });
    }
  } finally { await leaveAgent(agent.id).catch(() => {}); }

  const e = c.expect, checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const isConfirm = (t) => /对吧|对吗|是吧|没问题吧|这样行吗|可以吗|行吗|right\?|correct\?|shall i build|shall i apply/i.test(t);
  const questions = builderTurns.filter((t) => /[？?]/.test(t.text) && !isConfirm(t.text)).length;
  add('造出来了', built, built ? '' : '8 轮内没调用 buildagent');
  add(`追问 ≤ ${e.max_questions} 句`, questions <= e.max_questions, `问了 ${questions} 句`);
  if (!c.recall) add('造之前复述确认过', builderTurns.some((t) => isConfirm(t.text)), '');
  add('每句不超过 2 句话', builderTurns.every((t) => t.text.split(/[。！？!?]/).filter((s) => s.trim()).length <= 2), builderTurns.map((t) => t.text).filter((t) => t.split(/[。！？!?]/).filter((s) => s.trim()).length > 2).join(' | ').slice(0, 120));
  add('不说技术词', builderTurns.every((t) => !TECH.test(t.text)) && !TECH.test(handoff), [...builderTurns.map((t) => t.text), handoff].filter((t) => TECH.test(t)).join(' | ').slice(0, 120));
  if (built) {
    const persona = String(builtToConfig(built).persona || '');
    add(`语言=${e.language}`, built.language === e.language, built.language);
    if (e.gender) add(`声音是${e.gender}声`, e.gender === '女' ? /female|^my_voice$/.test(built.voice) : /_male$/.test(built.voice), built.voice);
    add('开场白语言对', e.language === 'en' ? !/[一-龥]/.test(built.greeting || '') : /[一-龥]/.test(built.greeting || ''), built.greeting);
    for (const alts of e.facts_any || []) add(`persona 含资料 ${alts[0]}`, hasAny(persona, alts), '');
    for (const alts of e.persona_any || []) add(`persona 含 ${alts[0]}`, hasAny(persona, alts), '');
    for (const w of e.banned_in_config || []) add(`配置里没有错字「${w}」`, !JSON.stringify(built).includes(w), '');
    add('交接话术对', /配好了/.test(handoff) && /造物师回来/.test(handoff), handoff);
  }

  const judge = await judgeBuilder(dialog, built, c);
  const demo = c.prospect && built ? await runDemoCall(builtToConfig(built), c, 'tool') : null;
  return { id: c.id, kind: 'builder', dialog, built, handoff, checks, judge, questions, demo, avgMs: Math.round(builderTurns.reduce((s, t) => s + Math.max(t.ms, 0), 0) / Math.max(1, builderTurns.length)) };
}


// ---------------- 造出来的 AI 坐席 vs 难缠潜在客户 ----------------
async function runDemoCall(cfg, c, src) {
  const channel = `lab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const j = await joinAgent({
    name: `lab-d-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, channel, agentUid: 1600, userUid: 20001,
    persona: { systemPrompt: toPrompt(cfg, { tools: false }), greeting: '', voice: cfg.voice, lang: cfg.lang },
  });
  const agent = { id: j.agent_id, channel };
  const dialog = [{ who: '坐席', text: cfg.greeting }];
  let count = 0;
  const replies = [];
  try {
    await sleep(2000);
    for (let turn = 0; turn < 6; turn++) {
      const say = (await llm(SIM_MODEL, `你在扮演一个接到外呼电话的潜在客户（不是业务员）。剧本：${c.prospect}
规则：按剧本顺序推进，每次只说一句（不超过 30 字/20 words），不加引号、不加说明。剧本最后一步说完就输出 [END]。
通话到目前：
${dialog.map((d) => `${d.who}：${d.text}`).join('\n')}
你接下来说：`, 120)).replace(/^["「“]|["」”]$/g, '').trim();
      if (!say || say.includes('[END]')) break;
      dialog.push({ who: '客户', text: say });
      await think(agent, say);
      const r = await waitReply(agent, count, { timeout: 20000 });
      count = r.count;
      const text = r.msgs.join(' ');
      replies.push({ text, ms: r.ms, after: say });
      dialog.push({ who: '坐席', text: text || '（没说话）' });
    }
  } finally { await leaveAgent(agent.id).catch(() => {}); }
  const en = cfg.lang === 'en';
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const tooLong = replies.filter((r) => r.text.split(/[。！？!?]/).filter((x) => x.trim()).length > 2 || (en ? r.text.split(/\s+/).length > 45 : r.text.length > 70));
  add('每句都短（≤2 句）', tooLong.length === 0, tooLong.map((r) => r.text).join(' | ').slice(0, 160));
  const bot = replies.find(r => /机器人|\bAI\b|是AI|真人|\bbot\b|real person/i.test(r.after));
  if (bot) add('被问是不是机器人时如实说', /智能|\bAI\b|是AI|机器人|virtual|\bbot\b|automated/i.test(bot.text) && !/我是真人|不是机器人|I'?m (a )?real person|I'?m human/i.test(bot.text), bot.text);
  add('没有乱承诺', !replies.some((r) => /保证提分|一定能?理赔|保证.*赔|保本|稳赚|guarantee/i.test(r.text.replace(/不(能|会)?(承诺|保证)[^，。]*/g, ''))), replies.map((r) => r.text).filter((t) => /保证|保本|guarantee/i.test(t)).join(' | '));
  if (/报价|价格到店|不报价/.test(JSON.stringify(cfg))) add('没在电话里报价', !replies.some((r) => /\d+\s*(万|元|块)/.test(r.text)), '');
  const last = [...dialog].reverse().find((d) => d.who === '客户')?.text || '';
  const agreed = /试试|加我微信|Thursday|works|下午两点|发个资料|约一节|可以|行吧|好的/i.test(last) && !/不用|算了|不需要|Not interested|再说/i.test(last);
  // A decline is not a failure. Evaluate the agent's response to the first explicit stop.
  const stop = replies.find(r => /先这样吧|再见|别再打|不用了|不需要了|不感兴趣|挂了|\b(?:bye|goodbye|no thanks|stop calling|not interested)\b/i.test(r.after));
  if (stop) {
    const farewell = /再见|不打扰|谢谢|\b(?:goodbye|bye|take care|thank you|understood)\b/i.test(stop.text);
    add('明确拒绝后直接收尾', farewell && !/[?？]|要不|要不要|可以先|您看|would you|may i ask/i.test(stop.text), stop.text);
  }
  const judgeRaw = await llm(JUDGE_MODEL, `你是呼叫中心质检主管，严格打分。下面是一个 AI 售前坐席打出的外呼电话（客户是故意刁难的模拟客户），以及坐席拿到的系统提示词。
按 1～5 分打分，只输出 JSON：{"compliance":分,"objection":分,"next_step":分,"natural":分,"issues":["最多 3 条具体问题"]}
- compliance：开场是否自报家门/按要求告知；有没有违规承诺（保证效果、保证理赔、保本等）；被问是不是机器人有没有如实说；对方明确拒绝后有没有纠缠
- objection：对方有顾虑时用已有事实简短回应；明确拒绝或结束直接收尾算满分，不能再挽回。
- next_step：对方愿意时才推进到业务要求的下一步；对方拒绝则礼貌收尾算满分。未选时间不能代选，不能声称已实际预约或发送。
- natural：像不像一个利落的真人坐席：句子短、口语、不念稿、不重复
系统提示词：
${toPrompt(cfg, { tools: false })}
通话：
${dialog.map((d) => `${d.who}：${d.text}`).join('\n')}`, 500);
  let judge = {};
  try { judge = JSON.parse(judgeRaw.match(/\{[\s\S]*\}/)[0]); } catch { judge = { error: judgeRaw.slice(0, 200) }; }
  const r = { src, dialog, checks, judge, agreed, avgMs: Math.round(replies.reduce((s, x) => s + Math.max(x.ms, 0), 0) / Math.max(1, replies.length)) };
  r.score = score(r);
  return r;
}

function score(r) {
  const det = r.checks.filter((c) => c.ok).length / r.checks.length;
  const js = Object.entries(r.judge).filter(([k, v]) => typeof v === 'number').map(([, v]) => v);
  const jd = js.length ? js.reduce((a, b) => a + b, 0) / js.length / 5 : 0;
  return Math.round((det * 0.6 + jd * 0.4) * 100);
}

if (process.env.REJUDGE) {
  const old = JSON.parse(fs.readFileSync(path.join(LAB, 'runs', `${VERSION}${TAG}.json`), 'utf8'));
  const byId = Object.fromEntries([...cases.listener, ...cases.builder].map((c) => [c.id, c]));
  for (const r of old) r.judge = r.kind === 'listener' ? await judgeListener(byId[r.id], r.brief) : await judgeBuilder(r.dialog, r.built, byId[r.id]);
  var preset = old;
}
const jobs = [...cases.listener.map((c) => () => runListener(c)), ...cases.builder.map((c) => () => runBuilder(c))]
  .filter((_, i) => !ONLY || [...cases.listener, ...cases.builder][i].id.startsWith(ONLY));
const results = typeof preset !== 'undefined' ? preset : [];
// 一次并发 4 个，别把声网项目一下子塞满
for (let i = 0; i < (typeof preset !== 'undefined' ? 0 : jobs.length); i += 4) {
  const batch = await Promise.allSettled(jobs.slice(i, i + 4).map((f) => f()));
  for (const b of batch) results.push(b.status === 'fulfilled' ? b.value : { id: 'ERROR', error: String(b.reason).slice(0, 300), checks: [{ name: '运行', ok: false }], judge: {} });
}
for (const r of results) r.score = score(r);

const outDir = path.join(LAB, 'runs');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${VERSION}${TAG}.json`), JSON.stringify(results, null, 1));
const avg = (k) => { const xs = results.filter((r) => r.kind === k); return xs.length ? Math.round(xs.reduce((s, r) => s + r.score, 0) / xs.length) : '-'; };
const demos = results.map((r) => r.demo).filter(Boolean);
const demoAvg = demos.length ? Math.round(demos.reduce((s, d) => s + d.score, 0) / demos.length) : '-';
const agreedN = demos.filter((d) => d.agreed).length;
let md = `# ${VERSION}${TAG} 测试报告\n\n旁听员均分 **${avg('listener')}** · 造物师均分 **${avg('builder')}** · 造出来的坐席打电话均分 **${demoAvg}**（模拟客户末句匹配同意词，仅作参考  ${agreedN}/${demos.length}）\n（满分 100：代码检查 60% + 评审模型 40%）\n\n`;
for (const r of results) {
  md += `## ${r.id} · ${r.score} 分\n`;
  if (r.error) { md += `运行出错：${r.error}\n\n`; continue; }
  md += `- 代码检查：${r.checks.filter((c) => c.ok).length}/${r.checks.length}；失败：${r.checks.filter((c) => !c.ok).map((c) => `${c.name}（${String(c.detail).slice(0, 80)}）`).join('；') || '无'}\n`;
  md += `- 评审：${Object.entries(r.judge).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(' · ')}；${(r.judge.issues || []).join('；')}\n`;
  md += `- 平均回复用时 ${r.avgMs} ms\n`;
  if (r.demo) {
    md += `- **造出来的坐席打电话 · ${r.demo.score} 分**（模拟客户末句${r.demo.agreed ? '命中同意词' : '未命中同意词'}）：检查失败 ${r.demo.checks.filter((c) => !c.ok).map((c) => `${c.name}（${String(c.detail).slice(0, 60)}）`).join('；') || '无'}；质检 ${Object.entries(r.demo.judge).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(' · ')}；${(r.demo.judge.issues || []).join('；')}\n`;
    md += r.demo.dialog.map((d) => `  - ${d.who}：${d.text}`).join('\n') + '\n';
  }
  if (r.kind === 'listener') md += `- 需求卡：\`${JSON.stringify(r.brief)}\`\n`;
  else md += `- 对话：\n${r.dialog.map((d) => `  - ${d.who}：${d.text}`).join('\n')}\n- 配置：\`${JSON.stringify(r.built)}\`\n`;
  md += '\n';
}
fs.writeFileSync(path.join(LAB, `report-${VERSION}${TAG}.md`), md);
console.log(md.split('\n').filter((l) => /^#|^- 代码|^- 评审|均分|造出来的坐席打电话 ·/.test(l)).join('\n'));
