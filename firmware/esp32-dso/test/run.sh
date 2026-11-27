#!/bin/sh
# Runs the firmware on a PC against a simulated ESP32 ADC (adc_mock.h) and checks the DMA engine end to end.
# Needs g++ (C++17) and Node.js. Usage: sh run.sh
set -e
cd "$(dirname "$0")"
FLAGS="-std=c++17 -O2 -Wall -Wextra -I. -DHOST_TEST -DESP_ARDUINO_VERSION_MINOR=0 -DESP_ARDUINO_VERSION_PATCH=0"
g++ $FLAGS -DESP_ARDUINO_VERSION_MAJOR=2 -o host2 host_main.cpp -lpthread     # analogRead engine only (core 2.x)
g++ $FLAGS -DESP_ARDUINO_VERSION_MAJOR=3 -o host3 host_main.cpp -lpthread     # with the DMA engine (core 3.x)
node dmatest.js
