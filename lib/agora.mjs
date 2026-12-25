// 声网对话式 AI 引擎 REST 封装（按官方 OpenAPI v2 + agent-quickstart-nextjs 的 payload 形状）
import crypto from 'node:crypto';
import { languages, languageCode } from '../public/locales/languages.mjs';
import pkg from 'agora-token';
import { config, isAgoraReady, isCustomLlmEnabled, isLlmByok, isTtsByok, findVoice } from './config.mjs';
import { customLlmConfig } from './custom-llm.mjs';

const { RtcTokenBuilder, RtcRole } = pkg;
const TTL = 3600;

// 一张 RTC+RTM 合并 token（官方样例同款）：浏览器拿它进频道 + 登录 RTM；服务端拿它当「token 007」调 REST
export function buildToken(channel, account) {
  if (!isAgoraReady()) return '';
  return RtcTokenBuilder.buildTokenWithRtm(
    config.agoraAppId, config.agoraAppCertificate, channel, String(account), RtcRole.PUBLISHER, TTL, TTL,
  );
}

export class AgoraError extends Error {
  constructor(status, body, endpoint) {
    super(`声网接口 ${endpoint} 返回 ${status}：${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

async function rest(method, endpoint, body, { channel = '', account = 'zaowushi-server', signal } = {}) {
  const res = await fetch(`${config.agoraApiBase}${endpoint}`, {
    method,
    headers: {
      Authorization: `agora token=${buildToken(channel, account)}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    if (config.clonedTtsKey) {
      data = JSON.parse(JSON.stringify(data).replaceAll(config.clonedTtsKey, '[redacted]'));
    }
    throw new AgoraError(res.status, data, endpoint);
  }
  return data;
}

function asrLang(lang) {
  const code = languageCode(lang);
  return { code, full: languages[code].tag };
}

function ttsBlock(voiceId, lang) {
  const voice = findVoice(voiceId, lang);
  if (voice.cloned) {
    if (config.clonedTtsVendor === 'fishaudio') {
      return {
        vendor: 'fishaudio',
        params: {
          api_key: config.clonedTtsKey,
          reference_id: voice.vendorVoice,
          backend: config.clonedTtsModel,
          ...(config.clonedTtsModel === 's3-pro' ? { latency: 'low' } : {}),
        },
      };
    }
    // 克隆音色：用厂商自己的 key 直连（声网预置通道不认我们的克隆音色）
    if (config.clonedTtsVendor === 'minimax') {
      return { vendor: 'minimax', params: { key: config.clonedTtsKey, group_id: config.clonedTtsGroupId, model: config.clonedTtsModel, voice_setting: { voice_id: voice.vendorVoice } } };
    }
    return { vendor: config.clonedTtsVendor, params: { key: config.clonedTtsKey, voice_id: voice.vendorVoice } };
  }
  if (!isTtsByok()) {
    return voice.vendorVoice
      ? { vendor: 'minimax', params: { voice_setting: { voice_id: voice.vendorVoice } } }
      : { vendor: 'minimax', params: {} };
  }
  const v = voice.vendorVoice;
  switch (config.ttsVendor) {
    case 'bytedance':
      return { vendor: 'bytedance', params: { token: config.ttsApiKey, app_id: config.ttsAppId, cluster: 'volcano_tts', voice_type: v } };
    case 'microsoft':
      return { vendor: 'microsoft', params: { key: config.ttsApiKey, region: config.ttsAppId || 'eastasia', voice_name: v } };
    case 'elevenlabs':
      return { vendor: 'elevenlabs', params: { key: config.ttsApiKey, model_id: config.ttsModel || 'eleven_flash_v2_5', voice_id: v } };
    case 'minimax':
    default:
      return { vendor: 'minimax', params: { key: config.ttsApiKey, group_id: config.ttsAppId, model: config.ttsModel || 'speech-2.6-turbo', voice_setting: { voice_id: v } } };
  }
}

function presetList(tts) {
  const p = [config.asrPreset];
  if (!isCustomLlmEnabled() && !isLlmByok() && !config.agoraLlmModel) p.push(config.llmPreset);
  if (tts.vendor !== 'generic_http' && !tts.params?.key && !tts.params?.token && !tts.params?.api_key) p.push(config.ttsPreset);
  return p.filter(Boolean).join(',');
}

function modelSettings(extra, tools) {
  const custom = isCustomLlmEnabled();
  const byok = isLlmByok();
  const customConfig = custom ? customLlmConfig() : null;
  const managed = !custom && !byok && config.agoraLlmModel;
  const model = custom ? customConfig.model : byok ? config.llmModel : managed || config.llmPreset;
  const limit = extra.maxTokens || 400;
  let params;
  if (model === 'gpt-6-luna' || model === 'gpt-5.6-luna') {
    // Chat Completions 上使用工具时 Luna 要求 none，完整的配置和简报需要更长的输出预算。
    const budget = tools.some(t => t.function?.name === 'buildagent') || extra.skipBraces ? 1500 : limit;
    params = { reasoning_effort:'none', max_completion_tokens:Math.max(limit, budget) };
  } else if (/gpt_5|gpt-5/.test(model)) {
    params = process.env.LLM_EXTRA_PARAMS ? JSON.parse(process.env.LLM_EXTRA_PARAMS) : {};
  } else {
    params = { max_tokens:limit, temperature:extra.temperature ?? 0.6 };
  }
  if (custom) return {
    url: customConfig.url,
    api_key: customConfig.apiKey,
    params:{...params,model},
  };
  if (managed) return {
    credential_mode:'managed', vendor:'openai', url:'https://api.openai.com/v1/chat/completions',
    params:{...params,model},
  };
  if (byok) return {url:config.llmApiUrl, api_key:config.llmApiKey, params:{...params,model}};
  return {params};
}

/**
 * extra：会议旁听用的覆盖项
 *   remoteUids  订阅谁（["*"] = 房间里所有人；文档写只支持一个，实测 * 能听到多人）
 *   skipBraces  TTS 不念花括号里的内容（旁听员的回复整段是 {JSON}，于是什么都不念）
 *   noInterrupt 用户说话不打断它（只记录，不抢话）
 *   maxTokens
 */
export function buildJoinPayload({ name, channel, agentUid, userUid, persona, tools = [], extra = {} }) {
  const { code, full } = asrLang(persona.lang);
  const llm = {
    system_messages: [{ role: 'system', content: persona.systemPrompt }],
    failure_message: persona.lang === 'en' ? 'Sorry, give me a second.' : '不好意思，稍等我一下。',
    max_history: 32,
    style: 'openai',
    ...modelSettings(extra, tools),
  };
  if (persona.greeting) llm.greeting_message = persona.greeting; // 预热的智能体不带开场白，交接时再用 speak 说
  if (tools.length) llm.tools = tools;

  const payload = {
    name,
    properties: {
      channel,
      token: buildToken(channel, agentUid),
      agent_rtc_uid: String(agentUid),
      remote_rtc_uids: extra.remoteUids || [String(userUid)],
      idle_timeout: extra.idleTimeout ?? config.idleTimeout,
      advanced_features: { enable_rtm: true, enable_tools: tools.length > 0 },
      parameters: {
        data_channel: 'rtm',
        enable_error_message: true,
        enable_metrics: true,
        audio_scenario: 'chorus',
        ...(config.subscribeAudioFrameSource ? {
          rtc: { subscribe_audio_frame_source: config.subscribeAudioFrameSource },
        } : {}),
      },
      turn_detection: {
        config: {
          start_of_speech: { mode: 'semantic' },
          end_of_speech: { mode: 'vad', vad_config: { silence_duration_ms: 480 } },
        },
      },
      asr: { vendor: 'deepgram', language: full, params: { language: code } },
      llm,
      tts: extra.roomTts || ttsBlock(persona.voice, persona.lang),
    },
  };
  if (extra.skipBraces) payload.properties.tts.skip_patterns = [5];
  if (extra.noInterrupt) payload.properties.interruption = { enable: false, disabled_config: { strategy: 'append' } };
  const preset = presetList(payload.properties.tts);
  if (preset) payload.preset = preset;
  return payload;
}

const mockId = (p) => `mock-${p}-${crypto.randomBytes(4).toString('hex')}`;

export async function joinAgent(opts) {
  const payload = buildJoinPayload(opts);
  if (!isAgoraReady()) return { mode: 'mock', agent_id: mockId('agent'), status: 'RUNNING', payload };
  const data = await rest('POST', `/projects/${config.agoraAppId}/join`, payload, { channel: opts.channel, account: opts.agentUid });
  return { mode: 'live', ...data, payload };
}

export async function leaveAgent(agentId) {
  if (!agentId || !isAgoraReady() || agentId.startsWith('mock-')) return { mode: 'mock' };
  return rest('POST', `/projects/${config.agoraAppId}/agents/${agentId}/leave`);
}

export async function interruptAgent(agentId, channel) {
  if (!isAgoraReady() || agentId.startsWith('mock-')) return;
  return rest('POST', '/projects/' + config.agoraAppId + '/agents/' + agentId + '/interrupt', {}, { channel, account:'srv' });
}

/** 同音色更新提示词。音色变化走新坐席预热交接。 */
export async function updateAgent(agentId, persona) {
  const body = {
    properties: {
      llm: { system_messages: [{ role: 'system', content: persona.systemPrompt }] },
      tts: ttsBlock(persona.voice, persona.lang),
    },
  };
  if (!isAgoraReady() || agentId.startsWith('mock-')) return { mode: 'mock', body };
  return rest('POST', `/projects/${config.agoraAppId}/agents/${agentId}/update`, body);
}

/** 让智能体马上用 TTS 说一句（新助手的开场白） */
export async function speak(agentId, text, priority = 'INTERRUPT') {
  if (!isAgoraReady() || agentId.startsWith('mock-')) return { mode: 'mock', text };
  return rest('POST', `/projects/${config.agoraAppId}/agents/${agentId}/speak`, {
    text: Buffer.from(text).length > 500 ? text.slice(0, 160) : text,
    priority,
    interruptable: true,
  });
}

/** 短期记忆：拿回这通电话里说过的话 */
export async function getHistory(agentId, signal) {
  if (!agentId || !isAgoraReady() || agentId.startsWith('mock-')) return { mode: 'mock', contents: [] };
  return rest('GET', `/projects/${config.agoraAppId}/agents/${agentId}/history`, undefined, {signal});
}

export async function submitTranscript(agentId, channel, text, { conversational = false } = {}) {
  if (!isAgoraReady() || agentId.startsWith('mock-')) return;
  await rest('POST', `/projects/${config.agoraAppId}/agents/${agentId}/think`,
    { text, ...(conversational ? { on_speaking_action: 'interrupt', on_thinking_action: 'interrupt' } : {}) }, {channel,account:'srv'});
}

export async function getAgent(agentId) {
  if (!isAgoraReady() || agentId.startsWith('mock-')) return { mode: 'mock', status: 'RUNNING' };
  return rest('GET', `/projects/${config.agoraAppId}/agents/${agentId}`);
}

/** 真打电话：声网 /call（SIP 外呼）。需要公司给的主叫号码 SIP_FROM_NUMBER */
export async function dialPhone({ to, channel, agentUid, persona, gatewayUid = '9100' }) {
  const join = buildJoinPayload({ name: `call-${Date.now()}`, channel, agentUid, userUid: gatewayUid, persona });
  const body = {
    name: join.name,
    sip: {
      to_number: to,
      from_number: config.sipFromNumber,
      rtc_uid: gatewayUid,
      rtc_token: buildToken(channel, gatewayUid),
    },
    properties: join.properties,
  };
  if (join.preset) body.preset = join.preset;
  return rest('POST', `/projects/${config.agoraAppId}/call`, body, { channel, account: agentUid });
}
