// 「贴会议记录直接接通」：临时起一个只听不说的旁听员，把整段纪要用 /think 喂进去，拿回需求卡。
// 和会议模式用同一套提示词、同一个线上模型，所以两条路造出来的坐席质量一致。
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { joinAgent, leaveAgent, getHistory, buildToken } from './agora.mjs';
import { listenerPersona, emptyBrief, cleanBrief, parseBrief } from './meeting.mjs';
import { cleanSolution } from './solution.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function extractBrief(notes, { timeoutMs = 20000, lang = 'zh', discovery = false } = {}) {
  const channel = `zwx_${crypto.randomBytes(3).toString('hex')}`;
  const j = await joinAgent({
    name: `zw-extract-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, channel, agentUid: 1500, userUid: 20001,
    persona: listenerPersona(lang, discovery),
    extra: { remoteUids: ['*'], skipBraces: true, noInterrupt: true, maxTokens: 900, temperature: 0.2 },
  });
  try {
    await sleep(1500);
    const r = await fetch(`${config.agoraApiBase}/projects/${config.agoraAppId}/agents/${j.agent_id}/think`, {
      method: 'POST',
      headers: { Authorization: `agora token=${buildToken(channel, 'srv')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: (lang === 'en' ? 'Complete discovery meeting notes:\n' : '（以下是会后整理的会议纪要，一次性给你）\n') + String(notes).slice(0, 3000) }),
    });
    if (!r.ok) throw new Error(`think ${r.status}`);
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const h = await getHistory(j.agent_id);
      const a = (h.contents || []).filter((c) => c.role === 'assistant').map((c) => parseBrief(c.content)).filter(Boolean);
      if (a.length) return discovery ? cleanSolution(a.at(-1)) : cleanBrief(a.at(-1), emptyBrief(lang));
      await sleep(400);
    }
    throw new Error('整理纪要超时');
  } finally {
    leaveAgent(j.agent_id).catch(() => {});
  }
}
