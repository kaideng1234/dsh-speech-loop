# 结构说明（维护者用）

## 包结构

```
index.js           宿主半边：Cordis 插件（export const name / inject / apply）
client.js          前端半边：window.__ModuleLoader__.load({ id, factory }) 单文件
cordis.patch.yml   bundle 声明，顶层必须是数组
icon.svg           插件管理页图标
```

`package.json` 关键字段：

- `dsh.bundle.patch` → `./cordis.patch.yml`：声明本包是 bundle，安装后自动进层栈
- `dsh.client` → `{ platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-conversation'] }`
- `exports['./client']` → 浏览器半侧入口

## 宿主半边

`apply(ctx)` 只用 `ctx.webServer`：

```js
ctx.effect(() => ctx.webServer.register({
  kind: 'prefix',
  path: '/dsh-realtime-voice',
  handler: (req, res) => handle(ctx, req, res),
}), 'dsh-realtime-voice: edge-tts + speech-to-text routes');
```

- 朗读：`loadEdgeTts()` 先按正常依赖解析，失败再回退 DSH profile 的 `node_modules`（本地 link 开发时才用得到），拿到 `EdgeTTS` 后调 `toStream`/`getVoices`。
- 识别：`ctx.get('speechToText')`（兜底 `ctx.speechToText`），
  - `snapshot()` 选 provider（默认 `sensevoice-local`）
  - `preparation.phase` 不是 `ready`/`standby` → `prepare(id)`，回 `409 {error:'preparing', provider, phase}`
  - `resolve({ audio, language })` + `transcribe(spec, signal)` → `{ text, audioSeconds, inferenceSeconds }`
  - 请求关闭时 `abort()`，避免挂住识别 worker

### 音频格式硬约束

识别入口只接受 **canonical 16kHz 单声道 PCM16 WAV**：

- 长度 ≥ 46，`RIFF` / `WAVE` / `fmt ` / `data` 标记齐全
- `fmt` 块长度 16、format 1(PCM)、channels 1、sampleRate 16000、byteRate 32000、blockAlign 2、bits 16
- `readUInt32LE(4) === length - 8`、`readUInt32LE(40) === length - 44`、数据长度偶数

违反会得到 `Invalid speech WAV`（500/502）。ffmpeg 直接输出的 WAV 常带 `LIST` 块，**不能**直接喂。

## 前端半边

关键流程：

1. `VoiceSession`：`getUserMedia` → 设备评分挑真实麦克风 → `AnalyserNode` 能量 VAD（`startThreshold 0.012` / `endThreshold 0.008`）→ `MediaRecorder`（不指定 mimeType）→ `decodeAudioData` + `OfflineAudioContext` 重采样到 16k → `encodeWav`
2. `transcribe()`：先 `POST /dsh-realtime-voice/transcribe`（`409` 表示模型正在准备），失败才回退 `remote.speech`（需要语音输入插件已挂载）
3. 发送：`inputActions.captureInsertion()` → `insertText(text, span)`，失败退 `setDraft(text)`，随后 `submit()`
4. 朗读：`useChat(selectReplyText)` 取当前轮 assistant 文本 → `pushReply` 按句切分 → `speaker.say()` → `POST /speak` → `<audio>` 播放
5. 打断：录音时检测到音量且正在朗读 → `speaker.cancel()`

### 取回复文本

新模型：`snapshot.nodes.values()`，每项 `{ kind, data: { turn, step, blocks, status } }`，筛 `kind` 含 `assistant` 的节点，取最大 `data.turn`，拼 `blocks` 里 `kind === 'text'` 的 `.text`。
回退：`snapshot.legacy.nodes`（`kind: 'user' | 'assistant'`）+ `legacy.partial`。

### 插件注入

```js
return {
  inject: ['remote', 'slots'],
  apply(ctx) {
    // 服务必须在 inject 之后才能碰，否则抛 cannot get property "remote" without inject
    ctx.slots.inject('conversation.composer.dock', () =>
      ctx.slots.register({ name: 'conversation.composer.dock', id: 'speech-loop', order: 20 }, VoiceDock));
  },
};
```

`conversation.composer.dock` 的标准 props 里可用：`inputActions`、`useChat`、`useInput`、`sessionId` 等。
单条目渲染出错会被 `SlotErrorBoundary` 吞成空 div，所以本插件自带 `ProbeBar` 兜底显示错误。

## 调试

- 条上的灰色小字是 trace：`麦克风：…` / `开始录音 · mime=…` / `停止时 state=… 录音 N 块 / X 字节` / `WAV N 字节 → 识别` / `写入方式 …` / `草稿 N 字 · phase …` / `回复 N 字 · on=true` / `取 N 字 → 朗读 M 字` / `说 N 字 → M 段`
- 改 `client.js` → Ctrl+R；改 `index.js` → 重启 DSH
- 排查合成可用 curl 直接打路由：`POST /dsh-realtime-voice/speak`，再用 ffprobe 看时长与音量

## 流式识别（0.2.0）

客户端每 700ms 把新增的 16k PCM16 片段 POST 到 `/dsh-realtime-voice/stream`：

```json
{ "session": "v...", "language": "zh", "final": false, "pcmBase64": "..." }
```

宿主持一个 `session → Buffer` 表，累积后整段重识别（SenseVoice 非流式，单句推理 <0.5s，足够 0.7s 的节奏），返回：

```json
{ "text": "识别文本", "final": false, "audioSeconds": 2.1, "inferenceSeconds": 0.18 }
```

- `final: true` 表示这句说完：宿主识别后立即删除会话，客户端拿文本决定发送还是只写草稿。
- 单会话最多缓存 60 秒音频（超出丢最早），90 秒无活动自动回收。
- 片段短于 0.3 秒不送识别，避免无意义推理。
- 客户端采集用 `ScriptProcessorNode` 直取 Float32，尽量以 16k 建 AudioContext，拿不到才线性插值重采样。
