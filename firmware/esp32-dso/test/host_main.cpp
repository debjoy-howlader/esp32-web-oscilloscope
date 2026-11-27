// Runs the firmware on the PC: commands from argv[1] file are fed to Serial; frames go to stdout.
#include "Arduino.h"
#include <fstream>
#include <sstream>
#include "../src/main.cpp"
int main(int argc, char **argv) {
  std::ifstream f(argv[1]); std::stringstream ss; ss << f.rdbuf(); Serial.in = ss.str();
  int loops = argc > 2 ? atoi(argv[2]) : 30;
  setup();
  for (int i = 0; i < loops; i++) loop();
  fflush(stdout); return 0;
}
