/* ESP32 Web Oscilloscope — application: sources, acquisition, trigger, display, controls. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const FT = DSP.FT, FL = DSP.FLAG;
  const fmt = DSP.fmtSI;
  // SI prefixes only for base units; "mA", "uA", "rpm" etc. are shown as plain numbers
  const SI_UNITS = new Set(['V', 'A', 'W', 's', 'Hz', 'Ω', 'F', 'H', 'C', 'J', 'Sa/s', 'V·s', 'A·s', 'V/s', 'A/s', 'W·s']);
  const fmtU = (v, unit, sig = 3, trim = false) => {
    if (!unit || !SI_UNITS.has(unit)) {
      if (!isFinite(v)) return '—';
      let s = DSP.fmtNum(v, sig);
      if (trim && s.indexOf('.') >= 0 && s.indexOf('e') < 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
      return unit ? s + ' ' + unit : s;
    }
    return fmt(v, unit, sig, trim);
  };

  // ================================================================ constants
  // 50 ns/div … 50 s/div; below 5 µs/div only with equivalent-time sampling (ETS), which draws one point
  // every few ns of a repetitive signal. Normal sampling stops at 5 µs/div (10 samples per screen).
  const TDIV = DSP.seq125(50e-9, 50), TDIV_RT = 5e-6;
  const VDIV = DSP.seq125(1e-3, 50);
  const MDIV = DSP.seq125(1e-12, 1e9);
  // Trace and screen drawing colours come from the theme (css/scope.css); see applyTheme().
  const CH_COL = ['#f7d038', '#36c8f4', '#ff5fcf', '#5fe07f'];
  const M_COL = ['#b48cff', '#ff9f43', '#ff6b6b', '#e8e8e8'];
  const SC = { bg: '#050706', text: '#d9e3dc', grid: '#2a3530', grid2: '#1d2723', axis: '#33423a', sep: '#3d4d44', label: '#6f8077', label2: '#8a998f',
    msg: '#5d6d64', fg: '#e8e8e8', cross: 'rgba(255,255,255,.25)', xy: '#7dffb0' };
  const BODIES = ['neutral-red', 'neutral-blue'];   // other bodies were removed in 1.6.8; a saved one falls back to Neutral · red
  const SCREENS = ['dark', 'dark-blue', 'dark-amber', 'neutral-red', 'neutral-blue', 'light', 'light-blue', 'light-amber', 'midnight', 'graphite', 'phosphor', 'amber', 'lcd'];
  // readable ink (black or white) on a coloured badge
  function inkOf(col) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(col).trim()); if (!m) return '#000';
    const L = [m[1], m[2], m[3]].map(h => { const c = parseInt(h, 16) / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
    return 0.2126 * L[0] + 0.7152 * L[1] + 0.0722 * L[2] > 0.18 ? '#000' : '#fff';
  }
  const IDS = ['CH1', 'CH2', 'CH3', 'CH4', 'M1', 'M2', 'M3', 'M4'];
  const ADC_PINS = [36, 39, 32, 33, 34, 35];
  const GEN_PINS = [25, 26, 27, 4, 13, 14, 16, 17, 18, 19, 21, 22, 23];
  const LS_KEY = 'esp32scope.v1';
  const DEFAULT_LUT = (() => { const l = new Uint16Array(4096); for (let i = 0; i < 4096; i++) l[i] = Math.round(142 + i * 0.7357); return l; })();

  const mkCh = (on, pin, vdiv, pos) => ({ on, pin, vdiv, pos, coupling: 'dc', probe: 1, inv: false, bw: 1, unit: 'V', label: '' });
  const DEF = {
    src: 'demo', baud: 921600,
    tdiv: 1e-3, hpos: 0, rollAt: 0.1, hmode: 'yt',
    trig: { mode: 'auto', src: 0, edge: 'r', level: 1.65, noise: false, holdoff: 0 },
    ch: [mkCh(true, 34, 0.5, -3.3), mkCh(true, 35, 1, -3.8), mkCh(false, 32, 0.5, 0), mkCh(false, 33, 0.2, 0)],
    math: [
      { on: false, expr: '(v2 - v1) / R', unit: 'A', div: 1e-4, pos: 0 },
      { on: false, expr: 'C * dv1', unit: 'A', div: 1e-4, pos: 0 },
      { on: false, expr: '', unit: '', div: 1, pos: 0 },
      { on: false, expr: '', unit: '', div: 1, pos: 0 }],
    consts: 'R = 10e3\nC = 100e-9\nVs = 3.3',
    dwin: 3,
    meas: [{ src: 'CH1', type: 'pp' }, { src: 'CH2', type: 'freq' }, { src: 'CH1', type: 'rise' }],
    stats: false, peaks: false, readout: 4,
    cur: { mode: 'off', src: 'CH1', a: null, b: null, va: null, vb: null },
    disp: { layout: 'single', draw: 'lines', persist: 'off', grade: 'off', grid: 'full', labels: true, width: 1.5, xy: ['CH1', 'CH2'] },
    fft: { on: false, src: 'CH1', top: 10, dbdiv: 10, span: 1 },
    acq: { mode: 'hires', avg: 8, mem: 'auto', eng: 'dma' },
    gen: { pin: 25, mode: 'off', f: 200, fs: 914.2, d: 50, a: 6 },   // f: square, fs: sine (a whole number of steps, DSP.sineSnap)
    text: { tunit: 'auto', vunit: 'auto' },
    sel: 'CH1', hintSeen: false,
    ui: { body: 'neutral-red', screen: 'neutral-red', tab: 's', panelW: 360 }
  };
  function merge(def, val) {
    if (Array.isArray(def)) {
      if (!Array.isArray(val)) return JSON.parse(JSON.stringify(def));
      if (def.length && typeof def[0] === 'object' && !Array.isArray(def[0])) return def.map((d, i) => merge(d, val[i]));
      return val.slice();
    }
    if (def && typeof def === 'object') {
      const o = {};
      for (const k of Object.keys(def)) o[k] = merge(def[k], val ? val[k] : undefined);
      return o;
    }
    return (val !== undefined && val !== null && typeof val === typeof def) ? val : def;
  }
  let S;
  try { S = merge(DEF, JSON.parse(localStorage.getItem(LS_KEY) || 'null')); } catch (e) { S = merge(DEF, null); }
  if (S.autoRoll === false) S.rollAt = 0;          // settings saved by v1.0/1.1 (roll on/off checkbox)
  delete S.autoRoll;
  if (S.disp.layout === 'xy') { S.hmode = 'xy'; S.disp.layout = 'single'; }   // XY moved to Horizontal → Mode (v1.3)
  if (!['yt', 'roll', 'xy'].includes(S.hmode)) S.hmode = 'yt';
  try {                                 // 1.4/1.5 had one theme setting: map it to body + screen
    const old = ((JSON.parse(localStorage.getItem(LS_KEY) || 'null') || {}).ui || {});
    const o = !old.body && { dark: ['dark', 'dark'], light: ['light', 'light'], phosphor: ['dark', 'phosphor'], graphite: ['charcoal', 'graphite'] }[old.theme];
    if (o) { S.ui.body = o[0]; S.ui.screen = o[1]; }
  } catch (e) { /* none */ }
  if (!BODIES.includes(S.ui.body)) S.ui.body = 'neutral-red';
  if (!SCREENS.includes(S.ui.screen)) S.ui.screen = 'neutral-red';
  if (!['dma', 'cpu'].includes(S.acq.eng)) S.acq.eng = 'dma';
  if (S.tdiv < 5e-6 - 1e-15 && S.acq.mode !== 'ets') S.tdiv = 5e-6;     // below 5 µs/div is for ETS only
  if (!['s', 'a', 'm', 'd', 'g', 'f'].includes(S.ui.tab)) S.ui.tab = 's';

  // ---------- ADC calibration of this board (kept apart from the settings, so "Reset all settings" keeps it)
  // The scope reads  reading = gain × true + offset;  the correction applied is  true = (reading − offset) / gain.
  const CAL_KEY = 'esp32scope.cal';
  let CAL = { off: 0, gain: 1 };
  try {
    const c = JSON.parse(localStorage.getItem(CAL_KEY) || 'null');
    if (c && isFinite(c.off) && isFinite(c.gain) && c.gain > 0.8 && c.gain < 1.25) {
      CAL = { off: +c.off, gain: +c.gain };
      if (c.pts && typeof c.pts === 'object') CAL.pts = { sL: c.pts.sL, mL: c.pts.mL, sH: c.pts.sH, mH: c.pts.mH };   // points as entered
      if (c.t) CAL.t = String(c.t);
    }
  } catch (e) { /* none */ }
  const calActive = () => CAL.off !== 0 || CAL.gain !== 1;
  function saveCal() { try { localStorage.setItem(CAL_KEY, JSON.stringify(CAL)); } catch (e) { /* ignore */ } }
  function makeConv(lut) { const raw = DSP.makeConverter(lut); return v => (raw(v) - CAL.off) / CAL.gain; }
  let saveTimer = 0;
  function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) { /* storage unavailable */ } }, 300); }

  // ================================================================ runtime state
  const RT = {
    running: true, single: false,
    conn: null, parser: null, proto: null,
    hello: null, lut: DEFAULT_LUT, conv: null,
    cfgId: 0, lastCfg: '', slotCh: [0],
    ring: new DSP.SampleRing(1 << 20, 4),
    text: { tu: null, vu: null, lastT: -Infinity, names: [] },
    stream: { cfg: -1, next: 0 },
    clipHold: [0, 1, 2, 3].map(() => ({ over: -1e9, under: -1e9 })),
    block: null, avgN: 0, acqSeq: 0, statsSeq: -1, stats: {}, statsCtx: '', lastReadout: 0, readoutNow: true,
    tscan: null, shownTrig: null, lastTrigWall: 0, forceOnce: false, frozen: null,
    rec: null, P: null, trigState: '—', note: '',
    hover: null, drag: null, dirty: true, panes: [], gridKey: '',
    fpsCount: 0, fpsT: 0, fps: 0, lastData: 0, lastDraw: 0,
    compiled: {}, constCache: { text: null, values: {}, error: null },
    sc: { cap: 0 }, logLines: [], marks: [],
    ets: null, etsSeq: 0, etsView: null, etsInfo: null, noteTip: ''
  };
  RT.conv = makeConv(DEFAULT_LUT);

  // ================================================================ small UI helpers
  let toastTimer = 0;
  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = err ? 'err' : ''; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3000);
  }
  function log(s) {
    RT.logLines.push(s); if (RT.logLines.length > 300) RT.logLines.shift();
    const el = $('log'); el.textContent = RT.logLines.slice(-14).join('\n'); el.scrollTop = el.scrollHeight;
  }
  const idInfo = id => id[0] === 'C' ? { kind: 'ch', i: +id[2] - 1 } : { kind: 'm', i: +id[1] - 1 };
  const colorOf = id => { const x = idInfo(id); return x.kind === 'ch' ? CH_COL[x.i] : M_COL[x.i]; };
  const unitOf = id => { const x = idInfo(id); return x.kind === 'ch' ? (S.ch[x.i].unit || 'V') : (S.math[x.i].unit || ''); };
  const divOf = id => { const x = idInfo(id); return x.kind === 'ch' ? S.ch[x.i].vdiv : S.math[x.i].div; };
  const posOf = id => { const x = idInfo(id); return x.kind === 'ch' ? S.ch[x.i].pos : S.math[x.i].pos; };
  // Vertical position is stored in divisions: a value v is drawn v/div + pos divisions above the centre line, so the
  // value under the centre line is −pos·div. The limit is on that centre value (not on the number of divisions), so
  // a fine V/div can still reach any voltage: a channel's centre may lie within ±2 × its full scale (3.3 V × probe),
  // and it is never less than the ±12 divisions of earlier versions.
  const posLimit = id => {
    const x = idInfo(id);
    if (x.kind !== 'ch') return 1e9;
    return Math.max(12, 2 * 3.3 * (S.ch[x.i].probe || 1) / S.ch[x.i].vdiv);
  };
  const setPos = (id, v) => {
    const x = idInfo(id), lim = posLimit(id);
    (x.kind === 'ch' ? S.ch[x.i] : S.math[x.i]).pos = Number(Math.max(-lim, Math.min(lim, v)).toPrecision(9));
  };
  const nameOf = id => { const x = idInfo(id); const l = x.kind === 'ch' ? S.ch[x.i].label : ''; return l ? `${id} ${l}` : id; };
  function markDirty() { RT.dirty = true; }
  function changed(sync) { save(); RT.readoutNow = true; markDirty(); refreshPanel(); if (sync) dsoSync(); }

  // ================================================================ connection / sources
  function resetData() {
    RT.ring.clear(); RT.block = null; RT.avgN = 0; RT.proto = null; RT.hello = null;
    RT.text = { tu: null, vu: null, lastT: -Infinity, names: [] };
    RT.stream = { cfg: -1, next: 0 }; RT.tscan = null; RT.shownTrig = null; RT.frozen = null; RT.rec = null;
    RT.lut = DEFAULT_LUT; RT.conv = makeConv(DEFAULT_LUT); RT.lastCfg = '';
    RT.stats = {}; RT.marks = []; markDirty();
  }
  function newParser() { RT.parser = new DSP.StreamParser(onFrame, onLine); }
  async function connect() {
    if (RT.conn) { await disconnect(); return; }
    if (S.src === 'file') { $('fileIn').click(); return; }
    if (S.src === 'demo') { connectDemo(); return; }
    await connectSerial();
  }
  function connectDemo() {
    resetData(); newParser();
    const dev = new VirtualDSO(b => RT.parser.push(b));
    RT.conn = { kind: 'demo', dev };
    if (S.gen.mode === 'off') { S.gen.mode = 'pwm'; save(); }    // virtual generator: drives the simulated RC circuit
    setRunning(true);
    updateConn();
  }
  async function connectSerial() {
    if (!('serial' in navigator)) {
      toast('This browser has no Web Serial. Use Edge, Chrome or Firefox (151+) on a desktop computer.', true);
      return;
    }
    let port;
    try { port = await navigator.serial.requestPort(); }
    catch (e) { if (e.name !== 'NotFoundError') toast('This browser refused the port list (' + e.message + '). Use Edge, Chrome or Firefox.', true); return; }
    try { await port.open({ baudRate: S.baud, bufferSize: 1 << 16 }); }
    catch (e) {
      toast('Could not open the port (' + e.message + '). Close any serial monitor; on Linux join the "dialout" group.', true);
      return;
    }
    resetData(); newParser();
    const c = { kind: 'serial', port, writer: port.writable ? port.writable.getWriter() : null, reader: null, alive: true };
    RT.conn = c;
    setRunning(true);
    updateConn();
    readLoop(c);
    setTimeout(() => { if (RT.conn === c) sendLine('ID'); }, 150);
    setTimeout(() => { if (RT.conn === c && !RT.hello) sendLine('ID'); }, 1500);
  }
  async function readLoop(c) {
    while (c.alive && c.port.readable) {
      c.reader = c.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await c.reader.read();
          if (done) break;
          if (value && value.length) RT.parser.push(value);
        }
      } catch (e) {
        if (c.alive) log('serial: ' + e.message);       // framing / overrun errors: keep reading
      } finally {
        try { c.reader.releaseLock(); } catch (e) { /* already released */ }
      }
    }
  }
  async function disconnect() {
    const c = RT.conn; RT.conn = null;
    if (!c) return;
    if (c.kind === 'serial') {
      c.alive = false;
      try { if (c.reader) await c.reader.cancel(); } catch (e) { /* ignore */ }
      try { if (c.writer) { c.writer.releaseLock(); } } catch (e) { /* ignore */ }
      try { await c.port.close(); } catch (e) { /* ignore */ }
    }
    updateConn(); markDirty();
  }
  if ('serial' in navigator) {
    navigator.serial.addEventListener('disconnect', e => {
      if (RT.conn && RT.conn.kind === 'serial' && e.target === RT.conn.port) { toast('ESP32 unplugged.', true); disconnect(); }
    });
  }
  const enc = new TextEncoder();
  function sendLine(s) {
    const c = RT.conn; if (!c) return;
    if (c.kind === 'demo') c.dev.write(s + '\n');
    else if (c.writer) c.writer.write(enc.encode(s + '\n')).catch(e => log('write: ' + e.message));
    if (!/^CFG/.test(s)) log('▶ ' + s);
    else {                                             // settings: one short line instead of the whole command
      const kv = Object.fromEntries(s.split(' ').slice(1).map(x => x.split('=')));
      const m = kv.mode === 'roll' ? 'roll' : `${kv.pts} pts, ${kv.mode}`;
      log(`▶ CFG ${kv.id}: GPIO ${kv.ch}, ${fmt(+kv.rate, 'Sa/s', 3, true)}, ${m}, ${kv.acq}${+kv.os > 1 ? ' ×' + kv.os : ''}`);
    }
  }
  async function resetBoard() {
    const c = RT.conn;
    if (!c || c.kind !== 'serial') { toast('Connect to the ESP32 first.'); return; }
    try {
      await c.port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await new Promise(r => setTimeout(r, 120));
      await c.port.setSignals({ dataTerminalReady: false, requestToSend: false });
      RT.ring.clear(); RT.block = null; RT.hello = null; RT.proto = null; RT.lastCfg = '';
      RT.text.lastT = -Infinity; markDirty();
      setTimeout(() => { if (RT.conn === c && !RT.hello) sendLine('ID'); }, 1200);
    } catch (e) { toast('Reset failed: ' + e.message, true); }
  }
  function updateConn() {
    const c = RT.conn, b = $('btnConnect');
    b.textContent = c ? 'Disconnect' : (S.src === 'file' ? 'Open file…' : 'Connect');
    b.classList.toggle('on', !!c);
    $('baudWrap').classList.toggle('hidden', S.src !== 'serial');
    $('btnReset').classList.toggle('hidden', S.src !== 'serial');
    let info = 'Not connected';
    if (c) {
      if (RT.proto === 'dso' && RT.hello) {
        const h = RT.hello;
        info = `${h.virtual ? 'Virtual ESP32-DSO' : 'ESP32-DSO ' + h.ver} · core ${h.core} · ${fmt(engMax(), 'Sa/s', 3)} max (1 ch, ${useDma() ? 'DMA' : 'analogRead'})`;
      } else if (RT.proto === 'text') info = `Text stream · ${RT.ring.nch} value column${RT.ring.nch === 1 ? '' : 's'}`;
      else info = c.kind === 'serial' ? 'Connected — waiting for data…' : 'Demo starting…';
    } else if (S.src === 'file' && RT.ring.count) info = `Log file · ${RT.ring.count} samples`;
    $('connInfo').textContent = info;
    refreshAcqInfo();
  }

  // ================================================================ incoming data
  const dec = new TextDecoder();
  function onFrame(type, p) {
    RT.lastData = performance.now();
    if (type === FT.HELLO) {
      const again = !!RT.hello;            // a hello while already introduced = the board restarted (or answered ID again)
      try { RT.hello = JSON.parse(dec.decode(p)); } catch (e) { return; }
      const h = RT.hello, rst = h.rst || '';
      // Firmware 1.3.1+ reports its uptime. The board's start time (now − uptime) stays the same when it only
      // answers ID again; a different start time means it restarted. Older firmware: a hello under 5 s uptime.
      const boot = performance.now() - (h.up || 0);
      const restarted = again && (h.up === undefined ? true : Math.abs(boot - (RT.bootAt || boot)) > 1500);
      RT.bootAt = boot;
      if (RT.proto !== 'dso') { RT.ring.clear(); RT.block = null; }
      RT.proto = 'dso'; RT.lastCfg = ''; RT.genActual = null;
      log(`◀ ${h.fw} ${h.ver}, core ${h.core}, analogRead ${h.tread.toFixed(1)} µs, cal ${h.cal}${rst ? ', reset: ' + rst : ''}` +
        (h.dma ? `, DMA ${h.dma.max ? fmt(h.dma.max, 'Sa/s', 3) + ' max' : 'off'}` : ''));
      if (RT.conn && RT.conn.kind === 'serial' && RT.hello.baud && Math.abs(S.baud - RT.hello.baud) / RT.hello.baud > 0.01)
        toast(`Baud is set to ${S.baud}, but the firmware uses ${RT.hello.baud}. Set Baud to ${RT.hello.baud} and reconnect, or data will be corrupted.`, true);
      // Safety: a real board's generator output always starts OFF, like a bench generator at power-up.
      // After a restart the board's output really is off again, so the setting must follow it.
      if (RT.conn && RT.conn.kind === 'serial') {
        const wasOn = S.gen.mode !== 'off';
        if (wasOn && (!again || restarted)) { S.gen.mode = 'off'; save(); }
        if (restarted) {
          const why = { brownout: 'brown-out (supply voltage dropped)', panic: 'firmware crash', watchdog: 'watchdog timeout', int_wdt: 'interrupt watchdog', task_wdt: 'task watchdog' }[rst];
          log(`board restarted${rst ? ' (' + rst + ')' : ''}`);
          toast(`The board restarted${why ? ': ' + why : ''}. Generator off.`, true);
        } else if (!again && wasOn) toast('Generator output is off after connecting.');
      }
      // Settings are sent once the calibration table (always the next frame) has arrived, because the
      // trigger level is converted with it. Fallback in case the table frame was lost.
      clampTdiv(); updateConn(); refreshPanel(); genSync();
      clearTimeout(RT.lutWait);
      RT.lutWait = setTimeout(() => { log('calibration table missing: using a generic one (readings less accurate)'); dsoSync(true); }, 800);
      return;
    }
    if (type === FT.LUT && p.length === 8192) {
      const l = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) l[i] = p[2 * i] | (p[2 * i + 1] << 8);
      clearTimeout(RT.lutWait);
      RT.lut = l; RT.conv = makeConv(l); RT.lastCfg = ''; dsoSync(true);
      return;
    }
    if (type === FT.TEXT) {
      const s = dec.decode(p);
      if (/^ok gen/.test(s)) {
        const a = s.match(/actual=([\d.eE+-]+)/);
        RT.genActual = a ? +a[1] : null; RT.genReply = s; refreshGenInfo();
      }
      if (/^ok cfg/.test(s)) {
        const F = s.match(/ F=(\d+) D=(\d+)/);
        RT.cfgEcho = { eng: / eng=dma/.test(s) ? 'dma' : 'cpu', F: F ? +F[1] : 0, D: F ? +F[2] : 0, slow: / slow\b/.test(s) };
        refreshAcqInfo();
      } else log('◀ ' + s);
      if (/^err/.test(s)) toast('ESP32: ' + s, true);
      return;
    }
    if (type === FT.BLOCK || type === FT.STREAM) {
      const d = DSP.decodeData(type, p);
      if (!d || d.cfgId !== RT.cfgId) return;
      if (type === FT.BLOCK) ingestBlock(d); else ingestStream(d);
    }
  }
  function ingestBlock(d) {
    if (!RT.running) return;
    if (d.flags & 32) {                       // F_GAP: the board lost results during this capture
      const now = performance.now();
      if (!RT.gapLogT || now - RT.gapLogT > 5000) { RT.gapLogT = now; log('capture with a gap (samples missed: the board was busy, e.g. a generator change, or could not keep up); shown anyway'); }
    }
    const n = d.n, nch = d.nch, conv = RT.conv, per = d.peak ? 2 : 1;
    const ch = [null, null, null, null], lo = [null, null, null, null], hi = [null, null, null, null];
    for (let s = 0; s < nch; s++) {
      const c = RT.slotCh[s]; if (c === undefined) continue;
      const a = new Float32Array(n);
      if (d.peak) {
        const l = new Float32Array(n), h = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const k = (i * nch + s) * 2;
          l[i] = conv(d.raw[k]) / 1000; h[i] = conv(d.raw[k + 1]) / 1000; a[i] = (l[i] + h[i]) / 2;
        }
        lo[c] = l; hi[c] = h;
      } else {
        for (let i = 0; i < n; i++) a[i] = conv(d.raw[i * nch + s * per]) / 1000;
      }
      ch[c] = a;
    }
    // equivalent-time sampling: fold the record (falls through to a plain record when it cannot)
    if (etsActive() && !d.peak && etsIngest(d, ch)) return;
    // averaging acquisition (running average over N captures)
    const prev = RT.block;
    if (S.acq.mode === 'avg' && prev && prev.ch && prev.n === n && prev.cfgId === d.cfgId && !d.peak) {
      RT.avgN = Math.min(RT.avgN + 1, +S.acq.avg);
      const k = 1 / RT.avgN;
      for (let c = 0; c < 4; c++) if (ch[c] && prev.ch[c]) for (let i = 0; i < n; i++) ch[c][i] = prev.ch[c][i] + (ch[c][i] - prev.ch[c][i]) * k;
    } else RT.avgN = 1;
    // Trigger interpolation: the firmware reports the first sample past the level. Find where between
    // that sample and the one before it the signal actually crossed, so t = 0 is the crossing itself.
    // This removes up to one sample period of left-right jitter from triggered pictures.
    let frac = 1, srcSlot = 0;
    if ((d.flags & FL.TRIG) && !d.peak && d.trigIdx > 0 && d.trigIdx < n) {
      srcSlot = Math.max(0, RT.slotCh.indexOf(S.trig.src));
      if (srcSlot < nch) {
        const k = (S.ch[S.trig.src].probe || 1) * (S.ch[S.trig.src].inv ? -1 : 1);
        const lvl = S.trig.level / k * 1000;                         // trigger level in pin millivolts
        const y0 = conv(d.raw[(d.trigIdx - 1) * nch + srcSlot]), y1 = conv(d.raw[d.trigIdx * nch + srcSlot]);
        if (y1 !== y0) { const f = (lvl - y0) / (y1 - y0); if (f >= 0 && f <= 1) frac = f; }
      }
    }
    const t0 = (d.trigIdx - 1 + frac) * d.dt + srcSlot * d.skew;
    const t = new Float64Array(n);
    for (let i = 0; i < n; i++) t[i] = i * d.dt - t0;
    const slotOf = [-1, -1, -1, -1];
    RT.slotCh.forEach((c, s) => { if (s < nch) slotOf[c] = s; });
    RT.block = { n, t, ch, lo, hi, peak: d.peak, dt: d.dt, skew: d.skew, flags: d.flags, cfgId: d.cfgId, slotOf, trigIdx: d.trigIdx };
    RT.acqSeq++; RT.fpsCount++; RT.blockWall = performance.now();
    RT.trigState = (d.flags & FL.TRIG) ? "Trig'd" : 'Auto';
    RT.note = (d.flags & FL.SLOW) ? 'max rate' : ''; RT.noteTip = '';
    if (etsActive() && RT.ets && RT.ets.why) { RT.note = ETS_WHY[RT.ets.why][0]; RT.noteTip = ETS_WHY[RT.ets.why][1]; }
    if (d.flags & FL.SINGLE_DONE) { setRunning(false); }
    markDirty();
  }
  // ---------------------------------------------------------------- equivalent-time sampling (ETS)
  // A repetitive signal recorded for many periods (24 000 samples, 4 µs apart at 250 kSa/s): the period is
  // measured from the record (DSP.etsPeriod) and every sample is placed at its position inside the period.
  // The samples slide across the period because the period is not a whole number of sample intervals,
  // so together they draw one period with much finer steps. See fundamentals.html, "Equivalent-time sampling".
  const etsActive = () => S.acq.mode === 'ets' && RT.proto === 'dso' && useDma() && !rollActive();
  const ETS_WHY = {
    level: ['ETS: level outside', 'The trigger level is not crossed in the record: move the trigger level into the signal (ETS measures the period from the level crossings). Showing the plain record.'],
    few: ['ETS: too few periods', 'ETS needs at least 20 periods of the trigger source in one record (96 ms at 250 kSa/s, 1 channel): signal too slow, or the trigger level is outside the signal. Showing the plain record.'],
    fast: ['ETS: signal too fast', 'The trigger source changes faster than ~2.5 samples per period: the period cannot be measured from the samples (above half the sample rate it would be a false, aliased one). Showing the plain record.'],
    irregular: ['ETS: not repeating', 'The trigger-level crossings do not follow one steady period (signal changing, noisy, or several crossings per period: try another level or Noise reject). Showing the plain record.'],
    gap: ['ETS: record had a gap', 'The board lost samples during this record, so the sample times are not exact. Showing the plain record.'],
    src: ['ETS: no source', 'The trigger source channel is not in the record.']
  };
  function etsIngest(d, ch) {
    const n = d.n, nch = d.nch, c = S.trig.src, slot = RT.slotCh.indexOf(c);
    const fail = why => { const ch0 = !RT.ets || RT.ets.why !== why; RT.ets = { why }; if (ch0) refreshAcqInfo(); return false; };
    if (slot < 0 || slot >= nch || !ch[c]) return fail('src');
    if (d.flags & 32) return fail('gap');
    if (n < 400) return fail('few');
    const k = (S.ch[c].probe || 1) * (S.ch[c].inv ? -1 : 1);
    let falling = S.trig.edge === 'f';
    if (k < 0) falling = !falling;
    const lvl = S.trig.level / k, hyst = S.trig.noise ? 0.06 : 0.015;          // pin volts
    const per = DSP.etsPeriod(ch[c], n, lvl, hyst, falling);
    if (!per.ok) return fail(per.why);
    const slotOf = [-1, -1, -1, -1];
    RT.slotCh.forEach((cc, s) => { if (s < nch) slotOf[cc] = s; });
    const dr = DSP.etsDrift(ch[c], n, per);                                     // drifting source (RC oscillator)? follow it
    // The period, pooled over the recent records that agree, is several times more precise than one record's; then
    // check whether it is locked to the sample clock (p/q samples per period: the samples fall on p places only).
    // Without this the bin count followed each record's estimate error up and down (DSP.etsChoose).
    const ch0 = DSP.etsChoose(RT.etsPool, per, dr, n, `${c}|${nch}|${d.dt}`);
    RT.etsPool = ch0.pool;
    const P = ch0.P, lock = ch0.lock, cyc = ch0.cyc;
    const sp = DSP.etsSpread(ch[c], n, P, cyc);                                 // does it really repeat?
    const Bmax = lock ? lock.p : DSP.etsBins(n, P, Math.floor(n / 4), cyc).B;  // finest steps these samples can fill
    RT.ets = { why: null };
    RT.block = { n, cfgId: d.cfgId, flags: d.flags, dt: d.dt, peak: false,
      ets: { P, Pmeas: per.P, pool: RT.etsPool ? RT.etsPool.list.length : 0, lock, dt: d.dt, nPer: per.nPer, raw: ch, slotOf, skew: d.skew, lvl, falling, srcCh: c,
        seq: ++RT.etsSeq, sw: sp.spread, st: sp.rms, Bmax, cyc, drift: dr.drift } };
    RT.acqSeq++; RT.fpsCount++; RT.blockWall = performance.now();
    if (d.flags & FL.SINGLE_DONE) setRunning(false);
    markDirty();
    return true;
  }
  // Draw the folded record for the current time base: bins of the period, repeated across the screen,
  // t = 0 where the folded curve crosses the trigger level.
  function etsRecord(b) {
    const E = b.ets, tdiv = S.tdiv, half = 5 * tdiv, left = S.hpos - half, right = S.hpos + half;
    const key = `${E.seq}|${tdiv}|${S.hpos}|${S.dwin}`;
    const V = RT.etsView;
    if (V && V.key === key) { RT.rec = V.rec; RT.trigState = V.state; RT.note = V.note; RT.noteTip = V.tip; return; }
    const n = b.n, T = E.P * E.dt, screen = 10 * tdiv;
    // about 2000 points across the screen, at least as fine as the real samples, at most one bin per 4 samples
    const want = Math.max(4, Math.min(Math.floor(n / 4), Math.max(Math.ceil(E.P), Math.round(2000 * T / screen))));
    // Locked to the sample clock (E.lock, see etsIngest): the samples sit on exactly p places per period, 1/q of a
    // sample apart, and E.P is exactly p/q. When the screen wants at least that many points, use p bins, one per place
    // (the real resolution; more bins would only repeat or interpolate them). q = 1 is a whole number of samples per
    // period. Otherwise: never finer than the samples actually fill, and an even count (an odd count folds the
    // signal's odd harmonics onto even ones: false even harmonics in the FFT, e.g. 25 bins per period).
    const L = E.lock, onPlaces = !!L && L.p <= want;
    let B, fill;
    // each channel's places sit in the middle of their bins (a place on a bin edge could fall either side)
    const offOf = c => {
      const o = E.slotOf[c] > 0 ? E.slotOf[c] * E.skew / E.dt : 0;
      return onPlaces ? o + (0.5 - (o * L.q - Math.floor(o * L.q))) / L.q : o;
    };
    if (onPlaces) { B = L.p; fill = DSP.etsCoverage(n, E.P, B, offOf(E.srcCh), E.cyc); }
    else {
      ({ B, fill } = DSP.etsBins(n, E.P, want + (want & 1), E.cyc));
      if (B & 1) { B--; fill = DSP.etsCoverage(n, E.P, B, 0, E.cyc); }
    }
    const src = DSP.etsFold(E.raw[E.srcCh], n, E.P, B, offOf(E.srcCh), E.cyc);
    const ph0 = DSP.etsAlign(src.v, B, E.lvl, E.falling);
    const dtE = T / B, margin = 60 + Math.max(2, S.dwin | 0);
    const base = 0.5 * dtE - (ph0 === null ? 0 : ph0) * T;        // time of bin 0's centre
    const j0 = Math.floor((left - base) / dtE) - margin, j1 = Math.ceil((right - base) / dtE) + margin, N = j1 - j0 + 1;
    const sw = E.sw, st = E.st;
    // (near) locked: fewer than 3 positions per real sample interval
    const locked = E.Bmax < 3 * E.P, repeating = !(sw > 0.006 && sw > 0.25 * st);
    let note = '', tip = '', state = ph0 === null ? 'Auto' : "Trig'd", rec;
    if (N > 300000) {
      // time base far slower than the period: the folded picture would be millions of points. Plain record.
      const t = new Float64Array(n);
      for (let i = 0; i < n; i++) t[i] = (i - n / 2) * E.dt;
      rec = { kind: 'block', n, t, raw: E.raw, lo: [null, null, null, null], hi: [null, null, null, null], peak: false, left, right,
        dt: E.dt, uniform: true, skew: E.skew, slotOf: E.slotOf, scale: 1, ref: 0 };
      note = 'ETS: time base too slow'; tip = 'At this time base the screen holds thousands of periods: ETS adds nothing. Showing the plain record (not triggered). Use a faster time base, or Normal.';
      state = 'Auto';
    } else {
      const t = new Float64Array(N), raw = [null, null, null, null];
      for (let j = 0; j < N; j++) t[j] = base + (j0 + j) * dtE;
      for (let c = 0; c < 4; c++) {
        if (!E.raw[c]) continue;
        const F = c === E.srcCh ? src : DSP.etsFold(E.raw[c], n, E.P, B, offOf(c), E.cyc);
        const a = new Float32Array(N);
        for (let j = 0; j < N; j++) a[j] = F.v[(((j0 + j) % B) + B) % B];
        raw[c] = a;
      }
      rec = { kind: 'block', n: N, t, raw, lo: [null, null, null, null], hi: [null, null, null, null], peak: false, left, right,
        dt: dtE, uniform: true, skew: 0, slotOf: [-1, -1, -1, -1], scale: 1, ref: 0, ets: true };
      if (locked) { note = 'ETS: locked, little gain'; tip = `The period is (very close to) a simple fraction of the sample interval: the samples land on only about ${E.Bmax} places per period (${(E.Bmax / E.P).toFixed(1)} × the real samples), so ETS adds little detail. Change the signal frequency slightly (e.g. 10 013 Hz instead of 10 000 Hz).`; }
      else if (!repeating) { note = 'ETS: not repeating'; tip = `Neighbouring points of the folded record disagree (spread ${fmt(sw, 'V', 2)} against a signal of ${fmt(st, 'V', 2)} RMS): the signal does not repeat exactly at this period. The picture is a blur of many different periods.`; }
      else if (ph0 === null) { note = 'ETS: level outside'; tip = 'The trigger level is outside the folded signal, so t = 0 is not placed on an edge (picture not synchronised). Move the trigger level into the signal.'; }
    }
    RT.etsInfo = { T, B, fill, dtE, dtReal: E.dt, sw, st, nPer: E.nPer, spp: E.P, locked, repeating, aligned: ph0 !== null, slow: N > 300000, tracked: !!E.cyc, drift: E.drift, lock: E.lock, onPlaces, pool: E.pool };
    RT.etsView = { key, rec, state, note, tip };
    RT.rec = rec; RT.trigState = state; RT.note = note; RT.noteTip = tip;
    refreshAcqInfo();
  }
  function ingestStream(d) {
    const conv = RT.conv, ring = RT.ring;
    if (RT.stream.cfg !== d.cfgId || d.first < RT.stream.next) { ring.clear(); RT.tscan = null; RT.stream.cfg = d.cfgId; RT.stream.next = d.first; }
    if (d.first > RT.stream.next || (d.flags & FL.GAP)) ring.push(RT.stream.next * d.dt, [NaN, NaN, NaN, NaN], 4);
    const vals = [NaN, NaN, NaN, NaN];
    for (let i = 0; i < d.n; i++) {
      for (let c = 0; c < 4; c++) vals[c] = NaN;
      for (let s = 0; s < d.nch; s++) { const c = RT.slotCh[s]; if (c !== undefined) vals[c] = conv(d.raw[i * d.nch + s]) / 1000; }
      ring.push((d.first + i) * d.dt, vals, 4);
    }
    RT.stream.next = d.first + d.n; RT.stream.dt = d.dt;
    RT.fpsCount++; RT.acqSeq++; RT.trigState = 'Roll';
    if (RT.single && RT.running) {                   // SINGLE in roll mode: one full screen, then stop
      // (the stream restarts from sample 0 when SINGLE is pressed, so a start time from before that is discarded)
      if (RT.singleRollT0 == null || d.first * d.dt < RT.singleRollT0) RT.singleRollT0 = d.first * d.dt;
      if ((d.first + d.n) * d.dt - RT.singleRollT0 >= 10 * S.tdiv) { markDirty(); setRunning(false); return; }
    }
    RT.note = (d.flags & FL.SLOW) ? 'max rate' : '';
    markDirty();
  }
  let nonDataT = 0;
  function onLine(line) {
    if (RT.proto === 'dso') return;                    // boot messages etc.
    const mk = line.match(/^#mark\s+(.*)$/);
    if (mk) {
      RT.marks.push({ t: RT.text.lastT, text: mk[1].trim().slice(0, 40) });
      if (RT.marks.length > 200) RT.marks.shift();
      log('mark: ' + mk[1].trim()); markDirty(); return;
    }
    const r = DSP.parseTextLine(line);
    if (!r) {
      // other text from the port (e.g. a sketch's prints); boot messages at the wrong baud are mostly unprintable: skip those
      const t = line.trim(), now = performance.now();
      const bad = (t.match(/[^\x20-\x7e\u00b0\u00b5]/g) || []).length;
      if (t && bad <= t.length * 0.1 && now - nonDataT > 300) { nonDataT = now; log('» ' + t.slice(0, 120)); }
      return;
    }
    const tx = RT.text;
    if (r.kind === 'meta') {
      if (r.kv.time) tx.tu = { us: 1e-6, ms: 1e-3, s: 1 }[r.kv.time] || tx.tu;
      if (r.kv.units) tx.vu = { mv: 1e-3, v: 1 }[r.kv.units.toLowerCase()] || tx.vu;
      if (r.kv.names) tx.names = r.kv.names.split(',');
      return;
    }
    if (r.kind === 'header') {
      const tu = DSP.timeUnitFromHeader(r.toks[0]); if (tu) tx.tu = tu;
      tx.names = r.toks.slice(1);
      const u = r.toks.slice(1).join(' ');
      if (/(^|[_( ])mV/.test(u)) tx.vu = 1e-3; else if (/(^|[_( ])V\b/.test(u)) tx.vu = 1;
      return;
    }
    const nums = r.nums;
    if (RT.proto !== 'text') { RT.proto = 'text'; RT.ring.clear(); if (clampTdiv()) refreshPanel(); updateConn(); }
    const tu = S.text.tunit !== 'auto' ? +S.text.tunit : (tx.tu || 1e-3);
    const t = nums[0] * tu;
    if (t < tx.lastT - 1e-9) { RT.ring.clear(); RT.tscan = null; RT.shownTrig = null; RT.marks = RT.marks.filter(m => m.t <= t); log('time went backwards — new run'); }
    tx.lastT = t;
    const nch0 = RT.ring.nch;
    RT.ring.push(t, nums.slice(1, 5), Math.min(4, nums.length - 1));
    if (RT.ring.nch !== nch0) updateConn();            // the top bar's "N value columns" (1.6.11: it showed 0 until the next update)
    RT.acqSeq++; RT.fpsCount++;
    markDirty();
  }
  const textVScale = () => S.text.vunit !== 'auto' ? +S.text.vunit : (RT.text.vu || 1e-3);
  const rawScale = () => RT.proto === 'dso' ? 1 : textVScale();
  const chanK = c => rawScale() * (S.ch[c].probe || 1) * (S.ch[c].inv ? -1 : 1);

  // ================================================================ acquisition planning (firmware)
  const ROLL_MIN = 0.05;                              // slowest-first: roll needs 50 ms/div or slower
  // Roll is used when chosen (Horizontal → Mode → Roll) or, in Y-T/X-Y, automatically from the Auto roll setting
  const rollActive = () => S.hmode === 'roll' || (S.rollAt > 0 && S.tdiv >= S.rollAt - 1e-12);
  const layoutEff = () => S.hmode === 'xy' ? 'xy' : S.disp.layout;
  // Acquisition engine. "dma": ADC continuous mode, firmware 1.4.0+ on core 3.x, maximum from the board's
  // start-up probe (total conversions/s, shared by the channels). "cpu": analogRead() loop, tread µs per reading.
  const useDma = () => S.acq.eng === 'dma' && !!(RT.hello && RT.hello.dma && RT.hello.dma.max);
  const engMax = () => useDma() ? RT.hello.dma.max : 1e6 / ((RT.hello ? RT.hello.tread : 12) * 1.12);
  function plan() {
    const h = RT.hello || { tread: 12, mem: 24000 };
    const slots = [];
    for (let c = 0; c < 4; c++) if (S.ch[c].on) slots.push(c);
    // A trigger source that is switched off is still acquired (not shown), as a bench scope still triggers on
    // a channel that is not displayed. Before 1.6.9 the board silently triggered on the first channel instead.
    if (!slots.includes(S.trig.src) && !rollActive()) { slots.push(S.trig.src); slots.sort((a, b) => a - b); }
    const dma = useDma();
    const nch = slots.length, cost = dma ? 1e6 * nch / h.dma.max : h.tread * nch;   // µs per point (all channels)
    const maxRate = dma ? h.dma.max / nch : 1e6 / (cost * 1.12);
    const screen = 10 * S.tdiv;
    const out = { slots, nch, maxRate, roll: rollActive(), os: 1, eng: dma ? 'dma' : 'cpu' };
    const hires = S.acq.mode === 'hires';
    // Hi-Res averages every reading in each point interval, so out.os is only an estimate for display
    const avgOf = rate => Math.max(1, Math.floor(1e6 / (rate * cost)));
    if (out.roll) {
      // Hi-Res: 1000 averaged points per screen. Other modes: up to 10 000 raw points per screen (the trace
      // is drawn as a min/max band per pixel, so fast content shows as a band instead of a false slow wave).
      out.rate = Math.min((hires ? 1000 : 10000) / screen, maxRate / 1.3, 0.04 * S.baud / (2 * nch));
      if (hires) out.os = avgOf(out.rate);
      out.pts = 0; out.pre = 0;
      return out;
    }
    if (S.acq.mode === 'ets' && dma) {
      // Equivalent-time sampling: always the longest record at the full rate. The time base only changes
      // how the folded record is drawn (see etsRecord), so it does not change what the board captures.
      out.ets = true;
      out.pts = Math.floor(h.mem / nch); out.rate = maxRate; out.pre = Math.round(out.pts / 2);
      return out;
    }
    const peak = S.acq.mode === 'peak';
    const memPts = Math.floor(h.mem / (nch * (peak ? 2 : 1)));
    let pts;
    if (S.acq.mem !== 'auto') pts = +S.acq.mem;
    else if (hires) pts = 1000;     // Hi-Res: about one clean, averaged point per screen pixel
    else {
      // Normal / Peak / Average: deep memory. Keep the fastest sample rate as long as the capture fits in
      // memory and its transfer takes no longer than half a screen time (at least 30 ms), so slow time
      // bases are not sampled slowly (which lets fast signals alias).
      const bytesPerS = S.baud / 10, allow = Math.max(0.03, 0.5 * screen);
      const linkPts = Math.floor(allow * bytesPerS / (nch * (peak ? 2 : 1) * 2));
      pts = Math.max(1000, Math.min(linkPts, Math.ceil(maxRate * screen)));
    }
    pts = Math.min(pts, memPts);
    let rate = pts / screen;
    if (rate > maxRate) { rate = maxRate; pts = Math.max(20, Math.round(maxRate * screen)); }
    if (hires) out.os = avgOf(rate);
    out.rate = rate; out.pts = pts;
    out.pre = Math.max(0, Math.min(pts - 1, Math.round(pts * (0.5 - S.hpos / screen))));
    return out;
  }
  // Auto trigger: if no trigger arrives within 0.6 screen widths (at least 50 ms, at most 2 s), show the
  // signal untriggered. Long enough for any signal with two or more periods on screen.
  function autoTimeoutMs() { return Math.round(Math.min(2000, Math.max(50, 0.6 * 10 * S.tdiv * 1000))); }
  let syncTimer = 0;
  function dsoSync(now) {
    if (!RT.conn || RT.proto !== 'dso') return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(doSync, now ? 0 : 60);
  }
  function doSync() {
    if (!RT.conn || RT.proto !== 'dso') return;
    const p = plan();
    RT.slotCh = p.slots;
    const tr = S.trig, slot = Math.max(0, p.slots.indexOf(tr.src));
    const c = p.slots[slot], k = (S.ch[c].probe || 1) * (S.ch[c].inv ? -1 : 1);
    let edge = tr.edge;
    if (k < 0 && edge !== 'b') edge = edge === 'r' ? 'f' : 'r';
    const hys16 = Math.round((tr.noise ? 60 : 12) / 0.8 * 16);
    const lvl16 = DSP.trigRaw16(RT.lut, (tr.level / k) * 1000 * CAL.gain + CAL.off, hys16);   // undo the calibration correction
    const mode = p.roll ? 'roll' : (RT.single ? 'single' : tr.mode);
    const acq = S.acq.mode === 'peak' && !p.roll ? 'peak' : (p.os > 1 ? 'hires' : 'normal');
    const autoMs = autoTimeoutMs();
    const body = `ch=${p.slots.map(i => S.ch[i].pin).join(',')} rate=${p.rate.toFixed(4)} pts=${p.pts || 100} pre=${p.pre} mode=${mode} edge=${edge} src=${slot} lvl=${lvl16} hys=${hys16} acq=${acq} os=${Math.min(64, p.os)} auto=${autoMs} eng=${p.eng}`;
    const runCmd = RT.running ? 'RUN' : 'STOP';
    if (body + runCmd === RT.lastCfg) return;
    RT.lastCfg = body + runCmd;
    RT.cfgId = (RT.cfgId + 1) & 0xFFFF;
    sendLine(`CFG id=${RT.cfgId} ${body}`);
    sendLine(runCmd);
    if (RT.running) RT.trigState = p.roll ? 'Roll' : 'Armed';
    if (p.roll) { RT.stream.cfg = -1; }
    refreshAcqInfo();
  }
  const verAtLeast = (v, w) => {        // numeric comparison of "a.b.c" versions
    const a = String(v || '0').split('.').map(Number), b = w.split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; }
    return true;
  };
  let genTimer = 0;
  function genSync() {
    if (!RT.conn || RT.proto !== 'dso') return;
    clearTimeout(genTimer);
    genTimer = setTimeout(() => {
      const g = S.gen;
      const sn = g.mode === 'sine' ? DSP.sineSnap(g.fs) : null;    // sine: the middle of the step, see DSP.sineSnap
      sendLine(`GEN pin=${g.pin} mode=${g.mode} f=${sn ? sn.req : g.f} d=${g.d}` + (g.mode === 'sine' ? ` a=${g.a}` : ''));
    }, 120);
  }

  // ================================================================ run control
  function setRunning(on, single) {
    const wasRunning = RT.running;
    RT.running = on; RT.single = !!(on && single);
    if (!on) {
      // freeze view: remember reference time so the stopped view can be panned through history
      if (RT.proto !== 'dso' || rollActive()) {
        if (rollActive() && RT.ring.count) { RT.frozen = { ref: RT.ring.latestT() - 5 * S.tdiv }; S.hpos = 0; }
        else if (RT.shownTrig !== null) RT.frozen = { ref: RT.shownTrig };
        else if (RT.ring.count) { RT.frozen = { ref: RT.ring.latestT() - 5 * S.tdiv - S.hpos }; }
      }
    } else {
      RT.frozen = null;
      if (!wasRunning || single) { RT.avgN = 0; if (RT.proto === 'dso') RT.block = single ? null : RT.block; }
      if (single) { RT.shownTrig = null; RT.lastTrigWall = performance.now(); RT.armT = RT.ring.count ? RT.ring.latestT() : -Infinity; RT.singleRollT0 = null; }
    }
    RT.lastCfg = '';
    dsoSync(true);
    refreshRunUi(); markDirty();
  }
  function refreshRunUi() {
    const b = $('btnRun');
    b.textContent = RT.running ? 'RUN' : 'STOP';
    b.className = 'big ' + (RT.running ? 'run' : 'stop');
    $('btnSingle').className = 'big' + (RT.single ? ' single' : '');
  }

  // ================================================================ building the displayed record
  function ensureScratch(n) {
    const sc = RT.sc;
    if (sc.cap >= n) return sc;
    let cap = Math.max(4096, sc.cap);
    while (cap < n) cap *= 2;
    sc.cap = cap; sc.t = new Float64Array(cap);
    sc.v = [0, 1, 2, 3].map(() => new Float32Array(cap));
    sc.p = [0, 1, 2, 3].map(() => new Float32Array(cap));
    sc.tmp = new Float32Array(cap);
    sc.m = [0, 1, 2, 3].map(() => new Float64Array(cap));
    sc.d = [0, 1, 2, 3].map(() => new Float64Array(cap));
    sc.i = [0, 1, 2, 3].map(() => new Float64Array(cap));
    return sc;
  }
  function lowerBoundArr(t, n, x) { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x) lo = m + 1; else hi = m; } return lo; }
  function streamTrigger(now) {
    const ring = RT.ring, tr = S.trig, c = tr.src;
    const k = chanK(c);
    const hyst = (tr.noise ? 0.5 : 0.12) * S.ch[c].vdiv;
    const key = `${ring.gen}|${c}|${tr.edge}|${tr.level}|${hyst}|${tr.holdoff}|${k}`;
    let ts = RT.tscan;
    if (!ts || ts.key !== key) {
      ts = RT.tscan = { key, pos: Math.max(ring.total - ring.count, ring.total - 400000), st: { armR: false, armF: false }, list: [], lastT: NaN };
    }
    const a = ring.logicalFromTotal(Math.max(ts.pos, ring.total - ring.count));
    const vc = ring.v[c];
    ts.lastT = DSP.scanEdges(i => ring.t[ring.phys(i)], i => vc[ring.phys(i)] * k, a, ring.count, tr.level, hyst, tr.edge, ts.st, ts.list, tr.holdoff, ts.lastT);
    ts.pos = ring.total;
    if (ts.list.length > 512) ts.list.splice(0, ts.list.length - 512);
    const half = 5 * S.tdiv, latest = ring.latestT(), oldest = ring.oldestT();
    for (let i = ts.list.length - 1; i >= 0; i--) {
      const tt = ts.list[i].t;
      if (tt + S.hpos + half <= latest && tt + S.hpos - half >= oldest) return tt;
    }
    return null;
  }
  function buildRecord(now) {
    const tdiv = S.tdiv, half = 5 * tdiv;
    if (RT.proto === 'dso' && !rollActive()) {
      const b = RT.block;
      if (!b) { RT.rec = null; return; }
      if (b.ets) { etsRecord(b); return; }
      RT.rec = { kind: 'block', n: b.n, t: b.t, raw: b.ch, lo: b.lo, hi: b.hi, peak: b.peak, left: S.hpos - half, right: S.hpos + half,
        dt: b.dt, uniform: true, skew: b.skew, slotOf: b.slotOf, scale: 1, ref: 0 };
      return;
    }
    const ring = RT.ring;
    if (!ring.count) { RT.rec = null; return; }
    let ref, left = S.hpos - half, right = S.hpos + half;
    if (!RT.running) {
      if (!RT.frozen) RT.frozen = { ref: ring.latestT() - half - S.hpos };
      ref = RT.frozen.ref;
      if (!RT.single) RT.trigState = 'Stop';
    } else if (rollActive()) {
      ref = ring.latestT(); left = -10 * tdiv; right = 0; RT.trigState = 'Roll';
    } else {
      let tt = streamTrigger(now);
      if (RT.single && tt !== null && tt <= RT.armT) tt = null;
      const autoMs = Math.max(150, autoTimeoutMs());
      if (RT.forceOnce) {
        RT.forceOnce = false; ref = ring.latestT() - half - S.hpos; RT.shownTrig = ref; RT.trigState = 'Forced'; RT.lastTrigWall = now;
      } else if (tt !== null) {
        if (tt !== RT.shownTrig) { RT.shownTrig = tt; RT.lastTrigWall = now; RT.acqSeq++; }
        ref = tt; RT.trigState = "Trig'd";
        if (RT.single) { RT.frozen = { ref: tt }; RT.running = false; RT.single = false; refreshRunUi(); }
      } else if (S.trig.mode === 'auto' && !RT.single && now - RT.lastTrigWall > autoMs) {
        ref = ring.latestT() - half - S.hpos; RT.trigState = 'Auto';
      } else if (RT.shownTrig !== null) {
        ref = RT.shownTrig; RT.trigState = 'Wait';
      } else { RT.rec = null; RT.trigState = 'Wait'; return; }
    }
    const margin = Math.max(2, (S.dwin | 0) + 2) + 50;
    let a = ring.lowerBound(ref + left) - 1 - margin, b = ring.lowerBound(ref + right) + 1 + margin;
    a = Math.max(0, a); b = Math.min(ring.count, b);
    const n = Math.max(0, b - a), sc = ensureScratch(n);
    if (n) {
      const pa = ring.phys(a), first = Math.min(n, ring.cap - pa);
      sc.t.set(ring.t.subarray(pa, pa + first), 0);
      if (first < n) sc.t.set(ring.t.subarray(0, n - first), first);
      for (let i = 0; i < n; i++) sc.t[i] -= ref;
      for (let c = 0; c < 4; c++) {
        sc.v[c].set(ring.v[c].subarray(pa, pa + first), 0);
        if (first < n) sc.v[c].set(ring.v[c].subarray(0, n - first), first);
      }
    }
    RT.rec = { kind: 'stream', n, t: sc.t, raw: [0, 1, 2, 3].map(c => (c < ring.nch ? sc.v[c] : null)), left, right, uniform: false,
      dt: n > 1 ? (sc.t[n - 1] - sc.t[0]) / (n - 1) : 0, skew: 0, scale: rawScale(), ref };
  }

  // ================================================================ processing: channels, math, measurements
  function constants() {
    const cc = RT.constCache;
    if (cc.text !== S.consts) { const r = DSP.parseConstants(S.consts); cc.text = S.consts; cc.values = r.values; cc.error = r.error; RT.compiled = {}; }
    return cc;
  }
  function getCompiled(k) {
    const m = S.math[k], cc = constants();
    const key = m.expr + '|' + Object.keys(cc.values).join(',');
    const hit = RT.compiled[k];
    if (hit && hit.key === key) return hit;
    let r;
    try { const c = DSP.compileMath(m.expr, Object.keys(cc.values), k + 1); r = { key, fn: c.fn, used: c.used, error: null }; }
    catch (e) { r = { key, fn: null, used: new Set(), error: e.message }; }
    RT.compiled[k] = r;
    return r;
  }
  function processRecord() {
    const rec = RT.rec;
    if (!rec) { RT.P = null; return; }
    const n = rec.n, sc = ensureScratch(n), t = rec.t;
    const i0 = lowerBoundArr(t, n, rec.left), i1 = lowerBoundArr(t, n, rec.right + 1e-15 * Math.abs(rec.right));
    const P = { n, t, i0, i1: Math.max(i0, Math.min(n, i1 + 0)), ch: [null, null, null, null], lo: [null, null, null, null], hi: [null, null, null, null],
      m: [null, null, null, null], merr: [null, null, null, null], clip: [null, null, null, null], rec };
    for (let c = 0; c < 4; c++) {
      const raw = rec.raw[c]; if (!raw) continue;
      const cs = S.ch[c], k = rec.scale * (cs.probe || 1) * (cs.inv ? -1 : 1);
      const y = sc.p[c];
      for (let i = 0; i < n; i++) y[i] = raw[i] * k;
      if (cs.bw > 1) { DSP.movingAverage(y, n, cs.bw, sc.tmp); y.set(sc.tmp.subarray(0, n)); }
      let off = 0;
      if (cs.coupling === 'ac') {
        let s = 0, m = 0;
        for (let i = P.i0; i < P.i1; i++) { const v = y[i]; if (v === v) { s += v; m++; } }
        off = m ? s / m : 0;
        for (let i = 0; i < n; i++) y[i] -= off;
      }
      P.ch[c] = y;
      // over/under-range check on the raw pin voltage (ESP32-DSO firmware only)
      if (RT.proto === 'dso') {
        const hiV = RT.conv(4090 * 16) / 1000, loV = RT.conv(4 * 16) / 1000;
        const src = (rec.peak && rec.hi[c]) ? rec.hi[c] : raw, srcL = (rec.peak && rec.lo[c]) ? rec.lo[c] : raw;
        let over = false, under = false;
        for (let i = P.i0; i < P.i1; i++) { if (src[i] >= hiV) over = true; if (srcL[i] <= loV) under = true; if (over && under) break; }
        P.clip[c] = { over, under };
      }
      if (rec.peak && rec.lo[c]) {
        let l = new Float32Array(n), h = new Float32Array(n);
        for (let i = 0; i < n; i++) { l[i] = rec.lo[c][i] * k - off; h[i] = rec.hi[c][i] * k - off; }
        if (k < 0) { const x = l; l = h; h = x; }
        P.lo[c] = l; P.hi[c] = h;
      }
    }
    // measurements are computed on demand and shared by the Measure list and the math channels
    const mcache = {};
    const measureOf = id => {
      const arr = arrOf(id);
      if (!arr) return null;
      return mcache[id] || (mcache[id] = DSP.measure(t, arr, P.i0, P.i1));
    };
    RT.P = P;                                    // arrOf() reads RT.P
    // math channels
    const cc = constants();
    const any = S.math.some(m => m.expr.trim());
    if (any && n) {
      const Z = sc.tmp; Z.fill(NaN, 0, n);
      const V = [0, 1, 2, 3].map(c => P.ch[c] || Z);
      const used = new Set();
      const comp = S.math.map((m, k) => (m.expr.trim() ? getCompiled(k) : null));
      comp.forEach(c => { if (c) c.used.forEach(u => used.add(u)); });
      const D = [0, 1, 2, 3].map(c => (used.has('dv' + (c + 1)) && P.ch[c]) ? DSP.derivative(t, P.ch[c], n, S.dwin, sc.d[c]) : Z);
      const I = [0, 1, 2, 3].map(c => (used.has('iv' + (c + 1)) && P.ch[c]) ? DSP.integral(t, P.ch[c], n, P.i0, sc.i[c]) : Z);
      const M = [Z, Z, Z, Z];
      for (let k = 0; k < 4; k++) {
        const c = comp[k];
        if (!c) continue;
        if (cc.error) { P.merr[k] = cc.error; continue; }
        if (c.error) { P.merr[k] = c.error; continue; }
        try {
          // live readings used by this expression (a reading of M1 is taken after M1 has been computed)
          const Q = {};
          c.used.forEach(u => { const mn = DSP.measName(u); if (mn) { const m = measureOf(mn.src); Q[u] = m ? m[mn.type] : NaN; } });
          c.fn(n, t, V[0], V[1], V[2], V[3], D[0], D[1], D[2], D[3], I[0], I[1], I[2], I[3], M[0], M[1], M[2], M[3], cc.values, DSP.HELPERS, Q, sc.m[k]);
          P.m[k] = sc.m[k]; M[k] = sc.m[k];
        } catch (e) { P.merr[k] = e.message; }
      }
    }
    RT.P = P;
    // measurements
    P.meas = S.meas.map(it => {
      const m = measureOf(it.src);
      return { it, v: m ? m[it.type] : NaN };
    });
    // statistics: one value per new acquisition; restart whenever anything that changes the
    // measured numbers changes (time base, position, channel or math settings, acquisition mode...)
    if (S.stats && RT.statsSeq !== RT.acqSeq && RT.running) {
      RT.statsSeq = RT.acqSeq;
      const ctx = JSON.stringify([S.tdiv, S.hpos, S.ch, S.math, S.consts, S.dwin, S.acq, S.trig, S.src, S.text, RT.cfgId]);
      if (ctx !== RT.statsCtx) { RT.statsCtx = ctx; RT.stats = {}; }
      P.meas.forEach(r => {
        const key = r.it.src + r.it.type, st = RT.stats[key] || (RT.stats[key] = new DSP.RunningStats());
        st.add(r.v);
      });
    }
  }
  function arrOf(id) {
    const P = RT.P; if (!P) return null;
    const x = idInfo(id);
    return x.kind === 'ch' ? P.ch[x.i] : P.m[x.i];
  }
  function visibleTraces() {
    const out = [];
    for (let c = 0; c < 4; c++) if (S.ch[c].on) out.push('CH' + (c + 1));
    for (let k = 0; k < 4; k++) if (S.math[k].on && S.math[k].expr.trim()) out.push('M' + (k + 1));
    return out;
  }

  // ================================================================ rendering
  const cvG = $('cvGrid'), cvT = $('cvTrace'), cvO = $('cvOver');
  const gG = cvG.getContext('2d'), gT = cvT.getContext('2d'), gO = cvO.getContext('2d');
  let W = 0, H = 0, DPR = 1;
  function resize() {
    const r = $('screen').getBoundingClientRect();
    DPR = window.devicePixelRatio || 1;
    W = Math.max(50, Math.floor(r.width)); H = Math.max(50, Math.floor(r.height));
    for (const cv of [cvG, cvT, cvO]) { cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR); }
    for (const g of [gG, gT, gO]) g.setTransform(DPR, 0, 0, DPR, 0, 0);
    RT.gridKey = ''; markDirty();
  }
  new ResizeObserver(resize).observe($('screen'));

  function layoutPanes() {
    const traces = visibleTraces();
    const fftH = S.fft.on ? Math.round(H * 0.36) : 0, mainH = H - fftH;
    const panes = [];
    const lay = layoutEff();
    if (lay === 'xy') panes.push({ kind: 'xy', x: 0, y: 0, w: W, h: mainH, traces: [] });
    else if (lay === 'split' || lay === 'stack') {
      let groups;
      if (lay === 'split') groups = [traces.filter(t => t[0] === 'C'), traces.filter(t => t[0] === 'M')].filter(g => g.length);
      else groups = traces.map(t => [t]);
      if (!groups.length) groups = [[]];
      const h = mainH / groups.length;
      groups.forEach((g, i) => panes.push({ kind: 'time', x: 0, y: Math.round(i * h), w: W, h: Math.round((i + 1) * h) - Math.round(i * h), traces: g }));
    } else panes.push({ kind: 'time', x: 0, y: 0, w: W, h: mainH, traces });
    if (fftH) panes.push({ kind: 'fft', x: 0, y: mainH, w: W, h: fftH, traces: [] });
    return panes;
  }
  function drawGrid(panes) {
    const key = `${W}x${H}|${S.disp.grid}|` + panes.map(p => `${p.kind}${p.y}/${p.h}`).join(',');
    if (key === RT.gridKey) return;
    RT.gridKey = key;
    const g = gG;
    g.clearRect(0, 0, W, H);
    for (const p of panes) {
      let x0 = p.x, y0 = p.y, w = p.w, h = p.h, nx = 10, ny = 8;
      if (p.kind === 'xy') { const s = Math.min(w, h); x0 = p.x + (w - s) / 2; y0 = p.y + (h - s) / 2; w = h = s; nx = 8; }
      g.strokeStyle = SC.grid; g.lineWidth = 1;
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
      const mode = S.disp.grid;
      if (mode === 'full') {
        g.strokeStyle = SC.grid2; g.setLineDash([2, 3]);
        g.beginPath();
        for (let i = 1; i < nx; i++) { const x = Math.round(x0 + i * w / nx) + 0.5; g.moveTo(x, y0); g.lineTo(x, y0 + h); }
        for (let j = 1; j < ny; j++) { const y = Math.round(y0 + j * h / ny) + 0.5; g.moveTo(x0, y); g.lineTo(x0 + w, y); }
        g.stroke(); g.setLineDash([]);
      }
      if (mode !== 'none') {
        const cx = Math.round(x0 + w / 2) + 0.5, cy = Math.round(y0 + h / 2) + 0.5;
        g.strokeStyle = SC.axis; g.beginPath();
        g.moveTo(cx, y0); g.lineTo(cx, y0 + h); g.moveTo(x0, cy); g.lineTo(x0 + w, cy);
        for (let i = 0; i <= nx * 5; i++) { const x = Math.round(x0 + i * w / (nx * 5)) + 0.5; g.moveTo(x, cy - 3); g.lineTo(x, cy + 3); }
        for (let j = 0; j <= ny * 5; j++) { const y = Math.round(y0 + j * h / (ny * 5)) + 0.5; g.moveTo(cx - 3, y); g.lineTo(cx + 3, y); }
        g.stroke();
      }
      if (panes.length > 1 && p.y > 0) { g.strokeStyle = SC.sep; g.beginPath(); g.moveTo(0, p.y + 0.5); g.lineTo(W, p.y + 0.5); g.stroke(); }
    }
  }
  function paneMap(p, id) {
    const rec = RT.rec;
    const X = t => p.x + (t - rec.left) / (rec.right - rec.left) * p.w;
    const div = divOf(id), pos = posOf(id), mid = p.y + p.h / 2, py = p.h / 8;
    const Y = v => mid - (v / div + pos) * py;
    const V = y => ((mid - y) / py - pos) * div;
    return { X, Y, V };
  }
  function drawSeries(g, t, y, i0, i1, X, Y, p, dots, xoff) {
    const n = i1 - i0; if (n <= 0) return;
    const dense = n > p.w * 1.5;
    const ytop = p.y - 2000, ybot = p.y + p.h + 2000;
    const cy = v => { const q = Y(v); return q < ytop ? ytop : q > ybot ? ybot : q; };
    if (dots) {
      const r = n < p.w / 3 ? 1.6 : 0.9;
      if (!dense) { for (let i = i0; i < i1; i++) { const v = y[i]; if (v === v) g.fillRect(X(t[i] + xoff) - r, cy(v) - r, 2 * r, 2 * r); } return; }
      let col = null, mn = 0, mx = 0;
      const flush = () => { if (col !== null) { g.fillRect(col - r, cy(mn) - r, 2 * r, 2 * r); g.fillRect(col - r, cy(mx) - r, 2 * r, 2 * r); } };
      for (let i = i0; i < i1; i++) { const v = y[i]; if (!(v === v)) continue; const c = Math.round(X(t[i] + xoff)); if (c !== col) { flush(); col = c; mn = mx = v; } else { if (v < mn) mn = v; if (v > mx) mx = v; } }
      flush(); return;
    }
    g.beginPath();
    let pen = false;
    if (!dense) {
      for (let i = i0; i < i1; i++) {
        const v = y[i];
        if (!(v === v)) { pen = false; continue; }
        const x = X(t[i] + xoff), yy = cy(v);
        if (pen) g.lineTo(x, yy); else { g.moveTo(x, yy); pen = true; }
      }
    } else {
      let col = null, mn = 0, mx = 0, first = 0, last = 0;
      const flush = () => {
        if (col === null) return;
        if (pen) g.lineTo(col, cy(first)); else { g.moveTo(col, cy(first)); pen = true; }
        g.lineTo(col, cy(mn)); g.lineTo(col, cy(mx)); g.lineTo(col, cy(last));
      };
      for (let i = i0; i < i1; i++) {
        const v = y[i];
        if (!(v === v)) { flush(); col = null; pen = false; continue; }
        const c = Math.round(X(t[i] + xoff));
        if (c !== col) { flush(); col = c; mn = mx = first = last = v; }
        else { if (v < mn) mn = v; if (v > mx) mx = v; last = v; }
      }
      flush();
    }
    g.stroke();
  }
  function drawEnvelope(g, t, lo, hi, i0, i1, X, Y, xoff) {
    if (i1 - i0 < 1) return;
    g.globalAlpha = 0.35; g.beginPath();
    for (let i = i0; i < i1; i++) { const x = X(t[i] + xoff), y = Y(hi[i]); i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); }
    for (let i = i1 - 1; i >= i0; i--) g.lineTo(X(t[i] + xoff), Y(lo[i]));
    g.closePath(); g.fill(); g.globalAlpha = 1;
    for (const arr of [hi, lo]) {
      g.beginPath();
      for (let i = i0; i < i1; i++) { const x = X(t[i] + xoff), y = Y(arr[i]); i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); }
      g.stroke();
    }
  }
  let lastTraceT = 0;
  function wipeFaint(g) {
    const c = g.canvas, img = g.getImageData(0, 0, c.width, c.height), d = img.data;
    let hit = false;
    for (let i = 3; i < d.length; i += 4) if (d[i] && d[i] < 10) { d[i - 3] = d[i - 2] = d[i - 1] = d[i] = 0; hit = true; }
    if (hit) g.putImageData(img, 0, 0);
  }
  function drawTraces(panes, now) {
    const g = gT, P = RT.P;
    if (gradeActive()) { drawGraded(panes, now); return; }
    RT.grade = null;
    const pers = S.disp.persist;
    if (pers === 'off' || RT.clearTraces) { g.clearRect(0, 0, W, H); RT.clearTraces = false; RT.fadeAcc = 0; }
    else if (pers !== 'inf') {
      // Fade old traces. The canvas stores 8-bit alpha, so many tiny fade steps get stuck: a faint pixel
      // times (1 − a) rounds back to itself and never disappears (grey "ghost" traces). So: fade in steps of
      // at least 12 %, and every half second wipe pixels that are nearly transparent.
      const tau = pers === 'short' ? 0.25 : 1.5;
      RT.fadeAcc = (RT.fadeAcc || 0) + Math.min(0.5, (now - lastTraceT) / 1000);
      const a = 1 - Math.exp(-RT.fadeAcc / tau);
      if (a >= 0.12) {
        g.save(); g.globalCompositeOperation = 'destination-out'; g.fillStyle = `rgba(0,0,0,${a})`; g.fillRect(0, 0, W, H); g.restore();
        RT.fadeAcc = 0;
      }
      if (now - (RT.lastWipe || 0) > 500) { RT.lastWipe = now; wipeFaint(g); }
    }
    lastTraceT = now;
    if (!P || !P.n) return;
    const rec = P.rec, dots = S.disp.draw === 'dots';
    g.lineWidth = S.disp.width; g.lineJoin = 'round';
    for (const p of panes) {
      g.save(); g.beginPath(); g.rect(p.x, p.y, p.w, p.h); g.clip();
      if (p.kind === 'time') {
        const a = Math.max(0, P.i0 - 1), b = Math.min(P.n, P.i1 + 1);
        for (const id of p.traces) {
          const arr = arrOf(id); if (!arr) continue;
          const { X, Y } = paneMap(p, id), col = colorOf(id), x = idInfo(id);
          g.strokeStyle = col; g.fillStyle = col;
          const xoff = (x.kind === 'ch' && rec.kind === 'block' && rec.slotOf[x.i] > 0) ? rec.slotOf[x.i] * rec.skew : 0;
          if (x.kind === 'ch' && P.lo[x.i]) drawEnvelope(g, P.t, P.lo[x.i], P.hi[x.i], a, b, X, Y, xoff);
          else drawSeries(g, P.t, arr, a, b, X, Y, p, dots, xoff);
        }
      } else if (p.kind === 'xy') drawXY(g, p);
      else if (p.kind === 'fft') drawFFT(g, p);
      g.restore();
    }
  }
  // ---------------------------------------------------------------- colour-graded persistence (1.13.0)
  // Every pixel counts in how many captures a trace passed through it (DSP.gradeSeg); the colour shows that
  // fraction on a logarithmic scale. Only new captures are counted (a new block from the firmware, a new ETS
  // record, a new trigger or new data on a text stream), not screen redraws. Any change of the view (time/div,
  // position, volts/div, layout, traces...) starts the count again, because old counts no longer line up.
  const gradeWanted = () => S.disp.grade !== 'off' && S.disp.persist !== 'off';
  const gradeActive = () => gradeWanted() && !rollActive();      // a scrolling picture cannot be counted
  function gradeCapKey() {
    if (RT.proto === 'dso' && !rollActive()) return RT.block;
    return RT.rec ? RT.rec.ref : null;
  }
  function gradeViewKey(panes) {
    return JSON.stringify([W, H, S.disp.grade, S.disp.draw, S.disp.persist, S.ui.screen, layoutEff(), S.disp.xy, S.tdiv, S.hpos,
      panes.map(p => [p.kind, p.y, p.h, p.traces]), S.ch, S.math, S.consts, S.dwin, S.acq.mode, S.src]);
  }
  const rgbCache = {};
  function rgbOf(col) {
    if (rgbCache[col]) return rgbCache[col];
    const c = document.createElement('canvas').getContext('2d'); c.fillStyle = '#000'; c.fillStyle = col;
    const s = c.fillStyle, m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(s), r = /rgba?\(([^)]+)\)/.exec(s);
    const v = m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : r ? r[1].split(',').slice(0, 3).map(Number) : [255, 255, 255];
    return (rgbCache[col] = v);
  }
  function gradeCapture(Gs, panes, heat) {
    const P = RT.P, rec = P.rec, dots = S.disp.draw === 'dots';
    const begun = new Set();
    const mapFor = id => {
      const k = heat ? '*' : id;
      const m = Gs.maps[k] || (Gs.maps[k] = DSP.gradeNew(W, H));
      if (!begun.has(k)) { begun.add(k); DSP.gradeBegin(m); }
      return m;
    };
    for (const p of panes) {
      const bx0 = p.x, by0 = p.y, bx1 = p.x + p.w, by1 = p.y + p.h;
      if (p.kind === 'time') {
        const a = Math.max(0, P.i0 - 1), b = Math.min(P.n, P.i1 + 1), t = P.t, sparse = (b - a) < p.w / 3;
        for (const id of p.traces) {
          const arr = arrOf(id); if (!arr) continue;
          const G = mapFor(id), { X, Y } = paneMap(p, id), x = idInfo(id);
          const xoff = (x.kind === 'ch' && rec.kind === 'block' && rec.slotOf[x.i] > 0) ? rec.slotOf[x.i] * rec.skew : 0;
          if (x.kind === 'ch' && P.lo[x.i]) {                    // Peak: the min…max band of every point
            const lo = P.lo[x.i], hi = P.hi[x.i];
            for (let i = a; i < b; i++) {
              const u = X(t[i] + xoff);
              DSP.gradeSeg(G, u, Y(lo[i]), u, Y(hi[i]), bx0, by0, bx1, by1);
              if (i > a) { const u0 = X(t[i - 1] + xoff); DSP.gradeSeg(G, u0, Y(hi[i - 1]), u, Y(hi[i]), bx0, by0, bx1, by1); DSP.gradeSeg(G, u0, Y(lo[i - 1]), u, Y(lo[i]), bx0, by0, bx1, by1); }
            }
            continue;
          }
          let pu = NaN, pv = NaN;
          for (let i = a; i < b; i++) {
            const v = arr[i];
            if (!(v === v)) { pu = NaN; continue; }
            const u = X(t[i] + xoff), w = Y(v);
            if (dots) {                                          // 2 × 2 px dots, 3 × 3 when few (like the normal dots)
              const r = sparse ? 3 : 2, u0 = u - r / 2 + 0.5, w0 = w - r / 2 + 0.5;
              for (let jx = 0; jx < r; jx++) for (let jy = 0; jy < r; jy++) DSP.gradeDot(G, u0 + jx, w0 + jy, bx0, by0, bx1, by1);
            } else if (pu === pu) DSP.gradeSeg(G, pu, pv, u, w, bx0, by0, bx1, by1);
            else DSP.gradeDot(G, u, w, bx0, by0, bx1, by1);
            pu = u; pv = w;
          }
        }
      } else if (p.kind === 'xy') {
        const m = xyMapper(p); if (!m) continue;
        const G = mapFor('XY');
        let pu = NaN, pv = NaN;
        for (let i = m.i0; i < m.i1; i++) {
          if (!m.pt(i)) { pu = NaN; continue; }
          if (dots) { for (let jx = 0; jx < 2; jx++) for (let jy = 0; jy < 2; jy++) DSP.gradeDot(G, m.u - 0.5 + jx, m.v - 0.5 + jy, bx0, by0, bx1, by1); }
          else if (!(pu === pu)) DSP.gradeDot(G, m.u, m.v, bx0, by0, bx1, by1);
          else DSP.gradeSeg(G, pu, pv, m.u, m.v, bx0, by0, bx1, by1);
          pu = m.u; pv = m.v;
        }
      }
    }
  }
  function gradeCompose(Gs, heat) {
    const cv = RT.gradeCv || (RT.gradeCv = document.createElement('canvas'));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const cx = cv.getContext('2d');
    if (!Gs.img || Gs.img.width !== W || Gs.img.height !== H) Gs.img = cx.createImageData(W, H);
    const d = Gs.img.data, FL = 0.06;
    d.fill(0);
    let nShown = 0;
    if (heat) {
      const m = Gs.maps['*'], L = DSP.gradeHeat;
      if (m) {
        nShown = m.n;
        const c = m.cnt, ln = Math.log1p(Math.max(m.n, 1));
        for (let k = 0; k < c.length; k++) {
          const v = c[k]; if (!v) continue;
          const j = Math.round((FL + (1 - FL) * Math.min(1, Math.log1p(v) / ln)) * 255) * 3, o = k * 4;
          d[o] = L[j]; d[o + 1] = L[j + 1]; d[o + 2] = L[j + 2]; d[o + 3] = 255;
        }
      }
    } else {
      // each trace in its own colour, opacity = level; later traces (CH1…CH4, M1…M4) are laid over earlier ones
      for (const id of [...IDS, 'XY']) {
        const m = Gs.maps[id]; if (!m) continue;
        nShown = Math.max(nShown, m.n);
        const [r, gg, b] = rgbOf(id === 'XY' ? SC.xy : colorOf(id)), c = m.cnt, ln = Math.log1p(Math.max(m.n, 1));
        for (let k = 0; k < c.length; k++) {
          const v = c[k]; if (!v) continue;
          const a = FL + (1 - FL) * Math.min(1, Math.log1p(v) / ln), o = k * 4, da = d[o + 3] / 255, oa = a + da * (1 - a);
          d[o] = (r * a + d[o] * da * (1 - a)) / oa; d[o + 1] = (gg * a + d[o + 1] * da * (1 - a)) / oa; d[o + 2] = (b * a + d[o + 2] * da * (1 - a)) / oa;
          d[o + 3] = oa * 255;
        }
      }
    }
    cx.putImageData(Gs.img, 0, 0);
    RT.gradeN = nShown;
  }
  function drawGraded(panes, now) {
    const g = gT, P = RT.P, heat = S.disp.grade === 'heat';
    const Gs = RT.grade || (RT.grade = { key: '', maps: {}, last: undefined, tDecay: now, dirty: true, img: null });
    const key = gradeViewKey(panes);
    if (key !== Gs.key || RT.clearTraces) { Gs.key = key; Gs.maps = {}; Gs.last = undefined; Gs.tDecay = now; Gs.dirty = true; RT.clearTraces = false; RT.gradeN = 0; }
    if (S.disp.persist !== 'inf') {                              // fading: counts and the capture total shrink together
      const dt = (now - Gs.tDecay) / 1000;
      if (dt >= 0.05) {
        const f = Math.exp(-Math.min(dt, 5) / (S.disp.persist === 'short' ? 0.25 : 1.5));
        for (const k in Gs.maps) DSP.gradeDecay(Gs.maps[k], f);
        Gs.tDecay = now; Gs.dirty = true;
      }
    } else Gs.tDecay = now;
    const ck = gradeCapKey();
    if (P && P.n && ck !== null && ck !== undefined && ck !== Gs.last) { Gs.last = ck; gradeCapture(Gs, panes, heat); Gs.dirty = true; }
    if (Gs.dirty) { gradeCompose(Gs, heat); Gs.dirty = false; }
    g.clearRect(0, 0, W, H);
    if (RT.gradeCv) g.drawImage(RT.gradeCv, 0, 0, W, H);
    // the FFT pane is not graded: drawn as usual
    for (const p of panes) if (p.kind === 'fft' && P && P.n) { g.save(); g.beginPath(); g.rect(p.x, p.y, p.w, p.h); g.clip(); drawFFT(g, p); g.restore(); }
  }

  function xyBox(p) { const s = Math.min(p.w, p.h); return { x0: p.x + (p.w - s) / 2, y0: p.y + (p.h - s) / 2, s }; }
  // X-Y point mapping, shared by the drawing and the colour grade: m.pt(i) sets m.u, m.v (pixels) and
  // returns true, or returns false when point i has no value
  function xyMapper(p) {
    const P = RT.P, [ix, iy] = S.disp.xy, ax = arrOf(ix), ay = arrOf(iy);
    if (!P || !ax || !ay) return null;
    const { x0, y0, s } = xyBox(p), d = s / 8;
    const dx = divOf(ix), px = posOf(ix), dy = divOf(iy), py = posOf(iy);
    const X = v => x0 + s / 2 + (v / dx + px) * d, Y = v => y0 + s / 2 - (v / dy + py) * d;
    // Channels are read one after another (skew apart). Y-T draws each channel shifted by its slot's delay; X-Y pairs
    // point i of X with point i of Y, so without a correction the same signal on two channels drew an ellipse
    // (360° × f × skew of false phase: 8.8° at 6 kHz with DMA). Each channel is interpolated back to slot 0's
    // time, the time math channels and the Y-T axis use (1.11.2).
    const rec = P.rec;
    const lagOf = id => { const x = idInfo(id); return (x.kind === 'ch' && rec.kind === 'block' && rec.slotOf && rec.slotOf[x.i] > 0 && rec.dt > 0) ? rec.slotOf[x.i] * rec.skew / rec.dt : 0; };
    const at = (arr, i, o) => {
      if (!o) return arr[i];
      const j = i + o, j0 = Math.floor(j), f = j - j0;       // reading j0 + f was taken at slot 0's point i
      if (j0 < P.i0 || j0 + 1 >= P.i1) return NaN;
      return arr[j0] + (arr[j0 + 1] - arr[j0]) * f;
    };
    const ox = -lagOf(ix), oy = -lagOf(iy);
    const m = { i0: P.i0, i1: P.i1, u: 0, v: 0,
      pt: i => { const a = at(ax, i, ox), b = at(ay, i, oy); if (!(a === a && b === b)) return false; m.u = X(a); m.v = Y(b); return true; } };
    return m;
  }
  function drawXY(g, p) {
    const m = xyMapper(p);
    if (!m) return;
    g.strokeStyle = g.fillStyle = SC.xy;
    if (S.disp.draw === 'dots') {
      for (let i = m.i0; i < m.i1; i++) if (m.pt(i)) g.fillRect(m.u - 1, m.v - 1, 2, 2);
      return;
    }
    g.beginPath(); let pen = false, xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (let i = m.i0; i < m.i1; i++) {
      if (!m.pt(i)) { pen = false; continue; }
      const u = m.u, v = m.v;
      if (u < xmin) xmin = u; if (u > xmax) xmax = u; if (v < ymin) ymin = v; if (v > ymax) ymax = v;
      if (pen) g.lineTo(u, v); else { g.moveTo(u, v); pen = true; }
    }
    g.stroke();
    // two steady voltages make a single point: a zero-length line is invisible, so draw it as a dot
    if (xmax - xmin < 1 && ymax - ymin < 1 && xmax >= xmin) { g.beginPath(); g.arc((xmin + xmax) / 2, (ymin + ymax) / 2, Math.max(2, S.disp.width + 1), 0, 2 * Math.PI); g.fill(); }
  }
  function spectrumData() {
    const P = RT.P; if (!P) return null;
    const y = arrOf(S.fft.src); if (!y) return null;
    let i0 = P.i0, i1 = P.i1, dt = P.rec.dt, arr = y, thin = false;
    const total = i1 - i0;
    if (!P.rec.uniform) {                      // resample text streams to a uniform grid
      const n = i1 - i0; if (n < 16) return null;
      thin = n > 16384;
      const t0 = P.t[i0], t1 = P.t[i1 - 1], N = Math.min(16384, n);
      dt = (t1 - t0) / (N - 1); arr = new Float64Array(N);
      let j = i0;
      for (let k = 0; k < N; k++) {
        const tk = t0 + k * dt;
        while (j < i1 - 2 && P.t[j + 1] < tk) j++;
        const f = (tk - P.t[j]) / ((P.t[j + 1] - P.t[j]) || 1);
        arr[k] = y[j] + (y[j + 1] - y[j]) * Math.max(0, Math.min(1, f));
      }
      i0 = 0; i1 = N;
    }
    const sp = DSP.spectrum(arr, i0, i1, dt);
    if (sp) { sp.total = total; sp.thin = thin; }
    return sp;
  }
  function drawFFT(g, p) {
    RT.fftWhy = ''; RT.specNotes = [];
    // Peak mode: each point is the min and max of a stretch of samples, not a sample, so no spectrum can
    // be computed from it (the midpoint of the pairs gave levels off by up to 11 dB on the board)
    if (RT.P && RT.P.rec.peak) { RT.spec = null; RT.specPeak = null; RT.fftWhy = 'peak'; return; }
    const sp = spectrumData(); RT.spec = sp;
    if (!sp) { RT.specPeak = null; RT.fftWhy = 'none'; return; }
    const fmax = (sp.df * (sp.dbv.length - 1)) / S.fft.span, top = S.fft.top, dbd = +S.fft.dbdiv;
    const X = f => p.x + f / fmax * p.w, Y = db => p.y + (top - db) / (dbd * 8) * p.h;
    g.strokeStyle = colorOf(S.fft.src); g.lineWidth = 1.2;
    g.beginPath();
    const kmax = Math.min(sp.dbv.length - 1, Math.ceil(fmax / sp.df));
    let col = -1, best = -Infinity;
    for (let k = 1; k <= kmax; k++) {
      const x = Math.round(X(k * sp.df)), v = sp.dbv[k];
      if (x !== col) { if (col >= 0) g.lineTo(col, Y(best)); else g.moveTo(x, Y(v)); col = x; best = v; }
      else if (v > best) best = v;
    }
    if (col >= 0) g.lineTo(col, Y(best));
    g.stroke();
    let kp = 2;
    for (let k = 3; k <= kmax; k++) if (sp.dbv[k] > sp.dbv[kp]) kp = k;
    // label: the tone's frequency and level between the bins when the peak has the shape of one tone (1.11.2)
    const pk = DSP.peakInterp(sp, kp);
    RT.specPeak = { f: pk.f, db: pk.db, interp: pk.interp, kp, x: X(pk.f), y: Y(pk.db), fmax, top, dbd, flat: sp.dbv[kp] < -150 };
    // warnings: things that make the readings unreliable without being visible in the spectrum itself
    const nt = RT.specNotes;
    // too few cycles: the strongest line is below the lowest bin searched (bin 1 about as high as the peak), or
    // the peak itself completes less than 1.5 cycles in the window
    if (!RT.specPeak.flat && (sp.dbv[1] >= sp.dbv[kp] - 3 || kp * sp.n / sp.N < 1.5)) nt.push('<2 cycles: frequency unreliable');
    if (sp.thin) nt.push(`thinned to ${sp.n} pts, no filter`);
    else if (sp.n < sp.total) nt.push(`last ${sp.n} of ${sp.total} pts only`);
    if (S.acq.mode === 'avg') nt.push('Avg: highs may read low');
  }
  function tag(g, x, y, text, col, align) {
    g.font = '600 11px ui-monospace, Consolas, monospace';
    const w = g.measureText(text).width + 8, h = 15;
    const bx = align === 'right' ? x - w : x;
    g.fillStyle = col; g.beginPath();
    if (g.roundRect) g.roundRect(bx, y - h / 2, w, h, 3); else g.rect(bx, y - h / 2, w, h);
    g.fill();
    g.fillStyle = inkOf(col); g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillText(text, bx + 4, y + 0.5);
    return w;
  }
  // Text with a screen-coloured backing, so labels stay readable over a busy trace (uses the current font,
  // fillStyle, textAlign and textBaseline)
  function ltext(g, text, x, y) {
    const w = g.measureText(text).width, h = 13, a = g.textAlign, b = g.textBaseline;
    const x0 = (a === 'center' ? x - w / 2 : a === 'right' || a === 'end' ? x - w : x) - 2;
    const y0 = b === 'top' || b === 'hanging' ? y - 1 : b === 'bottom' || b === 'alphabetic' || b === 'ideographic' ? y - h + 1 : y - h / 2;
    const fs = g.fillStyle;
    g.globalAlpha = 0.9; g.fillStyle = SC.bg; g.fillRect(x0, y0, w + 4, h); g.globalAlpha = 1;
    g.fillStyle = fs; g.fillText(text, x, y);
  }
  function drawOverlay(panes) {
    const g = gO, P = RT.P, rec = RT.rec;
    g.clearRect(0, 0, W, H);
    RT.hit = [];
    g.font = '11px ui-monospace, Consolas, monospace';
    if (!rec) {
      g.fillStyle = SC.msg; g.textAlign = 'center'; g.textBaseline = 'middle'; g.font = '14px system-ui, sans-serif';
      const msg = !RT.conn && !RT.ring.count ? (S.src === 'serial' ? 'Press Connect and choose your ESP32’s port' : S.src === 'file' ? 'Open a log file' : 'Press Connect')
        : (RT.trigState === 'Wait' ? 'Waiting for trigger…' : 'Waiting for data…');
      g.fillText(msg, W / 2, H / 2);
      return;
    }
    const roll = RT.running && rollActive() && RT.proto !== null;
    for (const p of panes) {
      if (p.kind === 'time') {
        // time labels
        if (S.disp.labels && p === panes.filter(q => q.kind === 'time').slice(-1)[0]) {
          g.fillStyle = SC.label; g.textBaseline = 'bottom';
          const every = p.w / 10 < 34 ? 5 : p.w / 10 < 64 ? 2 : 1;
          for (let i = every; i < 10; i += every) {
            const x = p.x + i * p.w / 10, tv = rec.left + i * (rec.right - rec.left) / 10;
            g.textAlign = 'center'; ltext(g, fmt(Math.abs(tv) < 1e-15 ? 0 : tv, 's', 3), x, p.y + p.h - 2);
          }
        }
        // event marks from ScopeProbe::mark()
        if (rec.kind === 'stream' && RT.marks.length && p === panes[0]) {
          g.save(); g.setLineDash([2, 4]); g.strokeStyle = SC.label2; g.fillStyle = SC.text; g.textAlign = 'left'; g.textBaseline = 'top';
          for (const m of RT.marks) {
            const tr = m.t - rec.ref;
            if (tr < rec.left || tr > rec.right) continue;
            const x = p.x + (tr - rec.left) / (rec.right - rec.left) * p.w;
            g.beginPath(); g.moveTo(x + 0.5, p.y + 12); g.lineTo(x + 0.5, p.y + p.h); g.stroke();
            g.fillText('⚑ ' + m.text, x + 3, p.y + 14);
          }
          g.restore();
        }
        // ground markers. Volt labels: the selected trace's scale; in a pane without it (Split, Stack) the
        // pane's first trace, so every pane has its own scale
        const labId = p.traces.includes(S.sel) ? S.sel : p.traces[0];
        for (const id of p.traces) {
          const { Y } = paneMap(p, id), col = colorOf(id);
          let y = Y(0), txt = id.replace('CH', '');
          if (y < p.y + 8) { y = p.y + 8; txt += '▲'; } else if (y > p.y + p.h - 8) { y = p.y + p.h - 8; txt += '▼'; }
          const w = tag(g, 1, y, txt, col);
          RT.hit.push({ type: 'gnd', id, x0: 0, x1: w + 3, y, pane: p });
          if (S.disp.labels && id === labId) {
            g.fillStyle = SC.label; g.textAlign = 'left'; g.textBaseline = 'middle';
            for (let j = 1; j < 8; j++) {
              if (j === 4 || p.h / 8 < 15 || (p.h / 8 < 26 && j % 2)) continue;
              const yy = p.y + j * p.h / 8, v = paneMap(p, id).V(yy);
              ltext(g, fmtU(Math.abs(v) < 1e-15 ? 0 : v, unitOf(id), 3), 24, yy - 6);
            }
          }
        }
        // trigger markers (not in roll mode)
        const trId = 'CH' + (S.trig.src + 1);
        if (!roll && p.traces.includes(trId)) {
          const { Y } = paneMap(p, trId);
          let y = Y(S.trig.level), arrow = '◀T';
          if (y < p.y + 8) { y = p.y + 8; arrow = '▲T'; } else if (y > p.y + p.h - 8) { y = p.y + p.h - 8; arrow = '▼T'; }
          tag(g, p.x + p.w - 1, y, arrow, colorOf(trId), 'right');
          RT.hit.push({ type: 'lvl', x0: p.x + p.w - 30, x1: p.x + p.w, y, pane: p });
          if (RT.drag && RT.drag.type === 'lvl') {
            g.strokeStyle = colorOf(trId); g.setLineDash([4, 4]); g.beginPath(); g.moveTo(p.x, Y(S.trig.level)); g.lineTo(p.x + p.w, Y(S.trig.level)); g.stroke(); g.setLineDash([]);
          }
        }
        if (!roll && p === panes[0]) {
          const x = p.x + (0 - rec.left) / (rec.right - rec.left) * p.w;
          if (x >= p.x && x <= p.x + p.w) {
            g.fillStyle = '#ff9f43'; g.beginPath(); g.moveTo(x - 6, p.y); g.lineTo(x + 6, p.y); g.lineTo(x, p.y + 8); g.closePath(); g.fill();
            RT.hit.push({ type: 'trigT', x0: x - 8, x1: x + 8, y: p.y + 5, pane: p });
          }
        }
        // max/min markers
        if (S.peaks && P) {
          const id = S.sel, arr = arrOf(id);
          if (arr && p.traces.includes(id)) {
            const m = DSP.measure(P.t, arr, P.i0, P.i1), { X, Y } = paneMap(p, id);
            g.fillStyle = colorOf(id); g.textAlign = 'center';
            if (isFinite(m.tmax)) { const x = X(m.tmax), y = Y(m.max); g.beginPath(); g.moveTo(x, y - 3); g.lineTo(x - 5, y - 11); g.lineTo(x + 5, y - 11); g.fill(); g.textBaseline = 'bottom'; g.fillText('max ' + fmtU(m.max, unitOf(id)), x, y - 12); }
            if (isFinite(m.tmin)) { const x = X(m.tmin), y = Y(m.min); g.beginPath(); g.moveTo(x, y + 3); g.lineTo(x - 5, y + 11); g.lineTo(x + 5, y + 11); g.fill(); g.textBaseline = 'top'; g.fillText('min ' + fmtU(m.min, unitOf(id)), x, y + 12); }
          }
        }
      } else if (p.kind === 'fft' && RT.specPeak) {
        const sp = RT.specPeak;
        g.fillStyle = SC.label; g.textBaseline = 'bottom'; g.textAlign = 'center';
        const ev = p.w / 10 < 50 ? 2 : 1;
        for (let i = ev; i < 10; i += ev) ltext(g, fmt(sp.fmax * i / 10, 'Hz', 3), p.x + i * p.w / 10, p.y + p.h - 2);
        g.textAlign = 'left'; g.textBaseline = 'top';
        for (let j = 0; j < 8; j++) ltext(g, `${sp.top - j * sp.dbd} dBV`, p.x + 4, p.y + j * p.h / 8 + 2);
        g.fillStyle = SC.fg; g.beginPath(); g.moveTo(sp.x, Math.max(p.y + 10, sp.y - 2)); g.lineTo(sp.x - 5, Math.max(p.y + 2, sp.y - 10)); g.lineTo(sp.x + 5, Math.max(p.y + 2, sp.y - 10)); g.fill();
        g.textAlign = 'right'; g.textBaseline = 'top';
        ltext(g, sp.flat ? 'peak —' : `peak ${fmt(sp.f, 'Hz', 4)}  ${sp.db.toFixed(1)} dBV`, p.x + p.w - 6, p.y + 18);
        (RT.specNotes || []).forEach((t, i) => ltext(g, '⚠ ' + t, p.x + p.w - 6, p.y + 32 + 14 * i));
        g.fillStyle = SC.label2;
        const s2 = RT.spec;
        ltext(g, `FFT ${S.fft.src} · ${s2 ? s2.n : 0} pts · bin ${fmt(s2 ? s2.df : NaN, 'Hz', 3)}`, p.x + p.w - 6, p.y + 4);
      } else if (p.kind === 'fft') {
        g.fillStyle = SC.msg; g.textAlign = 'center'; g.textBaseline = 'middle';
        ltext(g, RT.fftWhy === 'peak' ? 'No FFT in Peak mode: use Normal' : `FFT: no data from ${S.fft.src}`, p.x + p.w / 2, p.y + p.h / 2);
      } else if (p.kind === 'xy') {
        g.fillStyle = SC.label; g.textAlign = 'left'; g.textBaseline = 'top';
        const [ix, iy] = S.disp.xy;
        ltext(g, `X: ${ix} ${fmtU(divOf(ix), unitOf(ix), 3, true)}/div   Y: ${iy} ${fmtU(divOf(iy), unitOf(iy), 3, true)}/div`, p.x + 6, p.y + 6);
        // an axis without data (a switched-off channel, a math formula with an error) left an empty grid (1.11.2)
        const miss = RT.P ? [ix, iy].filter(id => !arrOf(id)) : [];
        if (miss.length) {
          g.fillStyle = SC.msg; g.textAlign = 'center'; g.textBaseline = 'middle';
          ltext(g, 'X-Y: ' + [...new Set(miss)].map(id => idInfo(id).kind === 'ch' ? `${id} is off` : `no data from ${id}`).join(', '), p.x + p.w / 2, p.y + p.h / 2);
        }
      }
    }
    // colour grade: how many captures the picture holds (≈ with fading persistence)
    if (gradeWanted()) {
      const p = panes.find(q => q.kind === 'time' || q.kind === 'xy');
      if (p) {
        const n = Math.round(RT.gradeN || 0);
        g.font = '11px ui-monospace, Consolas, monospace'; g.fillStyle = SC.label2; g.textAlign = 'right'; g.textBaseline = 'top';
        ltext(g, !gradeActive() ? 'Grade: off in roll mode' : `Grade · ${S.disp.persist === 'inf' ? '' : '≈'}${n} capture${n === 1 ? '' : 's'}`, p.x + p.w - 34, p.y + 4);
      }
    }
    drawCursors(panes);
    drawHover(panes);
  }
  function mainPane(panes, id) {
    return panes.find(p => p.kind === 'time' && (!id || p.traces.includes(id))) || panes.find(p => p.kind === 'time');
  }
  function valueAt(id, tq) {
    const P = RT.P, a = arrOf(id); if (!P || !a) return NaN;
    let i = lowerBoundArr(P.t, P.n, tq);
    if (i <= 0) return a[0];
    if (i >= P.n) return a[P.n - 1];
    const f = (tq - P.t[i - 1]) / ((P.t[i] - P.t[i - 1]) || 1);
    return a[i - 1] + (a[i] - a[i - 1]) * f;
  }
  function drawCursors(panes) {
    const C = S.cur, rec = RT.rec, box = $('curBox');
    const lines = [];
    if (C.mode === 'off' || !rec || layoutEff() === 'xy') { $('curRead').textContent = ''; if (!RT.hover) box.hidden = true; return; }
    const p = mainPane(panes); if (!p) return;
    const span = rec.right - rec.left;
    if (C.a === null || C.a < rec.left || C.a > rec.right) C.a = rec.left + span * 0.3;
    if (C.b === null || C.b < rec.left || C.b > rec.right) C.b = rec.left + span * 0.7;
    const g = gO;
    g.setLineDash([5, 4]); g.lineWidth = 1;
    if (C.mode === 'time' || C.mode === 'both') {
      for (const w of ['a', 'b']) {
        const x = p.x + (C[w] - rec.left) / span * p.w;
        g.strokeStyle = SC.fg; g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, H); g.stroke();
        g.setLineDash([]); tag(g, x + 2, 10, w.toUpperCase(), SC.fg); g.setLineDash([5, 4]);
        RT.hit.push({ type: 'curT', w, x0: x - 5, x1: x + 5, y: null, pane: p });
      }
      const dt = C.b - C.a;
      lines.push(`A  ${fmt(C.a, 's', 4)}`, `B  ${fmt(C.b, 's', 4)}`, `ΔT ${fmt(dt, 's', 4)}   1/ΔT ${fmt(1 / Math.abs(dt), 'Hz', 4)}`);
      for (const id of visibleTraces()) {
        const va = valueAt(id, C.a), vb = valueAt(id, C.b);
        lines.push(`${id.padEnd(3)} A ${fmtU(va, unitOf(id), 4).padStart(10)}  B ${fmtU(vb, unitOf(id), 4).padStart(10)}  Δ ${fmtU(vb - va, unitOf(id), 4)}`);
      }
    }
    if (C.mode === 'volt' || C.mode === 'both') {
      const id = C.src, vp = mainPane(panes, id);
      if (vp && arrOf(id)) {
        const { Y, V } = paneMap(vp, id);
        if (C.va === null || Y(C.va) < vp.y || Y(C.va) > vp.y + vp.h) C.va = V(vp.y + vp.h * 0.3);
        if (C.vb === null || Y(C.vb) < vp.y || Y(C.vb) > vp.y + vp.h) C.vb = V(vp.y + vp.h * 0.7);
        for (const w of ['va', 'vb']) {
          const y = Y(C[w]);
          g.strokeStyle = colorOf(id); g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(W, y + 0.5); g.stroke();
          g.setLineDash([]); tag(g, W - 60, y, w === 'va' ? 'a' : 'b', colorOf(id)); g.setLineDash([5, 4]);
          RT.hit.push({ type: 'curV', w, id, x0: 0, x1: W, y, pane: vp });
        }
        lines.push(`${id} a ${fmtU(C.va, unitOf(id), 4)}  b ${fmtU(C.vb, unitOf(id), 4)}  Δ ${fmtU(C.vb - C.va, unitOf(id), 4)}`);
      }
    }
    g.setLineDash([]);
    const txt = lines.join('\n');
    $('curRead').textContent = txt;
    if (!RT.hover) { box.textContent = txt; box.hidden = !txt; }
  }
  function drawHover(panes) {
    const h = RT.hover, box = $('curBox'), rec = RT.rec;
    if (!h || !rec || RT.drag) { if (S.cur.mode === 'off') box.hidden = true; return; }
    const p = panes.find(q => h.y >= q.y && h.y < q.y + q.h);
    if (!p || p.kind !== 'time') { box.hidden = true; return; }
    const tq = rec.left + (h.x - p.x) / p.w * (rec.right - rec.left);
    const g = gO;
    g.strokeStyle = SC.cross; g.beginPath(); g.moveTo(h.x + 0.5, p.y); g.lineTo(h.x + 0.5, p.y + p.h); g.stroke();
    const lines = [`t ${fmt(tq, 's', 4)}`];
    for (const id of visibleTraces()) lines.push(`${id.padEnd(3)} ${fmtU(valueAt(id, tq), unitOf(id), 4)}`);
    const pp = mainPane(panes, S.sel);
    if (pp === p && arrOf(S.sel)) lines.push(`cursor @ ${fmtU(paneMap(p, S.sel).V(h.y), unitOf(S.sel), 3)}`);
    box.textContent = lines.join('\n'); box.hidden = false;
  }

  // ================================================================ status bars
  function updateBars() {
    const runEl = $('sbRun');
    // Chip 1 = run control (what the RUN/STOP and SINGLE keys set). Chip 2 = trigger status (what is happening).
    runEl.textContent = !RT.running ? 'STOP' : RT.single ? 'SINGLE' : 'RUN';
    runEl.className = 'badge ' + (!RT.running ? 'stop' : RT.single ? 'single' : 'run');
    const ts = !RT.running ? 'Stop' : RT.trigState;
    const TS = {
      "Trig'd": ["Trig'd", 'Synchronised to the trigger'],
      Auto: ['Auto', 'No trigger found: free-running, not synchronised'],
      Wait: ['Wait', 'Waiting for a trigger'],
      Armed: ['Armed', 'First capture with new settings'],
      Roll: ['Roll', 'Scrolling; trigger not used'],
      Stop: ['Stop', 'Not acquiring']
    }[ts] || [ts, ''];
    const trOff = RT.proto === 'dso' && !S.ch[S.trig.src].on && !rollActive();
    const tEl = $('sbTrig'); tEl.textContent = TS[0] + (RT.note ? ' · ' + RT.note : '') + (trOff ? ' · CH' + (S.trig.src + 1) + ' hidden' : '');
    tEl.title = TS[1] + (RT.note && RT.noteTip ? '. ' + RT.noteTip : '') + (trOff ? `. The trigger source CH${S.trig.src + 1} is switched off: it is still sampled for the trigger but not shown, so the channels share the sample rate with it.` : '');
    tEl.className = 'badge ' + (ts === "Trig'd" ? 'trig' : ts === 'Wait' || ts === 'Auto' ? 'wait' : ts === 'Roll' ? 'roll' : '');
    // acquire mode: 3–4 letters; dimmed when the setting is not in effect (title says what is used instead)
    {
      const m = S.acq.mode, el = $('sbAcq'), name = { normal: 'NORM', peak: 'PEAK', hires: 'HRES', avg: 'AVG', ets: 'ETS' }[m] || m;
      const full = { normal: 'Normal', peak: 'Peak detect', hires: 'Hi-Res', avg: 'Average', ets: 'Equivalent-time sampling (ETS)' }[m] || m;
      let off = '';
      if (RT.proto && RT.proto !== 'dso') off = 'Text stream: acquire modes do not apply';
      else if (rollActive() && m !== 'normal' && m !== 'hires') off = 'Roll mode: Normal used';
      else if (m === 'ets' && RT.proto === 'dso' && !useDma()) off = 'ETS needs ADC = DMA: Normal used';
      else if (m === 'ets' && RT.proto === 'dso' && !(RT.rec && RT.rec.ets)) off = 'ETS not folding now: plain record shown' + (RT.note ? ' (' + RT.note + ')' : '');
      el.textContent = name;
      el.title = 'Acquire: ' + full + (m === 'avg' ? ` (${RT.avgN || 0} of ${S.acq.avg} captures)` : '') + (off ? '. ' + off : '');
      el.className = 'badge acq' + (off ? ' off' : '');
    }
    $('sbH').textContent = fmt(S.tdiv, 's', 3, true) + '/div';
    $('sbDelay').textContent = fmt(S.hpos, 's', 3);
    const rec = RT.rec;
    let sa = NaN;
    if (rec && rec.kind === 'block') sa = 1 / rec.dt;
    else if (RT.ring.count > 2) {
      const r = RT.ring, k = Math.min(r.count - 1, 400);
      sa = k / (r.latestT() - r.tAt(r.count - 1 - k));
    }
    $('sbSa').textContent = isFinite(sa) ? fmt(sa, 'Sa/s', 3) + (rec && rec.ets && RT.etsInfo && rec.dt < RT.etsInfo.dtReal * 0.99 ? ' ETS' : '') : '—';
    $('sbSa').title = rec && rec.ets && RT.etsInfo ? `Equivalent-time sampling: one point every ${fmt(rec.dt, 's', 3)} of the period, built from real samples ${fmt(RT.etsInfo.dtReal, 's', 3)} apart (${fmt(1 / RT.etsInfo.dtReal, 'Sa/s', 3)})` +
      (RT.etsInfo.lock && RT.etsInfo.onPlaces ? `. Locked to the sample clock (${RT.etsInfo.lock.p}/${RT.etsInfo.lock.q} samples per period): the samples fall on ${RT.etsInfo.lock.p} places per period, so this is the finest real step.` : '') : '';
    $('sbPts').textContent = RT.P ? String(RT.P.i1 - RT.P.i0) : '—';
    const tr = S.trig;
    $('sbT').textContent = `CH${tr.src + 1} ${{ r: '↑', f: '↓', b: '↕' }[tr.edge]} ${fmtU(tr.level, S.ch[tr.src].unit || 'V', 3)} ${tr.mode}`;
    const bad = RT.parser ? RT.parser.stats.crcErr : 0;
    $('sbFps').textContent = (RT.fps && RT.proto === 'dso' && RT.running ? `${RT.fps.toFixed(1)} frames/s` : '') + (bad ? ` · ${bad} damaged frame${bad === 1 ? '' : 's'} dropped` : '');
    // channel chips
    const chips = [];
    for (const id of IDS) {
      const x = idInfo(id);
      if (x.kind === 'm' && !S.math[x.i].expr.trim()) continue;
      const on = x.kind === 'ch' ? S.ch[x.i].on : S.math[x.i].on;
      let info = `${fmtU(divOf(id), unitOf(id), 3, true)}/div`;
      if (x.kind === 'ch') {
        const c = S.ch[x.i];
        info += ` ${c.coupling.toUpperCase()}${c.probe !== 1 ? ' ×' + c.probe : ''}${c.inv ? ' INV' : ''}${c.bw > 1 ? ' BW' : ''}`;
        if (RT.proto === 'dso') info += ` · GPIO${c.pin}`;
        if (on && RT.proto === 'dso') {
          // Range flags stay lit for 1 s after the last over/under-range sample (like an overload lamp),
          // and always occupy the same space so the chips never shift.
          const cl = RT.P && RT.P.clip[x.i], hold = RT.clipHold[x.i], tnow = performance.now();
          if (cl && cl.over) hold.over = tnow;
          if (cl && cl.under) hold.under = tnow;
          const over = tnow - hold.over < 1000, under = tnow - hold.under < 1000;
          info += over ? ' <b class="flag clip" title="Top of ADC range (≈3.1 V) reached: readings wrong, use a divider">CLIP</b>'
            : under ? ' <span class="flag floor" title="Bottom of ADC range: 0 V reads as ≈0.1 V">floor</span>'
            : ' <span class="flag"></span>';
        }
      } else if (RT.P && RT.P.merr[x.i]) info += ' · error';
      chips.push(`<span class="chip${on ? '' : ' off'}${S.sel === id ? ' sel' : ''}" data-id="${id}" title="Click: select · Double-click: on/off"><span class="nm" style="background:${colorOf(id)};color:${inkOf(colorOf(id))}">${nameOf(id)}</span>${info}</span>`);
    }
    const cb = $('chanBar'), html = chips.join('');
    if (cb.innerHTML !== html) cb.innerHTML = html;
    // measurements
    const mb = $('measBar');
    mb.classList.toggle('stats', !!S.stats);
    if (!RT.P || !RT.P.meas || !S.meas.length) { mb.innerHTML = ''; return; }
    // readout update rate (like a bench scope): numbers refresh a few times per second so they can be read.
    // Statistics still collect every acquisition.
    const nowR = performance.now(), period = S.readout > 0 ? 1000 / S.readout : 0;
    if (RT.running && !RT.readoutNow && nowR - RT.lastReadout < period) return;
    RT.lastReadout = nowR; RT.readoutNow = false;
    const LBL = { pp: 'Pk-Pk', max: 'Max', min: 'Min', mean: 'Mean', rms: 'RMS', acrms: 'AC RMS', amp: 'Ampl', top: 'Top', base: 'Base', freq: 'Freq', period: 'Period',
      duty: 'Duty', pwidth: '+Width', nwidth: '−Width', rise: 'Rise', fall: 'Fall', area: 'Area' };
    const unitFor = it => ({ freq: 'Hz', period: 's', pwidth: 's', nwidth: 's', rise: 's', fall: 's', duty: '%', area: unitOf(it.src) + '·s' }[it.type] ?? unitOf(it.src));
    const show = (v, it) => it.type === 'duty' ? (isFinite(v) ? (v * 100).toFixed(1) + ' %' : '—') : fmtU(v, unitFor(it), 4);
    const showSd = (v, it) => it.type === 'duty' ? (isFinite(v) ? (v * 100).toFixed(2) + ' %' : '—') : fmtU(v, unitFor(it), 3);
    mb.innerHTML = RT.P.meas.map(r => {
      let s = '';
      if (S.stats) {
        const st = RT.stats[r.it.src + r.it.type];
        if (st && st.n) s = `<span class="s"><i>μ</i> ${show(st.mean, r.it)} <i>σ</i> ${showSd(st.sd, r.it)}</span><span class="s"><i>min</i> ${show(st.min, r.it)} <i>max</i> ${show(st.max, r.it)} <i>n</i> ${st.n}</span>`;
        else s = '<span class="s"><i>statistics: waiting for data</i></span>';
      }
      return `<div class="mcell"><span class="h" style="color:${colorOf(r.it.src)}">${r.it.src}</span> <span class="h">${LBL[r.it.type]}</span><span class="v">${show(r.v, r.it)}</span>${s}</div>`;
    }).join('');
  }

  // ================================================================ main loop
  function frame(now) {
    requestAnimationFrame(frame);
    if (RT.conn && RT.conn.kind === 'demo') RT.conn.dev.tick(now);
    if (now - RT.fpsT > 1000) { RT.fps = RT.fpsCount * 1000 / (now - RT.fpsT); RT.fpsCount = 0; RT.fpsT = now; }
    if (!RT.dirty && S.disp.persist === 'off' && now - RT.lastDraw < 250) return;
    if (now - RT.lastDraw < 20) return;
    RT.lastDraw = now;
    RT.dirty = false;
    buildRecord(now);
    processRecord();
    const panes = layoutPanes();
    RT.panes = panes;
    drawGrid(panes);
    drawTraces(panes, now);
    drawOverlay(panes);
    if (RT.proto === 'dso' && !rollActive() && RT.running && (S.trig.mode === 'normal' || RT.single) &&
        now - (RT.blockWall || 0) > Math.max(S.acq.mode === 'ets' ? 2000 : 400, 30 * S.tdiv * 1000)) RT.trigState = 'Wait';
    updateBars();
    const e = S.sel[0] === 'M' ? ((RT.P && RT.P.merr[+S.sel[1] - 1]) || RT.constCache.error || '') : '';
    $('mErr').textContent = e;
  }

  // ================================================================ interaction on the screen
  function hitAt(x, y) {
    if (!RT.hit) return null;                                    // pointer over the screen before its first drawing
    for (let i = RT.hit.length - 1; i >= 0; i--) {
      const h = RT.hit[i];
      if (x < h.x0 || x > h.x1) continue;
      if (h.y === null || Math.abs(y - h.y) <= 8) return h;
    }
    return null;
  }
  cvO.addEventListener('pointerdown', e => {
    if (!S.hintSeen) { S.hintSeen = true; $('hint').hidden = true; save(); }
    const r = cvO.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    cvO.setPointerCapture(e.pointerId); cvO.focus();
    const h = hitAt(x, y);
    const p = RT.panes.find(q => y >= q.y && y < q.y + q.h) || RT.panes[0];
    RT.drag = { type: h ? h.type : 'pan', h, x0: x, y0: y, hpos0: S.hpos, pane: h ? h.pane : p,
      pos0: h && h.type === 'gnd' ? posOf(h.id) : 0, lvl0: S.trig.level };
    if (h && h.type === 'gnd') { S.sel = h.id; refreshPanel(); }
    markDirty();
  });
  cvO.addEventListener('pointermove', e => {
    const r = cvO.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const d = RT.drag;
    if (!d) {
      RT.hover = { x, y };
      const h = hitAt(x, y);
      cvO.style.cursor = h ? (h.type === 'curT' || h.type === 'trigT' ? 'ew-resize' : 'ns-resize') : 'crosshair';
      markDirty(); return;
    }
    const rec = RT.rec, p = d.pane;
    if (!rec || !p) return;
    const sPerPx = (rec.right - rec.left) / p.w, divPerPx = 8 / p.h;
    if (d.type === 'pan' || d.type === 'trigT') {
      if (layoutEff() === 'xy') return;
      if (RT.running && rollActive()) return;
      S.hpos = d.hpos0 - (x - d.x0) * sPerPx * (d.type === 'trigT' ? -1 : 1);
      if (Math.abs(S.hpos) < 4 * sPerPx) S.hpos = 0;          // snap to the trigger point within 4 px
      clampH(); dsoSync();
    } else if (d.type === 'gnd') setPos(d.h.id, d.pos0 - (y - d.y0) * divPerPx);
    else if (d.type === 'lvl') { S.trig.level = d.lvl0 - (y - d.y0) * divPerPx * S.ch[S.trig.src].vdiv; RT.tscan = null; dsoSync(); }
    else if (d.type === 'curT') S.cur[d.h.w] = rec.left + (x - p.x) * sPerPx;
    else if (d.type === 'curV') S.cur[d.h.w] = paneMap(p, d.h.id).V(y);
    markDirty(); refreshSteppers();
  });
  const endDrag = () => { if (RT.drag) { RT.drag = null; save(); refreshPanel(); markDirty(); } };
  cvO.addEventListener('pointerup', endDrag);
  cvO.addEventListener('pointercancel', endDrag);
  cvO.addEventListener('pointerleave', () => { RT.hover = null; markDirty(); });
  cvO.addEventListener('dblclick', () => { S.hpos = 0; changed(true); });
  cvO.addEventListener('wheel', e => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    if (e.shiftKey) stepDiv(S.sel, dir); else stepTdiv(dir);
  }, { passive: false });
  // Fastest useful time base: about 10 samples per screen at the engine's single-channel maximum
  // (DMA 1.25 MSa/s → 5 µs/div; analogRead ~22 kSa/s → 50 µs/div). Demo and files are not limited.
  function tdivMin() {
    if (S.acq.mode === 'ets' && RT.proto === 'dso' && useDma()) return TDIV[0];
    if (RT.proto !== 'dso' || !RT.hello) return TDIV_RT;
    const r = engMax();
    return Math.max(TDIV_RT, TDIV.find(t => t >= 1 / r - 1e-12) || TDIV_RT);
  }
  function clampTdiv() { const m = tdivMin(); if (S.tdiv < m - 1e-12) { S.tdiv = m; return true; } return false; }
  function stepTdiv(dir) {
    const old = S.tdiv;
    S.tdiv = DSP.stepList(TDIV, S.tdiv, dir);
    if (clampTdiv() && dir < 0 && old <= S.tdiv + 1e-12) toast(`Fastest time base with ${useDma() ? 'DMA' : 'analogRead'}: ${fmt(S.tdiv, 's', 3, true)}/div` + (useDma() && RT.proto === 'dso' ? ' (faster: Acquire → ETS, for repeating signals)' : ''));
    if (S.hmode === 'roll' && S.tdiv < ROLL_MIN - 1e-12) { S.tdiv = ROLL_MIN; toast('Roll needs ≥ 50 ms/div.'); }
    if (S.tdiv !== old) { RT.clearTraces = true; clampH(); changed(true); }
  }
  // in firmware block mode the trigger must stay on screen (pre-trigger memory is the record)
  function clampH() { if (RT.proto === 'dso' && !rollActive()) S.hpos = Math.max(-5 * S.tdiv, Math.min(5 * S.tdiv, S.hpos)); }
  // Changing V/div zooms about the centre line: the value under it stays under it (new pos = pos × old div / new div).
  function stepDiv(id, dir) {
    const x = idInfo(id), o = x.kind === 'ch' ? S.ch[x.i] : S.math[x.i], key = x.kind === 'ch' ? 'vdiv' : 'div';
    const old = o[key], nu = DSP.stepList(x.kind === 'ch' ? VDIV : MDIV, old, dir);
    if (nu !== old) o.pos = Number((o.pos * old / nu).toPrecision(9));
    o[key] = nu;
    RT.clearTraces = true; changed(false);
  }
  document.addEventListener('keydown', e => {
    const tg = e.target.tagName;
    if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (k === ' ') { e.preventDefault(); setRunning(!RT.running); }
    else if (k === 's' || k === 'S') setRunning(true, true);
    else if (k === 'a' || k === 'A') autoset();
    else if (k === 'f' || k === 'F') force();
    else if (k === 'c' || k === 'C') { const m = ['off', 'time', 'volt', 'both']; S.cur.mode = m[(m.indexOf(S.cur.mode) + 1) % 4]; changed(false); }
    else if (/^[1-4]$/.test(k)) { S.sel = 'CH' + k; changed(false); }
    else if (k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); S.hpos += (k === 'ArrowLeft' ? 1 : -1) * S.tdiv * (e.shiftKey ? 1 : 0.2); changed(true); }
    else if (k === 'ArrowUp' || k === 'ArrowDown') { e.preventDefault(); setPos(S.sel, posOf(S.sel) + (k === 'ArrowUp' ? 0.2 : -0.2)); changed(false); }
    else if (k === '[' || k === ']') stepTdiv(k === ']' ? 1 : -1);
    else if (k === '-' || k === '=' || k === '+') stepDiv(S.sel, k === '-' ? 1 : -1);
  });
  function force() {
    if (RT.proto === 'dso') sendLine('FORCE');
    else RT.forceOnce = true;
    markDirty();
  }

  // ================================================================ autoset
  let autoBusy = false;
  const AUTOSET_MIN_PP = 0.1;                        // V: anything smaller is indistinguishable from ADC noise
  async function autoset() {
    if (autoBusy) return;
    if (!RT.conn && !RT.ring.count) { toast('Connect a source first.'); return; }
    autoBusy = true;
    try {
      if (!RT.running) setRunning(true);
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const fresh = async () => { const s = RT.acqSeq; for (let i = 0; i < 30 && RT.acqSeq === s; i++) await wait(60); await wait(150); };
      S.hpos = 0;
      const tdiv0 = S.tdiv;                          // restored if no repeating signal is found
      if (S.hmode === 'roll') S.hmode = 'yt';
      if (RT.proto === 'dso' && rollActive()) { S.tdiv = 1e-3; changed(true); await fresh(); }
      let found = null;
      for (let pass = 0; pass < 6; pass++) {
        markDirty(); await wait(40);
        const P = RT.P; if (!P || !P.n) { await fresh(); continue; }
        let best = null;
        for (let c = 0; c < 4; c++) {
          if (!P.ch[c] || !S.ch[c].on) continue;
          const m = DSP.measure(P.t, P.ch[c], 0, P.n);
          if (isFinite(m.freq) && m.amp > AUTOSET_MIN_PP && (!best || c === S.trig.src)) best = { c, m };
        }
        const samplesPerPeriod = best ? best.m.period / ((P.t[P.n - 1] - P.t[0]) / P.n) : 0;
        if (best && samplesPerPeriod >= 12) { found = best; break; }
        if (RT.proto !== 'dso') break;
        if (best && samplesPerPeriod < 12) S.tdiv = Math.max(tdivMin(), DSP.stepList(TDIV, S.tdiv / 10, -1));
        else S.tdiv = DSP.stepList(TDIV, Math.min(ROLL_MIN, S.tdiv * 10), 0);
        changed(true); await fresh();
      }
      // vertical: fit every active channel into its own band
      const P = RT.P;
      const act = [0, 1, 2, 3].filter(c => S.ch[c].on && P && P.ch[c]);
      act.forEach((c, k) => {
        const m = DSP.measure(P.t, P.ch[c], 0, P.n);
        const band = 8 / act.length;
        const pp = Math.max(m.pp, 0.05);
        S.ch[c].vdiv = Math.max(0.01, DSP.ceil125(pp / (band * 0.75)));
        const centre = 4 - band * (k + 0.5);
        S.ch[c].pos = centre - (m.max + m.min) / 2 / S.ch[c].vdiv;
      });
      if (found) {
        const f = found.m.freq;
        S.tdiv = Math.max(tdivMin(), Math.min(ROLL_MIN, DSP.ceil125(2.5 / f / 10)));   // stay below roll: a triggered picture
        S.trig.src = found.c; S.trig.level = (found.m.top + found.m.base) / 2; S.trig.edge = 'r'; S.trig.mode = 'auto';
        toast(`Autoset: ${fmt(f, 'Hz', 4)} on CH${found.c + 1}`);
      } else if (act.length) {
        const m = DSP.measure(P.t, P.ch[act[0]], 0, P.n);
        S.trig.level = (m.max + m.min) / 2;
        S.tdiv = tdiv0;
        toast(`Autoset: no signal ≥ ${AUTOSET_MIN_PP * 1000} mV; time base kept at ${fmt(tdiv0, 's', 3, true)}/div.`);
      }
      RT.tscan = null; RT.clearTraces = true;
      changed(true);
    } finally { autoBusy = false; }
  }

  // ================================================================ export
  function download(name, blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  function csvScreen() {
    const P = RT.P; if (!P) { toast('Nothing on screen.'); return; }
    const ids = IDS.filter(id => arrOf(id) && (id[0] === 'C' ? S.ch[+id[2] - 1].on : S.math[+id[1] - 1].on));
    const head = ['t_s'].concat(ids.map(id => `${id}_${unitOf(id) || 'u'}`));
    const rows = [head.join(',')];
    for (let i = P.i0; i < P.i1; i++) rows.push([P.t[i].toPrecision(9)].concat(ids.map(id => { const v = arrOf(id)[i]; return v === v ? Number(v.toPrecision(7)) : ''; })).join(','));
    download(`scope-screen-${stamp()}.csv`, new Blob([rows.join('\n')], { type: 'text/csv' }));
  }
  function csvAll() {
    const r = RT.ring;
    if (!r.count) { toast(RT.proto === 'dso' && !rollActive() ? 'History exists in roll/text modes only: use CSV (screen).' : 'No history yet.'); return; }
    const chs = [0, 1, 2, 3].filter(c => c < r.nch);
    const rows = [['t_s'].concat(chs.map(c => `CH${c + 1}_${S.ch[c].unit || 'V'}`)).join(',')];
    const k = chs.map(c => chanK(c));
    for (let i = 0; i < r.count; i++) {
      const p = r.phys(i);
      rows.push([r.t[p].toPrecision(10)].concat(chs.map((c, j) => { const v = r.v[c][p] * k[j]; return v === v ? Number(v.toPrecision(7)) : ''; })).join(','));
    }
    download(`scope-history-${stamp()}.csv`, new Blob([rows.join('\n')], { type: 'text/csv' }));
  }
  function screenshot() {
    const head = 26, cv = document.createElement('canvas');
    cv.width = Math.round(W * DPR); cv.height = Math.round((H + head) * DPR);
    const g = cv.getContext('2d');
    g.fillStyle = SC.bg; g.fillRect(0, 0, cv.width, cv.height);
    g.drawImage(cvG, 0, head * DPR); g.drawImage(cvT, 0, head * DPR); g.drawImage(cvO, 0, head * DPR);
    g.setTransform(DPR, 0, 0, DPR, 0, 0);
    g.font = '12px ui-monospace, Consolas, monospace'; g.fillStyle = SC.text; g.textBaseline = 'middle';
    const chs = visibleTraces().map(id => `${id} ${fmtU(divOf(id), unitOf(id), 3, true)}/div`).join('  ');
    g.fillText(`${fmt(S.tdiv, 's', 3, true)}/div  ${chs}  ${$('sbSa').textContent}  ${new Date().toLocaleString()}`, 8, head / 2);
    cv.toBlob(b => download(`scope-${stamp()}.png`, b), 'image/png');
  }
  function loadFile(file) {
    const rd = new FileReader();
    rd.onload = () => {
      disconnect();
      resetData(); newParser();
      RT.proto = null;
      const text = String(rd.result);
      for (const line of text.split(/\r?\n/)) onLine(line);
      if (!RT.ring.count) { toast('No numeric rows found in that file.', true); return; }
      const r = RT.ring, span = r.latestT() - r.oldestT();
      S.tdiv = Math.max(TDIV_RT, Math.min(TDIV[TDIV.length - 1], DSP.ceil125(span / 10)));
      S.hpos = 5 * S.tdiv;
      RT.running = false; RT.frozen = { ref: r.oldestT() };
      refreshRunUi(); updateConn(); changed(false);
      toast(`Loaded ${r.count} samples (${fmt(span, 's', 3)}).`);
    };
    rd.readAsText(file);
  }

  // ================================================================ panel controls
  const STEPPERS = [], SEGS = [];
  function stepper(id, get, step, show) {
    const el = $(id);
    el.innerHTML = '<button type="button" aria-label="decrease">−</button><output></output><button type="button" aria-label="increase">+</button>';
    const [bm, out, bp] = el.children;
    let rep = 0;
    const hold = dir => { step(dir); refreshSteppers(); clearInterval(rep); let n = 0; rep = setInterval(() => { if (++n > 3) { step(dir); refreshSteppers(); } }, 110); };
    const stop = () => clearInterval(rep);
    bm.addEventListener('pointerdown', () => hold(-1)); bp.addEventListener('pointerdown', () => hold(1));
    for (const b of [bm, bp]) { b.addEventListener('pointerup', stop); b.addEventListener('pointerleave', stop); b.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); step(b === bp ? 1 : -1); refreshSteppers(); } }); }
    out.addEventListener('wheel', e => { e.preventDefault(); step(e.deltaY < 0 ? 1 : -1); refreshSteppers(); }, { passive: false });
    STEPPERS.push({ out, get, show });
  }
  function refreshSteppers() { for (const s of STEPPERS) s.out.textContent = s.show(s.get()); }
  function seg(id, get, set) {
    const el = $(id);
    const tips = el.dataset.tips ? el.dataset.tips.split('|') : [];
    el.innerHTML = el.dataset.opts.split(',').map((o, i) => { const [v, l] = o.split(':'); return `<button type="button" data-v="${v}"${tips[i] ? ` title="${tips[i]}"` : ''}>${l}</button>`; }).join('');
    el.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { set(b.dataset.v); refreshPanel(); } });
    SEGS.push({ el, get });
  }
  const selInfo = () => idInfo(S.sel);
  const selObj = () => { const x = selInfo(); return x.kind === 'ch' ? S.ch[x.i] : S.math[x.i]; };

  // ================================================================ theme, tabs, panel width
  function applyTheme() {
    const root = document.documentElement;
    root.dataset.body = S.ui.body; root.dataset.screen = S.ui.screen;
    const cs = getComputedStyle(root), v = (n, d) => cs.getPropertyValue(n).trim() || d;
    for (let i = 0; i < 4; i++) { CH_COL[i] = v('--ch' + (i + 1), CH_COL[i]); M_COL[i] = v('--m' + (i + 1), M_COL[i]); }
    Object.assign(SC, {
      bg: v('--s-bg', SC.bg), text: v('--s-text', SC.text), grid: v('--c-grid', SC.grid), grid2: v('--c-grid2', SC.grid2), axis: v('--c-axis', SC.axis),
      sep: v('--c-sep', SC.sep), label: v('--c-label', SC.label), label2: v('--c-label2', SC.label2), msg: v('--c-msg', SC.msg), fg: v('--c-fg', SC.fg),
      cross: v('--c-cross', SC.cross), xy: v('--c-xy', SC.xy)
    });
    RT.gridKey = ''; RT.clearTraces = true; markDirty(); showPanes();
  }
  function showPanes() {
    for (const el of document.querySelectorAll('.pane')) el.hidden = el.dataset.tab !== S.ui.tab;
    for (const b of $('tabBar').children) { const on = b.dataset.tab === S.ui.tab; b.classList.toggle('sel', on); b.setAttribute('aria-selected', on); }
  }
  function showTab(k) { S.ui.tab = k; save(); showPanes(); fitLog(); }
  // The log uses the free height under it (Data tab): its max-height is the space down to the bottom of the panel.
  let fitLogRaf = 0;
  function fitLog() {
    cancelAnimationFrame(fitLogRaf);
    fitLogRaf = requestAnimationFrame(() => {
      const lg = $('log'), pn = $('panel'); if (!lg || !pn || lg.offsetParent === null) return;
      const room = pn.getBoundingClientRect().bottom - lg.getBoundingClientRect().top - 36;   // panel padding (24) + the group padding below the log
      lg.style.maxHeight = Math.max(120, Math.floor(room)) + 'px';
    });
  }
  const PANEL_W0 = 360;
  function setPanelW(w) {
    const max = Math.max(320, Math.round(window.innerWidth * 0.72));
    S.ui.panelW = Math.round(Math.max(300, Math.min(max, w)));
    document.documentElement.style.setProperty('--panelW', S.ui.panelW + 'px');
  }

  function bind() {
    // top bar
    $('srcSel').addEventListener('change', async e => { await disconnect(); S.src = e.target.value; resetData(); save(); updateConn(); refreshPanel(); if (S.src === 'demo') connectDemo(); });
    $('baudSel').addEventListener('change', e => { S.baud = +e.target.value; save(); if (RT.conn && RT.conn.kind === 'serial') toast('Reconnect to use the new baud rate.'); });
    $('btnConnect').addEventListener('click', connect);
    $('btnReset').addEventListener('click', resetBoard);
    $('fileIn').addEventListener('change', e => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; });
    // run row
    $('btnRun').addEventListener('click', () => setRunning(!RT.running));
    $('btnSingle').addEventListener('click', () => setRunning(true, true));
    $('btnAuto').addEventListener('click', autoset);
    $('btnForce').addEventListener('click', force);
    // horizontal
    const showT = v => fmt(v, 's', 3, true) + '/div';
    const stepH = d => { S.hpos = Math.round((S.hpos + d * S.tdiv / 5) / (S.tdiv / 5)) * (S.tdiv / 5); clampH(); changed(true); };
    const showH = v => fmt(Math.abs(v) < 1e-15 ? 0 : v, 's', 3);
    stepper('stTdiv', () => S.tdiv, d => stepTdiv(d), showT);
    stepper('stHpos', () => S.hpos, stepH, showH);
    $('btnHzero').addEventListener('click', () => { S.hpos = 0; changed(true); });
    $('selRoll').addEventListener('change', e => { S.rollAt = +e.target.value; changed(true); });
    seg('segHmode', () => S.hmode, v => {
      S.hmode = v; RT.clearTraces = true;
      if (v === 'roll' && S.tdiv < ROLL_MIN - 1e-12) { S.tdiv = ROLL_MIN; toast('Roll needs ≥ 50 ms/div: set to 50 ms/div.'); }
      changed(true);
    });
    // trigger
    seg('segTrigMode', () => S.trig.mode, v => { S.trig.mode = v; changed(true); });
    seg('segEdge', () => S.trig.edge, v => { S.trig.edge = v; RT.tscan = null; changed(true); });
    $('selTrigSrc').addEventListener('change', e => { S.trig.src = +e.target.value; RT.tscan = null; changed(true); });
    const stepL = d => { S.trig.level = Number((S.trig.level + d * S.ch[S.trig.src].vdiv / 10).toPrecision(6)); RT.tscan = null; changed(true); };
    const showL = v => fmtU(v, S.ch[S.trig.src].unit || 'V', 3);
    stepper('stLevel', () => S.trig.level, stepL, showL);
    $('btnLvl50').addEventListener('click', () => {
      const P = RT.P, a = P && P.ch[S.trig.src];
      if (!a) { toast('No data on the trigger channel.'); return; }
      const m = DSP.measure(P.t, a, P.i0, P.i1);
      if (isFinite(m.max)) { S.trig.level = Number(((m.max + m.min) / 2).toPrecision(4)); RT.tscan = null; changed(true); }
    });
    $('chkNoise').addEventListener('change', e => { S.trig.noise = e.target.checked; RT.tscan = null; changed(true); });
    $('selHoldoff').addEventListener('change', e => { S.trig.holdoff = +e.target.value; RT.tscan = null; changed(false); });
    // channels
    $('chTabs').innerHTML = IDS.map(id => `<button type="button" data-id="${id}">${id}</button>`).join('');
    $('chTabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { S.sel = b.dataset.id; changed(false); } });
    $('chanBar').addEventListener('click', e => { const c = e.target.closest('.chip'); if (c) { S.sel = c.dataset.id; showTab('s'); $('secV').scrollIntoView({ block: 'nearest' }); changed(false); } });
    $('chanBar').addEventListener('dblclick', e => { const c = e.target.closest('.chip'); if (c) { S.sel = c.dataset.id; selObj().on = !selObj().on; changed(true); } });
    $('chOn').addEventListener('change', e => { selObj().on = e.target.checked; RT.clearTraces = true; changed(true); });
    $('chLabel').addEventListener('input', e => { if (selInfo().kind === 'ch') { selObj().label = e.target.value; changed(false); } });
    $('chPin').innerHTML = ADC_PINS.map(p => `<option value="${p}">GPIO${p}${p === 36 ? ' (VP)' : p === 39 ? ' (VN)' : ''}</option>`).join('');
    $('chPin').addEventListener('change', e => { selObj().pin = +e.target.value; changed(true); });
    $('mExpr').addEventListener('input', e => { selObj().expr = e.target.value; changed(false); });
    $('mExpr').addEventListener('change', () => { const m = selObj(); if (m.expr.trim() && !m.on) { m.on = true; changed(false); } });
    $('mUnit').addEventListener('input', e => { selObj().unit = e.target.value; changed(false); });
    $('btnMauto').addEventListener('click', () => {
      const x = selInfo(), P = RT.P, a = P && P.m[x.i];
      if (!a) { toast('This math channel has no data yet.'); return; }
      const m = DSP.measure(P.t, a, P.i0, P.i1);
      if (!isFinite(m.pp)) return;
      S.math[x.i].div = DSP.ceil125(Math.max(m.pp, Math.abs(m.max) * 1e-3, 1e-12) / 6);
      S.math[x.i].pos = -((m.max + m.min) / 2) / S.math[x.i].div;
      S.math[x.i].on = true; changed(false);
    });
    const stepP = d => { setPos(S.sel, posOf(S.sel) + d * 0.2); changed(false); };
    const showV = v => fmtU(v, unitOf(S.sel), 3, true) + '/div';
    stepper('stVdiv', () => divOf(S.sel), d => stepDiv(S.sel, d), showV);
    stepper('stPos', () => posOf(S.sel), stepP, v => `${fmtU(v * divOf(S.sel), unitOf(S.sel), 3)} (${Math.abs(v) < 100 ? v.toFixed(1) : Math.round(v)} div)`);
    $('btnPos0').addEventListener('click', () => { setPos(S.sel, 0); changed(false); });
    seg('segCoupling', () => (selInfo().kind === 'ch' ? selObj().coupling : ''), v => { selObj().coupling = v; changed(false); });
    $('chInv').addEventListener('change', e => { selObj().inv = e.target.checked; RT.tscan = null; changed(true); });
    $('selProbe').addEventListener('change', e => {
      const v = e.target.value, c = selObj();
      if (v === 'custom') { $('inProbe').hidden = false; $('inProbe').value = c.probe; $('inProbe').focus(); return; }
      c.probe = +v; RT.tscan = null; changed(true);
    });
    $('inProbe').addEventListener('change', e => { const v = +e.target.value; if (v > 0) { selObj().probe = v; RT.tscan = null; changed(true); } });
    $('selBw').addEventListener('change', e => { selObj().bw = +e.target.value; changed(false); });
    $('chUnit').addEventListener('input', e => { selObj().unit = e.target.value || 'V'; changed(false); });
    $('mConsts').addEventListener('input', e => { S.consts = e.target.value; changed(false); });
    $('inDwin').addEventListener('change', e => { S.dwin = Math.max(1, Math.min(64, +e.target.value | 0)); changed(false); });
    // measure
    const srcOpts = IDS.map(id => `<option>${id}</option>`).join('');
    for (const id of ['selMSrc', 'selCurSrc', 'selFftSrc', 'selXYx', 'selXYy']) $(id).innerHTML = srcOpts;
    $('btnMAdd').addEventListener('click', () => { if (S.meas.length >= 12) { toast('12 measurements maximum.'); return; } S.meas.push({ src: $('selMSrc').value, type: $('selMType').value }); changed(false); });
    $('measList').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { S.meas.splice(+b.dataset.i, 1); changed(false); } });
    $('chkStats').addEventListener('change', e => { S.stats = e.target.checked; RT.stats = {}; changed(false); });
    $('btnStatsReset').addEventListener('click', () => { RT.stats = {}; RT.readoutNow = true; markDirty(); });
    $('btnCopyLog').addEventListener('click', () => {
      const txt = RT.logLines.join('\n');
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(() => toast('Log copied.'), () => toast('Could not copy: select the log text instead.', true));
    });
    $('selReadout').addEventListener('change', e => { S.readout = +e.target.value; changed(false); });
    $('chkPeaks').addEventListener('change', e => { S.peaks = e.target.checked; changed(false); });
    // cursors
    seg('segCur', () => S.cur.mode, v => { S.cur.mode = v; changed(false); });
    $('selCurSrc').addEventListener('change', e => { S.cur.src = e.target.value; S.cur.va = S.cur.vb = null; changed(false); });
    $('btnCurReset').addEventListener('click', () => { S.cur.a = S.cur.b = S.cur.va = S.cur.vb = null; changed(false); });
    // display
    seg('segLayout', () => S.disp.layout, v => { S.disp.layout = v; RT.clearTraces = true; changed(false); });
    // ADC calibration (two-point)
    $('btnCalApply').addEventListener('click', () => {
      const n = id => parseFloat($(id).value);
      let sL = n('calSL'), mL = n('calML'), sH = n('calSH'), mH = n('calMH');
      if (![sL, mL, sH, mH].every(isFinite) || Math.abs(mH - mL) < 500) { toast('Enter 4 values in mV, points at least 0.5 V apart.', true); return; }
      // the readings were taken with the current correction applied: convert them back to raw readings first
      sL = sL * CAL.gain + CAL.off; sH = sH * CAL.gain + CAL.off;
      const gain = (sH - sL) / (mH - mL), off = sL - gain * mL;
      if (!(gain > 0.8 && gain < 1.25) || Math.abs(off) > 300) { toast(`Not plausible: gain ${gain.toFixed(4)}, offset ${off.toFixed(1)} mV. Check the numbers.`, true); return; }
      CAL = { off: +off.toFixed(2), gain: +gain.toFixed(5), pts: { sL: n('calSL'), mL, sH: n('calSH'), mH }, t: (d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)(new Date()) };   // local date
      saveCal(); applyCal(); fillCalFields();
      toast(`Calibration applied: gain ${CAL.gain}, offset ${CAL.off} mV.`);
    });
    $('btnCalClear').addEventListener('click', () => {
      CAL = { off: 0, gain: 1 }; saveCal(); applyCal();
      for (const id of ['calSL', 'calML', 'calSH', 'calMH']) $(id).value = '';
      toast('Calibration cleared.');
    });
    $('selXYx').addEventListener('change', e => { S.disp.xy[0] = e.target.value; changed(false); });
    $('selXYy').addEventListener('change', e => { S.disp.xy[1] = e.target.value; changed(false); });
    seg('segDraw', () => S.disp.draw, v => { S.disp.draw = v; RT.clearTraces = true; changed(false); });
    $('selWidth').addEventListener('change', e => { S.disp.width = +e.target.value; changed(false); });
    seg('segPersist', () => S.disp.persist, v => { S.disp.persist = v; if (v === 'off') S.disp.grade = 'off'; RT.clearTraces = true; changed(false); });
    // colour grade counts captures over the persistence time, so it needs persistence: picking a grade with
    // Persistence Off switches it to ∞, and Persistence Off switches the grade off (both visible on the buttons)
    seg('segGrade', () => S.disp.grade, v => { S.disp.grade = v; if (v !== 'off' && S.disp.persist === 'off') S.disp.persist = 'inf'; RT.clearTraces = true; changed(false); });
    seg('segGrid', () => S.disp.grid, v => { S.disp.grid = v; changed(false); });
    $('chkLabels').addEventListener('change', e => { S.disp.labels = e.target.checked; changed(false); });
    $('chkFft').addEventListener('change', e => { S.fft.on = e.target.checked; RT.clearTraces = true; changed(false); });
    $('selFftSrc').addEventListener('change', e => { S.fft.src = e.target.value; changed(false); });
    stepper('stFftTop', () => S.fft.top, d => { S.fft.top = Math.max(-200, Math.min(100, S.fft.top + d * S.fft.dbdiv)); changed(false); }, v => `${v} dBV`);
    $('selFftDb').addEventListener('change', e => { S.fft.dbdiv = +e.target.value; changed(false); });
    $('selFftSpan').addEventListener('change', e => { S.fft.span = +e.target.value; changed(false); });
    // acquire
    seg('segAcq', () => S.acq.mode, v => { S.acq.mode = v; RT.avgN = 0; if (clampTdiv()) { RT.clearTraces = true; clampH(); } changed(true); });
    $('selAvg').addEventListener('change', e => { S.acq.avg = +e.target.value; changed(false); });
    $('selMem').addEventListener('change', e => { S.acq.mem = e.target.value; changed(true); });
    $('selEng').addEventListener('change', e => { S.acq.eng = e.target.value; RT.cfgEcho = null; RT.avgN = 0; clampTdiv(); RT.clearTraces = true; changed(true); updateConn(); });
    // generator
    $('genPin').innerHTML = GEN_PINS.map(p => `<option value="${p}">GPIO${p}</option>`).join('');
    $('genPin').addEventListener('change', e => { S.gen.pin = +e.target.value; changed(false); genSync(); });
    seg('segGen', () => S.gen.mode, v => { S.gen.mode = v; changed(false); genSync(); });
    $('inGenF').addEventListener('change', e => {
      const v = +e.target.value;
      if (S.gen.mode === 'sine') { S.gen.fs = DSP.sineSnap(v > 0 ? v : S.gen.fs).f; e.target.value = S.gen.fs; changed(false); genSync(); refreshPanel(); return; }   // jumps to the nearest step
      if (v > 0) { S.gen.f = Math.max(0.01, Math.min(1e6, v)); changed(false); genSync(); }
    });
    $('genAmp').addEventListener('change', e => { S.gen.a = +e.target.value; changed(false); genSync(); });
    $('inGenD').addEventListener('change', e => { const v = +e.target.value; S.gen.d = Math.max(0, Math.min(100, isFinite(v) ? v : 50)); changed(false); genSync(); });
    // data
    $('btnCsvScreen').addEventListener('click', csvScreen);
    $('btnCsvAll').addEventListener('click', csvAll);
    $('btnPng').addEventListener('click', screenshot);
    $('btnLoad').addEventListener('click', () => $('fileIn').click());
    $('btnClear').addEventListener('click', () => { RT.ring.clear(); RT.block = null; RT.etsView = null; RT.tscan = null; RT.shownTrig = null; RT.frozen = null; RT.stats = {}; RT.clearTraces = true; markDirty(); });
    $('selTUnit').addEventListener('change', e => {
      const oldU = S.text.tunit !== 'auto' ? +S.text.tunit : (RT.text.tu || 1e-3);
      S.text.tunit = e.target.value;
      const newU = S.text.tunit !== 'auto' ? +S.text.tunit : (RT.text.tu || 1e-3);
      if (RT.proto !== 'dso' && oldU !== newU) {           // rescale stored times so the change applies to old data too
        const r = RT.ring, f = newU / oldU;
        for (let i = 0; i < r.count; i++) r.t[r.phys(i)] *= f;
        RT.text.lastT *= f; RT.tscan = null; if (RT.frozen) RT.frozen.ref *= f; if (RT.shownTrig !== null) RT.shownTrig *= f;
      }
      changed(false);
    });
    $('selVUnit').addEventListener('change', e => { S.text.vunit = e.target.value; RT.tscan = null; changed(false); });
    $('btnResetSettings').addEventListener('click', () => {
      try { localStorage.removeItem(LS_KEY); } catch (e) { /* ignore */ }
      // Keep what belongs to the connection, and keep the generator OFF: a settings reset must never
      // switch an output on (the default generator setting is off, but be explicit).
      const keep = { src: S.src, baud: S.baud, ui: S.ui };
      S = merge(DEF, null); S.src = keep.src; S.baud = keep.baud; S.ui = keep.ui;
      if (RT.conn && RT.conn.kind === 'demo') S.gen.mode = 'pwm';    // virtual circuit only
      RT.clearTraces = true; RT.lastCfg = ''; changed(true); genSync(); updateConn();
      toast('Settings reset (connection, theme and calibration kept; generator off).');
    });
    window.addEventListener('beforeunload', () => { disconnect(); });
    // tabs, theme, panel width
    $('tabBar').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) showTab(b.dataset.tab); });
    $('selBody').addEventListener('change', e => { S.ui.body = e.target.value; save(); applyTheme(); refreshPanel(); });
    $('selScreen').addEventListener('change', e => { S.ui.screen = e.target.value; save(); applyTheme(); refreshPanel(); });
    const sp = $('splitter');
    sp.addEventListener('pointerdown', e => { sp.setPointerCapture(e.pointerId); sp.classList.add('drag'); e.preventDefault(); });
    sp.addEventListener('pointermove', e => { if (sp.classList.contains('drag')) setPanelW(document.querySelector('main').getBoundingClientRect().right - e.clientX - 3); });
    const spEnd = () => { if (sp.classList.contains('drag')) { sp.classList.remove('drag'); save(); } };
    sp.addEventListener('pointerup', spEnd); sp.addEventListener('pointercancel', spEnd);
    sp.addEventListener('dblclick', () => { setPanelW(PANEL_W0); save(); });
    window.addEventListener('resize', () => { setPanelW(S.ui.panelW); fitLog(); });
    if (window.ResizeObserver) new ResizeObserver(fitLog).observe($('panel'));    // panel width changes re-flow the groups above the log
  }
  function applyCal() {
    RT.conv = makeConv(RT.lut); RT.lastCfg = ''; RT.block = null; RT.avgN = 0; RT.stats = {};
    RT.ring.clear(); RT.tscan = null; refreshCalInfo(); dsoSync(true); markDirty();
  }
  function refreshCalInfo() {
    const el = $('calInfo'); if (!el) return;
    const on = calActive();
    el.textContent = on ? `on · gain ${CAL.gain.toFixed(5)} · offset ${CAL.off >= 0 ? '+' : ''}${CAL.off.toFixed(1)} mV` : 'off';
    el.title = on ? 'Corrects ESP32-DSO readings: true = (reading − offset) / gain' : 'Raw readings (factory eFuse calibration only)';
    $('calWhen').textContent = on && CAL.t ? 'set ' + CAL.t : '';
    $('sbCal').classList.toggle('hidden', !on);
  }
  function fillCalFields() {           // show the points the active calibration was made from
    const p = CAL.pts; if (!p) return;
    const put = (id, v) => { if (isFinite(v) && document.activeElement !== $(id)) $(id).value = String(v); };
    put('calSL', p.sL); put('calML', p.mL); put('calSH', p.sH); put('calMH', p.mH);
  }
  function refreshGenInfo() {
    const el = $('genInfo'); if (!el) return;
    const base = '0/3.3 V output: use ≥ 330 Ω in series.';
    if (RT.proto !== 'dso') { el.textContent = (S.src === 'demo' ? '' : 'Needs ESP32-DSO firmware. ') + base; return; }
    const g = S.gen;
    let st = g.mode === 'off' ? 'Off (pin high-Z).' : g.mode === 'high' ? `GPIO${g.pin} = 3.3 V.` : g.mode === 'low' ? `GPIO${g.pin} = 0 V.` : '';
    if (g.mode === 'sine') {
      if (!verAtLeast(RT.hello && RT.hello.ver, '1.5.0')) st = 'Sine needs firmware 1.5.0 or newer (the output stays off).';
      else if (g.pin !== 25 && g.pin !== 26) st = 'Sine only comes out of GPIO25 or GPIO26 (the DAC pins).';
      else { const sn = DSP.sineSnap(g.fs); st = `GPIO${g.pin}: sine, about ${fmt(sn.f, 'Hz', 6, true)} (step ${sn.k} × ${DSP.SINE_STEP} Hz), centred near 1.62 V. The field jumps to the nearest whole step; ↑ ↓ move one step. The steps are accurate to only about ±5 % and drift: read the real frequency from the scope.`; }
    }
    if (g.mode === 'pwm') {
      const soft = g.f < 100 && RT.hello && verAtLeast(RT.hello.ver, '1.3.2');   // firmware 1.3.2+: software timer below 100 Hz
      const fr = (soft || g.f < 1) ? g.f : Math.round(g.f);   // the LEDC hardware takes whole hertz
      st = `GPIO${g.pin}: ${fmt(fr, 'Hz', 6, true)}, ${g.d} %`;
      if (fr !== g.f) st += ' (whole Hz)';
      if (soft || g.f < 1) st += ' (software timer)';
      if (g.d <= 0 || g.d >= 100) st += ' (constant level)';
      else if (RT.genActual) st += `, actual ${fmt(RT.genActual, 'Hz', 6, true)}`;
      st += '.';
    }
    el.textContent = st + ' ' + base;
  }
  function refreshAcqInfo() {
    const el = $('acqInfo'); if (!el) return;
    if (RT.proto === 'dso' && RT.hello) {
      const p = plan(), h = RT.hello;
      const e = RT.cfgEcho && RT.cfgEcho.eng === p.eng ? RT.cfgEcho : null;
      const avg = e && e.D > 1 && S.acq.mode !== 'normal' ? e.D : (p.eng === 'cpu' ? p.os : 1);
      if (p.ets) {
        const x = RT.etsInfo;
        el.textContent = `ETS · ${p.nch} ch · real ${fmt(p.rate, 'Sa/s', 3)} · ${p.pts} pts` + (x && RT.block && RT.block.ets ?
          ` · period ${fmt(x.T, 's', 5)} (${fmt(1 / x.T, 'Hz', 6)}, ${Math.round(x.nPer)} in the record) · ${x.B} points per period, ${fmt(x.dtE, 's', 3)} apart` + (x.lock && x.onPlaces ? ` (locked: ${x.lock.p}/${x.lock.q})` : '') + ` · spread ${fmt(x.sw, 'V', 2)}` + (x.tracked ? ` · follows the source's drift (${Math.round(x.drift)} ppm over the record)` : '')
          : (RT.ets && RT.ets.why ? ' · ' + ETS_WHY[RT.ets.why][0] : ' · waiting for a record'));
        return;
      }
      el.textContent = `${p.roll ? 'Roll' : 'Block'} · ${p.nch} ch · ${fmt(p.rate, 'Sa/s', 3)}${p.roll ? '' : ' · ' + p.pts + ' pts'}${avg > 1 ? ' · ×' + avg + (S.acq.mode === 'peak' ? ' per pt' : ' avg/pt') : ''}` +
        ` · max ${fmt(p.maxRate, 'Sa/s', 3)}` + (p.eng === 'dma' && e && e.F ? ` · ADC ${fmt(e.F, 'Sa/s', 3)}` : '') + ` · mem ${h.mem}` +
        (p.roll && S.acq.mode === 'peak' ? ' · roll: Peak → Normal' : '') +
        (p.roll && S.acq.mode === 'avg' ? ' · roll: no averaging' : '') +
        (S.acq.mode === 'ets' ? (p.roll ? ' · roll: ETS off' : !useDma() ? ' · ETS needs ADC = DMA (Normal used)' : '') : '');
    } else if (RT.proto === 'text') el.textContent = 'Text stream: rate set by the sketch; modes need ESP32-DSO firmware.';
    else el.textContent = '';
  }
  function refreshPanel() {
    $('srcSel').value = S.src;
    $('baudSel').value = String(S.baud);
    $('selRoll').value = String(S.rollAt);
    refreshCalInfo();
    const roll = rollActive();
    $('trigRollNote').classList.toggle('hidden', !roll);
    $('secTbody').classList.toggle('dimmed', roll);
    $('stHpos').classList.toggle('dimmed', RT.running && roll);
    $('autoRollRow').classList.toggle('dimmed', S.hmode === 'roll');
    $('selTrigSrc').value = String(S.trig.src);
    $('chkNoise').checked = S.trig.noise;
    $('selHoldoff').value = String(S.trig.holdoff);
    // channel tabs & form
    $('selBody').value = S.ui.body; $('selScreen').value = S.ui.screen;
    for (const b of $('chTabs').children) {
      const id = b.dataset.id, x = idInfo(id);
      b.style.borderBottomColor = colorOf(id);
      b.classList.toggle('sel', id === S.sel);
      b.classList.toggle('offc', !(x.kind === 'ch' ? S.ch[x.i].on : S.math[x.i].on));
    }
    const x = selInfo(), o = selObj(), isCh = x.kind === 'ch';
    $('chName').textContent = S.sel; $('chName').style.background = colorOf(S.sel); $('chName').style.color = inkOf(colorOf(S.sel));
    $('chOn').checked = o.on;
    for (const el of document.querySelectorAll('.onlyCh')) el.classList.toggle('hidden', !isCh);
    for (const el of document.querySelectorAll('.onlyM')) el.classList.toggle('hidden', isCh);
    $('chLabel').classList.toggle('hidden', !isCh);
    $('divLbl').textContent = isCh ? 'Volts/div' : 'Scale/div';
    if (isCh) {
      if (document.activeElement !== $('chLabel')) $('chLabel').value = o.label;
      $('chPin').value = String(o.pin);
      $('chPin').disabled = RT.proto === 'text';
      $('chPinNote').textContent = RT.proto === 'text' ? `= value column ${x.i + 1} of the text stream` : (RT.proto === 'dso' ? '' : 'used by ESP32-DSO firmware');
      $('chInv').checked = o.inv;
      const std = ['1', '2', '5.7', '10', '11'].includes(String(o.probe));
      $('selProbe').value = std ? String(o.probe) : 'custom';
      $('inProbe').hidden = std; if (!std && document.activeElement !== $('inProbe')) $('inProbe').value = o.probe;
      $('selBw').value = String(o.bw);
      if (document.activeElement !== $('chUnit')) $('chUnit').value = o.unit;
    } else {
      if (document.activeElement !== $('mExpr')) $('mExpr').value = o.expr;
      if (document.activeElement !== $('mUnit')) $('mUnit').value = o.unit;
      if (document.activeElement !== $('mConsts')) $('mConsts').value = S.consts;
      $('inDwin').value = S.dwin;
    }
    // measure list
    $('measList').innerHTML = S.meas.map((m, i) => `<span><b class="cbadge" style="background:${colorOf(m.src)};color:${inkOf(colorOf(m.src))}">${m.src}</b> ${$('selMType').querySelector(`option[value="${m.type}"]`).textContent}<button type="button" data-i="${i}" aria-label="remove">×</button></span>`).join('');
    $('chkStats').checked = S.stats; $('chkPeaks').checked = S.peaks; $('selReadout').value = String(S.readout);
    $('selCurSrc').value = S.cur.src;
    $('selXYx').value = S.disp.xy[0]; $('selXYy').value = S.disp.xy[1];
    $('xyRow').classList.toggle('hidden', layoutEff() !== 'xy');
    $('selWidth').value = String(S.disp.width);
    $('chkLabels').checked = S.disp.labels;
    $('chkFft').checked = S.fft.on; $('selFftSrc').value = S.fft.src; $('selFftDb').value = String(S.fft.dbdiv); $('selFftSpan').value = String(S.fft.span);
    for (const el of document.querySelectorAll('.fftRow')) el.classList.toggle('hidden', !S.fft.on);
    $('selAvg').value = String(S.acq.avg); $('selMem').value = String(S.acq.mem);
    const hasDma = !!(RT.hello && RT.hello.dma && RT.hello.dma.max);
    $('selEng').value = S.acq.eng; $('selEng').disabled = !hasDma;
    $('selEng').title = hasDma ? '' : (RT.hello && RT.hello.dma ? 'DMA failed its start-up test on this board (see log)' : 'Needs ESP32-DSO 1.4.0+ on Arduino core 3.x');
    $('genPin').value = String(S.gen.pin); refreshGenInfo();
    const sine = S.gen.mode === 'sine';
    $('inGenF').step = sine ? String(DSP.SINE_STEP) : 'any';                     // sine: the spinner and ↑ ↓ move one whole step
    $('inGenF').min = sine ? String(DSP.SINE_STEP) : '0.01'; $('inGenF').max = sine ? String(DSP.sineSnap(1e9).f) : '1000000';
    if (document.activeElement !== $('inGenF')) $('inGenF').value = sine ? DSP.sineSnap(S.gen.fs).f : S.gen.f;
    if (document.activeElement !== $('inGenD')) $('inGenD').value = S.gen.d;
    $('genAmp').value = String(S.gen.a === undefined ? 6 : S.gen.a);
    $('rowGenD').hidden = S.gen.mode === 'sine'; $('rowGenA').hidden = S.gen.mode !== 'sine';
    const genOk = RT.proto === 'dso' || S.src === 'demo';
    $('secG').classList.toggle('dimmed', !genOk);
    $('selTUnit').value = S.text.tunit; $('selVUnit').value = S.text.vunit;
    for (const s of SEGS) for (const b of s.el.children) b.classList.toggle('on', b.dataset.v === s.get());
    refreshSteppers(); refreshRunUi(); refreshAcqInfo(); fitLog();
  }

  // ================================================================ start
  setPanelW(S.ui.panelW);
  applyTheme();
  bind();
  fillCalFields();
  $('hint').hidden = S.hintSeen;
  setTimeout(() => { $('hint').hidden = true; }, 25000);
  refreshPanel();
  updateConn();
  resize();
  if (S.src === 'demo') connectDemo();
  requestAnimationFrame(frame);
  // console/debug hooks (also used by the automated tests)
  // test hook (self-test, tools/remote). S is a getter: "Reset all settings" replaces the settings object.
  window.__scope = { get S() { return S; }, RT, DSP, feed: u8 => { if (!RT.parser) newParser(); RT.parser.push(u8); }, reset: () => { resetData(); newParser(); } };
})();
