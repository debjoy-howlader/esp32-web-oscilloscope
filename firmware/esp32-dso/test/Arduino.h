// Minimal host mock of the Arduino-ESP32 API, only for compiling/protocol-testing main.cpp on a PC.
#pragma once
#define _USE_MATH_DEFINES                 // M_PI with MinGW (Windows)
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <chrono>
#include <thread>
#include <string>
#include <vector>
#include <utility>
#include <unistd.h>
#include <fcntl.h>
#ifndef ESP_ARDUINO_VERSION_MAJOR
#error "define ESP_ARDUINO_VERSION_MAJOR"
#endif
#define ESP_ARDUINO_VERSION_MINOR 0
#define ESP_ARDUINO_VERSION_PATCH 0
#define INPUT 0
#define OUTPUT 1
#define HIGH 1
#define LOW 0
#define ADC_11db 3
template <class T, class A, class B> T constrain(T x, A a, B b) { return x < a ? a : (x > b ? b : x); }
static inline int64_t esp_timer_get_time() {
  using namespace std::chrono;
  static auto t0 = steady_clock::now();
  return duration_cast<microseconds>(steady_clock::now() - t0).count();
}
struct EspClass { uint32_t getCycleCount() { return (uint32_t)(esp_timer_get_time() * 240); } };
static EspClass ESP;
static inline uint32_t getCpuFrequencyMhz() { return 240; }
static inline void analogReadResolution(int) {}
static inline void analogSetAttenuation(int) {}
static inline uint16_t analogRead(uint8_t pin) {           // slow-ish fake ADC: a 1 kHz triangle on pin 34
  std::this_thread::sleep_for(std::chrono::microseconds(0));
  int64_t us = esp_timer_get_time(); int ph = (int)(us % 1000);
  int v = ph < 500 ? ph * 8 : (1000 - ph) * 8;
  if (pin == 39) return (uint16_t)((us % 100) < 50 ? 4095 : 0);          // 10 kHz square that clips
  if (pin == 32) return (uint16_t)((us % 38462) < 19231 ? 4095 : 0);   // 26 Hz square that clips (raw 4095 / 0)
  return (uint16_t)(pin == 34 ? (v > 4095 ? 4095 : v) : 2048);
}
static inline void pinMode(int, int) {}
static inline void digitalWrite(int, int) {}
static inline void delay(int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); }
static inline unsigned long millis() { return (unsigned long)(esp_timer_get_time() / 1000); }
// Input: `in` holds every command; a gate (time in µs after t0, byte offset) holds back the bytes from that offset
// on until its time has come, so a test can send a command while a capture runs ("@ms LINE" in the command file).
struct SerialClass {
  std::string in; size_t pos = 0;
  std::vector<std::pair<int64_t, size_t>> gates;
  int64_t t0 = 0;
  size_t limit() const {
    const int64_t now = esp_timer_get_time() - t0;
    for (const auto &g : gates) if (now < g.first) return g.second;
    return in.size();
  }
  void setRxBufferSize(size_t) {}
  void setTxBufferSize(size_t) {}
  void begin(uint32_t) {}
  int available() { const size_t l = limit(); return l > pos ? (int)(l - pos) : 0; }
  int read() { return pos < limit() ? (uint8_t)in[pos++] : -1; }
  size_t write(const uint8_t *b, size_t n) { size_t k = fwrite(b, 1, n, stdout); fflush(stdout); return k; }   // flushed: a test that stops a run on a timeout still gets everything sent
};
static SerialClass Serial;
// LEDC: both API generations, with an ideal timer model (prints what was requested to stderr)
static double ledcModel(double f, int res) {
  double clk = (80e6 / (f * (1 << res)) > 1023) ? 1e6 : 80e6;     // auto clock: REF_TICK for very low f
  double div = clk / (f * (1 << res)); div = std::round(div * 256) / 256;
  double a = clk / (div * (1 << res)); fprintf(stderr, "ledc f=%.3f res=%d div=%.4f actual=%.4f\n", f, res, div, a); return a;
}
#if ESP_ARDUINO_VERSION_MAJOR >= 3
static uint32_t lastF = 0; static int lastRes = 0;
static inline bool ledcAttach(uint8_t, uint32_t f, uint8_t res) { lastF = f; lastRes = res; return true; }
static inline bool ledcWrite(uint8_t, uint32_t) { return true; }
static inline uint32_t ledcReadFreq(uint8_t) { return (uint32_t)ledcModel(lastF, lastRes); }
static inline bool ledcDetach(uint8_t) { return true; }
#else
static inline double ledcSetup(uint8_t, double f, uint8_t res) { return ledcModel(f, res); }
static inline void ledcAttachPin(uint8_t, uint8_t) {}
static inline void ledcDetachPin(uint8_t) {}
static inline void ledcWrite(uint8_t, uint32_t) {}
#endif
#if ESP_ARDUINO_VERSION_MAJOR >= 3
#include "adc_mock.h"
#endif
void setup();
void loop();
