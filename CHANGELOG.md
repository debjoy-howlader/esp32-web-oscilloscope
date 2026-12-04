# Changelog

## 1.13.0 (2026-12-04), firmware 1.5.2 (unchanged)

### Added
- **Colour-graded persistence** (Display → Grade: Off, Heat, Trace). Every screen point counts in how many captures the trace passed through it, and the count becomes a colour: **Heat** from blue (rare) to red (every capture), **Trace** in each trace's own colour, brighter where it passes more often. The scale is logarithmic, so a point reached once in a thousand captures stays visible. Persistence sets how long the history lasts (picking a grade with Persistence Off sets ∞); the counts restart when the view changes, and the screen's corner shows how many captures the picture holds. Works with lines, dots, Peak, ETS and X-Y; the FFT pane is not graded; off in roll mode. Test board (914 Hz sine through 1 kΩ): every capture counted once (743 of 743 in 20 s), 36.6 captures/s with and without grading; it showed the generator's glitch caught in only some captures, and 6 of 3271 captures triggered by that glitch on the falling slope (gone with Noise reject: 0 of 4363).

### Fixed
- **A new version shows on the first visit.** The offline copy (service worker) used to show the saved page and fetch the new files in the background, so after an update the old page, without the new buttons, could appear until the second or third visit. It now asks the server first (a quick "not modified" when nothing changed) and uses the saved copy only offline or when the server does not answer within 4 s. The offline copy also no longer stores files from the browser's own short-term cache. Pages still on the old offline copy switch to the new one on their second visit.
- Firefox: a formula like `-v1^2` gave "syntax error" instead of the hint to use brackets (`-(v1^2)`), because Firefox words that error differently.
- Moving the pointer over the screen before its first drawing raised an error in the page.

### Changed
- When a browser has Web Serial but refuses the port list (the DuckDuckGo browser does: "Permission denied"), Connect says so and names the browsers that work, instead of "Port selection failed".
- Self-test: 54 checks (new: a capture counts once per pixel; steep and slanted lines leave no holes; a one-off glitch stays visible; fading follows the persistence time constant).

### Documents
- Fundamentals: new §14.5 (colour grading: how often, not just where) with figure 40 from the test board; later figures renumbered 41–48; glossary entry. Reference §6 (counting rules, scale, fading, what restarts the count). User guide §6.9 (Grade). Verification guide 2.4.0: new test F5 (colour grade); stage F renamed "Acquire modes and colour grade". Home page feature card.
- Browsers: Edge, Chrome or Firefox 151+ (tested on the board with Edge and Firefox 161 on Windows 11 and Helium on Ubuntu; every page also checked in Helium and DuckDuckGo on Windows); the DuckDuckGo browser refuses USB ports, so it can run only Demo and log files (README, reference §1, user guide troubleshooting, home page).

## 1.12.0 (2026-12-03), firmware 1.5.2

### Fixed
- **SINGLE now catches a step made with the generator (firmware 1.5.2).** Pressing SINGLE and then Gen High or Low missed the step whenever the pre-trigger time was longer than the time to reach the trigger level (test board, 1 kΩ + 10 µF: never caught from 2 ms/div up). Any command restarted the capture, so it started again at the very moment of the step. Now GEN, FORCE and PING are carried out during a capture, which keeps its pre-trigger memory and armed trigger; CFG, RUN, STOP, SINGLE and ID still end it. Test board: 27 of 27 SINGLE captures on a generator step (both engines, 0.2–20 ms/div, rise, fall, both), each with the flat level before the step; the same through the interface (24 of 24, direct and with 1 kΩ + 10 µF).
- **FORCE acts at once** on the running capture instead of restarting it.
- **Generator High ↔ Low on the same pin** changes only the level: 0.16–0.21 ms instead of 0.5–0.9 ms, and the pin no longer floats for a moment in between.
- **ETS: steady dots, and only real steps.** The number of points per period was chosen from each record's own period estimate, so Sa, Pts and the dot spacing jumped between updates (30.9 kHz at 100 ns/div: 2 456 … 6 000 points per period, by tens of points on screen), and the finer counts were not real: the board's generator and ADC count the same 80 MHz clock, so its readings fall on a fixed grid (30.9 kHz: 2 589 places per period, 12.5 ns apart). The period is now pooled over the last records that agree (up to 8, within 2 ppm), and when it is a fraction p/q of the sample interval the fold uses exactly p bins, one per place (`DSP.etsChoose`, `DSP.etsLock`, `DSP.etsPoolAdd`). Test board: one bin count for every update at every tested generator frequency (30.9 kHz 2589/320, 12.5 ns; 20 011 Hz 1999/160, 25 ns; 10 013 Hz 799/32, 125 ns; 50 021 Hz 1599/320); the board's sine (its own RC clock) unchanged. Even harmonics of an odd-count fold ≤ −54 dB. Rise through 1 kΩ: 22.6 ns.

### Changed
- The Acquire box shows the lock (e.g. "locked: 2589/320"); the Sa tooltip explains it.
- analogRead engine: a command that holds the sample loop for longer than one sample period restarts the sample clock and marks the record (gap flag; the log says so).
- Self-test: 50 checks (new: lock found within the record's reach; steady bin count from pooled records; pool restarts on a frequency change; a clock-locked source is not drift-followed). Firmware host tests: 79 checks (new: commands during a capture), runnable on Windows (MinGW).

### Documents
- Fundamentals §13.4 (why the dots change, and why they are steady now) with figure 35 redrawn from new board data, §13.5 (locking to the sample clock), figure 16 labels. Reference §3.7 (pooled period, lock, bins, fold; new measured table), §10.1 (commands during a capture), frame flag GAP. User guide §6.1 and §6.10 (catching one charge or discharge). Verification guide 2.3.0: new test E6 (Single on a generator step); F3 expected values. Home page: carousel shot 5 (the ETS edge) retaken with 1.12.0 (80 MSa/s ETS, 12.5 ns steps, rise 24 ns).

## 1.11.2 (2026-11-28), firmware 1.5.1 (unchanged)

- **FFT peak label between bins.** It showed the strongest bin, so a tone between two bins read up to half a bin off and up to 1.4 dB low (user's screenshot: 6142 Hz read as 5902 Hz, −6.3 dBV). The label now works out the tone's own frequency and level from the three top bins and the known shape of the Hann window (`DSP.peakInterp`). Test board: within 0.015 bin and 0.01 dB in ETS, Normal and Hi-Res (6138 Hz now reads 6140 Hz, −5.1 dBV). It falls back to the strongest bin below 2 periods, near the noise floor, or when the top does not look like one tone. The ▼ marker sits at the corrected point, so it can float just above the drawn curve. No measurable cost (a few operations per frame).
- **X-Y: no more false phase between channels.** The channels are read one after another (4 µs apart with DMA, 41 µs with analogRead on the test board). Y-T shifted each trace by that delay, but X-Y paired point *i* of X with point *i* of Y, so the same signal on two channels drew an ellipse. Test board, both channels on GPIO34: 9.0° of false phase at 6138 Hz with DMA, 13.8° at 914 Hz with analogRead. X-Y now interpolates each channel back to the same instant: within 1°, a thin line.
- **X-Y: a steady point is drawn.** Two DC voltages make one point, which showed nothing (a zero-length line); it is now a dot.
- **X-Y: a switched-off axis is named** ("X-Y: CH3 is off") instead of leaving an empty grid.
- Self-test: 46 checks (new: peak between two bins; fallback below 2 periods).
- Documents: user guide §6.2 and §6.9, reference §3.2 (Horizontal modes) and §3.3 (channel skew), §6 and §11 (measured), fundamentals §18.3 and §18.4.

## 1.11.1 (2026-11-28), firmware 1.5.1 (unchanged)

The FFT was tested in depth on the test board (GPIO25 → 1 kΩ → GPIO34, about 140 captures, every spectrum checked against an independent FFT and against theory: reference §11, "FFT (measured)"). The arithmetic was right; these were not:

### Fixed
- **Labels readable over traces.** Axis labels (volts, time, dB, frequency), the FFT caption and peak text, the X-Y label: each is drawn on a patch of the screen colour. Before, grey text over a dense trace was unreadable (contrast down to 1.0–1.6 on several themes and colours).
- **Stale FFT readout.** With the FFT source switched off or a formula error, the previous peak and its marker stayed on screen. Now the pane says why it is empty.
- **ETS: false even harmonics in the spectrum.** A period of exactly R readings (locked) now uses R bins, not R + 1 (one interpolated bin distorted the shape: 1000 Hz at 2 ms/div, 2nd harmonic −41.7 → −86 dBV). Otherwise the bin count is even: with an odd count a square wave's odd harmonics folded onto even ones (10 013 Hz at 2 ms/div, 25 bins: −41 / −35 / −31 dBV → −47 dBV with 26). Checked at 12 frequencies from 300 Hz to 37 kHz.
- **FFT top bin** (exactly half the sample rate) read 3 dB high. New self-test (44).

### Changed
- **Peak acquire: no FFT.** Its points are min/max pairs, not samples; the spectrum of their midpoints was wrong by up to 11 dB. The pane says so and suggests Normal.
- **FFT warnings (⚠)** in the pane, a few words each: fewer than 2 cycles on screen (the peak frequency is then wrong: 1 kHz at 100 µs/div read 1953 Hz); only the newest 16 384 points of a longer record used; text stream thinned; Average mode (high frequencies can read low: captures are averaged point by point while the trigger moves by up to one sample).
- FFT caption shows the samples used, not the zero-padded length. A flat signal shows "peak —" instead of "−180 dBV". Top is limited to −200 … +100 dBV.
- **Status bar: acquire mode** (NORM, PEAK, HRES, AVG, ETS), dimmed when the setting is not in effect (Peak or Average in roll mode, ETS without DMA or while it cannot fold, any mode with a text stream); the tooltip says why.
- **Name: ESP32 Web Oscilloscope** everywhere (scope header, installed-app name, firmware installer, document headings and footers, harness), matching the repository and the page titles. The installed app's icon label stays "ESP32 Scope" (long labels get cut off).

### Documents
- User guide §6.9 FFT: which mode to use and what the warnings mean. Reference §6 (FFT details, peak and warnings), §7 (ETS bin rule), §11 new "FFT (measured)" table. Fundamentals new §18.4 "When the spectrum misleads" (aliases, too few periods, acquire modes, scalloping).

## Website (2026-11-28), no new release

Changes to the published site only: the scope, the firmware (1.5.1) and the release zip (1.11.0) are unchanged, so the version stays 1.11.0 and the service-worker cache name is unchanged (the site refreshes itself on the next visit).

### Added
- **Search and sharing metadata** on every page: a title that names the project, a description, a canonical link and Open Graph / Twitter tags (a preview image when a link is shared); structured data (schema.org SoftwareApplication) and `sitemap.xml` for search engines.
- **Visit counter** (GoatCounter, no cookies, no personal data stored) on the home page only, with click counters on Open the scope, Install the firmware (top button and installer button) and Download. It loads only on the official site's own address (`debjoy-howlader.github.io`): never from the zip, a file, localhost, or a copy or fork published elsewhere. Privacy notice in the home page footer and in the README. The scope and the documents have no counter.

## 1.11.0 (2026-11-28), firmware 1.5.1 (unchanged)

Published as a website: https://debjoy-howlader.github.io/esp32-web-oscilloscope/ (repository `debjoy-howlader/esp32-web-oscilloscope`, MIT licence).

### Added
- **Home page** (`index.html`): what the scope does (with the test board's numbers), what you need and what it is not, three steps to start, the other ways to use it (ScopeProbe, any printing sketch, Demo), a carousel of five screenshots with different screen themes, the documents.
- **Firmware installer in the browser** (ESP Web Tools 10.5.2, included in `vendor/`): writes `flash/esp32-dso-1.5.1.bin` (bootloader, partition table, boot_app0 and the firmware merged at address 0; built from `firmware/esp32-dso`, identical to the source) to the board over USB. Tested on the test board from a local web server: installed, and the scope connected afterwards. Pages opened from a file cannot use it (browser rule): the page says so and gives the `esptool` command instead.
- **Installable app** (web app manifest, service worker, icons): Chrome and Edge can install the site; it then opens in its own window and works offline, documents and installer included, and updates itself when online.

### Changed
- The scope page is now `scope.html` (`index.html` is the home page). The remote harness (`tools/remote`) finds `scope.html`.
- Documents and home page share a new palette (warm paper / deep navy, teal links and buttons, coral brand mark; green only for "passed"); the scope's own themes are unchanged.
- Document header: on narrow windows the links fold into a menu button, and a **Contents** button opens the sidebar as a drawer. On wide windows the sidebar now runs the full height of the window.
- User guide: the firmware installer and `esptool` in the quick start, the new files in "What is in the folder"; the stale "Version 1.9.0" in the user guide and reference introductions removed.
- Repository layout: the website lives in `docs/` (published by GitHub Pages), with `firmware/` and `tools/` beside it. The release zip keeps everything side by side as before.

## 1.10.3 (2026-11-27), firmware 1.5.1 (unchanged)

Documentation only: the whole verification guide was run again on the test board with this version (most of it through the remote harness), and the documents now say what the board actually did. No change to the app's code.

### Guide 2.2.0
- **Corrected steps** that could not work as written: D3 measures Period at 500 µs/div (at 100 µs/div the screen holds only one period); D2's endurance at 10 ms/div watches frames/s (Frequency needs two periods); F4 types 99 900 for "100 kHz" (typing 100 000 gives step 766 = 100 040 Hz, just above ETS's 2.5-samples-per-period limit); A2 notes that CH2 Frequency is already listed after a reset; G5 sets M2's Unit to empty.
- **Corrected expectations:** G5 step 7 (a hidden trigger source is still recorded, so formulas using it keep working); D6 at 100 kHz reads within a few percent, not 1 % (edges on a 4 µs grid), and analogRead at 10 kHz aliases (9.05 kHz); D5's wrong readings at low rates are flat lines with this board's shared crystal; H2's text values are not corrected by the browser calibration.
- **New test-board numbers** in A2, D1 (meter), D2, D3, D5, D6, F3 (10 kΩ: 237–242 ns), F4, G4 (meter at 25/50/75 % and High), G5, H2, C5 (a second, noisier breadboard and what to do about it).

### Reference, user guide, fundamentals, README
- Reference §10.1 (the gen command): measured frequencies of 12 sine steps from 130.6 Hz to 199.8 kHz (all within +0.06 % of n × 130.6 Hz on this board). §5.5 and §5.8: a hidden trigger source is still recorded and keeps its values and readings. §11: calibrated accuracy ±4 mV (from G4). Browser line: tested with Edge on Windows 11 and Helium (Chromium-based) on Ubuntu; Firefox desktop has Web Serial from version 151 but was not tested.
- Fundamentals, "Maths channels": new figure from the board, the capacitor current computed as (v2 − v1) ÷ R and as C · dv/dt on the test RC circuit, with the ADC floor that explains the low peak (47 figures, 14 from real board data).
- README status rewritten for this run. User guide: troubleshooting row for `serial: Break received` and `The device has been lost.` (I1 on the test board: unplug message, reconnect, Reset board, 30-minute run all pass).

## 1.10.2 (2026-11-27), firmware 1.5.1 (unchanged)

### Changed
- **Data tab: the log uses the free space.** The log box had a fixed height (160 px) and left empty space below it on a tall window. It now grows to the bottom of the side panel (at least 120 px), follows window and panel resizing, and re-fits when you change tab or open/close a section. Manual §6 table row "Log, Copy" updated.
- No change to measurements, maths or firmware; self-test unchanged (43 checks).

## 1.10.1 (2026-11-27), firmware 1.5.1 (unchanged)

### Changed
- **Generator → Sine: the Frequency field works in whole steps.** The cosine generator only makes multiples of one step (≈ 130.6 Hz), so most typed numbers gave the same output. Now the field jumps to the nearest step (type 1 000 → 1 044.8 Hz), ↑ ↓ and the spinner move one step, and the line below shows the step number. The app sends the middle of the step, so that the board's rounding down gives the same step; the lowest step is now 130.6 Hz (it was 135 Hz). Sine and Square keep their own frequency when you switch (a saved settings file gets a new `gen.fs`). The demo rounds down to whole steps like the board.
- Self-test: new check "Sine frequency snaps to whole steps" (43 checks). Docs: manual §6.10 and the Generator paragraph, reference (spec table, §7 sine reply), fundamentals "The generator", F4 and G5 (typed 50 000 → 50 019.8 Hz; 1 306 Hz).

## 1.10.0 (2026-11-27), firmware 1.5.1 (unchanged)

### Added
- **Live readings in math channels.** The numbers of the Measure list can be used by name inside a math formula: `freq1`, `period1`, `pp1`, `max1`, `min1`, `mean1`, `rms1`, `acrms1`, `amp1`, `top1`, `base1`, `pwidth1`, `nwidth1`, `duty1` (a fraction, 0–1), `rise1`, `fall1`, `area1`; 1–4 for CH1–CH4, `_m1`–`_m4` for M1–M4 (`freq_m1`, only in later math channels). Example: `mean1 + pp1 / 2 * sin(2 * pi * freq1 * t + 1.047)` draws a sine like CH1, shifted 60° ahead. Each reading is one number for the visible record, refreshed with every acquisition, identical to the Measure list (shared calculation); a reading that cannot be measured is NaN, so the trace is not drawn. The constants box cannot use readings (clear message); reading names are now reserved constant names.
- Self-test: two checks (names and sources; a measured sine rebuilt with a phase shift lands within 10 mV of the ideal one; where readings are allowed). 42 checks in all.
- Documentation: user guide §6.8 and §6.6, reference §5.8 (new), fundamentals chapter "Maths channels" (new section and figure 44, glossary entry), hint line under the Math formula box.

### Guide 2.1.0
- New test G5 (live readings; direct wire GPIO25 → 1 kΩ → GPIO34) and its record-sheet row. Not yet run on a board: checked in the demo and by the self-test.

### Measured
- On a synthetic sine, `amp1` (Top − Base) is 0.7 % below the true amplitude and `pp1 / 2` is exact; recommended for sines (reference §5.8).

## 1.9.0 (2026-11-27), firmware 1.5.1

### Documentation, reorganised
- **`fundamentals.html` — Oscilloscope fundamentals** replaces `learn.html` ("How a scope works"). Rewritten from scratch as a patient, balanced theory text for beginners: 21 chapters in six parts (signals and their vocabulary, reading the screen, inside a digital scope, sampling, the ADC, the input and loading, aliasing, memory and the time base, the trigger, decimation, acquire modes, ETS, drawing, measurements, cursors, maths and calculus, the spectrum, the generator, good habits, glossary), each with worked examples, "try it" boxes, key points and links to the other documents. 45 figures, 13 of them drawn from data captured on the test board (sampling at three rates, ADC noise and its histogram, the input's step response through 1 k/10 k/100 kΩ, measured frequency response and frequency folding, real aliasing, triggered vs untriggered overlays, Normal vs Peak, Hi-Res, Average, ETS dot density, a drifting sine, spectra); the rest are computed from the formulas they illustrate. New topics that were missing or scattered: units and prefixes, peak/RMS/duty, decimation (why Peak can show what happens between points), why the sample rate changes with time/div, ETS dots and bins, persistence, X-Y, measurement methods and limits, cursors, the derivative and integral, the FFT.
- **Verification guide 2.0.0** is lean: setup, steps and expected results only; explanations moved to the fundamentals (each test links to its chapter), history notes removed (they are in this changelog).
- **Technical reference**: concise; every section starts with a link to the concept; ETS measurements as tables (§3.7); §11 "Limits, measured" as data tables (rate, input bandwidth, ADC); the glossary moved to the fundamentals.
- **User guide**: every control section links to the matching fundamentals chapter.

### Measured for the documentation
- Input step response with ETS: rise 26 ns (1 kΩ), 236 ns (10 kΩ), 2.55 µs (100 kΩ) = 2.2 × R × 11–12 pF (the frequency-response fit gives ≈ 14 pF).
- ADC noise on a steady 1.652 V: 4.4 mV RMS at 139 kSa/s, 2.7 mV at 23 kSa/s, 0.6 mV in Hi-Res (25 readings per point).
- ETS on a 30.9 kHz square: 2 001 dots (25 ns) at 5 µs/div, 1 187 (8.4 ns) at 1 µs/div, 185 (5.4 ns, the 6 000-bin limit) at 100 ns/div.

### Fixed
- Generator Sine: 130 Hz was accepted but gave no output (below one frequency step of the cosine generator). The minimum is now 135 Hz in the firmware (1.5.1), the app and the demo.

## 1.8.0 (2026-11-27), firmware 1.5.0

### Added
- **Generator → Sine** (firmware 1.5.0, Arduino core 3.x): `gen mode=sine pin=25|26 f=130…200000 a=0|6|12|18 [o=-128..127]` uses the ESP32 cosine generator and DAC. The app has a Sine mode with an Amplitude choice (±1.6 V clips / ±0.8 / ±0.4 / ±0.2 V; centre about 1.62 V). Limits measured on the test board: the frequency is a whole multiple of about 130.6 Hz (1 000 Hz requested → 914.5 Hz, 50 000 → 49 901 Hz, 100 000 → 99 945 Hz), from an internal RC oscillator (±5 %, drifts), independent of the ADC crystal; 8-bit steps; a narrow dip (0.2–0.3 V, 0.3–0.5 µs) once per cycle where the DAC code passes mid-scale on the falling half (invisible in Normal, visible in ETS). Errors leave the output unchanged (`err gen sine only on GPIO25 or GPIO26`, `err gen sine f must be 130 Hz ... 200 kHz`, `err gen sine needs Arduino core 3.x`).
- **ETS follows a drifting source.** The sine's oscillator drifts by 100–290 ppm during one 96 ms record, which smeared the single-period fold (neighbour spread 10 / 26 / 35 / 55 mV at 5 / 20 / 50 / 100 kHz). `etsTrack` / `etsDrift` take each reading's cycle position from smoothed trigger-level crossings and use them only when they fold at least 30 % thinner than one period; steady square waves are never tracked, so their results are unchanged. Spread on the board is now 2 / 4 / 7 / 13 mV. The Acquire line reports the drift.
- verify.html test **F4** (sine + ETS); learn.html section "Sine waves, and sources that drift" with figure 15 drawn from the recorded data; self-test now 40 checks (sine rebuilt from slow samples, drift smears a fold, following a drifting source).

### Tested on the board
- Normal vs ETS on the sine: at 50 kHz Normal has 5 readings per period (polygon, Pk-Pk 1.465 V), ETS a smooth sine (Pk-Pk 1.565 V, steps 25 ns); 100 kHz works (2.5 readings per period); 120 kHz is refused ("signal too fast"). Squares re-checked with the new app: 20 011 Hz rise 27.8 ns, 30 901 Hz rise 21.6 ns, 10 000 Hz "locked, little gain".
- Not tested: ETS sine on two channels, a 10 kΩ ETS rise.

## 1.7.0 (2026-11-27), firmware 1.4.5 (unchanged)

### Added
- **Acquire → ETS (equivalent-time sampling).** For repeating signals: the board takes its longest record at full speed (24 000 readings, 96 ms at 250 kSa/s with one channel), the browser measures the signal's period from the trigger-level crossings (line fit, then the period that folds thinnest, to about 0.2 ppm) and places every reading at its position inside one period. The edge of the generator through 1 kΩ is drawn with points 10.5 ns apart on the test board (rise 27–32 ns = the input RC, 2.2 × 1 kΩ × 14 pF). Time bases 50 ns/div … 2 µs/div are offered only in ETS. Sa shows the equivalent rate ("94.9 MSa/s ETS"); the Acquire line shows period, points per period and step. Warnings in the status chip: locked (little gain), not repeating, too few periods, level outside, signal too fast, record gap; then the plain record is shown. Needs the DMA engine. Algorithm: reference §3.7.
- **learn.html — "How a scope works"**: a beginner's tour with 14 computed diagrams: the screen, the signal path, sampling, the ADC, the input RC (14 pF), aliasing, memory and update rate, trigger and hysteresis, acquire modes, and ETS (folding, period search, locking, limits, measured numbers). Linked from every document.
- Self-test: 5 ETS checks (period to 1 ppm, edge rebuilt from 4 µs samples, locked signal recognised, noise and too few periods refused, jitter widens the edge as theory predicts). 37 checks in all.

### Changed
- Reference §11 and spec table: the ADC input was measured (flat within 0.25 dB to 200 kHz through 1 kΩ; single pole at ≈ 116 kHz through 100 kΩ; ≈ 14 pF).
- Switching away from ETS returns a time base faster than 5 µs/div to 5 µs/div.

### Guide 1.9.0
- New test F3 (ETS on GPIO25 → 1 kΩ → GPIO34, with test-board numbers) and its record-sheet row.

## 1.6.11 (2026-11-27), firmware 1.4.5 (unchanged)

### Measured for the documentation
- Input step response with ETS: rise 26 ns (1 kΩ), 236 ns (10 kΩ), 2.55 µs (100 kΩ) = 2.2 × R × 11–12 pF (the frequency-response fit gives ≈ 14 pF).
- ADC noise on a steady 1.652 V: 4.4 mV RMS at 139 kSa/s, 2.7 mV at 23 kSa/s, 0.6 mV in Hi-Res (25 readings per point).
- ETS on a 30.9 kHz square: 2 001 dots (25 ns) at 5 µs/div, 1 187 (8.4 ns) at 1 µs/div, 185 (5.4 ns, the 6 000-bin limit) at 100 ns/div.

### Fixed
- Text streams (ScopeProbe, plain `Serial.print` lines): the top bar said "Text stream · 0 value columns" until something else refreshed it. It is now updated when the first value arrives (and when the column count grows). Found by running H1 on the test board through tools/remote.

### Added
- tools/remote: connects to boards that send text streams (no start-up report) instead of waiting for a hello.

### Guide 1.8.3 (H1, found on the test board)
- H1: read τ on the **discharge** (37 % of the start value). A new electrolytic capacitor leaks, so the charge levels off near 2.0 V (not 3.1 V) and reaches 63 % after about 5.5 s (not 10 s). Test-board numbers added: discharge τ 10.5 s with 100 kΩ and 100 µF.

## 1.6.10 (2026-11-26), firmware 1.4.5 (unchanged)

### Added
- **tools/remote** — remote test harness. Runs the unmodified app in an automated Edge/Chrome window (Playwright) connected to the real board through a Web Serial stand-in and a local WebSocket bridge, and operates every control with real clicks and key presses. Command files in, results/screenshots out; also a simulated board (`--sim`) for testing without hardware. See tools/remote/README.md.

### Measured for the documentation
- Input step response with ETS: rise 26 ns (1 kΩ), 236 ns (10 kΩ), 2.55 µs (100 kΩ) = 2.2 × R × 11–12 pF (the frequency-response fit gives ≈ 14 pF).
- ADC noise on a steady 1.652 V: 4.4 mV RMS at 139 kSa/s, 2.7 mV at 23 kSa/s, 0.6 mV in Hi-Res (25 readings per point).
- ETS on a 30.9 kHz square: 2 001 dots (25 ns) at 5 µs/div, 1 187 (8.4 ns) at 1 µs/div, 185 (5.4 ns, the 6 000-bin limit) at 100 ns/div.

### Fixed
- Test hook `window.__scope.S` went stale after "Reset all settings" (the reset replaces the settings object); it is now a getter. No effect on normal use.

### Guide 1.8.2 (corrections found by running stages E–G through tools/remote on the test board)
- E2: a hidden trigger source halves the Sa value only at fast time bases (where the ADC sets the rate), not at 1 ms/div.
- E3: with Position +5 ms, B rises and then falls again about 8.4 ms after t = 0 (the generator switching off).
- F1: missing pulses in Normal at 1 kSa/s are all-or-nothing per capture (generator and ADC share the crystal), not scattered.
- F2: Hi-Res cannot lower the noise at 100 µs/div with two channels (already at the maximum sample rate); Average's floor is set by B's remaining slope. Numbers from the test board added.
- G2: M1 and M2 peaks read about 14 µA low because B's start lies below the ADC floor; numbers from the test board added.
- G3: use CH1 Max, not Peak-peak, as ΔV (the floor hides the bottom 0.14 V of the swing; Peak-peak gave a false +15 % failure).

### Guide 1.8.1

- verify.html E3: the pass text said B sits on the ADC floor for most of the pre-trigger screen; the left edge actually shows the end of the previous discharge (about 0.6–0.7 V, falling). Found by the protocol-level stage E test on the board.
- verify.html E2: A's jump before t = 0 is 1.4–1.7 ms depending on the capacitor (1.60 ms measured with 115 nF).

## 1.6.9 (2026-11-26), firmware 1.4.5 (reflash needed for the Hi-Res fix)

### Measured for the documentation
- Input step response with ETS: rise 26 ns (1 kΩ), 236 ns (10 kΩ), 2.55 µs (100 kΩ) = 2.2 × R × 11–12 pF (the frequency-response fit gives ≈ 14 pF).
- ADC noise on a steady 1.652 V: 4.4 mV RMS at 139 kSa/s, 2.7 mV at 23 kSa/s, 0.6 mV in Hi-Res (25 readings per point).
- ETS on a 30.9 kHz square: 2 001 dots (25 ns) at 5 µs/div, 1 187 (8.4 ns) at 1 µs/div, 185 (5.4 ns, the 6 000-bin limit) at 100 ns/div.

### Fixed
- **Hi-Res averaged raw ADC codes instead of voltages** (firmware). The ESP32's calibration table is a straight line up to code 2880 (about 2.5 V) and bends above it, so when a point's readings spanned that region, the average code did not give the average voltage. Seen in D5: a 1 kHz 0–3.3 V square read 1.80 V in Hi-Res instead of 1.62 V (the mean of its clipped levels, which Normal mode showed). The firmware now averages millivolts (each reading through the calibration table) and sends the fractional code whose table value is that average, so the protocol is unchanged. Block (both engines) and roll Hi-Res. Signals that stay below about 2.5 V were never affected. Confirmed by porting Espressif's line-fitting calibration: for the test board it predicts 1834 mV for the old average, which is the 1.801 V seen after the two-point correction.
- **Trigger source switched off** (browser). The board was told to trigger on the first channel that was on, so the picture was triggered by the wrong signal while the status said "trig ch off". The source channel is now acquired but not shown (as a bench scope still triggers on a channel that is not displayed); the status reads "Trig'd · CHn hidden" and its tooltip says that the hidden channel shares the sample rate.
- **Stack layout**: only the grid of the selected trace had volt labels. Every grid now shows its own scale (the selected trace's if it is in that grid, otherwise the grid's first trace). Split behaves the same way.

### Changed
- Layout buttons have tooltips; Split's says it looks like Single while no math trace is on (it splits channels from math traces).
- Firmware header comment: the DMA engine's real ceiling on a classic ESP32 is about 250 kSa/s (the driver accepts up to ~1.7 MSa/s but repeats results above that).
- Verification guide 1.8: stages E–I rewritten with fuller step-by-step instructions (about three times as many words), a new "Where the controls are" table, E5 and F1 now run on the test RC circuit without rewiring, F2 measures noise on a flat part of the curve, E2 checks the hidden trigger source, outdated status note replaced, D5 Hi-Res expectation corrected.

### Tests
- PC harness check 14: with a bent calibration table (MOCK_CURVE), a 10 kHz square clipped at both rails averages to the mean of the rail voltages in block (DMA and analogRead) and roll Hi-Res, not to the voltage of the mean code; a steady input is unchanged. Whole harness passes. Firmware compiles and links without warnings on cores 3.3.12 and 4.0.0.
- Browser (demo board): trigger on a hidden CH2 sends both channels and locks the picture to CH2's edge; Stack shows labels on every grid. Self-test 32/32.

## 1.6.8 (2026-11-26), browser only (firmware 1.4.4, no reflash)

### Measured for the documentation
- Input step response with ETS: rise 26 ns (1 kΩ), 236 ns (10 kΩ), 2.55 µs (100 kΩ) = 2.2 × R × 11–12 pF (the frequency-response fit gives ≈ 14 pF).
- ADC noise on a steady 1.652 V: 4.4 mV RMS at 139 kSa/s, 2.7 mV at 23 kSa/s, 0.6 mV in Hi-Res (25 readings per point).
- ETS on a 30.9 kHz square: 2 001 dots (25 ns) at 5 µs/div, 1 187 (8.4 ns) at 1 µs/div, 185 (5.4 ns, the 6 000-bin limit) at 100 ns/div.

### Fixed
- **Trigger level outside the ADC range triggered anyway.** The browser clamped a level above full scale (3.155 V on the test board) to code 4095, and one below 0 V to code 0. A signal that clips reaches those codes, so it triggered on every edge with the level marker drawn above (or below) the trace — seen with the 26 Hz generator square at 3.71 / 3.80 V. Now such a level is sent as a value no sample can reach (beyond the range by more than the hysteresis): Normal waits and Auto free-runs, as on a bench scope with the level outside the signal. On the board (direct test, 26 Hz clipped square): old values 51/51 false triggers on both rails; new values 0 in Normal, Auto 0 of 36 marked triggered; in-range controls 51/51 on a real crossing; 0 CRC errors.

### Changed
- SINGLE lights up in its armed colour (orange) while pressed; other grey buttons still light up white.
- Body colours: only Neutral · red and Neutral · blue remain. A saved setting for a removed body falls back to Neutral · red. Screen colours are unchanged.

### Tests
- Self-test: trigger level beyond the ADC range never triggers (32 tests).
- PC harness: check 13, levels above/below the range with a square clipped at raw 0 and 4095, both engines, all edges, Normal and Auto.

## 1.6.7 (2026-11-26), browser only (firmware 1.4.4, no reflash)

- Raised buttons redrawn without borders: no outline on any raised button, segmented group or stepper; face and 3 px bottom strip are painted to the outer edge, so the strip follows the rounded corners. Segments and stepper parts sit 1 px apart instead of being divided by lines. Sizes and positions unchanged.
- Pressed feedback: standard grey buttons (AUTO, FORCE, Reset, steppers, unselected segments, …) take the selected-option look while held (white with black text on the neutral bodies, the accent colour on the others).
- No hover effects on the raised bodies (buttons, dropdowns, Manual, tabs). Keyboard focus still shows its outline.

## 1.6.6 (2026-11-25), browser only (firmware 1.4.4, no reflash)

- Raised buttons redrawn: no CSS border any more. The outline and the bottom strip are both inset shadows, the strip on top, so the outline runs down each side to the strip and the strip rounds the bottom corners (no border line under the strip, no diagonal joins at the corners, also on hover and on Connect). Segmented groups and −/+ steppers: the group has no border; its buttons draw the outline and strip. Every button and group keeps its size and position (checked against 1.6.5 on every tab).
- Pressed: standard grey buttons (AUTO, FORCE, Reset, 0, steppers, unselected options, …) take the selected-option look while held: white with black text on the neutral bodies, accent colour on the bench-inspired bodies. RUN/STOP, SINGLE and Connect keep their own colours.
- Neutral red/blue: strip on inactive buttons lightened from #111111 to #1b1b1b (darker than the face #2a2a2a, lighter than the panel #141414) so it no longer disappears into the background; Connect strip #23080d (red) / #091428 (blue).

## 1.6.5 (2026-11-25), firmware 1.4.4 (reflash needed)

Matrix test on the test board (direct over USB): generator 50 Hz / 1 kHz / 10 kHz into CH1, CH2 pulled to GND, 2 and 3 channels, 20 µs/div … 50 ms/div, Normal / Auto / Peak, 15 s each.

### Firmware 1.4.4
- **Trigger point fixed when points are decimated (D > 1).** The trigger examines every conversion, but marked the point whose group contained the crossing; in Normal that point shows the group's first conversion, still before the edge, so the picture was placed up to one point late. Common since 1.4.3's 40 kSa/s floor (2 channels at 10–50 ms/div: 1–21 % of captures on the crossing); Hi-Res had it before. Now the trigger point is the first point whose value is past the level, and the browser interpolates the crossing as with D = 1. On the board: every capture on the crossing (63/63, 21/21, 145/145).
- Commands: only printable characters are kept, so bytes from a board reset or a line break no longer turn a command into `err unknown command`; the error now quotes what it received.

### Tests
- PC harness: check 12, trigger on the crossing with D = 7 (Normal, 1 and 2 channels) and Hi-Res (fails on 1.4.3, passes on 1.4.4).

## 1.6.4 (2026-11-25), firmware 1.4.3 (reflash needed)

Tested on the test board (ESP32-D0WD, core 3.3.12) by running the D2 test and two ADC-clock sweeps directly over USB.

### Firmware 1.4.3
- **Root cause of the slow-time-base stall found:** the ADC sometimes does not start at all at slow ADC clocks (always 0 results after the start). Measured: 48 % of starts at 20 kHz, 32 % at 20.8 kHz, 0.4 % at 21.7 kHz; at 23 kHz none with short captures but up to 76 % after the long idle gap of a 0.5 s capture; none from 27.6 kHz to 100 kHz (6000+ starts). Memory auto runs 10–100 ms/div at 23 kHz, which is why those time bases stopped.
- **The ADC clock never goes below 40 kSa/s** (N ≤ 125). Slower point rates keep every D-th conversion (e.g. 23.04 kSa/s = 161.3 kHz ÷ 7), so timing stays exact. 5 ms/div becomes 27 778 Sa/s instead of 27 624 (0.5 %; the frame header carries the exact interval).
- **Start-up probe** begins at 40 kSa/s instead of 20 kSa/s and starts a rate once more if it delivers nothing (a failed first start used to turn DMA off).
- Result on the test board: D2 at 5, 10, 50 (Normal and Auto) and 100 ms/div, 1320 captures, no stall and no watchdog event (1.4.2 needed 50 restarts in the same test). The 1.4.2 watchdog stays as a safety net.

## 1.6.3 (2026-11-25), firmware 1.4.2 (reflash needed)

From the 1.6.2 hardware report (D1, D2).

### Firmware 1.4.2
- **DMA no-data watchdog.** On the test board the DMA engine stopped after a few captures at 10 ms/div and slower (23 kSa/s): no more frames, in Normal and in Auto. The capture loop had no timeout, so it waited for ever. Now 10 conversion frames without a result (at least 100 ms) count as a stall: restart the ADC (twice), reload the configuration, recreate the driver, and after a fifth stall in a row switch to analogRead with an error message. Each step is logged (`dma: no results …`). Roll mode recovers the same way and flags the gap. The root cause is not known yet; the log lines will show how often it happens and whether the ADC stops at start or partway.
- A failed ADC start no longer retries silently for ever; it goes through the same steps.

### Documents
- Verification guide 1.6: D1's meter-only duty check rewritten as steps with expected readings (the generator's High mode only measures V<sub>high</sub>); D2 has a 2-minute endurance step at 50 ms/div and 10 ms/div.
- Reference §3.6: the watchdog and its log lines.

### Tests
- PC harness: the simulated ADC can now stall (`MOCK_STALL`); new checks for a one-off stall, a stall that needs a new driver, a permanent stall (falls back to analogRead) and a stall in roll mode.

## 1.6.2 (2026-11-25), firmware 1.4.1 (no reflash)
- **Neutral · red is the default** body and screen (saved choices are kept).
- **Raised buttons** on the neutral and bench-inspired bodies (Lab grey, Charcoal, Vintage blue-grey, Instrument beige, Safety yellow): a darker strip along each button's bottom edge; the selected option in a group is filled (white with black text on the neutral bodies, the accent colour elsewhere). Tabs and channel buttons keep their underlines. Colours only: sizes and positions are unchanged.

## 1.6.1 (2026-11-25), firmware 1.4.1 (no reflash)
- Two more colour sets, each for Body and Screen: **Neutral · red** and **Neutral · blue**. The standard dark greys without a tint; every control highlight in the panel is white; only the name in the top bar and the Connect button carry red or blue. Neutral · red screen: yellow / green / blue / red channels; Neutral · blue screen: the standard yellow / cyan / magenta / green.

## 1.6 (2026-11-25), firmware 1.4.1

From the 1.5 hardware report.

### Firmware 1.4.1 (reflash needed)
- **Auto trigger back to the fixed bench timeout** (0.6 screen, 50 ms … 2 s). 1.4.0's learned timeout made Auto lock onto anything slow, such as a potentiometer turned by hand. Slow signals: use Normal, as on a bench scope.

### Browser
- **Colours split into Body and Screen** (Display tab), chosen independently. Body: Dark or Light with a green, blue or amber accent, plus Lab grey, Charcoal, Vintage blue-grey, Instrument beige and Safety yellow. Screen: the same six standard sets, plus Midnight, Graphite, Green phosphor CRT, Amber CRT and Monochrome LCD. Channel colours belong to the screen and are used for the panel labels too; RUN/STOP colours are fixed. Only the look changes. A saved 1.4/1.5 theme is carried over.
- **Trigger moved next to Acquire**: the tab is now *Trig/Acq*; Scope keeps Horizontal and Channels & Math.
- Log: text from the board's boot ROM (sent at a different baud rate, so it arrives as garbage) is no longer shown.
- Demo: virtual DMA engine at 250 kSa/s, matching the test board.

### Hardware results (test board, ESP32-D0WD, core 3.3.12)
- B4: DMA probe max **250 kSa/s** in three runs (about 11 × analogRead), words swapped. Faster rates were delivered on time but 50–83 % of the results were repeats (conversions not finished).
- C3d: DMA and analogRead give the same DC voltages.
- D6: 10 kHz square reads 10.00 kHz (σ 0), 50 % duty, samples in order; Rise 3.2 µs = 0.8 sample interval (the edge is faster than one sample). 100 kHz reads μ 99.2 kHz with large σ (2.5 samples per period).
- E5: triggering works in both engines.

### Documents
- Manual §6.13 Colours; tab legend; Auto description; ADC rate. Reference §3.3 (Auto), §3.6 (hardware results; examples recomputed for 250 kSa/s), spec table, Nyquist paragraph. Verification guide 1.5: B4 and D6 pass levels for 250 kSa/s; E5 now compares Auto and Normal.

## 1.5 (2026-11-25), firmware 1.4.0

From the hardware report on trigger reliability and fast signals.

### Firmware 1.4.0 (reflash needed)
- **DMA acquisition engine** (Arduino core 3.x): the ADC converts continuously in hardware (ESP-IDF's ADC continuous mode: the SAR ADC clocked by I2S0, results by DMA) and the CPU only processes the results. Instead of about 22 kSa/s with `analogRead()`, up to the rate the board passes at start-up, expected around 1 MSa/s or more, shared by the channels. Rates are 5 MHz / N, where the I2S clock divider is exact.
  - **Start-up probe** (about 0.5 s): runs a three-channel pattern at 20 k … 1.667 MSa/s, measures the delivered rate and counts invalid and repeated conversions using the channel tag in every result; the engine's maximum is the fastest rate up to which all pass. Reported in the hello frame (`dma`) and as a `dma probe:` line in the log.
  - **Word order**: the ESP32's I2S stores 16-bit results with each pair swapped; the probe detects it and the engine undoes it.
  - **Conversions → points**: Normal keeps one conversion per point (slowest ADC clock that gives the rate), Hi-Res averages all conversions in the point (fastest clock: e.g. 125 per point at 10 ms/div), Peak keeps their min/max.
  - **Trigger on every conversion** of the trigger channel, before averaging, like a bench scope's trigger system: it now also works in Peak mode when a point's band straddles the level.
  - Lost results restart the capture before the trigger (up to 3 times) or set the GAP flag; roll mode keeps the time axis right after a loss.
  - The analogRead engine stays: Acquire → **ADC** selects it, for comparison and as the fallback (core 2.x, or a failed probe).
- **Auto trigger adapts to slow signals.** The fixed timeout (0.6 screen, at least 50 ms) made any signal slower than 20 Hz at fast time bases come out mostly untriggered, as on a bench scope. Now, while real triggers keep coming, Auto waits 1.5 × their spacing (at most 2 s), and after a first trigger up to 1 s; one forced capture returns to the base timeout. Normal mode is unchanged.
- CFG accepts `eng=dma|cpu`; the reply reports `eng`, and for DMA the ADC rate `F` and conversions per point `D`.

### Browser
- Acquire → **ADC**: DMA (fast) / analogRead. The top bar shows the engine's maximum rate.
- Time/div down to **5 µs/div**; the fastest step offered is the one that still has about 10 samples per screen with the active engine.
- The planner uses the DMA maximum (no 12 % software-timing margin); the acquire line shows the ADC rate and conversions per point.
- Board restarts are recognised by the board's start time (now − uptime) rather than "uptime under 5 s", so a hello that only answers ID right after power-up is not mistaken for a restart.
- Captures flagged GAP (lost samples) are noted in the log.
- Demo: a virtual DMA engine at 1.25 MSa/s.

### Documents
- Reference §3.6 (new): the DMA engine — what ESP-IDF's source and published reports establish (clock, data format, word swap, conversion limit), the probe, the conversion-to-point plan with examples, losses, and what is not yet verified. §3.3: adaptive Auto, trigger on raw conversions. §11: sample rate vs analogue bandwidth with DMA.
- Verification guide: **B4** (probe), **C3d** (DMA and analogRead agree on DC), **D6** (10 kHz / 100 kHz from the generator: frequency, duty, word order, edge speed), **E5** (Auto on a 5 Hz signal).
- Manual: ADC setting, time base range, Auto on slow signals, troubleshooting.

### Testing
- Firmware compiled and linked with the real toolchain and ESP-IDF 5.5.5 libraries of Arduino core 3.3.12, `-Wall -Wextra`, no warnings.
- DMA engine tested on a PC against a simulated ADC (word pairs swapped, conversions repeated above 1.3 MSa/s, signals on absolute time): probe result and swap detection, 1.25 MSa/s timing and edge order, two channels without mix-up, Hi-Res noise reduction (σ 2.5 → 0.23 codes with D = 125), Peak band and raw trigger, roll continuity, Auto forced and learning on a 5 Hz signal, switching engines. The analogRead engine's output is unchanged (block and roll compared with 1.3.2).
- Not yet on hardware: see verification tests B4, C3d, D6, E5.

## 1.4 (2026-11-24)

From the third hardware test report (stage C).

### Firmware 1.3.2 (reflash needed)
- **Fix: a low-frequency square wave reset the board.** At 2 Hz the board restarted with reset reason *watchdog* (core 3.3.12), when the LEDC peripheral was set to its largest resolution. Below 100 Hz the square wave is now made by a timer callback (edges scheduled from the ideal time, so no drift); from 100 Hz LEDC is used with at most 14 bits of resolution. Duty 0 % or 100 % gives a constant level.
- Reset reasons distinguish `int_wdt`, `task_wdt` and `watchdog`.

### Firmware 1.3.1 (reflash needed)
- The hello frame reports **why the chip last started** (`rst`: poweron, external, panic, watchdog, brownout, …) and its uptime (`up`).
- **Fix (browser): the generator could not be switched on if the board restarted.** Every hello frame was treated as a new connection, so the connect-time safety rule ("generator off") ran again and the message *Generator output is off after connecting* appeared. Now only the first hello of a connection does that; a later hello from a freshly started board is reported as **"The board restarted"** with its reason (e.g. brown-out), and the generator setting follows the board (off). If you see this when turning the generator on, check its wiring for a short (always use the series resistor).

### Firmware 1.3.0, included (reflash needed)
- **Trigger Edge = Both locked onto rising edges** at some time bases (seen at 500 µs–5 ms/div). The firmware re-arms after an exactly repeatable delay, so on a periodic signal the same edge came first every time. In RUN mode Both now prefers the edge opposite to the previous capture's when it occurs within one capture length. Measured on the virtual board: 1849 rising / 151 falling before, 1000 / 1000 after (1 ms/div). The demo has the same fix.

### Interface
- **Tabs** instead of one long scrolling column: Scope (horizontal, trigger, channels & math), Acquire, Measure (+ cursors), Display (+ FFT, theme), Gen, Data (export, calibration, log).
- **Resizable side panel**: drag the divider (double-click resets). On a wide panel, the groups of a tab sit side by side.
- **Less text on screen**: explanations shortened to a few words (roll note, generator, acquire summary, calibration, tooltips, messages). The trigger badge says **Auto** (was "Auto: no trigger").
- **ADC calibration display**: the heading shows whether a calibration is active, with gain and offset; the fields keep the points it was made from (also after a reload) with the date; a **CAL** tag appears in the status bar while one is active.

### Themes
- **Display → Theme**: Dark, Light, Phosphor, Graphite. One setting colours the whole page, including the screen drawing (grid, labels, cursors, screenshots).
- A channel has the same colour everywhere; outside the screen it appears as a coloured label with black or white text chosen for contrast.

### Vertical
- **Volts/div zooms about the centre line**: the value under the centre line stays under it (the position is rescaled with the scale), so you can zoom in on any part of a signal without losing it.
- **Position range**: the limit was ±12 divisions, which at fine scales could not reach the signal while Autoset could. It is now a limit on the voltage at the centre line (±2 × full scale × probe, never less than ±12 divisions), so every scale can reach every voltage; the position box shows large values as whole divisions.

### Fixes
- The Acquire summary never showed its note for Average in roll mode (it checked the wrong mode name).

## 1.3 (2026-11-24)

From the second hardware test report.

### Safety
- **Reset all settings switched the signal generator on** (the default was a 200 Hz square wave on GPIO 25) and changed the Source box to Demo while still connected to the board. Now the generator's default is **off**, Reset keeps the connection (Source, Baud) and leaves the generator off. The demo switches its *virtual* generator on by itself.

### Modes, modelled on bench scopes
- **Horizontal → Mode: Y-T / Roll / X-Y**, like the time-mode menu of bench scopes. Roll can be chosen by hand at 50 ms/div and slower (choosing it at a faster time base sets 50 ms/div); the former roll setting is now **Auto roll** (Y-T and X-Y). X-Y moved here from Display → Layout.
- In Roll mode the trigger panel is dimmed with an explanation, the acquire panel says that Peak and Average are not used, and **SINGLE records one screen and stops**.
- **Status badges:** the first shows only the run control (RUN / SINGLE / STOP; it used to say ROLL too). The second shows the trigger status: Trig'd, **Auto: no trigger** (was just "Auto"), Wait, **Armed** (new settings, first capture pending), Roll, Stop, each with an explanation on hover.

### Fixes
- **Autoset** treated ADC noise as a signal (e.g. "triggered" on noise at 200 µs/div). It now needs an Amplitude above 100 mV. When it finds nothing, it really leaves the time base unchanged (it used to step it up to 100 ms/div while saying "unchanged"), and it never ends in roll mode.
- SINGLE in roll mode could fail to stop.
- Demo: slow time bases with no trigger never produced a capture.

### New
- **ADC calibration (Data panel):** a two-point gain/offset correction from multimeter readings (verification guide C3b). On the test board it reduced the error from 17–39 mV to within 3 mV. Stored apart from the settings.

### Documents
- Measured analogRead times for cores 3.3.12 / 4.0.0 / 2.0.17 (41 / 53 / 127 µs): core 2 is slower, not faster.
- Status badge tables, horizontal modes, autoset rules, calibration.

## 1.2.1 (2026-11-24)

- `platformio.ini`: **Upload now uploads only one firmware.** Without `default_envs`, the Upload button built and flashed every environment in turn (the last successful one won, and the next one failed because the port was busy). The default is `esp32dev`; pick `esp32dev-core2` or `esp32dev-latest` explicitly to try other cores.
- Platforms are pinned with their owner (`platformio/espressif32`), so the default no longer switches to the pioarduino platform once that is installed (both are called `espressif32`).
- The pioarduino environment is renamed `esp32dev-latest`: it currently brings Arduino core 4.0.0, not 3.x.
- Firmware 1.2.1: removed the `ADC_ATTEN_DB_11` deprecation warning under core 2.0.17.

## 1.2 (2026-11-24)

From the first hardware test report (ESP32 DevKit, Arduino core 3.3.12).

### Fixes
- **Persistence left grey "ghost" traces that never disappeared.** The canvas stores 8-bit transparency; many tiny fade steps round back to the same value. The fade now happens in steps of at least 12 %, and nearly transparent pixels are cleared every 0.5 s.
- **CLIP / floor markers made the channel chips jump around** with a large swinging signal. The marker now always takes the same space, and stays lit for 1 s after the last out-of-range sample (like an overload lamp).
- **Slow updates at 10–50 ms/div.** In Auto mode with no trigger (for example a DC level), each capture waited 2.5 screen widths before giving up. Now it waits 0.6 screen widths (at least 50 ms, at most 2 s): at 20 ms/div about 3 updates/s instead of 1.4. Block mode can never update faster than once per screen; see the new reference section 3.4.
- Settings were sent twice at connection (a second CFG/RUN after the calibration table). Now they are sent once, after the table.
- Dragging the screen by a few pixels left a tiny offset (e.g. "Delay −70.2 ns"). The position now snaps to 0 within 4 px.

### Acquisition: sample rate at slow time bases
- **Normal, Peak and Average now use deep memory** (Memory = auto): they keep the maximum sample rate as long as the capture fits in memory (24 000 values) and its transfer takes no longer than half a screen. Version 1.1 always used 1000 points, so from 10 ms/div down the rate halved with every step and fast signals aliased. Example (41.3 µs analogRead, one channel): 21.6 kSa/s at 50 ms/div instead of 2 kSa/s. Normal-mode roll uses up to 10 000 points per screen.
- **Hi-Res is now a true box-car average**: the firmware reads continuously during each point's whole interval and stores the average, in block and roll mode. Before, it averaged only a few readings at the start of each interval, which reduced noise but not aliasing. Hi-Res keeps about 1000 points per screen.
- Memory menu gains 16000; the acquire panel shows how many readings each Hi-Res point averages.

### Changes
- **Roll mode threshold** is now a choice: off, 50, 100 (new default) or 200 ms/div.
- **Copy log** button: copies the last 300 log lines with line breaks (selecting the log text joined the lines). Settings commands appear as one short readable line.
- **Baud mismatch warning**: if the browser's Baud differs from the firmware's, a message says so.

### Firmware 1.2.0
- Serial speed is set by `DSO_BAUD` in `platformio.ini` (`build_flags`), next to `monitor_speed`. (Changing only `monitor_speed` never changed the firmware's speed.)
- Hi-Res averages every reading in each point interval (block and roll); the `os` parameter is accepted but no longer used.
- `platformio.ini` has three environments: `esp32dev` (default, official platform 8.x = Arduino core 3.3.x), `esp32dev-core2` (core 2.0.17) and `esp32dev-latest` (pioarduino, currently core 4.0.0). Use them to compare `analogRead()` speed, which sets the maximum sample rate: 41.3 µs was measured with core 3.3.12.

### Documents
- Reference: new section on update rate (frames/s), corrected auto-trigger timeout, roll threshold, measured ADC floor/ceiling and analogRead time.
- Verification guide: B2 criterion updated with the measured core 3 value; stage C states clearly that its tests are steady (DC) readings.

## 1.1 (2026-11-23)

### Measurements
- Statistics now show the standard deviation σ alongside μ, min, max and n. They use Welford's method, so they stay accurate over millions of values.
- Statistics restart automatically when a setting that changes the numbers changes (time base, position, channels, math, acquisition, trigger). Nothing is collected while stopped.
- New *Readout* setting: numbers refresh live, 4 × per second (default) or 1 × per second, like a bench scope. Statistics still use every acquisition.
- Measurement menu explains Max/Min vs Top/Base; "Amplitude" is labelled "Amplitude (Top − Base)". Peak-to-peak is labelled Pk-Pk (it is not always volts).
- The Measure panel is open by default.

### Safety and accuracy
- The signal generator output is switched **off** every time the scope connects to a real board (it used to start a 200 Hz square wave on GPIO 25).
- Channels show a red **CLIP** marker when the pin reaches the top of the ADC range, and *floor* at the bottom. In those ranges the reading is not the real voltage.
- Trigger interpolation: the trigger point is placed at the exact level crossing between samples. This removes up to one sample of left-right jitter.
- Generator: the PWM resolution is chosen so the frequency is accurate to about 0.01 % up to ~20 kHz (it used maximum resolution before, which could be off by up to ~0.3 %). The board reports the frequency it actually set.
- The status bar shows a count of damaged (CRC-failed) frames, if any.

### Fixes
- Math expressions: two values without an operator (`2 3`, `2v1`) were silently read as `23`. They are now rejected with "syntax error".

### Documents
- The manual is split into a user guide (`manual.html`), a technical reference (`reference.html`), a verification guide (`verify.html`) and a self-test page (`tests.html`).
- The reference documents every math function and operator, every measurement formula, the sample-rate rules, and the binary protocol byte by byte with a worked example.
- `tools/dso_read.py`: an independent Python implementation of the protocol, tested against the firmware's real output.
- Removed wording specific to the original author's setup; the probe example is now a generic RC demo.

### Firmware 1.1.0
- Generator frequency precision and `actual=` report (see above). Version bump.
- Compiled on a PC test harness for Arduino core 2.x and 3.x code paths with `-Wall -Wextra` (no warnings), and its frames decoded by both the browser parser and `tools/dso_read.py`. **Not yet built with the real ESP32 toolchain or run on hardware.**

## 1.0 (2026-11-22)
- First version.
