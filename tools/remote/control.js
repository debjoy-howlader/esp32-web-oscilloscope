/* ESP32 Web Oscilloscope remote harness — read side of the control interface (window.SRC).
 * Injected before the app loads. Everything here only READS the app (window.__scope = { S, RT, DSP } and the
 * DOM); controls are operated by remote.py with real mouse and keyboard input, as a user would.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const sc = () => window.__scope || null;
  const txt = id => { const e = $(id); return e ? e.textContent.trim() : null; };
  const visible = el => !!el && !el.hidden && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) &&
    getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden]');
  const num = v => (typeof v === 'number' && !isFinite(v)) ? String(v) : v;   // NaN / Infinity survive JSON as strings
  const clean = o => JSON.parse(JSON.stringify(o, (k, v) => num(v)));

  const STEPPER_GET = {
    stTdiv: S => S.tdiv, stHpos: S => S.hpos, stLevel: S => S.trig.level, stFftTop: S => S.fft.top,
    stVdiv: S => { const o = selObj(S); return o.vdiv !== undefined ? o.vdiv : o.div; },
    stPos: S => selObj(S).pos
  };
  function selObj(S) { const id = S.sel; return id[0] === 'C' ? S.ch[+id[2] - 1] : S.math[+id[1] - 1]; }

  function rect(el) { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }

  const SRC = {
    ready() { const s = sc(); return !!(s && s.S && s.RT); },

    // ---------------------------------------------------------------- what a control is and where it lives
    locate(id) {
      const el = $(id);
      if (!el) return { exists: false };
      const pane = el.closest('.pane');
      return {
        exists: true, tag: el.tagName.toLowerCase(), type: el.type || null,
        cls: el.className || '', tab: pane ? pane.dataset.tab : null,
        paneShown: pane ? !pane.hidden : true, visible: visible(el), disabled: !!el.disabled,
        chForm: !!el.closest('#chForm'), onlyCh: !!el.closest('.onlyCh'), onlyM: !!el.closest('.onlyM'),
        value: el.type === 'checkbox' ? el.checked : el.classList.contains('seg') ? SRC.segValue(id) :
          el.classList.contains('stp') ? SRC.stepperValue(id) : (el.value !== undefined ? el.value : null),
        shown: el.classList.contains('stp') ? SRC.stepperText(id) : undefined,
        text: el.textContent.trim().slice(0, 200), rect: rect(el)
      };
    },
    stepperValue(id) { const g = STEPPER_GET[id], s = sc(); return g && s ? g(s.S) : null; },
    stepperText(id) { const e = $(id); const o = e && e.querySelector('output'); return o ? o.textContent : null; },
    segValue(id) { const e = $(id); const b = e && e.querySelector('button.on'); return b ? b.dataset.v : null; },

    // inventory of every control in the page (id, kind, tab, value, options)
    controls() {
      const out = [];
      const add = (el, kind, extra) => {
        const pane = el.closest('.pane');
        out.push(Object.assign({ id: el.id, kind, tab: pane ? pane.dataset.tab : null, visible: visible(el) }, extra || {}));
      };
      for (const el of document.querySelectorAll('select[id]')) add(el, 'select', { value: el.value, options: [...el.options].map(o => o.value) });
      for (const el of document.querySelectorAll('input[id], textarea[id]')) {
        if (el.type === 'file') continue;
        add(el, el.type === 'checkbox' ? 'checkbox' : 'input', { value: el.type === 'checkbox' ? el.checked : el.value, type: el.type || 'text' });
      }
      for (const el of document.querySelectorAll('.seg[id]')) add(el, 'seg', { value: SRC.segValue(el.id), options: [...el.querySelectorAll('button')].map(b => b.dataset.v) });
      for (const el of document.querySelectorAll('.stp[id]')) add(el, 'stepper', { value: SRC.stepperValue(el.id), text: SRC.stepperText(el.id) });
      for (const el of document.querySelectorAll('button[id]')) add(el, 'button', { text: el.textContent.trim() });
      out.push({ id: 'tabBar', kind: 'tabs', options: [...document.querySelectorAll('#tabBar [data-tab]')].map(b => b.dataset.tab) });
      out.push({ id: 'chTabs', kind: 'tabs', options: [...document.querySelectorAll('#chTabs [data-id]')].map(b => b.dataset.id) });
      return out;
    },

    // ---------------------------------------------------------------- state and readouts
    settings() { const s = sc(); return s ? clean(s.S) : null; },
    state() {
      const s = sc(); if (!s) return null;
      const { S, RT } = s, b = RT.block;
      return clean({
        proto: RT.proto, hello: RT.hello ? { ver: RT.hello.ver, core: RT.hello.core, virtual: !!RT.hello.virtual, dma: RT.hello.dma && RT.hello.dma.max, cal: RT.hello.cal } : null,
        connected: !!RT.conn, connKind: RT.conn ? RT.conn.kind : null,
        running: RT.running, single: RT.single, trigState: RT.trigState, note: RT.note,
        fps: RT.fps, acqSeq: RT.acqSeq, cfgId: RT.cfgId, lastCfg: RT.lastCfg, slotCh: RT.slotCh,
        block: b ? { n: b.n, dt: b.dt, trigIdx: b.trigIdx, flags: b.flags, peak: !!b.peak, cfgId: b.cfgId } : null,
        rec: RT.rec ? { n: RT.rec.n, left: RT.rec.left, right: RT.rec.right, peak: !!RT.rec.peak } : null,
        sel: S.sel, src: S.src
      });
    },
    status() {
      const ids = ['sbRun', 'sbTrig', 'sbH', 'sbDelay', 'sbSa', 'sbPts', 'sbT', 'sbFps', 'connInfo', 'acqInfo', 'genInfo', 'calInfo', 'calWhen', 'mErr', 'chPinNote'];
      const o = {};
      for (const id of ids) o[id] = txt(id);
      const t = $('sbTrig'); o.sbTrigTitle = t ? t.title : null;
      o.sbCalShown = $('sbCal') ? !$('sbCal').classList.contains('hidden') : false;
      o.btnRun = txt('btnRun');
      o.toast = $('toast') && !$('toast').hidden ? txt('toast') : null;
      o.chanBar = [...document.querySelectorAll('#chanBar .chip')].map(c => c.textContent.trim());
      o.measBar = [...document.querySelectorAll('#measBar .mcell')].map(c => c.textContent.replace(/\s+/g, ' ').trim());
      return o;
    },
    meas() {
      const s = sc(); if (!s) return null;
      const { S, RT } = s, P = RT.P;
      return clean({
        acqSeq: RT.acqSeq,
        items: (P && P.meas ? P.meas : S.meas.map(it => ({ it, v: null }))).map(r => {
          const st = RT.stats[r.it.src + r.it.type];
          return { src: r.it.src, type: r.it.type, v: r.v, stats: st && st.n ? { n: st.n, mean: st.mean, sd: st.sd, min: st.min, max: st.max } : null };
        }),
        bar: [...document.querySelectorAll('#measBar .mcell')].map(c => c.textContent.replace(/\s+/g, ' ').trim())
      });
    },
    // every DSP.measure() value of one trace over the visible window (what the Measure menu can show)
    measureAll(id) {
      const s = sc(); if (!s) return null;
      const P = s.RT.P; if (!P) return null;
      const arr = id[0] === 'C' ? P.ch[+id[2] - 1] : P.m[+id[1] - 1];
      if (!arr) return null;
      return clean(s.DSP.measure(P.t, arr, P.i0, P.i1));
    },
    cursor() { const s = sc(); return s ? clean({ text: txt('curRead'), box: txt('curBox'), cur: s.S.cur }) : null; },
    log(n) { const s = sc(); return s && s.RT.logLines ? s.RT.logLines.slice(-(n || 40)) : []; },

    // displayed data: time and the channels / math traces of the current record (visible window by default)
    trace(opt) {
      opt = opt || {};
      const s = sc(); if (!s) return null;
      const P = s.RT.P; if (!P) return { none: true };
      const i0 = opt.all ? 0 : P.i0, i1 = opt.all ? P.n : P.i1, n = Math.max(0, i1 - i0);
      const step = Math.max(1, Math.ceil(n / (opt.max || 4000)));
      const pick = a => { if (!a) return null; const o = []; for (let i = i0; i < i1; i += step) o.push(a[i] === a[i] ? +a[i].toFixed(6) : null); return o; };
      const t = []; for (let i = i0; i < i1; i += step) t.push(+P.t[i].toPrecision(10));
      const want = opt.ids || ['CH1', 'CH2', 'CH3', 'CH4', 'M1', 'M2', 'M3', 'M4'];
      const tr = {};
      for (const id of want) {
        const a = id[0] === 'C' ? P.ch[+id[2] - 1] : P.m[+id[1] - 1];
        if (a) tr[id] = pick(a);
        if (id[0] === 'C' && P.lo[+id[2] - 1]) { tr[id + '_lo'] = pick(P.lo[+id[2] - 1]); tr[id + '_hi'] = pick(P.hi[+id[2] - 1]); }
      }
      return clean({ acqSeq: s.RT.acqSeq, n, step, left: P.rec.left, right: P.rec.right, t, traces: tr, clip: P.clip });
    },

    // ---------------------------------------------------------------- screen geometry (for real mouse drags)
    screenRect() { return rect($('cvOver')); },
    // page coordinates of time t (and value v of trace id) on the main pane
    toPage(t, v, id) {
      const s = sc(); if (!s) return null;
      const RT = s.RT, rec = RT.rec, r = rect($('cvOver'));
      const p = (RT.panes || []).find(q => q.kind === 'time' && (!id || q.traces.includes(id))) || (RT.panes || [])[0];
      if (!rec || !p) return null;
      const x = r.x + p.x + (t - rec.left) / (rec.right - rec.left) * p.w;
      let y = null;
      if (v !== undefined && v !== null && id) {
        const S = s.S, x2 = id[0] === 'C' ? S.ch[+id[2] - 1] : S.math[+id[1] - 1];
        const div = x2.vdiv !== undefined ? x2.vdiv : x2.div;
        y = r.y + p.y + p.h / 2 - (v / div + x2.pos) * p.h / 8;
      }
      return { x, y, pane: { x: r.x + p.x, y: r.y + p.y, w: p.w, h: p.h } };
    },
    // the draggable things on the screen (cursor lines, trigger marker, level marker, ground markers)
    hits() {
      const s = sc(); if (!s) return [];
      const r = rect($('cvOver'));
      return (s.RT.hit || []).map(h => clean({ type: h.type, w: h.w || null, id: h.id || null,
        x: r.x + (h.x0 + h.x1) / 2, y: h.y === null || h.y === undefined ? r.y + r.h / 2 : r.y + h.y }));
    }
  };
  window.SRC = SRC;
  // mark the automated window so it is not mistaken for an everyday browser window
  const mark = () => { if (!/^\[Automated test\]/.test(document.title)) document.title = '[Automated test] ' + document.title; };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mark); else mark();
})();
