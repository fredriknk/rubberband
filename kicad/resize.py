"""Remove bands from a KiCad board's Edge.Cuts. Run with KiCad's Python."""

import argparse
import json
import math
from pathlib import Path
import shutil

import pcbnew

from areas import classify_areas, restricts_parts
from constraints import find, load, select
from export import local, owned_box, pose


MM = 1_000_000
EDGE = pcbnew.Edge_Cuts
SEGMENT = pcbnew.SHAPE_T_SEGMENT
ARC = pcbnew.SHAPE_T_ARC
RECT = pcbnew.SHAPE_T_RECT
CIRCLE = pcbnew.SHAPE_T_CIRCLE
POLYGON = pcbnew.SHAPE_T_POLY


def point(p):
    return p.x, p.y


def vector(p):
    return pcbnew.VECTOR2I(*p)


def add(p, d):
    return p[0] + d[0], p[1] + d[1]


def subtract(p, q):
    return p[0] - q[0], p[1] - q[1]


def edges(ring):
    return zip(ring, ring[1:] + ring[:1])


def contour(chain):
    return [point(chain.CPoint(i)) for i in range(chain.PointCount())]


def contours(board):
    outline = pcbnew.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(outline, True) or outline.OutlineCount() != 1:
        raise ValueError("expected one closed outer Edge.Cuts contour")
    return [contour(outline.Outline(0))] + [
        contour(outline.Hole(0, i)) for i in range(outline.HoleCount(0))
    ]


def orientation(a, b, c):
    x, y = subtract(b, a)
    u, v = subtract(c, a)
    return x * v - y * u


def on(p, a, b):
    return (orientation(a, b, p) == 0 and
            all(min(u, v) <= x <= max(u, v) for x, u, v in zip(p, a, b)))


def cross(a, b, c, d):
    return orientation(a, b, c) * orientation(a, b, d) < 0 and orientation(c, d, a) * orientation(c, d, b) < 0


def intersects(a, b, c, d):
    return cross(a, b, c, d) or on(a, c, d) or on(b, c, d) or on(c, a, b) or on(d, a, b)


def inside(p, ring):
    x, y = p
    return sum((a[1] > y) != (b[1] > y) and x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])
               for a, b in edges(ring)) % 2 == 1


def covers(outer, p):
    return inside(p, outer) or any(on(p, a, b) for a, b in edges(outer))


def validate_outline(original, resized):
    def area(ring):
        return sum(a[0] * b[1] - a[1] * b[0] for a, b in edges(ring))

    segments = list(edges(resized))
    if area(original) * area(resized) <= 0:
        raise ValueError("the outline folds over")
    for i, ((a, b), (c, d)) in enumerate(zip(segments, edges(original))):
        if a == b or any(x * y < 0 for x, y in zip(subtract(b, a), subtract(d, c))):
            raise ValueError("the outline folds over")
        for j in range(i + 2, len(segments)):
            if (i or j != len(segments) - 1) and intersects(a, b, *segments[j]):
                raise ValueError("the outline crosses itself")


def collide(a, b, delta):
    ae, be = list(edges(a)), list(edges(b))
    return (inside(a[0], b) or inside(b[0], a)
            or any(intersects(p, q, u, v) for p, q in ae for u, v in be)
            or any(intersects(p, add(p, delta), u, v) for p in a for u, v in be)
            or any(intersects(p, subtract(p, delta), u, v) for p in b for u, v in ae))


def validate_features(features, original, resized):
    old, boundary = list(edges(original)), list(edges(resized))
    for i, (polys, shift, side) in enumerate(features):
        for poly, _ in polys:
            moved = [add(p, shift) for p in poly]
            if any(not covers(resized, p) and (side is None or covers(original, q)) for p, q in zip(moved, poly)):
                raise ValueError("a fixed feature crosses the resized outline")
            for (a, b), (u, v) in zip(edges(moved), edges(poly)):
                for (c, d), (p, q) in zip(boundary, old):
                    if side is None and intersects(a, b, c, d):
                        raise ValueError("a cutout touches the resized outline")
                    if side is not None and cross(a, b, c, d) and not cross(u, v, p, q):
                        raise ValueError("a fixed feature crosses the resized outline")
        for other, move, other_side in features[i + 1:]:
            delta = subtract(shift, move)
            if delta != (0, 0) and any(
                (side is None or other_side is None or side == other_side or drill or other_drill)
                and collide(a, b, delta) for a, drill in polys for b, other_drill in other
            ):
                raise ValueError("fixed features collide")


def shape_path(shape, rings):
    kind = shape.GetShape()
    if kind == CIRCLE:
        c, radius = point(shape.GetCenter()), shape.GetRadius()
        for i, ring in enumerate(rings):
            # KiCad circumscribes its circle approximation, so its vertices
            # are slightly farther from the centre than the analytic radius.
            if len(ring) > 4 and all(abs(math.dist(c, p) - radius) <= 0.01 * MM for p in ring):
                return i, ring
    else:
        start, end = point(shape.GetStart()), point(shape.GetEnd())
        if kind == POLYGON:
            vertices = [point(p) for p in shape.GetPolyPoints()]
        elif kind == RECT:
            vertices = [start, (start[0], end[1]), end, (end[0], start[1])]
        else:
            vertices = [start, end]
        for i, ring in enumerate(rings):
            nearest = [min(range(len(ring)), key=lambda k: math.dist(p, ring[k])) for p in vertices]
            if any(math.dist(p, ring[k]) > 100 for p, k in zip(vertices, nearest)):
                continue
            if kind != ARC:
                return i, vertices
            first, last = nearest
            wrapped = ring + ring
            end_index = last + (len(ring) if last < first else 0)
            start_index = first + (len(ring) if first < last else 0)
            paths = [wrapped[first:end_index + 1], wrapped[last:start_index + 1][::-1]]
            mid = point(shape.GetArcMid())
            path = min(paths, key=lambda seq: min(math.dist(mid, p) for p in seq))
            return i, [start, *path[1:-1], end]
    raise ValueError("could not associate an Edge.Cuts graphic with its contour")


def footprint_geometry(board, footprint, areas):
    clearance = board.GetDesignSettings().m_CopperEdgeClearance / MM
    pads, body, through, _ = local(pcbnew.FOOTPRINT(footprint), clearance)
    at = pose(footprint)
    x, y = round(at["x"] * MM), round(at["y"] * MM)
    angle = math.radians(at["rot"])
    c, s = math.cos(angle), math.sin(angle)

    def quad(box):
        x0, y0, x1, y1 = (box[k] for k in ("x0", "y0", "x1", "y1"))
        return [(x + round(MM * (a * c + b * s)), y + round(MM * (b * c - a * s)))
                for a, b in [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]

    pad_boxes = [dict(x0=p["x"] - p["w"] / 2, x1=p["x"] + p["w"] / 2,
                      y0=p["y"] - p["h"] / 2, y1=p["y"] + p["h"] / 2) for p in pads]
    polygons = [(quad(box), False) for box in ([body] if body else []) + pad_boxes]
    polygons.extend((quad(box), True) for box in through)
    polygons.extend((quad(owned_box(footprint, zone)), True) for zone in areas if restricts_parts(zone))
    return polygons or [([(x, y)], False)]


def squeeze_area(zone, follow):
    original = pcbnew.SHAPE_POLY_SET(zone.Outline())
    shape = zone.Outline()
    shape.RemoveAllContours()
    for i in range(original.OutlineCount()):
        rings = [contour(original.COutline(i)), *(contour(original.CHole(i, h)) for h in range(original.HoleCount(i)))]
        moved = iter(follow([p for ring in rings for p in ring]))
        shape.NewOutline()
        for n, ring in enumerate(rings):
            points = [next(moved) for _ in ring]
            # A hole that the strip swallows is gone.
            if n and any(new[old.index(min(old))] >= new[old.index(max(old))]
                         for old, new in zip(zip(*ring), zip(*points))):
                continue
            hole = shape.NewHole(i) if n else -1
            for p in points:
                shape.Append(*p, i, hole)


def squeeze_constraints(data, follow):
    def box(rule):
        points = [(rule["x0"], rule["y0"]), (rule["x1"], rule["y1"]), *((p["x"], p["y"]) for p in rule.get("points", ()))]
        (a, b, *rest) = [(x / MM, y / MM) for x, y in follow([(round(x * MM), round(y * MM)) for x, y in points])]
        result = {**rule, "x0": a[0], "y0": a[1], "x1": b[0], "y1": b[1]}
        if "points" in rule:
            result["points"] = [dict(x=x, y=y) for x, y in rest]
        return result

    result = dict(data)
    if "regions" in data:
        result["regions"] = {ref: box(rule) for ref, rule in data["regions"].items()}
    if "keepouts" in data:
        result["keepouts"] = [box(rule) for rule in data["keepouts"]]
    return result


def resize(board, dx, dy, prefixes=(), constraints=None, move_mounting_holes=False,
           movable=("right", "bottom"), fixed_refs=()):
    from antenna import spatial_role

    data = constraints or {}
    if dx == dy == 0:
        return data
    rings = contours(board)
    outer = rings[0]
    # export.py rounds the coordinates to 0.0001 mm.
    centre = [(round(min(a) / 100) + round(max(a) / 100)) * 50 for a in zip(*outer)]

    def split(d, near, far):
        if d and near not in movable and far not in movable:
            raise ValueError("no movable edge on a requested axis")
        first = (d // 2 if far in movable else d) if near in movable else 0
        return first, d - first

    moves_by_axis = [split(dx, "left", "right"), split(dy, "top", "bottom")]

    def shift(p):
        return tuple(-hi if x > c + 50 else lo for x, c, (lo, hi) in zip(p, centre, moves_by_axis))

    def rigid(poly):
        return tuple(-hi if min(values) > c + 50 else lo if max(values) <= c + 50 else 0
                     for values, c, (lo, hi) in zip(zip(*poly), centre, moves_by_axis))

    def follow(points):
        # An area across the middle and narrower than the strip stays whole, like a cutout there.
        stays = [lo <= c + 50 < hi and hi - lo <= d
                 for (lo, hi), c, d in zip(((min(a), max(a)) for a in zip(*points)), centre, (dx, dy))]
        return [tuple(v if stay else v + move for v, move, stay in zip(p, shift(p), stays)) for p in points]

    outline = [add(p, shift(p)) for p in outer]
    validate_outline(outer, outline)
    hole_moves = [rigid(ring) for ring in rings[1:]]
    features = [([(ring, False)], move, None) for ring, move in zip(rings[1:], hole_moves)]
    footprints = list(board.GetFootprints())
    refs = {f.GetReference() for f in footprints}
    fixed_refs = set(fixed_refs) | set(select(data.get("fixed", []), refs))
    if missing := fixed_refs.difference(refs):
        raise ValueError("fixed parts missing from the board: " + ", ".join(sorted(missing)))
    groups = []
    for patterns in data.get("lockedGroups", []):
        members = set(select(patterns, refs))
        groups.append([f for f in footprints if f.GetReference() in members])
    grouped = {f.m_Uuid.AsString() for group in groups for f in group}
    shapes = [(board, shape) for shape in board.GetDrawings() if shape.GetLayer() == EDGE]
    owned, unowned, _ = classify_areas(board, data)
    areas = {}
    for owner, zone in owned:
        areas.setdefault(owner.m_Uuid.AsString(), []).append(zone)
    fixed = set()
    for f in footprints:
        ref = f.GetReference()
        key = f.m_Uuid.AsString()
        shapes.extend((f, shape) for shape in f.GraphicalItems() if shape.GetLayer() == EDGE)
        if (f.IsLocked() or ref in fixed_refs or any(ref.startswith(p) for p in prefixes)
                or not move_mounting_holes and spatial_role(f, data) == "mounting-hole"):
            fixed.add(key)
            if key not in grouped:
                groups.append([f])
    moves = {}
    for group in groups:
        if not group:
            continue
        geometry = [(f, footprint_geometry(board, f, areas.get(f.m_Uuid.AsString(), ()))) for f in group]
        move = rigid([p for _, geom in geometry for poly, _ in geom for p in poly])
        held = any(f.m_Uuid.AsString() in fixed for f in group)
        for f, geom in geometry:
            moves[f.m_Uuid.AsString()] = move
            if held:
                features.append((geom, move, f.IsFlipped()))
    validate_features(features, outer, outline)

    plans = []
    for parent, shape in shapes:
        if not isinstance(shape, pcbnew.PCB_SHAPE) or shape.GetShape() not in (SEGMENT, ARC, RECT, CIRCLE, POLYGON):
            raise ValueError("unsupported Edge.Cuts graphic")
        index, path = shape_path(shape, rings)
        offsets = [hole_moves[index - 1]] * len(path) if index else [shift(p) for p in path]
        plans.append((parent, shape, path, offsets))
    for f in footprints:
        move = moves.get(f.m_Uuid.AsString())
        if move:
            f.Move(vector(move))
    for f, zone in owned:
        if move := moves.get(f.m_Uuid.AsString()):
            zone.Move(vector(move))
    for zone in unowned:
        squeeze_area(zone, follow)
    for parent, shape, path, offsets in plans:
        parent_move = moves.get(parent.m_Uuid.AsString(), (0, 0)) if parent is not board else (0, 0)
        if len(set(offsets)) == 1:
            shape.Move(vector(subtract(offsets[0], parent_move)))
            continue
        target = [add(p, delta) for p, delta in zip(path, offsets)]
        kind = shape.GetShape()
        if kind == SEGMENT or kind == RECT:
            shape.SetStartEnd(vector(target[0]), vector(target[1 if kind == SEGMENT else 2]))
        elif kind == POLYGON:
            shape.SetPolyPoints([vector(p) for p in target])
        else:
            width = shape.GetWidth()
            parent.Remove(shape)
            lines = list(edges(target)) if kind == CIRCLE else zip(target, target[1:])
            for a, b in lines:
                line = pcbnew.PCB_SHAPE(parent)
                line.SetShape(SEGMENT)
                line.SetLayer(EDGE)
                line.SetWidth(width)
                line.SetStartEnd(vector(a), vector(b))
                parent.Add(line)
    contours(board)  # KiCad must also recognize the transformed outline.
    result = squeeze_constraints(data, follow)
    if owned or unowned:
        result["keepoutOwners"] = {**data.get("keepoutOwners", {}),
                                   **{z.m_Uuid.AsString(): f.GetReference() for f, z in owned},
                                   **{z.m_Uuid.AsString(): None for z in unowned}}
    return result


def resize_file(source, out, dx, dy, prefixes=(), constraint_path=None, move_mounting_holes=False,
                movable=("right", "bottom"), fixed_refs=()):
    path = constraint_path or find(source)
    pairs = [(source.with_suffix(ext), out.with_suffix(ext)) for ext in (".kicad_pro", ".kicad_dru")]
    sidecar = out.with_suffix(".rubberband.json")
    inputs = [source, *(a for a, _ in pairs), *([path] if path else [])]
    for target in [out, *(b for _, b in pairs), sidecar]:
        if any(target.resolve() == a.resolve() or
               (target.exists() and a.exists() and target.samefile(a)) for a in inputs):
            raise ValueError("output would overwrite the input board or its project files")
    if not all(math.isfinite(d) and 0 <= d < 2**31 / MM for d in (dx, dy)):
        raise ValueError("reductions must be finite, nonnegative distances in mm")
    board = pcbnew.LoadBoard(str(source))
    if board is None:
        raise ValueError(f"could not load {source}")
    data = resize(board, round(dx * MM), round(dy * MM), prefixes, load(path) if path else None,
                  move_mounting_holes, movable, fixed_refs)
    if not pcbnew.SaveBoard(str(out), board, True):
        raise ValueError(f"could not save {out}")
    for a, b in pairs:
        if a.is_file():
            shutil.copyfile(a, b)
    if path or data:
        sidecar.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--dx", required=True, type=float)
    parser.add_argument("--dy", required=True, type=float)
    parser.add_argument("--pin", action="append", default=[])
    parser.add_argument("--fixed-ref", action="append", default=[], help="pin an exact footprint reference")
    parser.add_argument("--edges", default="right,bottom")
    parser.add_argument("--constraints", type=Path)
    parser.add_argument("--move-mounting-holes", action="store_true")
    a = parser.parse_args()
    prefixes = [p.strip() for arg in a.pin for p in arg.split(",") if p.strip()]
    movable = {edge.strip() for edge in a.edges.split(",")}
    if not movable <= {"left", "right", "top", "bottom"}:
        parser.error("--edges must list left, right, top or bottom")
    try:
        resize_file(a.board, a.out, a.dx, a.dy, prefixes, a.constraints,
                    a.move_mounting_holes, movable, a.fixed_ref)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")


if __name__ == "__main__":
    main()
