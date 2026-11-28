"""ESP32 Web Oscilloscope remote harness: runs the real scope app in an automated browser and operates its controls.

    python remote.py                 daemon: open the app, connect to the board, then run command files
    python remote.py --script x.json run one command file and exit
    python remote.py --sim           use the app's virtual board (Node.js) instead of the serial port

How it works
  * A bridge (WebSocket on 127.0.0.1) passes bytes between the browser and the COM port (or the simulated board).
  * Playwright starts Microsoft Edge (or Chrome / Chromium) with its own profile in ./profile, injects shim.js
    (a Web Serial stand-in that talks to the bridge) and control.js (window.SRC, read-only helpers), and opens
    the app from file://. The app's code is not modified.
  * Controls are operated with real mouse clicks and key presses (Playwright), switching panel tabs and channel
    tabs first, like a user. A control that a user could not see is reported as an error.
  * Daemon mode watches ./cmd for NAME.json files, runs their steps in order and writes ./out/NAME.json (and
    screenshots ./out/NAME-*.png). ./status.json is a heartbeat. Command format: see README.md.

Requires: pip install playwright pyserial  (Edge is used as installed; no browser download needed for msedge).
"""
import argparse, asyncio, base64, glob, hashlib, json, os, re, struct, subprocess, sys, threading, time, traceback

HERE = os.path.dirname(os.path.abspath(__file__))


def log_line(*a):
    s = time.strftime('%H:%M:%S ') + ' '.join(str(x) for x in a)
    print(s, flush=True)
    try:
        with open(os.path.join(HERE, 'remote-log.txt'), 'a', encoding='utf-8') as f:
            f.write(s + '\n')
    except Exception:
        pass


# ===================================================================== devices
class SerialDev:
    """The real board on a COM port. Opening does not toggle DTR/RTS; with reset_on_open the EN line is pulsed
    once (what Chrome/Edge do when a page opens the port), so the board starts fresh as in normal use."""
    name = 'serial'

    def __init__(self, port, reset_on_open=True):
        self.port_name, self.reset_on_open = port, reset_on_open
        self.s = None
        self.alive = False

    def find_port(self):
        if self.port_name:
            return self.port_name
        from serial.tools import list_ports
        known = {0x10C4, 0x1A86, 0x0403, 0x303A}
        ports = list(list_ports.comports())
        for p in ports:
            if p.vid in known:
                return p.device
        return ports[0].device if ports else None

    def open(self, baud, on_data, on_lost):
        import serial
        port = self.find_port()
        if not port:
            raise RuntimeError('no serial port found')
        s = serial.Serial()
        s.port, s.baudrate, s.timeout = port, baud, 0.02
        s.dtr = False
        s.rts = False
        s.open()
        if self.reset_on_open:
            s.rts = True
            time.sleep(0.1)
            s.rts = False
        self.s, self.alive = s, True

        def rd():
            while self.alive:
                try:
                    d = s.read(s.in_waiting or 1)
                except Exception as e:
                    if self.alive:
                        self.alive = False
                        on_lost(str(e))
                    return
                if d:
                    on_data(d)
        threading.Thread(target=rd, daemon=True).start()
        return port

    def write(self, b):
        if self.s and self.alive:
            self.s.write(b)

    def signals(self, dtr, rts):
        if self.s and self.alive:
            if dtr is not None:
                self.s.dtr = bool(dtr)
            if rts is not None:
                self.s.rts = bool(rts)

    def close(self):
        self.alive = False
        if self.s:
            try:
                self.s.close()
            except Exception:
                pass
        self.s = None


class SimDev:
    """The app's virtual ESP32-DSO (js/vdso.js) in Node.js, restarted at every open (like a board reset)."""
    name = 'sim'

    def __init__(self, js_dir):
        self.js_dir = js_dir
        self.p = None
        self.alive = False

    def open(self, baud, on_data, on_lost):
        self.close()
        self.p = subprocess.Popen(['node', os.path.join(HERE, 'vdso-sim.js'), self.js_dir], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, bufsize=0)
        self.alive = True
        p = self.p

        def rd():
            while self.alive and p.poll() is None:
                d = p.stdout.read1(65536) if hasattr(p.stdout, 'read1') else p.stdout.read(4096)
                if not d:
                    break
                on_data(d)
            if self.alive:
                self.alive = False
                on_lost('simulated board stopped')
        threading.Thread(target=rd, daemon=True).start()
        return 'simulated board'

    def write(self, b):
        if self.p and self.alive:
            try:
                self.p.stdin.write(b)
                self.p.stdin.flush()
            except Exception:
                pass

    def signals(self, dtr, rts):
        pass

    def close(self):
        self.alive = False
        if self.p:
            try:
                self.p.kill()
            except Exception:
                pass
        self.p = None


# ===================================================================== WebSocket bridge (one client at a time)
WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'


def ws_frame(opcode, payload):
    n = len(payload)
    if n < 126:
        h = struct.pack('!BB', 0x80 | opcode, n)
    elif n < 65536:
        h = struct.pack('!BBH', 0x80 | opcode, 126, n)
    else:
        h = struct.pack('!BBQ', 0x80 | opcode, 127, n)
    return h + payload


async def ws_recv(reader):
    b1, b2 = await reader.readexactly(2)
    op, masked, n = b1 & 0x0F, b2 & 0x80, b2 & 0x7F
    if n == 126:
        n = struct.unpack('!H', await reader.readexactly(2))[0]
    elif n == 127:
        n = struct.unpack('!Q', await reader.readexactly(8))[0]
    mask = await reader.readexactly(4) if masked else None
    data = await reader.readexactly(n) if n else b''
    if mask:
        data = bytes(c ^ mask[i & 3] for i, c in enumerate(data))
    return op, data


class Bridge:
    def __init__(self, dev, port):
        self.dev, self.port = dev, port
        self.loop = None
        self.writer = None
        self.open = False
        self.dev_name = None
        self.rx = self.tx = 0
        self.error = None

    async def start(self):
        self.loop = asyncio.get_running_loop()
        self.server = await asyncio.start_server(self.handle, '127.0.0.1', self.port)
        log_line('bridge listening on ws://127.0.0.1:%d (%s)' % (self.port, self.dev.name))

    def _send(self, op, payload):
        w = self.writer
        if w is not None and not w.is_closing():
            try:
                w.write(ws_frame(op, payload))
            except Exception:
                pass

    def _on_data(self, d):            # device thread -> loop
        self.rx += len(d)
        self.loop.call_soon_threadsafe(self._send, 2, d)

    def _on_lost(self, why):
        self.error = why
        log_line('device lost:', why)
        self.loop.call_soon_threadsafe(self._send, 1, json.dumps({'op': 'lost', 'error': why}).encode())

    async def handle(self, reader, writer):
        try:
            req = await reader.readuntil(b'\r\n\r\n')
            key = re.search(rb'Sec-WebSocket-Key:\s*(\S+)', req, re.I)
            if not key:
                writer.close()
                return
            acc = base64.b64encode(hashlib.sha1(key.group(1) + WS_GUID.encode()).digest())
            writer.write(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                         b'Sec-WebSocket-Accept: ' + acc + b'\r\n\r\n')
            await writer.drain()
        except Exception:
            writer.close()
            return
        if self.writer is not None:               # a new page replaces the old connection
            self.dev.close()
            self.open = False
        self.writer = writer
        try:
            while True:
                op, data = await ws_recv(reader)
                if op == 8:
                    break
                if op == 9:
                    writer.write(ws_frame(10, data))
                    continue
                if op == 2:
                    self.tx += len(data)
                    self.dev.write(data)
                elif op == 1:
                    m = json.loads(data.decode())
                    if m.get('op') == 'open':
                        try:
                            self.dev.close()
                            self.dev_name = self.dev.open(int(m.get('baud', 921600)), self._on_data, self._on_lost)
                            self.open, self.error = True, None
                            log_line('page opened %s at %s baud' % (self.dev_name, m.get('baud')))
                            self._send(1, json.dumps({'ok': True, 'port': self.dev_name}).encode())
                        except Exception as e:
                            self.error = str(e)
                            log_line('open failed:', e)
                            self._send(1, json.dumps({'ok': False, 'error': str(e)}).encode())
                    elif m.get('op') == 'signals':
                        self.dev.signals(m.get('dtr'), m.get('rts'))
                    elif m.get('op') == 'close':
                        self.dev.close()
                        self.open = False
                        log_line('page closed the port')
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            if self.writer is writer:
                self.writer = None
                if self.open:
                    self.dev.close()
                    self.open = False
            try:
                writer.close()
            except Exception:
                pass


# ===================================================================== the browser and the controls
class StepError(Exception):
    pass


class Scope:
    def __init__(self, args, bridge):
        self.args, self.bridge = args, bridge
        self.page = None
        self.console = []

    async def launch(self):
        from playwright.async_api import async_playwright
        a = self.args
        self.pw = await async_playwright().start()
        args = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']
        if a.headless:                      # no window: a fixed page size
            kw = dict(headless=True, viewport={'width': a.width, 'height': a.height}, args=args)
        else:                               # a real window: the page follows the window size and the display scaling,
            kw = dict(headless=False, no_viewport=True,          # like a normal browser window (resize it freely)
                      args=args + ['--window-size=%d,%d' % (a.width, a.height)])
        if a.browser in ('msedge', 'chrome'):
            kw['channel'] = a.browser
        elif a.browser != 'chromium':
            kw['executable_path'] = a.browser
        os.makedirs(a.profile, exist_ok=True)
        self.ctx = await self.pw.chromium.launch_persistent_context(a.profile, **kw)
        cfg = 'window.__SRC_CFG = %s;\n' % json.dumps({'ws': 'ws://127.0.0.1:%d' % a.ws_port})
        init = cfg + open(os.path.join(HERE, 'shim.js'), encoding='utf-8').read() + '\n' + \
            open(os.path.join(HERE, 'control.js'), encoding='utf-8').read()
        await self.ctx.add_init_script(script=init)
        self.page = self.ctx.pages[0] if self.ctx.pages else await self.ctx.new_page()
        self.page.on('console', lambda m: self._console('%s: %s' % (m.type, m.text)))
        self.page.on('pageerror', lambda e: self._console('PAGE ERROR: %s | %s' % (e, (getattr(e, 'stack', '') or '').replace('\n', ' / ')[:900])))
        self.page.on('dialog', lambda d: asyncio.ensure_future(d.dismiss()))
        await self.goto()

    def closed(self):
        try:
            return self.page is None or self.page.is_closed() or not self.ctx.pages
        except Exception:
            return True

    def _console(self, s):
        self.console.append(time.strftime('%H:%M:%S ') + s)
        del self.console[:-300]

    async def goto(self):
        url = 'file:///' + os.path.abspath(self.args.app).replace('\\', '/').lstrip('/')
        await self.page.goto(url)
        await self.page.wait_for_function('() => window.SRC && SRC.ready()', timeout=15000)
        log_line('app loaded:', url)

    async def ev(self, expr, arg=None):
        return await self.page.evaluate(expr, arg)

    # ---------------------------------------------------------------- reaching a control like a user
    async def reach(self, cid, ch=None):
        info = await self.ev('id => SRC.locate(id)', cid)
        if not info.get('exists'):
            raise StepError('no control #%s' % cid)
        if ch:
            await self.tab('s')
            await self.page.click('#chTabs [data-id="%s"]' % ch)
            info = await self.ev('id => SRC.locate(id)', cid)
        if info.get('tab') and not info.get('paneShown'):
            await self.tab(info['tab'])
            info = await self.ev('id => SRC.locate(id)', cid)
        if not info.get('visible'):
            raise StepError('#%s is not visible: a user could not reach it in the current state' % cid)
        return info

    async def tab(self, k):
        await self.page.click('#tabBar [data-tab="%s"]' % k)

    async def set(self, cid, value, ch=None, tol=None):
        info = await self.reach(cid, ch)
        tag, typ, cls = info['tag'], info.get('type'), info.get('cls', '')
        loc = self.page.locator('#' + cid)
        if tag == 'select':
            v = value
            if isinstance(v, float) and v.is_integer():
                v = int(v)
            v = str(v)
            try:
                await loc.select_option(value=v, timeout=3000)
            except Exception:
                await loc.select_option(label=v, timeout=3000)
        elif tag == 'input' and typ == 'checkbox':
            await loc.set_checked(bool(value))
        elif tag in ('input', 'textarea'):
            await loc.fill(str(value))
            if tag == 'input':
                await loc.press('Tab')                               # commits the value ("change"), as a user would
                await self.ev('() => document.activeElement && document.activeElement.blur()')
            else:
                await loc.dispatch_event('change')
        elif 'seg' in cls.split():
            await self.page.click('#%s button[data-v="%s"]' % (cid, value))
        elif 'stp' in cls.split():
            if isinstance(value, dict) and 'steps' in value:
                await self.step(cid, int(value['steps']))
            else:
                await self.step_to(cid, float(value), tol)
        elif tag in ('button', 'a'):
            await loc.click()
        else:
            raise StepError('#%s: do not know how to set a <%s class="%s">' % (cid, tag, cls))
        return await self.ev('id => SRC.locate(id)', cid)

    async def step(self, cid, n):
        await self.reach(cid)
        b = self.page.locator('#%s button[aria-label="%s"]' % (cid, 'increase' if n > 0 else 'decrease'))
        for _ in range(abs(n)):
            await b.click()
        return {'value': await self.ev('id => SRC.stepperValue(id)', cid), 'text': await self.ev('id => SRC.stepperText(id)', cid)}

    async def step_to(self, cid, target, tol=None):
        await self.reach(cid)
        get = lambda: self.ev('id => SRC.stepperValue(id)', cid)
        cur = await get()
        if cur is None:
            raise StepError('#%s: no value getter for this stepper' % cid)
        tol = tol if tol is not None else max(1e-12, abs(target) * 1e-6)
        prev = None
        for _ in range(400):
            if abs(cur - target) <= tol:
                break
            d = 1 if target > cur else -1
            if prev is not None and (prev - target) * (cur - target) < 0:       # stepped over it: keep the closer
                if abs(prev - target) < abs(cur - target):
                    await self.page.locator('#%s button[aria-label="%s"]' % (cid, 'increase' if d > 0 else 'decrease')).click()
                    cur = await get()
                break
            await self.page.locator('#%s button[aria-label="%s"]' % (cid, 'increase' if d > 0 else 'decrease')).click()
            prev, cur = cur, await get()
            if cur == prev:                                                  # at the end of its range
                break
        return {'value': cur, 'text': await self.ev('id => SRC.stepperText(id)', cid)}

    async def connect(self, timeout=15):
        st = await self.ev('() => SRC.state()')
        if st and st.get('connected') and st.get('connKind') == 'serial' and st.get('proto') in ('dso', 'text'):
            return st
        if st and st.get('connected'):
            await self.page.click('#btnConnect')                            # disconnect the demo / file source
        await self.set('srcSel', 'serial')
        await self.set('baudSel', str(self.args.baud))
        await self.page.click('#btnConnect')
        t0 = time.time()
        while time.time() - t0 < timeout:
            st = await self.ev('() => SRC.state()')
            if st and st.get('proto') == 'dso' and st.get('hello'):
                log_line('connected:', st['hello'])
                return st
            if st and st.get('proto') == 'text' and st.get('connected'):         # ScopeProbe / plain text stream (no hello)
                log_line('connected: text stream')
                return st
            await asyncio.sleep(0.2)
        raise StepError('no hello from the board within %d s (bridge error: %s)' % (timeout, self.bridge.error))

    async def wait_acq(self, n, timeout):
        s0 = (await self.ev('() => SRC.state()'))['acqSeq']
        t0 = time.time()
        while time.time() - t0 < timeout:
            s = (await self.ev('() => SRC.state()'))['acqSeq']
            if s - s0 >= n:
                return {'acq': s - s0, 'secs': round(time.time() - t0, 3)}
            await asyncio.sleep(0.05)
        return {'acq': (await self.ev('() => SRC.state()'))['acqSeq'] - s0, 'timeout': True, 'secs': timeout}

    async def drag(self, x0, y0, x1, y1, steps=12):
        m = self.page.mouse
        await m.move(x0, y0)
        await m.down()
        await m.move(x1, y1, steps=steps)
        await m.up()

    # ---------------------------------------------------------------- one step
    async def run_step(self, st, outdir, name):
        op = st['op']
        if op == 'set':
            return await self.set(st['id'], st.get('value'), st.get('ch'), st.get('tol'))
        if op == 'click':
            await self.reach(st['id'], st.get('ch'))
            await self.page.click('#' + st['id'])
            return None
        if op == 'step':
            return await self.step(st['id'], int(st['n']))
        if op == 'tab':
            await self.tab(st['tab'])
            return None
        if op == 'chan':
            await self.tab('s')
            await self.page.click('#chTabs [data-id="%s"]' % st['id'])
            return None
        if op == 'wait':
            await asyncio.sleep(st.get('ms', 500) / 1000)
            return None
        if op == 'waitAcq':
            return await self.wait_acq(int(st.get('n', 1)), st.get('timeout', 10))
        if op == 'waitFor':
            t0 = time.time()
            while time.time() - t0 < st.get('timeout', 10):
                if await self.ev('() => { %s }' % st['js']):
                    return {'secs': round(time.time() - t0, 3)}
                await asyncio.sleep(0.1)
            raise StepError('waitFor timed out: ' + st['js'])
        if op in ('state', 'status', 'meas', 'cursor', 'settings', 'controls'):
            return await self.ev('() => SRC.%s()' % op)
        if op == 'log':
            return {'app': await self.ev('n => SRC.log(n)', st.get('n', 40)), 'console': self.console[-st.get('n', 40):]}
        if op == 'measureAll':
            return await self.ev('id => SRC.measureAll(id)', st.get('id', 'CH1'))
        if op == 'read':
            r = {}
            for w in st.get('what', ['status', 'meas', 'state']):
                r[w] = await self.ev('() => SRC.%s()' % w)
            return r
        if op == 'trace':
            d = await self.ev('o => SRC.trace(o)', {k: st[k] for k in ('ids', 'max', 'all') if k in st})
            if st.get('file'):
                fn = '%s-%s.json' % (name, st['file'])
                with open(os.path.join(outdir, fn), 'w') as f:
                    json.dump(d, f)
                return {'file': fn, 'n': d.get('n'), 'acqSeq': d.get('acqSeq')}
            return d
        if op == 'shot':
            fn = '%s-%s.png' % (name, st.get('name', 'shot'))
            if st.get('el'):
                await self.page.locator(st['el']).screenshot(path=os.path.join(outdir, fn))
            else:
                await self.page.screenshot(path=os.path.join(outdir, fn), full_page=bool(st.get('full')))
            return {'file': fn}
        if op == 'js':
            return await self.ev('() => { %s }' % st['code'])
        if op == 'key':
            if st.get('focus'):
                await self.page.focus(st['focus'])
            await self.page.keyboard.press(st['key'])
            return None
        if op == 'drag':
            await self.drag(*st['from'], *st['to'], steps=st.get('steps', 12))
            return None
        if op == 'dragHit':                      # drag a cursor line / marker to a time (toT) or value (toV)
            hits = await self.ev('() => SRC.hits()')
            h = next((h for h in hits if h['type'] == st['type'] and (st.get('w') is None or h['w'] == st['w'])
                      and (st.get('hid') is None or h['id'] == st['hid'])), None)
            if not h:
                raise StepError('nothing to drag of type %s %s (hits: %s)' % (st['type'], st.get('w'), [x['type'] for x in hits]))
            x1, y1 = h['x'], h['y']
            if 'toT' in st:
                p = await self.ev('a => SRC.toPage(a[0], null, null)', [st['toT']])
                x1 = p['x']
            if 'toV' in st:
                p = await self.ev('a => SRC.toPage(0, a[0], a[1])', [st['toV'], st.get('trace', 'CH1')])
                y1 = p['y']
            x1 += st.get('dx', 0)
            y1 += st.get('dy', 0)
            await self.drag(h['x'], h['y'], x1, y1, steps=st.get('steps', 16))
            return {'from': [h['x'], h['y']], 'to': [x1, y1]}
        if op == 'wheel':
            await self.page.mouse.move(st['x'], st['y'])
            if st.get('shift'):
                await self.page.keyboard.down('Shift')
            await self.page.mouse.wheel(0, st.get('dy', -100))
            if st.get('shift'):
                await self.page.keyboard.up('Shift')
            return None
        if op == 'connect':
            return await self.connect(st.get('timeout', 15))
        if op == 'disconnect':
            st0 = await self.ev('() => SRC.state()')
            if st0.get('connected'):
                await self.page.click('#btnConnect')
            return None
        if op == 'reload':                       # reload the page (fresh app state from its saved settings) and reconnect
            await self.goto()
            return None if (self.args.no_connect or st.get('connect') is False) else await self.connect()
        if op == 'bridge':
            b = self.bridge
            return {'open': b.open, 'dev': b.dev_name, 'rx': b.rx, 'tx': b.tx, 'error': b.error}
        raise StepError('unknown op ' + op)

    async def run_command(self, cmd, outdir, name):
        res = {'name': name, 'started': time.strftime('%Y-%m-%d %H:%M:%S'), 'steps': []}
        t00 = time.time()
        for i, st in enumerate(cmd.get('steps', [])):
            t0 = time.time()
            r = {'i': i, 'op': st.get('op'), 'label': st.get('label')}
            if st.get('id'):
                r['id'] = st['id']
            try:
                r['result'] = await self.run_step(st, outdir, name)
                r['ok'] = True
            except Exception as e:
                r['ok'] = False
                r['error'] = '%s: %s' % (type(e).__name__, str(e).splitlines()[0] if str(e) else '')
                log_line('step %d (%s) failed: %s' % (i, st.get('op'), r['error']))
            r['ms'] = round((time.time() - t0) * 1000)
            res['steps'].append(r)
            if not r['ok'] and cmd.get('stop_on_error', True):
                break
        res['ok'] = all(s['ok'] for s in res['steps'])
        res['secs'] = round(time.time() - t00, 2)
        return res


# ===================================================================== daemon
def write_json(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=1, default=str)
    os.replace(tmp, path)


async def daemon(scope, args):
    cmd_dir, out_dir = os.path.join(HERE, 'cmd'), os.path.join(HERE, 'out')
    for d in (cmd_dir, out_dir, os.path.join(cmd_dir, 'done')):
        os.makedirs(d, exist_ok=True)
    last = None
    beat = 0
    log_line('daemon ready: put command files in', cmd_dir)
    while True:
        if scope.closed():
            log_line('the browser window was closed: harness stopped (start it again to continue)')
            return
        if time.time() - beat > 1.0:
            beat = time.time()
            try:
                st = await scope.ev('() => SRC.state()')
            except Exception as e:
                st = {'error': str(e)}
            b = scope.bridge
            write_json(os.path.join(HERE, 'status.json'), {'alive': True, 'pid': os.getpid(), 'time': time.strftime('%Y-%m-%d %H:%M:%S'),
                       'unix': time.time(), 'app': args.app, 'bridge': {'open': b.open, 'dev': b.dev_name, 'rx': b.rx, 'tx': b.tx, 'error': b.error},
                       'state': st, 'last': last})
        files = sorted(f for f in os.listdir(cmd_dir) if f.endswith('.json'))
        for fn in files:
            p = os.path.join(cmd_dir, fn)
            try:
                with open(p, encoding='utf-8') as f:
                    cmd = json.load(f)
            except Exception as e:                  # still being written
                if time.time() - os.path.getmtime(p) < 5:
                    continue
                cmd = {'steps': [], 'bad': str(e)}
            name = fn[:-5]
            os.replace(p, os.path.join(cmd_dir, 'done', fn))
            if cmd.get('quit'):
                write_json(os.path.join(out_dir, name + '.json'), {'name': name, 'ok': True, 'quit': True})
                log_line('quit requested')
                return
            if scope.closed():
                write_json(os.path.join(out_dir, name + '.json'), {'name': name, 'ok': False, 'error': 'browser window was closed'})
                continue
            log_line('running', name, '(%d steps)' % len(cmd.get('steps', [])))
            res = await scope.run_command(cmd, out_dir, name)
            if cmd.get('bad'):
                res['ok'], res['error'] = False, 'bad JSON: ' + cmd['bad']
            write_json(os.path.join(out_dir, name + '.json'), res)
            last = {'name': name, 'ok': res['ok'], 'secs': res['secs']}
            log_line('done', name, 'ok' if res['ok'] else 'FAILED', '%.1f s' % res['secs'])
        await asyncio.sleep(0.2)


def find_app():
    """The scope page: scope.html (1.11.0 and later; index.html is then the home page) or, for older
    versions, index.html. Looks in this copy (zip layout ../../, repository layout ../../docs/) first,
    then in the newest ../esp32-scope-v*/esp32-scope/ folder."""
    def page(folder):
        for name in ('scope.html', 'index.html'):
            p = os.path.join(folder, name)
            if os.path.exists(p) and os.path.exists(os.path.join(folder, 'js', 'scope.js')) and \
               (name == 'scope.html' or not os.path.exists(os.path.join(folder, 'scope.html'))):
                return os.path.normpath(p)
        return None
    for folder in (os.path.join(HERE, '..', '..'), os.path.join(HERE, '..', '..', 'docs')):
        p = page(folder)
        if p:
            return p
    best = None
    for d in glob.glob(os.path.join(HERE, '..', 'esp32-scope-v*', 'esp32-scope')):
        m = re.search(r'esp32-scope-v([\d.]+)', d)
        v = tuple(int(x) for x in m.group(1).split('.') if x) if m else ()
        p = page(d)
        if p and (best is None or v > best[0]):
            best = (v, p)
    return best[1] if best else None


async def amain(args):
    js_dir = os.path.join(os.path.dirname(args.app), 'js')
    dev = SimDev(js_dir) if args.sim else SerialDev(args.port, not args.no_reset)
    bridge = Bridge(dev, args.ws_port)
    await bridge.start()
    scope = Scope(args, bridge)
    await scope.launch()
    try:
        if not args.no_connect:
            await scope.connect()
        if args.script:
            with open(args.script, encoding='utf-8') as f:
                cmd = json.load(f)
            out = os.path.join(HERE, 'out')
            os.makedirs(out, exist_ok=True)
            name = os.path.splitext(os.path.basename(args.script))[0]
            res = await scope.run_command(cmd, out, name)
            write_json(os.path.join(out, name + '.json'), res)
            log_line('script', name, 'ok' if res['ok'] else 'FAILED')
        else:
            await daemon(scope, args)
    finally:
        try:
            write_json(os.path.join(HERE, 'status.json'), {'alive': False, 'time': time.strftime('%Y-%m-%d %H:%M:%S'), 'unix': time.time()})
        except Exception:
            pass
        try:
            await scope.ctx.close()
            await scope.pw.stop()
        except Exception:
            pass
        dev.close()


def setup(browser):
    """One-time setup: install Playwright and pyserial into this Python, then check that the browser starts."""
    out = open(os.path.join(HERE, 'setup-log.txt'), 'w', encoding='utf-8')
    def w(*a):
        s = ' '.join(str(x) for x in a)
        print(s, flush=True)
        out.write(s + '\n'); out.flush()
    w('python', sys.executable, sys.version)
    r = subprocess.run([sys.executable, '-m', 'pip', 'install', '--upgrade', 'playwright', 'pyserial'],
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    w(r.stdout[-4000:])
    w('pip exit code', r.returncode)
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            kw = {'channel': browser} if browser in ('msedge', 'chrome') else ({} if browser == 'chromium' else {'executable_path': browser})
            b = p.chromium.launch(headless=True, **kw)
            pg = b.new_page()
            pg.set_content('<p id=x>ok</p>')
            w('browser check:', browser, b.version, pg.text_content('#x'))
            b.close()
        w('SETUP OK')
    except Exception as e:
        w('browser check FAILED:', type(e).__name__, e)
    out.close()


def main():
    ap = argparse.ArgumentParser(description='ESP32 Web Oscilloscope remote harness')
    ap.add_argument('--setup', action='store_true', help='install playwright + pyserial and check the browser, then exit')
    ap.add_argument('--app', help='path of scope.html (default: found automatically)')
    ap.add_argument('--port', help='serial port (default: first ESP32-looking USB serial port)')
    ap.add_argument('--baud', type=int, default=921600)
    ap.add_argument('--sim', action='store_true', help="use the app's virtual board instead of a serial port")
    ap.add_argument('--no-reset', action='store_true', help='do not pulse EN when the page opens the port')
    ap.add_argument('--no-connect', action='store_true')
    ap.add_argument('--browser', default='msedge', help='msedge | chrome | chromium | path of a Chromium executable')
    ap.add_argument('--headless', action='store_true')
    ap.add_argument('--width', type=int, default=1280, help='window width (headed) or page width (headless)')
    ap.add_argument('--height', type=int, default=820)
    ap.add_argument('--ws-port', type=int, default=8765)
    ap.add_argument('--profile', default=os.path.join(HERE, 'profile'))
    ap.add_argument('--script')
    args = ap.parse_args()
    if args.setup:
        setup(args.browser)
        return
    args.app = args.app or find_app()
    if not args.app or not os.path.exists(args.app):
        sys.exit('scope.html not found; use --app')
    if os.path.exists(os.path.join(HERE, 'remote-log.txt')) and os.path.getsize(os.path.join(HERE, 'remote-log.txt')) > 2e6:
        os.replace(os.path.join(HERE, 'remote-log.txt'), os.path.join(HERE, 'remote-log.old.txt'))
    log_line('remote harness start, app', args.app)
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
