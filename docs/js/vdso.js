/* Virtual ESP32-DSO: a software copy of the firmware plus a small simulated circuit.
 * Used by the "Demo" source so the scope can be learned without hardware.
 * It speaks exactly the same command language and binary frames as the real firmware.
 *
 * Simulated wiring (same as the manual's demo diagram):
 *   generator pin (GPIO25) -> 10 kΩ -> node -> 100 nF -> GND   (tau = 1 ms)
 *   GPIO34 = RC node, GPIO35 = generator output, GPIO32 = 50 Hz "hum" sine,
 *   GPIO33 = slowly drifting sensor, GPIO36/39 = floating (noise)
 */
(function (root) {
  'use strict';
  const DSP = root.DSP || (typeof require !== 'undefined' ? require('./dsp.js') : null);
  const F = DSP.FLAG, FT = DSP.FT;

  function gauss() { let u = 0, v = 0; while (u === 0) u = Math.random(); v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

  class VirtualDSO {
    constructor(onBytes) {
      this.t0w = performance.now();   // virtual power-on time (hello "up")
      this.onBytes = onBytes;
      this.tread = 12e-6;
      this.dmaMax = 250000;                  // virtual DMA engine: 250 kSa/s in total (what the test board's probe passed)
      this.baud = 921600;
      this.memValues = 24000;
      this.lut = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) this.lut[i] = Math.round(142 + i * 0.7357);
      this.cfg = { eng: 'cpu', id: 0, nch: 1, pins: [34, 35, 32, 33], rate: 20000, pts: 1000, pre: 500, mode: 'auto', edge: 'r', src: 0,
        lvl: 2048 * 16, hys: 256, acq: 'normal', os: 1, autoMs: 100 };
      this.running = true; this.force = false; this.seq = 0;
      this.gen = { pin: 25, mode: 'pwm', f: 200, d: 50, a: 6 };
      this.R = 10e3; this.C = 100e-9;
      this.rc = { v: 0, t: 0 };
      this.vt = 0; this.t0 = null; this.busyUntil = 0;
      this.line = '';
      this.stream = null;
      this.booted = false;
    }
    // ---------- circuit ----------
    genOut(t) {
      const g = this.gen;
      if (g.mode === 'high') return 3.3;
      if (g.mode === 'sine') return 1.62 + 1.6 * Math.pow(2, -g.a / 6) * Math.sin(2 * Math.PI * g.f * t);   // demo model of the DAC sine
      if (g.mode !== 'pwm') return 0;
      return ((t * g.f) % 1) < g.d / 100 ? 3.3 : 0;
    }
    rcAt(t) {
      const tau = this.R * this.C, g = this.gen;
      let { v, t: tc } = this.rc;
      if (t <= tc) return v;
      let guard = 0;
      while (tc < t && guard++ < 100000) {
        let seg = t;
        if (g.mode === 'sine') {      // no closed form here: small steps (tau/20 or 1/50 of a period)
          seg = Math.min(t, tc + Math.min(tau / 20, 1 / (50 * g.f)));
          const vm = this.genOut((tc + seg) / 2), k = Math.exp(-(seg - tc) / tau);
          v = vm + (v - vm) * k; tc = seg;
          continue;
        }
        if (g.mode === 'pwm') {
          const ph = (tc * g.f) % 1, d = g.d / 100;
          const toEdge = (ph < d ? d - ph : 1 - ph) / g.f;
          seg = Math.min(t, tc + Math.max(toEdge, 1e-12));
        }
        const vin = this.genOut(tc + 1e-12);
        v = vin + (v - vin) * Math.exp(-(seg - tc) / tau);
        tc = seg;
      }
      this.rc.v = v; this.rc.t = t;
      return v;
    }
    volts(pin, t) {
      switch (pin) {
        case 34: return this.rcAt(t);
        case 35: return this.genOut(t);
        case 32: return 1.5 + 1.0 * Math.sin(2 * Math.PI * 50 * t) + 0.1 * Math.sin(2 * Math.PI * 150 * t);
        case 33: return 1.2 + 0.3 * Math.sin(2 * Math.PI * 0.2 * t) + 0.05 * Math.sin(2 * Math.PI * 1.3 * t);
        default: return 0.45 + 0.25 * Math.sin(2 * Math.PI * 50 * t) + 0.08 * gauss();
      }
    }
    adc(pin, t) {
      let mv = this.volts(pin, t) * 1000 + gauss() * 3;
      mv = Math.max(0, Math.min(3300, mv));
      return Math.max(0, Math.min(4095, Math.round((mv - 142) / 0.7357)));
    }
    // ---------- protocol ----------
    text(s) { this.onBytes(DSP.encodeFrame(FT.TEXT, new TextEncoder().encode(s))); }
    hello() {
      const pr = [250, 50, 20, 10, 5, 4, 3].map(N => { const f = Math.floor(5e6 / N); return [f, f, f > this.dmaMax ? 400 : 0, 0, f > this.dmaMax ? 0 : 1]; });
      const h = { fw: 'ESP32-DSO', ver: '1.5.1', rst: 'poweron', dma: { max: this.dmaMax, swap: 1, probe: pr }, up: Math.round(performance.now() - (this.t0w || 0)), virtual: true, core: 'demo', cpu: 240, tread: this.tread * 1e6, mem: this.memValues,
        baud: this.baud, cal: 'demo', pins: [36, 39, 32, 33, 34, 35], gen: [25, 26, 27, 4, 13, 14, 16, 17, 18, 19, 21, 22, 23], chunk: 128 };
      this.onBytes(DSP.encodeFrame(FT.HELLO, new TextEncoder().encode(JSON.stringify(h))));
      const p = new Uint8Array(8192);
      for (let i = 0; i < 4096; i++) { p[2 * i] = this.lut[i] & 255; p[2 * i + 1] = this.lut[i] >> 8; }
      this.onBytes(DSP.encodeFrame(FT.LUT, p));
    }
    write(str) {
      this.line += str;
      let k;
      while ((k = this.line.search(/[\r\n]/)) >= 0) {
        const l = this.line.slice(0, k).trim(); this.line = this.line.slice(k + 1);
        if (l) this.command(l);
      }
    }
    kv(l) { const o = {}; l.split(/\s+/).slice(1).forEach(t => { const m = t.match(/^(\w+)=(.*)$/); if (m) o[m[1]] = m[2]; }); return o; }
    command(l) {
      const c = this.cfg;
      if (l === 'ID') return this.hello();
      if (l === 'RUN') { this.running = true; this.stream = null; return this.text('ok run'); }
      if (l === 'STOP') { this.running = false; return this.text('ok stop'); }
      if (l === 'SINGLE') { c.mode = 'single'; this.running = true; return this.text('ok single'); }
      if (l === 'FORCE') { this.force = true; return; }
      if (l === 'PING') return this.text('pong');
      if (l.startsWith('GEN')) {
        const o = this.kv(l), g = this.gen;
        const pin = o.pin !== undefined ? +o.pin : g.pin;
        if (![25, 26, 27, 4, 13, 14, 16, 17, 18, 19, 21, 22, 23].includes(pin)) return this.text('err gen pin ' + pin + ' not allowed');
        this.rcAt(this.vt);
        if (o.mode === 'sine') {
          const fq = o.f !== undefined ? +o.f : g.f;
          if (pin !== 25 && pin !== 26) return this.text('err gen sine only on GPIO25 or GPIO26');
          if (!(fq >= 135 && fq <= 200000)) return this.text('err gen sine f must be 135 Hz ... 200 kHz');
        }
        if (o.a !== undefined) g.a = +o.a;
        g.pin = pin; if (o.mode) g.mode = o.mode; if (o.f) g.f = Math.max(0.01, Math.min(1e6, +o.f)); if (o.d) g.d = Math.max(0, Math.min(100, +o.d));
        if (g.mode === 'sine') g.f = Math.floor(g.f / 130.6) * 130.6;    // like the board: whole steps of the cosine generator, rounded down
        return this.text(`ok gen ${g.mode} pin=${g.pin} f=${g.f} d=${g.d}` + (g.mode === 'pwm' ? ` actual=${g.f}` : g.mode === 'sine' ? ` a=${g.a} o=0 (demo)` : ''));
      }
      if (l.startsWith('CFG')) {
        const o = this.kv(l);
        if (o.id !== undefined) c.id = +o.id;
        if (o.ch) {
          const pins = o.ch.split(',').map(Number);
          for (const p of pins) if (![36, 39, 32, 33, 34, 35].includes(p)) return this.text('err pin ' + p + ' is not an ADC1 pin');
          c.pins = pins.slice(0, 4); c.nch = c.pins.length;
        }
        for (const k of ['rate', 'pts', 'pre', 'src', 'lvl', 'hys', 'os']) if (o[k] !== undefined) c[k] = +o[k];
        if (o.auto !== undefined) c.autoMs = +o.auto;
        if (o.mode) c.mode = o.mode;
        if (o.edge) c.edge = o.edge[0];
        if (o.acq) c.acq = o.acq;
        if (o.eng) c.eng = o.eng === 'dma' ? 'dma' : 'cpu';
        const per = c.acq === 'peak' ? 2 : 1;
        c.pts = Math.max(16, Math.min(c.pts, Math.floor(this.memValues / (c.nch * per))));
        if (c.pre >= c.pts) c.pre = c.pts - 1;
        c.os = Math.max(1, Math.min(64, c.os | 0));
        if (c.src >= c.nch) c.src = 0;
        this.stream = null;
        const cost = this.cost();
        const slow = 1 / c.rate < cost * (c.eng === 'dma' ? 0.999 : 1.1);
        if (c.eng === 'dma') {
          const D = c.acq === 'normal' ? 1 : Math.max(1, Math.floor(this.dmaMax / (c.nch * c.rate)));
          return this.text(`ok cfg id=${c.id} nch=${c.nch} rate=${(slow ? 1 / cost : c.rate).toFixed(3)} pts=${c.pts} pre=${c.pre} eng=dma F=${Math.round(Math.min(this.dmaMax, c.rate * c.nch * D))} D=${D}${slow ? ' slow' : ''}`);
        }
        return this.text(`ok cfg id=${c.id} nch=${c.nch} rate=${(slow ? 1 / cost : c.rate).toFixed(2)} pts=${c.pts} pre=${c.pre} os=${c.os} eng=cpu${slow ? ' slow' : ''}`);
      }
      this.text('err unknown command');
    }
    tconv() { return this.cfg.eng === 'dma' ? 1 / this.dmaMax : this.tread; }   // time of one conversion
    cost() { const c = this.cfg; return this.tconv() * c.nch; }
    point(t, dt, out, off, peak) {
      const c = this.cfg, os = c.acq === 'hires' ? c.os : 1;
      if (peak) {
        const m = Math.max(1, Math.min(32, Math.floor(dt / (this.tconv() * c.nch))));
        for (let ch = 0; ch < c.nch; ch++) { out[off + 2 * ch] = 65535; out[off + 2 * ch + 1] = 0; }
        for (let s = 0; s < m; s++) {
          const ts = t + s * dt / m;
          for (let ch = 0; ch < c.nch; ch++) {
            const v = this.adc(c.pins[ch], ts + ch * this.tconv()) << 4;
            if (v < out[off + 2 * ch]) out[off + 2 * ch] = v;
            if (v > out[off + 2 * ch + 1]) out[off + 2 * ch + 1] = v;
          }
        }
      } else if (os > 1 || c.acq === 'hires') {
        // Hi-Res, like the firmware: average readings spread over the whole point interval (box-car)
        const m = Math.max(1, Math.min(32, Math.floor(dt / (this.tconv() * c.nch))));
        for (let ch = 0; ch < c.nch; ch++) {
          let a = 0;
          for (let s = 0; s < m; s++) a += this.adc(c.pins[ch], t + s * dt / m + ch * this.tconv());
          out[off + ch] = Math.floor((a << 4) / m);
        }
      } else {
        for (let ch = 0; ch < c.nch; ch++) out[off + ch] = this.adc(c.pins[ch], t + ch * this.tconv()) << 4;
      }
    }
    captureBlock(budget) {
      const c = this.cfg, n = c.pts, pre = c.pre, nch = c.nch;
      const cost = this.cost(), slow = 1 / c.rate < cost * (c.eng === 'dma' ? 0.999 : 1.1);
      const dt = slow ? cost : 1 / c.rate;
      const peak = c.acq === 'peak' && !slow, stride = nch * (peak ? 2 : 1);
      const ring = new Uint16Array(n * stride), tmp = new Uint16Array(stride);
      const sLo = c.src * (peak ? 2 : 1), sHi = sLo + (peak ? 1 : 0);
      let armR = false, armF = false, trigAt = -1, forced = false, deadline = null;
      const t0 = this.vt;
      // long enough for pre-trigger + the whole Auto wait + post-trigger (else slow time bases never finish)
      const maxIdx = Math.ceil(budget / dt) + n + (c.mode === 'auto' ? Math.ceil(c.autoMs / 1000 / dt) : 0);
      let idx = 0;
      for (; idx < maxIdx; idx++) {
        const t = t0 + idx * dt;
        this.point(t, dt, tmp, 0, peak);
        ring.set(tmp, (idx % n) * stride);
        if (trigAt < 0) {
          const lo = tmp[sLo], hi = tmp[sHi];
          if (idx >= pre) {
            let hitR = false, hitF = false;
            if (c.edge !== 'f') { if (lo < c.lvl - c.hys) armR = true; else if (armR && hi >= c.lvl) hitR = true; }
            if (!hitR && c.edge !== 'r') { if (hi > c.lvl + c.hys) armF = true; else if (armF && lo <= c.lvl) hitF = true; }
            // both edges: prefer the opposite edge to last time (same rule as the firmware)
            if (c.edge === 'b' && c.mode !== 'single' && idx - pre < n) {
              if (hitR && this.lastBoth === 1) { hitR = false; armR = false; }
              if (hitF && this.lastBoth === 2) { hitF = false; armF = false; }
            }
            if (hitR || hitF) { trigAt = idx; this.lastBoth = hitR ? 1 : 2; }
            else if (this.force) { this.force = false; trigAt = idx; forced = true; }
            else if (c.mode === 'auto') {
              if (deadline === null) deadline = t + c.autoMs / 1000;
              else if (t >= deadline) { trigAt = idx; forced = true; }
            }
          }
        }
        if (trigAt >= 0 && idx - trigAt + 1 >= n - pre) break;
      }
      this.vt = t0 + (idx + 1) * dt;
      if (trigAt < 0 || idx >= maxIdx) return null;            // still waiting (normal / single)
      let flags = forced ? F.FORCED : F.TRIG;
      if (peak) flags |= F.PEAK;
      if (slow) flags |= F.SLOW;
      if (c.mode === 'single') { flags |= F.SINGLE_DONE; this.running = false; }
      const out = new Uint16Array(n * stride);
      const start = (trigAt - pre) % n;
      for (let i = 0; i < n; i++) out.set(ring.subarray(((start + i) % n) * stride, ((start + i) % n) * stride + stride), i * stride);
      return DSP.encodeData(FT.BLOCK, { cfgId: c.id, seq: this.seq++, n, nch, flags, trigIdx: pre, dt, skew: this.tconv(), pins: c.pins }, out);
    }
    tick(nowMs) {
      if (!this.booted) { this.booted = true; this.t0 = nowMs; this.hello(); }
      const rt = (nowMs - this.t0) / 1000;
      if (!this.running) { this.vt = Math.max(this.vt, rt); this.stream = null; return; }
      const c = this.cfg;
      if (c.mode === 'roll') {
        const per = Math.max(1 / c.rate, this.cost() * (c.eng === 'dma' ? 1 : 1.3));
        if (!this.stream) this.stream = { t0: Math.max(this.vt, rt), idx: 0, first: 0, buf: [], last: rt, flags: 0 };
        const s = this.stream, tmp = new Uint16Array(c.nch);
        if (rt - (s.t0 + s.idx * per) > 2) {                       // tab was asleep: skip ahead
          const skip = Math.floor((rt - (s.t0 + s.idx * per)) / per);
          this.sendChunk(per, rt); s.idx += skip; s.flags |= F.GAP;
        }
        let guard = 0;
        while (s.t0 + s.idx * per <= rt && guard++ < 200000) {
          if (!s.buf.length) s.first = s.idx;
          this.point(s.t0 + s.idx * per, per, tmp, 0, false);
          for (let ch = 0; ch < c.nch; ch++) s.buf.push(tmp[ch]);
          s.idx++;
          if (s.buf.length >= 128 * c.nch) this.sendChunk(per, rt);
        }
        if (s.buf.length && rt - s.last > 0.04) this.sendChunk(per, rt);
        this.vt = rt;
        return;
      }
      if (nowMs < this.busyUntil) return;
      if (this.vt < rt) this.vt = rt;
      const fr = this.captureBlock(0.25);
      if (fr) { this.onBytes(fr); this.vt += fr.length * 10 / this.baud; }
      this.busyUntil = this.t0 + this.vt * 1000;
    }
    sendChunk(per, rt) {
      const s = this.stream, c = this.cfg;
      if (!s.buf.length) return;
      const n = s.buf.length / c.nch;
      this.onBytes(DSP.encodeData(FT.STREAM, { cfgId: c.id, seq: this.seq++, first: s.first, n, nch: c.nch, flags: s.flags, dt: per, skew: this.tconv(), pins: c.pins },
        Uint16Array.from(s.buf)));
      s.buf = []; s.flags = 0; s.last = rt;
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = VirtualDSO;
  else root.VirtualDSO = VirtualDSO;
})(typeof self !== 'undefined' ? self : this);
