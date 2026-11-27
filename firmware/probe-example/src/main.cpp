/*
 * ScopeProbe example: an RC charge/discharge demo that keeps running while the scope watches it.
 *
 * The sketch's own job: drive a resistor-capacitor circuit high for 60 s, then low for 60 s.
 * The scope job: ScopeProbe::begin() streams the capacitor voltage in the background.
 *
 * Wiring:  GPIO25 --[100 kΩ]--+--> GPIO34   (CH1)
 *                             |
 *                          [100 µF]  (minus leg to GND)
 *                             |
 *                            GND
 *
 * tau = R x C = 100 kΩ x 100 µF = 10 s, so 60 s is about 6 time constants (fully charged).
 * In the browser: Source = USB serial, Baud = 921600, Connect, then 10 s/div (roll mode).
 * SAFETY: ADC pins accept 0 ... 3.3 V only. This circuit never exceeds 3.3 V.
 */
#include <Arduino.h>
#include <ScopeProbe.h>

const int CHARGE_PIN = 25;   // drives the RC circuit
const int CAP_PIN = 34;      // capacitor voltage (ADC1, input-only pin)

void setup() {
  Serial.begin(921600);
  pinMode(CHARGE_PIN, OUTPUT);
  digitalWrite(CHARGE_PIN, LOW);
  ScopeProbe::begin({CAP_PIN}, 50, 8);     // 50 samples/s, 8 readings averaged per sample
}

void loop() {
  ScopeProbe::mark("charge");
  digitalWrite(CHARGE_PIN, HIGH);
  delay(60000);
  ScopeProbe::mark("discharge");
  digitalWrite(CHARGE_PIN, LOW);
  delay(60000);
}
