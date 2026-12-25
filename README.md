# Listener · a meeting companion that helps people talk to each other

[English](#english) · [中文](#中文)

> Built in two days at an internal Agora Hack Day (December 2026). MIT licensed.

---

## English

### What it is

Most "AI meeting" tools put a person in front of a chatbot. Listener goes the other way: **the main conversation is always between people**, for example a solutions architect and a customer's CEO and CTO talking through a call-center plan. The AI sits quietly in the same voice room and helps them understand each other:

- **Listens, doesn't interrupt.** A silent listener agent follows the per-speaker captions and keeps a live brief: what the customer wants, the systems and constraints they named, open questions, agreed actions.
- **Gives both sides something concrete to point at.** When the conversation gets specific ("an agent that answers night-shift calls, but logged-in users shouldn't have to give an order number"), a demo voice agent can join the same room. Both people can talk to it and interrupt it.
- **Lets the people steer.** The host says "let us talk first", the demo agent leaves, the humans discuss what was wrong, and the listener turns that feedback into a revised agent. Bring it back and try again, in the same meeting.
- **Shared whiteboard.** The listener sketches themes, options, a consensus draft and open questions on a whiteboard both sides can edit. Only what the people confirm is handed to the agent.
- **Leaves a record.** After the meeting: a brief, per-speaker transcript and change log, optionally archived to Roam or Notion. Audio and screen recordings stay in the browser.

The AI is a helper, not the point. If you only watch the AI you miss the product: it exists so two people with different vocabularies reach the same picture faster.

Other bits that grew out of the hackday: a "builder" agent that turns a spoken use case into a phone-ready voice agent in about 30 seconds, a scenario library with QR links, live bilingual captions (zh / en / ja / ko), an optional personal cloned voice, a reading companion that looks up book passages, and a WebSocket voice fallback when the RTC path is unavailable.

### Run it locally (Node 20+)

```bash
git clone https://github.com/Onlyaguest/meeting-listener.git
cd meeting-listener
npm ci            # also builds the whiteboard bundle
npm test          # offline smoke tests, no keys or network needed
npm start         # http://127.0.0.1:3456
```

**Mock mode.** With no `.env` (or an empty `AGORA_APP_ID`), the server starts in mock mode: every page opens, the meeting state machine, briefs, scenario library and whiteboard work, and agent calls return `mock-…` IDs instead of reaching Agora. `GET /healthz` returns `{"ok":true}` and `GET /api/status` shows `"agora":"mock"`. That's what `npm test` uses.

**Live mode.** Copy `.env.example` to `.env` and fill in at least the two Agora lines. Use the Agora **global** region endpoint (the default); hosted LLM / TTS presets are not enabled on the `/cn/` endpoint.

### Keys and settings

| Variable | Needed for | Required? |
|---|---|---|
| `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE` | RTC rooms, Conversational AI agents, V2V captions. The hosted LLM / ASR / TTS presets run on your Agora project | Yes, for live mode |
| `PUBLIC_BASE_URL`, `TOOL_AUTH_SECRET` | Public HTTPS address so Agora can call the agent's tools back; shared secret for those callbacks | Recommended once deployed |
| `ACCESS_CODE` | Optional passcode for the pages (meeting invite links carry their own token) | Optional |
| `LLM_API_KEY`, `LLM_API_URL`, `LLM_MODEL` | Bring your own OpenAI-compatible model instead of the Agora-hosted one | Optional |
| `CUSTOM_LLM_*` | Route agents through this server's OpenAI-compatible proxy (adds per-speaker `user_id`) | Optional |
| `TTS_API_KEY`, `TTS_VENDOR`, `VOICE_*` | Your own TTS vendor and voice names | Optional |
| `FISH_API_KEY`, `CLONED_*` | Fish Audio personal voice, translated speech, in-meeting voice cloning | Optional |
| `MEETING_RELAY_ENABLED` | WebSocket voice fallback (needs Fish Audio and a local `cohub` CLI) | Optional |
| `EXA_API_KEY` | Reading companion book lookup | Optional |
| `ROAM_GRAPH`, `ROAM_TOKEN` / `ROAM_TOKEN_FILE` | Archive meetings to Roam Research | Optional |
| `NOTION_TOKEN_FILE`, one `NOTION_*_ID` | Archive meetings to Notion | Optional |
| `SIP_FROM_NUMBER` | Real outbound phone calls through Agora | Optional |

Every variable is described in [`.env.example`](.env.example). Keep real keys in `.env` (git-ignored) or in files outside the repo.

### Tests

```bash
npm test                          # offline, mock mode
node tests/meeting-live.mjs       # live: two headless browsers in one meeting (needs keys, Chrome, synthetic voice clips in tests/clips/)
node tests/e2e-live.mjs builder   # live: builder agent end to end
```

### Layout

- `server.mjs`: HTTP + WebSocket server, meeting state machine, tool callbacks
- `lib/`: Agora agent payloads, listener and builder prompts, brief/solution extraction, whiteboard, archivers (Roam, Notion), translation, voice
- `public/`: plain HTML/JS front end (no framework), i18n in `public/locales/`
- `.agents/skills/cohub-board/`: whiteboard skill for agents (Apache-2.0, from Cohub)
- `docs/`: feature list and detailed technical notes (Chinese)

### License

MIT © 2026 Onlyaguest. Third-party packages keep their own licenses; see the table in [docs/技术说明.md](docs/技术说明.md#用到的开源sdk). The `cohub-board` skill is Apache-2.0 (see its `LICENSE` and `NOTICE`).

Not an official Agora product. "Agora" and "声网" are trademarks of their owners.

---

## 中文

### 这是什么

很多「AI 开会」工具是让人对着一个聊天机器人。聆听者反过来：**会议的主角始终是人和人的交流**，比如售前架构师和客户的 CEO、CTO 一起聊呼叫中心方案。AI 安静地坐在同一个语音房间里，帮两边听懂彼此：

- **只听，不插嘴。** 静默旁听的 Agent 跟着分人字幕，随时整理一份简报：客户想要什么、提到哪些系统和限制、还有哪些要核实、已经说定了什么。
- **给两边一个能指着说话的东西。** 聊到具体的地方（「夜班电话让 AI 先接，但已登录用户不用再报订单号」），可以请一个演示语音 Agent 进同一个房间，两个人都能跟它说话、随时打断它。
- **方向由人来定。** 主持人说「先听我们聊」，演示 Agent 退场，人和人讨论哪里不对，聆听者把这些反馈改成新版 Agent，再请回来接着试，全在同一场会里。
- **共享白板。** 聆听者把主题、两条路径、共识草稿、待确认问题画到双方都能改的白板上，只有人确认过的内容才交给 Agent。
- **会后留得下。** 简报、分人原文、改动记录，可选同步到 Roam 或 Notion；录音录屏留在浏览器本地。

AI 只是辅助，别只盯着 AI 看。这个作品要解决的是人和人之间的沟通：说着不同「行话」的两个人，更快看到同一幅画面。

黑客松里顺带长出来的：「造物师」——说一段业务场景，约 30 秒造出能打电话的语音助手；带二维码的场景库；中英日韩会中双语字幕；可选的个人克隆音色；能查书原文的共读伙伴；RTC 进不去时的 WebSocket 备用语音。

### 本地跑起来（Node 20+）

```bash
git clone https://github.com/Onlyaguest/meeting-listener.git
cd meeting-listener
npm ci            # 安装时会顺带构建白板
npm test          # 离线冒烟测试，不用任何 key、不联网
npm start         # 打开 http://127.0.0.1:3456
```

**模拟模式**：没有 `.env`（或 `AGORA_APP_ID` 为空）时服务以模拟模式启动：页面都能打开，会议流程、简报、场景库、白板照常工作，起 Agent 时返回 `mock-…` 编号，不连声网。`GET /healthz` 返回 `{"ok":true}`，`GET /api/status` 显示 `"agora":"mock"`。`npm test` 就跑在这个模式下。

**真连声网**：`cp .env.example .env`，至少填声网两行。要用声网**全球区**接口（默认就是），国内区 `/cn/` 没开托管大模型和声音，会报 `ServiceNotEnabled`。

### 要配哪些 key

| 变量 | 用途 | 必填？ |
|---|---|---|
| `AGORA_APP_ID`、`AGORA_APP_CERTIFICATE` | 语音房间、对话式 AI Agent、V2V 字幕；托管的大模型、识别、声音记在你的声网项目上 | 真连时必填 |
| `PUBLIC_BASE_URL`、`TOOL_AUTH_SECRET` | 公网 HTTPS 地址，声网回调 Agent 工具用；回调暗号 | 部署后建议填 |
| `ACCESS_CODE` | 页面口令（会议邀请链接自带进房凭证） | 可选 |
| `LLM_API_KEY`、`LLM_API_URL`、`LLM_MODEL` | 自带 OpenAI 兼容模型，替代声网托管 | 可选 |
| `CUSTOM_LLM_*` | 让 Agent 走本服务的 OpenAI 兼容代理（给每句话带上发言人） | 可选 |
| `TTS_API_KEY`、`TTS_VENDOR`、`VOICE_*` | 自带 TTS 厂商和音色 | 可选 |
| `FISH_API_KEY`、`CLONED_*` | Fish Audio 个人音色、译文朗读、会中当场复刻 | 可选 |
| `MEETING_RELAY_ENABLED` | WebSocket 备用语音（要 Fish Audio 和本机 `cohub` 命令行） | 可选 |
| `EXA_API_KEY` | 共读伙伴查书 | 可选 |
| `ROAM_GRAPH`、`ROAM_TOKEN` / `ROAM_TOKEN_FILE` | 会议归档到 Roam Research | 可选 |
| `NOTION_TOKEN_FILE` + 一个 `NOTION_*_ID` | 会议归档到 Notion | 可选 |
| `SIP_FROM_NUMBER` | 通过声网真打电话 | 可选 |

每个变量的说明都在 [`.env.example`](.env.example)。真实密钥只放 `.env`（已在 .gitignore）或仓库外的文件里。

### 测试

```bash
npm test                          # 离线，模拟模式
node tests/meeting-live.mjs       # 真连：两个无头浏览器同场开会（要 key、Chrome、tests/clips/ 下的合成语音片段）
node tests/e2e-live.mjs builder   # 真连：造物师端到端
```

### 目录

- `server.mjs`：HTTP + WebSocket 服务、会议状态机、工具回调
- `lib/`：声网 Agent 配置、聆听者和造物师提示词、简报与方案提取、白板、归档（Roam、Notion）、同传、声音
- `public/`：纯 HTML/JS 前端（无框架），语言包在 `public/locales/`
- `.agents/skills/cohub-board/`：给 Agent 用的白板技能（Apache-2.0，来自 Cohub）
- `docs/`：[功能清单](docs/功能清单-当前版本.md)、[技术说明](docs/技术说明.md)（实测记录、转接机制、归档细节）

### 协议

MIT © 2026 Onlyaguest。第三方依赖保留各自的许可证，见 [技术说明](docs/技术说明.md#用到的开源sdk) 末尾的表；`cohub-board` 技能是 Apache-2.0（见其 `LICENSE`、`NOTICE`）。

本项目不是声网官方产品，「声网」「Agora」商标归其所有者。
