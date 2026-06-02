"""Motion planner: polylines (machine mm) -> MCU segment/pen lines.

Look-ahead trapezoidal acceleration with junction-deviation corner speeds, then each
move is encoded as one MCU 'S' segment (Bresenham major/minor + linear interval ramp).
Pen ops become 'P' lines and force a full stop at their boundary.
"""
import math

import numpy as np


class Move:
    __slots__ = ("fx", "fy", "tx", "ty", "L", "ux", "uy", "vnom", "acc",
                 "sx", "sy", "nMaj", "nMin", "aMaj", "dirX", "dirY")


def _seg_speed_limit(cfg, ux, uy, vnom):
    v = min(vnom, cfg.vmax)
    if abs(ux) > 1e-9:
        v = min(v, cfg.vmax_x / abs(ux))
    if abs(uy) > 1e-9:
        v = min(v, cfg.vmax_y / abs(uy))
    return v


def _junction_speed(cfg, a_unit, b_unit, accel):
    # grbl-style junction deviation
    dot = a_unit[0] * b_unit[0] + a_unit[1] * b_unit[1]
    cos_theta = -dot  # angle between the *travel* directions
    if cos_theta > 0.9999:        # near reversal -> must stop
        return 0.0
    if cos_theta < -0.9999:       # straight through -> no limit
        return cfg.vmax
    sin_half = math.sqrt(max(0.0, (1.0 - cos_theta) / 2.0))
    if sin_half < 1e-9:
        return cfg.vmax
    r = cfg.jdev * sin_half / (1.0 - sin_half)
    return math.sqrt(accel * r)


def _make_move(cfg, sx, sy, vn, tick):
    if sx == 0 and sy == 0:
        return None
    m = Move()
    m.sx, m.sy = sx, sy
    dxmm = sx / cfg.spmm_x
    dymm = sy / cfg.spmm_y
    m.L = math.hypot(dxmm, dymm)
    m.ux = dxmm / m.L
    m.uy = dymm / m.L
    am = abs(sx) >= abs(sy)
    m.aMaj = 0 if am else 1
    m.nMaj = abs(sx) if am else abs(sy)
    m.nMin = abs(sy) if am else abs(sx)
    m.dirX = (1 if sx > 0 else 0) ^ (1 if cfg.inv_x else 0)
    m.dirY = (1 if sy > 0 else 0) ^ (1 if cfg.inv_y else 0)
    vn2 = _seg_speed_limit(cfg, m.ux, m.uy, vn)
    m.vnom = min(vn2, (tick * m.L) / m.nMaj)  # cap to interval>=1 tick
    # path accel limited by the slower/heavier axis component
    a = cfg.accel
    if abs(m.ux) > 1e-9:
        a = min(a, cfg.acc_x / abs(m.ux))
    if abs(m.uy) > 1e-9:
        a = min(a, cfg.acc_y / abs(m.uy))
    m.acc = a
    return m


def plan_path(cfg, pts, feed):
    """Plan a single continuous polyline (machine mm), full stop both ends. No pen."""
    cur = list(pts[0])
    run = []
    for p in pts[1:]:
        sx = round((p[0] - cur[0]) * cfg.spmm_x)
        sy = round((p[1] - cur[1]) * cfg.spmm_y)
        cur = [p[0], p[1]]
        m = _make_move(cfg, sx, sy, feed, cfg.tick_hz)
        if m:
            run.append(m)
    return _plan_run(cfg, run, cfg.tick_hz) if run else []


def rdp(pts, eps):
    """Ramer-Douglas-Peucker: drop points within eps of the line. Cuts over-sampled curves."""
    if eps <= 0 or len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = pts[a]; bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy or 1.0
        maxd = -1.0; idx = -1
        for i in range(a + 1, b):
            px, py = pts[i]
            t = ((px - ax) * dx + (py - ay) * dy) / L2
            cxp = ax + t * dx; cyp = ay + t * dy
            d = math.hypot(px - cxp, py - cyp)
            if d > maxd:
                maxd = d; idx = i
        if maxd > eps and idx > 0:
            keep[idx] = True
            stack.append((a, idx)); stack.append((idx, b))
    return [p for i, p in enumerate(pts) if keep[i]]


def _plen(p):
    return sum(math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) for i in range(1, len(p)))


def _clean_polys(polys, eps=0.08, minlen=0.2):
    """Drop coincident/near points and tiny strokes (these cause the pen to tap a dot)."""
    out = []
    for p in polys:
        if not p:
            continue
        q = [p[0]]
        for pt in p[1:]:
            if math.hypot(pt[0] - q[-1][0], pt[1] - q[-1][1]) >= eps:
                q.append(pt)
        if len(q) >= 2 and _plen(q) >= minlen:
            out.append(q)
    return out


def _join_polys(polys, tol):
    """Merge strokes whose endpoints are within tol -> fewer pen up/down at the same spot."""
    if tol <= 0 or len(polys) > 4000:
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
            for j in range(len(segs)):
                if used[j]:
                    continue
                s = segs[j]
                if near(cur[-1], s[0]):
                    cur = cur + s[1:]
                elif near(cur[-1], s[-1]):
                    cur = cur + s[-2::-1]
                elif near(cur[0], s[-1]):
                    cur = s + cur[1:]
                elif near(cur[0], s[0]):
                    cur = s[::-1] + cur[1:]
                else:
                    continue
                used[j] = True; ext = True; break
        out.append(cur)
    return out


def _optimize_order(polys, start):
    """Greedy nearest-neighbour stroke ordering: pen always goes to the closest next
    stroke (reversing it if its far end is nearer) -> minimal travel, plots area-by-area
    instead of jumping around."""
    n = len(polys)
    if n <= 2:
        return polys
    starts = np.array([p[0] for p in polys], dtype=float)
    ends = np.array([p[-1] for p in polys], dtype=float)
    used = np.zeros(n, dtype=bool)
    out = []
    cx, cy = start
    BIG = 1e18
    for _ in range(n):
        ds = (starts[:, 0] - cx) ** 2 + (starts[:, 1] - cy) ** 2
        de = (ends[:, 0] - cx) ** 2 + (ends[:, 1] - cy) ** 2
        ds[used] = BIG; de[used] = BIG
        i_s = int(ds.argmin()); i_e = int(de.argmin())
        if ds[i_s] <= de[i_e]:
            i, rev = i_s, False
        else:
            i, rev = i_e, True
        used[i] = True
        p = polys[i][::-1] if rev else polys[i]
        out.append(p)
        cx, cy = p[-1]
    return out


def build_ops(polys, pen_up, pen_down, settle, feed, travel_v):
    """polys: list of polylines [[x,y],...] in machine mm. Returns op list."""
    ops = [("pen", pen_up, settle)]
    for poly in polys:
        if len(poly) < 2:
            continue
        ops.append(("move", poly[0][0], poly[0][1], travel_v))  # rapid, pen up
        ops.append(("pen", pen_down, settle))
        for p in poly[1:]:
            ops.append(("move", p[0], p[1], feed))
        ops.append(("pen", pen_up, settle))
    return ops


def plan(cfg, polys, *, feed, pen_up, pen_down, settle, start=(0.0, 0.0), close=False):
    travel_v = cfg.travel_v
    if cfg.simplify_tol > 0:
        polys = [rdp(p, cfg.simplify_tol) for p in polys]
    polys = _clean_polys(polys)                 # drop dot/tiny strokes + dup points
    polys = _join_polys(polys, cfg.join_tol)    # merge near endpoints -> fewer pen lifts
    polys = _optimize_order(polys, start)       # nearest-neighbour -> minimal travel
    ops = build_ops(polys, pen_up, pen_down, settle, feed, travel_v)
    if close:
        # return to start so multi-pass replays line up (segments are relative)
        ops.append(("pen", pen_up, settle))
        ops.append(("move", start[0], start[1], travel_v))

    # Expand into an ordered token list, where moves are grouped between pen stops.
    # We emit lines in order; planning is done per contiguous move-chain.
    lines = []
    cur = list(start)
    tick = cfg.tick_hz

    # collect into runs separated by pen ops
    i = 0
    n = len(ops)
    while i < n:
        op = ops[i]
        if op[0] == "pen":
            lines.append("P %d %d" % (int(op[1]), int(op[2])))
            i += 1
            continue
        # gather a run of moves
        run = []
        while i < n and ops[i][0] == "move":
            _, tx, ty, vn = ops[i]
            sx = round((tx - cur[0]) * cfg.spmm_x)
            sy = round((ty - cur[1]) * cfg.spmm_y)
            cur[0], cur[1] = tx, ty
            m = _make_move(cfg, sx, sy, vn, tick)
            if m:
                run.append(m)
            i += 1

        if run:
            lines.extend(_plan_run(cfg, run, tick))

    return lines


def _plan_run(cfg, run, tick):
    nseg = len(run)
    # junction velocities vj[0..nseg]; ends = 0 (chain starts/ends at a pen stop)
    vj = [0.0] * (nseg + 1)
    for k in range(1, nseg):
        prev, cur = run[k - 1], run[k]
        vjk = _junction_speed(cfg, (prev.ux, prev.uy), (cur.ux, cur.uy), min(prev.acc, cur.acc))
        vj[k] = min(vjk, prev.vnom, cur.vnom)
    # reverse pass: entry limited by ability to decelerate to exit
    for k in range(nseg - 1, -1, -1):
        L = run[k].L
        vj[k] = min(vj[k], math.sqrt(vj[k + 1] ** 2 + 2 * run[k].acc * L))
    # forward pass: exit limited by ability to accelerate from entry
    for k in range(nseg):
        L = run[k].L
        vj[k + 1] = min(vj[k + 1], math.sqrt(vj[k] ** 2 + 2 * run[k].acc * L))

    out = []
    vmin = cfg.min_speed
    for k in range(nseg):
        m = run[k]
        a = m.acc
        ve = max(vj[k], vmin)
        vx = max(vj[k + 1], vmin)
        vc = max(m.vnom, vmin)
        # trapezoid distances (mm)
        da = max(0.0, (vc * vc - ve * ve) / (2 * a))
        dd = max(0.0, (vc * vc - vx * vx) / (2 * a))
        if da + dd > m.L:  # triangular: lower the peak
            vc = math.sqrt((2 * a * m.L + ve * ve + vx * vx) / 2.0)
            vc = max(vc, max(ve, vx))
            da = max(0.0, (vc * vc - ve * ve) / (2 * a))
            dd = max(0.0, m.L - da)
        # mm -> major steps
        nAcc = int(round(da * m.nMaj / m.L))
        nDec = int(round(dd * m.nMaj / m.L))
        if nAcc + nDec > m.nMaj:
            nDec = m.nMaj - nAcc
            if nDec < 0:
                nAcc = m.nMaj
                nDec = 0

        def iv(v):
            r = v * m.nMaj / m.L  # major steps/s
            t = tick / max(r, 1e-6)
            return int(max(1, min(65535, round(t))))

        out.append("S %d %d %d %d %d %d %d %d %d %d" % (
            m.aMaj, m.dirX, m.dirY, m.nMaj, m.nMin,
            iv(ve), iv(vc), iv(vx), nAcc, nDec))
    return out
