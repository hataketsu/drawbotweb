# DrawBot host server (custom, not Klipper)

Architecture **B** — host does the planning, MCU does timed stepping:

```
webapp (browser) --WebSocket--> Python host --USB serial--> Arduino Uno (custom firmware)
   draw / control                planner + flow-control        Bresenham + accel + servo
```

Why not GRBL: GRBL applied `M3 S` (servo) at parse time → pen dragged during travel, and
was slow. Here the **pen op rides the same FIFO as moves**, so the firmware always changes
the pen between moves, in order — drag is impossible by construction. The host plans
trapezoidal accel with look-ahead, so motion is fast and smooth.

Why not real Klipper: Klipper needs a host running klippy + a negotiated binary
clock-synced protocol; far too heavy for a pen plotter. This is a lean purpose-built stack.

## 1. Flash the firmware

`../firmware/drawbot_mcu/drawbot_mcu.ino`. Wiring = standard CNC Shield: X step D2/dir D5,
Y step D3/dir D6, enable D8, servo D11. Stepping = Timer2 (40 kHz ISR); servo = Servo lib
(Timer1) — no clash.

**Build with a 256-byte UART RX buffer** (needed for smooth curves — bigger host pipeline):

```bash
arduino-cli compile --clean --fqbn arduino:avr:uno \
  --build-property "build.extra_flags=-DSERIAL_RX_BUFFER_SIZE=256" \
  --upload -p /dev/ttyUSB0 firmware/drawbot_mcu
```

Arduino IDE: Tools has no buffer setting — use arduino-cli, or edit the core's
`HardwareSerial.h`. Keep `RX_WINDOW` in `mcu.py` below this value.

## 2. Configure + run the host

```bash
cd server
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
# edit drawbot.yaml: serial port, steps_per_mm, max_accel, pen angles...
python main.py --config drawbot.yaml     # or: --port /dev/ttyUSB0
```

Prints `DrawBot server ws://127.0.0.1:8765 (MCU q=24)` when ready.

## 3. Point the webapp at it

In the webapp: ⚙ Settings → Controller → **Server (Python host)**, url `ws://127.0.0.1:8765`.
The Serial panel becomes a **Server** panel: Connect → Send / STOP / Pen / Set 0 / jog.

## Files

| file | role |
|------|------|
| `drawbot.yaml` | machine config (Klipper-style YAML) |
| `config.py`    | YAML loader |
| `planner.py`   | look-ahead trapezoid + segment/pen encoding |
| `mcu.py`       | serial link, credit-based flow control |
| `server.py`    | WebSocket bridge + job orchestration |
| `main.py`      | entry point |

## Protocol (host -> MCU, text lines @ 250000)

```
S aMaj dirX dirY nMaj nMin v0 vc v1 nAcc nDec   move segment (Bresenham + interval ramp)
P angle settle                                  pen servo to angle, hold settle ms
E 0|1    enable    R reset/clear    ? status
```
MCU replies `ok` when a queued entry COMPLETES (credit-based flow control), banner
`DrawBot MCU v1 q<N>` on boot.

## Notes / tuning

- `mcu_tick_hz` in YAML must match the firmware Timer2 rate (40000). Max step rate = 40 kHz.
- If steps are lost at speed, lower `max_velocity` / `max_accel`, or raise driver current.
- Pen sync is firmware-guaranteed, so no "wait for idle" hack is needed.
- This stack is independent of the GRBL path; the webapp still supports GRBL via Web Serial.
