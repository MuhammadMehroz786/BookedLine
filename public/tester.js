// Browser test call. Captures the mic and plays the agent through two AudioWorklets:
//  - "mic": resamples the mic to the call rate and encodes 20 ms frames (16-bit PCM for HD, G.711 mu-law for phone)
//  - "player": a jitter buffer that resamples the agent's audio to the device rate and plays it continuously
// HD (24 kHz PCM) is the default; phone mode sends exactly what a Twilio call carries (8 kHz mu-law).
(function () {
  'use strict';

  // ---- G.711 mu-law decode table
  const MU = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    let s = (((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 7);
    s -= 0x84;
    MU[i] = (u & 0x80 ? -s : s) / 32768;
  }

  const WORKLETS = `
    const BIAS = 0x84, CLIP = 32635;
    function mulaw(s) {
      let sign = (s >> 8) & 0x80;
      if (sign) s = -s;
      if (s > CLIP) s = CLIP;
      s += BIAS;
      let exp = 7;
      for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1);
      return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
    }

    // Mic -> call rate, 20 ms frames. Averages input samples per output sample (simple anti-aliasing).
    class Mic extends AudioWorkletProcessor {
      constructor(opts) {
        super();
        const o = opts.processorOptions;
        this.kind = o.kind; this.rate = o.rate;
        this.step = sampleRate / o.rate;
        this.n = o.rate / 50;
        this.buf = new Int16Array(this.n); this.i = 0;
        this.acc = 0; this.cnt = 0; this.pos = 0; this.level = 0;
      }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (!ch) return true;
        for (let k = 0; k < ch.length; k++) {
          this.acc += ch[k]; this.cnt++; this.pos += 1;
          if (this.pos >= this.step) {
            this.pos -= this.step;
            const v = Math.max(-1, Math.min(1, this.acc / this.cnt));
            this.acc = 0; this.cnt = 0;
            this.level = Math.max(this.level * 0.997, Math.abs(v));
            this.buf[this.i++] = Math.round(v * 32767);
            if (this.i === this.n) {
              let bytes;
              if (this.kind === 'pcm') bytes = new Uint8Array(this.buf.slice(0).buffer);
              else { bytes = new Uint8Array(this.n); for (let j = 0; j < this.n; j++) bytes[j] = mulaw(this.buf[j]); }
              this.port.postMessage({ bytes, level: this.level }, [bytes.buffer]);
              this.i = 0;
            }
          }
        }
        return true;
      }
    }
    registerProcessor('mic', Mic);

    // Jitter buffer + linear-interpolation resampler from the call rate to the device rate.
    class Player extends AudioWorkletProcessor {
      constructor(opts) {
        super();
        this.rate = opts.processorOptions.rate;
        this.step = this.rate / sampleRate;
        this.cap = this.rate * 30;
        this.q = new Float32Array(this.cap); this.r = 0; this.w = 0; this.size = 0;
        this.pos = 0; this.playing = false;
        this.prebuffer = Math.round(this.rate * 0.12);
        this.level = 0; this.tick = 0;
        this.port.onmessage = (e) => {
          if (e.data.clear) { this.r = this.w = this.size = 0; this.pos = 0; this.playing = false; return; }
          const s = e.data.samples;
          for (let k = 0; k < s.length; k++) {
            if (this.size === this.cap) { this.r = (this.r + 1) % this.cap; this.size--; }
            this.q[this.w] = s[k]; this.w = (this.w + 1) % this.cap; this.size++;
          }
        };
      }
      process(inputs, outputs) {
        const out = outputs[0][0];
        if (!this.playing && this.size >= this.prebuffer) this.playing = true;
        let peak = 0;
        for (let k = 0; k < out.length; k++) {
          if (!this.playing || this.size < 2) { out[k] = 0; this.playing = false; continue; }
          const a = this.q[this.r], b = this.q[(this.r + 1) % this.cap];
          const v = a + (b - a) * this.pos;
          out[k] = v;
          if (Math.abs(v) > peak) peak = Math.abs(v);
          this.pos += this.step;
          while (this.pos >= 1 && this.size > 1) { this.pos -= 1; this.r = (this.r + 1) % this.cap; this.size--; }
        }
        for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
        this.level = Math.max(this.level * 0.9, peak);
        if (++this.tick % 6 === 0) this.port.postMessage({ level: this.level, bufferedMs: (this.size / this.rate) * 1000 });
        return true;
      }
    }
    registerProcessor('player', Player);
  `;

  function b64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function decode(payload, kind) {
    const bin = atob(payload);
    if (kind === 'pcm') {
      const n = bin.length >> 1;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
        if (v & 0x8000) v -= 0x10000;
        out[i] = v / 32768;
      }
      return out;
    }
    const out = new Float32Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = MU[bin.charCodeAt(i)];
    return out;
  }

  /**
   * startTestCall(agentId, handlers, sim) -> { hangup() }
   * handlers: onTranscript(role, text, index), onTool(name, args), onStatus(text), onCall(id), onFormat(fmt), onEnd(reason), onLevel(0..1)
   * sim: { mode: 'inbound'|'outbound', name, notes, number, hd: boolean, demo?: 'routine'|'emergency'|'spanish' }
   */
  async function startTestCall(agentId, h, sim = {}) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLETS], { type: 'application/javascript' })));

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const q = new URLSearchParams({ agent: agentId, mode: sim.mode || 'inbound', name: sim.name || '', notes: sim.notes || '', number: sim.number || '', hd: sim.hd === false ? '0' : '1', form: sim.form || '' });
    // Public homepage demo: no agent id, the server picks the receptionist for the scenario.
    const url = sim.demo
      ? `${proto}//${location.host}/ws/demo?${new URLSearchParams({ s: sim.demo, hd: sim.hd === false ? '0' : '1' })}`
      : `${proto}//${location.host}/ws/test?${q}`;
    const ws = new WebSocket(url);

    let ended = false;
    let kind = null; // 'pcm' | 'mulaw' once the server reports the negotiated format
    let mic = null;
    let player = null;
    let micLevel = 0;
    let outLevel = 0;
    let bufferedMs = 0;
    const pending = [];

    function end(reason) {
      if (ended) return;
      ended = true;
      try { ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ event: 'stop' })); } catch (e) {}
      try { ws.close(); } catch (e) {}
      stream.getTracks().forEach((t) => t.stop());
      setTimeout(() => ctx.close().catch(() => {}), 300);
      h.onEnd && h.onEnd(reason);
    }

    function setup(fmt) {
      if (player) return;
      kind = fmt.type === 'audio/pcm' ? 'pcm' : 'mulaw';
      const rate = fmt.rate || (kind === 'pcm' ? 24000 : 8000);
      h.onFormat && h.onFormat({ kind, rate });
      player = new AudioWorkletNode(ctx, 'player', { processorOptions: { rate }, outputChannelCount: [2] });
      player.connect(ctx.destination);
      player.port.onmessage = (e) => {
        outLevel = e.data.level;
        bufferedMs = e.data.bufferedMs;
      };
      mic = new AudioWorkletNode(ctx, 'mic', { processorOptions: { kind, rate } });
      const src = ctx.createMediaStreamSource(stream);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(mic).connect(sink).connect(ctx.destination);
      mic.port.onmessage = (e) => {
        micLevel = e.data.level;
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: 'media', payload: b64(e.data.bytes) }));
        h.onLevel && h.onLevel(Math.max(micLevel, outLevel));
      };
      for (const p of pending.splice(0)) play(p);
      if (ctx.state === 'suspended') ctx.resume();
    }

    function play(payload) {
      if (!player) return pending.push(payload);
      const samples = decode(payload, kind);
      player.port.postMessage({ samples }, [samples.buffer]);
    }

    ws.onopen = () => h.onStatus && h.onStatus('Connecting to the agent…');
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.event === 'media') play(m.payload);
      else if (m.event === 'format') setup(m.format);
      else if (m.event === 'clear') player && player.port.postMessage({ clear: true });
      else if (m.event === 'transcript') h.onTranscript && h.onTranscript(m.role, m.text, m.index);
      else if (m.event === 'tool') h.onTool && h.onTool(m.name, m.args || {});
      else if (m.event === 'status' && m.status === 'live') h.onStatus && h.onStatus('Live — start talking');
      else if (m.event === 'call') h.onCall && h.onCall(m.callId);
      else if (m.event === 'error') {
        h.onStatus && h.onStatus(m.message);
        end('error: ' + m.message);
      } else if (m.event === 'hangup') {
        // The server already waited for the goodbye to play; only let the last moment of audio drain.
        // (bufferedMs also counts the silence GPT-Live streams, so it overstates what is left to hear.)
        setTimeout(() => end(m.reason || 'agent ended the call'), Math.min(bufferedMs, 1500) + 200);
      }
    };
    ws.onclose = () => setTimeout(() => end('disconnected'), Math.min(bufferedMs, 1500) + 200);
    ws.onerror = () => h.onStatus && h.onStatus('Connection error');

    return { hangup: () => end('you hung up') };
  }

  window.startTestCall = startTestCall;
})();
