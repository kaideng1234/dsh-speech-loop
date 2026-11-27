// Realtime voice conversation mode for the DSH Web Client.
// Continuous microphone capture -> energy VAD -> WAV -> speech Remote -> composer submit
// -> streamed assistant text -> sentence queue -> speech synthesis, with barge-in.
window.__ModuleLoader__.load({
  id: 'dsh-speech-loop',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useRef, useEffect, useCallback } = React;
    // 音色菜单要挂在 body 上（dock 在输入卡片内，绝对定位会被裁掉）；取不到就退回内联定位。
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch (error) { ReactDOM = null; }

    // ---------------------------------------------------------------- audio utils

    function encodeWav(samples, sampleRate) {
      const rate = sampleRate || 16000;
      const bytes = new Uint8Array(44 + samples.length * 2);
      const view = new DataView(bytes.buffer);
      const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data');
      view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i++) {
        const v = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    function toBase64(bytes) {
      let text = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      return btoa(text);
    }

    /** 把若干 Float32 片段拼成一条连续数组（流式收音用）。 */
    function concatFloat(chunks) {
      let total = 0;
      for (let i = 0; i < chunks.length; i += 1) total += chunks[i].length;
      const out = new Float32Array(total);
      let at = 0;
      for (let i = 0; i < chunks.length; i += 1) { out.set(chunks[i], at); at += chunks[i].length; }
      return out;
    }

    /** 线性插值重采样到 16k（宿主只认 16k 单声道 PCM16）。 */
    function resampleTo16k(samples, rate) {
      if (!rate || rate === 16000) return samples;
      const ratio = rate / 16000;
      const length = Math.max(1, Math.floor(samples.length / ratio));
      const out = new Float32Array(length);
      for (let i = 0; i < length; i += 1) {
        const pos = i * ratio;
        const left = Math.floor(pos);
        const right = Math.min(samples.length - 1, left + 1);
        const weight = pos - left;
        out[i] = samples[left] * (1 - weight) + samples[right] * weight;
      }
      return out;
    }

    /** Float32 [-1,1] → PCM16LE 字节（流式上传的载荷）。 */
    function pcm16Bytes(samples) {
      const bytes = new Uint8Array(samples.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < samples.length; i += 1) {
        const v = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    function stripForSpeech(raw) {
      if (!raw) return '';
      return raw
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/[*_#>~|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s,，。.、;；:：]+/, '')
        .trim();
    }

    const SENTENCE_END = /[。！？!?…；;]/;
    const letters = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');

    // ---------------------------------------------------------------- input device picking

    // 虚拟声卡（Sharing-Media / ToDesk / Steam 串流等）常常只吐静音，
    // 默认设备一旦落到它们身上，电平恒 0、录到的是 16 秒空气。
    const VIRTUAL_INPUT = /Sharing-Media|ToDesk|Virtual|虚拟|Steam|Cable|Voicemeeter|Loopback|混音|Stereo Mix/i;
    const REAL_INPUT = /本机麦克风|英特尔|Intel|Realtek|阵列|Array|Microphone/i;

    function scoreInput(device) {
      const label = device && device.label ? device.label : '';
      let value = 0;
      if (label) value += 1;
      if (VIRTUAL_INPUT.test(label)) value -= 5;
      if (REAL_INPUT.test(label)) value += 3;
      return value;
    }

    async function pickInputDevice(navigatorRef, stream) {
      const devices = navigatorRef.mediaDevices;
      if (!devices || !devices.enumerateDevices) return null;
      let inputs = [];
      try {
        inputs = (await devices.enumerateDevices()).filter(function (device) {
          return device && device.kind === 'audioinput';
        });
      } catch (error) {
        return null;
      }
      if (inputs.length === 0) return null;
      const track = stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
      const currentLabel = track && track.label ? track.label : '';
      const current = inputs.find(function (device) { return device.label === currentLabel; });
      let best = null;
      inputs.forEach(function (device) {
        const score = scoreInput(device);
        if (!best || score > best.score) best = { deviceId: device.deviceId, label: device.label, score };
      });
      if (!best) return null;
      if (current && scoreInput(current) >= best.score) return current;
      return best;
    }

    // ---------------------------------------------------------------- capture engine

    class VoiceSession {
      constructor(options) {
        this.options = options;
        this.stream = null;
        this.context = null;
        this.analyser = null;
        this.source = null;
        this.processor = null;
        this.samples = new Float32Array(1024);
        this.timer = null;
        this.state = 'idle';
        this.manual = false;
        this.peak = 0;
        this.lastLevel = 0;
        this.speechTicks = 0;
        this.loudTicks = 0;
        this.lastVoiceAt = 0;
        this.utteranceStartAt = 0;
        this.disposed = false;
        this.startThreshold = 0.012;
        this.endThreshold = 0.008;
        // 流式收音缓冲：当前这一句的 Float32 片段
        this.pcm = [];
        this.uploadTimer = null;
        this.sessionId = '';
        this.interim = '';
        this.busy = false;
        this.finished = false;
      }

      /** 手动模式：按下开始录，再按结束（不靠 VAD 断句，用来排查「说不出话」）。 */
      async forceStart() {
        if (this.state !== 'idle') return false;
        if (!this.stream) await this.start();
        if (!this.stream) return false;
        this.manual = true;
        this.lastVoiceAt = Date.now();
        this.begin();
        return true;
      }

      forceStop() {
        if (this.state !== 'recording') return false;
        this.manual = false;
        this.finish();
        return true;
      }

      /** 诊断信息：电平、峰值、状态（UI 上直接显示，便于调阈值）。 */
      stats() {
        return { level: this.lastLevel, peak: this.peak, state: this.state, threshold: this.startThreshold };
      }

      async start() {
        if (this.stream) return;
        const devices = navigator.mediaDevices;
        if (!devices || !devices.getUserMedia) throw new Error('浏览器不支持麦克风');
        const trace = this.options.onTrace || function () {};
        const audioOptions = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
        let stream = await devices.getUserMedia({ audio: audioOptions, video: false });
        let deviceLabel = '';
        let deviceId = '';
        try {
          const current = stream.getAudioTracks()[0];
          deviceLabel = current && current.label ? current.label : '';
          const preferred = await pickInputDevice(navigator, stream);
          if (preferred && preferred.label && preferred.label !== deviceLabel) {
            trace('换成真实麦克风：' + preferred.label);
            stream.getTracks().forEach(function (t) { t.stop(); });
            stream = await devices.getUserMedia({
              audio: { deviceId: { exact: preferred.deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
              video: false,
            });
            const track = stream.getAudioTracks()[0];
            deviceLabel = track && track.label ? track.label : preferred.label;
          }
          deviceId = preferred && preferred.deviceId ? preferred.deviceId : '';
        } catch (error) {
          trace('设备选择失败，继续用默认：' + (error && error.message ? error.message : String(error)));
        }
        this.deviceLabel = deviceLabel;
        this.deviceId = deviceId;
        if (this.disposed) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        this.stream = stream;
        trace('麦克风：' + (deviceLabel || '(无标签)'));

        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        // 尽量让浏览器直接给 16k：省一次重采样，也避免采样率差异导致的音调偏移
        try {
          this.context = new AudioCtor({ sampleRate: 16000 });
        } catch (error) {
          this.context = new AudioCtor();
        }
        if (this.context.state === 'suspended' && this.context.resume) {
          try { await this.context.resume(); } catch (error) { /* 稍后由用户操作触发 */ }
        }
        this.sampleRate = this.context.sampleRate || 48000;
        this.ring = [];
        this.analyser = this.context.createAnalyser();
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.5;
        this.source = this.context.createMediaStreamSource(stream);
        this.source.connect(this.analyser);
        // ScriptProcessor 虽然被标记弃用，但它是唯一能拿到原始 PCM 的稳定途径；
        // 接到 0 增益节点上再进 destination，避免把麦克风原声播回扬声器。
        this.processor = this.context.createScriptProcessor(4096, 1, 1);
        const mute = this.context.createGain();
        mute.gain.value = 0;
        this.source.connect(this.processor);
        this.processor.connect(mute);
        mute.connect(this.context.destination);
        this.processor.onaudioprocess = (event) => {
          if (this.disposed) return;
          const data = event.inputBuffer.getChannelData(0);
          // 环形缓冲：无论是否在录音都滚动保留最近 1.5 秒，
          // 这样「开口打断」时不会把第一个字吞掉。
          this.pushRing(data);
          if (this.state !== 'recording') return;
          this.pcm.push(new Float32Array(data));
        };

        stream.getAudioTracks().forEach((track) => {
          track.addEventListener('ended', () => { this.options.onError('麦克风断开'); });
        });
        this.timer = setInterval(() => this.tick(), 60);
        setTimeout(() => {
          if (this.disposed || this.state !== 'idle') return;
          if (this.peak < 0.001) {
            trace('这台设备一直没声音（' + (deviceLabel || '默认') + '），可能是虚拟声卡，去 Windows 声音设置换输入设备');
          }
        }, 3500);
      }

      /** 环形缓冲：保留最近 1.5 秒音频，用于打断时抢救第一个字。 */
      pushRing(data) {
        const rate = this.sampleRate || 48000;
        const limit = Math.max(1, Math.round(rate * 1.5));
        this.ring.push(new Float32Array(data));
        let total = 0;
        for (let index = 0; index < this.ring.length; index += 1) total += this.ring[index].length;
        while (this.ring.length > 1 && total - this.ring[0].length >= limit) {
          total -= this.ring[0].length;
          this.ring.shift();
        }
      }

      level() {
        if (!this.analyser) return 0;
        this.analyser.getFloatTimeDomainData(this.samples);
        let sum = 0;
        for (let i = 0; i < this.samples.length; i += 1) sum += this.samples[i] * this.samples[i];
        return Math.sqrt(sum / this.samples.length);
      }

      tick() {
        if (this.disposed) return;
        const level = this.level();
        this.lastLevel = level;
        if (level > this.peak) this.peak = level;
        this.options.onLevel(level);
        const speaking = this.options.isSpeaking();
        const now = Date.now();
        const canBarge = this.options.bargeIn ? this.options.bargeIn() : true;
        if (speaking && canBarge && level > 0.08) {
          this.loudTicks += 1;
          if (this.loudTicks >= 3) { this.loudTicks = 0; this.options.onBargeIn(); }
        } else if (level < 0.05) {
          this.loudTicks = 0;
        }
        if (this.state === 'idle') {
          const auto = this.options.autoListen ? this.options.autoListen() : true;
          if (!auto) return;
          if (level > this.startThreshold) {
            this.speechTicks += 1;
            if (this.speechTicks >= 2) { this.speechTicks = 0; this.lastVoiceAt = now; this.begin(); }
          } else {
            this.speechTicks = 0;
          }
          return;
        }
        if (this.state !== 'recording') return;
        if (this.manual) return;
        if (level > this.endThreshold) this.lastVoiceAt = now;
        const silentFor = now - this.lastVoiceAt;
        const duration = now - this.utteranceStartAt;
        if (duration > 25000 || (silentFor > 800 && duration > 500)) this.finish();
      }

      /** 一句开始：开新 session、清空缓冲、每 700ms 推一段增量识别。 */
      begin() {
        if (!this.stream || !this.processor) {
          this.options.onError('没有可用的麦克风收音通道');
          return;
        }
        const trace = this.options.onTrace || function () {};
        this.sessionId = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        // 打断进来时把环形缓冲里最近 1.5 秒补到句首，避免吞掉第一个字
        this.pcm = this.ring && this.ring.length ? this.ring.slice() : [];
        this.interim = '';
        this.finished = false;
        this.busy = false;
        this.state = 'recording';
        this.utteranceStartAt = Date.now();
        this.options.onState('recording');
        trace('开始说 · 采样率 ' + this.sampleRate + ' · session ' + this.sessionId);
        if (this.uploadTimer) clearInterval(this.uploadTimer);
        this.uploadTimer = setInterval(() => { void this.pushPartial(); }, 700);
      }

      /** 累积到现在的音频（16k PCM16 base64）。 */
      takePcm() {
        const merged = concatFloat(this.pcm);
        this.pcm = [];
        if (merged.length === 0) return null;
        const resampled = resampleTo16k(merged, this.sampleRate);
        return toBase64(pcm16Bytes(resampled));
      }

      /** 均方根音量：用来判断这一段是不是「几乎没声音」。 */
      rmsOf(samples) {
        if (!samples || samples.length === 0) return 0;
        let sum = 0;
        for (let index = 0; index < samples.length; index += 1) {
          sum += samples[index] * samples[index];
        }
        return Math.sqrt(sum / samples.length);
      }

      /** 增量识别：只回显「正在说的这句话」，不落草稿、不发送。 */
      async pushPartial() {
        if (this.state !== 'recording' || this.busy || this.pcm.length === 0) return;
        const merged = concatFloat(this.pcm);
        this.pcm = [];
        if (merged.length === 0) return;
        const resampled = resampleTo16k(merged, this.sampleRate);
        const rms = this.rmsOf(resampled);
        if (this.options.onRms) this.options.onRms(rms);
        const gate = this.options.gate ? this.options.gate() : 0;
        // 音量门槛：安静的片段直接丢掉，不上传、不参与识别（挡环境音与音乐尾巴）
        if (gate > 0 && rms < gate) return;
        const chunk = toBase64(pcm16Bytes(resampled));
        if (!chunk) return;
        this.busy = true;
        try {
          await this.postStream(chunk, false);
        } catch (error) {
          /* 增量失败不打断整句，等 final 再报错 */
        } finally {
          this.busy = false;
        }
      }

      /**
       * 请求宿主流式识别。
       * @param chunk - PCM16 base64 片段（可空）。
       * @param final - 是否收尾。
       * @returns 识别文本。
       */
      async postStream(chunk, final) {
        const body = { session: this.sessionId, language: 'zh', final: final };
        if (chunk) body.pcmBase64 = chunk;
        const response = await fetch(OWN_STREAM_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const payload = await response.json().catch(function () { return null; });
        if (response.status === 503) {
          const error = new Error('没有语音识别服务');
          error.code = 'no-service';
          throw error;
        }
        if (response.status === 409) {
          const error = new Error('preparing');
          error.code = 'preparing';
          error.phase = payload && payload.phase;
          throw error;
        }
        if (!response.ok || !payload) {
          const error = new Error((payload && (payload.detail || payload.error)) || ('HTTP ' + response.status));
          throw error;
        }
        const text = String(payload.text || '').trim();
        if (!final) {
          this.interim = text;
          if (this.options.onInterim) this.options.onInterim(text);
        }
        return text;
      }

      /** 一句结束：把剩下的音频一起 final 掉，拿最终文本。 */
      finish() {
        if (this.uploadTimer) { clearInterval(this.uploadTimer); this.uploadTimer = null; }
        const trace = this.options.onTrace || function () {};
        const chunk = this.takePcm();
        this.state = 'processing';
        this.options.onState('processing');
        void (async () => {
          try {
            const text = await this.postStream(chunk, true);
            if (this.disposed) return;
            trace('一句 ' + (this.interim || text).length + ' 字 → 定稿 ' + text.length + ' 字');
            this.state = 'idle';
            this.options.onState('idle');
            if (this.options.onFinal) this.options.onFinal(text);
          } catch (error) {
            this.state = 'idle';
            this.options.onState('idle');
            const detail = error && error.message ? error.message : String(error);
            trace('识别失败：' + (error && error.name ? error.name + ' / ' : '') + detail + (error && error.stack ? ' @ ' + String(error.stack).split('\n')[1].trim() : ''));
            if (this.options.onError) {
              this.options.onError(error && error.code === 'preparing'
                ? '语音模型正在准备，稍等几秒再说'
                : '识别失败：' + detail);
            }
          }
        })();
      }

      async stop() {
        this.disposed = true;
        this.state = 'idle';
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.uploadTimer) { clearInterval(this.uploadTimer); this.uploadTimer = null; }
        if (this.sessionId && typeof fetch === 'function') {
          fetch(OWN_STREAM_URL + '?session=' + encodeURIComponent(this.sessionId), { method: 'DELETE' }).catch(function () {});
        }
        if (this.processor) { try { this.processor.disconnect(); } catch (error) { /* ignore */ } this.processor = null; }
        if (this.source) { try { this.source.disconnect(); } catch (error) { /* ignore */ } this.source = null; }
        if (this.stream) { this.stream.getTracks().forEach(function (track) { track.stop(); }); this.stream = null; }
        const ctx = this.context;
        this.context = null;
        this.analyser = null;
        if (ctx && ctx.state !== 'closed') { try { await ctx.close(); } catch (error) { /* ignore */ } }
      }
    }

    // ---------------------------------------------------------------- reply watcher

    /** 从一个 Assistant 行里拼出纯文本块。 */
    function textOfBlocks(blocks) {
      let out = '';
      const list = blocks || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].kind === 'text') out += list[i].text || '';
      }
      return out;
    }

    /**
     * 取「最后一轮用户消息之后」的助手文本。
     * 先读 legacy 兼容投影（旧版本只有它），再读 nodes.values()（新版本真实模型）。
     */
    function selectReplyText(snapshot) {
      if (!snapshot) return '';

      // 一、新模型：ChatConversationViewNode { kind, data: { turn, blocks } }
      // 关键：助手正文可能挂在 assistant-step / turn-process / turn-tail 等不同 kind 上，
      // 所以不按 kind 过滤，改成「最后一条用户消息之后、所有带 text 块的节点」。
      let lastUserTurn = -1;
      const collected = [];
      try {
        const views = snapshot.nodes && typeof snapshot.nodes.values === 'function' ? snapshot.nodes.values() : [];
        for (let i = 0; i < views.length; i++) {
          const view = views[i];
          const data = view && view.data ? view.data : null;
          if (!data || typeof data.turn !== 'number') continue;
          const kind = String(view.kind || '');
          if (/user/.test(kind)) {
            if (data.turn > lastUserTurn) lastUserTurn = data.turn;
            continue;
          }
          const text = textOfBlocks(data.blocks);
          if (text) collected.push({ turn: data.turn, text: text });
        }
        if (collected.length > 0) {
          const from = lastUserTurn >= 0 ? lastUserTurn : collected[collected.length - 1].turn;
          let text = '';
          for (let i = 0; i < collected.length; i++) {
            if (collected[i].turn >= from) text += collected[i].text;
          }
          if (text) return text;
        }
      } catch (error) { /* 继续走 legacy */ }

      // 二、legacy 兼容投影
      const legacy = snapshot.legacy;
      if (!legacy) return '';
      const nodes = legacy.nodes || [];
      let turn = -1;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node && node.kind === 'user' && node.turn > turn) turn = node.turn;
      }
      let text = '';
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!node || node.kind !== 'assistant' || node.turn !== turn) continue;
        text += textOfBlocks(node.blocks);
      }
      const partial = legacy.partial;
      if (partial && partial.turn === turn) text += textOfBlocks(partial.blocks);
      return text;
    }

    /** 诊断：快照里到底有什么，取不到文本时打出来。 */
    function dumpSnapshot(snapshot) {
      try {
        if (!snapshot) return 'snapshot=nil';
        const views = snapshot.nodes && typeof snapshot.nodes.values === 'function' ? snapshot.nodes.values() : [];
        let asst = 0;
        let maxTurn = -1;
        for (let i = 0; i < views.length; i++) {
          const view = views[i];
          const data = view && view.data ? view.data : null;
          if (!data) continue;
          if (/assistant/.test(String(view.kind || ''))) {
            asst += 1;
            if (typeof data.turn === 'number' && data.turn > maxTurn) maxTurn = data.turn;
          }
        }
        const tail = [];
        for (let i = Math.max(0, views.length - 4); i < views.length; i++) {
          const view = views[i] || {};
          const data = view.data || {};
          const blocks = Array.isArray(data.blocks) ? '[' + data.blocks.map(function (b) { return b && b.kind; }).join(',') + ']' : '-';
          tail.push(String(view.kind || '?') + '@' + data.turn + blocks);
        }
        return 'n=' + views.length + ' asst=' + asst + ' maxTurn=' + maxTurn + ' ' + tail.join(' ');
      } catch (error) {
        return 'dump失败：' + (error && error.message ? error.message : String(error));
      }
    }

    function replyPayload(snapshot) {
      const text = selectReplyText(snapshot);
      if (text) return text;
      return '\u0000' + dumpSnapshot(snapshot);
    }

    function ReplyWatcher(props) {
      const payload = props.useChat(replyPayload);
      useEffect(() => {
        if (typeof payload === 'string' && payload.charCodeAt(0) === 0) {
          if (props.onDump) props.onDump(payload.slice(1));
          props.onText('');
          return;
        }
        props.onText(payload || '');
      }, [payload]);
      return null;
    }

    /** 诊断：把快照的真实形状打印出来，用来确定回复文本该从哪取。 */
    function describeSnapshot(snapshot) {
      try {
        if (!snapshot) return 'snapshot=nil';
        const legacy = snapshot.legacy;
        const nodes = legacy && legacy.nodes ? legacy.nodes.length : 'nil';
        const timeline = snapshot.timeline;
        const turnOrder = timeline && timeline.turnOrder ? timeline.turnOrder.length : 'nil';
        let values = 'nil';
        try { values = snapshot.nodes && snapshot.nodes.values ? snapshot.nodes.values().length : 'nil'; } catch (error) { values = 'err'; }
        const kinds = [];
        try {
          (snapshot.nodes.values() || []).forEach(function (view) {
            if (kinds.length < 6) kinds.push(String(view && (view.kind || view.nodeKind || view.type)));
          });
        } catch (error) { /* ignore */ }
        return 'keys=' + Object.keys(snapshot).join('/') + ' legacy.nodes=' + nodes + ' turns=' + turnOrder + ' vals=' + values + ' kinds=' + kinds.join(',');
      } catch (error) {
        return 'shape-err:' + (error && error.message ? error.message : String(error));
      }
    }

    // ---------------------------------------------------------------- speech output

    // 本插件自带宿主合成通道（音色多）；宿主没挂上时退回桌宠路由（只有 4 个音色）。
    const OWN_SPEAK_URL = '/dsh-speech-loop/speak';
    const OWN_ASR_URL = '/dsh-speech-loop/transcribe';
    const OWN_STREAM_URL = '/dsh-speech-loop/stream';
    const OWN_VOICES_URL = '/dsh-speech-loop/voices';
    // 可选兜底：本机若同时装了 dsh-pet，可借用它的合成通道。公开发行版默认留空。
    const PET_SPEAK_URL = '';
    const PET_VOICES_URL = '';
    /** null = 还没试过；false = 自己的路由不可用，直接用桌宠。 */
    let ownRouteOk = null;
    /** null = 还没试过；false = 宿主识别路由不可用，退回客户端 remote.speech。 */
    let asrRouteOk = null;
    const SPEAK_MAX_CHARS = 480;

    /** 带超时的 fetch：请求挂住时也要报错，不然界面表现为「什么都没发生」。 */
    function timedFetch(url, options, ms) {
      const limit = typeof ms === 'number' ? ms : 12000;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = setTimeout(function () { if (controller) controller.abort(); }, limit);
      const init = Object.assign({}, options || {});
      if (controller) init.signal = controller.signal;
      return fetch(url, init).then(function (response) {
        clearTimeout(timer);
        return response;
      }, function (error) {
        clearTimeout(timer);
        const reason = error && error.name === 'AbortError' ? '请求超时 ' + limit + 'ms' : (error && error.message ? error.message : String(error));
        throw new Error(reason);
      });
    }

    function chunkForSpeak(text) {
      const whole = String(text || '').trim();
      if (whole.length <= SPEAK_MAX_CHARS) return whole ? [whole] : [];
      const parts = whole.split(/(?<=[。！？!?…；;\n])/);
      const out = [];
      let buffer = '';
      parts.forEach(function (part) {
        const piece = part.trim();
        if (!piece) return;
        if (buffer && buffer.length + piece.length > SPEAK_MAX_CHARS) { out.push(buffer); buffer = ''; }
        if (piece.length > SPEAK_MAX_CHARS) {
          for (let i = 0; i < piece.length; i += SPEAK_MAX_CHARS) out.push(piece.slice(i, i + SPEAK_MAX_CHARS));
        } else {
          buffer += piece;
        }
      });
      if (buffer) out.push(buffer);
      return out;
    }

    const VOICE_KEY = 'dsh-speech-loop.voice';
    const RATE_KEY = 'dsh-speech-loop.rate';
    /** 可选语速档（百分数，正数=更快）。默认比原速快一些，听起来更自然。 */
    const RATE_STEPS = [8, 18, 30, 45];

    function loadRate() {
      let saved = 0;
      try { saved = Number(window.localStorage.getItem(RATE_KEY) || 0); } catch (error) { /* ignore */ }
      return RATE_STEPS.indexOf(saved) >= 0 ? saved : 18;
    }

    function createSpeaker(onState, onFailure, onInfo) {
      const info = onInfo || function () {};
      const queue = [];
      let busy = false;
      let audio = null;
      let audioCtx = null;
      let activeSource = null;
      let token = 0;

      /** 复用同一个 AudioContext；被自动播放策略挂起时尝试恢复。 */
      function ensureAudioContext() {
        try {
          const Ctor = window.AudioContext || window.webkitAudioContext;
          if (!Ctor) return null;
          if (!audioCtx) audioCtx = new Ctor();
          if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume().catch(function () {});
          return audioCtx;
        } catch (error) {
          return null;
        }
      }
      let voiceId = '';
      let rateValue = loadRate();
      let voices = [];
      let voicesRequest = null;

      function labelOf(voice) { return voice ? voice.name + (voice.tag ? ' · ' + voice.tag : '') : ''; }

      /** 桌宠音色清单（旧通道）：providers[].voices[] 形状。 */
      function petVoices() {
        if (!PET_VOICES_URL) return Promise.resolve([]);
        return fetch(PET_VOICES_URL, { cache: 'no-store' })
          .then(function (response) { return response.ok ? response.json() : null; })
          .then(function (data) {
            const providers = data && data.providers ? data.providers : [];
            const all = [];
            providers.forEach(function (provider) {
              (provider.voices || []).forEach(function (v) { all.push(v); });
            });
            return all;
          });
      }

      function applyVoices(list) {
        voices = list.filter(function (v) { return v && v.id; });
        let saved = '';
        try { saved = window.localStorage.getItem(VOICE_KEY) || ''; } catch (error) { /* ignore */ }
        const remembered = voices.filter(function (v) { return v.id === saved; })[0];
        const preferred = voices.filter(function (v) { return /Xiaoyi|晓伊/.test(String(v.id) + String(v.name)); })[0];
        voiceId = (remembered || preferred || voices[0] || { id: '' }).id;
      }

      function ensureVoices() {
        if (voicesRequest) return voicesRequest;
        voicesRequest = timedFetch(OWN_VOICES_URL, { cache: 'no-store' }, 8000)
          .then(function (response) {
            if (!response.ok) throw new Error('voices ' + response.status);
            return response.json();
          })
          .then(function (data) {
            const list = (data && data.voices) || [];
            if (list.length === 0) throw new Error('no voices');
            ownRouteOk = true;
            applyVoices(list);
            info('音色 ' + voices.length + ' 个（自有通道）');
          })
          .catch(function (error) {
            // 宿主路由没挂上（插件宿主半边未加载）→ 退回桌宠的 4 个音色
            info('自有音色失败：' + (error && error.message ? error.message : String(error)));
            ownRouteOk = false;
            return petVoices().then(applyVoices, function () { voices = []; });
          });
        return voicesRequest;
      }

      function currentVoice() {
        return voices.filter(function (v) { return v.id === voiceId; })[0] || null;
      }

      function cycleVoice() {
        if (voices.length === 0) return null;
        const index = voices.findIndex(function (v) { return v.id === voiceId; });
        voiceId = voices[(index + 1) % voices.length].id;
        try { window.localStorage.setItem(VOICE_KEY, voiceId); } catch (error) { /* ignore */ }
        return currentVoice();
      }

      /** 通道诊断：最后一句实际走的通道，用于把失败原因说清楚。 */
      let lastChannel = '';

      /** 读失败响应体，让报错能直接看出宿主说了什么。 */
      function failureDetail(label, response) {
        return response.text().then(function (body) {
          return new Error(label + ' ' + response.status + (body ? '：' + String(body).slice(0, 160) : ''));
        }, function () {
          return new Error(label + ' ' + response.status);
        });
      }

      /** 请求一段 mp3：先走本插件宿主路由，不可用时退回桌宠。 */
      function requestSpeech(text) {
        const body = JSON.stringify({ text: text, ...(voiceId ? { voice: voiceId } : {}) });
        const own = function () {
          return timedFetch(OWN_SPEAK_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: text, rate: rateValue, ...(voiceId ? { voice: voiceId } : {}) }),
          }).then(function (response) {
            if (!response.ok) return failureDetail('自有通道', response).then(function (error) { throw error; });
            lastChannel = '自有 edge';
            return response.blob();
          });
        };
        const pet = function () {
          if (!PET_SPEAK_URL) return Promise.reject(new Error('未配置兜底合成通道'));
          return timedFetch(PET_SPEAK_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: body,
          }).then(function (response) {
            if (!response.ok) return failureDetail('桌宠通道', response).then(function (error) { throw error; });
            lastChannel = '桌宠';
            return response.blob();
          });
        };
        if (ownRouteOk === false && !PET_SPEAK_URL) {
          return own();
        }
        if (ownRouteOk === false) return pet();
        return own().catch(function (error) {
          ownRouteOk = false;
          console.warn('[speech-loop] own route failed, falling back to pet:', error && error.message);
          return pet().catch(function (petError) {
            throw new Error(String(error && error.message) + ' / ' + String(petError && petError.message));
          });
        });
      }

      // 预取：当前这句在播时，后台先把下一句合成好，句间就不用再等一次往返。
      let prefetchText = '';
      let prefetchPromise = null;
      /** 流式回复里刚到的句子先攒一会儿，合成成整段再播，减少句间接缝。 */
      let pendingSpeech = '';
      let flushTimer = null;

      function synthesize(text) {
        const mine = token;
        return ensureVoices()
          .then(function () { return requestSpeech(text); })
          .then(function (blob) { return { mine: mine, blob: blob, text: text }; });
      }

      function startPlayback(item) {
        return new Promise(function (resolve) {
          if (item.mine !== token) { resolve(); return; }
          const blob = item.blob;
          // 直接用 <audio> 播放（这一版是可用的），失败时再把原因报出来。
          // 2) 兜底：老式 <audio>
          playWithElement(blob, resolve, item);
        });
      }

      function playWithElement(blob, resolve, item) {
        const url = URL.createObjectURL(blob);
        const element = new Audio(url);
        audio = element;
        function finish() {
          try { URL.revokeObjectURL(url); } catch (error) { /* ignore */ }
          if (audio === element) audio = null;
          resolve();
        }
        element.onended = finish;
        element.onerror = function () {
          const code = element.error ? element.error.code : '?';
          const msg = element.error && element.error.message ? element.error.message : '';
          if (onFailure) onFailure('音频错误 code=' + code + ' ' + msg + ' · ' + blob.size + 'B ' + blob.type);
          finish();
        };
        element.play().then(function () { /* 正常播放 */ }, function (error) {
          if (onFailure) onFailure('播放失败：' + (error && error.message ? error.message : String(error)));
          finish();
        });
        if (item && item.mine !== token) finish();
      }

      /** 下一句提前合成；失败时清掉，让 pump 那时再试一次。 */
      function peekNext() {
        const next = queue[0];
        if (!next) { prefetchText = ''; prefetchPromise = null; return; }
        if (prefetchText === next && prefetchPromise) return;
        prefetchText = next;
        prefetchPromise = synthesize(next).catch(function () { prefetchText = ''; prefetchPromise = null; return null; });
      }

      function play(text) {
        const ready = prefetchPromise && prefetchText === text ? prefetchPromise : null;
        prefetchText = '';
        prefetchPromise = null;
        return Promise.resolve(ready || synthesize(text))
          .then(function (item) {
            if (!item) return null;
            if (item.mine !== token) return null;
            info('合成 ' + Math.round(item.blob.size / 1024) + 'KB · ' + item.blob.type);
            peekNext();
            return startPlayback(item);
          })
          .catch(function (error) {
            // 合成失败：这一句跳过，但把原因说出来（否则表现为「声音没变」）
            if (onFailure) onFailure('朗读失败：' + (error && error.message ? error.message : String(error)));
          });
      }

      function pump() {
        if (busy || queue.length === 0) return;
        busy = true;
        const text = queue.shift();
        onState('speaking');
        play(text).then(function () {
          busy = false;
          if (queue.length === 0) { prefetchText = ''; prefetchPromise = null; onState('listening'); }
          pump();
        });
      }

      return {
        say(text) {
          const chunks = chunkForSpeak(text);
          info('说 ' + String(text || '').length + ' 字 → ' + chunks.length + ' 段');
          if (chunks.length === 0) return;
          ensureVoices();
          // 回复是流式长出来的，一句一句单独合成会在句间留出一次往返的空档。
          // 所以先把新到的句子攒 300ms，再合成成尽量长的一段（上限 SPEAK_MAX_CHARS）。
          pendingSpeech = (pendingSpeech + ' ' + chunks.join(' ')).trim();
          if (pendingSpeech.length > SPEAK_MAX_CHARS) {
            if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
            const merged = pendingSpeech;
            pendingSpeech = '';
            chunkForSpeak(merged).forEach(function (chunk) { queue.push(chunk); });
            pump();
            return;
          }
          if (flushTimer) clearTimeout(flushTimer);
          flushTimer = setTimeout(function () {
            flushTimer = null;
            const merged = pendingSpeech;
            pendingSpeech = '';
            if (!merged) return;
            const pieces = chunkForSpeak(merged);
            info('排队 ' + pieces.length + ' 段 / ' + merged.length + ' 字');
            pieces.forEach(function (chunk) { queue.push(chunk); });
            pump();
          }, 300);
        },
        cancel() {
          queue.length = 0;
          pendingSpeech = '';
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
          token += 1;
          busy = false;
          if (activeSource) {
            try { activeSource.onended = null; activeSource.stop(); } catch (error) { /* ignore */ }
            activeSource = null;
          }
          if (audio) { try { audio.pause(); } catch (error) { /* ignore */ } audio = null; }
        },
        /** 在用户手势里调用：解锁 AudioContext，避免后续自动播放被拦。 */
        unlock() {
          const ctx = ensureAudioContext();
          if (ctx && ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(function () {});
          return ctx ? ctx.state : 'none';
        },
        isSpeaking() { return busy; },
        ensureVoices,
        currentVoice,
        cycleVoice,
        /** 全部可选音色（菜单展示用）。 */
        list() { return voices.slice(); },
        /** 选定某个音色并记住。 */
        select(id) {
          const found = voices.filter(function (v) { return v.id === id; })[0];
          if (!found) return null;
          voiceId = found.id;
          try { window.localStorage.setItem(VOICE_KEY, voiceId); } catch (error) { /* ignore */ }
          return found;
        },
        /** 当前音色在清单里的位置（给按钮显示 3/14 用）。 */
        voicePosition() {
          const index = voices.findIndex(function (v) { return v.id === voiceId; });
          return { index: index < 0 ? 0 : index, total: voices.length };
        },
        describe() {
          ensureVoices();
          const current = currentVoice();
          const where = lastChannel ? ' · 通道：' + lastChannel : '';
          const speed = ' · 语速 +' + rateValue + '%';
          return current ? '朗读：edge-tts · ' + labelOf(current) + speed + where : '朗读：edge-tts 在线音色（音色查询中）' + speed + where;
        },
        getRate() { return rateValue; },
        cycleRate() {
          const index = RATE_STEPS.indexOf(rateValue);
          rateValue = RATE_STEPS[(index + 1) % RATE_STEPS.length];
          try { window.localStorage.setItem(RATE_KEY, String(rateValue)); } catch (error) { /* ignore */ }
          return rateValue;
        },
      };
    }

    // ---------------------------------------------------------------- component

    function buttonStyle(active) {
      return {
        border: '1px solid ' + (active ? 'rgba(224,83,61,0.5)' : 'var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))'),
        background: active ? 'rgba(224,83,61,0.10)' : 'transparent',
        color: 'inherit', borderRadius: 8, padding: '2px 10px', fontSize: 12, cursor: 'pointer',
      };
    }

    function VoiceDock(props) {
      const rt = props.rt || {};
      const [enabled, setEnabled] = useState(false);
      const [phase, setPhase] = useState('idle');
      const [heard, setHeard] = useState('');
      const [replyPreview, setReplyPreview] = useState('');
      const [notice, setNotice] = useState('');
      const [hint, setHint] = useState('');
      // 最近几步的追踪：单行 hint 会被后一条覆盖，问题常发生在中间那一步。
      const [trace, setTrace] = useState([]);
      const pushTrace = useCallback((message) => {
        const text = String(message == null ? '' : message);
        setHint(text);
        setTrace((lines) => lines.concat(text).slice(-8));
      }, []);
      const [voiceName, setVoiceName] = useState('');
      const [rateLabel, setRateLabel] = useState(18);
      const [menuOpen, setMenuOpen] = useState(false);
      const [menuVoices, setMenuVoices] = useState([]);
      const [menuPos, setMenuPos] = useState(null);
      const [level, setLevel] = useState(0);
      // 自动听（VAD）默认关闭：只在你按钮按下时才开麦录音，避免自己开始录、自己断句。
      const [autoListen, setAutoListen] = useState(false);
      const autoListenRef = useRef(false);
      autoListenRef.current = autoListen;
      // 说完自动发送（关掉就只写进草稿，你自己按回车）
      const [autoSend, setAutoSend] = useState(true);
      const autoSendRef = useRef(true);
      autoSendRef.current = autoSend;
      // 开口打断：朗读时你一说话就立刻停，并把这句当成新的一句话。
      const [bargeInOn, setBargeInOn] = useState(true);
      const bargeInRef = useRef(true);
      bargeInRef.current = bargeInOn;
      // 朗读时右下角的字幕浮层
      // 设置面板（工具栏只留必要按钮，其余配置都收进这里）
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [settingsPos, setSettingsPos] = useState(null);
      const settingsButtonRef = useRef(null);
      const settingsPanelRef = useRef(null);
      // 音量门槛：低于这个 RMS 的片段不送识别，挡环境音与音乐
      const [gate, setGate] = useState(0.006);
      const gateRef = useRef(0.006);
      gateRef.current = gate;

      const enabledRef = useRef(false);
      const sessionRef = useRef(null);
      const speakerRef = useRef(null);
      const voiceButtonRef = useRef(null);
      const menuPanelRef = useRef(null);
      const menuAnchorRef = useRef(null);
      const storeRef = useRef({ text: '', cursor: 0, timer: null });
      const inputRef = useRef(props.inputActions);
      inputRef.current = props.inputActions;
      // 输入框的实时状态（draft/phase），用来确认「写入草稿 + Enter」到底走到了哪一步
      const inputState = (props.useInput || function () { return null; })(function (state) { return state; });
      const inputStateRef = useRef(null);
      inputStateRef.current = inputState;

      if (!speakerRef.current) {
        speakerRef.current = createSpeaker((next) => {
          setPhase((current) => (current === 'transcribing' || current === 'sending' || current === 'thinking' ? current : next));
          // 朗读期间把麦克风打开（只做音量监听 + 环形缓冲），这样开口就能打断
          if (next === 'speaking' && bargeInRef.current && sessionRef.current && !sessionRef.current.stream) {
            void sessionRef.current.start();
          }
        }, (message) => { setNotice(message); pushTrace('✗ ' + message); }, (message) => { pushTrace(message); });
      }

      // 挂载时预取音色清单，让按钮直接显示当前音色与序号
      useEffect(() => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        speaker.ensureVoices().then(() => {
          const current = speaker.currentVoice();
          const position = speaker.voicePosition();
          if (current) setVoiceName(current.name + ' ' + (position.index + 1) + '/' + position.total);
          setRateLabel(speaker.getRate());
        }).catch(() => {});
      }, []);

      const pushReply = useCallback((raw) => {
        const store = storeRef.current;
        const text = String(raw || '');
        if (store.text !== text) pushTrace('回复 ' + text.length + ' 字 · on=' + enabledRef.current);
        // 换了新的回复（不再是同一段文本的延续），游标归零
        if (store.text && !text.startsWith(store.text)) store.cursor = 0;
        store.text = text;
        if (!enabledRef.current) { store.cursor = text.length; return; }
        if (text.length > 400) setReplyPreview(text.slice(-200));
        // 按句流式朗读：每出现一句就送一句，句间用预取（peekNext）衔接。
        if (store.timer) clearTimeout(store.timer);
        store.timer = setTimeout(() => {
          if (!enabledRef.current) return;
          const rest = store.text.slice(store.cursor);
          const match = SENTENCE_END.exec(rest);
          if (!match) {
            if (rest.length > 120) {
              store.cursor = store.text.length;
              const spoken = stripForSpeech(rest);
              if (letters(spoken).length >= 2) speakerRef.current.say(spoken);
            }
            return;
          }
          const cut = match.index + match[0].length;
          store.cursor += cut;
          const spoken = stripForSpeech(rest.slice(0, cut));
          if (letters(spoken).length >= 2) speakerRef.current.say(spoken);
          // 后面可能还有整句，递归继续切
          if (store.cursor < store.text.length) pushReply(store.text);
        }, 80);
      }, []);

      /** 把一句话写进输入框并发送（或只写草稿）。 */
      const sendText = useCallback(async (text, submit) => {
        const actions = inputRef.current;
        if (!actions || !actions.submit) { setNotice('输入框不可用'); setPhase('listening'); return; }
        setPhase('sending');
        try {
          // 优先走官方语音输入插件同一条插入路径（insertText + captureInsertion），
          // 它在同样位置已验证可用；setDraft 只作为兜底。
          let written = false;
          try {
            if (actions.captureInsertion && actions.insertText) {
              const span = actions.captureInsertion();
              written = actions.insertText(text, span) === true;
            }
          } catch (error) { written = false; }
          if (!written && actions.setDraft) { actions.setDraft(text); written = true; }
          pushTrace('写入方式 ' + (written ? 'insertText/setDraft' : '失败'));
          if (!submit) {
            setNotice('已写进草稿，按回车发送');
            setPhase('ready');
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
          const before = inputStateRef.current;
          pushTrace('草稿 ' + (before ? before.draft.length : -1) + ' 字 · phase ' + (before ? before.phase : '?'));
          actions.submit();
          await new Promise((resolve) => setTimeout(resolve, 240));
          const after = inputStateRef.current;
          pushTrace('提交后 草稿 ' + (after ? after.draft.length : -1) + ' 字 · phase ' + (after ? after.phase : '?'));
          setPhase('thinking');
        } catch (error) {
          setNotice('发送失败：' + (error && error.message ? error.message : String(error)));
          setPhase('listening');
        }
      }, []);

      /** 流式识别的定稿回调：决定是直接发还是先放草稿。 */
      const handleFinal = useCallback((text) => {
        const clean = String(text || '').trim();
        if (!clean) { setNotice('没听清，再说一次？'); setPhase('listening'); return; }
        setHeard(clean);
        setNotice('');
        void sendText(clean, autoSendRef.current);
      }, [sendText]);

      const stop = useCallback(async () => {
        if (sessionRef.current) {
          const current = sessionRef.current;
          sessionRef.current = null;
          try { await current.stop(); } catch (error) { /* ignore */ }
        }
        if (speakerRef.current) speakerRef.current.cancel();
        const store = storeRef.current;
        if (store.timer) { clearTimeout(store.timer); store.timer = null; }
        store.cursor = store.text.length;
        setLevel(0);
        setPhase('idle');
      }, []);

      /** 任何点击都先解锁一次音频，避免朗读被浏览器自动播放策略拦掉。 */
      const unlockAudio = useCallback(() => {
        const speaker = speakerRef.current;
        if (speaker && speaker.unlock) {
          try { speaker.unlock(); } catch (error) { /* ignore */ }
        }
      }, []);

      const start = useCallback(async () => {
        unlockAudio();
        setNotice('');
        const store = storeRef.current;
        store.cursor = store.text.length;
        // 识别通道：宿主 /transcribe 优先（见 transcribe），remote.speech 只在宿主路由不可用时兜底
        const speech = asrRouteOk === false ? rt.getSpeech() : null;
        if (asrRouteOk === false && (!speech || !speech.transcribe)) {
          setNotice('没有语音识别服务（宿主 /transcribe 与 remote.speech 都不可用）');
        } else if (speech && speech.catalog) {
          try {
            const catalog = await speech.catalog();
            const snapshot = catalog && catalog.ok ? catalog.value : null;
            const providers = snapshot && snapshot.providers ? snapshot.providers : [];
            const selection = snapshot && snapshot.selection;
            const chosen = providers.filter(function (p) { return selection && p.id === (selection.providerId || selection.id); })[0]
              || providers.filter(function (p) { return p.id === (snapshot && snapshot.defaultProvider); })[0]
              || providers[0];
            const phase = chosen && chosen.preparation ? chosen.preparation.phase : (chosen && chosen.phase) || '';
            if (chosen && phase === 'unprepared') {
              setNotice('语音模型未准备，正在准备…');
              if (speech.prepare) { try { await speech.prepare(chosen.id); } catch (error) { /* reported by catalog */ } }
            }
          } catch (error) { /* catalog is best effort */ }
        }
        const session = new VoiceSession({
          onLevel: (value) => setLevel(value),
          onTrace: (message) => pushTrace(message),
          onState: (next) => {
            if (next === 'recording') setPhase('recording');
            else if (next === 'processing') setPhase('transcribing');
            else if (enabledRef.current) setPhase((current) => (current === 'transcribing' ? current : 'ready'));
          },
          onInterim: (text) => { setHeard(text); },
          onFinal: (text) => { handleFinal(text); },
          onBargeIn: () => {
            if (!bargeInRef.current) return;
            if (speakerRef.current) speakerRef.current.cancel();
            pushTrace('开口打断：停止朗读，开始收音');
            const current = sessionRef.current;
            if (current && current.forceStart) { void current.forceStart(); } else { setPhase('listening'); }
          },
          onError: (message) => setNotice(message),
          isSpeaking: () => (speakerRef.current ? speakerRef.current.isSpeaking() : false),
          autoListen: () => autoListenRef.current,
          gate: () => gateRef.current,
          bargeIn: () => bargeInRef.current,
        });
        sessionRef.current = session;
        // 进入语音只准备会话，不碰麦克风；按下「开始说」时才 getUserMedia。
        setPhase('ready');
      }, []);

      useEffect(() => () => { void stop(); }, [stop]);

      /** 按一下开始录，再按一下结束；麦克风只在这一下才打开。 */
      const manualToggle = useCallback(async () => {
        unlockAudio();
        const session = sessionRef.current;
        if (!session) { setNotice('先点「进入语音」'); return; }
        if (session.state === 'recording' && session.forceStop) {
          setNotice('');
          session.forceStop();
          return;
        }
        if (!session.forceStart) { setNotice('当前版本不支持手动录音'); return; }
        setNotice('');
        setPhase('recording');
        let started = false;
        try {
          started = await session.forceStart();
        } catch (error) {
          setNotice('打不开麦克风：' + (error && error.message ? error.message : String(error)));
          setPhase('idle');
          return;
        }
        if (started) return;
        setPhase('idle');
        setNotice('当前状态不能录音（' + (session.state || '?') + '）');
      }, []);

      const sampleVoice = useCallback(() => {
        unlockAudio();
        const speaker = speakerRef.current;
        if (!speaker) return;
        setHint(speaker.describe());
        setNotice('');
        speaker.ensureVoices().then(() => {
          const current = speaker.currentVoice();
          const position = speaker.voicePosition();
          if (current) setVoiceName(current.name + ' ' + (position.index + 1) + '/' + position.total);
        }).catch(() => {});
        speaker.say('你好，我是实时语音模式。现在用中文为你朗读这一句测试，听听声音是否清楚。');
      }, []);

      const cycleRate = useCallback(() => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        const next = speaker.cycleRate();
        setRateLabel(next);
        setHint('语速 +' + next + '%');
        speaker.say('这是加' + next + '个百分点的语速，听听快慢合适吗。');
      }, []);

      // 菜单打开时：点外面、按 Esc 都关掉
      useEffect(() => {
        if (!menuOpen) return undefined;
        const onPointer = (event) => {
          const panel = menuPanelRef.current;
          const button = voiceButtonRef.current;
          const target = event.target;
          if (panel && panel.contains(target)) return;
          if (button && button.contains(target)) return;
          setMenuOpen(false);
        };
        const onKey = (event) => { if (event.key === 'Escape') setMenuOpen(false); };
        document.addEventListener('mousedown', onPointer, true);
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('mousedown', onPointer, true);
          document.removeEventListener('keydown', onKey, true);
        };
      }, [menuOpen]);

      const openMenu = useCallback(() => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        setNotice('');
        speaker.ensureVoices().then(() => {
          const list = speaker.list();
          if (list.length === 0) { setHint('音色列表拿不到，朗读服务可能没启动'); return; }
          const anchor = menuAnchorRef.current || voiceButtonRef.current || settingsButtonRef.current;
          const rect = anchor ? anchor.getBoundingClientRect() : null;
          if (rect) {
            const width = 264;
            const panelHeight = Math.min(348, list.length * 38 + 52);
            const left = Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - width - 8));
            const top = Math.max(8, Math.round(rect.top - panelHeight - 8));
            setMenuPos({ left: left, top: top, width: width, maxHeight: panelHeight });
          }
          setMenuVoices(list);
          setMenuOpen(true);
        }).catch(() => setHint('音色列表拿不到，朗读服务可能没启动'));
      }, []);

      const chooseVoice = useCallback((voice) => {
        setMenuOpen(false);
        const speaker = speakerRef.current;
        if (!speaker || !voice) return;
        const picked = speaker.select(voice.id) || voice;
        const position = speaker.voicePosition();
        setVoiceName(picked.name + ' ' + (position.index + 1) + '/' + position.total);
        setHint('朗读音色：' + picked.name + '（' + picked.id + '）' + (picked.tag ? ' · ' + picked.tag : ''));
        speaker.say('这是' + picked.name + '的声音，你听一下顺不顺耳。');
      }, []);

      /** 打开设置面板：位置吃在「设置」按钮上方，宽度固定 268。 */
      const openSettings = useCallback(() => {
        const button = settingsButtonRef.current;
        const width = 268;
        if (button) {
          const rect = button.getBoundingClientRect();
          const height = 268;
          const left = Math.max(8, Math.min(Math.round(rect.right - width), window.innerWidth - width - 8));
          const top = Math.max(8, Math.round(rect.top - height - 8));
          setSettingsPos({ left: left, top: top, width: width });
        }
        setMenuOpen(false);
        setSettingsOpen(true);
      }, []);

      // 设置面板：点外面 / Esc 关闭
      useEffect(() => {
        if (!settingsOpen) return undefined;
        const onPointer = (event) => {
          const panel = settingsPanelRef.current;
          const button = settingsButtonRef.current;
          const target = event.target;
          if (panel && panel.contains(target)) return;
          if (button && button.contains(target)) return;
          setSettingsOpen(false);
        };
        const onKey = (event) => { if (event.key === 'Escape') setSettingsOpen(false); };
        document.addEventListener('mousedown', onPointer, true);
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('mousedown', onPointer, true);
          document.removeEventListener('keydown', onKey, true);
        };
      }, [settingsOpen]);

      const toggle = useCallback(() => {
        if (enabledRef.current) {
          enabledRef.current = false;
          setEnabled(false);
          void stop();
        } else {
          unlockAudio();
          enabledRef.current = true;
          // 进入语音时把游标推到当前回复末尾，避免把历史答案重新念一遍
          const store = storeRef.current;
          store.text = store.text || '';
          store.cursor = store.text.length;
          setEnabled(true);
          void start();
        }
      }, [start, stop]);

      // 快捷键：Ctrl+Shift+V 进出语音（与官方快捷键表无冲突）
      useEffect(() => {
        const onKey = (event) => {
          if (!event.ctrlKey || !event.shiftKey) return;
          if (String(event.key).toLowerCase() !== 'v') return;
          event.preventDefault();
          toggle();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [toggle]);

      const label = {
        idle: '待启动',
        ready: '待你说',
        listening: '聆听中…',
        recording: '在听你说…',
        transcribing: '识别中…',
        sending: '发送中…',
        thinking: '等待回答…',
        speaking: '朗读中（说话可打断）',
      }[phase] || phase;

      const dotColor = phase === 'recording' ? '#e0533d' : phase === 'speaking' ? '#3d8be0' : phase === 'listening' ? '#2fae5f' : '#8a8f98';

      const bar = h('div', {
        title: trace.length ? trace.join('\n') : '实时语音',
        style: {
          display: 'flex', alignItems: 'center', gap: 10, padding: '6px 10px', margin: '4px 0 0',
          border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.24))',
          borderRadius: 10, fontSize: 12, lineHeight: 1.5, minWidth: 0,
          background: 'var(--dsw-alias-bg-elevated, transparent)',
          color: 'var(--dsw-alias-text-primary, inherit)',
        },
      },
        h('span', { style: { width: 8, height: 8, borderRadius: 4, background: dotColor, flex: '0 0 auto' } }),
        h('strong', { style: { fontWeight: 600 } }, '实时语音'),
        h('span', { style: { opacity: 0.75 } }, label),
        enabled ? h('span', { style: { display: 'inline-block', width: 64, height: 4, borderRadius: 2, background: 'rgba(127,127,127,0.25)', overflow: 'hidden', flex: '0 0 auto' },
        }, h('span', { style: { display: 'block', height: 4, width: Math.min(64, Math.round(level * 400)) + 'px', background: dotColor, borderRadius: 2, transition: 'width 60ms linear' } })) : null,
        enabled ? h('span', { style: { opacity: 0.5, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' } }, '电平 ' + level.toFixed(3)) : null,
        enabled ? h('button', { type: 'button', onClick: manualToggle, style: buttonStyle(phase === 'recording') }, phase === 'recording' ? '说完了' : '开始说') : null,
        heard ? h('span', { style: { opacity: 0.85, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: heard }, '我：' + heard) : null,
        enabled && replyPreview ? h('span', { style: { opacity: 0.6, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '答：' + replyPreview) : null,
        h('pre', { style: { flex: '1 1 100%', margin: 0, opacity: 0.5, fontFamily: 'monospace', fontSize: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.35, maxHeight: 96, overflow: 'hidden' }, title: trace.join('\n') }, trace.slice(-5).join('\n')),
        hint ? h('span', { style: { opacity: 0.7, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: trace.join('\n') }, hint) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        enabled ? h('button', { type: 'button', onClick: () => { if (speakerRef.current) speakerRef.current.cancel(); setPhase('listening'); }, style: buttonStyle(false) }, '打断') : null,
        h('button', {
          type: 'button',
          ref: settingsButtonRef,
          onClick: () => { if (settingsOpen) setSettingsOpen(false); else openSettings(); },
          style: buttonStyle(settingsOpen),
          title: '开口打断 / 自动听 / 自动发送 / 音量门槛 / 音色 / 语速',
        }, '设置 ▾'),
        h('button', { type: 'button', onClick: toggle, style: buttonStyle(enabled) }, enabled ? '退出语音' : '进入语音'),
      );

      // 设置面板内容：工具栏只留「开始说 / 打断 / 设置 / 进入语音」，其余都收在这里
      const rowBase = {
        display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '6px 8px',
        border: 0, borderRadius: 6, background: 'transparent', color: 'inherit',
        fontSize: 12, textAlign: 'left', cursor: 'pointer',
      };
      const toggleRow = (labelText, value, onClick, hintText) => h('button', {
        type: 'button', onClick: onClick, style: rowBase, title: hintText || '',
      },
        h('span', { style: { flex: '1 1 auto' } }, labelText),
        h('span', { style: { opacity: 0.75, color: value ? '#2fae5f' : 'inherit' } }, value ? '开' : '关'));

      const settingsPanel = settingsOpen && settingsPos ? h('div', {
        ref: settingsPanelRef,
        style: {
          position: 'fixed', left: settingsPos.left + 'px', top: settingsPos.top + 'px', width: settingsPos.width + 'px',
          zIndex: 2147483000, padding: 6, borderRadius: 10,
          border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))',
          background: 'var(--dsw-alias-bg-elevated, #1c1f26)',
          boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
          color: 'var(--dsw-alias-text-primary, inherit)',
        },
      },
        h('div', { style: { padding: '4px 8px 6px', opacity: 0.55, fontSize: 11 } }, '设置（语音模式开关在工具条右侧）'),
        toggleRow('开口打断', bargeInOn, () => setBargeInOn((value) => !value), '朗读时你一说话就停止朗读，并把这句话当作新输入'),
        toggleRow('自动听（不用按键）', autoListen, () => setAutoListen((value) => !value), '开：麦克风常开，检测到说话自动开始'),
        toggleRow('说完自动发送', autoSend, () => setAutoSend((value) => !value), '关：只写进草稿，你自己按回车'),
        h('div', { style: { ...rowBase, cursor: 'default', alignItems: 'center', gap: 8 } },
          h('span', { style: { flex: '1 1 auto' } }, '音量门槛'),
          h('span', { style: { opacity: 0.6, fontVariantNumeric: 'tabular-nums', width: 44, textAlign: 'right' } }, gate.toFixed(3)),
          h('input', {
            type: 'range', min: 0, max: 0.03, step: 0.001, value: gate,
            onChange: (event) => { const next = Number(event.target.value); setGate(Number.isFinite(next) ? next : 0); },
            style: { width: 96, accentColor: 'var(--dsw-alias-text-accent, #3d8be0)' },
            title: '低于这个音量的话音不上传，用来挡环境噪声与音乐',
          })),
        h('div', { style: { height: 1, margin: '4px 6px', background: 'var(--dsw-alias-border-subtle, rgba(127,127,127,0.24))' } }),
        h('button', {
          type: 'button', ref: menuAnchorRef,
          onClick: () => { setSettingsOpen(false); openMenu(); },
          style: rowBase, title: '选择朗读音色',
        },
          h('span', { style: { flex: '1 1 auto' } }, '朗读音色'),
          h('span', { style: { opacity: 0.75 } }, (voiceName || '选择') + ' ▾')),
        h('div', { style: { ...rowBase, cursor: 'default' } },
          h('span', { style: { flex: '1 1 auto' } }, '语速'),
          h('button', { type: 'button', onClick: cycleRate, style: { ...buttonStyle(false), padding: '2px 8px' } }, '+' + rateLabel + '%')),
        toggleRow('试听当前音色', false, () => { setSettingsOpen(false); sampleVoice(); })) : null;

      const heardLine = enabled && heard
        ? h('div', {
          style: { margin: '6px 2px 0', padding: '6px 10px', borderRadius: 8, background: 'rgba(127,127,127,0.08)', fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', opacity: 0.9 },
        }, '你说的：' + heard)
        : null;

      const noticeLine = notice
        ? h('div', {
          style: { margin: '6px 2px 0', padding: '6px 10px', borderRadius: 8, background: 'rgba(217,83,79,0.12)', color: '#e8867f', fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
        }, notice)
        : null;

      const settingsNode = settingsPanel
        ? (ReactDOM && ReactDOM.createPortal ? ReactDOM.createPortal(settingsPanel, document.body) : settingsPanel)
        : null;

      const currentId = speakerRef.current && speakerRef.current.currentVoice() ? speakerRef.current.currentVoice().id : '';

      const menuRows = menuVoices.map(function (voice) {
        const active = voice.id === currentId;
        return h('button', {
          key: voice.id,
          type: 'button',
          onClick: () => chooseVoice(voice),
          style: {
            display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
            padding: '6px 10px', border: 0, borderRadius: 6, cursor: 'pointer', fontSize: 12,
            background: active ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.18))' : 'transparent',
            color: 'var(--dsw-alias-text-primary, inherit)',
          },
        },
          h('span', { style: { width: 12, flex: '0 0 auto', color: 'var(--dsw-alias-text-accent, #3d8be0)' } }, active ? '✓' : ''),
          h('span', { style: { fontWeight: active ? 600 : 400 } }, voice.name),
          voice.tag ? h('span', { style: { opacity: 0.55, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, voice.tag) : null,
          h('span', { style: { flex: '1 1 auto' } }),
          voice.locale ? h('span', { style: { opacity: 0.4, fontSize: 11 } }, voice.locale.replace('zh-', '')) : null);
      });

      const menuPanel = menuOpen && menuPos ? h('div', {
        ref: menuPanelRef,
        style: {
          position: 'fixed', left: menuPos.left + 'px', top: menuPos.top + 'px', width: menuPos.width + 'px',
          maxHeight: menuPos.maxHeight + 'px', overflowY: 'auto', zIndex: 2147483000,
          padding: 6, borderRadius: 10, fontSize: 12,
          border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))',
          background: 'var(--dsw-alias-bg-elevated, #1c1f26)',
          boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
          color: 'var(--dsw-alias-text-primary, inherit)',
        },
      },
        h('div', { style: { padding: '4px 10px 6px', opacity: 0.55, fontSize: 11 } }, '朗读音色 · 共 ' + menuVoices.length + ' 个'),
        menuRows) : null;

      const menu = menuPanel
        ? (ReactDOM && ReactDOM.createPortal ? ReactDOM.createPortal(menuPanel, document.body) : menuPanel)
        : null;

      // 诊断行已并入上面的 trace 区（chat=N 字 · on=...）。

      return h(React.Fragment, null,
        props.useChat ? h(ReplyWatcher, { useChat: props.useChat, onText: pushReply, onDump: pushTrace }) : null,
        bar,
        noticeLine,
        heardLine,
        settingsNode,
        menu);
    }

    class ProbeBar extends React.Component {
      constructor(props) { super(props); this.state = { error: null }; }
      static getDerivedStateFromError(error) { return { error: error }; }
      componentDidCatch(error) { console.error('[speech-loop] crashed:', error); }
      render() {
        if (this.state.error) {
          const error = this.state.error;
          return h('div', {
            style: { fontSize: 12, color: '#d9534f', padding: '4px 8px', whiteSpace: 'pre-wrap', fontFamily: 'monospace' },
          }, '实时语音插件内部错误：' + (error && error.message ? error.message : String(error)) + '\n' + (error && error.stack ? String(error.stack).split('\n').slice(0, 4).join('\n') : ''));
        }
        return this.props.children;
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // remote.speech 是「点号服务名」，必须在 inject 里显式声明才能读；
        // 用 ctx.inject 延迟绑定：语音输入插件没启用时本插件仍然照常挂载，只是朗读/识别不可用。
        const rt = {
          speech: null,
          getSpeech() {
            if (rt.speech) return rt.speech;
            // 兜底：inject 还没生效时直接探一下（可能抛「without inject」，那就返回 null）
            try { return ctx.remote ? ctx.remote.speech : null; } catch (error) { return null; }
          },
        };
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['remote.speech'], (scope) => {
              rt.speech = scope.remote.speech;
              scope.effect(function () { return function () { rt.speech = null; } }, 'speech-loop: speech remote');
            });
          }
        } catch (error) {
          console.error('[speech-loop] speech inject failed', error);
        }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'speech-loop',
          order: 20,
          inject: () => ({ rt }),
        }, function VoiceDockGuarded(props) {
          return h(ProbeBar, null, h(VoiceDock, props));
        }));
      },
    };
  },
});
