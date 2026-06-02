"""YAML config loader for the DrawBot host (Klipper-style config)."""
import os
import yaml


class Config:
    def __init__(self, d):
        self.raw = d
        self.mcu_port = d["mcu"]["serial"]
        self.mcu_baud = int(d["mcu"].get("baud", 250000))
        self.host = d["server"].get("host", "127.0.0.1")
        self.port = int(d["server"].get("port", 8765))
        self.tick_hz = float(d.get("mcu_tick_hz", 40000))

        self.bed_w = float(d["bed"]["width"])
        self.bed_h = float(d["bed"]["height"])

        sx, sy = d["steppers"]["x"], d["steppers"]["y"]
        self.spmm_x = float(sx["steps_per_mm"])
        self.spmm_y = float(sy["steps_per_mm"])
        self.inv_x = bool(sx.get("dir_invert", False))
        self.inv_y = bool(sy.get("dir_invert", False))
        self.vmax_x = float(sx.get("max_velocity", 200))
        self.vmax_y = float(sy.get("max_velocity", 200))

        m = d["motion"]
        self.accel = float(m.get("max_accel", 2000))
        self.vmax = float(m.get("max_velocity", 200))
        self.acc_x = float(sx.get("max_accel", self.accel))
        self.acc_y = float(sy.get("max_accel", self.accel))
        self.jdev = float(m.get("junction_deviation", 0.05))
        self.min_speed = float(m.get("min_speed", 3.0))
        # merge over-sampled points (RDP tolerance, mm) so curves don't become hundreds of
        # 0.1mm segments that starve the serial link -> stutter. 0 disables.
        self.simplify_tol = float(m.get("simplify_tol", 0.2))
        # merge strokes whose endpoints are within this (mm) -> fewer pen lifts / no re-dotting
        self.join_tol = float(m.get("join_tol", 0.6))

        self.disable_after_job = bool(d.get("motors", {}).get("disable_after_job", False))

        p = d["pen"]
        self.pen_up = int(p.get("up_angle", 60))
        self.pen_down = int(p.get("down_angle", 95))
        self.pen_settle = int(p.get("settle_ms", 120))
        self.travel_v = float(p.get("travel_velocity", self.vmax))

        # LLM (optional) for the Auto-settings button. From secrets.yaml / env / yaml.
        self.llm = d.get("llm") or {}
        self.llm.setdefault("base_url", os.environ.get("LLM_BASE_URL", ""))
        self.llm.setdefault("api_key", os.environ.get("LLM_API_KEY", ""))
        self.llm.setdefault("model", os.environ.get("LLM_MODEL", "claude-sonnet-4-6"))

    @staticmethod
    def load(path):
        with open(path) as f:
            data = yaml.safe_load(f)
        sec = os.path.join(os.path.dirname(os.path.abspath(path)), "secrets.yaml")
        if os.path.exists(sec):
            with open(sec) as f:
                extra = yaml.safe_load(f) or {}
            data.update(extra)  # secrets (e.g. llm) override
        return Config(data)
