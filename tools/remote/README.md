# Remote harness — automated testing of the real scope UI

`remote.py` runs the unmodified scope app in an automated browser and operates its controls the way a person
does (mouse clicks, key presses, drags), connected to the real ESP32 over USB. It is meant for testing: a test
script or an assistant can set any control, wait for acquisitions, read every readout, pull the displayed
data and take screenshots, without anyone touching the browser.

```
 command files ──► remote.py ──► Playwright ──► Edge (own profile)            ┌─ COM port ─► ESP32
 (cmd/*.json)      daemon          real clicks     scope.html + shim.js ──WS──┤
 results ◄──────── out/*.json, out/*.png           + control.js (window.SRC)   └─ or --sim: js/vdso.js in Node
```

* **shim.js** replaces `navigator.serial` with a port that talks over a WebSocket (127.0.0.1 only) to the
  bridge inside `remote.py`, which passes the bytes to and from the COM port. The app's serial code runs
  unchanged. Opening the port pulses EN once, as Chrome/Edge do (`--no-reset` to skip).
* **control.js** adds `window.SRC`, read-only helpers: control inventory, settings, status bar, measurements
  and statistics, cursor readout, displayed traces, screen geometry for drags, app log.
* Controls are operated with Playwright's real input. Before using a control, the harness switches to its
  panel tab (and channel tab, if asked), like a user. A control that is still not visible is an error.
* The browser has its own profile (`profile/`): settings and the ADC calibration of your everyday browser are
  **not** shared. Enter the calibration once in this browser (Data tab) if absolute volts matter.

## Setup (once)

```
python remote.py --setup          # pip install playwright pyserial, then checks that Edge starts
```
Microsoft Edge is used as installed (`--browser msedge`, the default); `chrome` or `chromium` also work.
The scope page in your everyday browser must be disconnected (only one program can hold the COM port).

## Run

```
python remote.py                  # daemon: opens the app, connects, then runs command files from cmd/
python remote.py --script t.json  # run one command file and exit
python remote.py --sim            # no hardware: the app's virtual board (needs Node.js)
```
Options: `--port COM5`, `--app path/scope.html` (default: `../../scope.html` or `../../docs/scope.html`, or the newest
`../esp32-scope-v*/esp32-scope/scope.html`), `--headless`, `--browser`, `--width/--height` (initial window size; the
page follows the window like a normal browser window, so it can be resized or maximised), `--no-connect`.
The window is titled "[Automated test] The scope · ESP32 Web Oscilloscope". Leave it alone while tests run; closing it stops the harness.

`status.json` is rewritten every second (connection, frame rate, acquisitions, last command).
`remote-log.txt` keeps the harness log.

## Command files

Drop `NAME.json` into `cmd/` (write it under another name and rename, so it is never read half-written).
The daemon runs the steps in order and writes `out/NAME.json`; screenshots and trace files are
`out/NAME-*.png|json`. `rc.py` does this and waits for the answer:

```
python rc.py . '{"steps":[{"op":"set","id":"stTdiv","value":1e-3},{"op":"waitAcq","n":5},{"op":"meas"}]}' --brief
```

A command is `{"steps": [...], "stop_on_error": true}` or `{"quit": true}`. Every step result has `ok`,
`ms`, `result` or `error`.

| op | fields | does |
| --- | --- | --- |
| `set` | `id`, `value`, `ch`?, `tol`? | Sets any control: select (value or label), checkbox, text/number field (types, then Tab), segmented buttons (`value` = data-v, e.g. `segEdge` `"f"`), stepper (`value` = target number, stepped with − / + until reached or passed; or `{"steps": n}`), button (clicks). `ch` first selects a channel tab (`CH1`…`M4`) for the channel form |
| `click` | `id`, `ch`? | Clicks a button |
| `step` | `id`, `n` | Presses a stepper's + (n > 0) or − n times |
| `tab` / `chan` | `tab` / `id` | Panel tab (`s a m d g f`) / channel tab |
| `wait` | `ms` | Sleeps |
| `waitAcq` | `n`, `timeout` | Waits for n new acquisitions |
| `waitFor` | `js`, `timeout` | Polls a JS function body until it returns true |
| `state` `status` `meas` `cursor` `settings` `controls` | | `SRC.*()`: app state; status bar and panel texts; measurements with statistics; cursor readout; all settings; inventory of every control |
| `read` | `what`: list | Several of the above at once |
| `measureAll` | `id` | Every measurement of one trace over the visible window |
| `trace` | `ids`?, `max`?, `all`?, `file`? | Displayed data (time + volts), decimated to `max` points; `file` saves it instead |
| `shot` | `name`, `el`? | Screenshot (whole window, or one element such as `#screen`) |
| `dragHit` | `type` (`curT`, `curV`, `trigT`, `lvl`, `gnd`), `w`?, `hid`?, `toT`? / `toV`+`trace`?, `dx`/`dy`? | Drags a cursor line or marker on the screen to a time or value |
| `drag` / `wheel` / `key` | coordinates / `x y dy shift` / `key focus` | Raw mouse and keyboard |
| `js` | `code` | Runs a JS function body in the page and returns its value |
| `connect` / `disconnect` / `reload` | | Connection; `reload` reloads the page and reconnects |
| `bridge` | | Bridge counters (bytes each way, errors) |

## Test suite on the test RC circuit

`suite_rc.py` runs verify.html stages E1–E5, F1–F2 and G1–G3 through a running daemon, on the test RC circuit
(stage E wiring), and judges each check with the guide's pass limits. Give your measured capacitor value:

```
python suite_rc.py --c 115e-9            # about 2 minutes; report on stdout and in out/suite-rc-*.json
python suite_rc.py --c 115e-9 --only E2,G
```
The test board passed all 34 checks (2026-11-26, app 1.6.10, firmware 1.4.5).
