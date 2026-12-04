/* ESP32 Web Oscilloscope — self-test. Checks the signal-processing core (js/dsp.js) against answers that are
 * known exactly from mathematics, so the numbers the scope shows can be trusted.
 * Runs in the browser (tests.html) and in Node (node js/selftest.js).
 * Every test: name, what it proves, and a check that throws on failure.
 */
(function (root) {
  'use strict';
  const DSP = root.DSP || (typeof require !== 'undefined' ? require('./dsp.js') : null);

  // ---------- helpers ----------
  function near(got, want, tol, what) {
    const ok = (Number.isNaN(want) && Number.isNaN(got)) || (got === want) || Math.abs(got - want) <= tol;
    if (!ok) throw new Error(`${what || 'value'}: got ${fmt(got)}, expected ${fmt(want)} ± ${fmt(tol)}`);
    return `${what || 'value'} = ${fmt(got)} (expected ${fmt(want)})`;
  }
  function eq(got, want, what) {
    if (got !== want) throw new Error(`${what || 'value'}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    return `${what || 'value'} = ${JSON.stringify(got)}`;
  }
  function fmt(v) { return typeof v === 'number' ? (Math.abs(v) >= 1e5 || (Math.abs(v) < 1e-3 && v !== 0) ? v.toExponential(4) : String(+v.toPrecision(7))) : String(v); }
  function throwsMsg(fn, re, what) {
    try { fn(); } catch (e) { if (re.test(e.message)) return `${what}: rejected with "${e.message}"`; throw new Error(`${what}: wrong error "${e.message}"`); }
    throw new Error(`${what}: was accepted but should be rejected`);
  }
  function hex(a) { return Array.from(a, b => b.toString(16).padStart(2, '0')).join(' '); }
  // sampled signal: n points at fs, value function f(t)
  function sig(n, fs, f) {
    const t = new Float64Array(n), y = new Float64Array(n);
    for (let i = 0; i < n; i++) { t[i] = i / fs; y[i] = f(t[i], i); }
    return { t, y };
  }
  // deterministic pseudo-random numbers (so a failure can be reproduced)
  function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  // evaluate a math-channel expression on one sample
  function evalExpr(expr, vars = {}, consts = {}) {
    const names = Object.keys(consts);
    const c = DSP.compileMath(expr, names, vars.index || 4);
    const one = x => new Float64Array([x === undefined ? NaN : x]);
    const out = new Float64Array(1);
    c.fn(1, one(vars.t ?? 0), one(vars.v1), one(vars.v2), one(vars.v3), one(vars.v4),
      one(vars.dv1), one(vars.dv2), one(vars.dv3), one(vars.dv4), one(vars.iv1), one(vars.iv2), one(vars.iv3), one(vars.iv4),
      one(vars.m1), one(vars.m2), one(vars.m3), one(vars.m4), consts, DSP.HELPERS, vars.Q || {}, out);
    return out[0];
  }

  const T = [];
  const add = (group, name, proves, fn) => T.push({ group, name, proves, fn });

  // ================================================================ protocol
  add('Binary protocol', 'CRC-16/CCITT-FALSE check value', 'The checksum is the standard CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), so any other implementation can verify frames.', () => {
    const b = Array.from('123456789', ch => ch.charCodeAt(0));
    return eq('0x' + DSP.crc16(b, 0, 9).toString(16).toUpperCase(), '0x29B1', 'CRC of "123456789"');
  });
  add('Binary protocol', 'Frame layout byte by byte', 'Frames are A5 5A, type, version 1, length (u32 little-endian), payload, CRC (little-endian) over type…payload — exactly as the reference manual states.', () => {
    const f = DSP.encodeFrame(0x54, [0x70, 0x6f, 0x6e, 0x67]);          // 'T' frame with "pong"
    eq(hex(f.subarray(0, 8)), 'a5 5a 54 01 04 00 00 00', 'header');
    eq(hex(f.subarray(8, 12)), '70 6f 6e 67', 'payload');
    const crc = DSP.crc16(f, 2, 12);
    eq(f[12] | (f[13] << 8), crc, 'CRC (low byte first)');
    return 'frame = ' + hex(f);
  });
  add('Binary protocol', 'Parser survives any chunking', 'USB delivers bytes in arbitrary pieces. Feeding a frame one byte at a time must give the same result as all at once.', () => {
    const f = DSP.encodeFrame(0x54, [104, 105]);
    const got = [];
    const p = new DSP.StreamParser((ty, pl) => got.push(String.fromCharCode(...pl)), () => {});
    for (const b of f) p.push(new Uint8Array([b]));
    return eq(got.join('|'), 'hi', 'decoded payload');
  });
  add('Binary protocol', 'Damaged frame is dropped, next one recovered', 'A corrupted byte must never produce a wrong reading: the CRC fails, the frame is discarded and the parser re-synchronises on the next A5 5A.', () => {
    const a = DSP.encodeFrame(0x54, [65, 65]), b = DSP.encodeFrame(0x54, [66, 66]);
    a[9] ^= 0x01;                                                        // flip one payload bit
    const got = [];
    const p = new DSP.StreamParser((ty, pl) => got.push(String.fromCharCode(...pl)), () => {});
    p.push(new Uint8Array([...a, ...b]));
    eq(p.stats.crcErr, 1, 'CRC errors counted');
    return eq(got.join('|'), 'BB', 'frames delivered');
  });
  add('Binary protocol', 'Text lines and frames can be mixed', 'Boot messages and text replies can sit between binary frames without breaking either.', () => {
    const lines = [], frames = [];
    const p = new DSP.StreamParser((ty, pl) => frames.push(pl.length), l => lines.push(l));
    const enc = s => Array.from(s, ch => ch.charCodeAt(0));
    p.push(new Uint8Array([...enc('boot ok\r\n'), ...DSP.encodeFrame(0x54, [1, 2, 3]), ...enc('12,34\n')]));
    eq(lines.join('|'), 'boot ok|12,34', 'text lines');
    return eq(frames.join(','), '3', 'frame payload sizes');
  });
  add('Binary protocol', 'Data frame round trip (block, 2 channels)', 'The 24-byte data header and the interleaved 12.4 fixed-point samples decode to exactly what was encoded.', () => {
    const raw = Uint16Array.from([100, 200, 300, 400, 500, 600]);   // 3 points × 2 channels
    const f = DSP.encodeData(DSP.FT.BLOCK, { cfgId: 7, seq: 9, n: 3, nch: 2, flags: 1, trigIdx: 1, dt: 50e-6, skew: 12e-6, pins: [34, 35] }, raw);
    let d;
    new DSP.StreamParser((ty, pl) => { d = DSP.decodeData(ty, pl); }, () => {}).push(f);
    eq(d.cfgId, 7, 'cfgId'); eq(d.seq, 9, 'seq'); eq(d.n, 3, 'points'); eq(d.nch, 2, 'channels'); eq(d.trigIdx, 1, 'trigger index');
    near(d.dt, 50e-6, 1e-11, 'dt (32-bit float)'); eq(d.pins.join(','), '34,35', 'pins');
    return eq(Array.from(d.raw).join(','), '100,200,300,400,500,600', 'samples');
  });
  add('Binary protocol', 'Peak-detect frames carry min,max pairs', 'With the PEAK flag each point holds two values per channel (minimum, then maximum), so the payload doubles.', () => {
    const raw = Uint16Array.from([10, 20, 30, 40]);                    // 2 points × 1 channel × (min,max)
    const f = DSP.encodeData(DSP.FT.BLOCK, { cfgId: 1, seq: 0, n: 2, nch: 1, flags: DSP.FLAG.PEAK, trigIdx: 0, dt: 1e-3, pins: [34] }, raw);
    let d;
    new DSP.StreamParser((ty, pl) => { d = DSP.decodeData(ty, pl); }, () => {}).push(f);
    eq(d.peak, true, 'peak flag');
    return eq(f.length, 10 + 24 + 4 * 2, 'frame size (10 + 24 + values×2)');
  });
  add('Binary protocol', 'Raw code → millivolts (calibration table)', 'Samples are 12.4 fixed point: value ÷ 16 = ADC code. The browser converts with the chip\'s own table, interpolating between entries.', () => {
    const lut = new Uint16Array(4096); for (let i = 0; i < 4096; i++) lut[i] = 100 + i;   // simple table: code + 100 mV
    const conv = DSP.makeConverter(lut);
    near(conv(2048 * 16), 2148, 1e-9, 'code 2048');
    near(conv(2048 * 16 + 8), 2148.5, 1e-9, 'code 2048.5');
    return near(DSP.mvToRaw16(lut, 2148.5), 2048 * 16 + 8, 0.5, 'inverse (for trigger levels)');
  });

  add('Binary protocol', 'Trigger level beyond the ADC range never triggers', 'A level above or below what the ADC can read is sent as a value no sample can reach. Clamping it to the end of the range would trigger on a clipped signal (code 4095 or 0) as if the signal crossed the level.', () => {
    const lut = new Uint16Array(4096); for (let i = 0; i < 4096; i++) lut[i] = Math.round(i * 3000 / 4095);   // 0…3000 mV
    const hys = Math.round(12 / 0.8 * 16);
    // the board's rule (firmware TrigDet, demo engine): arm past level∓hys, fire on reaching the level
    const fires = (lvl, edge) => { let armR = false, armF = false, n = 0;
      for (let cyc = 0; cyc < 4; cyc++) for (let i = 0; i < 100; i++) {   // square wave clipped at both rails
        const v = (i < 50 ? 4095 : 0) * 16;
        if (edge !== 'f') { if (v < lvl - hys) armR = true; else if (armR && v >= lvl) { n++; armR = false; } }
        if (edge !== 'r') { if (v > lvl + hys) armF = true; else if (armF && v <= lvl) { n++; armF = false; } }
      } return n; };
    const L = mv => DSP.trigRaw16(lut, mv, hys);
    eq(fires(L(3800), 'r'), 0, 'rising, level above the ADC range (old clamp fired here)');
    eq(fires(L(3800), 'f'), 0, 'falling, level above the range');
    eq(fires(L(-500), 'f'), 0, 'falling, level below the range');
    eq(fires(L(-500), 'r'), 0, 'rising, level below the range');
    eq(fires(DSP.mvToRaw16(lut, 3800), 'r') > 0, true, 'the clamped value does fire (the bug)');
    eq(fires(L(1500), 'r') > 0, true, 'level inside the range still fires');
    return eq(L(3000), 4095 * 16, 'level exactly at full scale is still reachable');
  });

  // ================================================================ text protocol
  add('Text protocol', 'Data, meta and header lines', 'Lines are recognised as data (numbers), meta (#scope …) or column headers; anything else is ignored rather than misread.', () => {
    eq(JSON.stringify(DSP.parseTextLine('12.5,1650,812').nums), '[12.5,1650,812]', 'data');
    eq(DSP.parseTextLine('12.5;1650\t812').nums.length, 3, 'mixed separators');
    eq(DSP.parseTextLine('#scope time=us units=V').kv.time, 'us', 'meta');
    eq(DSP.parseTextLine('ms,CH1_mV').kind, 'header', 'header');
    eq(DSP.parseTextLine('Charging started'), null, 'plain text');
    return eq(DSP.parseTextLine('12,abc'), null, 'mixed text/number line');
  });

  // ================================================================ measurements
  const FS = 100000;
  add('Measurements', 'DC level', 'Mean, RMS and AC RMS of a steady 1.5 V.', () => {
    const s = sig(1000, FS, () => 1.5), m = DSP.measure(s.t, s.y, 0, 1000);
    near(m.mean, 1.5, 1e-12, 'Mean'); near(m.rms, 1.5, 1e-12, 'RMS'); near(m.acrms, 0, 1e-6, 'AC RMS');
    return near(m.pp, 0, 0, 'Pk-Pk');
  });
  add('Measurements', 'Sine wave: RMS = A/√2, frequency', '1 kHz sine, 1 V amplitude on a 1.65 V offset, 100 kSa/s, exactly 10 periods.', () => {
    const s = sig(1000, FS, t => 1.65 + Math.sin(2 * Math.PI * 1000 * t)), m = DSP.measure(s.t, s.y, 0, 1000);
    near(m.mean, 1.65, 1e-9, 'Mean'); near(m.acrms, 1 / Math.SQRT2, 1e-6, 'AC RMS');
    near(m.rms, Math.sqrt(1.65 ** 2 + 0.5), 1e-6, 'RMS (DC and AC together)');
    near(m.pp, 2, 1e-3, 'Pk-Pk');
    near(m.freq, 1000, 0.5, 'Frequency');
    return near(m.period, 1e-3, 5e-7, 'Period');
  });
  add('Measurements', 'Top/Base ignore spikes; Max/Min do not', 'A 0 V / 3.3 V square wave with ±30 mV noise and a few 0.4 V spikes. Top and Base stay at the true levels; Max and Min include the spikes. This is why Max/Min jump around on a real signal.', () => {
    const r = rng(1);
    const s = sig(2000, FS, (t, i) => ((t * 500) % 1 < 0.25 ? 3.3 : 0) + (r() - 0.5) * 0.06 + (i % 397 === 5 ? 0.4 : 0));
    const m = DSP.measure(s.t, s.y, 0, 2000);
    near(m.top, 3.3, 0.02, 'Top'); near(m.base, 0, 0.02, 'Base'); near(m.amp, 3.3, 0.03, 'Amplitude');
    if (!(m.max > 3.6)) throw new Error('Max should include the spike, got ' + m.max);
    near(m.duty, 0.25, 0.01, 'Duty');
    return near(m.freq, 500, 0.5, 'Frequency') + `; Max = ${fmt(m.max)} (spike included)`;
  });
  add('Measurements', 'Rise time of an RC step = 2.197 τ', 'A capacitor charging through a resistor rises from 10 % to 90 % in τ·ln 9 ≈ 2.197 τ, when the step settles fully.', () => {
    const tau = 1e-3;
    const s = sig(2000, FS, t => t < 2e-3 ? 0 : 3 * (1 - Math.exp(-(t - 2e-3) / tau)));
    const m = DSP.measure(s.t, s.y, 0, 2000);
    return near(m.rise, tau * Math.log(9), tau * 0.01, 'Rise');
  });
  add('Measurements', 'Area = ∫ v dt', 'A constant 2 V for 10 ms has an area of 0.02 V·s (trapezoid rule, exact for straight lines).', () => {
    const s = sig(1001, FS, () => 2), m = DSP.measure(s.t, s.y, 0, 1001);
    return near(m.area, 0.02, 1e-12, 'Area');
  });

  // ================================================================ calculus
  add('Calculus', 'd/dt of 3t² + 1 is 6t', 'The least-squares slope over a symmetric window is exact for a parabola, so dv/dt has no method error here.', () => {
    const n = 200, s = sig(n, 1000, t => 3 * t * t + 1), d = new Float64Array(n);
    DSP.derivative(s.t, s.y, n, 3, d);
    let worst = 0; for (let i = 3; i < n - 3; i++) worst = Math.max(worst, Math.abs(d[i] - 6 * s.t[i]));
    return near(worst, 0, 1e-9, 'largest error (inside the window margin)');
  });
  add('Calculus', 'd/dt of sin(ωt) is ω·cos(ωt)', '50 Hz sine at 10 kSa/s with a ±3-sample window. A wider window smooths more but bends fast signals; here the error stays below 0.2 %.', () => {
    const n = 2000, w = 2 * Math.PI * 50, s = sig(n, 10000, t => Math.sin(w * t)), d = new Float64Array(n);
    DSP.derivative(s.t, s.y, n, 3, d);
    let worst = 0; for (let i = 3; i < n - 3; i++) worst = Math.max(worst, Math.abs(d[i] - w * Math.cos(w * s.t[i])));
    return near(worst / w, 0, 0.002, 'largest error ÷ ω');
  });
  add('Calculus', 'Derivative magnifies noise', 'Why derivative traces look rough: white noise of 1 mV RMS, differentiated with a ±1-sample window at 10 kSa/s, becomes several volts per second. A ±8 window cuts it by about 14 times (theory: √(Σk² ratio) = √(408/2) ≈ 14.3).', () => {
    const r = rng(7), n = 4000, s = sig(n, 10000, () => (r() - 0.5) * 0.001 * Math.sqrt(12));
    const rmsOf = w => { const d = new Float64Array(n); DSP.derivative(s.t, s.y, n, w, d); let a = 0; for (let i = 10; i < n - 10; i++) a += d[i] * d[i]; return Math.sqrt(a / (n - 20)); };
    const r1 = rmsOf(1), r8 = rmsOf(8);
    if (!(r1 > 5 && Math.abs(r1 / r8 - 14.3) < 1.5)) throw new Error(`noise after d/dt: ±1 window ${fmt(r1)} V/s, ±8 window ${fmt(r8)} V/s`);
    return `±1 window: ${fmt(r1)} V/s RMS; ±8 window: ${fmt(r8)} V/s RMS; ratio ${fmt(r1 / r8)}`;
  });
  add('Calculus', '∫ cos(ωt) dt is sin(ωt)/ω', 'The running integral (trapezoid rule) of a 50 Hz cosine at 10 kSa/s, starting from zero.', () => {
    const n = 2000, w = 2 * Math.PI * 50, s = sig(n, 10000, t => Math.cos(w * t)), o = new Float64Array(n);
    DSP.integral(s.t, s.y, n, 0, o);
    let worst = 0; for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(o[i] - Math.sin(w * s.t[i]) / w));
    return near(worst * w, 0, 1e-3, 'largest error × ω');
  });
  add('Calculus', 'Integral starts at zero where asked', 'iv1 is zero at the left edge of the screen: the integral is shifted so that the chosen sample reads 0.', () => {
    const n = 100, s = sig(n, 1000, () => 2), o = new Float64Array(n);
    DSP.integral(s.t, s.y, n, 40, o);
    near(o[40], 0, 1e-15, 'value at the zero point');
    return near(o[90] - o[40], 2 * 0.05, 1e-12, 'growth over 50 ms at 2 V');
  });
  add('Calculus', 'Moving average (BW limit) keeps DC, smooths noise', 'A 9-point moving average leaves a steady level unchanged and divides white noise RMS by about 3 (√9).', () => {
    const r = rng(3), n = 5000, y = new Float32Array(n), o = new Float32Array(n);
    for (let i = 0; i < n; i++) y[i] = 1 + (r() - 0.5);
    DSP.movingAverage(y, n, 9, o);
    let a = 0, b = 0, ma = 0; for (let i = 10; i < n - 10; i++) { a += (y[i] - 1) ** 2; b += (o[i] - 1) ** 2; ma += o[i]; }
    near(ma / (n - 20), 1, 0.01, 'mean after filter');
    return near(Math.sqrt(a / b), 3, 0.35, 'noise reduction factor');
  });

  // ================================================================ trigger
  add('Trigger', 'Edge found at the exact crossing time', 'A 1 kHz sine (phase-shifted so the first crossing is at 47.7 µs) crosses 0 V upwards once per millisecond. The trigger interpolates between samples, so the times are exact to well under one sample (10 µs).', () => {
    const s = sig(5000, FS, t => Math.sin(2 * Math.PI * 1000 * t - 0.3));
    const out = [];
    DSP.scanEdges(i => s.t[i], i => s.y[i], 0, 5000, 0, 0.05, 'r', { armR: false, armF: false }, out, 0, NaN);
    const want = 0.3 / (2 * Math.PI * 1000);
    near(out.length, 50, 0, 'number of rising edges');
    let worst = 0; out.forEach((e, k) => { worst = Math.max(worst, Math.abs(e.t - (want + k * 1e-3))); });
    return near(worst, 0, 1e-6, 'largest timing error (s)');
  });
  add('Trigger', 'Hysteresis stops double triggers on noisy edges', 'A slow ramp with noise crosses the level several times. With hysteresis larger than the noise, exactly one trigger results.', () => {
    const r = rng(11), s = sig(1000, 1000, t => t + (r() - 0.5) * 0.02);
    const out = [];
    DSP.scanEdges(i => s.t[i], i => s.y[i], 0, 1000, 0.5, 0.03, 'r', { armR: false, armF: false }, out, 0, NaN);
    return eq(out.length, 1, 'triggers');
  });
  add('Trigger', 'Holdoff ignores triggers that come too soon', 'A 1 kHz square wave with 2.5 ms holdoff triggers at most every 3 ms.', () => {
    const s = sig(2000, FS, t => (t * 1000) % 1 < 0.5 ? 1 : 0);
    const out = [];
    DSP.scanEdges(i => s.t[i], i => s.y[i], 0, 2000, 0.5, 0.1, 'r', { armR: false, armF: false }, out, 2.5e-3, NaN);
    let minGap = Infinity; for (let i = 1; i < out.length; i++) minGap = Math.min(minGap, out[i].t - out[i - 1].t);
    return near(minGap, 3e-3, 1e-5, 'smallest gap between triggers');
  });

  // ================================================================ FFT
  add('FFT', 'Sine amplitude in dBV', 'A 1 V-peak sine is 0.707 V RMS = −3.01 dBV. With the Hann window the peak bin reads that level at the right frequency.', () => {
    const N = 4096, fs = 40960, f0 = 1000;                              // 1000 Hz lands exactly on bin 100
    const y = new Float64Array(N); for (let i = 0; i < N; i++) y[i] = Math.sin(2 * Math.PI * f0 * i / fs);
    const sp = DSP.spectrum(y, 0, N, 1 / fs);
    let k = 1; for (let i = 1; i < sp.dbv.length; i++) if (sp.dbv[i] > sp.dbv[k]) k = i;
    near(k * sp.df, 1000, sp.df, 'peak frequency (Hz)');
    return near(sp.dbv[k], -3.01, 0.15, 'peak level (dBV)');
  });
  add('FFT', 'Line at half the sample rate', 'A signal at exactly fs/2 is sampled as +1, −1, +1, … : its RMS is 1 V = 0 dBV. The top bin must not be doubled like the others (it read +3 dB before 1.11.1).', () => {
    const N = 1024, fs = 1000;
    const y = new Float64Array(N); for (let i = 0; i < N; i++) y[i] = i % 2 ? -1 : 1;
    const sp = DSP.spectrum(y, 0, N, 1 / fs);
    near(sp.df * (sp.dbv.length - 1), 500, 1e-9, 'top bin frequency (Hz)');
    return near(sp.dbv[sp.dbv.length - 1], 0, 0.05, 'top bin level (dBV)');
  });

  add('FFT', 'Peak between two bins', 'A 0.8 V-peak sine (−4.95 dBV) half way between two bins, 2014 points padded to 2048: the strongest bin alone is half a bin off and 1.3 dB low. The peak label fits the Hann window\'s lobe to the three top bins (1.11.2) and must give the tone itself.', () => {
    const n = 2014, fs = 1.007e6, df = fs / 2048, f0 = 12.5 * df;
    const y = new Float64Array(n); for (let i = 0; i < n; i++) y[i] = 1.6 + 0.8 * Math.sin(2 * Math.PI * f0 * i / fs + 0.3);
    const sp = DSP.spectrum(y, 0, n, 1 / fs);
    let k = 2; for (let i = 3; i < sp.dbv.length; i++) if (sp.dbv[i] > sp.dbv[k]) k = i;
    const p = DSP.peakInterp(sp, k);
    if (!p.interp) throw new Error('fell back to the single bin');
    near(p.f, f0, 0.01 * df, 'peak frequency (Hz)');
    return near(p.db, 20 * Math.log10(0.8 / Math.SQRT2), 0.05, 'peak level (dBV)');
  });
  add('FFT', 'Peak too close to 0 Hz', 'With fewer than 2 cycles in the window the mirror image at −f overlaps the peak, so the lobe fit would be wrong: the label must fall back to the strongest bin.', () => {
    const n = 1000, fs = 1000, f0 = 1.5;
    const y = new Float64Array(n); for (let i = 0; i < n; i++) y[i] = Math.sin(2 * Math.PI * f0 * i / fs);
    const sp = DSP.spectrum(y, 0, n, 1 / fs);
    const p = DSP.peakInterp(sp, 2);
    if (p.interp) throw new Error('interpolated a peak below 2 cycles');
    return near(p.f, 2 * sp.df, 1e-9, 'frequency = strongest bin (Hz)');
  });

  // ================================================================ math language
  const PI = Math.PI;
  const MATH_CASES = [
    // [expression, expected, note]
    ['2 + 3 * 4', 14, '* before +'], ['(2 + 3) * 4', 20, 'brackets'], ['2 ^ 3 ^ 2', 512, '^ groups from the right: 2^(3^2)'],
    ['(2 ^ 3) ^ 2', 64, ''], ['2 ** 3', 8, '** is the same as ^'], ['7 % 3', 1, 'remainder'], ['-(3 ^ 2)', -9, 'minus before a power needs brackets'],
    ['1e-3 * 1000', 1, 'exponent notation'], ['.5 + .5', 1, 'leading dot'], ['1 / 0', Infinity, 'division by zero gives Infinity (not drawn)'],
    ['3 > 2', 1, 'comparison: true = 1'], ['3 < 2', 0, 'false = 0'], ['2 >= 2', 1, ''], ['2 == 2', 1, ''], ['2 != 2', 0, ''],
    ['1 > 0 ? 5 : 6', 5, 'condition ? a : b'], ['1 && 0', 0, 'and'], ['1 || 0', 1, 'or'], ['!0', 1, 'not'],
    ['PI', PI, 'π'], ['pi', PI, ''], ['E', Math.E, 'e = 2.718…'],
    ['sin(PI / 2)', 1, 'radians'], ['cos(0)', 1, ''], ['tan(PI / 4)', 1, ''], ['asin(1)', PI / 2, ''], ['acos(1)', 0, ''], ['atan(1)', PI / 4, ''],
    ['atan2(1, -1)', 3 * PI / 4, 'atan2(y, x): full-circle angle'], ['sinh(0)', 0, ''], ['cosh(0)', 1, ''], ['tanh(100)', 1, ''],
    ['exp(1)', Math.E, ''], ['log(E)', 1, 'log = natural logarithm (ln)'], ['log10(1000)', 3, ''], ['log2(8)', 3, ''],
    ['sqrt(16)', 4, ''], ['cbrt(-27)', -3, 'cube root keeps the sign'], ['abs(-2.5)', 2.5, ''], ['sign(-3)', -1, ''], ['sign(0)', 0, ''],
    ['floor(-2.5)', -3, 'down'], ['ceil(-2.5)', -2, 'up'], ['round(2.5)', 3, 'halves go up'], ['round(-2.5)', -2, 'halves go up (towards +∞)'], ['trunc(-2.7)', -2, 'towards zero'],
    ['min(3, 1, 2)', 1, 'any number of arguments'], ['max(3, 1, 2)', 3, ''], ['pow(2, 10)', 1024, ''], ['hypot(3, 4)', 5, '√(a² + b²)'],
    ['clip(5, 0, 3.3)', 3.3, 'limit to a range'], ['clip(-1, 0, 3.3)', 0, ''], ['sq(-3)', 9, 'x²'], ['db(10)', 20, '20·log10|x|'], ['db(0.5)', 20 * Math.log10(0.5), ''],
    ['step(1)', 1, '1 when x > 0'], ['step(0)', 0, 'step(0) = 0'], ['step(-1)', 0, '']
  ];
  add('Math channels', 'Operators, constants and every function', 'Each built-in function and operator gives the mathematically correct value. The reference manual lists the same table.', () => {
    const lines = [];
    for (const [ex, want, note] of MATH_CASES) {
      const got = evalExpr(ex);
      const ok = want === Infinity ? got === Infinity : Math.abs(got - want) <= 1e-12 * Math.max(1, Math.abs(want));
      if (!ok) throw new Error(`${ex} gave ${got}, expected ${want}`);
      lines.push(ex + ' = ' + fmt(got));
    }
    return `${MATH_CASES.length} expressions correct`;
  });
  add('Math channels', 'Channels, derivatives, integrals, time, constants', 'Variable names refer to the right data: v1…v4, dv1…, iv1…, t, m1… and your constants.', () => {
    const V = { v1: 1.2, v2: 3.3, dv1: 500, iv1: 0.02, t: 0.004, m1: 7, index: 2 };
    near(evalExpr('(v2 - v1) / R', V, { R: 10e3 }), 2.1e-4, 1e-15, '(v2 − v1)/R');
    near(evalExpr('C * dv1', V, { C: 100e-9 }), 5e-5, 1e-15, 'C·dv1');
    near(evalExpr('iv1 / t', V), 5, 1e-12, 'iv1 / t');
    return near(evalExpr('m1 * 2', V), 14, 0, 'm1 used by M2');
  });
  add('Generator', 'Sine frequency snaps to whole steps', 'The sine generator only makes multiples of one step (≈130.6 Hz): the app jumps to the nearest step and sends the middle of the step, which the board rounds down to the same step.', () => {
    const S = DSP.SINE_STEP, bad = [];
    [[1000, 8], [914.2, 7], [5000, 38], [20000, 153], [50000, 383], [100000, 766], [130, 1], [10, 1], [1e9, DSP.SINE_KMAX], [NaN, 1]].forEach(([f, k]) => { const r = DSP.sineSnap(f); if (r.k !== k) bad.push(f + ' -> k=' + r.k + ' (expected ' + k + ')'); });
    // what the board does with the request: floor(req / step) must give k back, also if the board's step is 0.2 % off
    for (let k = 1; k <= DSP.SINE_KMAX; k++) {
      const r = DSP.sineSnap(k * S);
      if (r.k !== k) { bad.push('k=' + k + ' not stable'); break; }
      [0.998, 1, 1.002].forEach(m => { if (Math.floor(r.req / (S * m)) !== k && k < 120) bad.push('k=' + k + ' board step x' + m + ' -> ' + Math.floor(r.req / (S * m))); });
      if (r.req < 135 || r.req > 200000) { bad.push('k=' + k + ' request ' + r.req + ' outside the firmware limits'); break; }
    }
    if (bad.length) throw new Error(bad.slice(0, 4).join('; '));
    const t = DSP.sineSnap(1000);
    return '1000 Hz -> step ' + t.k + ' = ' + t.f + ' Hz (request ' + t.req + '); all ' + DSP.SINE_KMAX + ' steps send a request inside 135 Hz … 200 kHz';
  });
  add('Math channels', 'Live readings (freq1, pp1, acrms2 …) in an expression', 'The numbers of the Measure list can be used by name inside a math expression: a rebuilt, phase-shifted sine from freq1 and pp1 lands on the ideal sine.', () => {
    // names and sources
    const N = (id, type, src) => { const r = DSP.measName(id); if (!r || r.type !== type || r.src !== src) throw new Error(id + ' -> ' + JSON.stringify(r)); };
    N('freq1', 'freq', 'CH1'); N('acrms4', 'acrms', 'CH4'); N('pp_m2', 'pp', 'M2'); N('duty3', 'duty', 'CH3'); N('area_m1', 'area', 'M1');
    ['freq0', 'freq5', 'freq_m0', 'freq_m5', 'xfreq1', 'pp', 'freq1x'].forEach(id => { if (DSP.measName(id)) throw new Error(id + ' accepted'); });
    // a value substituted by name
    near(evalExpr('pp1 / 2 * 3', { Q: { pp1: 4 } }), 6, 1e-12, 'pp1/2·3 with pp1 = 4');
    // a sine measured on a window, then rebuilt with a phase shift
    const fs = 250000, n = 3000, f0 = 1234.5, A = 1.0, off = 1.65, ph = 0.5;
    const s = sig(n, fs, tt => off + A * Math.sin(2 * Math.PI * f0 * (tt - 0.004)));
    const m = DSP.measure(s.t, s.y, 0, n);
    const Q = { mean1: m.mean, pp1: m.pp, freq1: m.freq };
    near(m.freq, f0, f0 * 1e-4, 'measured frequency');
    const c = DSP.compileMath('mean1 + pp1 / 2 * sin(2 * pi * freq1 * (t - 0.004) + ' + ph + ')', [], 1);
    ['mean1', 'pp1', 'freq1'].forEach(u => { if (!c.used.has(u)) throw new Error(u + ' not recorded as used'); });
    const out = new Float64Array(n), Z = new Float64Array(n);
    c.fn(n, s.t, s.y, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, Z, {}, DSP.HELPERS, Q, out);
    let e = 0;
    for (let i = 0; i < n; i++) e = Math.max(e, Math.abs(out[i] - (off + A * Math.sin(2 * Math.PI * f0 * (s.t[i] - 0.004) + ph))));
    if (e > 0.01) throw new Error('rebuilt sine differs from the ideal one by ' + e + ' V');
    return 'rebuilt shifted sine within ' + (e * 1000).toFixed(1) + ' mV of the ideal one over ' + n + ' points';
  });
  add('Math channels', 'Live readings: where they are allowed', 'A reading of a later math channel, or a reading inside the constants block, is refused with a clear message.', () => {
    const c = (e, i) => () => DSP.compileMath(e, [], i);
    return [
      throwsMsg(c('freq_m2 * 2', 2), /later math/, 'freq_m2 inside M2'),
      throwsMsg(c('pp_m1', 1), /later math/, 'pp_m1 inside M1'),
      (() => { evalExpr('freq_m1', { index: 2, Q: { freq_m1: 5 } }); return 'freq_m1 inside M2: ok'; })(),
      (() => { const r = DSP.parseConstants('A = pp1 / 2'); if (!/live reading/.test(r.error)) throw new Error('reading in constants accepted: ' + r.error); return 'reading in constants: refused'; })(),
      (() => { const r = DSP.parseConstants('freq1 = 3'); if (!/reserved/.test(r.error)) throw new Error('constant named freq1 accepted'); return 'constant named "freq1": rejected'; })()
    ].join('; ');
  });
  add('Math channels', 'Constants block', 'Constants are read in order, may use earlier constants and functions, and accept // or # comments.', () => {
    const r = DSP.parseConstants('R = 10e3\nC = 100e-9   // farads\ntau = R * C\n# a comment line\nf = 1 / (2 * PI * tau)');
    eq(r.error, null, 'error');
    near(r.values.tau, 1e-3, 1e-15, 'tau');
    return near(r.values.f, 159.15494309, 1e-6, 'f');
  });
  add('Math channels', 'Mistakes are rejected, never guessed', 'Typing errors give a clear message instead of a wrong trace (e.g. "2 3" is not read as 23).', () => {
    const c = (e, i = 1) => () => DSP.compileMath(e, [], i);
    return [
      throwsMsg(c('2 3'), /syntax/, '"2 3"'),
      throwsMsg(c('v1 v2'), /syntax/, '"v1 v2"'),
      throwsMsg(c('-v1^2'), /brackets/, '"-v1^2"'),
      throwsMsg(c('foo(v1)'), /unknown function/, '"foo(v1)"'),
      throwsMsg(c('x * 2'), /unknown name/, '"x * 2"'),
      throwsMsg(c('m2 + 1', 1), /later math/, '"m2" inside M1'),
      throwsMsg(c('(v1'), /syntax/, '"(v1"'),
      (() => { const r = DSP.parseConstants('t = 1'); if (!/reserved/.test(r.error)) throw new Error('constant named t accepted'); return 'constant named "t": rejected'; })()
    ].join('; ');
  });

  // ================================================================ equivalent-time sampling
  // A 0…3 V square wave whose edge rises in 100 ns, "sampled" like the board does (24 000 samples, 4 µs
  // apart, 3 mV noise). Folding must find the period and rebuild the 100 ns edge from 4 µs samples.
  function etsSquare(f, n, noise, seed, jitterS) {
    const r = rng(seed), y = new Float64Array(n), dt = 4e-6, tr = 100e-9;
    const g = () => { let u = 0; for (let i = 0; i < 12; i++) u += r(); return u - 6; };
    for (let k = 0; k < n; k++) {
      let ph = (k * dt + (jitterS ? g() * jitterS : 0)) * f; ph -= Math.floor(ph);
      const x = ph / f;                                   // time since the rising edge
      const rise = Math.min(1, x / tr), fall = ph >= 0.5 ? Math.min(1, (x - 0.5 / f) / tr) : 0;
      y[k] = 3 * (rise - fall) + g() * noise;
    }
    return y;
  }
  add('Equivalent-time sampling', 'Period found to better than 1 ppm', 'A 20 011 Hz square sampled every 4 µs (1921 periods in the record): the measured period is within 1 part per million.', () => {
    const y = etsSquare(20011, 24000, 0.003, 7);
    const p = DSP.etsPeriod(y, 24000, 1.5, 0.015, false);
    eq(p.ok, true, 'period found');
    return near(250000 / p.P, 20011, 20011e-6, 'frequency (Hz)');
  });
  add('Equivalent-time sampling', 'A fast edge is rebuilt from slow samples', 'Folding the record puts each 4 µs sample at its place in the period: the 100 ns edge (10–90 % = 80 ns) comes back to within a few bins of 25 ns.', () => {
    const n = 24000, y = etsSquare(20011, n, 0.003, 11), p = DSP.etsPeriod(y, n, 1.5, 0.015, false);
    const T = p.P * 4e-6, { B, fill } = DSP.etsBins(n, p.P, 2000);
    const F = DSP.etsFold(y, n, p.P, B, 0), a = DSP.etsAlign(F.v, B, 1.5, false), i0 = Math.round(a * B - 0.5);
    let ja = 0; while (F.v[((i0 + ja) % B + B) % B] > 0.3 && ja > -B / 2) ja--;
    let jc = 0; while (F.v[((i0 + jc) % B + B) % B] < 2.7 && jc < B / 2) jc++;
    near(fill, 1, 0.05, 'bins filled');
    return near((jc - ja) * T / B * 1e9, 80, 60, '10–90 % rise (ns)');
  });
  add('Equivalent-time sampling', 'A locked signal is recognised', 'At exactly 10 000 Hz the period is 25 whole samples: every period is sampled at the same 25 places, so ETS cannot add detail — the finest filled resolution stays at about one sample interval.', () => {
    const n = 24000, y = etsSquare(10000, n, 0.003, 3), p = DSP.etsPeriod(y, n, 1.5, 0.015, false);
    eq(p.ok, true, 'period found');
    const { B } = DSP.etsBins(n, p.P, 4000);
    if (!(B < 1.5 * p.P)) throw new Error(`locked signal gave ${B} bins for ${p.P.toFixed(2)} samples per period`);
    return `${B} usable bins for ${p.P.toFixed(3)} samples per period (no gain)`;
  });
  add('Equivalent-time sampling', 'Locked to the sample clock: the real places are found', 'A period of 2589/320 samples (the test board\'s 30.9 kHz square: generator and ADC count the same 80 MHz clock) puts the samples on 2589 places per period, 12.5 ns apart. The lock is found within the record\'s reach (here 0.01 ppm off), not at 2 ppm off; 25.0000001 samples is the whole-number lock (q = 1).', () => {
    const n = 24000, P = 2589 / 320;
    const a = DSP.etsLock(P * (1 + 1e-8), n, 6000), b = DSP.etsLock(P * (1 + 2e-6), n, 6000), c = DSP.etsLock(25.0000001, n, 6000);
    eq(a && `${a.p}/${a.q}`, '2589/320', '0.01 ppm off');
    if (b && b.p === 2589 && b.q === 320) throw new Error('2 ppm off was still taken as 2589/320');
    eq(c && `${c.p}/${c.q}`, '25/1', 'whole number');
    return `2589/320 found; 2 ppm off: ${b ? b.p + '/' + b.q : 'no lock'}; 25/1 found`;
  });
  add('Equivalent-time sampling', 'Locked signal: steady bin count from noisy records', 'Eight records of a square locked at 2589/320 samples (3 mV noise, a different start in each): one record\'s period estimate alone can miss the lock, but the period pooled over the records finds it every time, and the fold with 2589 bins fills every bin with real samples (9 or 10 each).', () => {
    const n = 24000, f = 250000 * 320 / 2589;
    let pool = null, locks = [], last;
    for (let s = 0; s < 8; s++) {
      const y = etsSquare(f, n + 37 * s, 0.003, 100 + s).slice(37 * s), p = DSP.etsPeriod(y, n, 1.5, 0.015, false);
      eq(p.ok, true, 'period found');
      pool = DSP.etsPoolAdd(pool, p.P, 'k');
      const L = DSP.etsLock(pool.P, n, 6000); locks.push(L ? `${L.p}/${L.q}` : '-'); last = { y, L };
    }
    if (locks.slice(1).some(x => x !== '2589/320')) throw new Error('locks per record: ' + locks.join(' '));
    const { y, L } = last, F = DSP.etsFold(y, n, L.p / L.q, L.p, 0.5 / L.q);
    const cnt = new Int32Array(L.p); for (let k = 0; k < n; k++) { const ph = ((k + 0.5 / L.q) * L.q / L.p) % 1; cnt[Math.min(L.p - 1, Math.floor(ph * L.p))]++; }
    near(F.fill, 1, 0, 'bins filled');
    const mn = Math.min(...cnt), mx = Math.max(...cnt);
    if (mn < 9 || mx > 10) throw new Error(`samples per bin ${mn}…${mx}`);
    return `locks: ${locks.join(' ')}; 2589 bins all filled, ${mn}–${mx} samples each`;
  });
  add('Equivalent-time sampling', 'Period pool restarts when the frequency changes', 'The pooled period keeps at most 8 records that agree within 2 ppm; a change of 750 ppm (10 013 → 10 020 Hz) or another trigger source starts a new pool at once.', () => {
    let p = null;
    for (const x of [24.96875, 24.968751, 24.968749, 24.96875]) p = DSP.etsPoolAdd(p, x, 'a');
    eq(p.list.length, 4, 'agreeing records pooled');
    near(p.P, 24.96875, 1e-9, 'pooled period');
    const q = DSP.etsPoolAdd(p, 24.95, 'a'), r = DSP.etsPoolAdd(p, 24.96875, 'b');
    eq(q.list.length + r.list.length, 2, 'new frequency / new source: fresh pools');
    for (let i = 0; i < 20; i++) p = DSP.etsPoolAdd(p, 24.96875, 'a');
    eq(p.list.length, 8, 'at most 8 records');
    return 'pooled 4 → restart on 750 ppm or a new source → capped at 8';
  });
  add('Equivalent-time sampling', 'A clock-locked source is not drift-followed; a drifting one is', 'Records that agree and lock to the sample clock (2589/320) are folded with exactly that period even if drift following would have been chosen for one of them (from the third agreeing record on); a source whose period moves by 100 ppm between records (an RC oscillator) never pools 3 records and keeps drift following.', () => {
    const n = 24000, P = 2589 / 320, cyc = new Float64Array(1);
    let pool = null, r;
    for (let i = 0; i < 3; i++) { r = DSP.etsChoose(pool, { P: P * (1 + (i - 1) * 2e-8) }, { cyc }, n, 'k'); pool = r.pool; }
    eq(r.cyc, null, 'third locked record: drift following dropped');
    near(r.P, P, 0, 'period = 2589/320 exactly');
    pool = null;
    for (let i = 0; i < 6; i++) { r = DSP.etsChoose(pool, { P: 24.85 * (1 + i * 1e-4) }, { cyc }, n, 'k'); pool = r.pool; if (r.cyc !== cyc) throw new Error(`drifting record ${i} lost drift following`); }
    return 'locked: period exactly 2589/320, no tracking; drifting: tracked in all 6 records (pool ' + pool.list.length + ')';
  });
  add('Equivalent-time sampling', 'Non-repeating signals are refused', 'Random noise and a signal with only 10 periods in the record give no period, so the scope shows the plain record instead of an invented one.', () => {
    const r = rng(9), n = 24000, y = new Float64Array(n);
    for (let k = 0; k < n; k++) y[k] = 1.5 + (r() - 0.5);
    const p1 = DSP.etsPeriod(y, n, 1.5, 0.015, false);
    const p2 = DSP.etsPeriod(etsSquare(104, n, 0.003, 4), n, 1.5, 0.015, false);   // 10 periods in 96 ms
    eq(p1.ok, false, 'noise accepted');
    eq(p2.ok, false, '10 periods accepted');
    return `noise: ${p1.why}; 10 periods: ${p2.why}`;
  });
  add('Equivalent-time sampling', 'Jitter blurs, it does not break', 'With 300 ns RMS timing jitter on every sample the period is still found, and the folded edge widens to roughly the jitter (like persistence on a bench scope).', () => {
    const n = 24000, y = etsSquare(20011, n, 0.003, 5, 300e-9), p = DSP.etsPeriod(y, n, 1.5, 0.015, false);
    eq(p.ok, true, 'period found');
    const T = p.P * 4e-6, B = 1000, F = DSP.etsFold(y, n, p.P, B, 0), a = DSP.etsAlign(F.v, B, 1.5, false), i0 = Math.round(a * B - 0.5);
    let ja = 0; while (F.v[((i0 + ja) % B + B) % B] > 0.3 && ja > -B / 2) ja--;
    let jc = 0; while (F.v[((i0 + jc) % B + B) % B] < 2.7 && jc < B / 2) jc++;
    const w = (jc - ja) * T / B * 1e9;
    if (!(w > 400 && w < 1500)) throw new Error(`folded 10–90 % width ${w.toFixed(0)} ns, expected ≈ 2.56 × 300 = 770 ns`);
    return `folded 10–90 % width ${w.toFixed(0)} ns (expected ≈ 770 ns for 300 ns RMS)`;
  });

  // A sine: 1.65 V ± amp, 4 µs samples; `ppm` = frequency drift over the whole record (a slow RC oscillator), jitterS = timing jitter.
  function etsSine(f, n, amp, noise, seed, ppm, jitterS) {
    const r = rng(seed), y = new Float64Array(n), dt = 4e-6, Trec = n * dt;
    const g = () => { let u = 0; for (let i = 0; i < 12; i++) u += r(); return u - 6; };
    for (let k = 0; k < n; k++) {
      const t = k * dt + (jitterS ? g() * jitterS : 0);
      y[k] = 1.65 + amp * Math.sin(2 * Math.PI * (f * t + 0.5 * f * (ppm || 0) * 1e-6 * t * t / Trec)) + g() * noise;
    }
    return y;
  }
  function etsSineError(y, n, amp, track) {     // RMS difference between the folded record and the ideal sine (V)
    const p = DSP.etsPeriod(y, n, 1.65, 0.015, false);
    if (!p.ok) throw new Error('period not found: ' + p.why);
    const cyc = track ? DSP.etsDrift(y, n, p).cyc : null;
    if (track && !cyc) throw new Error('drift tracking not used');
    const { B } = DSP.etsBins(n, p.P, 1000, cyc), F = DSP.etsFold(y, n, p.P, B, 0, cyc), a = DSP.etsAlign(F.v, B, 1.65, false);
    let se = 0, m = 0;
    for (let i = 0; i < B; i++) { if (!isFinite(F.v[i])) continue; const ph = (i + 0.5) / B - a; se += (F.v[i] - 1.65 - amp * Math.sin(2 * Math.PI * ph)) ** 2; m++; }
    return { rms: Math.sqrt(se / m), B, P: p.P };
  }
  add('Equivalent-time sampling', 'A sine is rebuilt from slow samples', 'A 20 011 Hz sine (0.8 V amplitude) sampled every 4 µs is only 12.5 points per period; folded, it matches the ideal sine to within the noise (a few mV).', () => {
    const n = 24000, e = etsSineError(etsSine(20011, n, 0.8, 0.003, 21), n, 0.8);
    if (!(e.rms < 0.006)) throw new Error(`folded sine differs from the ideal by ${(e.rms * 1000).toFixed(1)} mV RMS`);
    return `${(e.rms * 1000).toFixed(1)} mV RMS from the ideal sine, ${e.B} bins per ${e.P.toFixed(2)} samples`;
  });
  add('Equivalent-time sampling', 'Oscillator drift smears the fold', 'A sine whose frequency drifts during the record (like an RC oscillator warming up): 20 ppm hardly matters (the fold uses the best constant period), but 2000 ppm smears the folded curve badly.', () => {
    const n = 24000, e1 = etsSineError(etsSine(20011, n, 0.8, 0.003, 22, 20), n, 0.8), e2 = etsSineError(etsSine(20011, n, 0.8, 0.003, 22, 2000), n, 0.8);
    if (!(e1.rms < 0.01)) throw new Error(`20 ppm drift: ${(e1.rms * 1000).toFixed(0)} mV RMS`);
    if (!(e2.rms > e1.rms * 3)) throw new Error(`2000 ppm drift should be much worse than 20 ppm (${(e2.rms * 1000).toFixed(0)} vs ${(e1.rms * 1000).toFixed(0)} mV)`);
    return `20 ppm drift: ${(e1.rms * 1000).toFixed(1)} mV RMS, 2000 ppm: ${(e2.rms * 1000).toFixed(0)} mV RMS`;
  });
  add('Equivalent-time sampling', 'Following a drifting source', 'The same drifting sines (20 ppm and 2000 ppm over the record), folded with every sample placed from its own neighbouring level crossings instead of one period: the fold stays within a few mV of the ideal sine, and a steady square wave is left on the single period (its edges are faster than the samples, so single crossings tell nothing).', () => {
    const n = 24000, e1 = etsSineError(etsSine(20011, n, 0.8, 0.003, 22, 20), n, 0.8, true), e2 = etsSineError(etsSine(20011, n, 0.8, 0.003, 22, 2000), n, 0.8, true);
    if (!(e1.rms < 0.01)) throw new Error(`20 ppm drift, tracked: ${(e1.rms * 1000).toFixed(1)} mV RMS`);
    if (!(e2.rms < 0.012)) throw new Error(`2000 ppm drift, tracked: ${(e2.rms * 1000).toFixed(1)} mV RMS (single period gave about 350)`);
    const sq = etsSquare(20011, n, 0.003, 7), pq = DSP.etsPeriod(sq, n, 1.5, 0.015, false), dq = DSP.etsDrift(sq, n, pq);
    if (dq.cyc) throw new Error('a steady square wave was tracked');
    return `tracked: ${(e1.rms * 1000).toFixed(1)} mV (20 ppm), ${(e2.rms * 1000).toFixed(1)} mV (2000 ppm); steady square: single period`;
  });

  // ================================================================ statistics & formatting
  add('Statistics', 'Mean and standard deviation', 'The statistics readout (μ, σ) uses the sample standard deviation. For 2, 4, 4, 4, 5, 5, 7, 9: μ = 5, σ = 2.138.', () => {
    const s = new DSP.RunningStats(); [2, 4, 4, 4, 5, 5, 7, 9].forEach(x => s.add(x)); s.add(NaN);
    near(s.mean, 5, 1e-12, 'μ'); near(s.sd, 2.13808994, 1e-7, 'σ'); eq(s.n, 8, 'n (NaN skipped)');
    return near(s.max - s.min, 7, 0, 'max − min');
  });
  add('Statistics', 'Stays accurate over long runs', 'One million readings around 1.65 V with 1 mV spread: the running method keeps full precision (no drift from adding large numbers).', () => {
    const r = rng(5), s = new DSP.RunningStats();
    for (let i = 0; i < 1e6; i++) s.add(1.65 + (r() - 0.5) * 0.001 * Math.sqrt(12));
    near(s.mean, 1.65, 1e-5, 'μ');
    return near(s.sd, 0.001, 2e-5, 'σ');
  });
  add('Display', 'Engineering units', 'Values are shown with SI prefixes: 0.0015 A → 1.50 mA, 2.2e-7 F → 220 nF.', () => {
    eq(DSP.fmtSI(0.0015, 'A'), '1.50 mA', '0.0015 A');
    eq(DSP.fmtSI(2.2e-7, 'F'), '220 nF', '2.2e-7 F');
    return eq(DSP.fmtSI(0.5, 'V', 3, true), '500 mV', '0.5 V');
  });

  // ================================================================ colour-graded persistence
  add('Colour grade', 'A capture counts once per pixel', 'A trace that crosses the same pixel several times in one capture (a steep edge drawn there and back) adds 1, not 3, so the colour means “reached in this fraction of captures”.', () => {
    const G = DSP.gradeNew(20, 20);
    DSP.gradeBegin(G);
    DSP.gradeSeg(G, 5.5, 1.5, 5.5, 18.5, 0, 0, 20, 20); DSP.gradeSeg(G, 5.5, 18.5, 5.5, 1.5, 0, 0, 20, 20); DSP.gradeSeg(G, 5.5, 1.5, 5.5, 18.5, 0, 0, 20, 20);
    eq(G.cnt[10 * 20 + 5], 1, 'count after one capture');
    DSP.gradeBegin(G); DSP.gradeSeg(G, 5.5, 1.5, 5.5, 18.5, 0, 0, 20, 20);
    eq(G.cnt[10 * 20 + 5], 2, 'count after two captures');
    return eq(G.n, 2, 'captures n');
  });
  add('Colour grade', 'Steep and slanted lines leave no holes', 'A vertical jump of 50 pixels between two samples and a diagonal line both hit every row they span, and nothing outside the pane is touched.', () => {
    const G = DSP.gradeNew(60, 60);
    DSP.gradeBegin(G);
    DSP.gradeSeg(G, 10.5, 5.5, 11.5, 55.5, 0, 0, 30, 60);          // nearly vertical edge
    for (let y = 6; y <= 55; y++) if (!(G.cnt[y * 60 + 10] || G.cnt[y * 60 + 11])) throw new Error(`hole in the edge at row ${y}`);
    DSP.gradeSeg(G, 0.5, 0.5, 59.5, 59.5, 0, 0, 30, 60);           // diagonal, clipped at x = 30
    for (let y = 1; y < 30; y++) if (!G.cnt[y * 60 + y]) throw new Error(`hole in the diagonal at ${y}`);
    let outside = 0; for (let y = 0; y < 60; y++) for (let x = 30; x < 60; x++) outside += G.cnt[y * 60 + x];
    return eq(outside, 0, 'hits outside the pane');
  });
  add('Colour grade', 'A one-off glitch stays visible', 'After 1000 captures a pixel reached in every capture gets the top colour, and a pixel reached only once still gets a visible level instead of vanishing (logarithmic scale).', () => {
    const top = DSP.gradeLevel(1000, 1000), once = DSP.gradeLevel(1, 1000), never = DSP.gradeLevel(0, 1000), half = DSP.gradeLevel(500, 1000);
    near(top, 1, 1e-12, 'level of 1000 / 1000');
    eq(never, 0, 'level of a pixel never reached');
    if (!(once >= 0.06 && once < 0.2)) throw new Error(`level of 1 / 1000 = ${once}, expected visible but dim (0.06…0.2)`);
    if (!(half > 0.85 && half < 1)) throw new Error(`level of 500 / 1000 = ${half}`);
    return `levels: 1000/1000 → ${top.toFixed(2)}, 500/1000 → ${half.toFixed(2)}, 1/1000 → ${once.toFixed(3)}, never → 0`;
  });
  add('Colour grade', 'Fading follows the persistence time constant', 'With Long persistence (τ = 1.5 s) a count left alone for 1.5 s falls to 1/e of its value, whatever the frame rate; n fades with it, and a lone old hit is gone after about 4 τ.', () => {
    const run = (dt) => { const G = DSP.gradeNew(2, 1); DSP.gradeBegin(G); G.cnt[0] = 10; G.cnt[1] = 1; for (let t = 0; t < 1.5 - 1e-9; t += dt) DSP.gradeDecay(G, Math.exp(-dt / 1.5)); return G; };
    const a = run(0.02), b = run(0.1);
    near(a.cnt[0], 10 / Math.E, 1e-3, 'count after τ at 50 frames/s');
    near(b.cnt[0], 10 / Math.E, 1e-3, 'count after τ at 10 frames/s');
    near(a.n, 1 / Math.E, 1e-4, 'n after τ');
    const G = DSP.gradeNew(1, 1); DSP.gradeBegin(G); G.cnt[0] = 1;
    let t = 0; while (G.cnt[0] && t < 20) { DSP.gradeDecay(G, Math.exp(-0.05 / 1.5)); t += 0.05; }
    if (!(t > 3.5 * 1.5 && t < 4.3 * 1.5)) throw new Error(`lone hit lasted ${t.toFixed(2)} s, expected ≈ 3.9 τ = 5.9 s`);
    return `after τ: ${a.cnt[0].toFixed(4)} (50 fps), ${b.cnt[0].toFixed(4)} (10 fps), expected ${(10 / Math.E).toFixed(4)}; lone hit gone after ${t.toFixed(2)} s`;
  });

  function run() {
    const results = [];
    for (const t of T) {
      const r = { group: t.group, name: t.name, proves: t.proves };
      try { r.detail = t.fn() || ''; r.ok = true; } catch (e) { r.ok = false; r.detail = e.message; }
      results.push(r);
    }
    return results;
  }
  const API = { run, MATH_CASES };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = API;
    if (require.main === module) {
      const res = run(); let fail = 0;
      for (const r of res) { if (!r.ok) fail++; console.log((r.ok ? 'PASS ' : 'FAIL ') + r.group + ' — ' + r.name + ': ' + r.detail); }
      console.log(`\n${res.length - fail}/${res.length} passed`);
      process.exitCode = fail ? 1 : 0;
    }
  } else root.SelfTest = API;
})(typeof self !== 'undefined' ? self : this);
