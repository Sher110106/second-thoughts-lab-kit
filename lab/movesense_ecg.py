#!/usr/bin/env python3
"""Movesense ECG helper for the Second Thoughts lab recorder.

Connects to a Movesense sensor over Bluetooth LE, subscribes to its ECG (and accelerometer) through
the Movesense data service (GSP), and prints one line per packet to stdout. lab/recorder.mjs starts
this script, stamps every line with the time it arrived, and saves the lines unchanged.

    py lab\\movesense_ecg.py --scan                        # list sensors nearby (wear the strap)
    py lab\\movesense_ecg.py --device Movesense --test 20  # 20-second check, readable output

Lines on stdout (tab-separated):
    EM  <device ms>  <v1,v2,...>   ECG in millivolts (firmware 2.3 or newer)
    ER  <device ms>  <c1,c2,...>   ECG in raw counts (older firmware; 1 count = 0.38147 uV)
    A   <device ms>  <x,y,z,...>   accelerometer in m/s2, three values per sample
    S   <json>                     status: searching, connecting, streaming, disconnected, error
<device ms> is the sensor's own clock reading for the FIRST sample in the line (Movesense API:
"Local timestamp of first measurement"). Samples follow at the requested rate.

Type q and Enter (or close stdin) to stop. Needs Python 3.9+ and bleak:  py -m pip install bleak
"""
import argparse
import asyncio
import json
import re
import struct
import sys
import threading
import time

GSP_SERVICE = "34802252-7185-4d5d-b431-630e7050e8f0"
GSP_WRITE = "34800001-7185-4d5d-b431-630e7050e8f0"
GSP_NOTIFY = "34800002-7185-4d5d-b431-630e7050e8f0"
SUBSCRIBE, UNSUBSCRIBE = 1, 2                  # GSP commands
RESULT, DATA, DATA_PART2 = 1, 2, 3             # GSP message types from the sensor
REF_ECG_MV, REF_ECG_RAW, REF_ACC = 97, 99, 98  # our subscription references
RAW_COUNT_UV = 0.38147                         # Movesense API: LSB of /Meas/ECG/<rate>
ECG_RATES = (125, 128, 200, 250, 256, 500, 512)
ADDRESS = re.compile(r"^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$")
STALL_S = 5            # connected but no ECG for this long: reconnect
PROBE_S = 4            # wait this long for mV data before falling back to raw counts


def parse_packet(data):
    """One GSP notification -> (kind, device ms, values) or None. kind is EM, ER or A."""
    if len(data) < 6 or data[0] != DATA:
        return None
    ref = data[1]
    ts = int.from_bytes(data[2:6], "little")
    body = data[6:]
    if ref == REF_ECG_MV and len(body) % 4 == 0:
        return "EM", ts, list(struct.unpack(f"<{len(body) // 4}f", body))
    if ref == REF_ECG_RAW and len(body) % 4 == 0:
        return "ER", ts, list(struct.unpack(f"<{len(body) // 4}i", body))
    if ref == REF_ACC and len(body) % 12 == 0:
        return "A", ts, list(struct.unpack(f"<{len(body) // 4}f", body))
    return None


class Joiner:
    """Movesense splits a packet that does not fit one notification into DATA + DATA_PART2. This joins
    them. Lengths seen to be followed by a DATA_PART2 are held until it arrives; any other packet is
    passed on at once, so arrival times stay true. At most the first split packet of each length is lost."""

    def __init__(self):
        self.held = {}          # ref -> first part waiting for its DATA_PART2
        self.last = {}          # ref -> length of the last DATA packet passed on
        self.split = set()      # (ref, length) pairs known to be followed by a DATA_PART2

    def feed(self, data):
        if len(data) < 2:
            return []
        kind, ref = data[0], data[1]
        if kind == DATA_PART2:
            first = self.held.pop(ref, None)
            if first is not None:
                return [first + data[2:]]
            if ref in self.last:
                self.split.add((ref, self.last[ref]))
            return []
        if kind != DATA:
            return []
        out = []
        if ref in self.held:                  # no DATA_PART2 came after all: pass the held packet on
            out.append(self.held.pop(ref))
        if (ref, len(data)) in self.split:
            self.held[ref] = data
        else:
            self.last[ref] = len(data)
            out.append(data)
        return out


def format_line(kind, ts, values):
    if kind == "EM":
        text = ",".join(f"{v:.4f}" for v in values)        # 0.1 uV steps
    elif kind == "ER":
        text = ",".join(str(v) for v in values)
    else:
        text = ",".join(f"{v:.3f}" for v in values)
    return f"{kind}\t{ts}\t{text}"


class Output:
    """Machine lines for the recorder, or a readable summary each second with --test."""

    def __init__(self, test):
        self.test = test
        self.counts = {"EM": 0, "ER": 0, "A": 0}
        self.lo, self.hi = None, None
        self.last_print = time.time()

    def line(self, text):
        sys.stdout.write(text + "\n")
        sys.stdout.flush()

    def status(self, **fields):
        if self.test:
            print(f"[{fields.get('state')}] {fields.get('message', '')}".rstrip(), flush=True)
        else:
            self.line("S\t" + json.dumps(fields))

    def packet(self, kind, ts, values):
        if not self.test:
            self.line(format_line(kind, ts, values))
            return
        n = len(values) // 3 if kind == "A" else len(values)
        self.counts[kind] += n
        if kind in ("EM", "ER"):
            mv = values if kind == "EM" else [v * RAW_COUNT_UV / 1000 for v in values]
            self.lo = min([self.lo] + mv) if self.lo is not None else min(mv)
            self.hi = max([self.hi] + mv) if self.hi is not None else max(mv)
        now = time.time()
        if now - self.last_print >= 1:
            ecg = self.counts["EM"] + self.counts["ER"]
            unit = "mV" if self.counts["EM"] else "raw counts" if self.counts["ER"] else "-"
            span = f", range {self.lo:.2f} to {self.hi:.2f} mV" if self.lo is not None else ""
            print(f"ECG {ecg / (now - self.last_print):.0f} samples/s ({unit}){span}; "
                  f"motion {self.counts['A'] / (now - self.last_print):.0f} samples/s", flush=True)
            self.counts = {"EM": 0, "ER": 0, "A": 0}
            self.lo = self.hi = None
            self.last_print = now


def import_bleak():
    try:
        import bleak  # noqa: F401
    except ImportError:
        sys.stderr.write("bleak is not installed. Run:  py -m pip install bleak\n")
        sys.exit(3)
    return bleak


async def until_stop(coro, stop):
    """Runs coro, but gives up (returns None) as soon as stop is set."""
    task = asyncio.ensure_future(coro)
    waiter = asyncio.ensure_future(stop.wait())
    done, _ = await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
    waiter.cancel()
    if task in done:
        return task.result()
    task.cancel()
    return None


async def find_device(bleak, spec, seconds):
    if ADDRESS.match(spec):
        return await bleak.BleakScanner.find_device_by_address(spec, timeout=seconds)
    want = spec.lower()
    return await bleak.BleakScanner.find_device_by_filter(
        lambda d, adv: want in (d.name or adv.local_name or "").lower(), timeout=seconds)


async def write(client, payload):
    await client.write_gatt_char(GSP_WRITE, bytearray(payload), response=True)


async def stream(args, out, stop):
    """Connect, subscribe and keep reconnecting until stop is set."""
    bleak = import_bleak()
    memo = {"unit": None}                      # remembered across reconnects
    while not stop.is_set():
        try:
            out.status(state="searching", message=f"looking for '{args.device}' (wear the strap)")
            device = await until_stop(find_device(bleak, args.device, 10), stop)
            if stop.is_set():
                break
            if device is None:
                out.status(state="searching", message=f"no sensor matching '{args.device}' found; is it worn, "
                                                      "and unpaired from phones and Windows settings?")
                await asyncio.sleep(2)
                continue
            out.status(state="connecting", name=device.name, address=device.address)
            async with bleak.BleakClient(device, timeout=20) as client:
                if GSP_SERVICE not in {s.uuid.lower() for s in client.services}:
                    out.status(state="error", message="this device has no Movesense data service (GSP)")
                    await asyncio.sleep(5)
                    continue
                seen = {"ecg": 0, "last": time.monotonic(), "mv_refused": False}
                joiner = Joiner()

                def on_notify(_sender, data):
                    data = bytes(data)
                    if data and data[0] == RESULT:
                        code = int.from_bytes(data[2:4], "little") if len(data) >= 4 else 0
                        if code >= 400 and len(data) >= 2 and data[1] == REF_ECG_MV:
                            seen["mv_refused"] = True
                        elif code >= 300:
                            out.status(state="warning", message=f"sensor answered {code} to request {data[1]}")
                        return
                    for packet in joiner.feed(data):
                        parsed = parse_packet(packet)
                        if parsed:
                            if parsed[0] != "A":
                                seen["ecg"] += 1
                                seen["last"] = time.monotonic()
                            out.packet(*parsed)

                await client.start_notify(GSP_NOTIFY, on_notify)
                # Millivolts (firmware 2.3+) unless this sensor already refused them; else raw counts.
                unit = memo["unit"] or "mV"
                if unit == "mV":
                    await write(client, [SUBSCRIBE, REF_ECG_MV] + list(f"/Meas/ECG/{args.rate}/mV".encode()))
                    deadline = time.monotonic() + PROBE_S
                    while not (seen["ecg"] or seen["mv_refused"] or stop.is_set()) and time.monotonic() < deadline:
                        await asyncio.sleep(0.1)
                    if not seen["ecg"] and not stop.is_set():
                        await write(client, [UNSUBSCRIBE, REF_ECG_MV])
                        unit = "raw"
                if unit == "raw":
                    await write(client, [SUBSCRIBE, REF_ECG_RAW] + list(f"/Meas/ECG/{args.rate}".encode()))
                memo["unit"] = unit if seen["ecg"] or unit == "raw" else None
                if args.acc_rate:
                    try:
                        await write(client, [SUBSCRIBE, REF_ACC] + list(f"/Meas/Acc/{args.acc_rate}".encode()))
                    except Exception as e:                       # motion is a bonus; ECG continues
                        out.status(state="warning", message=f"no accelerometer ({e})")
                out.status(state="streaming", name=device.name, address=device.address, unit=unit,
                           rateHz=args.rate, accRateHz=args.acc_rate)
                seen["last"] = time.monotonic()
                while client.is_connected and not stop.is_set():
                    if time.monotonic() - seen["last"] > STALL_S:
                        out.status(state="stalled", message=f"no ECG for {STALL_S} s; reconnecting")
                        break
                    await asyncio.sleep(0.25)
                if client.is_connected:
                    for ref in (REF_ECG_MV, REF_ECG_RAW, REF_ACC):
                        try:
                            await write(client, [UNSUBSCRIBE, ref])   # the sensor stops measuring
                        except Exception:
                            pass
            if not stop.is_set():
                out.status(state="disconnected", message="connection lost; reconnecting")
        except Exception as e:                                     # strap off, out of range, Bluetooth busy
            out.status(state="error", message=f"{type(e).__name__}: {e}"[:300])
            await asyncio.sleep(3)


async def scan(seconds):
    bleak = import_bleak()
    found = await bleak.BleakScanner.discover(timeout=seconds, return_adv=True)
    rows = sorted(((d.name or adv.local_name or "", d.address, adv.rssi) for d, adv in found.values()),
                  key=lambda r: (not r[0].lower().startswith("movesense"), -(r[2] or -999)))
    shown = [r for r in rows if r[0]]
    for name, address, rssi in shown:
        mark = "MOVESENSE  " if name.lower().startswith("movesense") else "           "
        print(f"{mark}{name:28} signal {rssi:>4}   {address}")
    if not any(r[0].lower().startswith("movesense") for r in rows):
        print("No Movesense sensor found. Wear the strap (wet the electrodes), unpair it from phones and from "
              "Windows Bluetooth settings, close other apps that use it, and scan again.")
    print(f"({len(rows) - len(shown)} unnamed devices hidden)")


async def main_async(args):
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    out = Output(test=args.test is not None)

    def watch_stdin():
        # The recorder writes q (or closes stdin) to stop; a closed parent also ends this helper.
        try:
            for line in sys.stdin:
                if line.strip().lower() == "q":
                    break
        except Exception:
            pass
        loop.call_soon_threadsafe(stop.set)

    if args.test is None:
        threading.Thread(target=watch_stdin, daemon=True).start()
    else:
        loop.call_later(args.test, stop.set)
    task = asyncio.create_task(stream(args, out, stop))
    waiter = asyncio.create_task(stop.wait())
    done, _ = await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
    if task in done and not stop.is_set():
        # The loop should only end on stop; exit non-zero so the recorder starts a fresh helper.
        error = task.exception() if not task.cancelled() else None
        out.status(state="error", message=f"helper loop ended: {error!r}"[:300])
        return 1
    waiter.cancel()
    try:
        await asyncio.wait_for(task, timeout=3)
    except BaseException:
        task.cancel()
    out.status(state="stopped")
    return 0


def main():
    ap = argparse.ArgumentParser(description="Movesense ECG over Bluetooth for the Second Thoughts recorder.")
    ap.add_argument("--device", default="Movesense", help="sensor name (or part of it) or Bluetooth address")
    ap.add_argument("--rate", type=int, default=256, choices=ECG_RATES, help="ECG samples per second")
    ap.add_argument("--acc-rate", type=int, default=52, help="accelerometer samples per second (0 = off)")
    ap.add_argument("--scan", action="store_true", help="list Bluetooth devices nearby and exit")
    ap.add_argument("--test", type=float, metavar="SECONDS", help="readable check for this many seconds")
    args = ap.parse_args()
    args.device = args.device.strip()            # a pasted address may carry spaces
    if args.scan:
        print("Scanning for 8 s ...", flush=True)
        asyncio.run(scan(8))
        return
    try:
        sys.exit(asyncio.run(main_async(args)))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
