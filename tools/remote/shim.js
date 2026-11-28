/* ESP32 Web Oscilloscope remote harness — Web Serial stand-in.
 * Injected before the app loads (remote.py does this). It replaces navigator.serial with a port that talks to
 * remote.py's bridge over a WebSocket on 127.0.0.1; the bridge passes the bytes to and from the real COM port
 * (or to the simulated board). The app's own serial code runs unchanged: requestPort(), open(), readable,
 * writable, setSignals(), close() and the "disconnect" event behave like Web Serial for what the app uses.
 */
(function () {
  'use strict';
  const WS_URL = (window.__SRC_CFG && window.__SRC_CFG.ws) || 'ws://127.0.0.1:8765';

  const serialListeners = { connect: [], disconnect: [] };
  const fire = (type, target) => {
    for (const cb of serialListeners[type].slice()) { try { cb({ type, target }); } catch (e) { console.error(e); } }
    const h = serial['on' + type]; if (typeof h === 'function') { try { h({ type, target }); } catch (e) { console.error(e); } }
  };

  class RemotePort {
    constructor() { this.ws = null; this.readable = null; this.writable = null; this._ctrl = null; this._closing = false; }
    getInfo() { return { usbVendorId: 0x10C4, usbProductId: 0xEA60, remote: true }; }
    async open(opts) {
      if (this.ws) throw new DOMException('The port is already open.', 'InvalidStateError');
      const baud = (opts && opts.baudRate) || 921600;
      const ws = new WebSocket(WS_URL);
      ws.binaryType = 'arraybuffer';
      await new Promise((res, rej) => {
        ws.onopen = res;
        ws.onerror = () => rej(new DOMException('remote bridge not reachable at ' + WS_URL, 'NetworkError'));
      });
      const ack = await new Promise(res => {
        ws.onmessage = e => { if (typeof e.data === 'string') res(JSON.parse(e.data)); };
        ws.onclose = () => res({ ok: false, error: 'bridge closed the connection' });
        ws.send(JSON.stringify({ op: 'open', baud }));
      });
      if (!ack.ok) { try { ws.close(); } catch (e) { /* ignore */ } throw new DOMException(ack.error || 'open failed', 'NetworkError'); }
      this.ws = ws; this._closing = false;
      const self = this;
      this.readable = new ReadableStream({
        start(c) { self._ctrl = c; },
        cancel() { self._ctrl = null; self.readable = null; }
      });
      this.writable = new WritableStream({
        write(chunk) {
          if (!self.ws || self.ws.readyState !== 1) throw new DOMException('The port is closed.', 'NetworkError');
          self.ws.send(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
        }
      });
      ws.onmessage = e => {
        if (typeof e.data === 'string') {
          let m = {}; try { m = JSON.parse(e.data); } catch (x) { return; }
          if (m.op === 'lost') { this._lost(m.error || 'device lost'); }
          return;
        }
        if (this._ctrl) { try { this._ctrl.enqueue(new Uint8Array(e.data)); } catch (x) { /* stream cancelled */ } }
      };
      ws.onclose = () => { if (!this._closing) this._lost('bridge connection closed'); };
    }
    _lost(why) {
      console.warn('[remote serial] ' + why);
      const c = this._ctrl; this._ctrl = null;
      if (c) { try { c.error(new DOMException(why, 'NetworkError')); } catch (e) { /* ignore */ } }
      this.readable = null; this.writable = null;
      const ws = this.ws; this.ws = null;
      if (ws) { this._closing = true; try { ws.close(); } catch (e) { /* ignore */ } }
      fire('disconnect', this);
    }
    async setSignals(s) {
      if (!this.ws) throw new DOMException('The port is closed.', 'InvalidStateError');
      this.ws.send(JSON.stringify({ op: 'signals', dtr: s.dataTerminalReady, rts: s.requestToSend }));
    }
    async close() {
      const c = this._ctrl; this._ctrl = null;
      if (c) { try { c.close(); } catch (e) { /* ignore */ } }
      this.readable = null; this.writable = null;
      const ws = this.ws; this.ws = null; this._closing = true;
      if (ws) { try { ws.send(JSON.stringify({ op: 'close' })); } catch (e) { /* ignore */ } try { ws.close(); } catch (e) { /* ignore */ } }
    }
  }

  const port = new RemotePort();
  const serial = {
    requestPort: async () => port,
    getPorts: async () => [port],
    addEventListener: (type, cb) => { if (serialListeners[type]) serialListeners[type].push(cb); },
    removeEventListener: (type, cb) => { const a = serialListeners[type]; if (a) { const i = a.indexOf(cb); if (i >= 0) a.splice(i, 1); } },
    onconnect: null, ondisconnect: null
  };
  Object.defineProperty(navigator, 'serial', { value: serial, configurable: true, enumerable: true });
  window.__SRC_PORT = port;
})();
