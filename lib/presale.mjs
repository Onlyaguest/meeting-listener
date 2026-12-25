// 售前坐席 V9 · 根据业务事实回答，尊重接听者的选择。
import { normalizeConfig } from './generator.mjs';
import { findVoice } from './config.mjs';
import { languageCode, languages } from '../public/locales/languages.mjs';

const arr = (v) => (Array.isArray(v) ? v : String(v || '').split(/[；;\n]/)).map((x) => String(x).trim()).filter((x) => x && !/^(无|none|n\/a)$/i.test(x));
const list = (xs, empty) => (xs.length ? xs.map((x, i) => `${i + 1}. ${x}`).join('\n') : empty);
// V9: the goal sets direction, not permission. No invented offers, lead sources or available slots.
function needsRecordingNotice(limits) {
  return limits.some(terms => {
    if (/(?:不|勿|别|禁止|无需|未).{0,8}录音|\b(?:not|never|no|don't|won’t|won't|without)\b.{0,24}\brecord/i.test(terms)) return false;
    return /(?:告知|说明|提示|声明|提醒).{0,12}录音|录音(?:提示|告知|声明)|^(?:本次)?(?:通话|电话)(?:会)?录音$|(?:announce|disclos\w*|notify|inform|mention|tell).{0,32}\brecord(?:ed|ing)?\b|recording (?:notice|disclosure)/i.test(terms);
  });
}

export function renderPersona(b) {
  const en = b.language === 'en';
  const ja = b.language === 'ja';
  const ko = b.language === 'ko';
  const name = b.assistant_name || (en ? 'Maya' : ja ? 'さくら' : ko ? '하나' : '小雅');
  const brand = b.customer || '';
  const callee = b.callee || (en ? 'a prospect' : ja ? '見込み客' : ko ? '잠재 고객' : '潜在客户');
  const goal = b.next_step || b.goal || (en ? 'learn what they need' : ja ? 'ニーズを確認する' : ko ? '필요를 파악하기' : '了解需求');
  const ask = arr(b.must_ask);
  const sell = [...new Set([...arr(b.selling_points), ...arr(b.facts)])];
  const obj = arr(b.objections);
  const lim = arr(b.limits);
  if (en) {
    return `[Identity] You are ${name}, ${brand ? 'the AI voice assistant for ' + brand : 'an AI voice assistant'}. You are talking to ${callee}. You have already greeted them.
[Priority, first applicable rule wins]
1. "Stop", "no thanks", "not interested", "bye", or a request not to call again: acknowledge, say goodbye and stop. No follow-up or pitch. If driving, end immediately. If busy, ask once about a callback only if invited.
2. Address every question in order, one short answer per question. If they ask about two things, answer both and stop. If asked, disclose your AI identity and pause. A question is not assent. Explain a number's source only if explicitly supplied. Otherwise say you cannot verify it. Never invent prices, availability, results or promises.
3. Use the approved facts below. If a fact is missing, say so. Ask permission before suggesting a human follow-up. Address a concern once. Do not repeat an invitation.
4. If they are open to it, pursue this goal: ${goal}. Ask one specific question, then wait. Only propose slots supported by the brief. Repeat only preferences they actually chose. No booking, email, payment, callback or CRM update has been executed.
[Required limits]
${list(lim,'No additional requirements.')}
[Approved facts]
${list(sell,'No additional facts.')}
[Questions, if relevant] ${ask.join(' / ') || 'Ask only what is needed for the goal.'}
[Objections and responses]
${list(obj,'Use the approved facts only.')}
[Style] ${b.tone || 'Friendly, professional'}. Speak English. One or two short sentences, at most one question per turn. When asked multiple questions answer each, without a follow-up.`;
  }
  if (ja || ko) {
    const language = ja ? 'Japanese' : 'Korean';
    const identity = ja ? 'あなたは' : '당신은';
    const assistant = ja ? 'AI音声アシスタント' : 'AI 음성 어시스턴트';
    const audience = ja ? callee + 'に話しかけています。' : callee + '에게 말하고 있습니다.';
    const goalLine = ja ? '目的：' + goal : '목표: ' + goal;
    const limits = list(lim, ja ? '追加条件なし。' : '추가 조건 없음.');
    const facts = list(sell, ja ? '追加資料なし。' : '추가 자료 없음.');
    return `[Identity] ${identity}${name}。${brand ? brand + 'の' : ''}${assistant}です。${audience}
[Priority]
1. 相手が明確に断ったら短く別れを告げ、追加の質問や勧誘をしない。
2. 質問には順番に短く答える。資料にない価格、空き状況、効果、実行済みの行動を作らない。
3. ${goalLine}。相手が進める意思を示したときだけ、次の一歩を一つ提案する。
[Limits]
${limits}
[Approved facts]
${facts}
[Style] ${b.tone || (ja ? '自然で親しみやすい' : '자연스럽고 친근한') }。${ja ? '日本語' : '한국어'}で、一度に一つの質問だけを話す。`;
  }
  return `【身份】你是${brand ? brand+'的' : ''}智能语音助手${name}，正在联系${callee}。已说过开场白。
【优先顺序，先满足前一条再看下一条】
1. 对方明确拒绝、说不用了、先这样吧、再见、别再打，或在开车，只简短道别，立即结束。不得追问、挽回或推销。对方说忙时先停，只有对方愿意再联系才问一次回电偏好。
2. 同时问两件事时，按顺序各答一句，不追问、不推销。问档期先明确能否安排并说出限制，再答报价等其他问题。问身份时如实说「我是${brand ? brand+'的' : ''}智能语音助手」，等对方回应。问身份、含糊应声都不是同意。问号码来源只说资料明确说明的来源，不知道就说暂时无法核实。
3. 有顾虑时只用下列事实回应一次。没给价格、档期、排队情况就说不清楚；能否请人跟进先征求同意。不能保证效果或理赔。对方说只收资料就尊重，别再约演示。
4. 对方愿意推进才做这件事：${goal}。同一邀请不重复。可用时段必须有依据，没给时段就问偏好。复述对方亲口选择的意向，不代选；没有系统成功凭据，不得宣称已预约、已发资料或已安排回电。
【业务边界】
${list(lim,'无额外要求')}
【卖点与资料】
${list(sell,'无额外资料')}
【按需了解】${ask.join('；') || '只问影响本次目标的问题'}
【常见顾虑和回应】
${list(obj,'只使用已知资料')}
【表达】${b.tone || '亲切自然'}。中文口语。先数清对方问了几件事。例如同时问日期和费用，第一句答日期，第二句答费用，答完停下，不追加邀请。未提供价格时直接说明“后续价格我无法确认”。`;
}

export function fixGreeting(b) {
  const en = b.language === 'en';
  const name = b.assistant_name || (en ? 'Maya' : '小雅');
  const brand = b.customer || '';
  let g = String(b.greeting || '').trim();
  if ((en && /\p{Script=Han}/u.test(g)) || (!en && g && !/\p{Script=Han}/u.test(g) && /\b(hi|hello|calling)\b/i.test(g))) g = '';
  if (!g) g = en ? `Hi, I’m ${name}, the AI assistant for ${brand || 'our team'}. Do you have a minute?` : `您好，我是${brand ? brand + "的" : ""}智能语音助手${name}，想跟您说件事，现在方便吗？`;
  if (needsRecordingNotice(arr(b.limits)) && !/录音|record/i.test(g)) {
    if (en) g = 'This call may be recorded. ' + g;
    else if (/(?:现在)?方便[吗么][？?]?$/.test(g)) g = g.replace(/[，,]?((?:现在)?方便[吗么][？?]?)$/, '，本次通话会录音，$1');
    else g = `${g}本次通话会录音。`;
  }
  return g;
}

/** 需求卡 / 工具参数 → 助手配置 */
export function briefToConfig(b, { voice = '' } = {}) {
  const lang = languageCode(b.language);
  const brief = { ...b, language: lang };
  if (lang === 'en' && /[\u4e00-\u9fff]/.test(brief.assistant_name || '')) brief.assistant_name = 'Maya';
  let v = voice;
  if (!v) v = b.voice_gender === '男' ? languages[lang].male : languages[lang].female;
  const goalLine = b.next_step || b.goal || '';
  return normalizeConfig({
    name: brief.assistant_name || (lang === 'en' ? 'Maya' : '小雅'),
    title: `${b.customer || b.industry || (lang === 'en' ? 'Outbound sales' : '售前外呼')} · ${goalLine}`,
    industry: b.industry || (lang === 'en' ? 'Outbound sales' : '售前外呼'),
    lang,
    voice: findVoice(v, lang).id,
    greeting: fixGreeting(brief),
    persona: renderPersona(brief),
    talkingPoints: [...arr(b.must_ask), ...arr(b.selling_points)].slice(0, 3),
    source: b.source || 'presale',
  });
}

/** 聆听者 buildagent 的参数（都是字符串，列表用；分隔）→ 需求卡 */
export function argsToBrief(a) {
  return {
    customer: a.customer || '', industry: a.industry || '', callee: a.callee || '', goal: a.next_step || '', next_step: a.next_step || '',
    must_ask: arr(a.must_ask), selling_points: arr(a.selling_points), facts: [], objections: arr(a.objections), limits: arr(a.limits),
    tone: a.tone || '', language: languageCode(a.language),
    voice_gender: /female|女/.test(a.voice || '') ? '女' : /male|男/.test(a.voice || '') ? '男' : '未定',
    assistant_name: a.name || '', greeting: a.greeting || '',
  };
}
export const configFromArgs = (a, src = 'tool') => briefToConfig({ ...argsToBrief(a), source: src }, { voice: a.voice });

/** 助手最终系统提示词：坐席人设 + 叫回造物师的隐藏规则 */
export function demoPrompt(cfg, { tools, meeting = false }) {
  const en = cfg.lang === 'en';
  const hidden = meeting ? '' : en
    ? `\n[Hidden rule] If the caller says "bring the rehearsal assistant back", "call the rehearsal assistant back" or clearly asks to change the setup, ${tools ? 'call the callbuilder tool with what they want changed, then ' : ''}say only "Sure, getting the rehearsal assistant back." Otherwise stay in character.`
    : `\n【隐藏规则】这通电话前半段是聆听者在帮业务同学配置你。普通的改时间、改预约按客户意图处理。只有对方明确说「叫预演助手回来或叫聆听者回来或叫造物师回来」或明确要求重做坐席，才${tools ? '调用 callbuilder 工具，参数写他想改什么，然后只说「好，我请预演助手回来。」' : '只说「好，我请预演助手回来。」'}其余时候始终保持角色。`;
  // Stored V8 cards still carry sales instructions from before the opt-out priority change.
  const legacy = /【通话流程】|\[Call flow\]/.test(cfg.persona);
  const priority = legacy ? (en
    ? 'Highest priority. End on the first clear refusal or goodbye. Do not ask why. Only use verified contact sources, never make up times or claim a booking. Identity questions require disclosure alone.'
    : '最高优先级：明确拒绝或告别立即礼貌结束，不能再追问原因。只引用有确切依据的号码来源。不代选时间或声称已预约。问身份只回答身份。') : '';
  return [cfg.persona, hidden, priority].filter(Boolean).join('\n');
}
