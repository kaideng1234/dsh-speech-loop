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

    /**
     * 句尾发送口令：over / 欧沃 / 完毕。
     * 命中就从文本里剥掉，并告诉调用方「这句要立刻发」。
     */
    function stripSendWord(text) {
      const raw = String(text || '');
      const pattern = /(?:^|[\s，,。.！!？?…])(?:over|欧沃|完毕)[\s。.,，、！!?？…]*$/i;
      if (!pattern.test(raw)) return { text: raw.trim(), changed: false };
      return { text: raw.replace(pattern, '').trim(), changed: true };
    }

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
        this.fragments = [];
        this.livePreview = '';
        this.liveBusy = false;
        this.liveSkipUntil = 0;
        this.forcedFinish = false;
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
        // 预览通道：不 await，失败不影响整句识别
        void this.pushLive(chunk);
        this.busy = true;
        try {
          const payload = await this.postStream(chunk, false);
          if (payload && payload.fragment) {
            const joined = this.appendFragment(payload.text);
            if (joined && joined !== this.interim) {
              this.interim = joined;
              if (this.options.onInterim) this.options.onInterim(joined);
            }
          }
        } catch (error) {
          /* 增量失败不打断整句，等 final 再报错 */
        } finally {
          this.busy = false;
        }
      }

      /**
       * 流式预览：把 100ms 级增量喂给宿主在线识别器，拿「说到一半」的文本。
       * 忙就丢帧（预览允许丢），模型加载中则退避重试。
       */
      async pushLive(chunk) {
        if (this.liveBusy) return;
        const now = Date.now();
        if (this.liveSkipUntil && now < this.liveSkipUntil) return;
        this.liveBusy = true;
        try {
          const response = await timedFetch(OWN_LIVE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: this.sessionId, pcmBase64: chunk }),
          }, 5000);
          if (response.status === 503) {
            this.liveSkipUntil = Date.now() + 1500;
            return;
          }
          if (!response.ok) {
            this.liveSkipUntil = Date.now() + 5000;
            return;
          }
          const data = await response.json();
          const text = (data && data.text ? String(data.text) : '').trim();
          if (!text || text === this.livePreview) return;
          this.livePreview = text;
          if (this.options.onInterim) this.options.onInterim(text);
          // 口令命中：马上收句，走定稿 → 立刻发送
          if (!this.forcedFinish && !this.manual && this.state === 'recording' && stripSendWord(text).changed) {
            this.forcedFinish = true;
            this.finish();
          }
        } catch (error) {
          this.liveSkipUntil = Date.now() + 5000;
        } finally {
          this.liveBusy = false;
        }
      }

      /**
       * 请求宿主流式识别。
       * @param chunk - PCM16 base64 片段（可空）。
       * @param final - 是否收尾。
       * @returns {{ text: string, fragment: boolean }}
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
        return { text: text, fragment: Boolean(payload.fragment) || !final };
      }

      /**
       * 把宿主返回的「片段文本」拼进当前句子。
       * 片段之间带 0.5 秒重叠，所以先把重叠部分（已固化文本的结尾 == 新片段开头）去掉。
       */
      appendFragment(text) {
        const piece = String(text || '').trim();
        if (!piece) return this.interim || '';
        const joined = (this.fragments || []).join('');
        const maxK = Math.min(piece.length, joined.length, 12);
        for (let k = maxK; k > 0; k -= 1) {
          if (joined.endsWith(piece.slice(0, k))) {
            this.fragments.push(piece.slice(k));
            return this.fragments.join('');
          }
        }
        this.fragments.push(piece);
        return this.fragments.join('');
      }

      /** 一句结束：把剩下的音频一起 final 掉，拿最终文本。 */
      finish() {
        if (this.state !== 'recording') return; // 防重入：静音判定与口令可能同时触发
        if (this.uploadTimer) { clearInterval(this.uploadTimer); this.uploadTimer = null; }
        const trace = this.options.onTrace || function () {};
        const chunk = this.takePcm();
        this.state = 'processing';
        this.options.onState('processing');
        void (async () => {
          try {
            const payload = await this.postStream(chunk, true);
            const text = payload && payload.text ? payload.text : '';
            if (this.disposed) return;
            trace('一句 ' + (this.interim || text).length + ' 字 → 定稿 ' + text.length + ' 字');
            this.state = 'idle';
            this.options.onState('idle');
            const stripped = stripSendWord(text);
            if (this.options.onFinal) this.options.onFinal(stripped.text, { force: stripped.changed });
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
          fetch(OWN_LIVE_URL + '?session=' + encodeURIComponent(this.sessionId), { method: 'DELETE' }).catch(function () {});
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
    // 流式预览：宿主常驻在线模型，边说边出字（定稿仍走 /stream 的 SenseVoice）
    const OWN_LIVE_URL = '/dsh-speech-loop/live';
    const OWN_VOICES_URL = '/dsh-speech-loop/voices';
    // 可选兜底：本机若同时装了 dsh-pet，可借用它的合成通道。公开发行版默认留空。
    const PET_SPEAK_URL = '';
    const PET_VOICES_URL = '';
    /** null = 还没试过；false = 自己的路由不可用，直接用桌宠。 */
    let ownRouteOk = null;
    /** null = 还没试过；false = 宿主识别路由不可用，退回客户端 remote.speech。 */
    let asrRouteOk = null;
    const SPEAK_MAX_CHARS = 480;
    const SPEAK_SEGMENT_CHARS = 18;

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

    // ---------------------------------------------------------------- realchat 独立会话

    /** 语音对话用的独立工作区与会话：不碰主会话、不影响主布局。 */
    /** 语音工作区目录：默认 D:/大肥鱼/realchat，可在设置里改。 */
    function voiceChatPath() {
      const custom = String((uiSettings && uiSettings.voicePath) || '').trim();
      return (custom || 'D:/大肥鱼/realchat').replace(/\\/g, '/').replace(/\/+$/, '');
    }
    const VOICECHAT_SESSION_KEY = 'dsh-speech-loop.voicechat.session';
    const VOICECHAT_PRIMER = '从现在起是语音聊天：每次只回一两句短的，像跟朋友说话，可以用语气词，不要列清单、不要客套收尾。';
    let rtRef = null;
    const voiceChat = {
      ready: null,
      sessionId: null,
      face: null,
      stop: null,
      lastText: '',
      error: '',
      step: '未初始化',
      onText: null,
      speaker: null,
      spoken: '',
    };

    /** 朗读钩子：由正在挂载的那个界面（工具条）补上 UI 回调，语音器本身全局唯一。 */
    const speakerHooks = { onState: null, onFailure: null, onInfo: null };
    let sharedSpeakerRef = null;

    /** 全局唯一的朗读器：面板与工具条共用一个队列，避免两条音轨同时出声。 */
    function sharedSpeaker() {
      if (sharedSpeakerRef) return sharedSpeakerRef;
      // 跨实例唯一：同一页面里即便插件被加载了两份，也只用一个朗读队列
      try {
        if (window.__dshSpeechLoopSpeaker) { sharedSpeakerRef = window.__dshSpeechLoopSpeaker; return sharedSpeakerRef; }
      } catch (error) { /* ignore */ }
      sharedSpeakerRef = createSpeaker(
        function (next) {
          try { callStore.set({ speaking: next === 'speaking' }); } catch (error) { /* ignore */ }
          if (typeof speakerHooks.onState === 'function') { try { speakerHooks.onState(next); } catch (error) { /* ignore */ } }
        },
        function (message) {
          try { callStore.set({ notice: message }); } catch (error) { /* ignore */ }
          if (typeof speakerHooks.onFailure === 'function') { try { speakerHooks.onFailure(message); } catch (error) { /* ignore */ } }
        },
        function (message) {
          if (typeof speakerHooks.onInfo === 'function') { try { speakerHooks.onInfo(message); } catch (error) { /* ignore */ } }
        }
      );
      try { window.__dshSpeechLoopSpeaker = sharedSpeakerRef; } catch (error) { /* ignore */ }
      return sharedSpeakerRef;
    }

    /** realchat 通道用同一个朗读器（队列共享，不会和主会话叠着念）。 */
    function voiceChatSpeaker() {
      return sharedSpeaker();
    }

    /** realchat 的助手回复：只进 realchat 通道的字幕与朗读；朗读只念新增的那一段。 */
    function onVoiceChatReply(text) {
      const clean = String(text || '');
      if (!clean) return;
      const prev = String(voiceChat.spoken || '');
      let delta = '';
      if (!prev) delta = clean;
      else {
        // 公共前缀之后的才是新内容；措辞微调也不会把前半段再念一遍
        let same = 0;
        while (same < prev.length && same < clean.length && prev[same] === clean[same]) same += 1;
        delta = clean.length > same ? clean.slice(same) : '';
      }
      voiceChat.spoken = clean;
      callStore.streamReply(clean, 'realchat');
      if (!delta.trim()) return;
      if (!uiSettings.readRealchat) { info('realchat 朗读已关闭（只留字幕）'); return; }
      try {
        const speaker = voiceChatSpeaker();
        const spoken = stripForSpeech(delta);
        if (spoken && spoken.trim()) speaker.say(spoken.trim(), 'realchat');
      } catch (error) { /* ignore */ }
    }

    /** 打断旧队列：新一句话进来时先停掉正在念的内容。 */
    function stopVoiceChatSpeech() {
      try { if (sharedSpeakerRef) sharedSpeakerRef.cancel(); } catch (error) { /* ignore */ }
    }
    // 模块级直接接线：左栏面板显示时 dock 已卸载，不能靠 dock 的 effect 挂回调
    voiceChat.onText = onVoiceChatReply;

    /** 关掉再打开声音通道：丢弃在途合成、清空队列、重置朗读游标，之后重新接收回复。 */
    function resetSpeechChannel() {
      try { if (sharedSpeakerRef) sharedSpeakerRef.reset(); } catch (error) { /* ignore */ }
      try {
        if (window.__dshSpeechLoopAudio) { window.__dshSpeechLoopAudio.pause(); window.__dshSpeechLoopAudio = null; }
      } catch (error) { /* ignore */ }
      voiceChat.spoken = '';
      voiceChat.lastText = '';
      try { callStore.set({ notice: '声音通道已重开', lastAudioInfo: '声音通道已重置' }); } catch (error) { /* ignore */ }
    }

    function vcStep(text) {
      voiceChat.step = String(text || '');
      try { callStore.set({ vcStep: voiceChat.step }); } catch (error) { /* ignore */ }
    }

    /** 从会话事件里抽出最后一条助手消息的纯文本（容忍多种字段形状）。 */
    function assistantTextOf(entries) {
      if (!Array.isArray(entries)) return '';
      // 同一个 (turn, step) 会出现多条 assistant/message：那是同一条回复的流式快照，
      // 后一条是前一条的超集。按 (turn, step) 取最后一条，绝不能拼接，否则同一段被念多遍。
      const byStep = new Map();
      let bestTurn = -1;
      let bestStep = -1;
      for (const entry of entries) {
        // eventSource 的 entries 是 { event } 包装（SessionEventLikeEntry）；也兼容直接给裸事件
        const event = entry && entry.event ? entry.event
          : (entry && typeof entry.type === 'string' && entry.type.indexOf('/') > 0 ? entry : null);
        if (!event || event.type !== 'assistant/message') continue;
        const data = event.data || {};
        const content = (data.message && data.message.content) || data.content || [];
        let piece = '';
        if (Array.isArray(content)) {
          for (const part of content) {
            if (part && part.type === 'text' && typeof part.text === 'string') piece += part.text;
          }
        }
        if (!piece) continue;
        const turn = typeof data.turn === 'number' ? data.turn : 0;
        const step = typeof data.step === 'number' ? data.step : 0;
        byStep.set(turn + ':' + step, piece);
        if (turn > bestTurn || (turn === bestTurn && step >= bestStep)) { bestTurn = turn; bestStep = step; }
      }
      if (bestTurn < 0) return '';
      return byStep.get(bestTurn + ':' + bestStep) || '';
    }

    /** 建立/复用 realchat 工作区与其中的语音会话，并订阅它的助手回复。 */
    function ensureVoiceChat() {
      if (voiceChat.face) return Promise.resolve(voiceChat.face);
      if (voiceChat.ready) return voiceChat.ready;
      voiceChat.ready = (async function () {
        const rt = rtRef || {};
        const sessions = rt.getSessions ? rt.getSessions() : null;
        const workspaces = rt.getWorkspaces ? rt.getWorkspaces() : null;
        vcStep('服务：sessions=' + (sessions ? 'ok' : '无') + ' workspaces=' + (workspaces ? 'ok' : '无'));
        if (!sessions || !workspaces) throw new Error('会话服务不可用');
        const workspace = await workspaces.create({ path: voiceChatPath() });
        vcStep('工作区 ' + String(workspace && workspace.workspaceId || '').slice(0, 8));
        let reference = null;
        try {
          const saved = window.localStorage.getItem(VOICECHAT_SESSION_KEY);
          const owned = Array.isArray(workspace && workspace.sessionIds) ? workspace.sessionIds.filter(Boolean) : [];
          vcStep('工作区会话 ' + owned.length + ' 条 · 存 ' + (saved ? String(saved).slice(0, 8) : '无'));
          // 优先用存下来的那条；它被归档/删掉就退到工作区里最新的会话；都没有才新建。
          const candidates = [];
          // owned 按工作区里的排列顺序给出，末尾就是最新建/最近插入的那条
          for (let i = owned.length - 1; i >= 0 && candidates.length < 3; i -= 1) {
            candidates.push(owned[i]);
          }
          if (!candidates.length && saved) candidates.push(saved);
          for (const candidate of candidates) {
            try {
              reference = sessions.retain(candidate, { source: 'gateway' });
              await reference.ready;
              window.localStorage.setItem(VOICECHAT_SESSION_KEY, candidate);
              vcStep('接到会话 ' + String(candidate).slice(0, 8) + (candidate === owned[owned.length - 1] ? '（工作区最新）' : '（候选回退）'));
              break;
            } catch (error) {
              vcStep('候选 ' + String(candidate).slice(0, 8) + ' 不可用');
              reference = null;
            }
          }
          if (!reference && saved) {
            window.localStorage.removeItem(VOICECHAT_SESSION_KEY);
            vcStep('旧会话不可用，准备新建');
          }
        } catch (error) {
          reference = null;
        }
        if (!reference) {
          if (typeof sessions.create !== 'function') throw new Error('sessions.create 不存在');
          let created = null;
      try {
        created = await sessions.create({ workspaceId: workspace.workspaceId });
      } catch (firstError) {
        vcStep('create 失败：' + String((firstError && firstError.message) || firstError).slice(0, 40));
        created = await sessions.create({ workspaceId: workspace.workspaceId, cwd: voiceChatPath() });
      }
      if (!created) throw new Error('sessions.create 没有返回会话 id');
          vcStep('新会话 ' + String(created).slice(0, 8));
          reference = sessions.retain(created, { source: 'gateway' });
          await reference.ready;
          voiceChat.sessionId = created;
          window.localStorage.setItem(VOICECHAT_SESSION_KEY, created);
          try {
            await reference.binding.session.prompt([{ type: 'text', text: VOICECHAT_PRIMER }], 'queue');
          } catch (error) { /* primer 失败不影响使用 */ }
        }
        if (!voiceChat.sessionId) voiceChat.sessionId = reference.sessionId;
        vcStep('就绪 ' + String(voiceChat.sessionId || '').slice(0, 8));
        voiceChat.face = reference.binding.session;
        const source = reference.binding.eventSource;
        const publish = function () {
          const text = assistantTextOf(source.getSnapshot().entries);
          if (!text || text === voiceChat.lastText) return;
          voiceChat.lastText = text;
          if (typeof voiceChat.onText === 'function') voiceChat.onText(text);
        };
        if (typeof voiceChat.stop === 'function') { try { voiceChat.stop(); } catch (error) { /* ignore */ } }
        voiceChat.stop = source.subscribe(publish);
        try { if (sessions.refresh) await sessions.refresh(); } catch (error) { /* ignore */ }
        // 首次挂上订阅时把已有回复记成"已经念过"，避免把上一轮的回复重念一遍
        const existing = assistantTextOf(source.getSnapshot().entries);
        voiceChat.lastText = existing;
        voiceChat.spoken = existing;
        return voiceChat.face;
      })();
      voiceChat.ready.catch(function (error) {
        voiceChat.ready = null;
        voiceChat.error = error && error.message ? error.message : String(error);
      });
      return voiceChat.ready;
    }

    /** 丢掉当前绑定，重新解析 realchat 工作区里最新的会话。 */
    async function reconnectVoiceChat() {
      if (typeof voiceChat.stop === 'function') { try { voiceChat.stop(); } catch (error) { /* ignore */ } }
      voiceChat.stop = null;
      voiceChat.face = null;
      voiceChat.ready = null;
      voiceChat.sessionId = null;
      voiceChat.lastText = '';
      voiceChat.spoken = '';
      callStore.clearHistory('realchat');
      vcStep('重新解析会话…');
      return ensureVoiceChat();
    }

    /** 「开个新话题」这类口令：命中就换一条新会话再投递。 */
    const NEW_TOPIC = /(?:开启|开始|另起|换|来|开)(?:一个|个)?新(?:的)?话题|新的话题|换个话题|另开一?个?话题|重新开始聊/;

    function stripNewTopic(text) {
      const raw = String(text || '');
      if (!NEW_TOPIC.test(raw)) return { text: raw, changed: false };
      const rest = raw.replace(NEW_TOPIC, '').replace(/^[，,。.！!？?、\s]+/, '').trim();
      return { text: rest, changed: true };
    }

    /** 在 realchat 工作区里另开一条会话，并切换订阅。 */
    async function startNewVoiceChat() {
      const rt = rtRef || {};
      const sessions = rt.getSessions ? rt.getSessions() : null;
      const workspaces = rt.getWorkspaces ? rt.getWorkspaces() : null;
      if (!sessions || !workspaces) throw new Error('会话服务不可用');
      if (typeof sessions.create !== 'function') throw new Error('sessions.create 不存在');
      const workspace = await workspaces.create({ path: VOICECHAT_PATH });
      let created = null;
      try {
        created = await sessions.create({ workspaceId: workspace.workspaceId });
      } catch (firstError) {
        vcStep('create 失败：' + String((firstError && firstError.message) || firstError).slice(0, 40));
        created = await sessions.create({ workspaceId: workspace.workspaceId, cwd: voiceChatPath() });
      }
      if (!created) throw new Error('sessions.create 没有返回会话 id');
      const reference = sessions.retain(created, { source: 'gateway' });
      await reference.ready;
      if (typeof voiceChat.stop === 'function') { try { voiceChat.stop(); } catch (error) { /* ignore */ } }
      voiceChat.stop = null;
      voiceChat.face = reference.binding.session;
      voiceChat.sessionId = created;
      voiceChat.lastText = '';
      window.localStorage.setItem(VOICECHAT_SESSION_KEY, created);
      const source = reference.binding.eventSource;
      const publish = function () {
        const reply = assistantTextOf(source.getSnapshot().entries);
        if (!reply || reply === voiceChat.lastText) return;
        voiceChat.lastText = reply;
        if (typeof voiceChat.onText === 'function') voiceChat.onText(reply);
      };
      voiceChat.stop = source.subscribe(publish);
      voiceChat.spoken = '';
      try { if (sessions.refresh) await sessions.refresh(); } catch (error) { /* ignore */ }
      vcStep('新会话 ' + String(created).slice(0, 8));
      try {
        await reference.binding.session.prompt([{ type: 'text', text: VOICECHAT_PRIMER }], 'queue');
      } catch (error) { /* primer 失败不影响使用 */ }
      callStore.clearHistory('realchat');
      callStore.set({ notice: '已开新话题，换了一条新会话' });
      return voiceChat.face;
    }

    /** 把一句话投进 realchat 会话（走正常 Agent 循环，主会话不受影响）。 */
    async function sendToVoiceChat(text) {
      voiceChat.spoken = '';
      stopVoiceChatSpeech();
      const parsed = stripNewTopic(text);
      let face;
      if (parsed.changed) {
        face = await startNewVoiceChat();
        if (!parsed.text) return true;
      } else {
        face = await ensureVoiceChat();
      }
      const payload = parsed.text;
      const result = await face.prompt([{ type: 'text', text: String(payload || '') }], 'queue');
      vcStep('投递 ' + (result && result.ok ? 'ok' : 'fail') + ' → ' + String(voiceChat.sessionId || '').slice(0, 8));
      if (!result || result.ok !== true) {
        const failure = result && result.error
          ? (result.error.message || result.error.code || '发送失败')
          : '发送失败';
        throw new Error(failure);
      }
      return true;
    }

    function chunkForSpeak(text, limit) {
      const SEG = limit || SPEAK_SEGMENT_CHARS;
      const whole = String(text || '').replace(/\s+/g, ' ').trim();
      if (!whole) return [];
      // 先按句末标点切句，再按句中停顿切小段：短段先合成，第一声来得快，段与段之间也几乎没有空档。
      const sentences = whole.split(/(?<=[。！？!?…；;\n])/);
      const out = [];
      sentences.forEach(function (raw) {
        const sentence = raw.trim();
        if (!sentence) return;
        // 长句按标点拆成短段
        const clauses = sentence.length > SEG
          ? sentence.split(/(?<=[，,、：:])/).map(function (part) { return part.trim(); }).filter(Boolean)
          : [sentence];
        let buffer = '';
        clauses.forEach(function (clause) {
          const piece = clause;
          if (piece.length > SEG) {
            if (buffer) { out.push(buffer); buffer = ''; }
            for (let i = 0; i < piece.length; i += SEG) {
              const slice = piece.slice(i, i + SEG).trim();
              if (slice) out.push(slice);
            }
            return;
          }
          if (buffer && buffer.length + piece.length > SEG) { out.push(buffer); buffer = ''; }
          buffer += piece;
        });
        if (buffer) out.push(buffer);
      });
      return out.filter(function (part) { return Boolean(part); });
    }

    /** 首段保持短（先出声），后续各段合并到 limit 字，减少标点处的接缝。 */
    function mergeTail(pieces, limit) {
      if (!Array.isArray(pieces) || pieces.length <= 1) return pieces || [];
      const head = pieces[0];
      const out = [head];
      let buffer = '';
      for (let i = 1; i < pieces.length; i += 1) {
        const piece = pieces[i];
        if (buffer && buffer.length + piece.length > limit) { out.push(buffer); buffer = ''; }
        buffer += piece;
      }
      if (buffer) out.push(buffer);
      return out;
    }

    const VOICE_KEY = 'dsh-speech-loop.voice';
    const RATE_KEY = 'dsh-speech-loop.rate.v2';
    /** 可选语速档（百分数，正数=更快）。默认比原速快一些，听起来更自然。 */
    const RATE_STEPS = [30, 40, 50, 60];

    function loadRate() {
      let saved = 0;
      try { saved = Number(window.localStorage.getItem(RATE_KEY) || 0); } catch (error) { /* ignore */ }
      // 默认 +50%；没选过就走这个档位。
      if (!saved) return 50;
      return RATE_STEPS.indexOf(saved) >= 0 ? saved : 50;
    }

    // ------------------------------------------------------------ 纠错词表
    // 每行一条，`错词=>对词` 或 `错词 对词`；用于把识别出的同音错字替换成常用词。
    const CORRECTIONS_KEY = 'dsh-speech-loop.corrections';
    /** 左侧栏对话面板正中的品牌标识（DeepSeek Harness）。 */
    const BRAND_LOGO = 'data:image/png;base64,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';

    function parseCorrections(raw) {
      const rules = [];
      String(raw || '').split(/\r?\n/).forEach(function (line) {
        const text = line.trim();
        if (!text || text.startsWith('#')) return;
        let from = '';
        let to = '';
        if (text.indexOf('=>') >= 0) {
          const at = text.indexOf('=>');
          from = text.slice(0, at).trim();
          to = text.slice(at + 2).trim();
        } else {
          const parts = text.split(/[\s,，]+/);
          if (parts.length >= 2) { from = parts[0]; to = parts.slice(1).join(''); }
        }
        if (from && to && from !== to) rules.push({ from: from, to: to });
      });
      return rules;
    }

    function loadCorrections() {
      let raw = '';
      try { raw = window.localStorage.getItem(CORRECTIONS_KEY) || ''; } catch (error) { /* ignore */ }
      return raw;
    }

    function applyCorrections(text, rules) {
      let out = String(text || '');
      (rules || []).forEach(function (rule) {
        if (!rule || !rule.from) return;
        out = out.split(rule.from).join(rule.to);
      });
      return out;
    }

    function createSpeaker(onState, onFailure, onInfo) {
      const info = function (message) {
        try { callStore.set({ lastAudioInfo: String(message || '').slice(0, 120) }); } catch (error) { /* ignore */ }
        if (typeof onInfo === 'function') { try { onInfo(message); } catch (error) { /* ignore */ } }
      };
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
      let playSeq = 0;
      let activeAudio = 0;
      let saidCount = 0;
      /** 最近念过的内容（归一化后比较），用来挡住重复投递。
       *  存在 window 上，跨插件实例共享——同一段话被两个实例各投递一次时也能挡住。 */
      function saidStore() {
        if (!Array.isArray(window.__dshSpeechLoopSaid)) window.__dshSpeechLoopSaid = [];
        return window.__dshSpeechLoopSaid;
      }
      function dbg(line) {
        try {
          const key = 'speechdbg';
          const prev = window.localStorage.getItem(key) || '';
          const next = (prev + ' | ' + new Date().toISOString().slice(11, 23) + ' ' + line).slice(-4000);
          window.localStorage.setItem(key, next);
        } catch (error) { /* ignore */ }
      }
      function heardStore() {
        try {
          const raw = window.localStorage.getItem('dsh-speech-loop.spoken') || '[]';
          const list = JSON.parse(raw);
          return Array.isArray(list) ? list : [];
        } catch (error) { return []; }
      }
      function normKey(text) {
        return String(text || '').replace(/[\s，。！？；：、,.!?;:…—\-]/g, '');
      }
      function alreadySaid(key) {
        const now = Date.now();
        const list = saidStore().filter(function (item) { return now - item.at < 120000; });
        window.__dshSpeechLoopSaid = list;
        return list.some(function (item) {
          return item.key === key || item.key.indexOf(key) === 0 || key.indexOf(item.key) === 0;
        });
      }

      let lastSaidText = '';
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
        playSeq += 1;
        const seq = playSeq;
        activeAudio += 1;
        saidCount += 1;
        try { callStore.set({ saidCount: saidCount }); } catch (error) { /* ignore */ }
        try { callStore.set({ audioActive: activeAudio }); } catch (error) { /* ignore */ }
        info('播#' + seq + ' 开（并行 ' + activeAudio + '）' + String((item && item.text) || '').slice(0, 12));
        dbg('PLAY#' + seq + ' 并行' + activeAudio + ' ' + String((item && item.text) || '').slice(0, 14));
        try {
          if (window.__dshSpeechLoopAudio) { window.__dshSpeechLoopAudio.pause(); window.__dshSpeechLoopAudio = null; }
        } catch (error) { /* ignore */ }
        const url = URL.createObjectURL(blob);
        const element = new Audio(url);
        try { window.__dshSpeechLoopAudio = element; } catch (error) { /* ignore */ }
        audio = element;
        function finish() {
          try { URL.revokeObjectURL(url); } catch (error) { /* ignore */ }
          if (audio === element) audio = null;
          activeAudio = Math.max(0, activeAudio - 1);
          try { callStore.set({ audioActive: activeAudio }); } catch (error) { /* ignore */ }
          info('播#' + seq + ' 完（并行 ' + activeAudio + '）');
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
        say(text, tag) {
          const whole = String(text || '').trim();
          if (!whole) return;
          // 同一条回复会被多条路径（realchat 通道、工具条、面板）重复投递：
          // 归一化后与最近 20 秒内念过的内容比较，前缀重叠就整条跳过。
          const key = normKey(whole);
          if (whole === lastSaidText || (key && alreadySaid(key))) {
            info('跳过重复朗读 ' + whole.length + ' 字');
            return;
          }
          lastSaidText = whole;
          if (key) saidStore().push({ key: key, at: Date.now() });
          dbg('SAY[' + String(tag || '') + '] ' + whole.length + '字 ' + whole.slice(0, 14));
          // 句级去重：同一条回复会被多条路径以不同粒度重复投递（整句 / 累计块 / 尾巴重叠），
          // 这里按「句子」记 2 分钟内的已念集合，只念没念过的句子。
          const nowTs = Date.now();
          const heard = heardStore().filter(function (item) { return nowTs - item.at < 120000; });
          const sentences = whole.split(/(?<=[。！？!?…；;\n])/).map(function (part) { return part.trim(); }).filter(Boolean);
          const fresh = sentences.filter(function (sentence) {
            const sentenceKey = normKey(sentence);
            if (!sentenceKey) return false;
            return !heard.some(function (item) {
              return item.key === sentenceKey || item.key.indexOf(sentenceKey) === 0 || sentenceKey.indexOf(item.key) === 0;
            });
          });
          sentences.forEach(function (sentence) {
            const sentenceKey = normKey(sentence);
            if (sentenceKey) heard.push({ key: sentenceKey, at: nowTs });
          });
          try { window.localStorage.setItem('dsh-speech-loop.spoken', JSON.stringify(heard.slice(-120))); } catch (error) { /* ignore */ }
          if (fresh.length === 0) {
            info('跳过重复朗读 ' + whole.length + ' 字（整段都念过）');
            dbg('SKIP ' + whole.length + '字 ' + whole.slice(0, 14));
            return;
          }
          const speakable = fresh.join('');
          const chunks = mergeTail(chunkForSpeak(speakable, 18), 240);
          info('念' + (tag ? '[' + tag + ']' : '') + ' ' + speakable.length + '/' + whole.length + ' 字 → ' + chunks.length + ' 段');
          if (chunks.length === 0) return;
          ensureVoices();
          // 空闲时只要拿到一句完整的话，立刻合成立刻念，不攒句；
          // 这是「字幕出来」到「听见声音」之间那段等待的主要来源。
          if (!busy && queue.length === 0 && SENTENCE_END.test(speakable.slice(-1))) {
            info('先说 ' + chunks.length + ' 段 / ' + whole.length + ' 字');
            chunks.forEach(function (chunk) { queue.push(chunk); });
            peekNext();
            pump();
            return;
          }
          // 回复是流式长出来的，一句一句单独合成会在句间留出一次往返的空档。
          // 所以先把新到的句子攒 60ms，再合成成尽量长的一段（上限 SPEAK_MAX_CHARS）。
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
            const pieces = mergeTail(chunkForSpeak(merged, 18), 240);
            info('排队 ' + pieces.length + ' 段 / ' + merged.length + ' 字');
            pieces.forEach(function (chunk) { queue.push(chunk); });
            peekNext();
            pump();
          }, 40);
        },
        reset() {
          token += 1;
          queue.length = 0;
          pendingSpeech = '';
          prefetchText = '';
          prefetchPromise = null;
          if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
          if (audio) { try { audio.pause(); } catch (error) { /* ignore */ } audio = null; }
          try {
            if (window.__dshSpeechLoopAudio) { window.__dshSpeechLoopAudio.pause(); window.__dshSpeechLoopAudio = null; }
          } catch (error) { /* ignore */ }
          busy = false;
          lastSaidText = '';
          window.__dshSpeechLoopSaid = [];
          onState('listening');
          info('声音通道已重置');
        },
        cancel() {
          queue.length = 0;
          lastSaidText = '';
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
        currentVoiceInfo() { return currentVoice(); },
        setRate(value) {
          const next = Number(value);
          rateValue = RATE_STEPS.indexOf(next) >= 0 ? next : rateValue;
          try { window.localStorage.setItem(RATE_KEY, String(rateValue)); } catch (error) { /* ignore */ }
          return rateValue;
        },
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

    // ---------------------------------------------------- 通话面板共享状态
    // 工具栏（dock）是唯一的状态源；左侧栏面板只是它的一个「大屏镜像」，
    // 用模块级 pub/sub 共享，避免两个组件各持一份互相不同步。
    const callStore = {
      state: {
        enabled: false,
        phaseLabel: '待启动',
        heard: '',
        reply: '',
        notice: '',
        level: 0,
        voiceName: '',
        rate: 0,
        speaking: false,
        hearing: '',
        inputChannel: 'main',
        history: [],
      },
      listeners: new Set(),
      seq: 0,
      actions: { toggle: null, cycleVoice: null, cycleRate: null, sample: null, openSettings: null, interrupt: null },
      notify() {
        callStore.listeners.forEach(function (fn) {
          try { fn(callStore.state); } catch (error) { /* ignore */ }
        });
      },
      set(patch) {
        let changed = false;
        Object.keys(patch).forEach(function (key) {
          if (callStore.state[key] !== patch[key]) changed = true;
        });
        if (!changed) return;
        callStore.state = Object.assign({}, callStore.state, patch);
        callStore.notify();
      },
      /** 正在说的那句（流式预览），定稿时清空并落成正式字幕行。 */
      setHear(text) {
        callStore.set({ hearing: String(text || '') });
      },
      /** 新的一句字幕（最新的排最上面，最多 6 条）；channel 区分主会话与 realchat。 */
      pushLine(who, text, channel) {
        const clean = String(text || '').trim();
        if (!clean) return;
        const chan = channel || 'main';
        callStore.seq += 1;
        const same = callStore.state.history.filter(function (line) { return (line.channel || 'main') === chan; });
        const others = callStore.state.history.filter(function (line) { return (line.channel || 'main') !== chan; });
        callStore.state = Object.assign({}, callStore.state, {
          history: [{ id: 'l' + callStore.seq, who: who, text: clean, channel: chan }]
            .concat(same).slice(0, 6).concat(others).slice(0, 12),
        });
        callStore.notify();
      },
      /** 回复是流式长出来的：同一条不断更新，换话题时另起一条。 */
      streamReply(text, channel) {
        const clean = cleanBubbleText(text);
        if (!clean) return;
        const chan = channel || 'main';
        const history = callStore.state.history.slice();
        const at = history.findIndex(function (line) { return (line.channel || 'main') === chan; });
        if (at >= 0 && history[at].who === 'dsh') {
          history[at] = { id: history[at].id, who: 'dsh', text: clean, channel: chan };
        } else {
          callStore.seq += 1;
          history.unshift({ id: 'l' + callStore.seq, who: 'dsh', text: clean, channel: chan });
        }
        callStore.state = Object.assign({}, callStore.state, { history: history.slice(0, 12) });
        callStore.notify();
      },
      clearHistory(channel) {
        const chan = channel || null;
        const history = chan
          ? callStore.state.history.filter(function (line) { return (line.channel || 'main') !== chan; })
          : [];
        callStore.state = Object.assign({}, callStore.state, { history: history });
        callStore.notify();
      },
      subscribe(fn) {
        callStore.listeners.add(fn);
        return function () { callStore.listeners.delete(fn); };
      },
    };

    /** 阶段 → 中文标签（工具条与左侧栏面板共用）。 */
    function phaseLabelOf(phase) {
      const map = {
        idle: '待启动',
        ready: '待你说',
        listening: '聆听中',
        recording: '在听你说',
        transcribing: '识别中',
        sending: '发送中',
        thinking: '等待回答',
        speaking: '朗读中',
      };
      return map[phase] || phase;
    }

    /**
     * 跨视图共享的语音设置。
     * 切到左侧栏「语音对话」时，会话视图卸载 → 工具条 dock 卸载，组件 state 全没了；
     * 把这些设置放模块级，两边读写同一份，面板上的设置按钮才不会「点了没反应」。
     */
    const UI_SETTINGS_KEY = 'dsh-speech-loop.settings';
    const uiSettings = (function () {
      const defaults = { bargeIn: true, autoListen: false, autoSend: true, textBox: true, readRealchat: true, gate: 0.006, corrections: '', voicePath: 'D:/大肥鱼/realchat' };
      try {
        const raw = window.localStorage.getItem(UI_SETTINGS_KEY);
        if (!raw) return defaults;
        const parsed = JSON.parse(raw);
        return {
          bargeIn: typeof parsed.bargeIn === 'boolean' ? parsed.bargeIn : defaults.bargeIn,
          autoListen: typeof parsed.autoListen === 'boolean' ? parsed.autoListen : defaults.autoListen,
          autoSend: typeof parsed.autoSend === 'boolean' ? parsed.autoSend : defaults.autoSend,
          readRealchat: typeof parsed.readRealchat === 'boolean' ? parsed.readRealchat : defaults.readRealchat,
          textBox: typeof parsed.textBox === 'boolean' ? parsed.textBox : defaults.textBox,
          gate: Number.isFinite(Number(parsed.gate)) ? Number(parsed.gate) : defaults.gate,
          voicePath: typeof parsed.voicePath === 'string' && parsed.voicePath.trim() ? parsed.voicePath : defaults.voicePath,
          corrections: typeof parsed.corrections === 'string' ? parsed.corrections : '',
        };
      } catch (error) {
        return defaults;
      }
    })();
    if (!uiSettings.corrections) {
      try { uiSettings.corrections = window.localStorage.getItem(CORRECTIONS_KEY) || ''; } catch (error) { /* ignore */ }
    }
    const uiSettingListeners = new Set();
    function patchUiSettings(patch) {
      Object.assign(uiSettings, patch || {});
      try {
        window.localStorage.setItem(UI_SETTINGS_KEY, JSON.stringify({
          bargeIn: uiSettings.bargeIn,
          autoListen: uiSettings.autoListen,
          autoSend: uiSettings.autoSend,
          textBox: uiSettings.textBox,
          gate: uiSettings.gate,
          readRealchat: uiSettings.readRealchat,
          voicePath: uiSettings.voicePath,
          corrections: uiSettings.corrections,
        }));
      } catch (error) { /* ignore */ }
      uiSettingListeners.forEach(function (fn) {
        try { fn(); } catch (error) { /* ignore */ }
      });
    }
    function useUiSettings() {
      const [, forceRender] = useState(0);
      useEffect(function () {
        const listener = function () { forceRender(function (n) { return n + 1; }); };
        uiSettingListeners.add(listener);
        return function () { uiSettingListeners.delete(listener); };
      }, []);
      return uiSettings;
    }

    /** 设置弹层：挂在 shell.overlay 上，任何视图都能打开（不依赖工具条是否挂载）。 */
    function voiceNameOf(voice) {
      if (!voice) return '';
      return String(voice.name || '') + (voice.tag ? ' · ' + voice.tag : '');
    }

    function SettingsModal() {
      const [state, setState] = useState(callStore.state);
      useEffect(function () { return callStore.subscribe(setState); }, []);
      const ui = useUiSettings();
      if (!state.settingsOpen) return null;
      const rowStyle = {
        display: 'flex', alignItems: 'center', gap: 8, width: '100%', boxSizing: 'border-box',
        padding: '8px 10px', margin: 0, border: 'none', borderRadius: 8, background: 'transparent',
        color: 'rgba(232,240,255,0.94)', fontSize: 12.5, textAlign: 'left', cursor: 'pointer',
      };
      const toggle = function (key) {
        return function () {
          const patch = {};
          patch[key] = !uiSettings[key];
          patchUiSettings(patch);
        };
      };
      const close = function () { callStore.set({ settingsOpen: false }); };
      const card = h('div', {
        onClick: function (event) { event.stopPropagation(); },
        style: {
          width: 320, maxHeight: '78vh', overflowY: 'auto', padding: '10px 10px 12px', borderRadius: 14,
          background: 'linear-gradient(180deg, #101c2e, #0b1524)',
          border: '1px solid rgba(140,180,235,0.22)',
          boxShadow: '0 24px 60px rgba(0,0,0,0.55)',
          color: 'rgba(232,240,255,0.94)',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', padding: '2px 6px 8px' } },
          h('span', { style: { flex: '1 1 auto', fontSize: 13, fontWeight: 600, letterSpacing: 0.3 } }, '语音设置'),
          h('button', {
            type: 'button', onClick: close,
            style: { border: 'none', background: 'transparent', color: 'rgba(176,194,220,0.9)', fontSize: 16, cursor: 'pointer', lineHeight: 1 },
            title: '关闭',
          }, '×')),
        h('button', { type: 'button', onClick: toggle('bargeIn'), style: rowStyle, title: '朗读时你一说话就停止朗读，并把这句话当作新输入' },
          h('span', { style: { flex: '1 1 auto' } }, '开口打断'),
          h('span', { style: { opacity: 0.8, color: ui.bargeIn ? 'rgba(140,240,196,0.98)' : 'rgba(150,168,196,0.85)' } }, ui.bargeIn ? '开' : '关')),
        h('button', { type: 'button', onClick: toggle('autoListen'), style: rowStyle, title: '开：麦克风常开，检测到说话自动开始' },
          h('span', { style: { flex: '1 1 auto' } }, '自动听（不用按键）'),
          h('span', { style: { opacity: 0.8, color: ui.autoListen ? 'rgba(140,240,196,0.98)' : 'rgba(150,168,196,0.85)' } }, ui.autoListen ? '开' : '关')),
        h('button', { type: 'button', onClick: toggle('autoSend'), style: rowStyle, title: '关：只写进草稿，你自己按回车' },
          h('span', { style: { flex: '1 1 auto' } }, '说完自动发送'),
          h('span', { style: { opacity: 0.8, color: ui.autoSend ? 'rgba(140,240,196,0.98)' : 'rgba(150,168,196,0.85)' } }, ui.autoSend ? '开' : '关')),
        h('button', { type: 'button', onClick: resetSpeechChannel, style: rowStyle, title: '清空正在念的内容并重新接收 realchat 回复' },
          h('span', { style: { flex: '1 1 auto' } }, '重开声音通道'),
          h('span', { style: { opacity: 0.8, color: 'rgba(140,240,196,0.98)' } }, '执行')),
        h('button', { type: 'button', onClick: toggle('textBox'), style: rowStyle, title: '在左侧面板底部显示打字输入框，敲字直接发到 realchat' },
          h('span', { style: { flex: '1 1 auto' } }, '打字输入框'),
          h('span', { style: { opacity: 0.8, color: ui.textBox ? 'rgba(140,240,196,0.98)' : 'rgba(150,168,196,0.85)' } }, ui.textBox ? '开' : '关')),
        h('button', { type: 'button', onClick: function () { toggle('readRealchat')(); resetSpeechChannel(); }, style: rowStyle, title: '开：realchat 的回复也念出来；关：只显示字幕不发声（切换时会重开声音通道）' },
          h('span', { style: { flex: '1 1 auto' } }, '朗读 realchat 回复'),
          h('span', { style: { opacity: 0.8, color: ui.readRealchat ? 'rgba(140,240,196,0.98)' : 'rgba(150,168,196,0.85)' } }, ui.readRealchat ? '开' : '关')),
        h('div', { style: { ...rowStyle, cursor: 'default' } },
          h('span', { style: { flex: '1 1 auto' } }, '音量门槛'),
          h('span', { style: { opacity: 0.7, minWidth: 42, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, ui.gate.toFixed(3)),
          h('input', {
            type: 'range', min: 0, max: 0.03, step: 0.001, value: ui.gate,
            onChange: function (event) { patchUiSettings({ gate: Number(event.target.value) || 0 }); },
            style: { width: 96, accentColor: '#5aa9ff' },
          })),
        h('div', { style: { height: 1, margin: '4px 8px', background: 'rgba(140,180,235,0.18)' } }),
        h('div', { style: { ...rowStyle, cursor: 'default', gap: 8 } },
          h('span', { style: { flex: '1 1 auto' } }, '朗读音色'),
          h('select', {
            value: state.voiceId || '',
            onChange: function (event) { if (callStore.actions.pickVoice) callStore.actions.pickVoice(event.target.value); },
            style: {
              maxWidth: 168, height: 26, borderRadius: 7, fontSize: 12,
              border: '1px solid rgba(140,180,235,0.28)', background: 'rgba(255,255,255,0.06)', color: 'rgba(232,240,255,0.94)',
            },
            title: '选择朗读音色',
          },
            (state.voiceOptions && state.voiceOptions.length
              ? state.voiceOptions
              : [{ id: '', name: state.voiceName || '加载中…' }]
            ).map(function (voice) {
              return h('option', { key: voice.id, value: voice.id }, voiceNameOf(voice) || voice.name);
            }))),
        h('div', { style: { ...rowStyle, cursor: 'default', gap: 8 } },
          h('span', { style: { flex: '1 1 auto' } }, '语速'),
          h('div', { style: { display: 'flex', gap: 4 } }, RATE_STEPS.map(function (step) {
            const active = Number(state.rate || 0) === step;
            return h('button', {
              key: step,
              type: 'button',
              onClick: function () { if (callStore.actions.setRate) callStore.actions.setRate(step); },
              style: {
                padding: '2px 7px', fontSize: 11.5, borderRadius: 7, cursor: 'pointer',
                border: '1px solid ' + (active ? 'rgba(124,196,255,0.65)' : 'rgba(140,180,235,0.22)'),
                background: active ? 'rgba(80,150,255,0.28)' : 'transparent',
                color: active ? '#e8f4ff' : 'rgba(196,214,236,0.85)',
              },
            }, '+' + step + '%');
          }))),
        h('button', { type: 'button', onClick: function () { if (callStore.actions.sample) callStore.actions.sample(); }, style: rowStyle, title: '试听当前音色' },
          h('span', { style: { flex: '1 1 auto' } }, '试听'),
          h('span', { style: { opacity: 0.6 } }, '▶')),
        h('div', { style: { height: 1, margin: '4px 8px', background: 'rgba(140,180,235,0.18)' } }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, padding: '8px 10px' } },
          h('span', { style: { fontSize: 12.5 } }, '语音工作区目录'),
          h('input', {
            type: 'text',
            value: ui.voicePath || '',
            placeholder: 'D:/大肥鱼/realchat',
            onChange: function (event) { patchUiSettings({ voicePath: event.target.value }); },
            style: {
              height: 28, borderRadius: 7, border: '1px solid rgba(140,180,235,0.22)',
              background: 'rgba(255,255,255,0.06)', color: 'rgba(232,240,255,0.94)', fontSize: 12, padding: '0 8px',
            },
          }),
          h('span', { style: { fontSize: 11, opacity: 0.6 } }, '面板只跟这个工作区里的会话往来；改完点一次「重连」')),
        h('div', { style: { height: 1, margin: '4px 8px', background: 'rgba(140,180,235,0.18)' } }),
        h('div', { style: { padding: '4px 10px 2px', opacity: 0.72, fontSize: 11 } }, '纠错词表（每行一条：错=>对）'),
        h('textarea', {
          value: ui.corrections,
          spellCheck: false,
          placeholder: '今日=>今天\n必计=>笔记',
          onChange: function (event) {
            patchUiSettings({ corrections: event.target.value });
            try { window.localStorage.setItem(CORRECTIONS_KEY, event.target.value); } catch (error) { /* ignore */ }
          },
          style: {
            width: '100%', boxSizing: 'border-box', minHeight: 72, maxHeight: 150,
            margin: '0 0 4px', padding: '6px 8px', borderRadius: 8, resize: 'vertical',
            fontFamily: 'inherit', fontSize: 12, lineHeight: 1.5,
            color: 'rgba(232,240,255,0.94)', background: 'rgba(255,255,255,0.06)',
            border: '1px solid rgba(140,180,235,0.2)',
          },
        }),
        state.notice ? h('div', { style: { padding: '4px 10px 0', fontSize: 11.5, color: 'rgba(255,180,170,0.95)' } }, state.notice) : null,
      );
      const overlay = h('div', {
        onClick: close,
        style: {
          position: 'fixed', inset: 0, zIndex: 2147483100,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(4,10,18,0.55)', backdropFilter: 'blur(2px)',
        },
      }, card);
      return ReactDOM && ReactDOM.createPortal ? ReactDOM.createPortal(overlay, document.body) : overlay;
    }

    function CallIcon() {
      return h('svg', {
        xmlns: 'http://www.w3.org/2000/svg',
        viewBox: '0 0 24 24',
        width: 20,
        height: 20,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('path', { key: 'a', d: 'M12 4v10' }),
        h('path', { key: 'b', d: 'M8.5 7v4a3.5 3.5 0 0 0 7 0V7' }),
        h('path', { key: 'c', d: 'M5 11a7 7 0 0 0 14 0' }),
        h('path', { key: 'd', d: 'M12 18v2' }),
      );
    }

    /** 声波反馈：跟着音量起伏；安静时收成一条细线。 */
    function Waveform(props) {
      const canvasRef = useRef(null);
      const levelRef = useRef(0);
      const activeRef = useRef(false);
      levelRef.current = Number(props.level) || 0;
      activeRef.current = Boolean(props.active);
      useEffect(function () {
        const canvas = canvasRef.current;
        if (!canvas || !canvas.getContext) return undefined;
        const ctx2d = canvas.getContext('2d');
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        let timer = null;
        let phase = 0;
        function resize() {
          const rect = canvas.getBoundingClientRect();
          canvas.width = Math.max(1, Math.round(rect.width * dpr));
          canvas.height = Math.max(1, Math.round(rect.height * dpr));
        }
        resize();
        let observer = null;
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(resize);
          observer.observe(canvas);
        }
        function draw() {
          const w = canvas.width;
          const h = canvas.height;
          ctx2d.clearRect(0, 0, w, h);
          const raw = levelRef.current;
          // RMS（0～0.3）放大成视觉振幅
          const amp = Math.max(0, Math.min(1, raw * 16));
          const active = activeRef.current;
          const mid = h / 2;
          const maxAmp = h * 0.36;
          const amplitude = active
            ? maxAmp * (0.05 + 0.95 * amp)
            : Math.max(1.1 * dpr, maxAmp * 0.012);
          const cycles = 2.6;
          const points = 180;
          ctx2d.beginPath();
          for (let i = 0; i <= points; i += 1) {
            const t = i / points;
            const x = t * w;
            const envelope = Math.sin(Math.PI * t);
            const wobble = 0.78 + 0.22 * Math.sin(phase * 0.65 + t * 6.4);
            const y = mid + Math.sin(t * Math.PI * 2 * cycles - phase) * amplitude * envelope * wobble;
            if (i === 0) ctx2d.moveTo(x, y);
            else ctx2d.lineTo(x, y);
          }
          const grad = ctx2d.createLinearGradient(0, 0, w, 0);
          grad.addColorStop(0, 'rgba(126,196,255,0.22)');
          grad.addColorStop(0.5, 'rgba(176,224,255,0.98)');
          grad.addColorStop(1, 'rgba(126,196,255,0.22)');
          ctx2d.strokeStyle = grad;
          ctx2d.lineWidth = Math.max(1.6 * dpr, (active ? 2.4 : 1.6) * dpr);
          ctx2d.lineJoin = 'round';
          ctx2d.lineCap = 'round';
          ctx2d.shadowBlur = active ? 12 * dpr : 0;
          ctx2d.shadowColor = 'rgba(126,196,255,0.5)';
          ctx2d.stroke();
          ctx2d.shadowBlur = 0;
        }

        timer = setInterval(function () {
          phase += 0.18;
          draw();
        }, 55);
        draw();
        return function () {
          if (timer) clearInterval(timer);
          if (observer) observer.disconnect();
        };
      }, []);
      return h('canvas', {
        ref: canvasRef,
        style: { width: '100%', height: '100%', display: 'block' },
      });
    }

    /** 一条字幕：新挂载时淡入。 */
    /** 字幕只留正文：去掉首尾空白、空行和连续换行，避免气泡里空一行。 */
    function cleanBubbleText(text) {
      return String(text == null ? '' : text)
        .replace(/\r/g, '')
        .split('\n')
        .map(function (line) { return line.replace(/[ \t]+$/g, ''); })
        .filter(function (line, index, lines) {
          return line.trim() !== '' || (index > 0 && index < lines.length - 1);
        })
        .join('\n')
        .replace(/\n{2,}/g, '\n')
        .trim();
    }

    function CallLine(props) {
      const [shown, setShown] = useState(false);
      useEffect(function () {
        const frame = requestAnimationFrame(function () { setShown(true); });
        return function () { cancelAnimationFrame(frame); };
      }, []);
      const isYou = props.who === 'you';
      const hot = props.hot === true;
      return h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          alignItems: isYou ? 'flex-end' : 'flex-start',
          margin: '0 0 14px',
          opacity: shown ? 1 : 0,
          transform: shown ? (hot ? 'translateY(0) scale(1.015)' : 'translateY(0)') : 'translateY(10px)',
          transition: 'opacity 280ms ease, transform 280ms ease',
        },
      },
        h('span', {
          key: 'who',
          style: {
            fontSize: 11,
            letterSpacing: 0.8,
            margin: '0 2px 5px',
            color: isYou ? 'rgba(140,240,196,0.72)' : 'rgba(150,168,196,0.66)',
          },
        }, isYou ? '你' : 'DSH'),
        h('div', {
          key: 'bubble',
          style: {
            maxWidth: '78%',
            padding: '13px 17px',
            borderRadius: isYou ? '16px 16px 5px 16px' : '16px 16px 16px 5px',
            background: isYou
              ? 'linear-gradient(160deg, rgba(48,112,255,0.34), rgba(26,70,186,0.26))'
              : 'rgba(255,255,255,0.075)',
            border: '1px solid ' + (isYou ? 'rgba(124,172,255,0.26)' : 'rgba(255,255,255,0.07)'),
            boxShadow: hot
              ? (isYou ? '0 10px 26px rgba(24,70,170,0.42)' : '0 6px 18px rgba(0,0,0,0.26)')
              : (isYou ? '0 8px 20px rgba(16,44,110,0.30)' : '0 4px 14px rgba(0,0,0,0.18)'),
            fontSize: 15.5,
            lineHeight: 1.65,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: isYou ? 'rgba(240,248,255,0.96)' : 'rgba(214,226,242,0.92)',
          },
        }, cleanBubbleText(props.text)),
      );
    }

    /** 左侧栏通话面板：只留字幕、声波与三个按钮。 */
    function CallPanel() {
      // 一进面板就把独立工作区/会话准备好，左栏才会出现 realchat
      useEffect(function () {
        void ensureVoiceChat().catch(function () {});
        return function () { callStore.set({ inputChannel: 'main' }); };
      }, []);
      const [state, setState] = useState(callStore.state);
      useEffect(function () { return callStore.subscribe(setState); }, []);
      const ui = useUiSettings();
      const audioBadge = h('div', {
        key: 'audiobadge',
        style: {
          position: 'absolute', left: 14, top: 10, zIndex: 5,
          padding: '3px 9px', borderRadius: 999,
          background: 'rgba(10, 22, 40, 0.72)',
          border: '1px solid rgba(124, 172, 255, 0.22)',
          color: 'rgba(190, 214, 246, 0.92)',
          fontSize: 10.5, letterSpacing: 0.3,
          pointerEvents: 'none',
        },
      }, '并行音频 ' + (state.audioActive || 0) + ' · 已念 ' + (state.saidCount || 0));
      const [typed, setTyped] = useState('');
      const inputRef = useRef(null);
      const sendTyped = function () {
        const text = String(typed || '').trim();
        if (!text) return;
        setTyped('');
        callStore.pushLine('you', text, 'realchat');
        void (async function () {
          try {
            await sendToVoiceChat(text);
            callStore.set({ vcStep: '打字投递 ok' });
          } catch (error) {
            const detail = error && error.message ? error.message : String(error);
            callStore.set({ notice: 'realchat 投递失败：' + detail });
          }
        })();
      };
      const listening = state.enabled && (state.phaseLabel === '在听你说' || state.phaseLabel === '聆听中' || state.phaseLabel === '识别中' || state.phaseLabel === '等待回答');
      // 正在说的那句（流式预览）单独一条，定稿后并入 history
      const live = String(state.hearing || '').trim();
      const rcHistory = (state.history || []).filter(function (line) { return (line.channel || 'main') === 'realchat'; });
      const lines = (live ? [{ id: 'hearing', who: 'you', text: live, channel: 'realchat' }] : []).concat(rcHistory);
      // 面板这边的「我」气泡属于 realchat 通道
      // 居中堆叠：最新的在最下面（视觉中心），越旧越往上、越淡
      const ordered = lines.slice().reverse();
      const newestIndex = ordered.length - 1;
      return h('div', {
        style: {
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          minHeight: 0,
          background: 'linear-gradient(180deg, #0d1b2e, #0a1322)',
          color: '#e9f1ff',
          padding: '10px 18px 14px',
          boxSizing: 'border-box',
        },
      },
        audioBadge,
        // 字幕区：新的在上，只留最近几条
        h('div', {
          key: 'lines',
          style: {
            flex: '1 1 auto',
            minHeight: 0,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            padding: '0 34px',
            maskImage: 'linear-gradient(180deg, transparent 0, rgba(0,0,0,0.28) 10%, rgba(0,0,0,0.72) 34%, #000 62%, #000 100%)',
            WebkitMaskImage: 'linear-gradient(180deg, transparent 0, rgba(0,0,0,0.28) 10%, rgba(0,0,0,0.72) 34%, #000 62%, #000 100%)',
          },
        },
          lines.length
            ? h('div', {
              style: {
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'flex-end',
                minHeight: '100%',
                paddingBottom: 92,
              },
            }, ordered.map(function (line, index) {
              const distance = newestIndex - index;
              // 旧消息逐层淡出：透明度、模糊与位移一起过渡，像往上飘散
              const fade = Math.min(1, distance * 0.18);
              const opacity = distance === 0 ? 1 : Math.max(0.04, 0.62 * (1 - fade));
              const blur = distance === 0 ? 0 : Math.min(2.6, 0.62 * distance);
              const lift = Math.min(distance, 6) * 3;
              const scale = distance === 0 ? 1 : Math.max(0.94, 1 - distance * 0.012);
              return h('div', {
                key: line.id,
                style: {
                  opacity: opacity,
                  transform: 'translateY(-' + lift + 'px) scale(' + scale + ')',
                  transformOrigin: 'center bottom',
                  transition: 'opacity 420ms ease, transform 420ms ease, filter 420ms ease',
                  filter: (distance === 0 ? 'saturate(1.06)' : 'saturate(0.92)') + (blur > 0 ? ' blur(' + blur + 'px)' : ''),
                  pointerEvents: 'none',
                },
              }, h(CallLine, { who: line.who, text: line.text, hot: distance === 0 }));
            }))
            : h('div', {
              style: { fontSize: 12.5, opacity: 0.34, paddingTop: 8 },
            }, state.enabled ? '说吧，边说边出字' : '还没进入语音'),
        ),
        // 正中品牌标：只在没有字幕时更明显，有字幕时退成淡淡的水印
        h('img', {
          key: 'brand',
          src: BRAND_LOGO,
          alt: 'DeepSeek Harness',
          draggable: false,
          style: {
            position: 'absolute', left: '50%', top: '50%',
            width: 'min(58%, 300px)', transform: 'translate(-50%, -50%)',
            opacity: lines.length ? 0.1 : 0.3,
            mixBlendMode: 'screen',
            pointerEvents: 'none',
            userSelect: 'none',
            transition: 'opacity 320ms ease',
            zIndex: 0,
          },
        }),
        // 声波
        h('div', {
          key: 'wave',
          style: { flex: '0 0 auto', height: 104, margin: '2px 0 8px' },
        }, h(Waveform, { level: state.level, active: listening || state.speaking })),
        state.notice ? h('div', {
          key: 'notice',
          style: { flex: '0 0 auto', margin: '0 0 8px', fontSize: 11.5, lineHeight: 1.5, color: 'rgba(255,176,164,0.95)' },
        }, state.notice) : null,
        h('div', {
          key: 'audiocount',
          style: { flex: '0 0 auto', margin: '0 0 4px', fontSize: 10.5, lineHeight: 1.4, letterSpacing: 0.2, color: 'rgba(150,180,215,0.72)' },
        }, '并行音频 ' + (state.audioActive || 0) + ' · 已念 ' + (state.saidCount || 0) + (state.lastAudioInfo ? ' · ' + state.lastAudioInfo : '')),
        state.vcStep ? h('div', {
          key: 'vcstep',
          style: { flex: '0 0 auto', margin: '0 0 6px', fontSize: 10.5, lineHeight: 1.4, letterSpacing: 0.2, color: 'rgba(150,180,215,0.72)' },
        }, '投递：' + state.vcStep) : null,
        // 打字输入框（设置里可关）：敲字直接发到 realchat
        ui.textBox ? h('div', {
          key: 'typebox',
          style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 10px' },
        },
          h('input', {
            ref: inputRef,
            value: typed,
            onChange: function (event) { setTyped(event.target.value); },
            onKeyDown: function (event) {
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendTyped(); }
            },
            placeholder: '打字，回车发到 realchat',
            spellCheck: false,
            style: {
              flex: '1 1 auto', minWidth: 0, height: 34, boxSizing: 'border-box',
              padding: '0 12px', borderRadius: 10,
              border: '1px solid rgba(124,172,255,0.22)',
              background: 'rgba(255,255,255,0.06)',
              color: 'rgba(232,240,255,0.95)', fontSize: 13.5, outline: 'none',
            },
          }),
          h('button', {
            type: 'button',
            onClick: sendTyped,
            style: {
              flex: '0 0 auto', height: 34, padding: '0 14px', borderRadius: 10, cursor: 'pointer',
              border: '1px solid rgba(124,172,255,0.26)',
              background: 'linear-gradient(160deg, rgba(48,112,255,0.34), rgba(26,70,186,0.26))',
              color: 'rgba(226,238,255,0.95)', fontSize: 13, fontWeight: 600,
            },
          }, '发送'),
        ) : null,
        // 底部：左「打断」／中「进入语音」／右「重连 · 设置」
        h('div', {
          key: 'foot',
          style: {
            flex: '0 0 auto',
            display: 'grid',
            gridTemplateColumns: '1fr auto 1fr',
            alignItems: 'center',
            gap: 10,
            paddingTop: 4,
          },
        },
          h('button', {
            key: 'barge',
            type: 'button',
            onClick: function () { if (callStore.actions.interrupt) callStore.actions.interrupt(); },
            style: {
              justifySelf: 'start',
              border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
              fontSize: 13.5, color: 'rgba(176,194,220,0.85)',
            },
          }, '打断'),
          h('button', {
            key: 'toggle',
            type: 'button',
            onClick: function () {
              const actions = callStore.actions;
              if (state.enabled) { if (actions.toggle) actions.toggle(); return; }
              if (actions.toggle) actions.toggle();
              // 进入语音后再自动开始收音，面板上只有一个按钮
              callStore.set({ inputChannel: 'realchat' });
              try { const sp = voiceChatSpeaker(); if (sp.unlock) sp.unlock(); } catch (error) { /* ignore */ }
              setTimeout(function () { if (actions.startTalking) void actions.startTalking(); }, 240);
            },
            style: {
              justifySelf: 'center',
              border: state.enabled ? '1px solid rgba(120,230,180,0.42)' : '1px solid rgba(150,205,255,0.5)',
              borderRadius: 999,
              padding: '11px 30px',
              cursor: 'pointer',
              fontSize: 17,
              fontWeight: 600,
              letterSpacing: 0.6,
              fontFamily: 'inherit',
              lineHeight: 1.1,
              color: state.enabled ? 'rgba(186,255,222,0.98)' : '#f2f8ff',
              background: state.enabled
                ? 'linear-gradient(160deg, rgba(40,150,110,0.55), rgba(18,90,70,0.45))'
                : 'linear-gradient(160deg, rgba(70,150,255,0.95), rgba(38,96,210,0.9))',
              boxShadow: state.enabled
                ? '0 6px 20px rgba(30,160,120,0.25)'
                : '0 8px 26px rgba(52,122,255,0.45), inset 0 1px 0 rgba(255,255,255,0.28)',
              transition: 'transform 160ms ease, box-shadow 200ms ease, background 200ms ease',
            },
            onMouseEnter: function (event) { event.currentTarget.style.transform = 'translateY(-1px) scale(1.02)'; },
            onMouseLeave: function (event) { event.currentTarget.style.transform = 'none'; },
          }, state.enabled ? '退出语音' : '进入语音'),
          h('div', {
            key: 'right',
            style: { justifySelf: 'end', display: 'flex', alignItems: 'center', gap: 14 },
          },
            h('button', {
              key: 'relink',
              type: 'button',
              title: '重新接到 realchat 工作区里最新的会话',
              onClick: function () {
                try { void reconnectVoiceChat(); } catch (error) { /* ignore */ }
              },
              style: {
                border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
                fontSize: 13.5, color: 'rgba(176,194,220,0.85)',
              },
            }, '重连'),
            h('button', {
              key: 'settings',
              type: 'button',
              title: '音色、语速、纠错词表都在这里',
              onClick: function () {
                try {
                  if (callStore.actions.openSettings) callStore.actions.openSettings();
                  else callStore.set({ notice: '设置面板还没准备好，再说一句试试' });
                } catch (error) {
                  callStore.set({ notice: '设置面板打开失败：' + (error && error.message ? error.message : String(error)) });
                }
              },
              style: {
                border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
                fontSize: 13.5, color: 'rgba(176,194,220,0.85)',
              },
            }, '设置'),
          ),
        ),
      );
    }

    function VoiceDock(props) {
      const rt = props.rt || {};
      // 从左侧栏面板回来后要接着上一次的状态，所以初值读共享 store
      const [enabled, setEnabled] = useState(function () { return Boolean(callStore.state.enabled); });
      const [phase, setPhase] = useState(function () { return callStore.state.enabled ? 'ready' : 'idle'; });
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
      // 这些设置放模块级（见 uiSettings）：切到左侧栏面板时 dock 会卸载，
      // 组件 state 会跟着消失，面板上的设置就改不动了。
      const ui = useUiSettings();
      const autoListen = ui.autoListen;
      const setAutoListen = (value) => patchUiSettings({ autoListen: typeof value === 'function' ? Boolean(value(uiSettings.autoListen)) : Boolean(value) });
      const autoListenRef = useRef(false);
      autoListenRef.current = autoListen;
      const autoSend = ui.autoSend;
      const setAutoSend = (value) => patchUiSettings({ autoSend: typeof value === 'function' ? Boolean(value(uiSettings.autoSend)) : Boolean(value) });
      const autoSendRef = useRef(true);
      autoSendRef.current = autoSend;
      // 发送是即时的：定稿后直接回车，没有撤销窗口
      // 纠错词表：识别后按 `错=>对` 规则替换同音错字
      const corrections = ui.corrections;
      const setCorrections = (value) => patchUiSettings({ corrections: String(value == null ? '' : value) });
      const correctionsRef = useRef(corrections);
      correctionsRef.current = corrections;
      // 开口打断：朗读时你一说话就立刻停，并把这句当成新的一句话。
      const bargeInOn = ui.bargeIn;
      const setBargeInOn = (value) => patchUiSettings({ bargeIn: typeof value === 'function' ? Boolean(value(uiSettings.bargeIn)) : Boolean(value) });
      const bargeInRef = useRef(true);
      bargeInRef.current = bargeInOn;
      // 朗读时右下角的字幕浮层
      // 设置面板（工具栏只留必要按钮，其余配置都收进这里）
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [settingsPos, setSettingsPos] = useState(null);
      const settingsButtonRef = useRef(null);
      const settingsPanelRef = useRef(null);
      // 音量门槛：低于这个 RMS 的片段不送识别，挡环境音与音乐
      const gate = ui.gate;
      const setGate = (value) => patchUiSettings({ gate: Number.isFinite(Number(value)) ? Number(value) : 0 });
      const gateRef = useRef(0.006);
      gateRef.current = gate;

      const enabledRef = useRef(Boolean(callStore.state.enabled));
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
        speakerRef.current = sharedSpeaker();
        speakerHooks.onState = (next) => {
          setPhase((current) => (current === 'transcribing' || current === 'sending' || current === 'thinking' ? current : next));
          // 朗读期间把麦克风打开（只做音量监听 + 环形缓冲），这样开口就能打断
          if (next === 'speaking' && bargeInRef.current && sessionRef.current && !sessionRef.current.stream) {
            void sessionRef.current.start();
          }
        };
        speakerHooks.onFailure = (message) => { setNotice(message); pushTrace('✗ ' + message); };
        speakerHooks.onInfo = (message) => { pushTrace(message); };
      }
      useEffect(() => () => {
        if (speakerHooks.onState && speakerRef.current === sharedSpeakerRef) {
          speakerHooks.onState = null;
          speakerHooks.onFailure = null;
          speakerHooks.onInfo = null;
        }
      }, []);

      // 挂载时预取音色清单，让按钮直接显示当前音色与序号
      useEffect(() => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        speaker.ensureVoices().then(() => {
          const current = speaker.currentVoice();
          const position = speaker.voicePosition();
          if (current) setVoiceName(current.name + ' ' + (position.index + 1) + '/' + position.total);
          setRateLabel(speaker.getRate());
          const list = speaker.list();
          if (list && list.length) callStore.set({ voiceOptions: list, voiceId: current && current.id ? current.id : '' });
        }).catch(() => {});
      }, []);

      const pushReply = useCallback((raw) => {
        const store = storeRef.current;
        // 面板在用 realchat 通道时，主会话的回复不在这里念，避免两条通道同时出声
        if ((callStore.state.inputChannel || 'main') === 'realchat') {
          store.text = String(raw || '');
          store.cursor = store.text.length;
          return;
        }
        const text = String(raw || '');
        if (store.text !== text) pushTrace('回复 ' + text.length + ' 字 · on=' + enabledRef.current);
        // 换了新的回复（不再是同一段文本的延续），游标归零
        if (store.text && !text.startsWith(store.text)) store.cursor = 0;
        store.text = text;
        setReplyPreview(text);
        if (!enabledRef.current) { store.cursor = text.length; return; }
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
              pushTrace('念[main] ' + spoken.length + ' 字');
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

      /** 只把一句话写进输入框（不发送）。返回是否写成。 */
      const writeDraft = useCallback(async (text) => {
        const actions = inputRef.current;
        if (!actions) { setNotice('输入框不可用'); return false; }
        let written = false;
        try {
          if (actions.captureInsertion && actions.insertText) {
            const span = actions.captureInsertion();
            written = actions.insertText(text, span) === true;
          }
        } catch (error) { written = false; }
        if (!written && actions.setDraft) { actions.setDraft(text); written = true; }
        pushTrace('写入方式 ' + (written ? 'insertText/setDraft' : '失败'));
        return written;
      }, []);

      /** 真正按下回车（草稿已在输入框里）。 */
      const submitNow = useCallback(async () => {
        const actions = inputRef.current;
        if (!actions || !actions.submit) { setNotice('输入框不可用'); setPhase('ready'); return; }
        setPhase('sending');
        try {
          const before = inputStateRef.current;
          pushTrace('草稿 ' + (before ? before.draft.length : -1) + ' 字 · phase ' + (before ? before.phase : '?'));
          actions.submit();
          await new Promise((resolve) => setTimeout(resolve, 240));
          const after = inputStateRef.current;
          pushTrace('提交后 草稿 ' + (after ? after.draft.length : -1) + ' 字 · phase ' + (after ? after.phase : '?'));
          setPhase('thinking');
        } catch (error) {
          setNotice('发送失败：' + (error && error.message ? error.message : String(error)));
          setPhase('ready');
        }
      }, []);

      /** 定稿后直接回车发送（没有倒计时，不再有撤销窗口）。 */
      const sendImmediately = useCallback(() => {
        setPhase('sending');
        setNotice('');
        void submitNow();
      }, [submitNow]);

      /**
       * 流式识别的定稿回调：纠错 → 写草稿 → 立即回车。
       * 句尾说了「over / 欧沃 / 完毕」时，不管自动发送有没有开都直接发。
       */
      const handleFinal = useCallback((text, meta) => {
        // 新一句进来先掐掉还没念完的旧队列，避免旧回复压在新回复上
        if (speakerRef.current) { try { speakerRef.current.cancel(); } catch (error) { /* ignore */ } }
        const stripped = stripSendWord(String(text || ''));
        const forceSend = Boolean((meta && meta.force) || stripped.changed);
        const corrected = applyCorrections(stripped.text, parseCorrections(correctionsRef.current));
        if (!corrected) { setNotice('没听清，再说一次？'); setPhase('listening'); return; }
        setHeard(corrected);
        callStore.setHear('');
        const channel = callStore.state.inputChannel || 'main';
        callStore.pushLine('you', corrected, channel);
        setNotice('');
        void (async () => {
          setPhase('thinking');
          if (channel === 'realchat') {
            try {
              await sendToVoiceChat(corrected);
              pushTrace('发往 realchat · ' + corrected.length + ' 字');
              return;
            } catch (error) {
              const detail = error && error.message ? error.message : String(error);
              setNotice('realchat 投递失败：' + detail);
              setPhase('listening');
              return;
            }
          }
          const ok = await writeDraft(corrected);
          if (!ok) { setNotice('写不进输入框'); setPhase('listening'); return; }
          if (!forceSend && !autoSendRef.current) {
            setNotice('已写进草稿，按回车发送');
            setPhase('ready');
            return;
          }
          sendImmediately();
        })();
      }, [writeDraft, sendImmediately]);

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

      // realchat 的回复走独立通道（onVoiceChatReply，已在模块级接线），这里只兜底补一次
      useEffect(() => {
        voiceChat.onText = onVoiceChatReply;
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
          onLevel: (value) => { setLevel(value); callStore.set({ level: value }); },
          onTrace: (message) => pushTrace(message),
          onState: (next) => {
            if (next === 'recording') setPhase('recording');
            else if (next === 'processing') setPhase('transcribing');
            else if (enabledRef.current) setPhase((current) => (current === 'transcribing' ? current : 'ready'));
            const mapped = next === 'recording' ? 'recording' : next === 'processing' ? 'transcribing' : (enabledRef.current ? 'ready' : 'idle');
            callStore.set({ phaseLabel: phaseLabelOf(mapped) });
          },
          onInterim: (text) => {
            setHeard(text);
            callStore.setHear(text);
          },
          onFinal: (text, meta) => { handleFinal(text, meta); },
          onBargeIn: () => {
            if (!bargeInRef.current) return;
            if (speakerRef.current) speakerRef.current.cancel();
            pushTrace('开口打断：停止朗读，开始收音');
            const current = sessionRef.current;
            if (current && current.forceStart) { void current.forceStart(); } else { setPhase('listening'); }
          },
          onError: (message) => setNotice(message),
          isSpeaking: () => (speakerRef.current ? speakerRef.current.isSpeaking() : false),
          autoListen: () => uiSettings.autoListen,
          gate: () => uiSettings.gate,
          bargeIn: () => uiSettings.bargeIn,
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

      const setRateTo = useCallback((next) => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        const applied = speaker.setRate(next);
        setRateLabel(applied);
        callStore.set({ rate: applied });
        setHint('语速 +' + applied + '%');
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

      /** 按 id 选音色（设置面板里的下拉用，不关设置、不弹菜单）。 */
      const pickVoiceById = useCallback((id) => {
        const speaker = speakerRef.current;
        if (!speaker || !id) return;
        speaker.ensureVoices().then(() => {
          const list = speaker.list();
          const found = list.filter(function (item) { return item.id === id; })[0];
          if (!found) return;
          speaker.select(found.id);
          const position = speaker.voicePosition();
          setVoiceName(found.name + ' ' + (position.index + 1) + '/' + position.total);
          callStore.set({ voiceName: voiceNameOf(found), voiceId: found.id, hearing: '' });
          setHint('朗读音色：' + found.name + (found.tag ? ' · ' + found.tag : ''));
        }).catch(function () { /* ignore */ });
      }, []);

      /** 换下一个音色（左侧栏面板的「换音色」用，等价于点菜单里的下一项）。 */
      const cycleVoice = useCallback(() => {
        const speaker = speakerRef.current;
        if (!speaker) return;
        const list = speaker.list();
        if (!list || !list.length) return;
        const position = speaker.voicePosition();
        const next = list[(position.index + 1) % list.length];
        chooseVoice(next);
      }, [chooseVoice]);

      /** 打开设置面板：优先贴着工具条「设置」按钮，从侧栏打开时居中偏上。 */
      const openSettings = useCallback(() => {
        const speakerNow = speakerRef.current;
        if (speakerNow && speakerNow.ensureVoices) {
          speakerNow.ensureVoices().then(function () {
          const list = speakerNow.list();
          setMenuVoices(list);
          const current = speakerNow.currentVoice ? speakerNow.currentVoiceInfo() : null;
          callStore.set({ voiceOptions: list, voiceId: current && current.id ? current.id : '' });
        }).catch(function () {});
        }
        const button = settingsButtonRef.current;
        const width = 268;
        if (button && button.getBoundingClientRect) {
          const rect = button.getBoundingClientRect();
          const height = 268;
          const left = Math.max(8, Math.min(Math.round(rect.right - width), window.innerWidth - width - 8));
          const top = Math.max(8, Math.round(rect.top - height - 8));
          setSettingsPos({ left: left, top: top, width: width });
        } else {
          const wide = 300;
          setSettingsPos({
            left: Math.max(8, Math.round((window.innerWidth - wide) / 2)),
            top: Math.max(12, Math.round(window.innerHeight * 0.18)),
            width: wide,
          });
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
          callStore.set({ enabled: false, phaseLabel: phaseLabelOf('idle') });
          void stop();
        } else {
          unlockAudio();
          enabledRef.current = true;
          // 进入语音时把游标推到当前回复末尾，避免把历史答案重新念一遍
          const store = storeRef.current;
          store.text = store.text || '';
          store.cursor = store.text.length;
          setEnabled(true);
          callStore.set({ enabled: true, phaseLabel: phaseLabelOf('ready') });
          // 新的一场对话：面板里清空上一轮的字幕
          callStore.clearHistory('main');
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

      // 左侧栏面板通过 callStore.actions 反过来操作工具栏。
      useEffect(() => {
        callStore.actions.toggle = toggle;
        callStore.actions.cycleVoice = cycleVoice;
        callStore.actions.cycleRate = cycleRate;
        callStore.actions.setRate = setRateTo;
        callStore.actions.pickVoice = pickVoiceById;
        callStore.actions.sample = sampleVoice;
        callStore.actions.openSettings = function () {
          try {
            callStore.set({ settingsOpen: true, notice: '' });
          } catch (error) {
            callStore.set({ notice: '设置面板打开失败：' + (error && error.message ? error.message : String(error)) });
          }
        };
        callStore.actions.openSettingsDock = openSettings;
        callStore.actions.startTalking = manualToggle;
        callStore.actions.interrupt = () => {
          if (speakerRef.current) speakerRef.current.cancel();
          setPhase('ready');
        };
        // 注意：这里故意不清空 actions。切到左侧栏面板时工具条会卸载，
        // 但面板仍要靠这些闭包开麦/打断；闭包持有的是 ref，卸载后照样能跑。
        return function () {};
      }, [toggle, cycleVoice, cycleRate, sampleVoice, openSettings]);

      // 回复流式长出来时同步给面板（同一条不断更新）。
      useEffect(() => {
        if (replyPreview) callStore.streamReply(replyPreview, 'main');
      }, [replyPreview]);

      // 把工具栏状态同步给左侧栏通话面板。
      useEffect(() => {
        const phaseLabel = {
          idle: '待启动',
          ready: '待你说',
          listening: '聆听中',
          recording: '在听你说',
          transcribing: '识别中',
          sending: '发送中',
          thinking: '等待回答',
          speaking: '朗读中',
        }[phase] || phase;
        callStore.set({
          enabled: enabled,
          phaseLabel: phaseLabel,
          heard: heard,
          reply: storeRef.current.text || '',
          notice: notice,
          level: level,
          voiceName: voiceName,
          rate: rateLabel,
          speaking: phase === 'speaking',
        });
      }, [enabled, phase, heard, notice, level, voiceName, rateLabel, replyPreview]);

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
        enabled ? h('button', { type: 'button', onClick: function () { callStore.set({ inputChannel: 'main' }); void manualToggle(); }, style: buttonStyle(phase === 'recording') }, phase === 'recording' ? '说完了' : '开始说') : null,
        heard ? h('span', { style: { opacity: 0.85, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: heard }, '我：' + heard) : null,
        enabled && replyPreview ? h('span', { style: { opacity: 0.6, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '答：' + replyPreview) : null,
        window.localStorage.getItem('dsh-speech-loop.trace') === '1' ? h('pre', { style: { flex: '1 1 100%', margin: 0, opacity: 0.5, fontFamily: 'monospace', fontSize: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.35, maxHeight: 96, overflow: 'hidden' }, title: trace.join('\n') }, trace.slice(-5).join('\n')) : null,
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
        h('div', { style: { ...rowBase, cursor: 'default', gap: 8 } },
          h('span', { style: { flex: '1 1 auto' } }, '朗读音色'),
          h('select', {
            value: (function () {
              const speaker = speakerRef.current;
              const current = speaker && speaker.currentVoiceInfo ? speaker.currentVoiceInfo() : null;
              if (current && current.id) return current.id;
              const list = menuVoices || [];
              const hit = list.filter(function (item) { return voiceName && voiceName.indexOf(item.name) === 0; })[0];
              return hit ? hit.id : '';
            })(),
            onChange: (event) => { pickVoiceById(event.target.value); },
            style: {
              maxWidth: 150, height: 26, borderRadius: 7, fontSize: 12,
              border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(255,255,255,0.06)', color: '#e8f4ff',
            },
            title: '选择朗读音色',
          },
            (menuVoices && menuVoices.length
              ? menuVoices
              : [{ id: '', name: '加载中…' }]
            ).map(function (voice) {
              return h('option', { key: voice.id, value: voice.id }, voice.name + (voice.tag ? ' · ' + voice.tag : ''));
            }))),
        h('div', { style: { ...rowBase, cursor: 'default', gap: 8 } },
          h('span', { style: { flex: '1 1 auto' } }, '语速'),
          h('div', { style: { display: 'flex', gap: 4 } }, RATE_STEPS.map(function (step) {
            const active = step === rateLabel;
            return h('button', {
              key: step,
              type: 'button',
              onClick: () => setRateTo(step),
              style: {
                padding: '2px 7px', fontSize: 11.5, borderRadius: 7, cursor: 'pointer',
                border: '1px solid ' + (active ? 'rgba(124,196,255,0.65)' : 'rgba(255,255,255,0.14)'),
                background: active ? 'rgba(80,150,255,0.28)' : 'transparent',
                color: active ? '#e8f4ff' : 'rgba(196,214,236,0.85)',
              },
            }, '+' + step + '%');
          }))),
        toggleRow('试听当前音色', false, () => { setSettingsOpen(false); sampleVoice(); }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, padding: '7px 0' } },
          h('span', { style: { fontSize: 12.5, color: 'rgba(206,219,238,0.9)' } }, '语音工作区目录'),
          h('input', {
            type: 'text',
            value: ui.voicePath || '',
            placeholder: 'D:/大肥鱼/realchat',
            onChange: (event) => patchUiSettings({ voicePath: event.target.value }),
            onBlur: () => { voiceChat.ready = null; voiceChat.face = null; voiceChat.sessionId = null; },
            style: { height: 30, borderRadius: 8, border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.06)', color: '#e8f4ff', fontSize: 12.5, padding: '0 9px' },
          }),
          h('span', { style: { fontSize: 11, opacity: 0.6 } }, '面板只跟这个工作区里的会话往来；改完点一次「重连」'),
        ),
        h('div', { style: { height: 1, margin: '4px 6px', background: 'var(--dsw-alias-border-subtle, rgba(127,127,127,0.24))' } }),
        h('div', { style: { padding: '2px 8px 4px', opacity: 0.7, fontSize: 11 } }, '纠错词表（每行一条：错=>对）'),
        h('textarea', {
          value: corrections,
          spellCheck: false,
          placeholder: '今日=>今天\n必计=>笔记',
          onChange: (event) => {
            const next = event.target.value;
            setCorrections(next);
            try { window.localStorage.setItem(CORRECTIONS_KEY, next); } catch (error) { /* ignore */ }
          },
          style: {
            width: '100%', boxSizing: 'border-box', minHeight: 74, maxHeight: 160,
            margin: '0 0 4px', padding: '6px 8px', borderRadius: 8, resize: 'vertical',
            fontFamily: 'inherit', fontSize: 12, lineHeight: 1.5,
            color: 'var(--dsw-alias-text-primary, inherit)',
            background: 'rgba(127,127,127,0.10)',
            border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,0.3))',
          },
        })) : null;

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
      inject: ['slots', 'sessions', 'workspaces'],
      apply(ctx) {
        // remote.speech 是「点号服务名」，必须在 inject 里显式声明才能读；
        // 用 ctx.inject 延迟绑定：语音输入插件没启用时本插件仍然照常挂载，只是朗读/识别不可用。
        const rt = {
          speech: null,
          /** 从左侧栏面板点「设置」：先切回会话视图（设置面板挂在工具条上），再打开它。 */
          openSettingsView: function () {
            try {
              if (ctx.layout && typeof ctx.layout.selectPanel === 'function') ctx.layout.selectPanel('conversation');
            } catch (error) { /* ignore */ }
            setTimeout(function () {
              if (callStore.actions.openSettings) callStore.actions.openSettings();
            }, 180);
          },
          getSessions() { try { return ctx.sessions || null; } catch (error) { return null; } },
          getWorkspaces() { try { return ctx.workspaces || null; } catch (error) { return null; } },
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
        rtRef = rt;
        callStore.actions.openSettingsView = rt.openSettingsView;
        // 设置弹层挂在 shell.overlay：不管当前是会话还是左栏「语音对话」，都能打开。
        try {
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'speech-loop-settings',
            order: 90,
          }, SettingsModal));
        } catch (error) {
          console.error('[speech-loop] shell.overlay register failed', error);
        }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'speech-loop',
          order: 20,
          inject: () => ({ rt }),
        }, function VoiceDockGuarded(props) {
          return h(ProbeBar, null, h(VoiceDock, props));
        }));
        // 左侧栏：一个面板图标 + 同名 main 面板（豆包通话风格的对话大屏）
        try {
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'speech-loop',
            order: 45,
            label: '语音对话',
          }, CallIcon));
        } catch (error) {
          console.error('[speech-loop] sidebar.panellist register failed', error);
        }
        try {
          ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: 'speech-loop',
          }, CallPanel));
        } catch (error) {
          console.error('[speech-loop] main panel register failed', error);
        }
      },
    };
  },
});
