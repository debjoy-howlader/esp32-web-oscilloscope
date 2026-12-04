// Runs the firmware on the PC: commands from argv[1] file are fed to Serial; frames go to stdout.
// A line "@<ms> LINE" is held back until <ms> milliseconds after setup() (a command sent during a capture).
#include "Arduino.h"
#include <fstream>
#include <string>
#ifdef _WIN32
#include <io.h>
#endif
#include "../src/main.cpp"
int main(int argc, char **argv) {
#ifdef _WIN32
  _setmode(_fileno(stdout), _O_BINARY);           // frames are binary: no newline translation on Windows
#endif
  std::ifstream f(argv[1]);
  std::string line;
  while (std::getline(f, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (!line.empty() && line[0] == '@') {
      const size_t sp = line.find(' ');
      Serial.gates.push_back({(int64_t)atoll(line.c_str() + 1) * 1000, Serial.in.size()});
      line = sp == std::string::npos ? std::string() : line.substr(sp + 1);
    }
    Serial.in += line + "\n";
  }
  int loops = argc > 2 ? atoi(argv[2]) : 30;
  setup();
  Serial.t0 = esp_timer_get_time();
  for (int i = 0; i < loops; i++) loop();
  fflush(stdout); return 0;
}
