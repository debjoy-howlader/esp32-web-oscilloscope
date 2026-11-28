/* ESP32 Web Oscilloscope remote harness — simulated board on stdin/stdout (for testing the harness without hardware).
 * Runs the app's own virtual ESP32-DSO (js/vdso.js) in Node: command lines arrive on stdin, binary frames go to
 * stdout. remote.py --sim starts it. Usage: node vdso-sim.js [path/to/js]
 */
'use strict';
const path = require('path');
const js = process.argv[2] || path.join(__dirname, '..', '..', 'js');
const VirtualDSO = require(path.join(js, 'vdso.js'));
const dev = new VirtualDSO(b => process.stdout.write(Buffer.from(b.buffer, b.byteOffset, b.byteLength)));
process.stdin.setEncoding('latin1');
process.stdin.on('data', s => dev.write(s));
process.stdin.on('end', () => process.exit(0));
setInterval(() => dev.tick(performance.now()), 10);
