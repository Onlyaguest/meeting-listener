import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

// .env 只补没设置过的变量：命令行/容器里传进来的值优先
function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

const env = (k, d = '') => (process.env[k] ?? d).trim();

function exaKey() {
  if (env('EXA_API_KEY')) return env('EXA_API_KEY');
  const file = env('EXA_API_KEY_FILE');
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch {
    console.warn('Exa key file unavailable. Book search is disabled.');
    return '';
  }
}

// 声音目录：聆听者从这里挑声音。默认走声网预置的 MiniMax（不用自己的 TTS key）。
// 换成自己的 TTS 厂商时，用 VOICE_<ID>=<厂商音色名> 覆盖。
const VOICE_CATALOG = [
  { id: 'warm_female', label: '温柔女声', lang: 'zh', minimax: 'Chinese (Mandarin)_Warm_Girl' },
  { id: 'sweet_female', label: '甜美客服女声', lang: 'zh', minimax: 'Chinese (Mandarin)_Sweet_Lady' },
  { id: 'pro_male', label: '沉稳男声', lang: 'zh', minimax: 'Chinese (Mandarin)_Reliable_Executive' },
  { id: 'news_female', label: '播音女声', lang: 'zh', minimax: 'Chinese (Mandarin)_News_Anchor' },
  { id: 'en_female', label: '英文女声', lang: 'en', minimax: 'English_Graceful_Lady' },
  { id: 'en_male', label: '英文男声', lang: 'en', minimax: 'English_Trustworthy_Man' },
  { id: 'ja_female', label: '日语女声', lang: 'ja', minimax: '' },
  { id: 'ja_male', label: '日语男声', lang: 'ja', minimax: '' },
  { id: 'ko_female', label: '韩语女声', lang: 'ko', minimax: '' },
  { id: 'ko_male', label: '韩语男声', lang: 'ko', minimax: '' },
];

// 聆听者用沉稳男声，和造出来的助手（多半是女声）一听就分得开
export const BUILDER_VOICE = env('BUILDER_VOICE', 'pro_male');
const cloneVendor = env('CLONED_TTS_VENDOR') || 'minimax';

export const config = {
  port: Number(env('PORT', '3456')),
  publicBaseUrl: env('PUBLIC_BASE_URL').replace(/\/$/, ''),

  agoraApiBase: env('AGORA_API_BASE', 'https://api.agora.io/api/conversational-ai-agent/v2').replace(/\/$/, ''),
  agoraAppId: env('AGORA_APP_ID'),
  agoraAppCertificate: env('AGORA_APP_CERTIFICATE'),

  // 自带密钥优先。新项目走声网托管；仍接受旧项目显式配置的 LLM_PRESET。
  llmApiKey: env('LLM_API_KEY'),
  llmApiUrl: env('LLM_API_URL', 'https://api.openai.com/v1/chat/completions'),
  llmModel: env('LLM_MODEL', 'gpt-4.1-mini'),
  agoraLlmModel: env('AGORA_LLM_MODEL') || (env('LLM_PRESET') ? '' : 'gpt-6-luna'),
  llmPreset: env('LLM_PRESET'),

  // Custom LLM 代理。开启后，Convo AI 只连本服务的 OpenAI-compatible endpoint，
  // 本服务再把 metadata.user_id 注入消息并转发给真正的模型服务。
  customLlmEnabled: env('CUSTOM_LLM_ENABLED', 'false') === 'true',
  customLlmUrl: env('CUSTOM_LLM_URL'),
  customLlmServiceKey: env('CUSTOM_LLM_SERVICE_KEY'),
  customLlmUpstreamUrl: env('CUSTOM_LLM_UPSTREAM_URL', env('LLM_API_URL', 'https://api.openai.com/v1/chat/completions')),
  customLlmUpstreamKey: env('CUSTOM_LLM_UPSTREAM_API_KEY'),
  customLlmModel: env('CUSTOM_LLM_MODEL', env('LLM_MODEL', 'gpt-4.1-mini')),

  // 语音合成：不填 TTS_API_KEY 就走声网预置 MiniMax
  ttsVendor: env('TTS_VENDOR', 'minimax'),
  ttsApiKey: env('TTS_API_KEY'),
  ttsAppId: env('TTS_APP_ID'),
  ttsModel: env('TTS_MODEL', ''),
  ttsPreset: env('TTS_PRESET', 'minimax_speech_2_6_turbo'),

  // 语音识别：声网预置 Deepgram nova-3
  asrPreset: env('ASR_PRESET', 'deepgram_nova_3'),
  subscribeAudioFrameSource: env('AGORA_SUBSCRIBE_AUDIO_FRAME_SOURCE', 'on_playback'),

  // 切换方式：auto＝同语言原地 update、换语言起新智能体；update / restart 强制
  switchStrategy: env('SWITCH_STRATEGY', 'auto'),
  idleTimeout: Number(env('AGENT_IDLE_TIMEOUT', '120')),

  toolAuthSecret: env('TOOL_AUTH_SECRET', 'change-me'),
  exaKey: exaKey(),

  // 真打电话（声网 /call，SIP 外呼）：要公司给一个主叫号码
  sipFromNumber: env('SIP_FROM_NUMBER'),

  // 提前克隆好的个人声音：填了就多一个「我的声音」，会议模式默认用它。
  // 克隆音色要用厂商自己的 key（不走声网预置），默认 MiniMax。
  clonedVoiceId: env('CLONED_VOICE_ID'),
  clonedVoiceLabel: env('CLONED_VOICE_LABEL', '我的声音'),
  clonedVoiceLang: env('CLONED_VOICE_LANG', 'zh'),
  clonedTtsVendor: cloneVendor,
  clonedTtsKey: cloneVendor === 'fishaudio' ? env('FISH_API_KEY') : env('CLONED_TTS_KEY'),
  clonedTtsGroupId: env('CLONED_TTS_GROUP_ID'),
  clonedTtsModel: env('CLONED_TTS_MODEL') || (cloneVendor === 'fishaudio' ? 's3-pro-free' : 'speech-2.6-turbo'),
  cloneByDefault: env('CLONED_VOICE_DEFAULT', cloneVendor === 'fishaudio' ? 'false' : 'true') === 'true',
};

export const voices = VOICE_CATALOG.map((v) => ({
  ...v,
  vendorVoice: env(`VOICE_${v.id.toUpperCase()}`) || (config.ttsApiKey ? '' : v.minimax),
}));
export const CLONED_VOICE = 'my_voice';
export const clonePreview = path.join(ROOT_DIR, '.voice', 'preview.mp3');
export function isClonedVoiceReady() { return Boolean(config.clonedVoiceId && config.clonedTtsKey); }
export function requestsPersonalVoice(text, lang) {
  return isClonedVoiceReady() && lang === config.clonedVoiceLang &&
    /(?:用|换成|试试)\s*(?:我|自己)(?:的)?(?:声音|音色)/.test(text);
}
if (isClonedVoiceReady()) {
  voices.unshift({ id: CLONED_VOICE, label: config.clonedVoiceLabel, lang: config.clonedVoiceLang, vendorVoice: config.clonedVoiceId, cloned: true });
}

export function findVoice(id, lang = 'zh') {
  return voices.find((v) => v.id === id) || voices.find((v) => !v.cloned && v.lang === lang) || voices[0];
}

export function isAgoraReady() {
  return Boolean(config.agoraAppId && config.agoraAppCertificate);
}
export function isCustomLlmEnabled() { return config.customLlmEnabled; }
export function isLlmByok() { return Boolean(config.llmApiKey); }
export function isTtsByok() { return Boolean(config.ttsApiKey); }
// 声网云端回调我们的工具接口必须是公网 HTTPS
export function toolsEnabled() { return config.publicBaseUrl.startsWith('https://'); }
export function isOutboundReady() { return isAgoraReady() && Boolean(config.sipFromNumber); }
