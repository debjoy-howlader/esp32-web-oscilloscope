"""Stages E, F (F1, F2) and G (G1–G3) of verify.html, run through the remote harness on the test RC circuit.

    python3 suite_rc.py [--dir DIR] [--c 115e-9] [--only E1,E2,...]

DIR is the folder of a running remote.py daemon (default: this folder). Wiring (verify.html stage E):
GPIO25 -10k- A -10k- GND; A -10k- B -C- GND; A -1k- GPIO35 (CH2); B -1k- GPIO34 (CH1).
Every test starts from "Reset all settings" plus the generator at 50 Hz, as the guide says, and judges the
result with the guide's pass limits. The report goes to stdout and to out/suite-rc-<time>.json.
"""
import argparse, json, math, os, sys, time

AP = argparse.ArgumentParser()
AP.add_argument('--dir', default=os.path.dirname(os.path.abspath(__file__)))
AP.add_argument('--c', type=float, default=100e-9, help='capacitor value in F (measured, if you have it)')
AP.add_argument('--only', default='')
A = AP.parse_args()
D = A.dir
REPORT = []


def run(steps, timeout=300):
    name = 'suite' + time.strftime('%H%M%S') + '%03d' % (int(time.time() * 1000) % 1000)
    tmp = os.path.join(D, 'cmd', name + '.tmp')
    with open(tmp, 'w') as f:
        json.dump({'steps': steps, 'stop_on_error': True}, f)
    os.replace(tmp, os.path.join(D, 'cmd', name + '.json'))
    out = os.path.join(D, 'out', name + '.json')
    t0 = time.time()
    while True:
        if time.time() - t0 > timeout:
            raise SystemExit('timeout waiting for ' + out)
        if os.path.exists(out):
            try:
                r = json.load(open(out))
                break
            except Exception:
                pass
        time.sleep(0.2)
    bad = [s for s in r['steps'] if not s['ok']]
    if bad:
        raise SystemExit('step failed in %s: %s %s: %s' % (name, bad[0]['op'], bad[0].get('id'), bad[0]['error']))
    return {s['label']: s['result'] for s in r['steps'] if s.get('label')}


def S(id, v, **k):
    d = dict(op='set', id=id, value=v); d.update(k); return d


def C(id):
    return dict(op='click', id=id)


def L(op, lab, **k):
    d = {'op': op, 'label': lab}; d.update(k); return d


def TR(lab, ids, mx=4000):
    return {'op': 'trace', 'ids': ids, 'max': mx, 'label': lab}


def NWAIT(key, n=50):
    return {'op': 'waitFor', 'js': "const s = window.__scope.RT.stats['%s']; return !!s && s.n > %d" % (key, n), 'timeout': 60}


START = [C('btnResetSettings'), {'op': 'wait', 'ms': 300}, S('genPin', '25'), S('segGen', 'pwm'), S('inGenF', 50), S('inGenD', 50)]


def verdict(test, ok, text):
    REPORT.append({'test': test, 'pass': bool(ok), 'text': text})
    print('%-4s %s  %s' % (test, 'PASS' if ok else 'FAIL', text), flush=True)


def crossings(t, v, lv, rising):
    out = []
    for i in range(1, len(v)):
        a, b = v[i - 1], v[i]
        if a is None or b is None:
            continue
        if (rising and a < lv <= b) or (not rising and a > lv >= b):
            out.append(t[i - 1] + (lv - a) / (b - a) * (t[i] - t[i - 1]))
    return out


def near0(tr, lv):
    t, v = tr['t'], tr['traces']['CH1']
    c = crossings(t, v, lv, True) + crossings(t, v, lv, False)
    dt = t[1] - t[0]
    return min((abs(x) for x in c), default=1e9) / dt


def jump_t(tr, id):
    t, v = tr['t'], tr['traces'][id]
    k = max(range(1, len(v)), key=lambda i: (v[i] or 0) - (v[i - 1] or 0))
    return t[k], v[k] - v[k - 1]


def stat(m, src, typ):
    for it in m['items']:
        if it['src'] == src and it['type'] == typ:
            return it['stats']


def e1():
    steps = START + [S('segTrigMode', 'normal'), S('selTrigSrc', '0'), S('stTdiv', 1e-4), S('segCur', 'time')]
    for edge in 'rf':
        for lv in (1.0, 0.5, 1.4):
            k = '%s%.1f' % (edge, lv)
            steps += [S('segEdge', edge), S('stLevel', lv, label='l' + k), {'op': 'waitAcq', 'n': 4, 'timeout': 8}, C('btnRun'),
                      {'op': 'wait', 'ms': 300}, {'op': 'dragHit', 'type': 'curT', 'w': 'a', 'toT': 0},
                      L('cursor', 'c' + k), C('btnRun'), {'op': 'wait', 'ms': 200}]
    R = run(steps)
    import re
    for edge in 'rf':
        for lv in (1.0, 0.5, 1.4):
            k = '%s%.1f' % (edge, lv)
            txt = R['c' + k]['text']
            m = re.search(r'^CH1\s+A\s+(-?[\d.]+)\s*(m?V)', txt, re.M)
            val = float(m.group(1)) * (1e-3 if m.group(2) == 'mV' else 1)
            ta = R['c' + k]['cur']['a']
            verdict('E1', abs(val - R['l' + k]['value']) <= 0.015 and abs(ta) < 2e-6,
                    '%s edge, level %.3f V: cursor A at %.2f us, CH1 there %.4f V' % ('rising' if edge == 'r' else 'falling', R['l' + k]['value'], ta * 1e6, val))


def e2():
    steps = START + [S('stTdiv', 1e-3), S('segTrigMode', 'normal'), S('selTrigSrc', '0'), S('segEdge', 'r'), S('stLevel', 2.0),
                     {'op': 'wait', 'ms': 1500}, L('state', 'n2a'), {'op': 'wait', 'ms': 2000}, L('state', 'n2b'), L('status', 'n2s'),
                     S('segTrigMode', 'auto'), {'op': 'wait', 'ms': 1000}, L('status', 'aus')]
    for k in range(6):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('au%d' % k, ['CH1'])]
    steps += [S('stLevel', 1.0), S('segTrigMode', 'normal'), {'op': 'wait', 'ms': 1000}, L('status', 'n1s')]
    for k in range(6):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('n1%d' % k, ['CH1'])]
    steps += [S('stLevel', 2.0), {'op': 'wait', 'ms': 500}, C('btnSingle'), {'op': 'wait', 'ms': 1500}, L('status', 'sgw'), L('state', 'sga'),
              S('stLevel', 1.0), {'op': 'wait', 'ms': 1500}, L('status', 'sgd'), L('state', 'sgb'), {'op': 'wait', 'ms': 1500}, L('state', 'sgc'), C('btnRun'),
              S('stLevel', 2.0), {'op': 'wait', 'ms': 1500}, L('status', 'fw'), L('state', 'fa'), C('btnForce'), {'op': 'wait', 'ms': 1200}, L('state', 'fb'),
              {'op': 'wait', 'ms': 1500}, L('state', 'fc'), S('stLevel', 1.0),
              S('chOn', False, ch='CH1'), {'op': 'wait', 'ms': 1500}, L('status', 'hs')]
    for k in range(8):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('h%d' % k, ['CH2'])]
    steps += [S('chOn', True, ch='CH1')]
    R = run(steps)
    verdict('E2', R['n2s']['sbTrig'] == 'Wait' and R['n2b']['acqSeq'] == R['n2a']['acqSeq'],
            'Normal, level 2.00 V: status %r, %d captures in 2 s' % (R['n2s']['sbTrig'], R['n2b']['acqSeq'] - R['n2a']['acqSeq']))
    au = [near0(R['au%d' % k], 1.0) for k in range(6)]
    verdict('E2', R['aus']['sbTrig'] == 'Auto' and sum(1 for x in au if x > 2) >= 3,
            'Auto: status %r, 1.0 V crossing distance from t=0 (samples): %s' % (R['aus']['sbTrig'], [round(x, 1) if x < 1e8 else None for x in au]))
    n1 = [near0(R['n1%d' % k], 1.0) for k in range(6)]
    verdict('E2', R['n1s']['sbTrig'] == "Trig'd" and max(n1) <= 1.5, "Normal, 1.00 V: status %r, crossing within %.2f samples of t=0" % (R['n1s']['sbTrig'], max(n1)))
    verdict('E2', R['sgw']['sbRun'] == 'SINGLE' and R['sgd']['sbRun'] == 'STOP' and R['sgb']['acqSeq'] - R['sga']['acqSeq'] == 1 and R['sgc']['acqSeq'] == R['sgb']['acqSeq'],
            'Single: %r while waiting, %r after one capture (+%d, then +%d)' % (R['sgw']['sbRun'], R['sgd']['sbRun'], R['sgb']['acqSeq'] - R['sga']['acqSeq'], R['sgc']['acqSeq'] - R['sgb']['acqSeq']))
    verdict('E2', R['fw']['sbTrig'] == 'Wait' and R['fb']['acqSeq'] - R['fa']['acqSeq'] == 1 and R['fc']['acqSeq'] == R['fb']['acqSeq'],
            'Force: status %r, +%d capture after FORCE, then +%d' % (R['fw']['sbTrig'], R['fb']['acqSeq'] - R['fa']['acqSeq'], R['fc']['acqSeq'] - R['fb']['acqSeq']))
    js = [jump_t(R['h%d' % k], 'CH2') for k in range(8)]
    good = [-t for t, dv in js if dv > 0.5 and 1.2e-3 < -t < 1.9e-3]
    verdict('E2', 'CH1 hidden' in R['hs']['sbTrig'] and len(good) >= 7,
            'Hidden CH1 source: status %r, A\'s jump %s ms before t=0' % (R['hs']['sbTrig'], [round(-t * 1e3, 3) if dv > 0.5 else 'none' for t, dv in js]))


def e3():
    steps = START + [S('segTrigMode', 'normal'), S('stLevel', 1.0), S('stTdiv', 1e-3), S('stHpos', -0.005), {'op': 'wait', 'ms': 800}]
    for k in range(4):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('m%d' % k, ['CH1'])]
    steps += [S('stHpos', 0.005), {'op': 'wait', 'ms': 800}]
    for k in range(4):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('p%d' % k, ['CH1'])]
    steps += [C('btnHzero')]
    R = run(steps)
    for k in range(4):
        tr = R['m%d' % k]; t, v = tr['t'], tr['traces']['CH1']
        lo = [t[i] for i in range(len(v)) if v[i] is not None and v[i] < 0.2]
        rs = -max(lo) if lo else 0
        ok = abs(tr['right']) < 1e-6 and abs(v[-1] - 1.0) < 0.02 and 0.35 < v[0] < 1.0 and min(v) < 0.2 and 1.0e-3 < rs < 2.0e-3
        verdict('E3', ok, 'trigger at the right edge: window %.1f..%.1f ms, B %.3f V at the left edge (falling), floor, leaves 0.2 V %.2f ms before t=0, %.3f V at t=0' % (
            tr['left'] * 1e3, tr['right'] * 1e3, v[0], rs * 1e3, v[-1]))
    for k in range(4):
        tr = R['p%d' % k]; v = tr['traces']['CH1']
        verdict('E3', abs(tr['left']) < 1e-6 and abs(v[0] - 1.0) < 0.02 and max(v) > 1.5,
                'trigger at the left edge: starts at %.3f V, rises to %.3f V, %.3f V at the right edge' % (v[0], max(v), v[-1]))


def e4():
    steps = START + [S('segTrigMode', 'normal'), S('stLevel', 1.0), S('segEdge', 'b'), S('segPersist', 'long')]
    for td in (5e-4, 1e-3, 5e-3):
        steps += [S('stTdiv', td), {'op': 'wait', 'ms': 1500}]
        for k in range(16):
            steps += [{'op': 'waitAcq', 'n': 1}, TR('b%g_%d' % (td, k), ['CH1'])]
    steps += [S('segPersist', 'off'), S('segEdge', 'r')]
    R = run(steps)
    for td in (5e-4, 1e-3, 5e-3):
        rn = fn = 0; worst = 0
        for k in range(16):
            tr = R['b%g_%d' % (td, k)]; t, v = tr['t'], tr['traces']['CH1']
            cr = crossings(t, v, 1.0, True); cf = crossings(t, v, 1.0, False)
            dr = min((abs(x) for x in cr), default=1e9); df = min((abs(x) for x in cf), default=1e9)
            if dr < df: rn += 1
            else: fn += 1
            worst = max(worst, min(dr, df) / (t[1] - t[0]))
        verdict('E4', min(rn, fn) >= 3 and worst <= 1.5, '%g ms/div: %d rising, %d falling, crossing within %.2f samples of t=0' % (td * 1e3, rn, fn, worst))


def e5():
    steps = START + [S('inGenF', 5), S('stTdiv', 1e-3), S('stLevel', 1.0), S('segTrigMode', 'auto'), {'op': 'wait', 'ms': 1000}]
    for k in range(30):
        steps += [{'op': 'waitAcq', 'n': 1}, L('state', 'a%d' % k)]
    steps += [S('segTrigMode', 'normal'), {'op': 'wait', 'ms': 1000}, L('state', 'n0'), {'op': 'wait', 'ms': 10000}, L('state', 'n1')]
    for k in range(5):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('nt%d' % k, ['CH1'])]
    steps += [S('segGen', 'off'), {'op': 'wait', 'ms': 1500}, L('state', 'o0'), {'op': 'wait', 'ms': 3000}, L('state', 'o1'), L('status', 'os'),
              S('segGen', 'pwm'), S('inGenF', 50)]
    R = run(steps)
    fl = [R['a%d' % k]['block']['flags'] for k in range(30)]
    tg, fo = sum(1 for f in fl if f & 1), sum(1 for f in fl if f & 2)
    verdict('E5', fo > tg, 'Auto: %d of 30 captures forced, %d triggered' % (fo, tg))
    rate = (R['n1']['acqSeq'] - R['n0']['acqSeq']) / 10
    n = [near0(R['nt%d' % k], 1.0) for k in range(5)]
    verdict('E5', 4.0 <= rate <= 6.0 and max(n) <= 1.5, 'Normal: %.1f captures/s, crossing within %.2f samples of t=0' % (rate, max(n)))
    verdict('E5', R['o1']['acqSeq'] == R['o0']['acqSeq'] and R['os']['sbTrig'] == 'Wait', 'Generator off: %d captures in 3 s, status %r' % (R['o1']['acqSeq'] - R['o0']['acqSeq'], R['os']['sbTrig']))


def f1():
    def pulses(v):
        n, on = 0, False
        for x in v:
            if x is None: continue
            if x > 0.6 and not on: n += 1
            on = x > 0.6
        return n
    steps = START + [S('inGenF', 20), S('inGenD', 1), S('stTdiv', 0.05), S('selMem', '500'), S('segTrigMode', 'auto'), S('segAcq', 'normal'), {'op': 'wait', 'ms': 1500}]
    for k in range(10):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('n%d' % k, ['CH2'])]
    steps += [S('segAcq', 'peak'), {'op': 'wait', 'ms': 1500}]
    for k in range(10):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('p%d' % k, ['CH2'])]
    steps += [S('segAcq', 'normal'), S('selMem', 'auto'), {'op': 'wait', 'ms': 1500}]
    for k in range(5):
        steps += [{'op': 'waitAcq', 'n': 1}, TR('a%d' % k, ['CH2'])]
    R = run(steps)
    n = [pulses(R['n%d' % k]['traces']['CH2']) for k in range(10)]
    p = [pulses(R['p%d' % k]['traces']['CH2_hi']) for k in range(10)]
    a = [pulses(R['a%d' % k]['traces']['CH2']) for k in range(5)]
    verdict('F1', True, 'Normal, Memory 500 (information): pulses per capture %s' % n)
    verdict('F1', all(x == 10 for x in p), 'Peak, Memory 500: pulses per capture %s' % p)
    verdict('F1', all(x == 10 for x in a), 'Normal, Memory auto: pulses per capture %s' % a)


def f2():
    steps = START + [S('segTrigMode', 'normal'), S('selTrigSrc', '1'), S('segEdge', 'f'), S('stLevel', 0.8), S('stTdiv', 1e-4), S('stHpos', -5e-4),
                     S('selMSrc', 'CH1'), S('selMType', 'acrms'), C('btnMAdd'), S('chkStats', True), S('segAcq', 'normal'), {'op': 'wait', 'ms': 800},
                     C('btnStatsReset'), NWAIT('CH1acrms'), L('meas', 'n'),
                     S('segAcq', 'avg'), S('selAvg', '16'), {'op': 'wait', 'ms': 1500}, C('btnStatsReset'), NWAIT('CH1acrms'), L('meas', 'a'),
                     S('segAcq', 'hires'), {'op': 'wait', 'ms': 1000}, C('btnStatsReset'), NWAIT('CH1acrms'), L('meas', 'h'),
                     S('segAcq', 'avg'), S('stTdiv', 1e-3), C('btnHzero'), {'op': 'wait', 'ms': 1500}, TR('t', ['CH1']),
                     S('stLevel', 2.0), S('segTrigMode', 'auto'), {'op': 'wait', 'ms': 5000}, TR('u', ['CH1']),
                     S('segAcq', 'hires'), S('selTrigSrc', '0'), S('segEdge', 'r'), S('stLevel', 1.0), S('segTrigMode', 'normal')]
    R = run(steps)
    n, a, h = (stat(R[k], 'CH1', 'acrms')['mean'] for k in 'nah')
    verdict('F2', a < 0.8 * n, 'AC RMS on the flat part: Normal %.2f mV, Average 16 %.2f mV, Hi-Res %.2f mV (information)' % (n * 1e3, a * 1e3, h * 1e3))
    pt = max(R['t']['traces']['CH1']) - min(R['t']['traces']['CH1'])
    pu = max(R['u']['traces']['CH1']) - min(R['u']['traces']['CH1'])
    verdict('F2', pu < 0.3 * pt, 'Average without a trigger smears: Pk-Pk %.3f V triggered, %.3f V untriggered' % (pt, pu))


def g123():
    c = A.c
    consts = 'R = 10e3\nC = %g\nVs = 3.3' % c
    steps = START + [S('segTrigMode', 'normal'), S('selTrigSrc', '0'), S('segEdge', 'r'), S('stLevel', 0.8), S('stTdiv', 2e-3),
                     S('chkStats', True), {'op': 'wait', 'ms': 1000}, C('btnStatsReset'), NWAIT('CH1rise'), L('meas', 'g1'),
                     S('mConsts', consts, ch='M1'), S('chOn', True, ch='M1'), S('chOn', True, ch='M2'), S('segLayout', 'split'),
                     S('selMSrc', 'M1'), S('selMType', 'max'), C('btnMAdd'), S('selMSrc', 'M2'), S('selMType', 'max'), C('btnMAdd'),
                     S('selMSrc', 'M1'), S('selMType', 'mean'), C('btnMAdd'), {'op': 'wait', 'ms': 1000}, C('btnStatsReset'), NWAIT('M2max'), L('meas', 'g2'),
                     S('inDwin', 10), {'op': 'wait', 'ms': 1000}, C('btnStatsReset'), NWAIT('M2max', 30), L('meas', 'g2w'), S('inDwin', 3),
                     S('stTdiv', 1e-3), S('selTrigSrc', '1'), S('stLevel', 0.8), S('stHpos', 0.005),
                     S('selMSrc', 'M1'), S('selMType', 'area'), C('btnMAdd'), S('selMSrc', 'CH1'), S('selMType', 'max'), C('btnMAdd'),
                     {'op': 'wait', 'ms': 1000}, C('btnStatsReset'), NWAIT('M1area'), L('meas', 'g3'), C('btnHzero'), S('selTrigSrc', '0')]
    R = run(steps)
    rise = stat(R['g1'], 'CH1', 'rise')['mean']
    tau, exp = rise / 2.197, 15e3 * c
    verdict('G1', abs(tau / exp - 1) <= 0.05, 'Rise %.3f ms -> tau %.3f ms; expected (5k + 10k) x %.0f nF = %.3f ms (%+.1f %%)' % (rise * 1e3, tau * 1e3, c * 1e9, exp * 1e3, (tau / exp - 1) * 100))
    m1, m2, mm = stat(R['g2'], 'M1', 'max')['mean'], stat(R['g2'], 'M2', 'max')['mean'], stat(R['g2'], 'M1', 'mean')['mean']
    m2w = stat(R['g2w'], 'M2', 'max')['mean']
    verdict('G2', abs(m1 - m2) / m1 <= 0.10 and abs(mm) < 5e-6 and m2w < m2,
            'M1 Max %.1f uA, M2 Max %.1f uA (%+.1f %%), M1 Mean %.2f uA; M2 Max with d/dt 10: %.1f uA' % (m1 * 1e6, m2 * 1e6, (m2 / m1 - 1) * 100, mm * 1e6, m2w * 1e6))
    area, vmax = stat(R['g3'], 'M1', 'area')['mean'], stat(R['g3'], 'CH1', 'max')['mean']
    verdict('G3', abs(area / (c * vmax) - 1) <= 0.10, 'Area %.1f nC vs C x Max = %.0f nF x %.3f V = %.1f nC (%+.1f %%)' % (area * 1e9, c * 1e9, vmax, c * vmax * 1e9, (area / (c * vmax) - 1) * 100))


TESTS = [('E1', e1), ('E2', e2), ('E3', e3), ('E4', e4), ('E5', e5), ('F1', f1), ('F2', f2), ('G', g123)]
only = [x.strip() for x in A.only.split(',') if x.strip()]
print('suite_rc: daemon %s, C = %g F' % (D, A.c))
t0 = time.time()
for name, fn in TESTS:
    if only and name not in only:
        continue
    fn()
n_fail = sum(1 for r in REPORT if not r['pass'])
print('%d checks, %d failed, %.0f s' % (len(REPORT), n_fail, time.time() - t0))
with open(os.path.join(D, 'out', 'suite-rc-%s.json' % time.strftime('%Y%m%d-%H%M%S')), 'w') as f:
    json.dump({'c': A.c, 'report': REPORT}, f, indent=1)
sys.exit(1 if n_fail else 0)
