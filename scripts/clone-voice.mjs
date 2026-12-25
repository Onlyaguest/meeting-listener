// 用自己已有的录音克隆音色（MiniMax），把得到的 voice_id 写回 .env 的 CLONED_VOICE_ID。
// 用法：在 .env 里填好 CLONED_TTS_KEY、CLONED_TTS_GROUP_ID 后：
//   node scripts/clone-voice.mjs <录音文件.wav>
// MiniMax 有国际站和国内站，按 key 自动试：MINIMAX_API_BASE 可手动指定。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, ROOT_DIR } from '../lib/config.mjs';

const file = process.argv[2] || '.voice/source.wav';
const key = config.clonedTtsKey;
const gid = config.clonedTtsGroupId;
if (config.clonedTtsVendor !== 'minimax') {
  console.error('此脚本仅用于 MiniMax。Fish Audio 请使用 node scripts/prepare-fish.mjs。');
  process.exit(1);
}
if (!key) { console.log('先在 .env 填 CLONED_TTS_KEY（和 CLONED_TTS_GROUP_ID）'); process.exit(1); }
const bases = process.env.MINIMAX_API_BASE ? [process.env.MINIMAX_API_BASE] : ['https://api.minimax.io', 'https://api.minimaxi.com', 'https://api.minimax.chat'];
const voiceId = process.env.CLONE_VOICE_ID || `myvoice${Date.now().toString(36)}`;
const q = gid ? `?GroupId=${encodeURIComponent(gid)}` : '';

for (const base of bases) {
  const form = new FormData();
  form.append('purpose', 'voice_clone');
  form.append('file', new Blob([fs.readFileSync(file)], { type: 'audio/wav' }), path.basename(file));
  const up = await fetch(`${base}/v1/files/upload${q}`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form }).catch((e) => ({ ok: false, status: 0, text: async () => e.message }));
  const upText = await up.text();
  let upJson = {}; try { upJson = JSON.parse(upText); } catch {}
  const fileId = upJson?.file?.file_id;
  console.log(`[${base}] 上传 → HTTP ${up.status} ${fileId ? `file_id=${fileId}` : upText.slice(0, 200)}`);
  if (!fileId) continue;
  const cl = await fetch(`${base}/v1/voice_clone${q}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId, voice_id: voiceId, need_noise_reduction: true, need_volume_normalization: true }),
  });
  const clText = await cl.text();
  console.log(`[${base}] 克隆 → HTTP ${cl.status} ${clText.slice(0, 300)}`);
  let clJson = {}; try { clJson = JSON.parse(clText); } catch {}
  if (!cl.ok || (clJson.base_resp && clJson.base_resp.status_code !== 0)) continue;
  const envPath = path.join(ROOT_DIR, '.env');
  let env = fs.readFileSync(envPath, 'utf8');
  const set = (k, v) => { env = env.match(new RegExp(`^${k}=`, 'm')) ? env.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`) : `${env.trimEnd()}\n${k}=${v}\n`; };
  set('CLONED_VOICE_ID', voiceId);
  set('MINIMAX_API_BASE', base);
  fs.writeFileSync(envPath, env, { mode: 0o600 });
  console.log(`✓ 克隆好了：voice_id=${voiceId}，已写进 .env。重启服务后声音列表里会多一个「我的声音」。`);
  process.exit(0);
}
console.log('✗ 几个站点都没成功，看上面的返回信息（多半是 key 和站点不匹配，或缺 GroupId）。');
process.exit(1);
