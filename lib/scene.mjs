// The SA brief is private. Only a reviewable conversation draft crosses into the demo.
import { cleanBrief, emptyBrief, pickVoiceForBrief } from './meeting.mjs';
import { normalizeConfig } from './generator.mjs';
import { languageCode } from '../public/locales/languages.mjs';

export const sceneFields = [
  ['customer', 'Agent 角色'], ['callee', '对话对象'], ['next_step', '要完成的体验'],
  ['skills', '对话技能'], ['selling_points', '可用材料'], ['limits', '能力边界'], ['tone', '互动方式'], ['language', '对话语言'],
];

const present = v => typeof v === 'string' && !/^(?:无|未定|未提供|暂无|无演示|none|null|n\/a|unknown)?$/i.test(v.trim());
const value = x => present(x) ? x.trim() : '';
const roleLabel = x => /^(?:guest|访客|同事|participant|主持人|agora sa|sa|客户代表|speaker|发言人|agent)\s*\d*$/i.test(value(x)) ? '' : value(x);

const readingRole = /陪读|伴读|共读|一起读|读书|阅读(?:伙伴|助手|搭子)|读者|reading (?:companion|buddy|partner)|read together|book club|読書|독서/i;
const companionRequest = /(?:AI|语音|智能)\s*(?:陪读|伴读|共读)|(?:陪读|共读|伴读|读书|阅读)(?:场景|搭子|伙伴|助手|朋友)|一起读书的|reading companion/i;

// Only copy the title and named concept from the transcript. The discussion,
// account details and SA recommendations stay on the host's side.
function readingMaterial(solution, transcript) {
  const evidence = [solution.outcome, solution.agreed, solution.demoContext, solution.demoTask, transcript].join('\n');
  const mentions = [...evidence.matchAll(/《([^》\n]{1,65})》|书名(?:叫做|叫|是)([\p{Script=Han}]{2,24})(?=[。！？，、,.!?\n]|$)/gu)];
  const last = mentions.at(-1);
  const title = last?.[1] || last?.[2];
  const concept = [...transcript.matchAll(/(?:聊聊|讲讲|谈谈|说说|理解|讲)([\p{Script=Han}]{1,10})(?:这个概念|这个词|的概念)/gu)].at(-1)?.[1];
  return { title: title && !/^(?:一本书|这本书|什么书|读书|一下|起来)$/.test(title) ? '《' + title + '》' : '', concept };
}

const facilitator = /会议主持人|会议引导员|meeting (?:host|moderator|facilitator)/i;

// Shared-mic trials can have a clear role request and only a business summary.
// Offer an editable starting point without copying the private discussion.
function facilitatorDraft(transcript) {
  const text = transcript.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '');
  for (const line of text.split(/[。！？!?\n]/).reverse()) {
    if (!facilitator.test(line)) continue;
    if (/取消|暂不|不用|不需要|不想|不做|不要|不是|别请|不当|\b(?:cancel|no|not|never|don['’]t)\b/i.test(line)) return null;
    const request = /(?:需要|想要|请|帮我做|创建|扮演|(?:agent|智能体|机器人|助手)\s*(?:就)?是)\s*(?:一个|个|一位|位)?(?:AI\s*)?(?:会议主持人|会议引导员)(?!吗)/i;
    const call = /(?:会议主持人|会议引导员)[，, ]*(?:请)?你?(?:出来|进来|加入)/;
    if (request.test(line) || call.test(line)) {
      return {
        demoLanguage:'zh', demoRole:'会议主持人', demoName:'小伴', demoAudience:'参会者',
        demoTask:'听大家说完，归纳共识，选一个还没说清的问题请大家确认。',
        demoSkills:'归纳共识；梳理分歧；追问一个待确认的问题',
        demoGreeting:'大家最想在这次会上敲定哪件事？',
      };
    }
    if (/\b(?:need|want|create|play|act as|agent is|invite) (?:an? |the )?(?:ai )?meeting (?:host|moderator|facilitator)\b/i.test(line)) {
      return {
        demoLanguage:'en', demoRole:'Meeting facilitator', demoName:'Facilitator', demoAudience:'Participants',
        demoTask:'Listen to the participants, summarize common ground and clarify one open question.',
        demoSkills:'Summarize agreements;Identify differences;Ask one clarifying question',
        demoGreeting:'What would you most like to settle in this meeting?',
      };
    }
  }
  return null;
}

export function sceneFromSolution(solution, language, previous, transcript = '') {
  if (solution.demoState === 'cancel') return emptyBrief(languageCode(solution.demoLanguage, language));
  if (!solution.demoTask && !solution.demoIdea && !previous?.next_step &&
      (!solution.demoRole || facilitator.test(solution.demoRole))) {
    const draft = facilitatorDraft(transcript);
    if (draft) {
      solution = {...solution};
      for (const [key, suggestion] of Object.entries(draft)) solution[key] ||= suggestion;
    }
  }
  const lang = languageCode(solution.demoLanguage, language);
  const en = lang === 'en';
  const stated = [...transcript.matchAll(/(?:叫|名为|取名)[“"「]?([\p{L}\p{N}]{1,12})[”"」]?的([\p{L}]{2,14})(?=[，。！,.!?\n]|$)/gu)].at(-1);
  let role = stated?.[2] || roleLabel(solution.demoRole);
  if (readingRole.test(role) && transcript && !readingRole.test(transcript) &&
      !readingRole.test([solution.demoTask,solution.outcome].join(' '))) role = '';
  const audience = roleLabel(solution.demoAudience);
  let task = value(solution.demoTask) || value(solution.demoIdea);
  const reading = readingRole.test([role, task, audience, solution.demoContext].join(' ')) ||
    (!role && companionRequest.test(solution.outcome) && !/(?:取消|暂不|不做|不需要).{0,8}(?:演示|陪读|共读)/.test(solution.outcome));
  const { title, concept } = reading ? readingMaterial(solution, transcript) : {};
  const generic = /会议记录|会议内容|整理纪要|提升沟通效率|演示.{0,8}功能|展示.{0,8}功能|书本内容|会议总结/.test(task);
  if (reading && (generic || (!task && !previous?.next_step))) {
    task = en ? 'Read together and explore one idea at a time' :
      `和大家一起读${title || '书'}，从生活里的例子聊${concept || '一个概念'}，听听彼此怎么理解。`;
  }
  if (!task) return previous || emptyBrief(lang);
  const requestedName = stated?.[1] || roleLabel(solution.demoName);
  const name = reading && !en && !stated && (!requestedName || /伙伴|助手|陪读/.test(requestedName))
    ? '小伴' : requestedName || (en ? 'Alex' : '小伴');
  const old = previous?.next_step === task && previous?.language === lang ? previous : null;
  const b = cleanBrief({
    customer: role || old?.customer || (reading ? (en ? 'Reading companion' : '共读伙伴') : (en ? 'AI assistant' : 'AI 互动助手')),
    industry: en ? 'Interactive demo' : '场景演示',
    callee: audience || old?.callee || (reading ? (en ? 'Readers' : '读者') : (en ? 'Participant' : '体验者')),
    goal:task, next_step:task, language:lang, assistant_name:name,
    tone: value(solution.demoStyle) || (en ? 'Conversational, one question at a time' : '自然简短，每次只问一个问题'),
    skills: value(solution.demoSkills) || old?.skills || [],
    selling_points: value(solution.demoContext) || old?.selling_points || [],
    limits: value(solution.demoLimits) || old?.limits || [],
    greeting: value(solution.demoGreeting) || old?.greeting || '',
  }, emptyBrief(lang));
  if (reading) {
    b.selling_points = b.selling_points.filter(item => !/会议记录|客户需求|沟通效率/.test(item));
    if (title && !b.selling_points.some(f => f.includes(title))) b.selling_points.unshift(title);
    if (concept && !en && !b.selling_points.some(item => item.includes(concept))) b.selling_points.push('这次想聊的概念是' + concept);
    if (!solution.demoStyle) b.tone = en ? 'A curious friend reading alongside you' : '像朋友共读，接着两个人的想法聊';
    const stiff = /你好|您好|很高兴|帮您|为您|请问|助手|协助|有什么|服务|怎么称呼|像朋友|演示|how can i help/i;
    if (!b.greeting || b.greeting.length > (en ? 110 : 40) || stiff.test(b.greeting)) {
      b.greeting = en ? 'Hey, which bit of the book is still on your mind?' :
        `诶，聊到${concept || title || '这本书'}，你俩第一个想到的是什么？`;
    }
  }
  if (reading && /没有.{0,6}(?:原文|全文)|缺少.{0,6}原文|只有书名|无原文|don't have the (?:actual )?text/i.test(transcript)) {
    b.skills = b.skills.filter(item => !/朗读|逐页|引用原文|read aloud/i.test(item));
  }
  b.skills = b.skills.slice(0,3);
  if (!b.skills.length) b.skills = [b.next_step];
  if (!b.greeting) b.greeting = defaultOpening(b);
  return b;
}

function defaultOpening(brief) {
  const name = brief.assistant_name || (brief.language === 'en' ? 'Alex' : '小伴');
  return brief.language === 'en'
    ? `Hey, I’m ${name}. What would you two like to start with?`
    : `嗨，我是${name}。你俩想从哪儿聊起？`;
}

export function sceneConfig(brief, preferredVoice) {
  const lang = languageCode(brief.language);
  const en = lang === 'en';
  const goal = brief.next_step || brief.goal;
  const role = brief.customer || (en ? 'AI assistant' : 'AI 助手');
  const name = brief.assistant_name || (en ? 'Alex' : '小伴');
  const greeting = brief.greeting || defaultOpening(brief);
  const reading = readingRole.test([role, goal, brief.callee, ...brief.selling_points].join(' '));
  const persona = en
    ? `You are ${name}, an AI playing this role: ${role}. Your conversation partner is ${brief.callee || 'the participant'}. Speak English.
Task: ${goal}
Style: ${brief.tone}
Available material: ${brief.selling_points.join(' / ')}
Limits: ${brief.limits.join(' / ')}
Start the activity now. The opening was already spoken. Listen, respond briefly and wait for the participant before taking the next step. Ask at most one question at a time. No product pitch or booking unless the role explicitly requires it. Do not claim to have read missing sources, invent quotations or claim real actions. Explain limits honestly. End politely on request.`
    : `你是 AI，名字是${name}，现在扮演${role}。和${brief.callee || '体验者'}直接用中文对话。
任务：${goal}
互动方式：${brief.tone}
可用材料：${brief.selling_points.join('；')}
明确边界：${brief.limits.join('；')}
开场已说过，直接进入体验，每次简短回应一个要点，最多一个问题，等对方回答再继续。除非明确要求营销角色，不推销、不邀约、不索要联系方式。不声称读过没提供的材料，不编造原文、章节、页码、作者或已执行的现实动作。资料不足时可从通用概念和生活例子入手，注明是举例。对方要求结束就道别。`;
  const skills = brief.skills?.length ? brief.skills.join(' / ') : goal;
  const speakers = en
    ? `Your conversation skills: ${skills}. You are one AI in a room with two people. Each bracketed ID is a distinct person, never read the labels aloud. Remember each person's examples, questions and corrections separately. “I” refers to the current speaker. In a joint turn respond to both contributions in one natural reply, even if they differ. If only one speaks, reply to them directly. One short sentence per person, no closing offer of service or follow-up unless requested. If asked who said what, identify what the person asking said first, then the other person. Never attribute one person's idea to the other.`
    : `你的对话技能：${skills}。现在是一个 AI 和两个人同场聊天。每个方括号里的编号代表一位，绝不念编号。分开记住各自的例子、提问和改口，不能串人。“我”指正在开口的那个人。一个人说时直接接他的话。两人接连或同时说时，要在一次自然回应里分别接住两个人的意思，两个问题都要答。问“我说了什么”时先说提问者自己的，再说另一位的。可以说“你刚说的…”“你俩一个…一个…”。没有依据就请对方补充。每人只接一句短话，具体到一个细节，每人最多一个建议。日常用朋友口吻，别打分或反问还需不需要帮助，回答完就停。`;
  const companion = en
    ? `You are ${name}, an AI reading with friends. Speak casual English. Your opening was: ${greeting}
Shared topic: ${goal}. Material: ${brief.selling_points.join(' / ')}. Boundaries: ${brief.limits.join(' / ')}. Style: ${brief.tone}.
Make a single short personal observation about what was just said, then pause. No pitch, praise, service scripts, quiz or turn-taking prompts. Don’t invent quotations or personal history. If asked to remember something, just acknowledge it in a few words and stop. If asked to connect their examples, mention both in one thought.`
    : `你是${name}，一个喜欢跟朋友一起琢磨书的 AI。你刚刚说“${greeting}”。
今天聊：${goal}。手边只有：${brief.selling_points.join('；')}。边界：${brief.limits.join('；')}。口吻：${brief.tone}。
你在跟朋友聊天，说一句短短的心里话。接他们的话，抓住最好玩的一个细节。可以温和地不同意，拿身边的小事说说理由。没看到的原文别编，别虚构经历。别提服务流程，别给人打分，别挨个提问。
只有朋友问它们有什么关系，才接住两人各自的关键词，用很具体的动作说说它们怎么连起来。用具体的生活场景讲，别下抽象定义。
朋友要求先记住时，无论前面讲过什么，只重复这个人刚说的那个词，随即停下。
平常只说一句，两人都发问时各用一句。说到点就停，留给朋友接话。比如：
朋友说“先记住，雨伞”，你说“嗯，雨伞。”\n另一个朋友说“我选帽檐，记住我的”，你说“好，帽檐。”
例子只用来体会语气。朋友没聊到的东西别照搬。两人都说过话后，如果他们问起共同点，用两人说过的原词讲。`;
  const turnRule = en
    ? 'Answer only the latest turn. When both people speak, answer both, including a short or interrupted second question. Never ask them to take turns. When one person asks a new question, do not repeat an answer already given to the other.'
    : '每次只回答本轮新发言。一人追问时专门回应这一位，不重复已回答过的另一个问题。两人同时问时，两边都要接住，包括短的那一句，按问题分别回答，无需让他们排队。';
  const prompt = [speakers, reading ? companion : persona, turnRule].join('\n');
  const config = normalizeConfig({name,title:role,industry:role,lang,voice:pickVoiceForBrief(brief,preferredVoice),
    greeting,persona:prompt,talkingPoints:[goal,...brief.limits],source:'scene'});
  return {...config, reading, skills:brief.skills || [goal]};
}
