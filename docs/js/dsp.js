/* ESP32 Web Oscilloscope — signal processing core (no DOM, testable in Node).
 * Contents: formatting, 1-2-5 steps, CRC16, framed/text stream parser,
 * sample ring buffer, trigger search, measurements, derivative/integral,
 * moving average, FFT, and the math-expression compiler.
 */
(function (root) {
  'use strict';
  const DSP = {};

  // ---------- formatting ----------
  const PFX = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
  // fmtSI(0.0015,'s') -> "1.50 ms"; trim=true drops trailing zeros ("500 mV", "1 V")
  DSP.fmtSI = function (v, unit = '', sig = 3, trim = false) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (v === 0) return '0 ' + unit;
    const r = Number(v.toPrecision(sig));
    const a = Math.abs(r);
    let p = PFX[PFX.length - 1];
    for (const q of PFX) { if (a >= q[0]) { p = q; break; } }
    let s = (r / p[0]).toPrecision(sig);
    if (s.indexOf('e') >= 0) s = String(Number(s));
    if (trim && s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s + ' ' + p[1] + unit;
  };
  DSP.fmtNum = function (v, sig = 4) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(sig - 1);
    return String(Number(v.toPrecision(sig)));
  };

  // ---------- 1-2-5 sequences ----------
  DSP.seq125 = function (lo, hi) {
    const out = [];
    for (let e = -12; e <= 12; e++) {
      for (const m of [1, 2, 5]) {
        const v = Number((m * Math.pow(10, e)).toPrecision(3));
        if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
      }
    }
    return out;
  };
  // step to the next (dir=+1) or previous (dir=-1) entry of a sorted list
  DSP.stepList = function (list, v, dir) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < list.length; i++) {
      const d = Math.abs(Math.log(list[i] / v));
      if (d < bd) { bd = d; best = i; }
    }
    const exact = bd < 1e-6;
    if (!dir) return list[best];
    let i = best;
    if (exact) i = best + dir;
    else if (dir > 0) i = list[best] > v ? best : best + 1;
    else i = list[best] < v ? best : best - 1;
    return list[Math.max(0, Math.min(list.length - 1, i))];
  };
  DSP.nearest125 = function (v, list) { return DSP.stepList(list, v, 0) ?? v; };
  // smallest 1-2-5 value >= v
  DSP.ceil125 = function (v) {
    if (!(v > 0) || !isFinite(v)) return 1;
    const e = Math.floor(Math.log10(v));
    for (const m of [1, 2, 5, 10]) {
      const c = Number((m * Math.pow(10, e)).toPrecision(3));
      if (c >= v * 0.9999) return c;
    }
    return Math.pow(10, e + 1);
  };

  // ---------- CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) ----------
  const CRC_T = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) : (c << 1);
    CRC_T[i] = c & 0xFFFF;
  }
  DSP.crc16 = function (buf, start, end) {
    let crc = 0xFFFF;
    for (let i = start; i < end; i++) crc = ((crc << 8) ^ CRC_T[((crc >> 8) ^ buf[i]) & 0xFF]) & 0xFFFF;
    return crc;
  };

  // ---------- binary frame protocol ----------
  // [A5 5A][type][ver=1][len u32 LE][payload][crc16 LE over type..payload]
  const T = { HELLO: 0x48, LUT: 0x4C, BLOCK: 0x42, STREAM: 0x53, TEXT: 0x54 };
  DSP.FT = T;
  const TYPES = new Set(Object.values(T));
  const MAXLEN = 262144;
  DSP.FLAG = { TRIG: 1, FORCED: 2, PEAK: 4, SLOW: 8, SINGLE_DONE: 16, GAP: 32 };

  DSP.encodeFrame = function (type, payload) {
    const n = payload.length, out = new Uint8Array(10 + n);
    out[0] = 0xA5; out[1] = 0x5A; out[2] = type; out[3] = 1;
    out[4] = n & 255; out[5] = (n >>> 8) & 255; out[6] = (n >>> 16) & 255; out[7] = (n >>> 24) & 255;
    out.set(payload, 8);
    const c = DSP.crc16(out, 2, 8 + n);
    out[8 + n] = c & 255; out[9 + n] = c >>> 8;
    return out;
  };

  // Splits an incoming byte stream into frames and text lines.
  class StreamParser {
    constructor(onFrame, onLine) {
      this.onFrame = onFrame; this.onLine = onLine;
      this.buf = new Uint8Array(1 << 16); this.len = 0;
      this.line = []; this.dec = (typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8') : null;
      this.stats = { frames: 0, crcErr: 0, lines: 0, bytes: 0 };
    }
    reset() { this.len = 0; this.line = []; }
    _text(a, b) {
      const buf = this.buf;
      for (let i = a; i < b; i++) {
        const c = buf[i];
        if (c === 10) {
          const bytes = Uint8Array.from(this.line);
          this.line = [];
          let s = this.dec ? this.dec.decode(bytes) : String.fromCharCode.apply(null, bytes);
          if (s.endsWith('\r')) s = s.slice(0, -1);
          this.stats.lines++;
          this.onLine(s);
        } else if (this.line.length < 4096) {
          this.line.push(c);
        }
      }
    }
    push(chunk) {
      this.stats.bytes += chunk.length;
      if (this.len + chunk.length > this.buf.length) {
        let cap = this.buf.length;
        while (cap < this.len + chunk.length) cap *= 2;
        const nb = new Uint8Array(cap); nb.set(this.buf.subarray(0, this.len)); this.buf = nb;
      }
      this.buf.set(chunk, this.len); this.len += chunk.length;
      const buf = this.buf, len = this.len;
      let i = 0;
      while (i < len) {
        let j = i;
        while (j < len && buf[j] !== 0xA5) j++;
        if (j > i) { this._text(i, j); i = j; }
        if (i >= len) break;
        if (len - i < 8) break;                       // wait for full header
        if (buf[i + 1] !== 0x5A) { this._text(i, i + 1); i++; continue; }
        const type = buf[i + 2], ver = buf[i + 3];
        const plen = (buf[i + 4] | (buf[i + 5] << 8) | (buf[i + 6] << 16) | (buf[i + 7] << 24)) >>> 0;
        if (ver !== 1 || !TYPES.has(type) || plen > MAXLEN) { this._text(i, i + 1); i++; continue; }
        if (len - i < 10 + plen) break;               // wait for full frame
        const rx = buf[i + 8 + plen] | (buf[i + 9 + plen] << 8);
        if (DSP.crc16(buf, i + 2, i + 8 + plen) !== rx) { this.stats.crcErr++; this._text(i, i + 1); i++; continue; }
        this.stats.frames++;
        this.onFrame(type, buf.slice(i + 8, i + 8 + plen));
        i += 10 + plen;
      }
      if (i > 0) { buf.copyWithin(0, i, len); this.len = len - i; }
    }
  }
  DSP.StreamParser = StreamParser;

  // Decode BLOCK / STREAM payloads (24-byte header + u16 data in 12.4 fixed point)
  DSP.decodeData = function (type, p) {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const r = { type };
    r.cfgId = dv.getUint16(0, true);
    r.seq = dv.getUint16(2, true);
    if (type === T.BLOCK) {
      r.n = dv.getUint32(4, true);
      r.nch = p[8]; r.flags = p[9];
      r.trigIdx = dv.getUint16(10, true);
    } else {
      r.first = dv.getUint32(4, true);
      r.nch = p[8]; r.flags = p[9];
      r.n = dv.getUint16(10, true);
    }
    r.dt = dv.getFloat32(12, true);
    r.skew = dv.getFloat32(16, true);
    r.pins = [p[20], p[21], p[22], p[23]].slice(0, r.nch);
    const per = (r.flags & DSP.FLAG.PEAK) ? 2 : 1;
    const need = 24 + r.n * r.nch * per * 2;
    if (r.nch < 1 || r.nch > 4 || p.length < need) return null;
    r.raw = new Uint16Array(r.n * r.nch * per);
    for (let i = 0; i < r.raw.length; i++) r.raw[i] = dv.getUint16(24 + 2 * i, true);
    r.peak = per === 2;
    return r;
  };
  // encoder used by the virtual device & tests (mirror of firmware)
  DSP.encodeData = function (type, h, raw) {
    const p = new Uint8Array(24 + raw.length * 2), dv = new DataView(p.buffer);
    dv.setUint16(0, h.cfgId & 0xFFFF, true); dv.setUint16(2, h.seq & 0xFFFF, true);
    if (type === T.BLOCK) {
      dv.setUint32(4, h.n, true); p[8] = h.nch; p[9] = h.flags; dv.setUint16(10, h.trigIdx, true);
    } else {
      dv.setUint32(4, h.first >>> 0, true); p[8] = h.nch; p[9] = h.flags; dv.setUint16(10, h.n, true);
    }
    dv.setFloat32(12, h.dt, true); dv.setFloat32(16, h.skew || 0, true);
    for (let k = 0; k < 4; k++) p[20 + k] = (h.pins && h.pins[k]) || 0;
    for (let i = 0; i < raw.length; i++) dv.setUint16(24 + 2 * i, raw[i], true);
    return DSP.encodeFrame(type, p);
  };

  // raw (12.4 fixed point) -> millivolts using the 4096-entry LUT from the device
  DSP.makeConverter = function (lut) {
    return function (v16) {
      const x = v16 / 16, i = Math.floor(x);
      if (i >= 4095) return lut[4095];
      if (i < 0) return lut[0];
      const f = x - i;
      return lut[i] + (lut[i + 1] - lut[i]) * f;
    };
  };
  // millivolts -> raw 12.4 (inverse LUT, for trigger levels)
  DSP.mvToRaw16 = function (lut, mv) {
    if (mv <= lut[0]) return 0;
    if (mv >= lut[4095]) return 4095 * 16;
    let lo = 0, hi = 4095;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (lut[m] <= mv) lo = m; else hi = m; }
    const span = lut[hi] - lut[lo];
    const f = span > 0 ? (mv - lut[lo]) / span : 0;
    return Math.round((lo + f) * 16);
  };

  // Trigger level for the board. A level outside the ADC range must never trigger, so it is sent as a value no
  // sample can reach (beyond the range by more than the hysteresis), not clamped to the end of the range: a clamped
  // level would trigger on a clipped signal (raw 0 or 4095) as if the signal crossed it.
  DSP.trigRaw16 = function (lut, mv, hys16) {
    if (mv > lut[4095]) return 4095 * 16 + hys16 + 16;
    if (mv < lut[0]) return -(hys16 + 16);
    return DSP.mvToRaw16(lut, mv);
  };

  // ---------- text line protocol ----------
  // data:  "time,v1,v2..." (numbers; separators , ; tab space)
  // meta:  "#scope key=value ..." ; header: non-numeric column names
  DSP.parseTextLine = function (line) {
    const s = line.trim();
    if (!s) return null;
    if (s[0] === '#') {
      const kv = {};
      s.replace(/^#\s*(scope)?/i, '').split(/\s+/).forEach(tok => {
        const m = tok.match(/^([A-Za-z_]\w*)=(.*)$/);
        if (m) kv[m[1].toLowerCase()] = m[2];
      });
      return { kind: 'meta', kv };
    }
    const toks = s.split(/[,;\t ]+/).filter(Boolean);
    if (toks.length < 2) return null;
    const nums = new Array(toks.length);
    let numeric = true;
    for (let i = 0; i < toks.length; i++) {
      const x = Number(toks[i]);
      if (!isFinite(x)) { numeric = false; break; }
      nums[i] = x;
    }
    if (numeric) return { kind: 'data', nums };
    // column header like "ms,mV" or "t_s,CH1_V": separator-delimited identifiers only
    if (/[,;\t]/.test(s)) {
      const h = s.split(/[,;\t]/).map(x => x.trim());
      if (h.length >= 2 && h.every(x => /^[A-Za-zµ_][\w µ.\-()\/%]{0,23}$/.test(x))) return { kind: 'header', toks: h };
    }
    return null;
  };
  DSP.timeUnitFromHeader = function (tok) {
    const t = tok.toLowerCase();
    if (/(^|_)(us|µs|micros)/.test(t)) return 1e-6;
    if (/(^|_)(ms|millis)/.test(t)) return 1e-3;
    if (/(^|_)s$|^t$|^time$|sec/.test(t)) return 1;
    return null;
  };

  // ---------- sample ring buffer ----------
  class SampleRing {
    constructor(cap = 1 << 20, nch = 4) {
      this.cap = cap; this.nchMax = nch;
      this.t = new Float64Array(cap);
      this.v = []; for (let c = 0; c < nch; c++) this.v.push(new Float32Array(cap));
      this.clear();
    }
    clear() { this.head = 0; this.count = 0; this.total = 0; this.nch = 0; this.gen = (this.gen || 0) + 1; }
    phys(k) { return (this.head - this.count + k + this.cap) % this.cap; }
    push(t, vals, nvals) {
      const i = this.head;
      this.t[i] = t;
      const n = nvals === undefined ? vals.length : nvals;
      for (let c = 0; c < this.nchMax; c++) this.v[c][i] = c < n ? vals[c] : NaN;
      if (n > this.nch) this.nch = Math.min(n, this.nchMax);
      this.head = (i + 1) % this.cap;
      if (this.count < this.cap) this.count++;
      this.total++;
    }
    tAt(k) { return this.t[this.phys(k)]; }
    vAt(c, k) { return this.v[c][this.phys(k)]; }
    oldestT() { return this.count ? this.tAt(0) : NaN; }
    latestT() { return this.count ? this.tAt(this.count - 1) : NaN; }
    // first logical index with t >= x
    lowerBound(x) {
      let lo = 0, hi = this.count;
      while (lo < hi) { const m = (lo + hi) >> 1; if (this.tAt(m) < x) lo = m + 1; else hi = m; }
      return lo;
    }
    // total-index <-> logical index
    logicalFromTotal(ti) { return ti - (this.total - this.count); }
  }
  DSP.SampleRing = SampleRing;

  // ---------- trigger (edge with hysteresis), forward scan ----------
  // state: {armR, armF}; returns array of {k, t} crossings (k = index of first sample past level)
  DSP.scanEdges = function (getT, getY, a, b, level, hyst, edge, state, out, holdoff, lastT) {
    let armR = state.armR, armF = state.armF;
    let yPrev = state.yPrev, tPrev = state.tPrev, lt = lastT;
    for (let k = a; k < b; k++) {
      const y = getY(k);
      if (!(y === y)) { continue; }                       // NaN
      const t = getT(k);
      let hit = false;
      if (edge !== 'f') {
        if (y < level - hyst) armR = true;
        else if (armR && y >= level) { armR = false; hit = true; }
      }
      if (!hit && edge !== 'r') {
        if (y > level + hyst) armF = true;
        else if (armF && y <= level) { armF = false; hit = true; }
      }
      if (hit) {
        let tt = t;
        if (yPrev === yPrev && yPrev !== undefined && y !== yPrev) {
          const f = (level - yPrev) / (y - yPrev);
          if (f >= 0 && f <= 1) tt = tPrev + f * (t - tPrev);
        }
        if (!(tt - lt < holdoff)) { out.push({ k, t: tt }); lt = tt; }
      }
      yPrev = y; tPrev = t;
    }
    state.armR = armR; state.armF = armF; state.yPrev = yPrev; state.tPrev = tPrev;
    return lt;
  };

  // ---------- measurements ----------
  function interpCross(t, y, i, lvl) {
    const y0 = y[i - 1], y1 = y[i];
    if (y1 === y0) return t[i];
    return t[i - 1] + (lvl - y0) / (y1 - y0) * (t[i] - t[i - 1]);
  }
  DSP.measure = function (t, y, i0, i1) {
    const m = { n: 0, max: NaN, min: NaN, pp: NaN, mean: NaN, rms: NaN, acrms: NaN, top: NaN, base: NaN, amp: NaN,
      freq: NaN, period: NaN, pwidth: NaN, nwidth: NaN, duty: NaN, rise: NaN, fall: NaN, tmax: NaN, tmin: NaN, area: NaN };
    let n = 0, mx = -Infinity, mn = Infinity, s = 0, s2 = 0, imx = -1, imn = -1, area = 0;
    for (let i = i0; i < i1; i++) {
      const v = y[i];
      if (!(v === v)) continue;
      n++; s += v; s2 += v * v;
      if (v > mx) { mx = v; imx = i; }
      if (v < mn) { mn = v; imn = i; }
      if (i > i0 && y[i - 1] === y[i - 1]) area += 0.5 * (v + y[i - 1]) * (t[i] - t[i - 1]);
    }
    if (!n) return m;
    m.n = n; m.max = mx; m.min = mn; m.pp = mx - mn; m.mean = s / n;
    m.rms = Math.sqrt(s2 / n); m.acrms = Math.sqrt(Math.max(0, s2 / n - m.mean * m.mean));
    m.tmax = t[imx]; m.tmin = t[imn]; m.area = area;
    m.top = mx; m.base = mn;
    if (!(m.pp > 0)) { m.amp = 0; return m; }
    // top/base = most common value in the upper/lower half (DSO convention), else max/min
    const NB = 100, bw = m.pp / NB, hist = new Uint32Array(NB), hsum = new Float64Array(NB);
    for (let i = i0; i < i1; i++) {
      const v = y[i]; if (!(v === v)) continue;
      const b = Math.min(NB - 1, Math.floor((v - mn) / bw));
      hist[b]++; hsum[b] += v;
    }
    let bu = NB / 2, bl = 0, cu = 0, cl = 0;
    for (let b = 0; b < NB / 2; b++) { cl += hist[b]; if (hist[b] > hist[bl]) bl = b; }
    for (let b = NB / 2; b < NB; b++) { cu += hist[b]; if (hist[b] > hist[bu]) bu = b; }
    if (cu && hist[bu] >= 3 * cu / (NB / 2)) m.top = hsum[bu] / hist[bu];
    if (cl && hist[bl] >= 3 * cl / (NB / 2)) m.base = hsum[bl] / hist[bl];
    m.amp = m.top - m.base;
    // edges at the midpoint with 10 % hysteresis
    const mid = (m.top + m.base) / 2, h = Math.max(m.amp * 0.1, m.pp * 0.02);
    const R = [], F = [];
    let state = 0; // 0 unknown, 1 high, -1 low
    for (let i = i0 + 1; i < i1; i++) {
      const v = y[i]; if (!(v === v) || !(y[i - 1] === y[i - 1])) continue;
      if (state !== 1 && v > mid + h) { if (state === -1) R.push(crossBack(t, y, i, mid, i0)); state = 1; }
      else if (state !== -1 && v < mid - h) { if (state === 1) F.push(crossBack(t, y, i, mid, i0)); state = -1; }
    }
    let per = NaN;
    if (R.length >= 2) per = (R[R.length - 1] - R[0]) / (R.length - 1);
    else if (F.length >= 2) per = (F[F.length - 1] - F[0]) / (F.length - 1);
    if (per > 0) {
      m.period = per; m.freq = 1 / per;
      let hs = 0, hn = 0;
      for (const r of R) {
        const f = F.find(x => x > r);
        if (f !== undefined && f - r < per * 1.5) { hs += f - r; hn++; }
      }
      if (hn) { m.pwidth = hs / hn; m.nwidth = per - m.pwidth; m.duty = m.pwidth / per; }
    }
    // rise/fall 10-90 %
    const lo = m.base + 0.1 * m.amp, hi = m.base + 0.9 * m.amp;
    m.rise = edgeTime(t, y, i0, i1, lo, hi, 1);
    m.fall = edgeTime(t, y, i0, i1, hi, lo, -1);
    return m;
  };
  // walk back from i to the sample where the signal crossed `lvl` and interpolate
  function crossBack(t, y, i, lvl, i0) {
    let j = i;
    const up = y[i] > lvl;
    while (j > i0 + 1 && (up ? y[j - 1] > lvl : y[j - 1] < lvl)) j--;
    if (j <= i0) return t[i];
    return interpCross(t, y, j, lvl);
  }
  function edgeTime(t, y, i0, i1, a, b, dir) {
    // find first crossing of a (in direction dir) followed by crossing of b before returning past a
    for (let i = i0 + 1; i < i1; i++) {
      const y0 = y[i - 1], y1 = y[i];
      if (!(y0 === y0) || !(y1 === y1)) continue;
      const crossA = dir > 0 ? (y0 < a && y1 >= a) : (y0 > a && y1 <= a);
      if (!crossA) continue;
      const ta = interpCross(t, y, i, a);
      for (let j = i; j < i1; j++) {
        const z0 = y[j - 1], z1 = y[j];
        if (dir > 0 ? (z1 < a - (b - a) * 0.05) : (z1 > a + (a - b) * 0.05)) break;
        if (dir > 0 ? (z0 < b && z1 >= b) : (z0 > b && z1 <= b)) return interpCross(t, y, j, b) - ta;
      }
    }
    return NaN;
  }

  // ---------- derivative (least-squares slope over ±w samples) & integral ----------
  DSP.derivative = function (t, y, n, w, out) {
    w = Math.max(1, w | 0);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - w), b = Math.min(n - 1, i + w);
      const tc = t[i];
      let m = 0, st = 0, sy = 0;
      for (let j = a; j <= b; j++) { const v = y[j]; if (v === v) { m++; st += t[j] - tc; sy += v; } }
      if (m < 2) { out[i] = NaN; continue; }
      const tb = st / m, yb = sy / m;
      let num = 0, den = 0;
      for (let j = a; j <= b; j++) {
        const v = y[j]; if (!(v === v)) continue;
        const dt = t[j] - tc - tb;
        num += dt * (v - yb); den += dt * dt;
      }
      out[i] = den > 0 ? num / den : NaN;
    }
    return out;
  };
  // cumulative trapezoid integral, zero at index iz
  DSP.integral = function (t, y, n, iz, out) {
    let acc = 0; out[0] = 0;
    for (let i = 1; i < n; i++) {
      const a = y[i - 1], b = y[i];
      if (a === a && b === b) acc += 0.5 * (a + b) * (t[i] - t[i - 1]);
      out[i] = acc;
    }
    const z = (iz >= 0 && iz < n) ? out[iz] : 0;
    for (let i = 0; i < n; i++) out[i] -= z;
    return out;
  };
  // centred moving average of length L (odd), NaN-aware
  DSP.movingAverage = function (y, n, L, out) {
    const h = (L - 1) >> 1;
    let s = 0, c = 0;
    const add = (v, sgn) => { if (v === v) { s += sgn * v; c += sgn; } };
    for (let j = 0; j < Math.min(n, h); j++) add(y[j], 1);
    for (let i = 0; i < n; i++) {
      const ja = i + h; if (ja < n) add(y[ja], 1);
      const jr = i - h - 1; if (jr >= 0) add(y[jr], -1);
      out[i] = c > 0 ? s / c : NaN;
    }
    return out;
  };

  // ---------- FFT ----------
  DSP.fft = function (re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < (len >> 1); k++) {
          const a = i + k, b = a + (len >> 1);
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  };
  // spectrum of uniformly sampled y[i0..i1) with interval dt; returns {f0, df, dbv: Float32Array}
  DSP.spectrum = function (y, i0, i1, dt, maxN = 16384) {
    let n = i1 - i0;
    if (n < 16 || !(dt > 0)) return null;
    if (n > maxN) { i0 = i1 - maxN; n = maxN; }
    let N = 1; while (N < n) N <<= 1;
    const re = new Float64Array(N), im = new Float64Array(N);
    let mean = 0, cnt = 0;
    for (let i = 0; i < n; i++) { const v = y[i0 + i]; if (v === v) { mean += v; cnt++; } }
    mean = cnt ? mean / cnt : 0;
    let wsum = 0;
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
      const v = y[i0 + i];
      re[i] = ((v === v) ? v - mean : 0) * w; wsum += w;
    }
    DSP.fft(re, im);
    const half = N >> 1, dbv = new Float32Array(half + 1);
    for (let k = 0; k <= half; k++) {
      let a = Math.hypot(re[k], im[k]) * (k === 0 || k === half ? 1 : 2) / wsum;   // peak amplitude (DC and Nyquist bins are not doubled)
      if (k === 0) a = Math.abs(mean);                                // show true DC level
      const rms = k === 0 || k === half ? a : a / Math.SQRT2;        // a line at fs/2 is sampled as ±a: its RMS is a
      dbv[k] = 20 * Math.log10(Math.max(rms, 1e-9));
    }
    return { df: 1 / (N * dt), dbv, N, n };
  };
  // Hann window's main lobe, normalised to 1 at the centre: |W(x)| for a tone x natural bins (1 / (n·dt)) away
  DSP.hannLobe = function (x) {
    x = Math.abs(x);
    if (x < 1e-9) return 1;
    if (Math.abs(x - 1) < 1e-6) return 0.5;
    return Math.abs(Math.sin(Math.PI * x) / (Math.PI * x * (1 - x * x)));
  };
  // Peak between bins (1.11.2). sp from DSP.spectrum, k = the strongest bin. A single clean tone between two bins
  // makes the bins on either side of k unequal; the Hann lobe shape says where the tone must be for exactly that
  // ratio (offset d in bins, |d| <= 0.5) and how much bin k is below the tone's true level (up to 1.42 dB without
  // zero padding). Zero padding (N > n) packs the bins closer than the window's natural bin: q = n / N converts.
  // Falls back to bin k itself (interp: false) when the shape does not fit one tone: too close to 0 Hz (the
  // mirror image at -f leaks in), at the ends, near the noise floor, or when bin k does not match the fit.
  DSP.peakInterp = function (sp, k) {
    const dbv = sp.dbv, plain = { f: k * sp.df, db: dbv[k], d: 0, interp: false };
    const q = sp.n / sp.N;
    if (!(k >= 2 && k < dbv.length - 1) || k * q < 2) return plain;
    const lo = dbv[k - 1], mid = dbv[k], hi = dbv[k + 1];
    if (!(mid > -150 && lo > -150 && hi > -150) || lo > mid || hi > mid) return plain;
    const L = Math.LN10 / 20, target = (hi - lo) * L;              // ln(|X[k+1]| / |X[k-1]|)
    const W = DSP.hannLobe, g = d => Math.log(W((1 - d) * q)) - Math.log(W((1 + d) * q)) - target;
    let a = -0.5, b = 0.5;
    if (g(a) > 0 || g(b) < 0) return plain;                         // ratio outside what one tone can give
    for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (g(m) > 0) b = m; else a = m; }
    const d = (a + b) / 2;
    // check: bin k against the stronger neighbour must also fit the same tone (else two tones or noise)
    const nb = d >= 0 ? hi : lo, pred = 20 * Math.log10(W(d * q) / W((1 - Math.abs(d)) * q));
    if (Math.abs((mid - nb) - pred) > 2) return plain;
    return { f: (k + d) * sp.df, db: mid - 20 * Math.log10(W(d * q)), d, interp: true };
  };

  // ---------- math expression compiler ----------
  const MATH_FN = ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh', 'exp', 'log', 'log10', 'log2',
    'sqrt', 'cbrt', 'abs', 'sign', 'floor', 'ceil', 'round', 'min', 'max', 'pow', 'hypot', 'trunc'];
  const EXTRA_FN = ['clip', 'sq', 'db', 'step'];
  const CONSTS = { PI: 'Math.PI', E: 'Math.E', pi: 'Math.PI' };
  DSP.HELPERS = {
    clip: (x, a, b) => Math.min(Math.max(x, a), b),
    sq: x => x * x,
    db: x => 20 * Math.log10(Math.abs(x)),
    step: x => (x > 0 ? 1 : 0)
  };
  const RESERVED = new Set([...MATH_FN, ...EXTRA_FN, ...Object.keys(CONSTS), 't', 'i', 'n']);
  // Live readings: the numbers of the Measure list can be used in a math expression. Name = reading + source:
  // freq1 … freq4 for CH1…CH4, freq_m1 … freq_m4 for M1…M4 (the second part of the name is the source).
  // The sine generator (cosine generator + DAC) only makes whole multiples of one frequency step: k x 130.6 Hz on the
  // test board (the driver takes floor(f / step)). snap() gives the nearest reachable frequency; `req` is the value
  // to send to the board: the middle of step k, so that a slightly different step on another board does not change k.
  DSP.SINE_STEP = 130.6;
  DSP.SINE_KMAX = 1530;                       // (1530.5 x 130.6 = 199.9 kHz) stays inside the firmware's 200 kHz limit
  DSP.sineSnap = function (f) {
    let k = Math.round((+f || 0) / DSP.SINE_STEP);
    k = Math.max(1, Math.min(DSP.SINE_KMAX, k));
    return { k, f: Math.round(k * DSP.SINE_STEP * 10) / 10, req: Math.round((k + 0.5) * DSP.SINE_STEP * 10) / 10 };
  };
  DSP.MEAS_TYPES = ['max', 'min', 'pp', 'mean', 'rms', 'acrms', 'amp', 'top', 'base', 'freq', 'period', 'pwidth', 'nwidth', 'duty', 'rise', 'fall', 'area'];
  const MEAS_RE = new RegExp('^(' + DSP.MEAS_TYPES.join('|') + ')(?:(\\d)|_m(\\d))$');
  // 'freq2' -> {type:'freq', src:'CH2', math:false, k:2}; 'freq_m1' -> {type:'freq', src:'M1', math:true, k:1}; else null
  DSP.measName = function (id) {
    const m = MEAS_RE.exec(id);
    if (!m) return null;
    const k = +(m[2] || m[3]);
    if (k < 1 || k > 4) return null;
    return { type: m[1], math: m[3] !== undefined, k, src: (m[3] !== undefined ? 'M' : 'CH') + k };
  };
  function tokenize(src) {
    const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(\*\*|<=|>=|==|!=|&&|\|\||[-+*/%^(),?:<>!]))/y;
    const out = [];
    let pos = 0;
    src = src.trim();
    while (pos < src.length) {
      re.lastIndex = pos;
      const m = re.exec(src);
      if (!m || m.index !== pos) {
        const bad = src.slice(pos).trim()[0];
        throw new Error('unexpected "' + bad + '"');
      }
      if (m[1] !== undefined) out.push({ k: 'num', v: m[1] });
      else if (m[2] !== undefined) out.push({ k: 'id', v: m[2] });
      else out.push({ k: 'op', v: m[3] });
      pos = re.lastIndex;
      while (pos < src.length && /\s/.test(src[pos])) pos++;
    }
    return out;
  }
  // translate one expression; ctx = {consts:Set, maxMath:k (allowed m1..m{k}), scalar:boolean}
  function translate(expr, ctx) {
    const toks = tokenize(expr);
    if (!toks.length) throw new Error('empty expression');
    const used = new Set();
    // Tokens are joined with spaces so that "2 3" stays two numbers (a syntax error)
    // instead of silently becoming 23.
    const out = [];
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i], next = toks[i + 1];
      if (tk.k === 'num') { out.push(tk.v); continue; }
      if (tk.k === 'op') { out.push(tk.v === '^' ? '**' : tk.v); continue; }
      const id = tk.v, call = next && next.v === '(';
      if (call) {
        if (MATH_FN.includes(id)) out.push('Math.' + id);
        else if (EXTRA_FN.includes(id)) out.push('H.' + id);
        else throw new Error('unknown function "' + id + '"');
        continue;
      }
      let mm;
      if (CONSTS[id]) out.push(CONSTS[id]);
      else if (ctx.consts.has(id)) out.push('K.' + id);
      else if (!ctx.scalar && id === 't') { out.push('T[i]'); used.add('t'); }
      else if (!ctx.scalar && (mm = id.match(/^(d|i)?v([1-4])$/))) {
        const nm = (mm[1] === 'd' ? 'D' : mm[1] === 'i' ? 'I' : 'V') + mm[2];
        out.push(nm + '[i]'); used.add(id);
      } else if (DSP.measName(id)) {
        const mn = DSP.measName(id);
        if (ctx.scalar) throw new Error('"' + id + '" is a live reading: use it in a math expression, not in the constants');
        if (mn.math && mn.k > ctx.maxMath) throw new Error('"' + id + '" (a reading of M' + mn.k + ') can only be used by later math channels');
        out.push('Q.' + id); used.add(id);
      } else if (!ctx.scalar && (mm = id.match(/^m([1-4])$/))) {
        const k = +mm[1];
        if (k > ctx.maxMath) throw new Error('m' + k + ' can only be used by later math channels');
        out.push('M' + k + '[i]'); used.add(id);
      } else throw new Error('unknown name "' + id + '"');
    }
    return { code: out.join(' '), used };
  }
  // constants: "C = 100e-6" lines (newline or ';' separated) -> {values, error}
  DSP.parseConstants = function (text) {
    const values = {}, names = new Set();
    const lines = String(text || '').split(/[\n;]+/);
    for (let raw of lines) {
      const l = raw.replace(/\/\/.*$/, '').replace(/#.*$/, '').trim();
      if (!l) continue;
      const m = l.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
      if (!m) return { values, error: 'constants: expected "name = value" in "' + l + '"' };
      const name = m[1];
      if (RESERVED.has(name) || /^(d|i)?v[1-4]$|^m[1-4]$/.test(name) || DSP.measName(name)) return { values, error: 'constants: "' + name + '" is a reserved name' };
      try {
        const { code } = translate(m[2], { consts: names, scalar: true });
        let fn;
        try { fn = new Function('K', 'H', '"use strict"; return (' + code + ');'); }
        catch (e) { throw new Error(syntaxHint(code, e)); }
        const v = Number(fn(values, DSP.HELPERS));
        if (!isFinite(v)) return { values, error: 'constants: ' + name + ' is not a finite number' };
        values[name] = v; names.add(name);
      } catch (e) { return { values, error: 'constants: ' + name + ': ' + e.message }; }
    }
    return { values, error: null };
  };
  // compile a math channel expression into fn(n,T,V1..V4,D1..D4,I1..I4,M1..M4,K,H,Q,OUT); Q holds the live readings by name
  DSP.compileMath = function (expr, constNames, index) {
    const { code, used } = translate(expr, { consts: new Set(constNames), maxMath: index - 1, scalar: false });
    const body = '"use strict"; for (let i = 0; i < n; i++) { OUT[i] = +(' + code + '); }';
    let fn;
    try {
      fn = new Function('n', 'T', 'V1', 'V2', 'V3', 'V4', 'D1', 'D2', 'D3', 'D4', 'I1', 'I2', 'I3', 'I4',
        'M1', 'M2', 'M3', 'M4', 'K', 'H', 'Q', 'OUT', body);
    } catch (e) {
      throw new Error(syntaxHint(code, e));
    }
    return { fn, used };
  };
  function syntaxHint(code, e) {
    // "-v1^2": a minus right before a power is a syntax error in JavaScript. Each browser words it differently,
    // so test it directly: if the code parses once the powers are made products, the power was the problem.
    if (e instanceof SyntaxError && /\*\*/.test(code)) {
      try { new Function('"use strict"; return (' + code.replace(/\*\*/g, '*') + ');'); return 'use brackets around powers, e.g. -(v1^2)'; } catch (e2) { /* another mistake */ }
    }
    if (e instanceof SyntaxError) return 'syntax error (missing operator or bracket?)';
    return e.message;
  }

  // ---------- running statistics (Welford's method: numerically stable mean and spread) ----------
  class RunningStats {
    constructor() { this.reset(); }
    reset() { this.n = 0; this.mean = 0; this.m2 = 0; this.min = Infinity; this.max = -Infinity; }
    add(x) {
      if (!isFinite(x)) return;
      this.n++;
      const d = x - this.mean;
      this.mean += d / this.n;
      this.m2 += d * (x - this.mean);
      if (x < this.min) this.min = x;
      if (x > this.max) this.max = x;
    }
    // sample standard deviation (n - 1 in the denominator); 0 for fewer than two values
    get sd() { return this.n > 1 ? Math.sqrt(this.m2 / (this.n - 1)) : 0; }
  }
  DSP.RunningStats = RunningStats;

  // ---------- equivalent-time sampling (ETS) ----------
  // A signal that repeats exactly, sampled every dt for many periods: sample k lies at position
  // frac(k·dt / T) inside the period. Sorting the samples by that position ("folding") rebuilds one period
  // with time steps far finer than dt (the samples slide across the period because T is not a whole
  // number of dt). The period must be known to about one part in a million, so it is measured from the
  // record itself: first from the level crossings, then refined by making the folded curve as thin as
  // possible. Times below are in samples (multiply by dt for seconds).

  // Level crossings with hysteresis (armed below level − hyst, fires at the first sample ≥ level),
  // interpolated between the two samples around the crossing. falling: mirror the signal.
  DSP.etsCrossings = function (y, n, level, hyst, falling) {
    const out = [], sg = falling ? -1 : 1, lv = sg * level;
    let armed = false;
    for (let i = 1; i < n; i++) {
      const v = sg * y[i];
      if (!(v === v)) { armed = false; continue; }
      if (v < lv - hyst) armed = true;
      else if (armed && v >= lv) {
        const p = sg * y[i - 1];
        out.push(p < lv && v !== p ? i - 1 + (lv - p) / (v - p) : i);
        armed = false;
      }
    }
    return out;
  };
  // Within-bin spread of the folded record for 1/P = r cycles per sample, B bins (smaller = thinner fold).
  function foldSS(y, n, r, B, buf, cyc) {
    const s = buf.s, s2 = buf.s2, c = buf.c;
    s.fill(0, 0, B); s2.fill(0, 0, B); c.fill(0, 0, B);
    for (let k = 0; k < n; k++) {
      const v = y[k]; if (!(v === v)) continue;
      let ph = cyc ? cyc[k] : k * r; if (!(ph === ph)) continue;
      ph -= Math.floor(ph);
      const b = Math.min(B - 1, (ph * B) | 0);
      s[b] += v; s2[b] += v * v; c[b]++;
    }
    // spread per degree of freedom (sum of squares / (samples − filled bins)): without this, a period that
    // scatters the samples over more bins would always look thinner, just because each bin holds fewer
    let ss = 0, m = 0, f = 0;
    for (let b = 0; b < B; b++) if (c[b]) { ss += Math.max(0, s2[b] - s[b] * s[b] / c[b]); m += c[b]; f++; }
    return m > f ? ss / (m - f) : Infinity;
  }
  // Period of a repetitive record, in samples. Result { ok, P, nPer, why }: why = 'few' (fewer than
  // 20 periods or no crossings: signal too slow, flat, or the level is outside it), 'fast' (under ~2.5
  // samples per period: the samples cannot follow it, and a signal above half the sample rate would
  // show a false, aliased period), 'irregular' (crossings do not follow one period).
  DSP.etsPeriod = function (y, n, level, hyst, falling) {
    const c = DSP.etsCrossings(y, n, level, hyst, falling);
    if (c.length < 2) return { ok: false, why: 'level', nPer: 0 };
    if (c.length < 21) return { ok: false, why: 'few', nPer: Math.max(0, c.length - 1) };
    const d = [];
    for (let i = 1; i < c.length; i++) d.push(c[i] - c[i - 1]);
    const med = d.slice().sort((a, b) => a - b)[d.length >> 1];
    if (!(med >= 2.5)) return { ok: false, why: 'fast', nPer: c.length - 1 };
    // mean of the plausible gaps (a missed or an extra crossing gives a gap far from the median); the
    // crossing jitter of single gaps cancels in the mean (consecutive gaps share their end points)
    let sum = 0, m = 0;
    for (const x of d) if (x > 0.6 * med && x < 1.4 * med) { sum += x; m++; }
    if (m < 20) return { ok: false, why: 'irregular', nPer: c.length - 1 };
    let P = sum / m;
    // straight line through (cycle number, crossing time), twice (the second pass drops outliers)
    let res = Infinity, keep = c.map(() => true), sP = 0;
    for (let pass = 0; pass < 2; pass++) {
      let N = 0, sk = 0, st = 0, skk = 0, skt = 0;
      const k = c.map(x => Math.round((x - c[0]) / P));
      for (let i = 0; i < c.length; i++) if (keep[i]) { N++; sk += k[i]; st += c[i]; skk += k[i] * k[i]; skt += k[i] * c[i]; }
      const den = N * skk - sk * sk;
      if (N < 20 || !(den > 0)) return { ok: false, why: 'irregular', nPer: c.length - 1 };
      const slope = (N * skt - sk * st) / den, icp = (st - slope * sk) / N;
      let e2 = 0;
      for (let i = 0; i < c.length; i++) if (keep[i]) { const e = c[i] - icp - slope * k[i]; e2 += e * e; }
      res = Math.sqrt(e2 / Math.max(1, N - 2));
      P = slope;
      sP = res * Math.sqrt(12 / N) / Math.max(1, (k[c.length - 1] - k[0]));   // standard error of the slope
      if (pass === 0) for (let i = 0; i < c.length; i++) keep[i] = Math.abs(c[i] - icp - slope * k[i]) <= Math.max(3 * res, 0.75);
    }
    if (!(res < 0.25 * P)) return { ok: false, why: 'irregular', nPer: c.length - 1, P };
    // refine: the period that makes the folded curve thinnest (search ±6 standard errors, at least ±0.2 ppm)
    const B = Math.max(64, Math.min(2048, Math.floor(n / 8)));
    const buf = { s: new Float64Array(B), s2: new Float64Array(B), c: new Int32Array(B) };
    let best = P, span = Math.max(6 * sP, 2e-7 * P);   // (wider searches let slow drift in the record pull a locked signal off)
    for (let round = 0; round < 4; round++) {
      // candidates from the centre outwards; a candidate must be clearly thinner to win, so ties (e.g. a
      // noise-free locked signal, where several periods fold equally well) keep the measured period
      let bs = Infinity, bp = best;
      for (let a = 0; a <= 32; a++) {
        const j = a & 1 ? (a + 1) >> 1 : -(a >> 1);
        const q = best + span * j / 16, ss = foldSS(y, n, 1 / q, B, buf);
        if (ss < bs * (1 - 1e-6) - 1e-18) { bs = ss; bp = q; }
      }
      best = bp; span /= 6;
    }
    return { ok: true, P: best, P0: P, sP, res, nPer: (n - 1) / best, nCross: c.length, cross: c };
  };
  // Follow a drifting source. A signal from an RC oscillator (the ESP32's own sine generator, a 555) does not keep
  // one period for the whole 96 ms: its frequency wanders by hundreds of ppm, which would smear a fold made with a
  // single period. Here every sample gets its own position in the cycle, from the neighbouring level crossings:
  // the crossing times are smoothed (straight line through ±W neighbours, which averages the interpolation noise
  // of single crossings) and a sample between two crossings sits at the matching fraction of that cycle.
  // Returns Float64Array cyc: cycle number (with fraction) of every sample; the fold uses its fractional part.
  DSP.etsTrack = function (c, n, P, W) {
    const m = c.length, kk = new Float64Array(m), cc = new Float64Array(m);
    let q = 0;
    for (let i = 0; i < m; i++) {                      // cycle numbers from the gaps (robust against a missed crossing)
      if (i === 0) { kk[0] = 0; cc[0] = c[0]; q = 1; continue; }
      const g = (c[i] - c[i - 1]) / P, dk = Math.round(g);
      if (dk < 1 || Math.abs(g - dk) > 0.3 * Math.max(1, dk)) continue;      // not a whole number of periods: skip this crossing
      kk[q] = kk[q - 1] + dk; cc[q] = c[i]; q++;
    }
    const s = new Float64Array(q);
    for (let i = 0; i < q; i++) {
      let lo = Math.max(0, i - W), hi = Math.min(q - 1, i + W);
      if (hi - lo < 2) { lo = Math.max(0, hi - 2); hi = Math.min(q - 1, lo + 2); }
      let N = 0, sk = 0, st = 0, skk = 0, skt = 0;
      for (let j = lo; j <= hi; j++) { N++; sk += kk[j]; st += cc[j]; skk += kk[j] * kk[j]; skt += kk[j] * cc[j]; }
      const den = N * skk - sk * sk, sl = den > 0 ? (N * skt - sk * st) / den : P, ic = (st - sl * sk) / N;
      s[i] = ic + sl * kk[i];
    }
    const cyc = new Float64Array(n);
    let seg = 0;
    for (let k = 0; k < n; k++) {
      if (k < s[0]) { cyc[k] = kk[0] + (k - s[0]) / P; continue; }
      if (k >= s[q - 1]) { cyc[k] = kk[q - 1] + (k - s[q - 1]) / P; continue; }
      while (seg < q - 2 && s[seg + 1] <= k) seg++;
      const w = s[seg + 1] - s[seg];
      cyc[k] = w > 0 ? kk[seg] + (kk[seg + 1] - kk[seg]) * (k - s[seg]) / w : kk[seg];
    }
    return cyc;
  };
  // Use the tracked positions only where they clearly make the fold thinner: for a steady (crystal) source the
  // single period is as good, and for a signal whose edges are faster than the samples the interpolated
  // crossing times are meaningless, so tracking them would blur it. Returns { cyc, drift } (cyc = null: keep
  // the single period); drift = change of frequency between the first and the last quarter of the record, in ppm.
  DSP.etsDrift = function (y, n, per) {
    if (!per || !per.ok || !per.cross || per.cross.length < 25) return { cyc: null, drift: 0 };
    const B = Math.max(64, Math.min(2048, Math.floor(n / 8)));
    const buf = { s: new Float64Array(B), s2: new Float64Array(B), c: new Int32Array(B) };
    const cyc = DSP.etsTrack(per.cross, n, per.P, 6);
    const a = foldSS(y, n, 1 / per.P, B, buf), b = foldSS(y, n, 1 / per.P, B, buf, cyc);
    const q = n >> 2, f0 = (cyc[q] - cyc[0]) / q, f1 = (cyc[n - 1] - cyc[n - 1 - q]) / q;    // cycles per sample, first / last quarter
    const drift = f0 > 0 ? (f1 - f0) / f0 * 1e6 : 0;
    return b < 0.7 * a ? { cyc, drift, ssConst: a, ssTrack: b } : { cyc: null, drift, ssConst: a, ssTrack: b };
  };
  // Fold one channel: B bins over the period; per bin the mean value (NaN where no sample fell).
  // off = time offset of this channel's samples, in samples (multi-channel skew).
  // Also returns ss (spread inside the bins) and st (spread of the whole record), both sums of squares.
  DSP.etsFold = function (y, n, P, B, off, cyc) {
    const s = new Float64Array(B), s2 = new Float64Array(B), c = new Int32Array(B), r = 1 / P;
    let tot = 0, tot2 = 0, m = 0;
    for (let k = 0; k < n; k++) {
      const v = y[k]; if (!(v === v)) continue;
      let ph = cyc ? cyc[k] + (off || 0) * r : (k + (off || 0)) * r; if (!(ph === ph)) continue;
      ph -= Math.floor(ph);
      const b = Math.min(B - 1, (ph * B) | 0);
      s[b] += v; s2[b] += v * v; c[b]++; tot += v; tot2 += v * v; m++;
    }
    const v = new Float64Array(B);
    let ss = 0, filled = 0;
    for (let b = 0; b < B; b++) {
      if (c[b]) { v[b] = s[b] / c[b]; ss += Math.max(0, s2[b] - s[b] * s[b] / c[b]); filled++; } else v[b] = NaN;
    }
    // empty bins: straight line between the nearest filled neighbours (around the period's end)
    if (filled && filled < B) {
      const idx = [];
      for (let b = 0; b < B; b++) if (c[b]) idx.push(b);
      for (let j = 0; j < idx.length; j++) {
        const a = idx[j], z = idx[(j + 1) % idx.length], gap = ((z - a + B) % B) || B;
        for (let g = 1; g < gap; g++) v[(a + g) % B] = v[a] + (v[z] - v[a]) * g / gap;
      }
    }
    return { v, filled, fill: filled / B, ss, st: m ? Math.max(0, tot2 - tot * tot / m) : 0, m };
  };
  // Fraction of the B bins that receive at least one of the n samples (pure arithmetic: depends only on
  // the ratio period / sample interval). Near a whole-number ratio the samples pile up on a few positions.
  DSP.etsCoverage = function (n, P, B, off, cyc) {
    const hit = new Uint8Array(B), r = 1 / P;
    let f = 0;
    for (let k = 0; k < n; k++) {
      let ph = cyc ? cyc[k] + (off || 0) * r : (k + (off || 0)) * r; if (!(ph === ph)) continue;
      ph -= Math.floor(ph);
      const b = Math.min(B - 1, (ph * B) | 0);
      if (!hit[b]) { hit[b] = 1; f++; if (f === B) break; }
    }
    return f / B;
  };
  // Finest bin count up to Bmax that the samples actually fill (≥ 95 % of the bins): the honest time
  // resolution of this record. Locked signals end near the plain number of samples per period.
  DSP.etsBins = function (n, P, Bmax, cyc) {
    let B = Math.max(4, Math.floor(Bmax)), fill = DSP.etsCoverage(n, P, B, 0, cyc);
    while (fill < 0.95 && B > 4) { B = Math.max(4, Math.floor(B * 0.8)); fill = DSP.etsCoverage(n, P, B, 0, cyc); }
    return { B, fill };
  };
  // Locked to the sample clock (1.12.0). If the period is (within this record's reach) a fraction p/q of the sample
  // interval, the samples fall on only p places per period, 1/q of a sample interval apart: finer bins would hold
  // nothing new. Smallest q with |P - p/q| · q · n / P < tol, i.e. over the whole record no sample drifts more than
  // tol (default: half) of one place away from its place; p must stay <= Bmax. Returns { p, q } or null.
  // q = 1 is the plain "whole number of samples" lock. Seen on the test board: the square-wave generator and the ADC
  // run from the same 80 MHz clock, so its period is always k/320 samples (30.9 kHz: 2589/320, 10 013 Hz: 799/32).
  DSP.etsLock = function (P, n, Bmax, tol) {
    const t = tol || 0.5;
    if (!(P > 0) || !(n > 0)) return null;
    for (let q = 1; q * P <= Bmax + 0.5; q++) {
      const p = Math.round(q * P);
      if (p >= 4 && Math.abs(P - p / q) * q * n / P < t) return { p, q };
    }
    return null;
  };
  // Period pooled over recent records (1.12.0). A steady source keeps exactly the same period, but each record's
  // estimate scatters (test board: 0.05-0.5 ppm); the mean of the last records that agree is several times more
  // precise. pool = previous result or null; key = what must stay the same (trigger source, channels, sample time).
  // A period that disagrees by more than `agree` (default 2 ppm) starts a new pool (the frequency changed).
  DSP.etsPoolAdd = function (pool, P, key, max, agree) {
    const m = max || 8, a = agree || 2e-6;
    if (!pool || pool.key !== key || !(Math.abs(P - pool.P) <= a * P)) return { key, list: [P], P };
    const list = pool.list.concat([P]).slice(-m);
    return { key, list, P: list.reduce((s, x) => s + x, 0) / list.length };
  };
  // The period and phases one record is folded with (1.12.0). per = DSP.etsPeriod result, dr = DSP.etsDrift result,
  // pool = previous pool (or null). The record's period joins the pool; if the pooled period is locked to the sample
  // clock (DSP.etsLock), the record is folded with exactly p/q, and a lock confirmed by 3 or more agreeing records wins
  // over drift following (a source locked to the sample clock cannot drift against it; with slow edges the tracked
  // fold can look a little thinner by chance). A drifting source (RC oscillator) never pools 3 records within 2 ppm,
  // so it keeps drift following. Returns { pool, P, lock, cyc }.
  DSP.etsChoose = function (pool, per, dr, n, key) {
    const pl = DSP.etsPoolAdd(pool, per.P, key);
    const L = DSP.etsLock(pl.P, n, Math.floor(n / 4));
    if (L && (!dr.cyc || pl.list.length >= 3)) return { pool: pl, P: L.p / L.q, lock: L, cyc: null };
    if (dr.cyc) return { pool: pl, P: per.P, lock: null, cyc: dr.cyc };
    return { pool: pl, P: pl.P, lock: null, cyc: null };
  };
  // How well the record repeats, independent of the bin size: sort all samples by their position in the
  // period and look at the steps between neighbours. For a repeating signal neighbours agree except at the
  // few steep edges, so the median step is just noise; for a signal that does not repeat at this period
  // neighbours are unrelated. Returns { spread, rms } in the signal's unit (spread ≈ RMS noise if repeating).
  DSP.etsSpread = function (y, n, P, cyc) {
    const ph = new Float64Array(n), idx = new Uint32Array(n), r = 1 / P;
    for (let k = 0; k < n; k++) { const x = cyc ? cyc[k] : k * r; ph[k] = x === x ? x - Math.floor(x) : 0; idx[k] = k; }
    idx.sort((a, b) => ph[a] - ph[b]);
    const d = new Float64Array(n);
    let m = 0, s = 0, s2 = 0, q = 0;
    for (let i = 0; i < n; i++) {
      const v = y[idx[i]]; if (!(v === v)) continue;
      s += v; s2 += v * v; q++;
      if (i) { const u = y[idx[i - 1]]; if (u === u) d[m++] = Math.abs(v - u); }
    }
    const dd = d.subarray(0, m).sort();
    const med = m ? dd[m >> 1] : NaN;
    return { spread: 1.4826 * med / Math.SQRT2, rms: q > 1 ? Math.sqrt(Math.max(0, (s2 - s * s / q) / (q - 1))) : 0 };
  };
  // Position (0…1 of the period) where the folded curve crosses the level in the trigger direction:
  // start at the curve's lowest point (highest for falling) and go forward to the first crossing.
  // Returns null when the level is outside the curve.
  DSP.etsAlign = function (v, B, level, falling) {
    const sg = falling ? -1 : 1;
    let i0 = 0;
    for (let b = 1; b < B; b++) if (sg * v[b] < sg * v[i0]) i0 = b;
    for (let j = 1; j <= B; j++) {
      const a = (i0 + j - 1) % B, b = (i0 + j) % B, ya = sg * v[a], yb = sg * v[b];
      if (ya < sg * level && yb >= sg * level) {
        const f = yb !== ya ? (sg * level - ya) / (yb - ya) : 0;
        return (((i0 + j - 1 + f + 0.5) / B) % 1 + 1) % 1;       // bin centres sit at (b + 0.5) / B
      }
    }
    return null;
  };

  // ---------- colour-graded persistence ----------
  // A grade map counts, for every screen pixel, in how many captures a trace passed through it. A capture
  // adds at most 1 to a pixel (a stamp per pixel remembers the last capture that touched it), so a steep
  // edge crossing the same pixel many times still counts once. n = the number of captures (it decays
  // together with the counts), so cnt / n is the fraction of captures that reached the pixel.
  DSP.gradeNew = function (w, h) {
    return { w, h, cnt: new Float32Array(w * h), stamp: new Uint32Array(w * h), cap: 0, n: 0 };
  };
  DSP.gradeBegin = function (G) { G.cap++; G.n += 1; };
  function gradeHit(G, x, y) {
    const k = y * G.w + x;
    if (G.stamp[k] !== G.cap) { G.stamp[k] = G.cap; G.cnt[k] += 1; }
  }
  // One straight segment from (x0, y0) to (x1, y1), in map pixels, clipped to the rectangle
  // [bx0, bx1) × [by0, by1). Every pixel the segment passes is hit once (no gaps on steep edges).
  const gP = new Float64Array(4), gQ = new Float64Array(4);
  DSP.gradeSeg = function (G, x0, y0, x1, y1, bx0, by0, bx1, by1) {
    if (!(x0 === x0 && y0 === y0 && x1 === x1 && y1 === y1)) return;
    // Liang–Barsky clipping against the box (the far edge is exclusive: shrink it by a hair)
    const xa = bx0, xb = bx1 - 1e-6, ya = by0, yb = by1 - 1e-6, dx = x1 - x0, dy = y1 - y0;
    let u0 = 0, u1 = 1;
    const P = gP, Q = gQ;
    P[0] = -dx; P[1] = dx; P[2] = -dy; P[3] = dy; Q[0] = x0 - xa; Q[1] = xb - x0; Q[2] = y0 - ya; Q[3] = yb - y0;
    for (let i = 0; i < 4; i++) {
      if (P[i] === 0) { if (Q[i] < 0) return; continue; }
      const r = Q[i] / P[i];
      if (P[i] < 0) { if (r > u1) return; if (r > u0) u0 = r; } else { if (r < u0) return; if (r < u1) u1 = r; }
    }
    const ax = x0 + u0 * dx, ay = y0 + u0 * dy, cx = x0 + u1 * dx, cy = y0 + u1 * dy;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(cx - ax), Math.abs(cy - ay)) * 2));
    for (let s = 0; s <= steps; s++) {
      const f = s / steps, x = Math.floor(ax + (cx - ax) * f), y = Math.floor(ay + (cy - ay) * f);
      if (x >= bx0 && x < bx1 && y >= by0 && y < by1) gradeHit(G, x, y);
    }
  };
  DSP.gradeDot = function (G, x, y, bx0, by0, bx1, by1) {
    if (!(x === x && y === y)) return;
    x = Math.floor(x); y = Math.floor(y);
    if (x >= bx0 && x < bx1 && y >= by0 && y < by1) gradeHit(G, x, y);
  };
  // Fading persistence: counts and n shrink by factor f (0…1). Counts below 0.02 are dropped, so a
  // single old hit disappears after ln(50) ≈ 3.9 time constants instead of lingering for ever.
  DSP.gradeDecay = function (G, f) {
    const c = G.cnt;
    for (let i = 0; i < c.length; i++) { const v = c[i]; if (v) c[i] = v * f < 0.02 ? 0 : v * f; }
    G.n *= f;
  };
  // Brightness level 0…1 of a pixel: logarithmic, so a pixel reached once in 1000 captures stays visible.
  // 0 only for a pixel never reached; any reached pixel gets at least `floor`.
  DSP.gradeLevel = function (c, n, floor = 0.06) {
    if (!(c > 0)) return 0;
    const v = Math.log1p(c) / Math.log1p(Math.max(n, c, 1));
    return floor + (1 - floor) * Math.min(1, v);
  };
  // Heat palette: 256 RGB triples from blue (rare) through cyan, green, yellow to red (every capture).
  DSP.gradeHeat = (function () {
    const S = [[0, 16, 48, 255], [0.25, 0, 200, 255], [0.5, 32, 224, 64], [0.75, 255, 224, 0], [1, 255, 32, 0]];
    const lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const f = i / 255; let k = 0; while (k < S.length - 2 && f > S[k + 1][0]) k++;
      const a = S[k], b = S[k + 1], u = (f - a[0]) / (b[0] - a[0]);
      for (let j = 0; j < 3; j++) lut[i * 3 + j] = Math.round(a[j + 1] + (b[j + 1] - a[j + 1]) * u);
    }
    return lut;
  })();

  // ---------- autoset helpers ----------
  DSP.estimate = function (t, y, i0, i1) {
    const m = DSP.measure(t, y, i0, i1);
    return m;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
  else root.DSP = DSP;
})(typeof self !== 'undefined' ? self : this);
