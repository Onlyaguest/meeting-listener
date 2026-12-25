// 把「会议记录 / 通话里口述的需求」变成新助手配置。
// 有 LLM_API_KEY 时让大模型写；没有就按规则先凑一个能打的版本（工具模式下由声网预置模型直接写，不走这里）。
import { config, isLlmByok, voices, findVoice, CLONED_VOICE, requestsPersonalVoice } from './config.mjs';
import { englishGenerator } from './english.mjs';
import { languageCode } from '../public/locales/languages.mjs';

const GENERATOR_PROMPT = `你把业务同学描述的客户场景，变成一个电话语音助手的配置。只输出一个 JSON 对象，不要解释，不要代码块。
字段：
- name：助手名字，2～6 个字（英文助手用英文名）。
- title：场景卡片标题，如「新加坡英语机构 · 试听课回访」。
- industry：客户行业，2～6 个字。
- language：zh 或 en。业务同学明确说要英文/English 才用 en。
- voice：从 ${JSON.stringify(voices.map((v) => v.id))} 里选；en 只能选 en_ 开头的。
- greeting：接起电话的第一句话，一听就知道它是谁、替谁打来；和 language 一致。
- persona：完整人设与任务：它是谁、替谁打电话、目标、要问清的事、业务同学给的资料原样放进去、口吻。
- talking_points：3 条话术要点组成的数组。
改版时会给 previous（上一版）和 complaint（要改的地方）：只改相关字段，其余保持。`;

const INDUSTRIES = [
  [/电销|外呼|线索|邀约|outbound|lead/i, '电销外呼'],
  [/英语|雅思|课程|教培|教育|学校|试听|ielts|course/i, '教育培训'],
  [/电商|售后|退换|旗舰店|订单/, '电商零售'],
  [/口腔|诊所|医院|医疗|体检|回访/, '医疗服务'],
  [/保险|理财|银行|金融|贷款/, '金融保险'],
  [/汽车|4S|试驾|车/, '汽车'],
  [/酒店|餐厅|门店|外卖|本地/, '本地生活'],
  [/游戏|社交|语聊|陪练/, '泛娱乐'],
];

const EN_INDUSTRY = { 电销外呼: 'outbound sales', 教育培训: 'education', 电商零售: 'e-commerce', 医疗服务: 'healthcare', 金融保险: 'financial services', 汽车: 'automotive', 本地生活: 'local services', 泛娱乐: 'entertainment' };

function detectLang(text, fallback) {
  if (/(用|讲|说|改成|切换到)\s*(中文|普通话)|\b(in|speak|use|switch to) (mandarin|chinese)\b|\b(mandarin|chinese)[ -]speaking\b/i.test(text)) return 'zh';
  if (/(用|说|讲|全程)\s*(英文|英语)|English|in English|英文版|切英文/i.test(text)) return 'en';
  if (/日语|日本語|Japanese|\bja\b/i.test(text)) return 'ja';
  if (/韩语|한국어|Korean|\bko\b/i.test(text)) return 'ko';
  return fallback;
}

function pickVoice(text, lang) {
  if (lang === 'en') return (/男|\bmale\b|\bman\b/i.test(text) && !/女|female|woman/i.test(text)) ? 'en_male' : 'en_female';
  if (lang === 'ja') return /男|male|man/i.test(text) ? 'ja_male' : 'ja_female';
  if (lang === 'ko') return /男|male|man/i.test(text) ? 'ko_male' : 'ko_female';
  if (requestsPersonalVoice(text, lang)) return CLONED_VOICE;
  if (/男声|男的|男生|沉稳|大叔|稳重/.test(text)) return 'pro_male';
  if (/甜|客服|活泼/.test(text)) return 'sweet_female';
  return 'warm_female';
}

export function fallbackConfig({ notes = '', previous = null, complaint = '', defaultLang = 'zh' }) {
  if (previous) {
    const lang = detectLang(complaint, previous.lang);
    const voiceChanged = lang !== previous.lang || /男|女|声音|音色|\b(male|female|voice)\b/i.test(complaint);
    return {
      ...previous,
      lang,
      voice: voiceChanged ? pickVoice(complaint, lang) : previous.voice,
      persona: `${previous.persona}\n\n${lang === 'en' ? 'Speak English. Requested change: ' : '【业务同学最新要求，必须照做】'}${complaint}`,
      greeting: lang === 'en' ? `Hi, it's ${previous.name} again — I've made the changes you asked for.` : `您好，我是${previous.name}，按您刚说的调整好了，咱们接着聊。`,
      source: 'rules',
    };
  }
  const text = notes.trim();
  const lang = detectLang(text, defaultLang);
  const industry = (INDUSTRIES.find(([re]) => re.test(text)) || [null, '客户服务'])[1];
  const sector = lang === 'en' ? EN_INDUSTRY[industry] || 'Customer service' : lang === 'ja' ? 'カスタマーサービス' : lang === 'ko' ? '고객 지원' : industry;
  const voice = pickVoice(text, lang);
  const male = /_male$/.test(voice);
  const name = lang === 'en' ? (male ? 'Leo' : 'Maya') : lang === 'ja' ? (male ? '蓮' : 'さくら') : lang === 'ko' ? (male ? '민준' : '하나') : (male ? '小程' : '小雅');
  const brief = text.replace(/\s+/g, ' ').slice(0, 400);
  return {
    name,
    title: `${sector} · ${lang === 'en' ? 'English demo' : lang === 'ja' ? '音声デモ' : lang === 'ko' ? '음성 데모' : '电话 Demo'}`,
    industry: sector,
    lang,
    voice,
    greeting: lang === 'en'
      ? `Hi, this is ${name} calling on behalf of the team you just met. Do you have a minute?`
      : lang === 'ja'
        ? `こんにちは、${name}です。先ほどお話ししたチームの音声アシスタントです。少しお時間よろしいですか？`
        : lang === 'ko'
          ? `안녕하세요, ${name}입니다. 방금 만나신 팀의 AI 음성 어시스턴트입니다. 잠시 괜찮으신가요?`
          : `您好，我是${name}，替刚才和您开会的团队打个电话，现在方便聊一分钟吗？`,
    persona: lang === 'en'
      ? `You are ${name}, a friendly phone agent for a ${EN_INDUSTRY[industry] || 'customer service'} business. What the sales rep told us about this customer and the goal of the call: "${brief}". Open warmly, confirm the customer's need in one question, and steer toward booking a follow-up with the account team. Keep it natural.`
      : lang === 'ja'
        ? `あなたは${name}という${sector}向けの音声アシスタントです。営業担当が伝えた顧客と通話目的のメモは「${brief}」です。自然に挨拶し、一つの質問でニーズを確認してください。情報にない価格や約束は作らないでください。`
        : lang === 'ko'
          ? `당신은 ${sector}를 위한 ${name} 음성 어시스턴트입니다. 영업 담당자가 전한 고객과 통화 목적은 "${brief}"입니다. 자연스럽게 인사하고 한 가지 질문으로 필요를 확인하세요. 자료에 없는 가격이나 약속을 만들지 마세요.`
      : `你是「${name}」，替一家${industry}业务打电话的语音助手。业务同学对这个客户和这通电话目标的原话描述：「${brief}」。先亲切问好，用一个问题确认对方需求，再自然地引导到约下一次跟进或演示。说话自然，不背稿。`,
    talkingPoints: lang === 'en'
      ? ['Open warmly and say who you are in one line', 'Confirm the need with one question', 'Book a follow-up with the account team']
      : lang === 'ja'
        ? ['一文で身元と目的を伝える', '一つの質問でニーズを確認する', '次の相談につなげる']
        : lang === 'ko'
          ? ['한 문장으로 신원과 목적을 말하기', '질문 하나로 필요를 확인하기', '다음 상담으로 연결하기']
          : ['一句话亮明身份和来意', '一个问题确认对方需求', '引导约下一次跟进或演示'],
    source: 'rules',
  };
}

/** 统一清洗：不管来自工具参数、大模型还是规则 */
export function normalizeConfig(raw, fallback = {}) {
  const lang = languageCode(raw.lang || raw.language, fallback.lang || 'zh');
  let voice = findVoice(raw.voice, lang);
  if (voice.lang !== lang) voice = findVoice(lang === 'en' ? 'en_female' : 'warm_female', lang);
  let points = raw.talkingPoints || raw.talking_points || fallback.talkingPoints || [];
  if (typeof points === 'string') points = points.split(/[；;\n]/).map((s) => s.trim()).filter(Boolean);
  const pick = (k, max) => String(raw[k] || fallback[k] || '').trim().slice(0, max);
  return {
    name: pick('name', 20) || (lang === 'en' ? 'Maya' : lang === 'ja' ? 'さくら' : lang === 'ko' ? '하나' : '小雅'),
    title: pick('title', 100),
    industry: pick('industry', 60) || (lang === 'en' ? 'Customer service' : lang === 'ja' ? 'カスタマーサービス' : lang === 'ko' ? '고객 지원' : '客户服务'),
    lang,
    voice: voice.id,
    voiceLabel: voice.label,
    greeting: pick('greeting', 240),
    persona: pick('persona', 3000),
    talkingPoints: points.slice(0, 5).map((s) => String(s).slice(0, 60)),
    source: raw.source || fallback.source || 'tool',
  };
}

export async function generateConfig({ notes = '', previous = null, complaint = '', defaultLang = 'zh' }) {
  const fb = fallbackConfig({ notes, previous, complaint, defaultLang });
  if (!isLlmByok()) return normalizeConfig(fb);
  try {
    const res = await fetch(config.llmApiUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.llmApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.llmModel,
        temperature: 0.4,
        messages: [
          { role: 'system', content: fb.lang === 'en' ? englishGenerator : GENERATOR_PROMPT },
          { role: 'user', content: JSON.stringify({ notes, previous, complaint }) },
        ],
      }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('大模型没有返回 JSON');
    return normalizeConfig({ ...JSON.parse(m[0]), source: 'llm' }, fb);
  } catch (err) {
    return normalizeConfig({ ...fb, source: `rules（大模型失败：${err.message.slice(0, 60)}）` });
  }
}
