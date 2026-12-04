// End-to-end tests of the firmware's DMA engine on the PC (host build + simulated ADC). node dmatest.js
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('../../../docs/js/dsp.js');
const TMP = path.join(os.tmpdir(), 'dt.txt');                            // command file for one run
const HOST3 = path.join(process.env.HOST_BIN_DIR || __dirname, 'host3' + (process.platform === 'win32' ? '.exe' : ''));
let fails = 0;
const ok = (c, msg) => { console.log((c ? '  ok   ' : '  FAIL ') + msg); if (!c) fails++; };
function run(cmds, loops, secs = 60, env = {}) {
  fs.writeFileSync(TMP, cmds.join('\n') + '\n');
  let out;
  try { out = execFileSync(HOST3, [TMP, String(loops)], { env: Object.assign({}, process.env, env), maxBuffer: 1 << 28, timeout: secs * 1000, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e) { if (!env.ALLOW_TIMEOUT || e.code !== 'ETIMEDOUT') throw e; out = e.stdout; }   // a capture that never triggers never returns
  const got = { T: [], B: [], S: [], order: [] };       // order: every text ('T:...') and block ('B') in arrival order
  const p = new D.StreamParser((type, pl) => {
    const c = String.fromCharCode(type);
    if (c === 'H') got.hello = JSON.parse(Buffer.from(pl).toString());
    else if (c === 'T') { const s = Buffer.from(pl).toString(); got.T.push(s); got.order.push('T:' + s); }
    else if (c === 'B' || c === 'S') { got[c].push(D.decodeData(type, pl)); if (c === 'B') got.order.push('B'); }
  }, () => {});
  p.push(out); got.crc = p.stats.crcErr; return got;
}
const cfg = o => 'CFG ' + Object.entries(Object.assign({ id: 1, ch: '34', rate: 100000, pts: 1000, pre: 500, mode: 'normal', edge: 'r', src: 0, lvl: 2000 * 16, hys: 16 * 16, acq: 'normal', auto: 100, eng: 'dma' }, o)).map(([k, v]) => `${k}=${v}`).join(' ');
const v = (b, i, c = 0) => b.raw[i * b.nch * (b.flags & 4 ? 2 : 1) + c * (b.flags & 4 ? 2 : 1)] / 16;
const rises = (b, c, lvl) => { const r = []; for (let i = 1; i < b.n; i++) if (v(b, i - 1, c) < lvl && v(b, i, c) >= lvl) r.push(i); return r; };

console.log('1. hello and probe');
let g = run([], 1);
ok(g.hello.dma && g.hello.dma.max === 1250000, 'probe max = 1.25 MSa/s (mock repeats conversions above 1.3 MHz) → ' + (g.hello.dma && g.hello.dma.max));
ok(g.hello.dma.swap === 1, 'word swap detected');
ok(g.T.some(t => t.startsWith('dma probe:')), 'probe summary text sent');

console.log('2. Normal, 1 ch, 1.25 MSa/s (fastest)');
g = run([cfg({ rate: 1250000, pts: 4000, pre: 2000 }), 'RUN'], 3);
let b = g.B[0];
ok(b && Math.abs(b.dt - 0.8e-6) < 1e-12, 'dt = 0.8 µs → ' + (b && b.dt * 1e6));
ok((b.flags & 1) && !(b.flags & 32), 'triggered, no gap, flags=' + b.flags);
ok(v(b, b.trigIdx - 1) < 2000 && v(b, b.trigIdx) >= 2000, 'trigger point at the level crossing');
let r = rises(b, 0, 2000);
ok(r.length >= 2 && Math.abs((r[1] - r[0]) * b.dt - 1e-3) < 2e-6, '1 kHz square: period ' + (r.length > 1 ? ((r[1] - r[0]) * b.dt * 1e3).toFixed(4) + ' ms' : '?'));
let mono = true; for (let i = b.trigIdx; i < b.trigIdx + 6; i++) if (v(b, i + 1) < v(b, i) - 10) mono = false;
ok(mono, 'edge rises monotonically (word order correct): ' + [0, 1, 2, 3, 4].map(k => v(b, b.trigIdx + k).toFixed(0)).join(' '));

console.log('3. Normal, 2 ch (GPIO34 square + GPIO35 10 kHz triangle), 500 kSa/s per channel');
g = run([cfg({ ch: '34,35', rate: 500000, pts: 2000, pre: 1000 }), 'RUN'], 2);
b = g.B[0];
ok(b && b.nch === 2 && Math.abs(b.dt - 2e-6) < 1e-12 && Math.abs(b.skew - 1e-6) < 1e-12, 'dt 2 µs, skew 1 µs → ' + (b.dt * 1e6) + ' / ' + (b.skew * 1e6));
r = rises(b, 1, 2000);
ok(r.length >= 2 && Math.abs((r[1] - r[0]) * b.dt - 1e-4) < 3e-6, 'channel 2 = 10 kHz triangle: period ' + (r.length > 1 ? ((r[1] - r[0]) * b.dt * 1e6).toFixed(1) + ' µs' : '?'));
let tri = true; for (let i = 0; i < 400; i++) { const x = v(b, i, 1); if (x < 300 || x > 3700) tri = false; }
ok(tri, 'channel 2 values stay within the triangle (no channel mix-up)');

console.log('4. Hi-Res, 10 kSa/s: averages many results per point');
g = run([cfg({ ch: '36', rate: 10000, pts: 1000, pre: 500, acq: 'hires', mode: 'auto', auto: 50 }), 'RUN'], 2);
ok(g.T.some(t => /eng=dma F=\d+ D=(\d+)/.test(t) && +RegExp.$1 >= 50), 'D ≥ 50 results per point: ' + g.T.find(t => t.startsWith('ok cfg')));
b = g.B[0];
let flat = []; for (let i = 0; i < b.n; i++) flat.push(v(b, i));
const sd = a => { const m = a.reduce((x, y) => x + y) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length); };
ok(sd(flat) < 0.5, 'noise on a steady input < 0.5 code (mock noise σ 2.5 codes, ÷√125 → 0.22): σ=' + sd(flat).toFixed(2));

console.log('5. Peak, 20 kSa/s, Normal trigger: min/max per point; the trigger sees raw results');
g = run([cfg({ ch: '35', rate: 20000, pts: 400, pre: 200, acq: 'peak', lvl: 2000 * 16 }), 'RUN'], 2);
b = g.B[0];
const mins = [], maxs = []; for (let i = 0; i < b.n; i++) { mins.push(b.raw[2 * i] / 16); maxs.push(b.raw[2 * i + 1] / 16); }
ok(b.flags & 4, 'PEAK flag');
ok(Math.min(...mins) < 560 && Math.max(...maxs) > 3440, '10 kHz triangle at 20 kSa/s: band reaches both extremes ' + Math.min(...mins).toFixed(0) + '…' + Math.max(...maxs).toFixed(0));

console.log('6. Roll, 2 kSa/s, Hi-Res');
g = run([cfg({ rate: 2000, mode: 'roll', acq: 'hires', pts: 0, pre: 0 }), 'RUN'], 5000);
const S = g.S;
let cont = S.length > 2; for (let i = 1; i < S.length; i++) if (S[i].first !== S[i - 1].first + S[i - 1].n) cont = false;
ok(cont, 'stream chunks contiguous: ' + S.length + ' chunks, ' + S.reduce((a, s) => a + s.n, 0) + ' points');
ok(S.length && Math.abs(S[0].dt - 5e-4) < 1e-9, 'dt 0.5 ms');

console.log('7. Auto, no trigger (level above the signal) → forced captures');
g = run([cfg({ lvl: 4000 * 16, mode: 'auto', auto: 50 }), 'RUN'], 3);
ok(g.B.length >= 2 && g.B.every(x => x.flags & 2), 'all forced: flags ' + g.B.map(x => x.flags).join(','));

console.log('8. 5 Hz signal (period 200 ms): Auto keeps the fixed bench timeout, Normal waits for every edge');
g = run([cfg({ ch: '33', rate: 100000, pts: 1000, pre: 500, mode: 'auto', auto: 50, lvl: 2000 * 16 }), 'RUN'], 8, 30);
ok(g.B.filter(x => x.flags & 2).length >= 5, 'Auto: mostly forced captures (bench behaviour): ' + g.B.map(x => x.flags & 1 ? 'T' : 'f').join(''));
g = run([cfg({ ch: '33', rate: 100000, pts: 1000, pre: 500, mode: 'normal', lvl: 2000 * 16 }), 'RUN'], 3, 30);
ok(g.B.length === 3 && g.B.every(x => (x.flags & 1) && !(x.flags & 2)), 'Normal: every capture triggered: ' + g.B.map(x => x.flags).join(','));

console.log('9. Engine switch to analogRead and back');
g = run([cfg({ eng: 'cpu', rate: 20000 }), 'RUN'], 2);
ok(g.T.some(t => /eng=cpu/.test(t)) && g.B.length > 0 && Math.abs(g.B[0].dt - 5e-5) < 2e-6, 'cpu engine captures, dt ' + (g.B[0] && g.B[0].dt * 1e6).toFixed(1) + ' µs');
ok(g.crc === 0, 'no CRC errors');
console.log('10. DMA stops delivering results (seen on hardware at slow time bases): watchdog recovers');
// MOCK_STALL=<k>:<kind>: the k-th ADC start (8 are used by the start-up probe) stops after 1000 conversions.
const slow = { ch: '33', rate: 23040, pts: 11520, pre: 5760, mode: 'auto', auto: 300 };
g = run([cfg(slow), 'RUN'], 4, 60, { MOCK_STALL: '9:1' });
ok(g.B.length === 4 && g.T.some(t => /^dma: no results .*restarted \[1 in total\]/.test(t)), 'one stall: restarted, all 4 captures arrive: ' + g.B.length);
g = run([cfg(slow), 'RUN'], 4, 60, { MOCK_STALL: '9:2' });
ok(g.B.length === 4 && g.T.some(t => /driver recreated/.test(t)), 'stall that needs a new driver: recreated after restart, restart, reload: ' + g.T.filter(t => /^dma:/.test(t)).map(t => t.split('; ')[1]).join(' → '));
g = run([cfg(slow), 'RUN'], 4, 60, { MOCK_STALL: '9:3' });
ok(g.T.some(t => /^err dma: .*switched to analogRead/.test(t)) && g.T.some(t => /^ok cfg .*eng=cpu/.test(t)) && g.B.length === 3 && g.B.every(x => Math.abs(x.dt - 1 / 23040) < 1e-6),
  'permanent stall: switched to analogRead (the stalled capture is lost), the next 3 arrive at the same rate: ' + g.B.length);
g = run([cfg(Object.assign({}, slow, { mode: 'roll', pts: 0, pre: 0 })), 'RUN'], 20000, 60, { MOCK_STALL: '8:1' });
let jumps = []; for (let i = 1; i < g.S.length; i++) { const e = g.S[i - 1].first + g.S[i - 1].n; if (g.S[i].first !== e) jumps.push((g.S[i].first - e) + (g.S[i].flags & 32 ? ' (gap flagged)' : ' (NOT flagged)')); }
ok(jumps.length === 1 && /gap flagged/.test(jumps[0]) && g.T.some(t => /^dma: no results .*roll/.test(t)), 'roll: one gap, flagged, stream continues: ' + jumps.join(', '));
console.log('11. ADC clock never below 40 kHz (starts failed on hardware below ~25 kHz)');
for (const [o, what] of [[{ rate: 23040, pts: 11520, pre: 5760 }, 'Normal 23.04 kSa/s (10-100 ms/div)'], [{ rate: 20000 }, 'Normal 20 kSa/s'],
  [{ rate: 2000, mode: 'roll', pts: 0, pre: 0 }, 'roll 2 kSa/s'], [{ rate: 50, mode: 'roll', pts: 0, pre: 0 }, 'roll 50 Sa/s']]) {
  g = run([cfg(Object.assign({ ch: '33' }, o)), 'STOP'], 1);
  const m = (g.T.find(t => t.startsWith('ok cfg')) || '').match(/rate=([\d.]+).* F=(\d+) D=(\d+)/);
  ok(m && +m[2] >= 40000 && Math.abs(+m[1] / o.rate - 1) < 0.002, what + ': F=' + (m && m[2]) + ' Hz, D=' + (m && m[3]) + ', rate ' + (m && m[1]));
}
console.log('12. Trigger point on the crossing when points are decimated (D > 1)');
for (const [o, what] of [[{ ch: '34,35', rate: 11520.5, pts: 2304, pre: 1152 }, 'Normal, 2 ch, 11.5 kSa/s (D = 7)'],
  [{ ch: '34', rate: 23040, pts: 2304, pre: 1152 }, 'Normal, 1 ch, 23 kSa/s (D = 7)'], [{ ch: '34', rate: 20000, pts: 2000, pre: 1000, acq: 'hires' }, 'Hi-Res, 20 kSa/s']]) {
  g = run([cfg(Object.assign({ mode: 'normal' }, o)), 'RUN'], 12);
  const D = +((g.T.find(t => t.startsWith('ok cfg')) || '').match(/D=(\d+)/) || [0, 0])[1];
  const good = g.B.filter(b => v(b, b.trigIdx - 1) < 2000 && v(b, b.trigIdx) >= 2000).length;
  ok(g.B.length >= 10 && good === g.B.length, what + ', D=' + D + ': trigger on the crossing in ' + good + ' of ' + g.B.length);
}
console.log('13. Level outside the ADC range never triggers (26 Hz square clipped at raw 0 and 4095)');
// Exactly what the browser sends (DSP.trigRaw16) for 3.71 V and -0.774 V with the board's table: beyond the range by more than the hysteresis.
const hysB = 240, above = D.trigRaw16(new Uint16Array(4096).map((x, i) => 142 + i * 0.7357), 3710, hysB), below = D.trigRaw16(new Uint16Array(4096).map((x, i) => 142 + i * 0.7357), -774, hysB);
for (const eng of ['dma', 'cpu']) for (const [lvl, where] of [[above, 'above'], [below, 'below']]) for (const edge of ['r', 'f', 'b']) {
  g = run([cfg({ ch: '32', rate: 10000, pts: 1000, pre: 500, mode: 'normal', edge, lvl, hys: hysB, eng }), 'RUN'], 3000, 3, { ALLOW_TIMEOUT: 1 });   // 3 s = 78 periods
  ok(g.B.length === 0, `${eng}, Normal, level ${where} (${lvl}), edge ${edge}: no capture → ${g.B.length}`);
}
for (const eng of ['dma', 'cpu']) {
  g = run([cfg({ ch: '32', rate: 10000, pts: 1000, pre: 500, mode: 'auto', auto: 60, lvl: above, hys: hysB, eng }), 'RUN'], 3000, 3, { ALLOW_TIMEOUT: 1 });
  ok(g.B.length >= 1 && g.B.every(b => !(b.flags & 1)), `${eng}, Auto, level above: captures arrive untriggered (Auto) → ${g.B.length}, flags ${[...new Set(g.B.map(b => b.flags))]}`);
  g = run([cfg({ ch: '32', rate: 10000, pts: 1000, pre: 500, mode: 'normal', lvl: 2048 * 16, hys: hysB, eng }), 'RUN'], 3000, 3, { ALLOW_TIMEOUT: 1 });
  ok(g.B.length >= 1 && g.B.every(b => b.flags & 1), `${eng}, Normal, level inside: triggers → ${g.B.length}`);
}
console.log('14. Hi-Res averages millivolts, not raw codes (bent calibration table, 10 kHz square clipped at raw 0 / 4095)');
// MOCK_CURVE: lut = 142 + 3013 (x + 0.06 sin(pi x)). True average of the two clipped levels = (142 + 3155) / 2 = 1648.5 mV;
// averaging raw codes would give lut(2047.5) = 1829 mV (what the real board showed: 1.80 V instead of 1.62 V).
// Tolerance 40 mV: the simulated square's duty, as sampled, is 50 ± 1 % (timing of the mock), against a 180 mV error.
{
  const lut = Array.from({ length: 4096 }, (_, i) => Math.round(142 + 3013 * (i / 4095 + 0.06 * Math.sin(Math.PI * i / 4095))));
  const conv = D.makeConverter(lut), want = (lut[0] + lut[4095]) / 2;
  const meanMv = b => { let s = 0; for (let i = 0; i < b.n; i++) s += conv(b.raw[i * b.nch]); return s / b.n; };
  for (const eng of ['dma', 'cpu']) {
    g = run([cfg({ ch: '39', rate: 1000, pts: 200, pre: 100, mode: 'auto', acq: 'hires', auto: 50, eng }), 'RUN'], 2, 60, { MOCK_CURVE: 1 });
    const m = g.B.length ? meanMv(g.B[0]) : NaN;
    ok(Math.abs(m - want) < 40, `${eng}, block: Hi-Res mean ${m.toFixed(1)} mV, expected ${want} (raw-code average would be ${lut[2048]})`);
  }
  g = run([cfg({ ch: '39', rate: 1000, mode: 'roll', acq: 'hires', pts: 0, pre: 0 }), 'RUN'], 3000, 60, { MOCK_CURVE: 1 });
  const s = g.S.filter(x => x.n).slice(2); let tot = 0, cnt = 0;
  for (const x of s) for (let i = 0; i < x.n; i++) { tot += conv(x.raw[i * x.nch]); cnt++; }
  ok(cnt > 50 && Math.abs(tot / cnt - want) < 40, `roll: Hi-Res mean ${(tot / cnt).toFixed(1)} mV over ${cnt} points, expected ${want}`);
  g = run([cfg({ ch: '36', rate: 1000, pts: 200, pre: 100, mode: 'auto', acq: 'hires', auto: 50 }), 'RUN'], 2, 60, { MOCK_CURVE: 1 });
  const c = g.B.length ? g.B[0].raw[50] / 16 : NaN;
  ok(Math.abs(c - 2048) < 1, `steady input (raw 2048 + noise): Hi-Res code ${c.toFixed(2)}, same as before (small swings were never affected)`);
}
console.log('15. Sine generator command (DAC cosine, GPIO25/26 only; the host build accepts it but outputs nothing)');
{
  g = run(['GEN pin=25 mode=sine f=1000 a=6 o=0', 'GEN pin=26 mode=sine f=50000 a=12', 'GEN pin=27 mode=sine f=1000', 'GEN pin=25 mode=sine f=50', 'GEN pin=25 mode=sine f=300000', 'GEN pin=25 mode=off'], 1);
  const t = g.T.filter(x => /^(ok|err) gen/.test(x));
  ok(g.hello.ver === '1.5.2', 'firmware version ' + g.hello.ver);
  ok(/^ok gen sine pin=25 f=1000 a=6 o=0/.test(t[0] || ''), 'GPIO25 1 kHz accepted: ' + t[0]);
  ok(/^ok gen sine pin=26 f=50000 a=12/.test(t[1] || ''), 'GPIO26 50 kHz, 12 dB accepted: ' + t[1]);
  ok(/^err gen sine only on GPIO25 or GPIO26/.test(t[2] || ''), 'GPIO27 refused: ' + t[2]);
  ok(/^err gen sine f must be/.test(t[3] || '') && /^err gen sine f must be/.test(t[4] || ''), 'below 135 Hz and above 200 kHz refused');
  ok(/^ok gen off/.test(t[5] || ''), 'off: ' + t[5]);
  ok(g.T.some(x => /^ok gen sine/.test(x)) && t.length === 6, 'every command answered once (' + t.length + ')');
}
console.log('16. Commands during a capture (1.5.2): GEN, FORCE, PING are carried out without restarting it; new settings end it');
// "@ms LINE" = the line arrives ms after start-up, i.e. while a capture is running. A GEN every 40 ms with a pre-trigger
// of 150 ms: firmware that restarts the capture at every command never fills its pre-trigger memory, so never triggers.
{
  const gens = (from, to, step) => { const a = []; for (let t = from, k = 0; t <= to; t += step, k++) a.push(`@${t} GEN pin=25 mode=${k & 1 ? 'low' : 'high'}`); return a; };
  const nGen = g => g.T.filter(x => /^ok gen (high|low)/.test(x)).length;
  // GEN replies that came before the first capture frame = commands carried out while that capture ran
  const genBefore = g => { let k = 0; for (const x of g.order) { if (x === 'B') return k; if (/^T:ok gen (high|low)/.test(x)) k++; } return k; };
  // Few loop() calls on purpose: firmware that restarts the capture at each command uses one call per restart.
  for (const [eng, ch, what] of [['dma', '33', 'DMA, 5 Hz square on GPIO33'], ['cpu', '32', 'analogRead, 26 Hz square on GPIO32']]) {
    const sent = gens(10, 1400, 40);
    g = run([cfg({ eng, ch, rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 2000 * 16 }), 'RUN', ...sent], 3, 20);
    const b = g.B[0];
    ok(g.B.length === 1 && (b.flags & 1) && (b.flags & 16), `${eng}: SINGLE triggers while a GEN arrives every 40 ms (${what}): ${g.B.length} capture, flags ${b && b.flags}`);
    ok(b && v(b, b.trigIdx - 1) < 2000 && v(b, b.trigIdx) >= 2000 && b.trigIdx === 1500, `${eng}: trigger point on the crossing, full pre-trigger (index ${b && b.trigIdx})`);
    ok(genBefore(g) >= 4 && nGen(g) <= sent.length, `${eng}: GENs carried out during the capture (${genBefore(g)} before its frame, ≥ 4 = the 150 ms pre-trigger), none twice (${nGen(g)} of ${sent.length})`);
    ok(b && !(b.flags & 32), `${eng}: no gap flagged (GEN high/low takes microseconds): flags ${b && b.flags}`);
    g = run([cfg({ eng, ch, rate: 10000, pts: 2000, pre: 1500, mode: 'normal', lvl: 2000 * 16 }), 'RUN', ...gens(10, 1400, 40)], 4, 20);
    ok(g.B.length === 4 && g.B.every(x => x.flags & 1), `${eng}: Normal keeps triggering while GEN commands arrive: ${g.B.length} of 4 captures`);
  }
  for (const eng of ['dma', 'cpu']) {
    // level above the signal: only FORCE can end this SINGLE; GENs keep arriving around it
    g = run([cfg({ eng, ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 4000 * 16 }), 'RUN', ...gens(10, 290, 40), '@300 FORCE', ...gens(310, 1400, 40)], 2, 20);
    ok(g.B.length === 1 && (g.B[0].flags & 2) && (g.B[0].flags & 16) && genBefore(g) >= 7, `${eng}: FORCE during SINGLE (GENs around it): one forced capture, flags ${g.B[0] && g.B[0].flags}, ${genBefore(g)} GENs carried out before it`);
    g = run([cfg({ eng, ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 4000 * 16 }), 'RUN', '@250 PING', '@400 GEN pin=25 mode=high'], 1, 3, { ALLOW_TIMEOUT: 1 });
    ok(g.T.includes('pong') && g.T.some(x => /^ok gen high/.test(x)) && g.B.length === 0, `${eng}: PING and GEN answered inside one waiting SINGLE, which keeps waiting (no capture)`);
    g = run([cfg({ eng, ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 4000 * 16 }), 'RUN', '@300 ' + cfg({ id: 2, eng, ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'auto', auto: 50, lvl: 4000 * 16 })], 4, 20);
    const echo = g.T.filter(x => /^ok cfg id=2 /.test(x)).length;
    ok(echo === 1 && g.B.length >= 1 && g.B.every(x => x.cfgId === 2 && (x.flags & 2)), `${eng}: a new CFG during SINGLE ends it and is carried out once: echo ${echo}, captures ${g.B.length} with id ${[...new Set(g.B.map(x => x.cfgId))]}`);
    g = run([cfg({ eng, ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 4000 * 16 }), 'RUN', '@300 STOP', '@500 FORCE'], 40, 20);
    ok(g.T.includes('ok stop') && g.B.length === 0, `${eng}: STOP during SINGLE stops it (a later FORCE gives no capture): ${g.B.length} captures`);
  }
  // a partial line must not be lost or mixed up when a capture ends between its bytes
  g = run([cfg({ ch: '33', rate: 10000, pts: 2000, pre: 1500, mode: 'single', lvl: 4000 * 16 }), 'RUN', '@200 GEN pin=25 mode=high', '@200 PING', '@200 ' + cfg({ id: 3, ch: '33', mode: 'auto', auto: 50, lvl: 4000 * 16 }), '@200 RUN', '@200 PING'], 4, 20);
  ok(g.T.filter(x => x === 'pong').length === 2 && g.T.some(x => /^ok cfg id=3 /.test(x)) && g.T.includes('ok run') && g.B.every(x => x.cfgId === 3) && g.B.length >= 1,
    'GEN, PING, CFG, RUN, PING in one burst during a capture: all carried out in order, then captures with the new id');
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
