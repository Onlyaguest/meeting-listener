// 会议模式：聆听者在多人会议里「只听不说」，边听边把需求整理成一张卡；
// 人看一眼、手填号码、点确定，才造出助手打出去。
import { config, voices, isClonedVoiceReady, CLONED_VOICE } from './config.mjs';
import { briefToConfig as presaleBriefToConfig } from './presale.mjs';
import { englishListener } from './english.mjs';
import { solutionPrompt } from './solution.mjs';
import { languageCode, languages } from '../public/locales/languages.mjs';

export const BRIEF_FIELDS = [
  ['customer', '替哪个品牌打'],
  ['callee', '打给谁'],
  ['next_step', '允许推进到哪一步'],
  ['must_ask', '摸需求要问的'],
  ['selling_points', '卖点和资料'],
  ['objections', '常见拒绝 → 怎么回'],
  ['limits', '必须说 / 不能说'],
  ['tone', '口吻'],
  ['voice_gender', '男声/女声'],
  ['language', '语言'],
];

// 聆听者的回复只有一个 {JSON}：TTS 设了跳过花括号，所以它什么都不念；
// 声网的短期记忆里保留完整文字，服务端拉历史就能读到。
export { LISTENER_PROMPT } from './prompt-texts.mjs';
import { LISTENER_PROMPT } from './prompt-texts.mjs';

export function listenerPersona(lang = 'zh', discovery = false) {
  let systemPrompt = discovery ? solutionPrompt(lang) : lang === 'en' ? englishListener : LISTENER_PROMPT;
  if (!discovery && lang === 'ja') systemPrompt += '\nAll natural-language values must be Japanese. Keep JSON keys unchanged. Understand enterprise solution meetings, contact centers, systems and alignment questions.';
  if (!discovery && lang === 'ko') systemPrompt += '\n모든 자연어 값은 한국어로 작성합니다. JSON 키는 유지합니다. 기업 솔루션 회의, 컨택센터, 시스템과 이해 차이를 처리합니다.';
  return { systemPrompt, greeting: '', voice: languages[lang].builder, lang };
}

export function emptyBrief(language = 'zh') {
  return { customer: '', industry: '', goal: '', next_question: '', proposed_question: '', test_line: '', verify: [], callee: '', must_ask: [], facts: [], selling_points: [], objections: [], limits: [], next_step: '', tone: '', voice_gender: '未定', language, assistant_name: '', greeting: '', missing: [], ready: false };
}

/** 从旁听员的一条回复里取出 JSON（容错：前后多字、代码块、单引号） */
export function parseBrief(text) {
  if (!text) return null;
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    return typeof o === 'object' && o ? o : null;
  } catch {
    return null;
  }
}

const arr = (v) => (Array.isArray(v) ? v : String(v || '').split(/[；;\n]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);

export function cleanBrief(o, prev = emptyBrief()) {
  const b = { ...prev };
  for (const k of ['customer', 'industry', 'goal', 'callee', 'next_step', 'tone', 'assistant_name', 'greeting', 'next_question', 'proposed_question', 'test_line']) {
    if (typeof o[k] === 'string') b[k] = o[k].trim().slice(0, k === 'greeting' ? 240 : 160);
  }
  for (const k of ['must_ask', 'facts', 'selling_points', 'objections', 'limits', 'missing', 'verify', 'skills']) if (o[k] !== undefined) b[k] = arr(o[k]);
  b.limits = b.limits || [];
  if (Object.hasOwn(o, 'goal') && !Object.hasOwn(o, 'next_step') && prev.goal === prev.next_step) b.next_step = b.goal;
  b.missing = b.missing.filter((x) => !/assistant_name|greeting|名字|开场|声音未确认|voice preference/i.test(x));
  if (o.voice_gender) b.voice_gender = /女|female|woman/i.test(o.voice_gender) ? '女' : /男|\bmale\b|\bman\b/i.test(o.voice_gender) ? '男' : '未定';
  if (o.language) {
    const label = String(o.language).trim();
    b.language = /^(english|英语|英文)$/i.test(label) ? 'en' : /^(mandarin|chinese|中文|普通话)$/i.test(label) ? 'zh' : languageCode(label, prev.language);
  }
  // 目标与接听对象足够试演。未核实的条件单独列给主持人。
  if (!b.next_step && b.goal) b.next_step = b.goal;
  b.ready = Boolean(b.next_step && b.callee && !b.verify?.length);
  return b;
}

/** 有克隆音色就默认用个人声音；否则按男女和语言挑 */
export function pickVoiceForBrief(b, prefer = '') {
  const lang = languageCode(b.language);
  if (prefer && voices.some(v => v.id === prefer && v.lang === lang)) return prefer;
  if (config.cloneByDefault && isClonedVoiceReady() && b.voice_gender !== '男') {
    const cloned = voices.find((v) => v.id === CLONED_VOICE);
    if (cloned && cloned.lang === b.language) return CLONED_VOICE;
  }
  return b.voice_gender === '男' ? languages[lang].male : languages[lang].female;
}

/** 确认后的需求卡 → 售前坐席配置（按坐席标准模板展开，见 presale.mjs） */
export function briefToConfig(b, { voice = '' } = {}) {
  return presaleBriefToConfig({ ...b, source: 'meeting' }, { voice: pickVoiceForBrief(b, voice) });
}

/** 历史 → 会议字幕（只要人说的）+ 最新需求卡 */
export function digestHistory(contents, prev) {
  let brief = prev;
  const lines = [];
  for (const c of contents || []) {
    if (c.role === 'user' && !String(c.content || '').trim()) continue;
    if (c.role === 'user') lines.push({ text: c.content, at: c.speech_start_ms || null });
    else if (c.role === 'assistant') {
      const o = parseBrief(c.content);
      if (!o) continue;
      // A filler turn can produce an empty JSON template. Keep the last useful brief.
      const existing = brief.goal || brief.callee || brief.customer || brief.next_step;
      const blank = !o.goal && !o.next_step && !o.callee && !o.customer && !o.industry;
      if (existing && blank && !o.reset) continue;
      brief = cleanBrief(o, o.reset === true ? emptyBrief(brief.language) : brief);
    }
  }
  return { brief, lines };
}

export function voiceOptions() {
  return voices.map(({ id, label, lang, cloned }) => ({ id, label, lang, cloned: Boolean(cloned) }));
}

// Recover an explicit restriction when a later summary drops it. The host's edits
// take precedence and a later change on the same topic invalidates old evidence.
export function retainLimits(brief, lines, language) {
  if (!brief.goal && !brief.next_step) return brief;
  const limits = [...brief.limits];
  const topics = [
    { subject: /周[一二三四五六日天]|星期[一二三四五六日天]|\b(?:satur|sun|mon|tues|wednes|thurs|fri)day\b/i,
      instruction: /没(?:有)?位置|没(?:有)?名额|约满|不开放|只能约|no (?:slots|spots)|fully booked/i },
    { subject: /报价|价格|费用|\b(?:pric\w*|quote|fees?)\b/i,
      instruction: /只能.{0,10}(顾问|销售)|只有.{0,10}(顾问|销售)|价格.{0,6}由.{0,5}顾问|不能报价|不报价格|\bonly (?:an? |the )?(?:sales )?(?:advisor|consultant) can quote|\bdo not quote/i },
    { subject: /保证|承诺|guarantee|promise/i,
      instruction: /(?:不|别|禁止|不得).{0,4}(保证|承诺)|(?:don't|do not|never) (?:promise|guarantee)/i },
  ];
  for (const { subject, instruction } of topics) {
    const last = lines.findLast(l => subject.test(l.text));
    if (!last || !instruction.test(last.text) || /[?？]|例如|举例|比如|假如|for example/i.test(last.text)) continue;
    if (limits.some(s => subject.test(s))) continue;
    const evidence = last.from && last.from !== language ? last.translated : last.text;
    if (evidence && evidence.length <= 120) limits.push(evidence);
  }
  return { ...brief, limits };
}
