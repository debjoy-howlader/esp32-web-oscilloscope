// Host mock of ESP-IDF's adc_continuous driver (ESP32 flavour) for testing the DMA engine on a PC.
// It behaves like the real chip as far as we know it: results are 16-bit words with a 4-bit channel tag
// and 12-bit data, delivered in conversion frames, with each pair of 16-bit words stored swapped
// (I2S 16-bit mono quirk). Above MOCK_DUP_ABOVE Hz it repeats conversions to imitate an ADC that cannot keep up,
// so the firmware's start-up probe can be tested.
#pragma once
#include <vector>
#include <algorithm>
#include <random>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_TIMEOUT 0x107
#define ESP_ERR_INVALID_STATE 0x103
#define IRAM_ATTR
enum { ADC_UNIT_1 = 0 };
enum { ADC_ATTEN_DB_12 = 3 };
enum { ADC_BITWIDTH_12 = 12 };
typedef int adc_digi_convert_mode_t;
typedef int adc_digi_output_format_t;
enum { ADC_CONV_SINGLE_UNIT_1 = 1 };
enum { ADC_DIGI_OUTPUT_FORMAT_TYPE1 = 0 };
typedef struct { uint8_t atten; uint8_t channel; uint8_t unit; uint8_t bit_width; } adc_digi_pattern_config_t;
struct mock_adc;
typedef mock_adc *adc_continuous_handle_t;
typedef struct { uint32_t max_store_buf_size; uint32_t conv_frame_size; struct { uint32_t flush_pool : 1; } flags; } adc_continuous_handle_cfg_t;
typedef struct { uint32_t pattern_num; adc_digi_pattern_config_t *adc_pattern; uint32_t sample_freq_hz; adc_digi_convert_mode_t conv_mode; adc_digi_output_format_t format; } adc_continuous_config_t;
typedef struct { uint8_t *conv_frame_buffer; uint32_t size; } adc_continuous_evt_data_t;
typedef bool (*adc_continuous_callback_t)(adc_continuous_handle_t, const adc_continuous_evt_data_t *, void *);
typedef struct { adc_continuous_callback_t on_conv_done; adc_continuous_callback_t on_pool_ovf; } adc_continuous_evt_cbs_t;
static inline void esp_rom_delay_us(uint32_t us) { std::this_thread::sleep_for(std::chrono::microseconds(us)); }

// Stall injection (environment): MOCK_STALL=<k>:<kind> makes the k-th start (counted over the whole run, the
// start-up probe included) stop delivering results after 1000 conversions, like a DMA that stops on hardware.
// kind 1 = until the next start, 2 = until the driver is recreated, 3 = for good (every handle).
static int mockStallAt = -1, mockStallKind = 0, mockStarts = 0;
static bool mockStallFired = false, mockStallForever = false;
static inline void mockStallInit() {
  static bool done = false; if (done) return; done = true;
  const char *e = getenv("MOCK_STALL"); if (e) sscanf(e, "%d:%d", &mockStallAt, &mockStallKind);
}

#ifndef MOCK_DUP_ABOVE
#define MOCK_DUP_ABOVE 1300000
#endif

struct mock_adc {
  uint32_t pool = 0, frame = 0, F = 0, npat = 0;
  uint8_t ch[16] = {0};
  bool started = false;
  int64_t t0 = 0;                // start time (µs)
  uint64_t made = 0;             // conversions already converted into words
  std::vector<uint16_t> fifo;    // words waiting in the driver pool (already swapped)
  adc_continuous_callback_t ovf = nullptr;
  uint32_t ovfCount = 0;
  uint16_t last = 0;
  std::mt19937 rng{12345};
  bool stalled = false, dead = false;
};
// the simulated circuit, per ADC1 channel, value in ADC codes at time t (s)
static inline double mockSignal(uint8_t ch, double t) {
  switch (ch) {
    case 6: {                                          // GPIO34: 1 kHz square, 0.3 V / 2.7 V, edges with a 2 µs time constant
      double ph = fmod(t, 1e-3);
      double hi = 3600, lo = 400;
      if (ph < 0.5e-3) return hi - (hi - lo) * exp(-ph / 2e-6);
      return lo + (hi - lo) * exp(-(ph - 0.5e-3) / 2e-6);
    }
    case 7: { double ph = fmod(t, 1e-4) / 1e-4; return 500 + 3000 * (ph < 0.5 ? 2 * ph : 2 - 2 * ph); }   // GPIO35: 10 kHz triangle
    case 5: return fmod(t, 0.2) < 0.1 ? 3600 : 400;                                // GPIO33: 5 Hz square (slow-trigger test)
    case 3: return fmod(t, 1e-4) < 0.5e-4 ? 5000 : -100;                            // GPIO39: 10 kHz square that clips (Hi-Res mV average)
    case 4: return fmod(t, 1.0 / 26) < 0.5 / 26 ? 5000 : -100;                     // GPIO32: 26 Hz square that clips (raw 4095 / 0)
    default: return 2048;
  }
}
static void mockProduce(mock_adc *h) {
  if (!h->started || h->stalled || h->dead || mockStallForever) return;
  uint64_t should = (uint64_t)((double)(esp_timer_get_time() - h->t0) * 1e-6 * h->F);
  should -= should % (h->frame / 2);                   // whole conversion frames only
  std::normal_distribution<double> noise(0, 2.5);
  std::uniform_real_distribution<double> u(0, 1);
  while (h->made < should) {
    uint16_t pairBuf[2];
    for (int k = 0; k < 2; k++) {
      uint64_t i = h->made++;
      uint16_t w;
      if (h->F > MOCK_DUP_ABOVE && i > 0 && u(h->rng) < 0.4) w = h->last;          // repeated conversion
      else {
        uint8_t c = h->ch[i % h->npat];
        double v = mockSignal(c, (double)h->t0 * 1e-6 + (double)i / h->F) + noise(h->rng);   // the signal runs on absolute time
        int d = (int)lround(v); d = d < 0 ? 0 : d > 4095 ? 4095 : d;
        w = (uint16_t)((c << 12) | d);
      }
      h->last = w; pairBuf[k] = w;
    }
    h->fifo.push_back(pairBuf[1]); h->fifo.push_back(pairBuf[0]);                   // stored swapped
    if (mockStarts == mockStallAt && !mockStallFired && h->made >= 1000) {           // injected stall
      mockStallFired = true;
      if (mockStallKind == 1) h->stalled = true; else if (mockStallKind == 2) h->dead = true; else mockStallForever = true;
      return;
    }
    if (h->fifo.size() * 2 > h->pool) {                                              // pool full: new frame lost
      h->fifo.resize(h->fifo.size() - 2);
      if ((h->made % (h->frame / 2)) == 0) { h->ovfCount++; if (h->ovf) h->ovf(h, nullptr, nullptr); }
    }
  }
}
static inline esp_err_t adc_continuous_new_handle(const adc_continuous_handle_cfg_t *c, adc_continuous_handle_t *ret) {
  mock_adc *h = new mock_adc(); h->pool = c->max_store_buf_size; h->frame = c->conv_frame_size; *ret = h; return ESP_OK;
}
static inline esp_err_t adc_continuous_config(adc_continuous_handle_t h, const adc_continuous_config_t *c) {
  if (h->started) return ESP_ERR_INVALID_STATE;
  if (c->sample_freq_hz < 20000 || c->sample_freq_hz > 2000000 || c->pattern_num < 1 || c->pattern_num > 16) return ESP_FAIL;
  h->F = c->sample_freq_hz; h->npat = c->pattern_num;
  for (uint32_t i = 0; i < c->pattern_num; i++) h->ch[i] = c->adc_pattern[i].channel;
  return ESP_OK;
}
static inline esp_err_t adc_continuous_register_event_callbacks(adc_continuous_handle_t h, const adc_continuous_evt_cbs_t *cb, void *) { h->ovf = cb->on_pool_ovf; return ESP_OK; }
static inline esp_err_t adc_continuous_start(adc_continuous_handle_t h) {
  if (h->started) return ESP_ERR_INVALID_STATE;
  mockStallInit(); mockStarts++;
  h->started = true; h->stalled = false; h->t0 = esp_timer_get_time(); h->made = 0; return ESP_OK;
}
static inline esp_err_t adc_continuous_stop(adc_continuous_handle_t h) {
  if (!h->started) return ESP_ERR_INVALID_STATE;
  mockProduce(h); h->started = false; return ESP_OK;
}
static inline esp_err_t adc_continuous_deinit(adc_continuous_handle_t h) { if (h->started) return ESP_ERR_INVALID_STATE; delete h; return ESP_OK; }
static inline esp_err_t adc_continuous_flush_pool(adc_continuous_handle_t h) { h->fifo.clear(); return ESP_OK; }
static inline esp_err_t adc_continuous_read(adc_continuous_handle_t h, uint8_t *buf, uint32_t len, uint32_t *out, uint32_t timeout_ms) {
  int64_t until = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
  for (;;) {
    mockProduce(h);
    if (!h->fifo.empty()) break;
    if (esp_timer_get_time() >= until) { *out = 0; return ESP_ERR_TIMEOUT; }
    std::this_thread::sleep_for(std::chrono::microseconds(50));
  }
  uint32_t n = std::min<uint32_t>(len / 2, (uint32_t)h->fifo.size());
  memcpy(buf, h->fifo.data(), n * 2);
  h->fifo.erase(h->fifo.begin(), h->fifo.begin() + n);
  *out = n * 2;
  return ESP_OK;
}
