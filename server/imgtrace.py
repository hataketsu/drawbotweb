"""Server-side image -> centerline polylines (sketch tracer), in numpy.

Port of the browser sketch.js pipeline so heavy work (thinning etc.) runs on the host,
not in the browser. gray -> blur -> threshold(ink/adaptive/edges) -> Zhang-Suen thinning
-> trace skeleton -> simplify/smooth/dedupe/join.
"""
import base64
import io
import math

import numpy as np
from PIL import Image, ImageFilter

from planner import rdp


def _decode(data_url, max_dim):
    """Decode to RGB on a white background (handles transparent PNGs)."""
    if "," in data_url:
        data_url = data_url.split(",", 1)[1]
    raw = base64.b64decode(data_url)
    im = Image.open(io.BytesIO(raw)).convert("RGBA")
    bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
    im = Image.alpha_composite(bg, im).convert("RGB")
    w, h = im.size
    s = min(1.0, max_dim / max(w, h))
    if s < 1.0:
        im = im.resize((max(1, int(w * s)), max(1, int(h * s))))
    return im


def _prep(data_url, opts):
    """RGB image -> grayscale (float). If opts.black, keep only near-black pixels (all
    channels low) -> separates black line-art from colored fills/background (e.g. sharingan
    black design on red). Returns gray where black=0, else 255."""
    im = _decode(data_url, int(opts.get("maxDim", 600)))
    blur = int(opts.get("blur", 1))
    if blur > 0:
        im = im.filter(ImageFilter.GaussianBlur(radius=float(blur)))
    rgb = np.asarray(im, dtype=np.float32)
    if opts.get("black"):
        t = float(opts.get("blackThr", 90))
        blackmask = rgb.max(axis=2) < t
        return np.where(blackmask, 0.0, 255.0).astype(np.float32)
    return 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]


def _gray(im, blur):  # legacy: im is RGB PIL
    if blur > 0:
        im = im.filter(ImageFilter.GaussianBlur(radius=float(blur)))
    rgb = np.asarray(im.convert("RGB"), dtype=np.float32)
    return 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]


def _binary(gray, opts):
    edges = bool(opts.get("edges"))
    invert = bool(opts.get("invert"))
    if edges:
        thr = float(opts.get("threshold", 40))
        gx = np.zeros_like(gray); gy = np.zeros_like(gray)
        gx[:, 1:-1] = gray[:, 2:] - gray[:, :-2]
        gy[1:-1, :] = gray[2:, :] - gray[:-2, :]
        mag = np.hypot(gx, gy)
        return (mag >= thr).astype(np.uint8)
    if opts.get("adaptive"):
        block = max(1, int(opts.get("block", 8)))
        C = float(opts.get("adaptiveC", 8))
        # local mean via box blur (uniform filter)
        k = block * 2 + 1
        pad = np.pad(gray, block, mode="edge")
        cs = pad.cumsum(0).cumsum(1)
        cs = np.pad(cs, ((1, 0), (1, 0)))
        H, W = gray.shape
        s = (cs[k:k + H, k:k + W] - cs[0:H, k:k + W] - cs[k:k + H, 0:W] + cs[0:H, 0:W])
        mean = s / (k * k)
        ink = (gray > mean + C) if invert else (gray < mean - C)
        return ink.astype(np.uint8)
    thr = float(opts.get("threshold", 128))
    ink = (gray > thr) if invert else (gray < thr)
    return ink.astype(np.uint8)


def _zhang_suen(img):
    img = img.astype(np.uint8).copy()
    def neigh(a):
        p = np.pad(a, 1)
        P2 = p[0:-2, 1:-1]; P3 = p[0:-2, 2:]; P4 = p[1:-1, 2:]; P5 = p[2:, 2:]
        P6 = p[2:, 1:-1]; P7 = p[2:, 0:-2]; P8 = p[1:-1, 0:-2]; P9 = p[0:-2, 0:-2]
        return P2, P3, P4, P5, P6, P7, P8, P9
    changed = True
    guard = 0
    while changed and guard < 100:
        guard += 1
        changed = False
        for step in (0, 1):
            P2, P3, P4, P5, P6, P7, P8, P9 = neigh(img)
            B = P2 + P3 + P4 + P5 + P6 + P7 + P8 + P9
            seq = [P2, P3, P4, P5, P6, P7, P8, P9, P2]
            A = np.zeros_like(B)
            for i in range(8):
                A += ((seq[i] == 0) & (seq[i + 1] == 1)).astype(np.uint8)
            cond = (img == 1) & (B >= 2) & (B <= 6) & (A == 1)
            if step == 0:
                cond &= (P2 * P4 * P6 == 0) & (P4 * P6 * P8 == 0)
            else:
                cond &= (P2 * P4 * P8 == 0) & (P2 * P6 * P8 == 0)
            if cond.any():
                img[cond] = 0
                changed = True
    return img


_N8 = [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)]


def _trace_skeleton(fg):
    H, W = fg.shape
    fgset = fg.astype(bool)
    deg = np.zeros((H, W), dtype=np.int8)
    ys, xs = np.nonzero(fgset)
    pts = list(zip(xs.tolist(), ys.tolist()))
    def nbrs(x, y):
        out = []
        for dx, dy in _N8:
            nx, ny = x + dx, y + dy
            if 0 <= nx < W and 0 <= ny < H and fgset[ny, nx]:
                out.append((nx, ny))
        return out
    for (x, y) in pts:
        deg[y, x] = len(nbrs(x, y))
    used = set()
    visited = np.zeros((H, W), dtype=bool)
    polys = []
    def ek(a, b):
        return (a, b) if a <= b else (b, a)

    def walk(sx, sy, nx, ny):
        poly = [(sx, sy)]
        px, py, cx, cy = sx, sy, nx, ny
        used.add(ek((px, py), (cx, cy)))
        while True:
            poly.append((cx, cy)); visited[cy, cx] = True
            if deg[cy, cx] != 2:
                break
            moved = False
            for (ax, ay) in nbrs(cx, cy):
                if (ax, ay) == (px, py):
                    continue
                k = ek((cx, cy), (ax, ay))
                if k in used:
                    continue
                used.add(k); px, py, cx, cy = cx, cy, ax, ay; moved = True; break
            if not moved:
                break
        return poly

    # from nodes (endpoints/junctions)
    for (x, y) in pts:
        if deg[y, x] == 2:
            continue
        for (ax, ay) in nbrs(x, y):
            if ek((x, y), (ax, ay)) in used:
                continue
            p = walk(x, y, ax, ay)
            if len(p) >= 2:
                polys.append(p)
    # remaining loops
    for (x, y) in pts:
        if visited[y, x] or deg[y, x] != 2:
            continue
        nb = nbrs(x, y)
        if not nb:
            continue
        p = walk(x, y, nb[0][0], nb[0][1])
        if len(p) >= 2:
            polys.append(p)
    return [[[float(x), float(y)] for (x, y) in p] for p in polys]


def _poly_len(p):
    return sum(math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) for i in range(1, len(p)))


def _chaikin(p, iters):
    closed = math.hypot(p[0][0] - p[-1][0], p[0][1] - p[-1][1]) < 1e-6
    for _ in range(iters):
        out = []
        if not closed:
            out.append(p[0])
        for i in range(len(p) - 1):
            x0, y0 = p[i]; x1, y1 = p[i + 1]
            out.append([x0 * 0.75 + x1 * 0.25, y0 * 0.75 + y1 * 0.25])
            out.append([x0 * 0.25 + x1 * 0.75, y0 * 0.25 + y1 * 0.75])
        if not closed:
            out.append(p[-1])
        else:
            out.append(out[0])
        p = out
    return p


def _join(polys, tol):
    if tol <= 0 or len(polys) > 2500:
        return polys
    segs = [list(p) for p in polys]
    used = [False] * len(segs)
    near = lambda a, b: math.hypot(a[0] - b[0], a[1] - b[1]) <= tol
    out = []
    for i in range(len(segs)):
        if used[i]:
            continue
        used[i] = True
        cur = segs[i]
        ext = True
        while ext:
            ext = False
            head, tail = cur[0], cur[-1]
            for j in range(len(segs)):
                if used[j]:
                    continue
                sg = segs[j]; sh, st = sg[0], sg[-1]
                if near(tail, sh):
                    cur = cur + sg[1:]
                elif near(tail, st):
                    cur = cur + sg[-2::-1]
                elif near(head, st):
                    cur = sg + cur[1:]
                elif near(head, sh):
                    cur = sg[::-1] + cur[1:]
                else:
                    continue
                used[j] = True; ext = True; break
        out.append(cur)
    return out


def _dedupe(polys, tol):
    if tol <= 0 or len(polys) < 2:
        return polys
    cell = tol
    grid = {}
    def key(x, y):
        return (int(x // cell), int(y // cell))
    def add(x, y):
        grid.setdefault(key(x, y), []).append((x, y))
    def near(x, y):
        cx, cy = int(x // cell), int(y // cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for (px, py) in grid.get((cx + dx, cy + dy), ()):
                    if math.hypot(x - px, y - py) <= tol:
                        return True
        return False
    out = []
    for poly in sorted(polys, key=len, reverse=True):
        inside = sum(1 for (x, y) in poly if near(x, y))
        if poly and inside / len(poly) > 0.7:
            continue
        out.append(poly)
        for (x, y) in poly:
            add(x, y)
    return out


def _erode1(m):
    """1px 4-connected erosion of a bool mask."""
    p = np.pad(m, 1)
    return m & p[0:-2, 1:-1] & p[2:, 1:-1] & p[1:-1, 0:-2] & p[1:-1, 2:]


def _dilate1(m):
    p = np.pad(m, 1)
    return m | p[0:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, 0:-2] | p[1:-1, 2:]


def _erodeN(m, n):
    for _ in range(int(n)):
        m = _erode1(m)
    return m


def _dilateN(m, n):
    for _ in range(int(n)):
        m = _dilate1(m)
    return m


def contour_fill(gray, thr, pen_px):
    """Slicer-style fill (à la OrcaSlicer): WALL first, then INFILL.
    1) outermost perimeter (inset by pen radius so the pen stays inside the edge) is
       emitted first, then concentric loops spiral inward (infill) — wall before infill.
    2) features thinner than the pen (which erosion would erase) are isolated by a
       morphological opening and drawn as a single centerline (skeleton) — never lost,
       and not double-drawn over the wide areas."""
    m0 = gray < thr
    r = max(1, int(round(pen_px / 2.0)))          # pen radius (px)
    step = max(1, int(round(pen_px * 0.9)))       # ring pitch (10% overlap)

    # split wide vs thin via opening (erode r then dilate r removes features < pen)
    opened = _dilateN(_erodeN(m0, r), r)
    thin = m0 & ~opened

    out = []
    # WALL + concentric INFILL on the wide regions, outer ring first
    m = _erodeN(opened, r)                         # inset wall by pen radius
    guard = 0
    while m.any() and guard < 5000:
        guard += 1
        out += _trace_skeleton((m & ~_erode1(m)).astype(np.uint8))
        m = _erodeN(m, step)
    # thin traces / pad openings: single centerline pass
    if thin.any():
        out += _trace_skeleton(_zhang_suen(thin.astype(np.uint8)))
    return out


def _hatch_layer(gray, thr, angle_deg, spacing, minlen):
    """Vectorized parallel hatch at angle; pen-down where gray<thr. Returns 2-pt polylines.
    The hot along-line loop is numpy (releases the GIL, so layers run truly in parallel)."""
    H, W = gray.shape
    cx, cy = W / 2.0, H / 2.0
    th = math.radians(angle_deg)
    dx, dy = math.cos(th), math.sin(th)
    nx, ny = -math.sin(th), math.cos(th)
    corners = [(0, 0), (W, 0), (0, H), (W, H)]
    tvals = [(x - cx) * dx + (y - cy) * dy for x, y in corners]
    ovals = [(x - cx) * nx + (y - cy) * ny for x, y in corners]
    ts = np.arange(min(tvals), max(tvals), 1.0)
    out = []
    o = min(ovals)
    omax = max(ovals)
    while o <= omax:
        px = cx + ts * dx + o * nx
        py = cy + ts * dy + o * ny
        ix = px.astype(np.int32); iy = py.astype(np.int32)
        inside = (ix >= 0) & (ix < W) & (iy >= 0) & (iy < H)
        dark = np.zeros(ts.shape, dtype=bool)
        if inside.any():
            di = dark[inside]
            di = gray[iy[inside], ix[inside]] < thr
            dark[inside] = di
        d = np.diff(dark.astype(np.int8))
        starts = list(np.where(d == 1)[0] + 1)
        ends = list(np.where(d == -1)[0] + 1)
        if dark[0]:
            starts = [0] + starts
        if dark[-1]:
            ends = ends + [len(dark)]
        for s, e in zip(starts, ends):
            seg = [[float(px[s]), float(py[s])], [float(px[e - 1]), float(py[e - 1])]]
            if _poly_len(seg) >= minlen:
                out.append(seg)
        o += spacing
    return out


def hatch_trace(data_url, opts):
    """Tonal crosshatch: darker pixels get hit by more angle-layers => denser strokes.
    Layers are independent -> run them in parallel threads (numpy drops the GIL)."""
    gray = _prep(data_url, opts)
    spacing = float(opts.get("spacing", 8))
    levels = opts.get("levels") or [[170, 0], [110, 90], [55, 45]]
    minlen = float(opts.get("minLen", 2))
    connect = opts.get("connect", True)
    def one(lv):
        segs = _hatch_layer(gray, float(lv[0]), float(lv[1]), spacing, minlen)
        # boustrophedon: link adjacent parallel lines end-to-end -> continuous snake.
        # Pen stays down across the fill -> no per-line pen-up "comma" + far fewer lifts.
        if connect and segs:
            segs = _join(segs, spacing * 1.5)
        return segs
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=min(4, len(levels))) as ex:
        results = list(ex.map(one, levels))
    return [s for r in results for s in r]


def outline_trace(data_url, opts):
    """Region outlines: 1px boundary of the thresholded mask, traced as polylines."""
    gray = _prep(data_url, opts)
    b = _binary(gray, opts).astype(bool)
    pad = np.pad(b, 1)
    allnb = pad[0:-2, 1:-1] & pad[2:, 1:-1] & pad[1:-1, 0:-2] & pad[1:-1, 2:]  # all 4-neighbors fg
    boundary = (b & ~allnb).astype(np.uint8)
    polys = _trace_skeleton(boundary)
    simplify = float(opts.get("simplify", 1.0))
    smooth = int(opts.get("smooth", 1))
    join_tol = float(opts.get("join", 2.0))
    min_len = float(opts.get("minLen", 4))
    if join_tol > 0:
        polys = _join(polys, join_tol)
    if simplify > 0:
        polys = [rdp(p, simplify) for p in polys if len(p) >= 2]
    if smooth > 0:
        polys = [_chaikin(p, smooth) for p in polys]
        polys = [rdp(p, max(simplify, 0.3)) for p in polys]
    if min_len > 0:
        polys = [p for p in polys if _poly_len(p) >= min_len]
    return [p for p in polys if len(p) >= 2]


def trace_image(data_url, opts):
    """Dispatch by opts.mode: 'hatch' | 'outline' | 'sketch'. All run on the host."""
    m = opts.get("mode")
    if m == "hatch":
        return hatch_trace(data_url, opts)
    if m == "outline":
        return outline_trace(data_url, opts)
    return sketch_trace(data_url, opts)


def sketch_trace(data_url, opts):
    gray = _prep(data_url, opts)
    binimg = _binary(gray, opts)
    skel = _zhang_suen(binimg)
    polys = _trace_skeleton(skel)
    # cleanup: join -> simplify -> smooth -> re-simplify -> dedupe -> drop short
    simplify = float(opts.get("simplify", 1.2))
    smooth = int(opts.get("smooth", 2))
    join_tol = float(opts.get("join", 2.5))
    dedupe = float(opts.get("dedupe", 0))
    min_len = float(opts.get("minLen", 4))
    if join_tol > 0:
        polys = _join(polys, join_tol)
    if simplify > 0:
        polys = [rdp(p, simplify) for p in polys if len(p) >= 2]
    if smooth > 0:
        polys = [_chaikin(p, smooth) for p in polys]
        polys = [rdp(p, max(simplify, 0.3)) for p in polys]
    if dedupe > 0:
        polys = _dedupe(polys, dedupe)
    if min_len > 0:
        polys = [p for p in polys if _poly_len(p) >= min_len]
    return [p for p in polys if len(p) >= 2]
