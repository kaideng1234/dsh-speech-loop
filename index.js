/**
 * dsh-speech-loop 宿主半边：自带一个 edge-tts 语音合成路由。
 *
 * 为什么需要它：客户端只能通过 HTTP 让宿主合成音频，而桌宠（dsh-pet）的音色清单写死在
 * 它自己的包内（只有 4 个中文音色），本插件要提供更多音色，就必须自己带一条合成通道。
 *
 * 合成不手搓协议，而是复用 profile 里已装好的 @andresaya/edge-tts（桌宠同款、已验证可用，
 * 内部处理 Sec-MS-GEC 令牌与 WebSocket 帧）。本包是 link 安装，Node 按 realpath 解析不到
 * profile 的 node_modules，所以用 createRequire 从 profile 目录按绝对路径解析。
 *
 * 路由（同源，客户端相对路径调用）：
 *   GET  /dsh-speech-loop/voices         → { voices: [{ id, name, tag, locale, gender }] }
 *   POST /dsh-speech-loop/speak {text, voice, rate} → audio/mpeg
 *
 * @module dsh-speech-loop/host
 */

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 路由前缀，客户端用相对路径拼 /voices 与 /speak。 */
const ROUTE = '/dsh-speech-loop';

/**
 * 本地 link 开发时的兜底解析目录：包在工作区里、依赖只装在 DSH profile 下。
 * 正式安装（依赖随本包 node_modules 落地）时用不到它。
 */
const PROFILE_MODULES = [
  join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules'),
  join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules'),
];

/** 单次合成上限，超过直接拒绝（避免一个请求把宿主拖住）。 */
const MAX_CHARS = 1200;

/** 请求体上限（字节）：识别要把 16k 单声道 WAV 转 base64 上传，留足一小时的余量。 */
const MAX_BODY = 8 * 1024 * 1024;

/** 流式识别：一个会话最多缓存多少秒音频（超出丢最早的，避免无限增长）。 */
const STREAM_MAX_SECONDS = 60;

/** 流式识别会话的闲置回收时间（毫秒）。 */
const STREAM_TTL_MS = 90000;

/**
 * 流式识别会话表：sessionId → { pcm: Buffer, updatedAt, language }。
 * 客户端边说边推 16k PCM16 片段，宿主缓存整段后整段重识别，返回增量文本。
 */
const streams = new Map();

/** 上游限流（429）后的重试等待：短期连续合成同一账号会被限流。 */
const RETRY_DELAYS_MS = [1000, 2500];

/**
 * 内置兜底音色表：查不到上游清单时用它，保证 UI 至少有东西可选。
 * name 是给用户看的中文名，tag 是风格（来自上游 VoicePersonalities）。
 */
const FALLBACK_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', tag: '温暖女声', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊', tag: '活泼女声', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', name: '云希', tag: '年轻男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunjianNeural', name: '云健', tag: '沉稳男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏', tag: '可爱男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-YunyangNeural', name: '云扬', tag: '专业男声', locale: 'zh-CN', gender: 'Male' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北', tag: '东北女声·幽默', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮', tag: '陕西女声·明亮', locale: 'zh-CN', gender: 'Female' },
  { id: 'zh-HK-HiuGaaiNeural', name: '曉佳', tag: '粤语女声', locale: 'zh-HK', gender: 'Female' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼', tag: '粤语女声', locale: 'zh-HK', gender: 'Female' },
  { id: 'zh-HK-WanLungNeural', name: '雲龍', tag: '粤语男声', locale: 'zh-HK', gender: 'Male' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻', tag: '台湾女声', locale: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-HsiaoYuNeural', name: '曉雨', tag: '台湾女声', locale: 'zh-TW', gender: 'Female' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲', tag: '台湾男声', locale: 'zh-TW', gender: 'Male' },
];

/** 懒加载的依赖句柄（模块形状随 CJS/ESM 两种打包而变，两种都认）。 */
let edgeModule = null;

/**
 * 取 @andresaya/edge-tts 的 EdgeTTS 类。
 * @returns {any} EdgeTTS 构造函数。
 */
function loadEdgeTts() {
  if (edgeModule) return edgeModule;

  /** 先按正常依赖解析（本包自己的 node_modules），再退到 profile 目录。 */
  function tryRequire(base) {
    try {
      const request = createRequire(base);
      return request('@andresaya/edge-tts');
    } catch (error) {
      return null;
    }
  }

  let mod = tryRequire(import.meta.url);
  for (let i = 0; !mod && i < PROFILE_MODULES.length; i += 1) {
    mod = tryRequire(join(PROFILE_MODULES[i], 'noop.js'));
  }
  if (!mod) {
    throw new Error('缺少依赖 @andresaya/edge-tts：请重新安装本插件（pnpm 会一并安装依赖）');
  }
  const EdgeTTS = mod.EdgeTTS || (mod.default && mod.default.EdgeTTS);
  if (!EdgeTTS) throw new Error('@andresaya/edge-tts 未导出 EdgeTTS');
  edgeModule = EdgeTTS;
  return edgeModule;
}

/** 中文音色的中文名（上游 DisplayName 是罗马字，直接显示不友好）。 */
const NAME_ZH = {
  'zh-CN-XiaoxiaoNeural': '晓晓',
  'zh-CN-XiaoyiNeural': '晓伊',
  'zh-CN-YunxiNeural': '云希',
  'zh-CN-YunjianNeural': '云健',
  'zh-CN-YunxiaNeural': '云夏',
  'zh-CN-YunyangNeural': '云扬',
  'zh-CN-liaoning-XiaobeiNeural': '晓北',
  'zh-CN-shaanxi-XiaoniNeural': '晓妮',
  'zh-HK-HiuGaaiNeural': '曉佳',
  'zh-HK-HiuMaanNeural': '曉曼',
  'zh-HK-WanLungNeural': '雲龍',
  'zh-TW-HsiaoChenNeural': '曉臻',
  'zh-TW-HsiaoYuNeural': '曉雨',
  'zh-TW-YunJheNeural': '雲哲',
};

/** 上游音色对象 → 本插件对外形状。 */
function toVoice(voice) {
  const personalities = voice.VoiceTag && Array.isArray(voice.VoiceTag.VoicePersonalities)
    ? voice.VoiceTag.VoicePersonalities
    : [];
  const shortName = voice.ShortName || voice.id;
  return {
    id: shortName,
    name: NAME_ZH[shortName] ||
      voice.DisplayName ||
      String(shortName || '').replace(/^zh-[A-Z]{2}-/, '').replace(/Neural$/, ''),
    tag: personalities.join('/'),
    locale: voice.Locale || '',
    gender: voice.Gender || '',
  };
}

/** 上游清单 → 中文音色数组（优先 zh-CN，其次粤语/台湾）。 */
function pickChinese(voices) {
  const list = Array.isArray(voices) ? voices : [];
  const chinese = list.filter(function (voice) {
    const locale = String(voice.Locale || voice.locale || '');
    const id = String(voice.id || voice.ShortName || '');
    return locale.indexOf('zh') === 0 || id.indexOf('zh-') === 0;
  });
  return (chinese.length ? chinese : list).map(toVoice);
}

/** 读请求体（带上限）。 */
function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

/** 写 JSON 响应。 */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/**
 * POST /speak：文本进，mp3 出。
 * 上游偶发 429（短时间内连续合成），退避重试几次再失败才报错。
 */
async function speak(text, voice, rate) {
  const EdgeTTS = loadEdgeTts();
  const tts = new EdgeTTS();
  const run = function () {
    return tts.generate(text, voice, { rate: Number.isFinite(rate) ? rate : 8, timeout: 25000 });
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const message = String((error && error.message) || error);
      const throttled = message.indexOf('429') !== -1 || message.indexOf('Too many') !== -1;
      if (!throttled || attempt >= RETRY_DELAYS_MS.length) throw error;
      await new Promise(function (resolve) { setTimeout(resolve, RETRY_DELAYS_MS[attempt]); });
    }
  }
}

/**
 * 取宿主的 speechToText 服务（语音输入插件提供，可能未启用）。
 * @param ctx - 宿主上下文。
 * @returns 服务实例或 null。
 */
function speechService(ctx) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get('speechToText') || null;
    return (ctx && ctx.speechToText) || null;
  } catch (error) {
    return null;
  }
}

/** 取准备阶段字符串（没准备信息时返回空串）。 */
function phaseOf(provider) {
  if (!provider) return '';
  if (provider.preparation && provider.preparation.phase) return provider.preparation.phase;
  return provider.phase || '';
}

/** 选中的 provider（selection → providers[0]）。 */
function chosenProvider(snapshot) {
  const providers = (snapshot && snapshot.providers) || [];
  const selection = snapshot && snapshot.selection;
  const wanted = selection && (selection.providerId || selection.id);
  return providers.filter(function (p) { return p.id === wanted; })[0] || providers[0] || null;
}

/**
 * 把 16k 单声道 PCM16 裸数据包成 canonical WAV。
 * speechToText 对 WAV 头要求极严（长度、偏移、偶数字节都要对），这里按规范逐字节写。
 * @param pcm - PCM16LE 裸数据。
 * @returns {Buffer} 完整 WAV 文件。
 */
function pcmToWav(pcm) {
  const dataLength = pcm.length - (pcm.length % 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLength, 40);
  return Buffer.concat([header, pcm.subarray(0, dataLength)]);
}

/** 清掉闲置太久的流式会话。 */
function sweepStreams() {
  const now = Date.now();
  streams.forEach(function (entry, id) {
    if (now - entry.updatedAt > STREAM_TTL_MS) streams.delete(id);
  });
}

/**
 * 走宿主 speechToText 识别一段音频。
 * @param stt - speechToText 服务。
 * @param audio - 完整 canonical WAV。
 * @param language - 语言标记（可空）。
 * @returns {Promise<{text:string, audioSeconds?:number, inferenceSeconds?:number}>} 识别结果。
 * @throws 模型未就绪时抛出带 phase 的错误。
 */
async function transcribeAudio(stt, audio, language) {
  let snapshot = null;
  try { snapshot = stt.snapshot(); } catch (error) { snapshot = null; }
  const provider = chosenProvider(snapshot);
  const phase = phaseOf(provider);
  if (provider && phase && phase !== 'ready' && phase !== 'standby') {
    try { stt.prepare(provider.id); } catch (error) { /* 已在进行中 */ }
    const error = new Error('preparing');
    error.code = 'preparing';
    error.phase = phase;
    error.provider = provider.id;
    throw error;
  }
  const request = { audio: audio, ...(language ? { language: String(language) } : {}) };
  const spec = stt.resolve(request);
  // DSH 的 speechToText.transcribe(spec, signal) 会调用 signal.throwIfAborted()，
  // 不传 signal 会在 Node 侧抛 "Cannot read properties of undefined (reading 'throwIfAborted')"。
  const signal = new AbortController().signal;
  return stt.transcribe(spec, signal);
}

/**
 * 前缀路由处理器。
 * @param ctx - 宿主上下文（拿 speechToText 用）。
 * @param req - IncomingMessage。
 * @param res - ServerResponse。
 */
async function handle(ctx, req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const rest = url.pathname.slice(ROUTE.length).replace(/^\/+/, '');

  // 麦克风自检页：脱离 DSH 界面，单独确认设备与识别服务
  if (rest === 'mictest' && req.method === 'GET') {
    try {
      const html = readFileSync(new URL('./mictest.html', import.meta.url));
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(html);
    } catch (error) {
      sendJson(res, 500, { error: 'mictest-missing', detail: String((error && error.message) || error) });
    }
    return;
  }

  // 语音识别：宿主侧直接走 speechToText 服务，不依赖客户端 Remote 是否挂载
  if (rest === 'asr' && req.method === 'GET') {
    const stt = speechService(ctx);
    if (!stt) return sendJson(res, 503, { error: 'no-speech-to-text', detail: '宿主没有 speechToText 服务（语音输入插件未启用）' });
    try {
      const snapshot = stt.snapshot();
      const providers = (snapshot.providers || []).map(function (p) {
        return { id: p.id, name: p.name, languages: p.languages, phase: phaseOf(p) };
      });
      return sendJson(res, 200, { providers: providers, selection: snapshot.selection || null });
    } catch (error) {
      return sendJson(res, 500, { error: 'asr-failed', detail: String((error && error.message) || error) });
    }
  }

  if (rest === 'transcribe' && req.method === 'POST') {
    const stt = speechService(ctx);
    if (!stt) return sendJson(res, 503, { error: 'no-speech-to-text', detail: '宿主没有 speechToText 服务（语音输入插件未启用）' });
    let payload = null;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch (error) {
      return sendJson(res, 400, { error: 'bad-json' });
    }
    const encoded = String((payload && payload.audioBase64) || '');
    if (!encoded) return sendJson(res, 400, { error: 'no-audio' });
    let audio = null;
    try {
      audio = Buffer.from(encoded, 'base64');
    } catch (error) {
      return sendJson(res, 400, { error: 'bad-base64' });
    }
    if (!audio || audio.length === 0) return sendJson(res, 400, { error: 'empty-audio' });

    try {
      const transcript = await transcribeAudio(stt, audio, payload.language);
      return sendJson(res, 200, {
        text: transcript.text,
        audioSeconds: transcript.audioSeconds,
        inferenceSeconds: transcript.inferenceSeconds,
      });
    } catch (error) {
      if (error && error.code === 'preparing') {
        return sendJson(res, 409, { error: 'preparing', provider: error.provider, phase: error.phase });
      }
      return sendJson(res, 502, { error: 'transcribe-failed', detail: String((error && error.message) || error) });
    }
  }

  // 流式识别：客户端边说边推 PCM 片段，宿主缓存后整段重识别并回增量文本
  if (rest === 'stream' && req.method === 'POST') {
    const stt = speechService(ctx);
    if (!stt) return sendJson(res, 503, { error: 'no-speech-to-text', detail: '宿主没有 speechToText 服务（语音输入插件未启用）' });
    let payload = null;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch (error) {
      return sendJson(res, 400, { error: 'bad-json' });
    }
    const sessionId = String((payload && payload.session) || '');
    if (!sessionId) return sendJson(res, 400, { error: 'no-session' });
    sweepStreams();
    let entry = streams.get(sessionId);
    if (!entry) {
      entry = { pcm: Buffer.alloc(0), updatedAt: Date.now(), language: payload.language || '' };
      streams.set(sessionId, entry);
    }
    entry.updatedAt = Date.now();
    if (payload.language) entry.language = String(payload.language);
    const chunk = payload.pcmBase64 ? Buffer.from(String(payload.pcmBase64), 'base64') : null;
    if (chunk && chunk.length) entry.pcm = Buffer.concat([entry.pcm, chunk]);
    const maxBytes = STREAM_MAX_SECONDS * 32000;
    if (entry.pcm.length > maxBytes) entry.pcm = entry.pcm.subarray(entry.pcm.length - maxBytes);

    const final = Boolean(payload.final);
    const seconds = entry.pcm.length / 32000;
    // 太短的片段不识别：既没意义也浪费一次推理
    if (seconds < 0.3) {
      if (final) streams.delete(sessionId);
      return sendJson(res, 200, { text: '', final: final, audioSeconds: seconds });
    }
    try {
      const transcript = await transcribeAudio(stt, pcmToWav(entry.pcm), entry.language);
      const text = String(transcript.text || '').trim();
      const result = {
        text: text,
        final: final,
        audioSeconds: transcript.audioSeconds,
        inferenceSeconds: transcript.inferenceSeconds,
      };
      if (final) streams.delete(sessionId);
      return sendJson(res, 200, result);
    } catch (error) {
      if (error && error.code === 'preparing') {
        return sendJson(res, 409, { error: 'preparing', provider: error.provider, phase: error.phase });
      }
      return sendJson(res, 502, { error: 'transcribe-failed', detail: String((error && error.message) || error) });
    }
  }

  if (rest === 'stream' && req.method === 'DELETE') {
    const sessionId = url.searchParams.get('session') || '';
    if (sessionId) streams.delete(sessionId);
    return sendJson(res, 200, { ok: true });
  }

  if (rest === 'voices' && req.method === 'GET') {
    try {
      const EdgeTTS = loadEdgeTts();
      const voices = await new EdgeTTS().getVoices();
      const picked = pickChinese(voices);
      sendJson(res, 200, { voices: picked.length ? picked : FALLBACK_VOICES, source: 'edge' });
    } catch (error) {
      sendJson(res, 200, { voices: FALLBACK_VOICES, source: 'fallback', warning: String((error && error.message) || error) });
    }
    return;
  }

  if (rest === 'speak' && req.method === 'POST') {
    let payload = null;
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch (error) {
      sendJson(res, 400, { error: 'bad-json' });
      return;
    }
    const text = String((payload && payload.text) || '').trim();
    if (!text) {
      sendJson(res, 400, { error: 'empty-text' });
      return;
    }
    if (text.length > MAX_CHARS) {
      sendJson(res, 413, { error: 'text-too-long', max: MAX_CHARS });
      return;
    }
    const voice = String((payload && payload.voice) || 'zh-CN-XiaoyiNeural');
    const rate = Number(payload && payload.rate);
    try {
      const result = await speak(text, voice, rate);
      const bytes = result && result.audio ? Buffer.from(result.audio) : null;
      if (!bytes || bytes.length === 0) {
        sendJson(res, 502, { error: 'no-audio' });
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(bytes.length), 'cache-control': 'no-store' });
      res.end(bytes);
    } catch (error) {
      sendJson(res, 502, { error: 'synth-failed', detail: String((error && error.message) || error) });
    }
    return;
  }

  sendJson(res, 404, { error: 'not-found', path: url.pathname });
}

/** 插件名（DSH 配置树里显示用）。 */
export const name = 'speech-loop';

/** 只依赖 webServer：路由随插件卸载自动摘除。 */
export const inject = ['webServer'];

/**
 * 挂上合成与识别路由。
 * @param ctx - 宿主上下文。
 */
export function apply(ctx) {
  ctx.effect(function () {
    return ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: function (req, res) { return handle(ctx, req, res); },
    });
  }, 'dsh-speech-loop: edge-tts + speech-to-text routes');
}
