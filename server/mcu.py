"""Serial link to the DrawBot MCU.

Flow control is GRBL-style CHARACTER COUNTING: the host keeps the number of *unacked*
bytes below the MCU's RX buffer so it can never overflow (overflow = corrupted segments
= random misdraws). The MCU sends "ok" on RECEIPT of each S/P line (when it queues it),
freeing that line's bytes. Motion completion is tracked separately by polling status '?'.
"""
import struct
import threading
import time
import serial


def _frame(t, payload=b""):
    """0xAA <type> <payload> <xor(type^payload)>"""
    body = bytes([ord(t)]) + payload
    x = 0
    for b in body:
        x ^= b
    return bytes([0xAA]) + body + bytes([x])


def _encode(line):
    """text command (from planner/server) -> binary frame."""
    p = line.split()
    c = p[0]
    if c == "S":
        aMaj, dx, dy = int(p[1]), int(p[2]), int(p[3])
        flags = (aMaj & 1) | ((dx & 1) << 1) | ((dy & 1) << 2)
        vals = [int(p[i]) for i in range(4, 11)]  # nMaj,nMin,v0,vc,v1,nAcc,nDec
        vals = [min(65535, max(0, v)) for v in vals]
        return _frame("S", bytes([flags]) + struct.pack("<7H", *vals))
    if c == "P":
        ang = max(0, min(255, int(p[1])))
        settle = max(0, min(65535, int(p[2]) if len(p) > 2 else 120))
        return _frame("P", bytes([ang]) + struct.pack("<H", settle))
    if c == "E":
        return _frame("E", bytes([1 if (len(p) > 1 and p[1] == "1") else 0]))
    # R / ? / Q / Z
    return _frame(c)

# Flow control by LINE COUNT. The MCU acks once per ACKEVERY received lines (batched, to
# beat ~20ms USB round-trip latency that otherwise caps throughput). Keep unacked lines
# such that unacked*~40B stays under the MCU RX buffer (256). MAX_UNACKED=8 -> ~320B... use 6.
MAX_UNACKED = 8  # unacked moves in flight (binary ~18B each, well under 256 RX buffer)


class MCU:
    def __init__(self, port, baud, on_state=None):
        self.ser = serial.Serial(port, baud, timeout=0.1)
        self.qsize = 8
        self.ackevery = 4        # lines per "ok" (from banner)
        self.on_state = on_state
        self.sent_lines = 0      # S/P lines sent
        self.acked_lines = 0     # lines acked (oks * ackevery)
        self.completed = 0       # progress proxy = acked_lines
        self.last_state = None
        self.last_qf = None
        self._lock = threading.Condition()
        self._stop = False
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        time.sleep(2.2)          # Uno auto-reset on open
        self.ser.reset_input_buffer()

    def close(self):
        self._stop = True
        try: self.ser.close()
        except Exception: pass

    def _read_loop(self):
        buf = b""
        while not self._stop:
            try:
                # read(1) returns the moment a byte arrives (not after the timeout); then
                # grab whatever else is waiting. Using read(64) here blocked ~100ms per
                # ack -> capped throughput at ~40 lines/s. This is the real latency fix.
                data = self.ser.read(1)
                if data:
                    n = self.ser.in_waiting
                    if n:
                        data += self.ser.read(n)
            except Exception:
                break
            if not data:
                continue
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                self._handle(line.decode(errors="ignore").strip())

    def _handle(self, line):
        if not line:
            return
        if line == "ok":
            with self._lock:
                self.acked_lines += self.ackevery
                self.completed = self.acked_lines
                self._lock.notify_all()
        elif line.startswith("DrawBot MCU"):
            for tok in line.split():
                if tok.startswith("q"):
                    try: self.qsize = int(tok[1:])
                    except Exception: pass
                elif tok.startswith("a"):
                    try: self.ackevery = int(tok[1:])
                    except Exception: pass
        elif line == "rs":
            with self._lock:
                self.sent_lines = 0
                self.acked_lines = 0
                self._lock.notify_all()
        elif line.startswith("<"):
            # status: "<I qf=24>"  (or <R ...>)
            try:
                body = line[1:-1]
                st = body.split()[0]
                self.last_state = st
                if "qf=" in body:
                    self.last_qf = int(body.split("qf=")[1])
            except Exception: pass
            if self.on_state:
                self.on_state(line)

    # send an S/P line, blocking until unacked lines are under the window
    def send(self, line, abort=lambda: False):
        with self._lock:
            while (self.sent_lines - self.acked_lines) >= MAX_UNACKED and not abort():
                self._lock.wait(0.1)
            if abort():
                return False
            self.sent_lines += 1
        self.ser.write(_encode(line))
        return True

    def write_raw(self, line):
        self.ser.write(_encode(line))

    def enable(self, on=True):
        self.write_raw("E 1" if on else "E 0")

    def reset(self):
        self.write_raw("R")
        with self._lock:
            self.sent_lines = 0
            self.acked_lines = 0
            self._lock.notify_all()

    # wait until the machine finished moving (queue empty, Idle)
    def wait_done(self, abort=lambda: False, timeout=600):
        t0 = time.time()
        idle_hits = 0
        while time.time() - t0 < timeout and not abort():
            self.write_raw("?")
            time.sleep(0.08)
            if self.last_state == "I" and self.last_qf == self.qsize:
                idle_hits += 1
                if idle_hits >= 2:   # confirm stable idle
                    return
            else:
                idle_hits = 0
