# ESP32 Web Oscilloscope

A four-channel oscilloscope for a classic ESP32 DevKit that runs in your browser: triggering, measurements with statistics, cursors, math channels with derivatives and integrals, FFT, X-Y mode, colour-graded persistence, a test-signal generator, and equivalent-time sampling (ETS) for the fine detail of repeating signals.

**Use it: https://debjoy-howlader.github.io/esp32-web-oscilloscope/**: install the firmware from the page, plug in the board, press Connect. No board yet? Open the scope and choose Source → *Demo*.

> **Status:** version 1.13.0 (firmware 1.5.2). The browser software passes its self-test (54 checks). Version 1.13.0 adds colour-graded persistence (tested on the board); 1.12.0 made SINGLE catch a step from the generator and the ETS dots steady. The FFT was tested in depth on the board for 1.11.1, and its peak label between bins for 1.11.2 (reference §11). The whole verification guide was run on one real ESP32 (ESP32-D0WD, Arduino core 3.3.12) with version 1.10.2 (1.11.x changes only the website, the FFT, the ETS bin count, label drawing, the acquire-mode badge and the name), most of it automatically through the remote harness in `tools/remote`: every test passed; not repeated in the last run were C4 (no cell to hand) and the full C3/C3d accuracy tables (passed with earlier versions; the ADC path has not changed since). Highlights: DMA sampling at 250 kSa/s, DC within ±4 mV of a multimeter after calibration, a 1 kHz square at 1000.000 Hz, ETS edges with points 12.5 ns apart (rise 23 ns through 1 kΩ, the input's own RC), the DAC sine smooth in ETS to 100 kHz, and a capacitor's current computed two ways (Ohm's law and C · dV/dt) agreeing within 1.5 %. That is one board: work through the verification guide on your own before trusting readings.

## Ways to use it

| | |
|---|---|
| **Website** | Open the link above in Chrome or Edge. The *Install the firmware* button writes the firmware to the board over USB. |
| **App** | On the website, use the browser's *Install* icon in the address bar: the scope opens in its own window and works offline, the firmware installer included. |
| **Zip** | [Download](https://github.com/debjoy-howlader/esp32-web-oscilloscope/releases/latest/download/esp32-scope.zip) and open `scope.html` (or `index.html` for the home page and documents). Browsers do not let a page opened from a file write firmware: use the website or app for that, or `esptool --chip esp32 write_flash 0x0 flash/esp32-dso-1.5.1.bin`. |
| **From source** | Build `firmware/esp32-dso` with PlatformIO and open `docs/scope.html`. |

Besides its own firmware, the scope also reads a sketch that uses the small `ScopeProbe` library (`firmware/probe-example`), or any sketch that prints lines like `12345,1650` (time in ms, values).

## Documents

On the website, and in `docs/`:

| | |
|---|---|
| [User guide](https://debjoy-howlader.github.io/esp32-web-oscilloscope/manual.html) | Safety, wiring, a guided first-steps tour, every control |
| [Oscilloscope fundamentals](https://debjoy-howlader.github.io/esp32-web-oscilloscope/fundamentals.html) | The theory behind every control, with figures from real measurements |
| [Technical reference](https://debjoy-howlader.github.io/esp32-web-oscilloscope/reference.html) | Signal chain, algorithms, formulas, protocols and the measured limits |
| [Verification guide](https://debjoy-howlader.github.io/esp32-web-oscilloscope/verify.html) | Setup, steps and expected results for every claim, with a record sheet |
| [Self-test](https://debjoy-howlader.github.io/esp32-web-oscilloscope/tests.html) | Checks the calculation code in your browser (or `node docs/js/selftest.js`) |

## Repository

| Path | What it is |
|---|---|
| `docs/` | The website (GitHub Pages publishes this folder): home page, the scope (`scope.html`, `js/`, `css/`), the documents, the firmware file and installer (`flash/`, `vendor/esp-web-tools/`), app support (`manifest.webmanifest`, `sw.js`) |
| `firmware/esp32-dso/` | The oscilloscope firmware (PlatformIO; Arduino-ESP32 core 3.x for the fast DMA engine, 2.x works with analogRead only) |
| `firmware/esp32-dso/test/` | Runs the firmware on a PC against a simulated ADC (`sh run.sh`; g++ and Node.js) |
| `firmware/probe-example/` | Example sketch with the `ScopeProbe` library |
| `tools/dso_read.py` | Minimal Python client for the firmware's binary protocol |
| `tools/remote/` | Test harness: drives the real app in an automated browser on a real board (see its README) |

## Requirements

- A classic ESP32 (ESP32-WROOM-32, DevKitC and similar). S2, S3, C3 and C6 boards are not supported.
- Edge, Chrome or Firefox (version 151 or later) on Windows, Linux or macOS (Web Serial). Tested with Edge and Firefox 161 on Windows 11 and Helium (Chromium-based) on Ubuntu; macOS and Google Chrome itself not tested on the board. The DuckDuckGo browser refuses access to USB ports ("Permission denied"), so there it can only run Demo and log files.
- Phones and other browsers can read the documents and run the demo.

## Privacy

The scope (`scope.html`) and the documents send nothing anywhere: what your board measures is processed in your browser only. The **home page of the website** counts visits and clicks on its main buttons (Open the scope, Install the firmware, Download) with [GoatCounter](https://www.goatcounter.com/), a counter that uses no cookies and stores no personal data, so the author can see roughly how many people use the project. The counter is loaded only on the official site's own address (`debjoy-howlader.github.io`): the zip download, pages opened from a file or from `localhost`, and copies or forks published elsewhere do not load it, so they send nothing to it. If you publish your own copy and want numbers, replace the counter code in `docs/index.html` with your own or delete it. To leave your own visits out, open the website once with `#toggle-goatcounter` added to the address.

## Safety

Never connect the ESP32 to mains or to anything powered directly from mains. Pins: 0 to 3.3 V (absolute limits −0.3 to 3.6 V), not 5 V tolerant. Use a series resistor on every input, and dividers for higher voltages. See the user guide, section 2.

## Licence

MIT (see `LICENSE`). `docs/vendor/esp-web-tools/` is ESP Web Tools by the Open Home Foundation, Apache-2.0.
