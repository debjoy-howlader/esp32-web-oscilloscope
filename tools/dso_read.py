#!/usr/bin/env python3
"""
dso_read.py - minimal reader for the ESP32-DSO binary protocol, written from the
Technical Reference (section "Binary protocol") as an independent second implementation.

Use it to check the protocol, to log captures to CSV, or as a starting point for your own client.

    pip install pyserial
    python3 dso_read.py --port COM5               # Windows
    python3 dso_read.py --port /dev/ttyUSB0       # Linux
    python3 dso_read.py --file capture.bin        # decode bytes saved earlier

It sends "ID" and one CFG line, then prints a summary of every frame. With --csv it also
writes the first triggered block to a CSV file (time in s, one column per channel in volts).
"""
import argparse
import json
import struct
import sys

SYNC = b"\xA5\x5A"
TYPES = {0x48: "HELLO", 0x4C: "LUT", 0x42: "BLOCK", 0x53: "STREAM", 0x54: "TEXT"}
MAXLEN = 262144
FLAGS = {1: "TRIG", 2: "FORCED", 4: "PEAK", 8: "SLOW", 16: "SINGLE_DONE", 32: "GAP"}


def crc16_ccitt_false(data: bytes) -> int:
    """CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no final XOR."""
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) if crc & 0x8000 else (crc << 1)
            crc &= 0xFFFF
    return crc


class Parser:
    """Splits a byte stream into frames (type, payload) and text lines."""

    def __init__(self):
        self.buf = bytearray()
        self.crc_errors = 0

    def feed(self, data: bytes):
        self.buf += data
        out = []
        while True:
            i = self.buf.find(SYNC)
            if i < 0:
                # keep a trailing A5 in case its 5A arrives in the next chunk
                keep = 1 if self.buf.endswith(b"\xA5") else 0
                text, self.buf = self.buf[: len(self.buf) - keep], self.buf[len(self.buf) - keep:]
                out += [("line", l) for l in bytes(text).split(b"\n") if l.strip()]
                return out
            if i > 0:
                out += [("line", l) for l in bytes(self.buf[:i]).split(b"\n") if l.strip()]
                del self.buf[:i]
            if len(self.buf) < 8:
                return out                                   # wait for the full header
            ftype, ver = self.buf[2], self.buf[3]
            (plen,) = struct.unpack_from("<I", self.buf, 4)
            if ver != 1 or ftype not in TYPES or plen > MAXLEN:
                del self.buf[:1]                             # not a real frame start: skip one byte
                continue
            if len(self.buf) < 10 + plen:
                return out                                   # wait for the full frame
            (rx,) = struct.unpack_from("<H", self.buf, 8 + plen)
            if crc16_ccitt_false(bytes(self.buf[2: 8 + plen])) != rx:
                self.crc_errors += 1
                del self.buf[:1]
                continue
            out.append(("frame", ftype, bytes(self.buf[8: 8 + plen])))
            del self.buf[: 10 + plen]


def decode_data(ftype: int, p: bytes) -> dict:
    """24-byte header + uint16 samples (12.4 fixed point), interleaved by channel."""
    cfg_id, seq, a, nch, flags, b, dt, skew = struct.unpack_from("<HHIBBHff", p, 0)
    pins = list(p[20: 20 + nch])
    per = 2 if flags & 4 else 1
    n = a if ftype == 0x42 else b
    count = n * nch * per
    raw = struct.unpack_from("<%dH" % count, p, 24)
    d = dict(cfg_id=cfg_id, seq=seq, nch=nch, flags=flags, dt=dt, skew=skew, pins=pins, n=n, raw=raw, peak=per == 2)
    if ftype == 0x42:
        d["trig_idx"] = b
    else:
        d["first"] = a
    return d


def make_converter(lut):
    """ADC code (value/16) -> millivolts, interpolating in the 4096-entry calibration table."""
    def conv(v16):
        x = v16 / 16.0
        i = int(x)
        if i >= 4095:
            return float(lut[4095])
        return lut[i] + (lut[i + 1] - lut[i]) * (x - i)
    return conv


def describe(ftype, p, state):
    name = TYPES[ftype]
    if ftype == 0x48:
        state["hello"] = json.loads(p.decode())
        return "HELLO  " + json.dumps(state["hello"])
    if ftype == 0x4C:
        state["lut"] = struct.unpack("<4096H", p)
        lut = state["lut"]
        return "LUT    4096 entries: code 0 = %d mV, 2048 = %d mV, 4095 = %d mV" % (lut[0], lut[2048], lut[4095])
    if ftype == 0x54:
        return "TEXT   " + p.decode(errors="replace")
    d = decode_data(ftype, p)
    fl = "|".join(v for k, v in FLAGS.items() if d["flags"] & k) or "-"
    s = "%-6s cfg=%d seq=%d n=%d nch=%d pins=%s dt=%.3f us flags=%s" % (
        name, d["cfg_id"], d["seq"], d["n"], d["nch"], d["pins"], d["dt"] * 1e6, fl)
    if "lut" in state and d["n"] and not d["peak"]:
        conv = make_converter(state["lut"])
        first = [conv(d["raw"][c]) / 1000 for c in range(d["nch"])]
        s += "  first point: " + ", ".join("%.3f V" % v for v in first)
    if ftype == 0x42 and "csv" in state and not state.get("csv_done") and "lut" in state and not d["peak"]:
        conv = make_converter(state["lut"])
        with open(state["csv"], "w") as f:
            f.write("t_s," + ",".join("GPIO%d_V" % p_ for p_ in d["pins"]) + "\n")
            for i in range(d["n"]):
                t = (i - d["trig_idx"]) * d["dt"]
                vals = [conv(d["raw"][i * d["nch"] + c]) / 1000 for c in range(d["nch"])]
                f.write("%.9g," % t + ",".join("%.4f" % v for v in vals) + "\n")
        state["csv_done"] = True
        s += "  -> written to " + state["csv"]
    return s


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--port", help="serial port, e.g. COM5 or /dev/ttyUSB0")
    src.add_argument("--file", help="decode a file of raw bytes instead of a port")
    ap.add_argument("--baud", type=int, default=921600)
    ap.add_argument("--cfg", default="CFG id=1 ch=34 rate=10000 pts=1000 pre=500 mode=auto edge=r src=0 lvl=20480 hys=240 acq=normal os=1 auto=200",
                    help="configuration line sent after ID")
    ap.add_argument("--frames", type=int, default=20, help="stop after this many data frames")
    ap.add_argument("--csv", help="write the first block to this CSV file")
    a = ap.parse_args()

    parser, state, data_frames = Parser(), {}, 0
    if a.csv:
        state["csv"] = a.csv

    def handle(items):
        nonlocal data_frames
        for it in items:
            if it[0] == "line":
                print("line   " + it[1].decode(errors="replace").strip())
            else:
                print(describe(it[1], it[2], state))
                if it[1] in (0x42, 0x53):
                    data_frames += 1

    if a.file:
        with open(a.file, "rb") as f:
            data = f.read()
        for i in range(0, len(data), 61):          # odd chunk size on purpose: exercises re-assembly
            handle(parser.feed(data[i: i + 61]))
    else:
        import serial                               # pip install pyserial
        with serial.Serial(a.port, a.baud, timeout=0.2) as ser:
            ser.write(b"ID\n")
            ser.write((a.cfg + "\nRUN\n").encode())
            while data_frames < a.frames:
                handle(parser.feed(ser.read(4096)))
            ser.write(b"STOP\n")
    print("CRC errors: %d" % parser.crc_errors)


if __name__ == "__main__":
    sys.exit(main())
