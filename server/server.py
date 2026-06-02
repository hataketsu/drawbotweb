"""WebSocket bridge: webapp <-> planner <-> MCU.

webapp -> server messages (JSON):
  {type:'job',  polys:[[[x,y],...]], opts:{feed,penUp,penDown,settle,flipX,flipY,bedW,bedH}}
  {type:'jog',  dx, dy, feed}
  {type:'pen',  down: true|false}
  {type:'zero'}                     set current position as origin
  {type:'stop'}                     abort + clear MCU queue
server -> webapp:
  {type:'hello', bed, pen, qsize}
  {type:'state', state, x, y, done, total, busy}
"""
import asyncio
import json
import threading

import websockets

from planner import plan, plan_path


class App:
    def __init__(self, cfg, mcu):
        self.cfg = cfg
        self.mcu = mcu
        self.pos = [0.0, 0.0]          # machine mm
        self.busy = False
        self.stop = threading.Event()
        self.total = 0
        self.done = 0
        self.base = 0
        self.clients = set()

    # ---- machine transform (match webapp gcode flips) ----
    def _machine(self, x, y, bw, bh, fx, fy):
        return ((bw - x) if fx else x, (bh - y) if fy else y)

    # ---- blocking workers (run via to_thread) ----
    def _stream(self, lines, end_pos):
        self.base = self.mcu.completed
        self.done = 0
        self.total = len(lines)
        self.busy = True
        self.stop.clear()
        self.mcu.enable(True)
        for ln in lines:
            if self.stop.is_set():
                break
            if not self.mcu.send(ln, abort=self.stop.is_set):
                break
        if not self.stop.is_set():
            self.mcu.wait_done(abort=self.stop.is_set)  # wait for motion to finish
            self.pos = list(end_pos)
            if self.cfg.disable_after_job:
                self.mcu.enable(False)
        self.busy = False

    # ---- message dispatch ----
    async def dispatch(self, msg, ws=None):
        cfg = self.cfg
        t = msg.get("type")
        if t == "job":
            if self.busy:
                return
            o = msg.get("opts", {})
            bw = float(o.get("bedW", cfg.bed_w)); bh = float(o.get("bedH", cfg.bed_h))
            fx = bool(o.get("flipX", False)); fy = bool(o.get("flipY", True))
            # per-job speed overrides from the webapp
            if "vmax" in o:
                cfg.vmax = cfg.vmax_x = cfg.vmax_y = float(o["vmax"])
            if "accel" in o:
                cfg.accel = cfg.acc_x = cfg.acc_y = float(o["accel"])
            if "travel" in o:
                cfg.travel_v = float(o["travel"])
            if "simplify" in o:
                cfg.simplify_tol = float(o["simplify"])
            if "join" in o:
                cfg.join_tol = float(o["join"])
            feed = float(o.get("feed", cfg.vmax))
            pu = int(o.get("penUp", cfg.pen_up)); pd = int(o.get("penDown", cfg.pen_down))
            st = int(o.get("settle", cfg.pen_settle))
            polys = [[self._machine(p[0], p[1], bw, bh, fx, fy) for p in poly]
                     for poly in msg["polys"] if len(poly) >= 2]
            passes = max(1, int(o.get("passes", 1)))
            lines = plan(cfg, polys, feed=feed, pen_up=pu, pen_down=pd, settle=st,
                         start=tuple(self.pos), close=passes > 1)
            if passes > 1:
                lines = lines * passes   # redraw whole job N times (solid etch-resist)
                end = list(self.pos)     # job returns to start each pass
            else:
                end = self.pos
                for poly in polys:
                    if poly:
                        end = list(poly[-1])
            asyncio.create_task(asyncio.to_thread(self._stream, lines, end))
        elif t == "jog":
            if self.busy:
                return
            feed = float(msg.get("feed", cfg.travel_v))
            tgt = [self.pos[0] + float(msg.get("dx", 0)), self.pos[1] + float(msg.get("dy", 0))]
            lines = plan_path(cfg, [self.pos, tgt], feed)
            asyncio.create_task(asyncio.to_thread(self._stream, lines, tgt))
        elif t == "pen":
            ang = cfg.pen_down if msg.get("down") else cfg.pen_up
            await asyncio.to_thread(self.mcu.send, "P %d %d" % (ang, cfg.pen_settle))
        elif t == "trace":
            import imgtrace
            opts = msg.get("opts", {})
            polys = await asyncio.to_thread(imgtrace.trace_image, msg["image"], opts)
            if ws is not None:
                await ws.send(json.dumps({"type": "traced", "polys": polys, "reqId": msg.get("reqId")}))
        elif t == "autoset":
            import llm
            try:
                opts = await asyncio.to_thread(llm.suggest_settings, self.cfg.llm, msg["image"], msg.get("mode"))
            except Exception as e:
                opts = {"error": str(e)}
            if ws is not None:
                await ws.send(json.dumps({"type": "autoset", "opts": opts, "reqId": msg.get("reqId")}))
        elif t == "gerber":
            import gerber
            try:
                res = await asyncio.to_thread(gerber.trace_gerber, msg["text"], msg.get("opts", {}))
            except Exception as e:
                res = {"error": str(e)}
            if ws is not None:
                await ws.send(json.dumps({"type": "gerber", **res, "reqId": msg.get("reqId")}))
        elif t == "motors":
            self.mcu.enable(bool(msg.get("on", True)))
        elif t == "zero":
            self.pos = [0.0, 0.0]
        elif t == "stop":
            self.stop.set()
            self.mcu.reset()
            self.busy = False

    async def handler(self, ws):
        self.clients.add(ws)
        await ws.send(json.dumps({
            "type": "hello",
            "bed": {"w": self.cfg.bed_w, "h": self.cfg.bed_h},
            "pen": {"up": self.cfg.pen_up, "down": self.cfg.pen_down, "settle": self.cfg.pen_settle},
            "qsize": self.mcu.qsize,
        }))
        try:
            async for raw in ws:
                try:
                    await self.dispatch(json.loads(raw), ws)
                except Exception as e:
                    await ws.send(json.dumps({"type": "error", "msg": str(e)}))
        finally:
            self.clients.discard(ws)

    async def broadcaster(self):
        while True:
            self.done = max(0, self.mcu.completed - self.base)
            if self.clients:
                st = json.dumps({
                    "type": "state",
                    "state": "run" if self.busy else "idle",
                    "x": round(self.pos[0], 2), "y": round(self.pos[1], 2),
                    "done": self.done, "total": self.total, "busy": self.busy,
                })
                await asyncio.gather(*[c.send(st) for c in list(self.clients)], return_exceptions=True)
            await asyncio.sleep(0.2)

    async def run(self):
        async with websockets.serve(self.handler, self.cfg.host, self.cfg.port):
            print("DrawBot server ws://%s:%d  (MCU q=%d)" % (self.cfg.host, self.cfg.port, self.mcu.qsize))
            await self.broadcaster()
