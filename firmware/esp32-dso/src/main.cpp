/*
 * ESP32-DSO firmware v1.5.2
 * Turns an ESP32 DevKit (classic ESP32, WROOM-32) into the acquisition front end
 * of the browser oscilloscope (index.html). It samples up to 4 ADC1 pins,
 * triggers on the chip, and sends binary frames over USB serial at 921600 baud.
 *
 * Works with Arduino-ESP32 core 2.0.x and 3.x. Two acquisition engines:
 *   dma : ADC continuous mode (I2S + DMA); core 3.x (ESP-IDF 5) only. The driver accepts up to ~1.7 MSa/s,
 *         but a classic ESP32 delivers new conversions only up to about 250 kSa/s in total (above that it
 *         repeats results). A start-up probe measures what this chip really delivers and sets the maximum.
 *   cpu : analogRead() in a timed loop, ~24 kSa/s; all cores, and the fallback.
 *
 * Modes
 *   Block  : records `pts` points around a trigger (pre-trigger memory), like a DSO.
 *   Roll   : continuous stream for slow timebases (no dead time, browser scrolls).
 * Acquisition
 *   normal : one reading per point
 *   peak   : min/max of all readings taken during each point interval (catches glitches)
 *   hires  : average of every reading taken during each point interval (box-car filter: less noise,
 *            more effective bits, and signals faster than the sample rate are suppressed instead of aliasing).
 *            Since 1.4.5 the readings are averaged in millivolts (through the calibration table), not as raw
 *            codes: the table is not a straight line, so the average of codes is not the average voltage
 *            when a point spans a large swing (a 0-3.3 V square read 1.80 V instead of 1.62 V).
 * Signal generator
 *   PWM / square wave, or a steady HIGH/LOW level, on one output pin (for test signals).
 *   Since 1.5.0: SINE wave from the chip's cosine generator + 8-bit DAC, on GPIO25 or GPIO26 only (core 3.x).
 *   1.5.1: sine minimum 135 Hz (130 Hz is below one frequency step of the cosine generator and gave no output).
 *   1.5.2: GEN, FORCE and PING no longer restart a running capture (see readCommands): SINGLE, then generator
 *   High or Low, catches the step. FORCE acts at once.
 *   "GEN pin=25 mode=sine f=1000 a=6 o=0": f 135 Hz ... 200 kHz, a = amplitude attenuation in dB (0, 6, 12, 18;
 *   0 = full 0...3.3 V swing, 6 = half, ...), o = DC offset in DAC codes (-128...127). The cosine generator runs from
 *   the internal 8 MHz RC oscillator, so its frequency is only about +-5 % accurate and drifts with temperature,
 *   but it is independent of the ADC clock (a signal the ADC can not lock to).
 *
 * Protocol (both directions documented in manual.html):
 *   PC -> ESP32 : text lines  "ID", "CFG k=v ...", "RUN", "STOP", "SINGLE", "FORCE", "GEN k=v ..."
 *   ESP32 -> PC : frames [A5 5A][type][1][len u32][payload][crc16]
 *
 * SAFETY: ADC pins accept 0 ... 3.3 V only. Never exceed 3.6 V or go below -0.3 V.
 */
#include <Arduino.h>
#ifndef HOST_TEST
#include "esp_timer.h"
#ifndef HOST_TEST
#include "esp_system.h"
#endif
#endif

#ifndef ESP_ARDUINO_VERSION_MAJOR
#define ESP_ARDUINO_VERSION_MAJOR 2
#define ESP_ARDUINO_VERSION_MINOR 0
#define ESP_ARDUINO_VERSION_PATCH 0
#endif

#if ESP_ARDUINO_VERSION_MAJOR >= 3
#define DSO_DMA 1                    // ADC continuous (DMA) engine: ESP-IDF 5 driver (host tests use a mock)
#endif

#if ESP_ARDUINO_VERSION_MAJOR >= 3 && !defined(HOST_TEST)
#include "driver/dac_cosine.h"
#define DSO_SINE 1                   // sine generator (cosine generator + DAC): ESP-IDF 5 driver
#elif defined(HOST_TEST) && ESP_ARDUINO_VERSION_MAJOR >= 3
#define DSO_SINE 1                   // host tests: accepted, nothing is output
#endif

#if !defined(HOST_TEST)
#if ESP_ARDUINO_VERSION_MAJOR >= 3
#include "esp_adc/adc_continuous.h"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#else
#include "esp_adc_cal.h"
#endif
#endif

// ------------------------------------------------------------------ settings
#ifndef DSO_BAUD
#define DSO_BAUD 921600                                              // set in platformio.ini (build_flags)
#endif
static const uint32_t BAUD = DSO_BAUD;
static const uint8_t ADC_PINS[] = {36, 39, 32, 33, 34, 35};          // ADC1 only (ADC2 stops working with Wi-Fi)
static const uint8_t GEN_PINS[] = {25, 26, 27, 4, 13, 14, 16, 17, 18, 19, 21, 22, 23};
static const uint32_t MEM_WANT = 24000;                             // sample memory in 16-bit values
static const uint32_t STREAM_CHUNK = 128;                           // points per roll-mode packet
static const char *FW_VER = "1.5.2";

enum { M_AUTO = 0, M_NORMAL, M_SINGLE, M_ROLL };
enum { A_NORMAL = 0, A_PEAK, A_HIRES };
enum { G_OFF = 0, G_HIGH, G_LOW, G_PWM, G_SINE };
enum { E_CPU = 0, E_DMA };
enum { F_TRIG = 1, F_FORCED = 2, F_PEAK = 4, F_SLOW = 8, F_SINGLE_DONE = 16, F_GAP = 32 };
enum { FT_HELLO = 'H', FT_LUT = 'L', FT_BLOCK = 'B', FT_STREAM = 'S', FT_TEXT = 'T' };

// ------------------------------------------------------------------ hardware access
static uint32_t cpuHz = 240000000UL;
static inline uint32_t cyc() { return ESP.getCycleCount(); }
static inline int64_t usNow() { return esp_timer_get_time(); }
static inline uint16_t adcRaw(uint8_t pin) { return (uint16_t)analogRead(pin); }

// Serial TX buffer: use setTxBufferSize() when the core has it (so roll mode never blocks)
template <typename S> static auto trySetTx(S &s, size_t n, int) -> decltype(s.setTxBufferSize(n), void()) { s.setTxBufferSize(n); }
template <typename S> static void trySetTx(S &, size_t, long) {}

// ------------------------------------------------------------------ state
struct Config {
  uint16_t id = 0;
  uint8_t nch = 1;
  uint8_t pins[4] = {34, 35, 32, 33};
  float rate = 20000;        // requested samples/s per channel
  uint32_t pts = 1000;       // points per channel per block
  uint32_t pre = 500;        // points before the trigger
  uint8_t mode = M_AUTO;
  char edge = 'r';           // r, f, b
  uint8_t src = 0;           // trigger channel index
  int32_t lvl = 2048 * 16;   // trigger level, raw 12.4 fixed point
  int32_t hys = 16 * 16;     // hysteresis, raw 12.4
  uint8_t acq = A_NORMAL;
  uint8_t os = 1;            // accepted for compatibility; Hi-Res now averages the whole interval (since 1.2.0)
  uint32_t autoMs = 100;     // auto-trigger timeout after pre-trigger memory is full
  uint8_t eng = E_CPU;       // acquisition engine (E_DMA after a successful start-up probe)
};
static Config cfg;
static uint8_t lastBothEdge = 0;   // 1 = rising, 2 = falling: the edge the previous 'both' capture used
static bool running = true;
static volatile bool forceFlag = false;
static uint16_t seq = 0;
static uint16_t *mem = nullptr;
static uint32_t memValues = 0;
static float treadUs = 10.0f;        // measured time of one analogRead()
static uint32_t perCyc = 0;          // block-mode sample period in CPU cycles (0 = as fast as possible)
static bool slowCfg = false;         // requested rate is faster than achievable
static float skewS = 10e-6f;         // time between the channels of one point (frame header)
static const char *calName = "default";

// roll-mode state
static bool streamInit = false;
static double nextUs = 0, perUs = 1000;
static uint32_t sIdx = 0, chunkFirst = 0, chunkN = 0;
static uint8_t chunkFlags = 0;
static int64_t lastSendUs = 0;

// ------------------------------------------------------------------ trigger (shared by both engines)
// Edge detection with hysteresis on the trigger channel. lo/hi = the point's smallest and largest value
// (equal except in Peak mode). Returns 0 (none), 1 (rising) or 2 (falling).
// Both edges: the capture loops re-arm after an exactly repeatable delay, so on a periodic signal every search
// would start at the same phase and find the same edge first. With preferOpposite the edge used by the previous
// capture is skipped (callers allow this for up to one capture length), so both edges are shown.
struct TrigDet {
  int32_t lvl, hys;
  char edge;
  bool armR, armF;
  TrigDet(int32_t l, int32_t h, char e) : lvl(l), hys(h), edge(e), armR(false), armF(false) {}   // C++11 (core 2.x)
  inline uint8_t step(int32_t lo, int32_t hi, bool preferOpposite) {
    bool hitR = false, hitF = false;
    if (edge != 'f') {
      if (lo < lvl - hys) armR = true;
      else if (armR && hi >= lvl) hitR = true;
    }
    if (!hitR && edge != 'r') {
      if (hi > lvl + hys) armF = true;
      else if (armF && lo <= lvl) hitF = true;
    }
    if (preferOpposite) {
      if (hitR && lastBothEdge == 1) { hitR = false; armR = false; }
      if (hitF && lastBothEdge == 2) { hitF = false; armF = false; }
    }
    return hitR ? 1 : hitF ? 2 : 0;
  }
};
// Auto trigger timeout, as on a bench scope: Auto waits cfg.autoMs (from the browser: 0.6 screen, 50 ms ... 2 s)
// after the pre-trigger memory is full, then captures anyway. Signals slower than that need Normal mode.
// (1.4.0 stretched the wait to the learned trigger spacing; removed again in 1.4.1 to keep bench behaviour.)
static inline int64_t autoWaitUs() { return (int64_t)cfg.autoMs * 1000; }

// ------------------------------------------------------------------ ADC calibration LUT (raw -> mV)
static uint16_t lut[4096];
static void buildLut() {
#if defined(HOST_TEST)
  // MOCK_CURVE=1: a bent table like a real ESP32's (raw 0 = 142 mV, raw 4095 = 3155 mV, middle about 180 mV
  // above a straight line), to check that Hi-Res averages millivolts and not raw codes
  const bool curve = getenv("MOCK_CURVE") != nullptr;
  for (int i = 0; i < 4096; i++) {
    const double x = i / 4095.0;
    lut[i] = curve ? (uint16_t)lround(142 + 3013 * (x + 0.06 * sin(M_PI * x))) : (uint16_t)(142 + i * 0.7357f + 0.5f);
  }
  calName = curve ? "host-curve" : "host";
#elif ESP_ARDUINO_VERSION_MAJOR >= 3
  adc_cali_handle_t h = nullptr;
  bool ok = false;
#if ADC_CALI_SCHEME_LINE_FITTING_SUPPORTED
  adc_cali_line_fitting_config_t c;
  memset(&c, 0, sizeof(c));
  c.unit_id = ADC_UNIT_1;
  c.atten = (adc_atten_t)3;           // 11/12 dB: 0 ... ~3.1 V
  c.bitwidth = ADC_BITWIDTH_12;
  ok = (adc_cali_create_scheme_line_fitting(&c, &h) == ESP_OK);
#endif
  for (int i = 0; i < 4096; i++) {
    int mv = 0;
    if (ok && adc_cali_raw_to_voltage(h, i, &mv) == ESP_OK) lut[i] = (uint16_t)mv;
    else lut[i] = (uint16_t)(142 + i * 0.7357f);
  }
  calName = ok ? "efuse" : "default";
#else
  esp_adc_cal_characteristics_t ch;
  esp_adc_cal_value_t v = esp_adc_cal_characterize(ADC_UNIT_1, (adc_atten_t)3 /* 11 dB, called ADC_ATTEN_DB_12 in newer IDF */, ADC_WIDTH_BIT_12, 1100, &ch);
  for (int i = 0; i < 4096; i++) lut[i] = (uint16_t)esp_adc_cal_raw_to_voltage(i, &ch);
  calName = (v == ESP_ADC_CAL_VAL_EFUSE_TP) ? "two-point" : (v == ESP_ADC_CAL_VAL_EFUSE_VREF) ? "efuse-vref" : "default";
#endif
}

// Hi-Res result: the average of `n` readings whose millivolts (lut[raw]) sum to `mvSum`, returned as the raw
// 12.4 code whose table value is that average (inverse of the browser's interpolating lookup, like
// DSP.mvToRaw16). The browser turns it back into the same millivolts, so the protocol is unchanged.
static uint16_t hiresCode16(uint64_t mvSum, uint32_t n) {
  if (!n) return 0;
  const uint64_t m16 = (mvSum * 16 + n / 2) / n;                    // average, mV x 16
  if (m16 <= (uint64_t)lut[0] * 16) return 0;
  if (m16 >= (uint64_t)lut[4095] * 16) return 4095 * 16;
  uint32_t lo = 0, hi = 4095;                                        // last lo with lut[lo] <= average
  while (hi - lo > 1) { const uint32_t m = (lo + hi) >> 1; if ((uint64_t)lut[m] * 16 <= m16) lo = m; else hi = m; }
  const uint32_t span = (uint32_t)(lut[hi] - lut[lo]) * 16;
  const uint32_t f = span ? (uint32_t)(((m16 - (uint64_t)lut[lo] * 16) * 16 + span / 2) / span) : 0;
  const uint32_t c = lo * 16 + (f > 16 ? 16 : f);
  return (uint16_t)(c > 4095 * 16 ? 4095 * 16 : c);
}

// ------------------------------------------------------------------ DMA engine: driver layer
// ADC1 conversions go to memory through I2S0 and DMA while the CPU only processes the results.
// From the ESP-IDF 5.5 driver source (esp_adc/adc_continuous.c, hal/adc_hal.c) and the ESP32 forum:
//  * F = 5 MHz / N. The I2S master clock is 32 x F, divided from 160 MHz, so these rates divide exactly.
//  * Each result is a 16-bit word: bits 15..12 = ADC1 channel, 11..0 = code.
//  * In 16-bit mono mode the ESP32's I2S stores every pair of words swapped (no hardware fix).
//    The probe below detects the order from the channel tags; dmaRead() undoes the swap.
//  * The ESP32 ADC pauses every few conversions unless the "conversion limit" is cleared after start;
//    IDF >= 5.4 does that. The probe measures the delivered rate, which shows any remaining loss.
#ifdef DSO_DMA
static const uint32_t DMA_CLK = 5000000;      // F = DMA_CLK / N
static const uint32_t DMA_NMAX = 250;          // 20 kSa/s, the driver's minimum
// Slowest ADC clock actually used: 40 kSa/s (N = 125). Measured on the test board, the ADC often failed to start
// below about 25 kSa/s (20 k: 48 % of starts, 23 k: up to 76 % after a long idle gap; 27.6 k and up: none in
// 1700+ starts). Slower sample rates keep every D-th result instead, which is exact and costs nothing.
static const uint32_t DMA_NSAFE = 125;
static const uint32_t DMA_FRAME = 512;         // bytes per conversion frame (256 results)
static const uint32_t DMA_POOL = 32768;        // driver buffer between DMA and this loop, bytes
static adc_continuous_handle_t dmaH = nullptr;
static bool dmaOk = false, dmaRun = false, dmaSwap = true;
static uint32_t dmaNmin = 0;                   // fastest divider that passed the probe (0 = none)
static uint32_t dmaN = DMA_NMAX, dmaD = 1;     // current divider; results per channel per output point
static uint8_t dmaPat[4];                      // ADC1 channel of each slot
static uint8_t dmaNpat = 0;
static volatile uint32_t dmaOvf = 0;           // pool overflows (results lost) since the last start
static uint16_t dmaBuf[DMA_FRAME + 2];         // read buffer: two frames plus a carried word
static uint16_t dmaCarry = 0;
static bool dmaHasCarry = false;
struct DmaProbe { uint32_t f; uint32_t rate; uint16_t dupPm, badPm; bool ok; };   // per-mille counts
static const uint8_t PROBE_N[] = {125, 50, 20, 10, 5, 4, 3};    // 40 k, 100 k, 250 k, 500 k, 1 M, 1.25 M, 1.667 MSa/s
static DmaProbe probeRes[sizeof(PROBE_N)];

static int adcChanOf(uint8_t pin) {           // ADC1: GPIO36 = ch0, 37 = 1, 38 = 2, 39 = 3, 32 = 4, 33 = 5, 34 = 6, 35 = 7
  switch (pin) {
    case 36: return 0; case 37: return 1; case 38: return 2; case 39: return 3;
    case 32: return 4; case 33: return 5; case 34: return 6; case 35: return 7;
    default: return -1;
  }
}
static bool IRAM_ATTR dmaOnOvf(adc_continuous_handle_t, const adc_continuous_evt_data_t *, void *) {
  dmaOvf = dmaOvf + 1;
  return false;
}
static bool dmaOpen() {
  adc_continuous_handle_cfg_t hc;
  memset(&hc, 0, sizeof(hc));
  hc.max_store_buf_size = DMA_POOL;
  hc.conv_frame_size = DMA_FRAME;
  if (adc_continuous_new_handle(&hc, &dmaH) != ESP_OK) { dmaH = nullptr; return false; }
  adc_continuous_evt_cbs_t cb;
  memset(&cb, 0, sizeof(cb));
  cb.on_pool_ovf = dmaOnOvf;
  adc_continuous_register_event_callbacks(dmaH, &cb, nullptr);
  return true;
}
static void dmaStop() {
  if (dmaRun) { adc_continuous_stop(dmaH); dmaRun = false; }
}
// No-data watchdog. On hardware the DMA has been seen to stop delivering results partway through captures at
// slow time bases (23 kSa/s), with adc_continuous_read() timing out from then on. The cause (driver or chip) is
// not known; a restart recovers similar stalls reported for other ESP32 chips. A stall = no result for 10
// conversion frames, at least 100 ms.
static uint32_t dmaStallN = 0;                 // stalls since start-up
static uint8_t dmaStallRow = 0;                // stalls without a good capture in between
static int64_t dmaStallLogUs = -10000000;     // time of the last stall report (first one always reported)
static inline int64_t dmaStallUs() {
  const int64_t frameUs = (int64_t)(DMA_FRAME / 2) * dmaN * 1000000LL / DMA_CLK;
  return frameUs * 10 > 100000 ? frameUs * 10 : 100000;
}
static bool dmaConfig(const uint8_t *pins, uint8_t n, uint32_t N) {
  dmaStop();
  if (!dmaH || n < 1 || n > 4 || N < 2 || N > DMA_NMAX) return false;
  adc_digi_pattern_config_t pat[4];
  memset(pat, 0, sizeof(pat));
  for (uint8_t i = 0; i < n; i++) {
    int ch = adcChanOf(pins[i]);
    if (ch < 0) return false;
    pat[i].atten = ADC_ATTEN_DB_12;           // 0 ... ~3.1 V, as in CPU mode
    pat[i].channel = (uint8_t)ch;
    pat[i].unit = ADC_UNIT_1;
    pat[i].bit_width = ADC_BITWIDTH_12;
    dmaPat[i] = (uint8_t)ch;
  }
  adc_continuous_config_t c;
  memset(&c, 0, sizeof(c));
  c.pattern_num = n;
  c.adc_pattern = pat;
  c.sample_freq_hz = DMA_CLK / N;
  c.conv_mode = ADC_CONV_SINGLE_UNIT_1;
#if !defined(ESP_IDF_VERSION_MAJOR) || ESP_IDF_VERSION_MAJOR < 6
  c.format = ADC_DIGI_OUTPUT_FORMAT_TYPE1;     // the only format on the ESP32 (ESP-IDF 6 chooses it itself)
#endif
  if (adc_continuous_config(dmaH, &c) != ESP_OK) return false;
  dmaN = N; dmaNpat = n;
  return true;
}
static void dmaStart() {
  if (!dmaH) { dmaRun = false; return; }
  adc_continuous_flush_pool(dmaH);           // drop results left from an earlier run
  dmaHasCarry = false;
  dmaOvf = 0;
  dmaRun = adc_continuous_start(dmaH) == ESP_OK;
}
// Read results into dmaBuf in time order; returns how many. Words are kept in pairs across reads (a lone
// word is carried to the next read), so the pair swap is always undone on the right boundaries.
static uint32_t dmaRead(uint32_t timeoutMs) {
  uint32_t got = 0, base = dmaHasCarry ? 1 : 0;
  if (dmaHasCarry) dmaBuf[0] = dmaCarry;
  if (adc_continuous_read(dmaH, (uint8_t *)(dmaBuf + base), DMA_FRAME * 2, &got, timeoutMs) != ESP_OK) got = 0;
  uint32_t n = base + got / 2;
  dmaHasCarry = (n & 1) != 0;
  if (dmaHasCarry) dmaCarry = dmaBuf[--n];
  if (dmaSwap)
    for (uint32_t i = 0; i < n; i += 2) { uint16_t t = dmaBuf[i]; dmaBuf[i] = dmaBuf[i + 1]; dmaBuf[i + 1] = t; }
  return n;
}
// Start-up probe: a 3-channel pattern (GPIO36, 39, 32) at each rate in PROBE_N. Measured:
//  * delivered rate (results received over >= 10 frames / their time),
//  * results with an invalid or unexpected channel tag,
//  * repeated tags (the same channel twice in a row = a conversion that did not finish in time),
//  * pool overflows, and which word order makes the tags follow the pattern (raw or pair-swapped).
// A rate passes if it is within 2 % of nominal, with < 1 % bad and < 1 % repeated results and no overflow.
// The engine's maximum is the fastest rate up to which every rate passed.
static void dmaProbe() {
  static const uint8_t pins[3] = {36, 39, 32};
  uint32_t votesRaw = 0, votesSwap = 0;
  dmaNmin = 0;
  bool chain = true;
  for (size_t r = 0; r < sizeof(PROBE_N); r++) {
    const uint32_t N = PROBE_N[r], F = DMA_CLK / N;
    DmaProbe &p = probeRes[r];
    memset(&p, 0, sizeof(p));
    p.f = F;
    if (!dmaConfig(pins, 3, N)) { chain = false; continue; }
    dmaSwap = false;                           // analyse raw memory order
    // start; if the ADC delivers nothing within 100 ms (a failed start, see DMA_NSAFE), start once more
    uint32_t settled = 0;
    for (int attempt = 0; attempt < 2 && !settled; attempt++) {
      dmaStop();
      dmaStart();
      if (!dmaRun) continue;
      int64_t t = usNow();
      while (usNow() - t < 100000 && !settled) settled += dmaRead(5);
      t = usNow();
      while (usNow() - t < 3000) dmaRead(1);  // settle
    }
    if (!dmaRun || !settled) { dmaStop(); chain = false; continue; }
    const uint32_t want = (F >= 500000 ? 100u : F >= 100000 ? 40u : 10u) * (DMA_FRAME / 2);
    uint32_t got = 0, bad = 0, dupRaw = 0, dupSw = 0, okRaw = 0, okSw = 0;
    int64_t tFirst = 0, tLast = 0;
    const int64_t limit = usNow() + 1500000;
    uint8_t prevRaw = 0xFF, prevSw = 0xFF;
    while (got < want && usNow() < limit) {
      uint32_t n = dmaRead(30);
      if (!n) continue;
      int64_t now = usNow();
      if (!tFirst) { tFirst = now; continue; }  // the first read only marks the start of the timing
      tLast = now;
      got += n;
      for (uint32_t i = 0; i < n; i++) {
        uint8_t cr = dmaBuf[i] >> 12, cs = dmaBuf[i ^ 1] >> 12;   // raw order / pair-swapped order
        bool known = cr == 0 || cr == 3 || cr == 4;                // channels of GPIO36, 39, 32
        if (!known) bad++;
        auto nextOf = [](uint8_t c) -> uint8_t { return c == 0 ? 3 : c == 3 ? 4 : 0; };
        if (prevRaw != 0xFF) { if (cr == prevRaw) dupRaw++; else if (cr == nextOf(prevRaw)) okRaw++; }
        if (prevSw != 0xFF) { if (cs == prevSw) dupSw++; else if (cs == nextOf(prevSw)) okSw++; }
        prevRaw = cr; prevSw = cs;
      }
    }
    uint32_t ovf = dmaOvf;
    dmaStop();
    if (!got || tLast <= tFirst) { chain = false; continue; }
    const bool swapped = okSw > okRaw;
    if (okSw > got * 9 / 10) votesSwap++;
    if (okRaw > got * 9 / 10) votesRaw++;
    p.rate = (uint32_t)((double)got * 1e6 / (double)(tLast - tFirst) + 0.5);
    p.dupPm = (uint16_t)(1000ull * (swapped ? dupSw : dupRaw) / got);
    p.badPm = (uint16_t)(1000ull * bad / got);
    double dev = fabs((double)p.rate / F - 1.0);
    p.ok = dev < 0.02 && p.dupPm < 10 && p.badPm < 10 && ovf == 0;
    if (p.ok && chain) dmaNmin = N;
    else chain = false;
  }
  dmaSwap = votesSwap >= votesRaw;
  dmaOk = dmaNmin != 0 && (votesSwap + votesRaw) > 0;
}
static void dmaProbeText(char *b, size_t len) {
  size_t k = (size_t)snprintf(b, len, "dma probe:");
  for (size_t r = 0; r < sizeof(PROBE_N) && k < len; r++) {
    const DmaProbe &p = probeRes[r];
    k += (size_t)snprintf(b + k, len - k, " %lu:%s", (unsigned long)p.f, p.ok ? "ok" : "FAIL");
    if (!p.ok && k < len) k += (size_t)snprintf(b + k, len - k, "(rate %lu dup %u bad %u)", (unsigned long)p.rate, p.dupPm, p.badPm);
  }
  if (k < len) snprintf(b + k, len - k, dmaOk ? " -> max %lu Sa/s, words %s" : " -> DMA off (%lu), words %s",
                        (unsigned long)(dmaNmin ? DMA_CLK / dmaNmin : 0), dmaSwap ? "swapped" : "in order");
}
// Rate plan: for the requested point rate, choose N and D (results per channel per point) with N x D x nch
// close to 5 MHz / rate. Peak / Hi-Res take as many results per point as possible (smallest N); Normal takes
// the slowest ADC rate that gives the point rate (largest N) and uses one result per point.
static double dmaDt = 1e-3;                    // output point period, s
static void dmaPlan() {
  const double total = (double)DMA_CLK / ((double)cfg.rate * cfg.nch);
  const bool many = cfg.acq != A_NORMAL;
  uint32_t bestN = DMA_NSAFE, bestD = 1, prefN = 0, prefD = 0;
  double bestErr = 1e18;
  slowCfg = total < (double)dmaNmin * 0.999;
  if (slowCfg) { bestN = dmaNmin; bestD = 1; }
  else {
    for (uint32_t N = dmaNmin; N <= DMA_NSAFE; N++) {
      double dd = total / N;
      if (dd < 0.5) break;
      uint32_t D = (uint32_t)(dd + 0.5);
      if (D < 1) D = 1;
      if (D > 1000000) continue;               // sums must fit 32 bits (4095 x 10^6)
      double err = fabs((double)N * D / total - 1.0);
      if (err < bestErr - 1e-12 || (!many && err <= bestErr + 1e-12)) { bestErr = err; bestN = N; bestD = D; }   // ties: Normal takes the slower ADC clock
      if (err <= 0.002 && (prefN == 0 || !many)) { prefN = N; prefD = D; }   // many: first = smallest N; normal: last = largest N
    }
    if (prefN) { bestN = prefN; bestD = prefD; }
  }
  dmaD = bestD;
  dmaConfig(cfg.pins, cfg.nch, bestN);
  dmaDt = (double)bestN * bestD * cfg.nch / DMA_CLK;
  skewS = (float)((double)bestN / DMA_CLK);
}
#endif

// ------------------------------------------------------------------ framed output
static uint16_t crcTab[256];
static uint8_t txb[512];
static size_t txn = 0;
static uint16_t txcrc = 0xFFFF;
static void crcInit() {
  for (int i = 0; i < 256; i++) {
    uint16_t c = i << 8;
    for (int k = 0; k < 8; k++) c = (c & 0x8000) ? (uint16_t)((c << 1) ^ 0x1021) : (uint16_t)(c << 1);
    crcTab[i] = c;
  }
}
static inline void txFlush() { if (txn) { Serial.write(txb, txn); txn = 0; } }
static inline void txRaw(uint8_t b) { txb[txn++] = b; if (txn == sizeof(txb)) txFlush(); }
static inline void put8(uint8_t b) { txcrc = (uint16_t)((txcrc << 8) ^ crcTab[((txcrc >> 8) ^ b) & 0xFF]); txRaw(b); }
static inline void put16(uint16_t v) { put8(v & 0xFF); put8(v >> 8); }
static inline void put32(uint32_t v) { put16(v & 0xFFFF); put16(v >> 16); }
static inline void putF32(float f) { uint32_t u; memcpy(&u, &f, 4); put32(u); }
static void frameBegin(uint8_t type, uint32_t len) {
  txcrc = 0xFFFF;
  txRaw(0xA5); txRaw(0x5A);
  put8(type); put8(1); put32(len);
}
static void frameEnd() { uint16_t c = txcrc; txRaw(c & 0xFF); txRaw(c >> 8); txFlush(); }
static void sendText(const char *s) {
  uint32_t n = strlen(s);
  frameBegin(FT_TEXT, n);
  for (uint32_t i = 0; i < n; i++) put8((uint8_t)s[i]);
  frameEnd();
}
// Why the chip last started: lets the browser tell a fresh connection from a crash or brown-out.
static const char *resetName() {
#ifdef HOST_TEST
  return "poweron";
#else
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_EXT: return "external";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "watchdog";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SDIO: return "sdio";
    default: return "unknown";
  }
#endif
}
static void sendHello() {
  char b[900];
  int n = snprintf(b, sizeof(b),
                   "{\"fw\":\"ESP32-DSO\",\"ver\":\"%s\",\"core\":\"%d.%d.%d\",\"cpu\":%lu,\"tread\":%.2f,"
                   "\"mem\":%lu,\"baud\":%lu,\"cal\":\"%s\",\"pins\":[36,39,32,33,34,35],"
                   "\"gen\":[25,26,27,4,13,14,16,17,18,19,21,22,23],\"chunk\":%lu,\"rst\":\"%s\",\"up\":%lu",
                   FW_VER, ESP_ARDUINO_VERSION_MAJOR, ESP_ARDUINO_VERSION_MINOR, ESP_ARDUINO_VERSION_PATCH,
                   (unsigned long)(cpuHz / 1000000UL), treadUs, (unsigned long)memValues, (unsigned long)BAUD,
                   calName, (unsigned long)STREAM_CHUNK, resetName(), (unsigned long)millis());
#ifdef DSO_DMA
  // "dma": max = total conversions/s the probe accepted (0 = engine off); probe = [rate, delivered, repeated ‰, bad ‰, ok]
  n += snprintf(b + n, sizeof(b) - n, ",\"dma\":{\"max\":%lu,\"swap\":%d,\"probe\":[",
                (unsigned long)(dmaOk ? DMA_CLK / dmaNmin : 0), dmaSwap ? 1 : 0);
  for (size_t r = 0; r < sizeof(PROBE_N); r++) {
    const DmaProbe &p = probeRes[r];
    n += snprintf(b + n, sizeof(b) - n, "%s[%lu,%lu,%u,%u,%d]", r ? "," : "", (unsigned long)p.f, (unsigned long)p.rate, p.dupPm, p.badPm, p.ok ? 1 : 0);
  }
  n += snprintf(b + n, sizeof(b) - n, "]}");
#endif
  n += snprintf(b + n, sizeof(b) - n, "}");
  frameBegin(FT_HELLO, n);
  for (int i = 0; i < n; i++) put8((uint8_t)b[i]);
  frameEnd();
}
static void sendLut() {
  frameBegin(FT_LUT, 8192);
  for (int i = 0; i < 4096; i++) put16(lut[i]);
  frameEnd();
}
static void sendProbe();                      // DMA probe summary (text frame), defined with the DMA engine
// common 24-byte data header
static void dataHeader(uint32_t a, uint8_t flags, uint16_t b, float dt, float skew) {
  put16(cfg.id); put16(seq++);
  put32(a); put8(cfg.nch); put8(flags); put16(b);
  putF32(dt); putF32(skew);
  for (int k = 0; k < 4; k++) put8(k < cfg.nch ? cfg.pins[k] : 0);
}

// ------------------------------------------------------------------ signal generator
static int8_t genPin = -1;
static uint8_t genMode = G_OFF;
static bool genLedc = false;
static int genAtt = 6, genOff = 0;     // sine: attenuation in dB (0, 6, 12, 18), DC offset in DAC codes
#if defined(DSO_SINE) && !defined(HOST_TEST)
static dac_cosine_handle_t genCos = nullptr;
#endif
static float genF = 1000, genD = 50;
#ifndef HOST_TEST
static esp_timer_handle_t genTimer = nullptr;
#endif
static volatile bool genSwLevel = false;
#ifndef HOST_TEST
static int64_t genNextUs = 0;          // ideal time of the next software edge (keeps the period free of drift)
#endif
// Below this frequency the square wave is made by a timer callback instead of the LEDC peripheral.
// LEDC at very low frequencies needs its largest dividers/resolutions; on core 3.3.12 a 2 Hz request reset the
// board through the watchdog (firmware 1.3.1). The timer is exact to ~0.1 ms, which is
// better than 1 % up to 100 Hz.
static const float GEN_SW_MAX = 100.0f;
static void genStopTimer() {
#ifndef HOST_TEST
  if (genTimer) { esp_timer_stop(genTimer); }
#endif
}
#ifndef HOST_TEST
// software square wave (frequencies below GEN_SW_MAX); runs in the esp_timer task
static void genTimerCb(void *) {
  if (genPin < 0 || genMode != G_PWM) return;
  genSwLevel = !genSwLevel;
  digitalWrite(genPin, genSwLevel ? HIGH : LOW);
  const double period = 1e6 / (double)genF;
  genNextUs += (int64_t)(period * (genSwLevel ? genD : 100.0f - genD) / 100.0);
  int64_t wait = genNextUs - esp_timer_get_time();
  if (wait < 50) { wait = 50; genNextUs = esp_timer_get_time() + 50; }   // fell behind: resynchronise
  esp_timer_start_once(genTimer, (uint64_t)wait);
}
#endif
static void genRelease() {
  genMode = G_OFF;                     // the timer callback checks this before touching the pin
  genStopTimer();
#if defined(DSO_SINE) && !defined(HOST_TEST)
  if (genCos) { dac_cosine_stop(genCos); dac_cosine_del_channel(genCos); genCos = nullptr; }
#endif
  if (genPin >= 0) {
    if (genLedc) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
      ledcDetach(genPin);
#else
      ledcDetachPin(genPin);
#endif
      genLedc = false;
    }
    pinMode(genPin, INPUT);
  }
}
static bool genPinOk(int p) {
  for (uint8_t g : GEN_PINS) if (g == p) return true;
  return false;
}
static void genApply(int pin, uint8_t mode, float f, float d, char *msg, size_t msgLen) {
  if (!genPinOk(pin)) { snprintf(msg, msgLen, "err gen pin %d not allowed", pin); return; }
  if (f < 0.01f) f = 0.01f;
  if (f > 1000000.0f) f = 1000000.0f;
  if (d < 0) d = 0;
  if (d > 100) d = 100;
  if (mode == G_SINE) {                 // checked before anything is changed: a refused request keeps the old output
#ifdef DSO_SINE
    if (pin != 25 && pin != 26) { snprintf(msg, msgLen, "err gen sine only on GPIO25 or GPIO26"); return; }
    if (f < 135.0f || f > 200000.0f) { snprintf(msg, msgLen, "err gen sine f must be 135 Hz ... 200 kHz"); return; }   // 1.5.1: below one frequency step (~130.6 Hz) the cosine generator gives no output
#else
    snprintf(msg, msgLen, "err gen sine needs Arduino core 3.x");
    return;
#endif
  }
  // High <-> Low on the same pin: only the level changes. Setting the pin up again (pinMode) takes 0.3-0.6 ms on the
  // test board and lets the pin float for that time; digitalWrite takes microseconds, so a capture running on the
  // analogRead engine is not interrupted for longer than one sample (1.5.2).
  if ((mode == G_HIGH || mode == G_LOW) && pin == genPin && (genMode == G_HIGH || genMode == G_LOW)) {
    digitalWrite(pin, mode == G_HIGH ? HIGH : LOW);
    genMode = mode; genF = f; genD = d;
    snprintf(msg, msgLen, "ok gen %s pin=%d", mode == G_HIGH ? "high" : "low", pin);
    return;
  }
  genRelease();
  genPin = pin; genMode = mode; genF = f; genD = d;
  if (mode == G_OFF) { pinMode(pin, INPUT); snprintf(msg, msgLen, "ok gen off"); return; }
#ifdef DSO_SINE
  if (mode == G_SINE) {
#ifndef HOST_TEST
    dac_cosine_config_t c;
    memset(&c, 0, sizeof(c));
    c.chan_id = pin == 25 ? DAC_CHAN_0 : DAC_CHAN_1;          // DAC channel 0 = GPIO25, channel 1 = GPIO26
    c.freq_hz = (uint32_t)(f + 0.5f);
    c.clk_src = DAC_COSINE_CLK_SRC_DEFAULT;
    c.atten = genAtt >= 18 ? DAC_COSINE_ATTEN_DB_18 : genAtt >= 12 ? DAC_COSINE_ATTEN_DB_12 : genAtt >= 6 ? DAC_COSINE_ATTEN_DB_6 : DAC_COSINE_ATTEN_DB_0;
    c.phase = DAC_COSINE_PHASE_0;
    c.offset = (int8_t)genOff;
    c.flags.force_set_freq = false;
    if (dac_cosine_new_channel(&c, &genCos) != ESP_OK) { genCos = nullptr; genMode = G_OFF; pinMode(pin, INPUT); snprintf(msg, msgLen, "err gen sine setup failed"); return; }
    if (dac_cosine_start(genCos) != ESP_OK) { dac_cosine_del_channel(genCos); genCos = nullptr; genMode = G_OFF; pinMode(pin, INPUT); snprintf(msg, msgLen, "err gen sine start failed"); return; }
#endif
    snprintf(msg, msgLen, "ok gen sine pin=%d f=%lu a=%d o=%d (internal RC clock: frequency approximate)", pin, (unsigned long)(f + 0.5f), genAtt, genOff);
    return;
  }
#endif
  if (mode == G_HIGH || mode == G_LOW) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, mode == G_HIGH ? HIGH : LOW);
    snprintf(msg, msgLen, "ok gen %s pin=%d", mode == G_HIGH ? "high" : "low", pin);
    return;
  }
  if (d <= 0.0f || d >= 100.0f) {       // 0 % / 100 %: a constant level, no edges
    pinMode(pin, OUTPUT);
    digitalWrite(pin, d >= 100.0f ? HIGH : LOW);
    snprintf(msg, msgLen, "ok gen pwm pin=%d f=%.3f d=%.1f (constant) actual=0", pin, f, d);
    return;
  }
  if (f < GEN_SW_MAX) {
#ifndef HOST_TEST
    pinMode(pin, OUTPUT);
    if (!genTimer) {
      esp_timer_create_args_t a;
      memset(&a, 0, sizeof(a));
      a.callback = &genTimerCb; a.name = "gen";
      esp_timer_create(&a, &genTimer);
    }
    genSwLevel = false;
    digitalWrite(pin, LOW);
    genNextUs = esp_timer_get_time() + 1000;
    esp_timer_start_once(genTimer, 1000);
#endif
    snprintf(msg, msgLen, "ok gen pwm pin=%d f=%.3f d=%.1f (software) actual=%.3f", pin, f, d, f);
    return;
  }
  // Resolution (duty steps = 2^res). The LEDC timer divides its clock by a fixed-point number with
  // 8 fractional bits, so the frequency is exact only when that divider is large. Prefer a divider of
  // at least 16 (frequency error below ~0.02 %), but keep at least 8 bits of duty resolution;
  // above ~20 kHz duty resolution wins and the divider gets smaller.
  const float clk = 80000000.0f;                       // APB clock used by LEDC
  int resPrecise = (int)floorf(log2f(clk / (f * 16.0f)));
  int resMax = (int)floorf(log2f(clk / f));
  int res = resPrecise >= 8 ? resPrecise : (resMax < 8 ? resMax : 8);
  if (res > 14) res = 14;                              // 14 bits: the range every core documents for ledcAttach
  if (res < 1) res = 1;
  uint32_t full = 1UL << res;
  uint32_t duty = (uint32_t)(d / 100.0f * full + 0.5f);
  if (duty > full) duty = full;
  uint32_t fInt = (uint32_t)(f + 0.5f);                // LEDC takes whole hertz
  bool ok;
  double actual = 0;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ok = ledcAttach(pin, fInt, res);
  if (ok) { ledcWrite(pin, duty); actual = (double)ledcReadFreq(pin); }
#else
  actual = ledcSetup(0, (double)fInt, res);            // returns the frequency really set, 0 on failure
  ok = actual > 0;
  if (ok) { ledcAttachPin(pin, 0); ledcWrite(0, duty); }
#endif
  genLedc = ok;
  if (ok) snprintf(msg, msgLen, "ok gen pwm pin=%d f=%lu d=%.1f res=%d actual=%.3f", pin, (unsigned long)fInt, d, res, actual);
  else snprintf(msg, msgLen, "err gen pwm setup failed (f=%lu)", (unsigned long)fInt);
}

// ------------------------------------------------------------------ configuration
static bool adcPinOk(int p) {
  for (uint8_t a : ADC_PINS) if (a == p) return true;
  return false;
}
// time needed for one output point (all channels), in microseconds
static float pointCostUs() { return treadUs * cfg.nch; }                // one reading per channel (Hi-Res fills the rest of the interval)
static void applyTiming() {
  uint32_t per = cfg.acq == A_PEAK ? 2 : 1;
  uint32_t maxPts = memValues / (cfg.nch * per);
  if (cfg.pts > maxPts) cfg.pts = maxPts;
  if (cfg.pts < 16) cfg.pts = 16;
  if (cfg.pre >= cfg.pts) cfg.pre = cfg.pts - 1;
  if (cfg.rate < 0.5f) cfg.rate = 0.5f;
  if (cfg.os < 1) cfg.os = 1;
  if (cfg.os > 64) cfg.os = 64;
  if (cfg.src >= cfg.nch) cfg.src = 0;
  float needUs = pointCostUs();
  double wantCyc = (double)cpuHz / cfg.rate;
  double needCyc = needUs * 1.10 * (cpuHz / 1e6);   // 10 % margin
  slowCfg = wantCyc < needCyc;
  perCyc = slowCfg ? 0 : (uint32_t)(wantCyc + 0.5);
  if (wantCyc > 2.0e9) perCyc = 2000000000UL;        // keep signed cycle math safe
  // roll mode: keep within the time budget, too
  perUs = 1e6 / cfg.rate;
  if (cfg.mode == M_ROLL && perUs < needUs * 1.3) { perUs = needUs * 1.3; slowCfg = true; }
  skewS = treadUs * 1e-6f;
  streamInit = false;
#ifdef DSO_DMA
  if (cfg.eng == E_DMA && dmaOk) {
    dmaPlan();                                 // also stops the DMA and loads the new pattern / rate
    perUs = dmaDt * 1e6;
  } else {
    cfg.eng = E_CPU;
    dmaStop();                                 // analogRead() must not run while the DMA owns ADC1
  }
#endif
}
static bool getKV(const char *line, const char *key, char *out, size_t outLen) {
  size_t kl = strlen(key);
  const char *p = line;
  while ((p = strstr(p, key)) != nullptr) {
    if ((p == line || p[-1] == ' ') && p[kl] == '=') {
      p += kl + 1;
      size_t i = 0;
      while (*p && *p != ' ' && i + 1 < outLen) out[i++] = *p++;
      out[i] = 0;
      return true;
    }
    p += kl;
  }
  return false;
}
static void sendCfgEcho();
static void handleCfg(const char *line) {
  char v[64];
  Config c = cfg;
  if (getKV(line, "id", v, sizeof(v))) c.id = (uint16_t)atoi(v);
  if (getKV(line, "ch", v, sizeof(v))) {
    uint8_t n = 0;
    char *save = nullptr;
    for (char *tok = strtok_r(v, ",", &save); tok && n < 4; tok = strtok_r(nullptr, ",", &save)) {
      int p = atoi(tok);
      if (!adcPinOk(p)) { char m[48]; snprintf(m, sizeof(m), "err pin %d is not an ADC1 pin", p); sendText(m); return; }
      c.pins[n++] = (uint8_t)p;
    }
    if (n == 0) { sendText("err no channels"); return; }
    c.nch = n;
  }
  if (getKV(line, "rate", v, sizeof(v))) c.rate = (float)atof(v);
  if (getKV(line, "pts", v, sizeof(v))) c.pts = (uint32_t)atol(v);
  if (getKV(line, "pre", v, sizeof(v))) c.pre = (uint32_t)atol(v);
  if (getKV(line, "mode", v, sizeof(v))) {
    if (!strcmp(v, "auto")) c.mode = M_AUTO;
    else if (!strcmp(v, "normal")) c.mode = M_NORMAL;
    else if (!strcmp(v, "single")) c.mode = M_SINGLE;
    else if (!strcmp(v, "roll")) c.mode = M_ROLL;
  }
  if (getKV(line, "edge", v, sizeof(v))) c.edge = (v[0] == 'f' || v[0] == 'b') ? v[0] : 'r';
  if (getKV(line, "src", v, sizeof(v))) c.src = (uint8_t)atoi(v);
  if (getKV(line, "lvl", v, sizeof(v))) c.lvl = atol(v);
  if (getKV(line, "hys", v, sizeof(v))) c.hys = atol(v);
  if (getKV(line, "acq", v, sizeof(v))) c.acq = !strcmp(v, "peak") ? A_PEAK : !strcmp(v, "hires") ? A_HIRES : A_NORMAL;
  if (getKV(line, "os", v, sizeof(v))) c.os = (uint8_t)constrain(atoi(v), 1, 64);
  if (getKV(line, "auto", v, sizeof(v))) c.autoMs = (uint32_t)atol(v);
  if (getKV(line, "eng", v, sizeof(v))) c.eng = !strcmp(v, "dma") ? E_DMA : E_CPU;
  cfg = c;
  applyTiming();
  sendCfgEcho();
}
static void sendCfgEcho() {
  char m[200];
#ifdef DSO_DMA
  if (cfg.eng == E_DMA) {
    snprintf(m, sizeof(m), "ok cfg id=%u nch=%u rate=%.3f pts=%lu pre=%lu eng=dma F=%lu D=%lu%s", cfg.id, cfg.nch,
             1.0 / dmaDt, (unsigned long)cfg.pts, (unsigned long)cfg.pre, (unsigned long)(DMA_CLK / dmaN),
             (unsigned long)dmaD, slowCfg ? " slow" : "");
    sendText(m);
    return;
  }
#endif
  snprintf(m, sizeof(m), "ok cfg id=%u nch=%u rate=%.2f pts=%lu pre=%lu os=%u eng=cpu%s", cfg.id, cfg.nch,
           perCyc ? (double)cpuHz / perCyc : 1e6 / pointCostUs(), (unsigned long)cfg.pts, (unsigned long)cfg.pre,
           cfg.os, slowCfg ? " slow" : "");
  sendText(m);
}
static void handleGen(const char *line) {
  char v[32], m[96];
  int pin = genPin >= 0 ? genPin : 25;
  uint8_t mode = genMode;
  float f = genF, d = genD;
  if (getKV(line, "pin", v, sizeof(v))) pin = atoi(v);
  if (getKV(line, "mode", v, sizeof(v))) mode = !strcmp(v, "pwm") ? G_PWM : !strcmp(v, "sine") ? G_SINE : !strcmp(v, "high") ? G_HIGH : !strcmp(v, "low") ? G_LOW : G_OFF;
  if (getKV(line, "f", v, sizeof(v))) f = (float)atof(v);
  if (getKV(line, "d", v, sizeof(v))) d = (float)atof(v);
  if (getKV(line, "a", v, sizeof(v))) genAtt = atoi(v);
  if (getKV(line, "o", v, sizeof(v))) genOff = constrain(atoi(v), -128, 127);
  genApply(pin, mode, f, d, m, sizeof(m));
  sendText(m);
}
static char cmdBuf[256];
static size_t cmdLen = 0;
static void handleLine(char *line) {
  while (*line == ' ') line++;
  if (!strcmp(line, "ID")) { sendHello(); sendLut(); sendProbe(); return; }
  if (!strncmp(line, "CFG", 3)) { handleCfg(line + 3); return; }
  if (!strcmp(line, "RUN")) { running = true; streamInit = false; sendText("ok run"); return; }
  if (!strcmp(line, "STOP")) {
    running = false;
#ifdef DSO_DMA
    dmaStop();
#endif
    sendText("ok stop");
    return;
  }
  if (!strcmp(line, "SINGLE")) { cfg.mode = M_SINGLE; running = true; sendText("ok single"); return; }
  if (!strcmp(line, "FORCE")) { forceFlag = true; return; }
  if (!strncmp(line, "GEN", 3)) { handleGen(line + 3); return; }
  if (!strcmp(line, "PING")) { sendText("pong"); return; }
  if (*line) { char m[64]; snprintf(m, sizeof(m), "err unknown command: %.40s", line); sendText(m); }
}
// Commands that change what is being captured (settings, run state, identification). Any other command (GEN,
// FORCE, PING, an unknown line) leaves the capture alone. Since 1.5.2 those are carried out while a capture is
// running, so it keeps its pre-trigger memory and its armed trigger: switching the generator to High or Low after
// SINGLE now catches the step it makes. (Before, every command restarted the capture at the moment of the step,
// so the trigger missed it whenever the pre-trigger time was longer than the time to reach the trigger level.)
static bool stopsCapture(const char *l) {
  while (*l == ' ') l++;
  return !strcmp(l, "ID") || !strncmp(l, "CFG", 3) || !strcmp(l, "RUN") || !strcmp(l, "STOP") || !strcmp(l, "SINGLE");
}
static char pendLine[sizeof(cmdBuf)];          // a command that stopped a capture, carried out first by loop()
static bool pendHave = false;
// Reads the bytes that have arrived. A complete line is carried out at once, unless capturing is true and the line
// stopsCapture(): then it is kept in pendLine and the function returns true (the capture must end; the rest of the
// input stays in the serial buffer for loop()). busyUs: time spent carrying out commands (the caller's sample clock
// did not run meanwhile).
static bool readCommands(bool capturing, int64_t *busyUs) {
  while (Serial.available() > 0) {
    int c = Serial.read();
    if (c < 0) break;
    if (c == '\n' || c == '\r') {
      if (!cmdLen) continue;
      cmdBuf[cmdLen] = 0; cmdLen = 0;
      if (capturing && stopsCapture(cmdBuf)) { memcpy(pendLine, cmdBuf, sizeof(pendLine)); pendHave = true; return true; }
      const int64_t t0 = busyUs ? usNow() : 0;
      handleLine(cmdBuf);
      if (busyUs) *busyUs += usNow() - t0;
    } else if (c >= 0x20 && c <= 0x7E && cmdLen + 1 < sizeof(cmdBuf)) {
      cmdBuf[cmdLen++] = (char)c;              // printable only: bytes from a reset or line break are dropped
    }
  }
  return false;
}
static void pollSerial() {
  if (pendHave) { pendHave = false; handleLine(pendLine); }
  readCommands(false, nullptr);
}

// ------------------------------------------------------------------ block acquisition
// Returns true when a frame was sent, false when a new setting ended the capture (see readCommands).
static bool captureBlock() {
  const uint32_t n = cfg.pts, pre = cfg.pre, nch = cfg.nch;
  const bool peak = cfg.acq == A_PEAK && perCyc > 0;
  // Hi-Res: read continuously for the whole point interval and store the average (a "box-car" filter).
  // Averaging the full interval, not just a few readings at its start, also suppresses signals faster
  // than the sample rate, which would otherwise show up as false slow waves (aliasing).
  const bool hires = cfg.acq == A_HIRES && perCyc > 0;
  const uint32_t stride = nch * (peak ? 2 : 1);
  const uint32_t wrap = n * stride;
  const uint32_t srcLo = cfg.src * (peak ? 2 : 1), srcHi = srcLo + (peak ? 1 : 0);
  const char edge = cfg.edge;
  TrigDet td{cfg.lvl, cfg.hys, cfg.edge};
  const uint8_t *pins = cfg.pins;
  // check for commands / timeouts about every millisecond
  uint32_t checkEvery = perCyc ? (uint32_t)(cpuHz / 1000 / perCyc) : (uint32_t)(1000.0f / pointCostUs());
  if (checkEvery < 1) checkEvery = 1;
  if (checkEvery > 4096) checkEvery = 4096;

  uint32_t idx = 0, wpos = 0, chk = 0;
  int64_t trigAt = -1;
  bool forced = false, slow = slowCfg, gap = false;
  int64_t deadline = 0, busyUs = 0;
  const int64_t tStart = usNow();
  uint32_t next = cyc();
  const int32_t lagMax = (int32_t)((perCyc < 16000000UL) ? perCyc * 64 : 1000000000UL);

  for (;;) {
    uint16_t *dst = mem + wpos;
    int32_t tlo, thi;
    if (peak) {
      uint16_t mn[4] = {0xFFFF, 0xFFFF, 0xFFFF, 0xFFFF}, mx[4] = {0, 0, 0, 0};
      do {
        for (uint32_t c = 0; c < nch; c++) {
          uint16_t v = (uint16_t)(adcRaw(pins[c]) << 4);
          if (v < mn[c]) mn[c] = v;
          if (v > mx[c]) mx[c] = v;
        }
      } while ((int32_t)(cyc() - next) < 0);
      next += perCyc;
      for (uint32_t c = 0; c < nch; c++) { dst[2 * c] = mn[c]; dst[2 * c + 1] = mx[c]; }
      tlo = dst[srcLo]; thi = dst[srcHi];
    } else if (hires) {
      uint64_t a[4] = {0, 0, 0, 0};
      uint32_t k = 0;
      do {
        for (uint32_t c = 0; c < nch; c++) a[c] += lut[adcRaw(pins[c])];
        k++;
      } while ((int32_t)(cyc() - next) < 0);
      next += perCyc;
      for (uint32_t c = 0; c < nch; c++) dst[c] = hiresCode16(a[c], k);
      tlo = thi = dst[srcLo];
    } else {
      if (perCyc) { while ((int32_t)(cyc() - next) < 0) { } next += perCyc; }
      for (uint32_t c = 0; c < nch; c++) dst[c] = (uint16_t)(adcRaw(pins[c]) << 4);
      tlo = thi = dst[srcLo];
    }
    if (trigAt < 0 && idx >= pre) {
      uint8_t e = td.step(tlo, thi, edge == 'b' && cfg.mode != M_SINGLE && idx - pre < n);
      if (e) { trigAt = idx; lastBothEdge = e; }
    }
    if (++chk >= checkEvery) {
      chk = 0;
      if (Serial.available() > 0) {
        const int64_t before = busyUs;
        if (readCommands(true, &busyUs)) return false;           // a new setting: loop() carries it out
        // A command (e.g. GEN) ran in between and the sample clock stood still. Up to one sample period late is
        // ordinary loop jitter; longer, and the samples would bunch up to catch up: start the clock afresh instead
        // and flag the record (a hole of known length, not a stretched time axis).
        if (busyUs > before) {
          if (perCyc) { if ((int32_t)(cyc() - next) > (int32_t)perCyc) { next = cyc(); gap = true; } }
          else if (busyUs - before > (int64_t)pointCostUs()) gap = true;
        }
      }
      if (trigAt < 0) {
        if (perCyc && (int32_t)(cyc() - next) > lagMax) { next = cyc(); slow = true; }
        if (idx >= pre && trigAt < 0) {
          if (forceFlag) { forceFlag = false; trigAt = idx; forced = true; }
          else if (cfg.mode == M_AUTO) {
            int64_t now = usNow();
            if (!deadline) deadline = now + autoWaitUs();
            else if (now >= deadline) { trigAt = idx; forced = true; }
          }
        }
      }
    }
    if (trigAt >= 0 && (int64_t)idx - trigAt + 1 >= (int64_t)(n - pre)) break;
    idx++;
    wpos += stride;
    if (wpos >= wrap) wpos = 0;
  }
  const int64_t tEnd = usNow();
  if (perCyc && (int32_t)(cyc() - next) > (int32_t)perCyc * 4) slow = true;
  float dt;
  if (perCyc && !slow) dt = (float)((double)perCyc / cpuHz);
  else dt = (float)((tEnd - tStart - busyUs) / 1e6 / (double)(idx + 1));   // time spent on commands is not sampling time

  uint8_t flags = 0;
  if (!forced) flags |= F_TRIG;
  if (forced) flags |= F_FORCED;
  if (peak) flags |= F_PEAK;
  if (slow) flags |= F_SLOW;
  if (gap) flags |= F_GAP;
  if (cfg.mode == M_SINGLE) flags |= F_SINGLE_DONE;          // a forced single also completes

  const uint32_t values = n * stride;
  frameBegin(FT_BLOCK, 24 + values * 2);
  dataHeader(n, flags, (uint16_t)pre, dt, skewS);
  uint32_t pos = (uint32_t)(((uint64_t)(trigAt - pre)) % n) * stride;
  for (uint32_t i = 0; i < values; i++) {
    put16(mem[pos]);
    if (++pos >= wrap) pos = 0;
  }
  frameEnd();
  forceFlag = false;                                          // a FORCE that came after the trigger: this capture answers it
  if (flags & F_SINGLE_DONE) running = false;
  return true;
}

// ------------------------------------------------------------------ roll (stream) acquisition
static void streamSend() {
  if (!chunkN) return;
  const uint32_t nch = cfg.nch;
  frameBegin(FT_STREAM, 24 + chunkN * nch * 2);
  dataHeader(chunkFirst, chunkFlags | (slowCfg ? F_SLOW : 0), (uint16_t)chunkN, (float)(perUs * 1e-6), skewS);
  for (uint32_t i = 0; i < chunkN * nch; i++) put16(mem[i]);
  frameEnd();
  chunkN = 0; chunkFlags = 0;
  lastSendUs = usNow();
}
static uint64_t rAcc[4];       // roll-mode Hi-Res: running sums (mV) since the last sample
static uint32_t rCnt;
static void streamService() {
  const uint32_t nch = cfg.nch;
  const bool hires = cfg.acq == A_HIRES;
  int64_t now = usNow();
  if (!streamInit) {
    streamInit = true; sIdx = 0; chunkN = 0; chunkFlags = 0;
    nextUs = (double)now; lastSendUs = now;
    rAcc[0] = rAcc[1] = rAcc[2] = rAcc[3] = 0; rCnt = 0;
  }
  // Hi-Res: between samples, keep reading and summing, so each sample is the average of its whole interval
  if (hires && (double)now < nextUs) {
    for (uint32_t c = 0; c < nch; c++) rAcc[c] += lut[adcRaw(cfg.pins[c])];
    rCnt++;
    now = usNow();
  }
  int guard = 0;
  while ((double)now >= nextUs && guard++ < 64) {
    if ((double)now - nextUs > 20000.0 + 50.0 * perUs) {          // fell behind: skip, mark the gap
      streamSend();
      uint32_t skip = (uint32_t)(((double)now - nextUs) / perUs);
      sIdx += skip; nextUs += skip * perUs;
      chunkFlags |= F_GAP;
      rAcc[0] = rAcc[1] = rAcc[2] = rAcc[3] = 0; rCnt = 0;
    }
    if (chunkN == 0) chunkFirst = sIdx;
    uint16_t *dst = mem + chunkN * nch;
    if (hires && rCnt) {
      for (uint32_t c = 0; c < nch; c++) { dst[c] = hiresCode16(rAcc[c], rCnt); rAcc[c] = 0; }
      rCnt = 0;
    } else {
      for (uint32_t c = 0; c < nch; c++) dst[c] = (uint16_t)(adcRaw(cfg.pins[c]) << 4);
    }
    chunkN++; sIdx++; nextUs += perUs;
    if (chunkN >= STREAM_CHUNK) streamSend();
    now = usNow();
  }
  if (chunkN && now - lastSendUs > 40000) streamSend();
}

// ------------------------------------------------------------------ DMA engine: block and roll acquisition
#ifdef DSO_DMA
// After a stall (or a failed start): restart, restart again, reload the configuration, recreate the driver;
// after a fifth stall in a row, switch to analogRead and report it (any new setting from the PC tries DMA again).
// Returns false when it switched to analogRead. Each step is reported in the log (restarts at most once a second).
static bool dmaRecover(const char *where, int64_t quietUs, uint32_t results) {
  dmaStop();
  dmaStallN++;
  dmaStallRow++;
  const char *step = "restarted";
  if (dmaStallRow == 3) step = dmaConfig(cfg.pins, cfg.nch, dmaN) ? "configuration reloaded" : "configuration reload failed";
  else if (dmaStallRow == 4) {
    if (dmaH) { adc_continuous_deinit(dmaH); dmaH = nullptr; }
    const bool ok = dmaOpen() && dmaConfig(cfg.pins, cfg.nch, dmaN);
    step = ok ? "driver recreated" : "driver could not be recreated";
    if (!ok) dmaStallRow = 5;
  }
  char m[240];
  const int64_t now = usNow();
  if (dmaStallRow >= 5) {
    snprintf(m, sizeof(m), "err dma: the ADC stopped delivering results %u times in a row (last: %s); switched to analogRead. "
             "Change any setting to try DMA again.", (unsigned)dmaStallRow, where);
    sendText(m);
    dmaStallRow = 0;
    if (!dmaH) dmaOk = false;                  // no driver left: DMA stays off until the board restarts
    cfg.eng = E_CPU;
    applyTiming();
    sendCfgEcho();
    return false;
  }
  if (dmaStallRow > 1 || now - dmaStallLogUs > 1000000) {
    dmaStallLogUs = now;
    snprintf(m, sizeof(m), "dma: no results for %lu ms (%s, F=%lu Hz, %lu results so far); %s [%lu in total]",
             (unsigned long)(quietUs / 1000), where, (unsigned long)(DMA_CLK / dmaN), (unsigned long)results, step,
             (unsigned long)dmaStallN);
    sendText(m);
  }
  return true;
}
// Turns the stream of results (slot 0, 1, ... nch-1, slot 0, ...) into output points: each point takes D
// results per channel. Normal keeps the first result, Hi-Res the average of all D, Peak their min and max.
// A result whose channel tag is not the expected one means results were lost: the partial point is
// dropped, the stream is re-aligned on the next slot-0 result, and the loss is counted.
struct DmaAcc {
  uint32_t D = 1, g = 0;                     // results per point; groups done in the current point
  uint8_t nch = 1, s = 0, mode = A_NORMAL;
  bool waiting = true;                       // waiting for a slot-0 result (start, or after a loss)
  uint32_t lost = 0;
  uint32_t val[4], mn[4], mx[4];
  uint64_t sum[4];                           // Hi-Res: millivolts
  void reset(uint8_t n, uint32_t d, uint8_t m) { nch = n; D = d; mode = m; g = 0; s = 0; waiting = true; lost = 0; }
  // feed one result; returns true when a point is complete (read it with point())
  inline bool feed(uint16_t w) {
    const uint8_t c = (uint8_t)(w >> 12);
    const uint32_t v = w & 0x0FFF;
    if (c != dmaPat[s] || waiting) {
      if (c != dmaPat[0]) { if (!waiting) { waiting = true; lost++; } return false; }
      if (!waiting && s != 0) lost++;
      waiting = false; s = 0; g = 0;           // start a new point with this slot-0 result
    }
    if (g == 0) { val[s] = v; sum[s] = lut[v]; mn[s] = v; mx[s] = v; }        // Hi-Res sums millivolts
    else { sum[s] += lut[v]; if (v < mn[s]) mn[s] = v; if (v > mx[s]) mx[s] = v; }
    if (++s < nch) return false;
    s = 0;
    if (++g < D) return false;
    g = 0;
    return true;
  }
  // write the finished point (12.4 fixed point) to dst; lo / hi of the trigger slot for the trigger
  inline void point(uint16_t *dst, uint8_t src, int32_t &lo, int32_t &hi) const {
    if (mode == A_PEAK) {
      for (uint8_t k = 0; k < nch; k++) { dst[2 * k] = (uint16_t)(mn[k] << 4); dst[2 * k + 1] = (uint16_t)(mx[k] << 4); }
      lo = (int32_t)(mn[src] << 4); hi = (int32_t)(mx[src] << 4);
    } else if (mode == A_HIRES) {
      for (uint8_t k = 0; k < nch; k++) dst[k] = hiresCode16(sum[k], D);
      lo = hi = dst[src];
    } else {
      for (uint8_t k = 0; k < nch; k++) dst[k] = (uint16_t)(val[k] << 4);
      lo = hi = dst[src];
    }
  }
};
static DmaAcc dacc;

// Returns true when a frame was sent, false when a new setting ended the capture (see readCommands).
static bool dmaCaptureBlock() {
  const uint32_t n = cfg.pts, pre = cfg.pre, nch = cfg.nch;
  const bool peak = cfg.acq == A_PEAK;
  const uint32_t stride = nch * (peak ? 2 : 1), wrap = n * stride;
  const uint8_t src = cfg.src;
  const char edge = cfg.edge;
  uint8_t restarts = 0;
restart:
  TrigDet td{cfg.lvl, cfg.hys, cfg.edge};
  dacc.reset((uint8_t)nch, dmaD, peak ? (uint8_t)A_PEAK : cfg.acq);
  uint32_t idx = 0, wpos = 0, skip = 64;     // the first results after a start are discarded
  int64_t trigAt = -1, deadline = 0;
  bool forced = false, gap = false, done = false;
  uint8_t hitE = 0;                          // trigger found inside the point being collected
  uint32_t hitG = 0;                         // ...in which of the point's D conversion groups
  bool trigNext = false;                     // the trigger point is the next point (see below)
  const uint8_t trigCh = dmaPat[src];
  dmaStart();
  if (!dmaRun) {
    if (dmaRecover("start failed", 0, 0)) delay(5);
    return false;
  }
  int64_t lastData = usNow();
  uint32_t got = 0;
  while (!done) {
    const uint32_t cnt = dmaRead(5);
    if (cnt) { lastData = usNow(); got += cnt; }
    else if (usNow() - lastData > dmaStallUs()) {
      if (!dmaRecover("capture", usNow() - lastData, got)) return false;
      goto restart;
    }
    for (uint32_t i = 0; i < cnt; i++) {
      if (skip) { skip--; continue; }
      const uint16_t w = dmaBuf[i];
      // The trigger looks at every raw result of the trigger channel, like a bench scope's trigger system
      // (independent of Peak / Hi-Res / decimation); the trigger point is chosen below.
      if (trigAt < 0 && !trigNext && idx >= pre && !hitE && (w >> 12) == trigCh && !dacc.waiting) {
        const int32_t x = (int32_t)(w & 0x0FFF) << 4;
        hitE = td.step(x, x, edge == 'b' && cfg.mode != M_SINGLE && idx - pre < n);
        hitG = dacc.g;
      }
      if (!dacc.feed(w)) continue;
      int32_t lo, hi;
      dacc.point(mem + wpos, src, lo, hi);
      // Trigger point. A point is made of D conversion groups: Normal keeps the first group's value, Hi-Res the
      // average. If the crossing came after the value the point shows (Normal: any group after the first; Hi-Res:
      // the second half), the point still shows the signal before the edge, so the trigger point is the next one:
      // the browser then interpolates the crossing between them, as with D = 1. (Found on hardware with 1.4.3,
      // whose 40 kSa/s floor made D > 1 common in Normal.)
      if (trigNext) { trigAt = idx; trigNext = false; }
      else if (hitE && trigAt < 0) {
        lastBothEdge = hitE;
        const bool late = dmaD > 1 && !peak && (cfg.acq == A_HIRES ? hitG * 2 >= dmaD : hitG > 0);
        if (late) trigNext = true; else trigAt = idx;
      }
      hitE = 0;
      if (trigAt >= 0 && (int64_t)idx - trigAt + 1 >= (int64_t)(n - pre)) { done = true; break; }
      idx++;
      wpos += stride;
      if (wpos >= wrap) wpos = 0;
    }
    if (done) break;
    if (dmaOvf || dacc.lost) {                 // results were lost: the record has a hole
      if (trigAt < 0 && restarts < 3) { restarts++; dmaStop(); goto restart; }
      gap = true; dmaOvf = 0; dacc.lost = 0;
    }
    if (Serial.available() > 0) {
      // GEN, FORCE, PING: carried out here; the ADC keeps converting into the driver's pool meanwhile (65 ms at
      // 250 kSa/s), so no sample is lost or late. A new setting ends the capture (loop() carries it out).
      int64_t busy = 0;
      if (readCommands(true, &busy)) { dmaStop(); return false; }
      if (busy) lastData = usNow();            // not a stall: this loop was busy, not the ADC
    }
    if (idx >= pre && trigAt < 0 && !trigNext) {
      if (forceFlag) { forceFlag = false; trigAt = idx; forced = true; }
      else if (cfg.mode == M_AUTO) {
        int64_t now = usNow();
        if (!deadline) deadline = now + autoWaitUs();
        else if (now >= deadline) { trigAt = idx; forced = true; }
      }
    }
  }
  dmaStop();
  uint8_t flags = forced ? F_FORCED : F_TRIG;
  if (peak) flags |= F_PEAK;
  if (slowCfg) flags |= F_SLOW;
  if (gap) flags |= F_GAP;
  if (cfg.mode == M_SINGLE) flags |= F_SINGLE_DONE;
  const uint32_t values = n * stride;
  frameBegin(FT_BLOCK, 24 + values * 2);
  dataHeader(n, flags, (uint16_t)pre, (float)dmaDt, skewS);
  uint32_t pos = (uint32_t)(((uint64_t)(trigAt - pre)) % n) * stride;
  for (uint32_t i = 0; i < values; i++) {
    put16(mem[pos]);
    if (++pos >= wrap) pos = 0;
  }
  frameEnd();
  dmaStallRow = 0;
  forceFlag = false;                           // a FORCE that came after the trigger: this capture answers it
  if (flags & F_SINGLE_DONE) running = false;
  return true;
}

// Roll mode: the DMA runs continuously; points are sent in chunks. Peak is not used in roll mode (Normal).
// After lost results the point counter is set from the clock, so the time axis stays right (gap flagged).
static int64_t dmaStreamT0 = 0, dmaStreamLast = 0;
static void dmaStreamService() {
  const uint32_t nch = cfg.nch;
  if (!streamInit) {
    streamInit = true; sIdx = 0; chunkN = 0; chunkFlags = 0;
    dacc.reset((uint8_t)nch, dmaD, cfg.acq == A_HIRES ? A_HIRES : A_NORMAL);
    dmaStart();
    dmaStreamT0 = lastSendUs = dmaStreamLast = usNow();
  }
  if (!dmaRun) {
    dmaStart();
    if (!dmaRun) { if (dmaRecover("start failed", 0, 0)) delay(5); return; }
    dmaStreamLast = usNow();
  }
  const uint32_t cnt = dmaRead(2);
  if (cnt) { dmaStreamLast = usNow(); if (dmaStallRow && sIdx > 0) dmaStallRow = 0; }
  else if (usNow() - dmaStreamLast > dmaStallUs()) {
    if (!dmaRecover("roll", usNow() - dmaStreamLast, sIdx)) return;
    streamSend();                              // what was collected so far, then continue after a gap
    dacc.reset((uint8_t)nch, dmaD, cfg.acq == A_HIRES ? A_HIRES : A_NORMAL);
    dmaStart();
    dmaStreamLast = usNow();
    sIdx = (uint32_t)((double)(dmaStreamLast - dmaStreamT0) * 1e-6 / dmaDt);
    chunkFlags |= F_GAP;
    return;
  }
  for (uint32_t i = 0; i < cnt; i++) {
    if (!dacc.feed(dmaBuf[i])) continue;
    if (chunkN == 0) chunkFirst = sIdx;
    int32_t lo, hi;
    dacc.point(mem + chunkN * nch, 0, lo, hi);
    chunkN++; sIdx++;
    if (chunkN >= STREAM_CHUNK) streamSend();
  }
  if (dmaOvf || dacc.lost) {
    streamSend();
    dmaOvf = 0; dacc.lost = 0;
    sIdx = (uint32_t)((double)(usNow() - dmaStreamT0) * 1e-6 / dmaDt);
    chunkFlags |= F_GAP;
  }
  if (chunkN && usNow() - lastSendUs > 40000) streamSend();
}
static void sendProbe() {
  char m[400];
  dmaProbeText(m, sizeof(m));
  sendText(m);
}
#else
static void sendProbe() {}
#endif

// ------------------------------------------------------------------ setup / loop
void setup() {
  Serial.setRxBufferSize(1024);
  trySetTx(Serial, 8192, 0);
  Serial.begin(BAUD);
  crcInit();
  cpuHz = (uint32_t)getCpuFrequencyMhz() * 1000000UL;
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  for (uint8_t p : ADC_PINS) analogRead(p);          // analogRead() configures the pin for the ADC itself
  // measure the cost of one reading (alternating pins, like multi-channel capture)
  int64_t t0 = usNow();
  for (int i = 0; i < 2000; i++) analogRead((i & 1) ? 35 : 34);
  treadUs = (float)(usNow() - t0) / 2000.0f;
  for (uint32_t want = MEM_WANT; want >= 2000 && !mem; want /= 2) {
    mem = (uint16_t *)malloc(want * sizeof(uint16_t));
    if (mem) memValues = want;
  }
  buildLut();
#ifdef DSO_DMA
  if (dmaOpen()) dmaProbe();
  cfg.eng = dmaOk ? E_DMA : E_CPU;
#endif
  applyTiming();
  delay(50);
  sendHello();
  sendLut();
  sendProbe();
}

void loop() {
  pollSerial();
  if (!running || !mem) { delay(1); return; }
#ifdef DSO_DMA
  if (cfg.eng == E_DMA) {
    if (cfg.mode == M_ROLL) dmaStreamService();
    else dmaCaptureBlock();
    return;
  }
#endif
  if (cfg.mode == M_ROLL) streamService();
  else captureBlock();
}
