/*
 * ScopeProbe v1.0 — send ADC readings from ANY ESP32 sketch to the ESP32 Web Oscilloscope (scope.html).
 *
 * Add two lines to your project and keep the rest of your code unchanged:
 *
 *     #include <ScopeProbe.h>
 *     void setup() {
 *       Serial.begin(921600);
 *       ScopeProbe::begin({34, 35}, 200);   // pins (ADC1: 32-39), samples per second
 *       ...your code...
 *     }
 *
 * Sampling runs in its own FreeRTOS task on core 0, driven by a hardware timer, so your
 * loop() (and its delay() calls) keep working normally. Every line it prints looks like
 *     12345.678,1650,812       <- time in ms (µs resolution), then millivolts per pin
 * which the scope reads in "USB serial" mode (set the scope's Baud to match Serial.begin).
 *
 * Limits: up to 4 pins, 1...2000 samples/s. Fast rates need a fast baud rate:
 *   115200 baud ≈ 900 lines/s for 1 pin;  921600 baud ≈ 7000 lines/s.
 * Avoid printing from your own code while the probe runs, or end each print with '\n'
 * in a single call (the scope ignores lines that are not numbers).
 * SAFETY: ADC pins accept 0 ... 3.3 V only (never above 3.6 V or below -0.3 V).
 */
#pragma once
#include <Arduino.h>
#include <initializer_list>
#include "esp_timer.h"

namespace ScopeProbe {

struct State {
  uint8_t pins[4] = {34, 35, 32, 33};
  uint8_t n = 0;
  uint8_t oversample = 4;
  uint32_t hz = 100;
  volatile bool paused = false;
  TaskHandle_t task = nullptr;
  esp_timer_handle_t timer = nullptr;
  Stream *out = nullptr;
};
inline State &st() { static State s; return s; }

inline void header() {
  State &s = st();
  if (!s.out) return;
  char b[96];
  int len = snprintf(b, sizeof(b), "#scope time=ms units=mV rate=%lu pins=", (unsigned long)s.hz);
  for (uint8_t i = 0; i < s.n; i++) len += snprintf(b + len, sizeof(b) - len, i ? ",%u" : "%u", s.pins[i]);
  b[len++] = '\n';
  s.out->write((const uint8_t *)b, len);
}

// Writes "#mark <text>" — shows up in the scope's log so you can see when something happened.
inline void mark(const char *text) {
  State &s = st();
  if (!s.out) return;
  char b[80];
  int len = snprintf(b, sizeof(b), "#mark %s\n", text);
  if (len > (int)sizeof(b) - 1) { len = sizeof(b) - 1; b[len - 1] = '\n'; }
  s.out->write((const uint8_t *)b, len);
}

inline void onTimer(void *) {
  if (st().task) xTaskNotifyGive(st().task);
}

inline void taskMain(void *) {
  State &s = st();
  char line[96];
  uint32_t sinceHeader = 0;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    if (s.paused || !s.out) continue;
    int64_t us = esp_timer_get_time();
    int len = snprintf(line, sizeof(line), "%lu.%03u", (unsigned long)(us / 1000), (unsigned)(us % 1000));
    for (uint8_t i = 0; i < s.n; i++) {
      uint32_t acc = 0;
      for (uint8_t k = 0; k < s.oversample; k++) acc += analogReadMilliVolts(s.pins[i]);
      len += snprintf(line + len, sizeof(line) - len, ",%lu", (unsigned long)((acc + s.oversample / 2) / s.oversample));
    }
    line[len++] = '\n';
    s.out->write((const uint8_t *)line, len);
    if (++sinceHeader >= s.hz * 5) { sinceHeader = 0; header(); }   // repeat so a late browser learns the format
  }
}

// pins: up to 4 ADC1 pins (32, 33, 34, 35, 36, 39). hz: samples per second (1...2000).
// oversample: readings averaged per sample (1...16) — lowers noise, costs CPU time.
inline bool begin(std::initializer_list<uint8_t> pins, uint32_t hz = 100, uint8_t oversample = 4, Stream &out = Serial) {
  State &s = st();
  if (s.task) return false;                    // already running
  s.n = 0;
  for (uint8_t p : pins) {
    if (s.n >= 4) break;
    if (p < 32 || p > 39 || p == 37 || p == 38) continue;   // ADC1 pins only (ADC2 stops working with Wi-Fi)
    s.pins[s.n++] = p;
  }
  if (!s.n) return false;
  s.hz = hz < 1 ? 1 : (hz > 2000 ? 2000 : hz);
  s.oversample = oversample < 1 ? 1 : (oversample > 16 ? 16 : oversample);
  s.out = &out;
  for (uint8_t i = 0; i < s.n; i++) analogReadMilliVolts(s.pins[i]);   // first read sets the pin up for the ADC
  header();
  if (xTaskCreatePinnedToCore(taskMain, "ScopeProbe", 4096, nullptr, 2, &s.task, 0) != pdPASS) { s.task = nullptr; return false; }
  esp_timer_create_args_t a;
  memset(&a, 0, sizeof(a));
  a.callback = &onTimer;
  a.name = "scopeprobe";
  if (esp_timer_create(&a, &s.timer) != ESP_OK) return false;
  return esp_timer_start_periodic(s.timer, 1000000ULL / s.hz) == ESP_OK;
}

inline void pause(bool p = true) { st().paused = p; }
inline void resume() { st().paused = false; }

inline void end() {
  State &s = st();
  if (s.timer) { esp_timer_stop(s.timer); esp_timer_delete(s.timer); s.timer = nullptr; }
  if (s.task) { vTaskDelete(s.task); s.task = nullptr; }
}

}  // namespace ScopeProbe
