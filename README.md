# DrawBot Web

Webapp to draw / type text / import images → export GRBL gcode for a servo pen plotter, or stream commands directly over serial.

## Run

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # -> dist/
```

## Features

- **Draw** — drag on canvas, freehand polylines (coords in mm).
- **Text** — opentype.js outlines → polylines. Default Roboto fetched from CDN; or load your own `.ttf`/`.otf`.
- **Image trace** — imagetracerjs (pure JS) raster → vector contours, auto-fit to bed.
- **Shapes** — line / rect / circle / polygon, drag-to-draw.
- **Editable objects** — select / move / resize (corner handles) / duplicate / delete / visibility; undo-redo (Ctrl+Z / Ctrl+Shift+Z).
- **GCode** — GRBL, mm/absolute. Pen via servo `M3 S.. / M5` (configurable). Y flipped to bottom-left origin (toggle).
- **Export** `.gcode` file, or **stream over Web Serial** (Chrome/Edge) with `ok`-ack flow control, live progress, STOP (soft-reset `0x18`), jog Home / Pen up / Pen down.

## Notes

- Web Serial needs Chrome/Edge over `localhost` or `https`.
- Pen commands: defaults `M3 S90` (down) / `M3 S0` (up). Set to your firmware's servo values in the GCode panel.
- If `$H` homing errors, your GRBL has homing disabled — skip Home, set origin manually.
- Tune **turd size** if trace produces too many specks (higher = drop more).

## Layout

```
src/
  App.jsx              UI + wiring
  store.js             zustand scene state (paths, bed, settings)
  components/Canvas.jsx  render bed + paths, freehand capture
  lib/gcode.js         polylines -> GRBL gcode
  lib/serial.js        Web Serial streaming (ok-ack)
  lib/text.js          opentype text -> polylines
  lib/trace.js         image -> potrace -> polylines
  lib/svgpath.js       svg "d" -> sampled polylines
  lib/geom.js          bounds / fit-to-bed
```
