#!/usr/bin/env python3
"""DrawBot host server. Usage: python main.py --config drawbot.yaml"""
import argparse
import asyncio

from config import Config
from mcu import MCU
from server import App


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", "-c", default="drawbot.yaml")
    ap.add_argument("--port", help="override MCU serial port")
    args = ap.parse_args()

    cfg = Config.load(args.config)
    if args.port:
        cfg.mcu_port = args.port

    print("Opening MCU %s @ %d ..." % (cfg.mcu_port, cfg.mcu_baud))
    mcu = MCU(cfg.mcu_port, cfg.mcu_baud)
    app = App(cfg, mcu)
    try:
        asyncio.run(app.run())
    except KeyboardInterrupt:
        pass
    finally:
        mcu.reset()
        mcu.close()


if __name__ == "__main__":
    main()
