// DrawBot MCU — dumb timed-step executor for a 2-axis (Cartesian) pen plotter.
// Arduino Uno (ATmega328) + CNC Shield (A4988/DRV8825) + servo pen.
//
// The HOST (Python server) does all the planning: kinematics, look-ahead, trapezoidal
// acceleration. It streams ready-made SEGMENTS; this firmware just executes the timed
// step pulses (Bresenham across the two axes, linear interval ramp) and the servo pen.
// Pen ops travel through the SAME FIFO as moves, so the pen always changes between moves
// in exact order — no GRBL-style "drag".
//
// Stepping: Timer2 CTC ISR @ 40 kHz (25 us tick). Servo: Servo lib (Timer1) — no clash.
// Flow control: credit based. On boot we print "qN" (queue size). Host keeps <=N entries
// in flight; we send "ok" when an entry COMPLETES (frees a slot) so the queue stays full
// without overrun or underrun.
//
// Protocol (text lines, '\n', 250000 baud) — host -> MCU:
//   S aMaj dirX dirY nMaj nMin v0 vc v1 nAcc nDec   queue a move segment
//        aMaj : 0 = X is major axis, 1 = Y is major
//        dirX/dirY : 0/1 direction level (after invert handled by host)
//        nMaj : steps on major axis (the loop count)
//        nMin : steps on minor axis (Bresenham)
//        v0,vc,v1 : interval (in 25us ticks) between MAJOR steps at entry/cruise/exit
//        nAcc : major steps ramping v0->vc ; nDec : major steps ramping vc->v1
//   P angle settle      queue a pen move: servo to <angle> deg, hold <settle> ms
//   E 0|1               steppers disable/enable (enable pin active low)
//   R                   reset: stop now, clear queue, send "rs"
//   ?                   status -> "<I|R qf=NN>"
// MCU -> host:  "ok" (entry done), banner "DrawBot MCU v1 q<N>", "rs", status line.

#include <Servo.h>

// ---- pins (CNC shield) ----
#define X_STEP 2   // PD2
#define X_DIR  5   // PD5
#define Y_STEP 3   // PD3
#define Y_DIR  6   // PD6
#define EN_PIN 8   // PB0 active low
#define SERVO_PIN 11

// fast port macros for the step pins (all on PORTD)
#define XSTEP_HI() (PORTD |=  _BV(PD2))
#define XSTEP_LO() (PORTD &= ~_BV(PD2))
#define YSTEP_HI() (PORTD |=  _BV(PD3))
#define YSTEP_LO() (PORTD &= ~_BV(PD3))

Servo penServo;

// ---- FIFO ----
// Deep FIFO so curves (many short segments) don't underrun -> smooth motion. RX can't
// overflow regardless of QSIZE because the host uses byte-window flow control (<=60 B
// unacked) and we ok-on-receipt; QSIZE only buffers already-received moves.
#define QSIZE 20
enum { CMD_MOVE = 1, CMD_PEN = 2 };
struct Entry {
  uint8_t kind;
  // move
  uint8_t aMaj, dirX, dirY;
  uint32_t nMaj, nMin;
  uint16_t v0, vc, v1;
  uint32_t nAcc, nDec;
  // pen
  uint8_t angle; uint16_t settle;
};
volatile Entry q[QSIZE];
volatile uint8_t qHead = 0, qTail = 0, qCount = 0; // head=next to execute, tail=next free

// ---- active move state (touched by ISR) ----
volatile bool moveActive = false;
volatile bool entryDone = false;     // set by ISR when current move finishes
volatile uint32_t cntX = 0, cntY = 0; // total step pulses (for fidelity check)
volatile uint32_t curMaj;            // remaining major steps... we count up instead
volatile uint32_t stepIdx;           // 0..nMaj
volatile uint32_t nMaj, nMin, nAcc, nDec, nCru;
volatile uint16_t v0, vc, v1;
volatile uint8_t aMaj;
volatile int32_t bresErr;
volatile uint16_t ivTicks;           // ticks until next major step
volatile uint16_t ivReload;          // current interval
// VELOCITY-linear ramp (constant accel). We ramp rate = SCALE/interval linearly, then
// interval = SCALE/rate (one divide per accel/decel step; cruise is divide-free).
// rate kept in 24.8 fixed point. SCALE chosen so SCALE/2 << 8 fits in uint32.
#define RSCALE 4194304UL            // 1<<22
volatile uint32_t rateFp;            // current rate << 8
volatile int32_t rAccInc, rDecInc;  // per-step rate delta (rate<<8), signed

static inline uint16_t ivFromRate() {
  uint32_t r = rateFp >> 8;
  if (r < 1) r = 1;
  uint32_t iv = RSCALE / r;
  if (iv < 1) iv = 1;
  if (iv > 65535) iv = 65535;
  return (uint16_t)iv;
}

// load front MOVE entry into ISR state
static void startMove(volatile Entry &e) {
  aMaj = e.aMaj; nMaj = e.nMaj; nMin = e.nMin; nAcc = e.nAcc; nDec = e.nDec;
  nCru = (nMaj > nAcc + nDec) ? (nMaj - nAcc - nDec) : 0;
  v0 = e.v0 < 2 ? 2 : e.v0; vc = e.vc < 2 ? 2 : e.vc; v1 = e.v1 < 2 ? 2 : e.v1;
  digitalWrite(X_DIR, e.dirX); digitalWrite(Y_DIR, e.dirY);
  bresErr = (int32_t)nMaj / 2;
  stepIdx = 0;
  uint32_t r0 = RSCALE / v0, rcc = RSCALE / vc, r1 = RSCALE / v1;
  rateFp = r0 << 8;
  rAccInc = nAcc ? (int32_t)((rcc - r0) << 8) / (int32_t)nAcc : 0;
  rDecInc = nDec ? (int32_t)((r1 - rcc) << 8) / (int32_t)nDec : 0;
  ivReload = v0;
  ivTicks = v0;
  moveActive = true;
  entryDone = false;
}

// Timer2 CTC @ 40kHz
ISR(TIMER2_COMPA_vect) {
  if (!moveActive) return;
  if (--ivTicks) return;            // not time for a step yet
  // ---- emit one major step (+ maybe a minor step via Bresenham) ----
  bool stepX, stepY;
  if (aMaj == 0) { stepX = true; bresErr -= (int32_t)nMin; if (bresErr < 0) { bresErr += (int32_t)nMaj; stepY = true; } else stepY = false; }
  else           { stepY = true; bresErr -= (int32_t)nMin; if (bresErr < 0) { bresErr += (int32_t)nMaj; stepX = true; } else stepX = false; }
  if (stepX) { XSTEP_HI(); cntX++; }
  if (stepY) { YSTEP_HI(); cntY++; }
  // pulse width: a few us
  __asm__ __volatile__("nop\n nop\n nop\n nop\n nop\n nop\n nop\n nop\n");
  if (stepX) XSTEP_LO();
  if (stepY) YSTEP_LO();

  stepIdx++;
  if (stepIdx >= nMaj) { moveActive = false; entryDone = true; return; }
  // interval for upcoming step: ramp velocity (constant accel), divide only in ramps
  if (stepIdx <= nAcc)              { rateFp += rAccInc; ivReload = ivFromRate(); }   // accel
  else if (stepIdx <= nAcc + nCru)  { ivReload = vc; }                                // cruise (no divide)
  else                              { rateFp += rDecInc; ivReload = ivFromRate(); }   // decel
  ivTicks = ivReload;
}

// ---- serial line buffer ----
char line[64];
uint8_t lineLen = 0;

// Batch acks: send "ok" only every ACKEVERY received movable lines. USB round-trip
// latency (~20ms on CH340) caps ack-per-line throughput; batching multiplies it.
#define ACKEVERY 4
uint16_t rxMovCount = 0;
void sendBanner() { Serial.print(F("DrawBot MCU v2 q")); Serial.print(QSIZE); Serial.print(F(" a")); Serial.println(ACKEVERY); }

void setup() {
  pinMode(X_STEP, OUTPUT); pinMode(X_DIR, OUTPUT);
  pinMode(Y_STEP, OUTPUT); pinMode(Y_DIR, OUTPUT);
  pinMode(EN_PIN, OUTPUT); digitalWrite(EN_PIN, HIGH); // disabled on boot (move head by hand)
  penServo.attach(SERVO_PIN);

  // Timer2 CTC, prescaler 8 -> 2MHz, OCR2A=49 -> 40kHz
  cli();
  TCCR2A = _BV(WGM21);
  TCCR2B = _BV(CS21);       // presc 8
  OCR2A = 49;
  TIMSK2 = _BV(OCIE2A);
  sei();

  Serial.begin(115200);
  delay(50);
  sendBanner();
}

// pending ring of Entries that can't be queued yet (queue full).
// must be >= host MAX_UNACKED so an unacked move is never dropped when the queue is full.
#define PENDN 10
Entry pendBuf[PENDN];
uint8_t pendH = 0, pendT = 0, pendC = 0;

static void clearQueue() {
  cli(); qHead = qTail = qCount = 0; moveActive = false; entryDone = false; sei();
  pendH = pendT = pendC = 0; rxMovCount = 0;
}

static void enqueueEntry(Entry &e) {
  cli(); q[qTail] = e; qTail = (qTail + 1) % QSIZE; qCount++; sei();
  if (++rxMovCount >= ACKEVERY) { rxMovCount = 0; Serial.println(F("ok")); }
}

// ---- binary frame protocol (host -> MCU):  0xAA <type> <payload..> <xor(type^payload)>
//   'S' move (15B): flags(aMaj|dirX<<1|dirY<<2) + 7x u16 LE: nMaj,nMin,v0,vc,v1,nAcc,nDec
//   'P' pen  (3B):  angle(u8) + settle(u16 LE)
//   'E'(1B on) 'R' 'Q' 'Z' '?' (0B)  — control
static uint8_t rxState = 0, rxType = 0, rxLen = 0, rxIdx = 0, rxXor = 0;
static uint8_t rxBuf[16];
static inline uint8_t payloadLen(uint8_t t) { return t == 'S' ? 15 : t == 'P' ? 3 : t == 'E' ? 1 : 0; }
static inline uint16_t rd16(uint8_t *p) { return (uint16_t)p[0] | ((uint16_t)p[1] << 8); }

static void dispatch(uint8_t t, uint8_t *p) {
  if (t == 'S' || t == 'P') {
    Entry e;
    if (t == 'S') {
      e.kind = CMD_MOVE;
      uint8_t f = p[0]; e.aMaj = f & 1; e.dirX = (f >> 1) & 1; e.dirY = (f >> 2) & 1;
      e.nMaj = rd16(p + 1); e.nMin = rd16(p + 3);
      e.v0 = rd16(p + 5); e.vc = rd16(p + 7); e.v1 = rd16(p + 9);
      e.nAcc = rd16(p + 11); e.nDec = rd16(p + 13);
    } else { e.kind = CMD_PEN; e.angle = p[0]; e.settle = rd16(p + 1); }
    if (pendC == 0 && qCount < QSIZE) enqueueEntry(e);
    else if (pendC < PENDN) { pendBuf[pendT] = e; pendT = (pendT + 1) % PENDN; pendC++; }
  } else if (t == 'E') { digitalWrite(EN_PIN, p[0] ? LOW : HIGH); }
  else if (t == 'Q') { Serial.print(F("<cnt ")); Serial.print(cntX); Serial.print(' '); Serial.print(cntY); Serial.println('>'); }
  else if (t == 'Z') { cli(); cntX = 0; cntY = 0; sei(); }
  else if (t == 'R') { clearQueue(); digitalWrite(EN_PIN, HIGH); Serial.println(F("rs")); } // stop -> motors off
  else if (t == '?') { Serial.print('<'); Serial.print(moveActive ? 'R' : 'I'); Serial.print(F(" qf=")); Serial.print(QSIZE - qCount); Serial.println('>'); }
}

// drain RX. MUST run continuously (incl. during pen settle) so RX never overflows.
static void pumpSerial() {
  while (pendC > 0 && qCount < QSIZE) {
    enqueueEntry(pendBuf[pendH]); pendH = (pendH + 1) % PENDN; pendC--;
  }
  while (Serial.available()) {
    uint8_t ch = Serial.read();
    switch (rxState) {
      case 0: if (ch == 0xAA) rxState = 1; break;
      case 1: rxType = ch; rxLen = payloadLen(ch); rxIdx = 0; rxXor = ch; rxState = rxLen ? 2 : 3; break;
      case 2: rxBuf[rxIdx++] = ch; rxXor ^= ch; if (rxIdx >= rxLen) rxState = 3; break;
      case 3: if (rxXor == ch) dispatch(rxType, rxBuf); rxState = 0; break;
    }
  }
}

void loop() {
  pumpSerial();

  // entry completion -> advance queue (no ack; flow control is ok-on-receipt)
  if (entryDone) {
    entryDone = false;
    cli(); qHead = (qHead + 1) % QSIZE; qCount--; sei();
  }

  // start next entry if idle. `!entryDone` closes a race: if the ISR finished a move
  // AFTER the entryDone handler above ran this iteration, qHead isn't advanced yet —
  // starting here would re-run the just-finished move (extra steps). Wait one loop.
  if (!moveActive && !entryDone && qCount > 0) {
    volatile Entry &e = q[qHead];
    if (e.kind == CMD_MOVE) {
      startMove(e);
    } else { // CMD_PEN — executed here (stepping idle); keep draining serial during settle
      penServo.write(e.angle);
      unsigned long t0 = millis();
      while (millis() - t0 < e.settle) pumpSerial();   // <-- don't block RX
      cli(); qHead = (qHead + 1) % QSIZE; qCount--; sei();   // advance (already ok'd on receipt)
    }
  }
}
