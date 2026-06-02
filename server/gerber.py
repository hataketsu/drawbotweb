"""Gerber -> pen-plotter fill, VECTOR (Shapely), à la FlatCAM "paint" / pcb2gcode.

Build the copper as exact Shapely polygons, then fill each region by offsetting the
boundary inward by the pen width (wall first, then concentric infill) — clean, accurate,
ordered. Thin traces (<= pen) keep their Gerber centerline so nothing is lost.
Output is real-mm polylines.
"""
import math

from gerbonara import GerberFile
from shapely import affinity
from shapely.geometry import LineString, Point, Polygon, MultiPolygon
from shapely.ops import unary_union

MITRE = 2  # shapely join_style mitre (sharp corners, good for PCB)


def _prims_to_geom(gf):
    """gerbonara primitives -> (copper polygon, list of thin trace centerlines [mm])."""
    dark, clear, centerlines = [], [], []
    for o in gf.objects:
        for p in o.to_primitives("mm"):
            tn = type(p).__name__
            g = None
            if tn == "Line":
                ls = LineString([(p.x1, p.y1), (p.x2, p.y2)])
                g = ls.buffer(p.width / 2.0, cap_style=1, join_style=1)  # round
                if p.polarity_dark and p.width <= 0:  # zero-width = pure path
                    centerlines.append([(p.x1, p.y1), (p.x2, p.y2)])
                # remember centerline for thin-trace fallback
                if p.polarity_dark:
                    centerlines.append((LineString([(p.x1, p.y1), (p.x2, p.y2)]), p.width))
            elif tn == "Circle":
                g = Point(p.x, p.y).buffer(max(p.r, 1e-3))
            elif tn == "Rectangle":
                b = Polygon([(-p.w / 2, -p.h / 2), (p.w / 2, -p.h / 2), (p.w / 2, p.h / 2), (-p.w / 2, p.h / 2)])
                if getattr(p, "rotation", 0):
                    b = affinity.rotate(b, p.rotation, origin=(0, 0))
                g = affinity.translate(b, p.x, p.y)
            elif tn == "ArcPoly":
                pts = list(p.outline)
                if len(pts) >= 3:
                    g = Polygon(pts).buffer(0)
            if g is None or g.is_empty:
                continue
            (dark if p.polarity_dark else clear).append(g)
    copper = unary_union(dark) if dark else Polygon()
    if clear:
        copper = copper.difference(unary_union(clear))
    return copper, centerlines


def _rings(geom):
    """yield coordinate rings (exterior + holes) of a Polygon/MultiPolygon."""
    if geom.is_empty:
        return
    polys = geom.geoms if isinstance(geom, MultiPolygon) else [geom]
    for poly in polys:
        if poly.is_empty:
            continue
        yield list(poly.exterior.coords)
        for ring in poly.interiors:
            yield list(ring.coords)


def _paint(copper, pen):
    """FlatCAM-style paint: wall (boundary inset by pen radius) then concentric infill."""
    out = []
    step = pen * 0.6  # 40% overlap -> solid fill even on thin pads (no center gap)
    cur = copper.buffer(-pen / 2.0, join_style=MITRE)
    guard = 0
    while (not cur.is_empty) and guard < 3000:
        guard += 1
        for r in _rings(cur):
            out.append(r)
        cur = cur.buffer(-step, join_style=MITRE)
    return out


def trace_gerber(text, opts):
    pen = float(opts.get("penWidth", 0.4))
    mirror = bool(opts.get("mirror", False))
    gf = GerberFile.from_string(text)
    (x0, y0), (x1, y1) = gf.bounding_box("mm")
    copper, centerlines = _prims_to_geom(gf)

    polys_mm = []
    if not copper.is_empty:
        polys_mm.extend(_paint(copper, pen))
    # thin traces the paint can't reach (width <= pen) -> their exact centerline
    for item in centerlines:
        if isinstance(item, tuple):
            ls, w = item
            if w <= pen * 1.05:
                polys_mm.append(list(ls.coords))

    # to real mm, Y down (image-like), mirror X for bottom layer
    out = []
    for ring in polys_mm:
        mm = []
        for x, y in ring:
            mx = (x1 - x) if mirror else (x - x0)
            mm.append([mx, y1 - y])
        if len(mm) >= 2:
            out.append(mm)
    return {"polys": out, "w": round(x1 - x0, 2), "h": round(y1 - y0, 2)}
