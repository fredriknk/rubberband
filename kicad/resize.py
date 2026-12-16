"""Remove bands from a KiCad board's Edge.Cuts. Run with KiCad's Python."""

import argparse
import math
from pathlib import Path
import shutil

import pcbnew

from areas import owned_areas
from constraints import find, load
from export import local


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


def footprint_geometry(board, footprint, prefixes, constraints=None, move_mounting_holes=False):
    from antenna import spatial_role

    ref = footprint.GetReference()
    mounting = not move_mounting_holes and spatial_role(footprint, constraints or {}) == "mounting-hole"
    if not (footprint.IsLocked() or any(ref.startswith(p) for p in prefixes)
            or mounting):
        return None
    clearance = board.GetDesignSettings().m_CopperEdgeClearance / MM
    pads, body, through, _ = local(pcbnew.FOOTPRINT(footprint), clearance)
    x, y = point(footprint.GetPosition())
    angle = math.radians(round(footprint.GetOrientationDegrees(), 3))
    c, s = math.cos(angle), math.sin(angle)

    def quad(box):
        x0, y0, x1, y1 = (box[k] for k in ("x0", "y0", "x1", "y1"))
        return [(x + round(MM * (a * c + b * s)), y + round(MM * (b * c - a * s)))
                for a, b in [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]

    pad_boxes = [dict(x0=p["x"] - p["w"] / 2, x1=p["x"] + p["w"] / 2,
                      y0=p["y"] - p["h"] / 2, y1=p["y"] + p["h"] / 2) for p in pads]
    polygons = [(quad(box), False) for box in ([body] if body else []) + pad_boxes]
    polygons.extend((quad(box), True) for box in through)
    return polygons or [([(x, y)], False)]


def resize(board, dx, dy, prefixes=(), constraints=None, move_mounting_holes=False):
    if dx == dy == 0:
        return
    rings = contours(board)
    outer = rings[0]
    # export.py rounds the coordinates to 0.0001 mm.
    centre = [(round(min(a) / 100) + round(max(a) / 100)) * 50 for a in zip(*outer)]

    def shift(p):
        return tuple(-d if x > c + 50 else 0 for x, c, d in zip(p, centre, (dx, dy)))

    def rigid(poly):
        return shift(tuple(map(min, zip(*poly))))

    outline = [add(p, shift(p)) for p in outer]
    validate_outline(outer, outline)
    hole_moves = [rigid(ring) for ring in rings[1:]]
    features = [([(ring, False)], move, None) for ring, move in zip(rings[1:], hole_moves)]
    footprints = list(board.GetFootprints())
    shapes = [(board, shape) for shape in board.GetDrawings() if shape.GetLayer() == EDGE]
    moves = {}
    for f in footprints:
        shapes.extend((f, shape) for shape in f.GraphicalItems() if shape.GetLayer() == EDGE)
        geom = footprint_geometry(board, f, prefixes, constraints, move_mounting_holes)
        if geom is not None:
            move = rigid([p for poly, _ in geom for p in poly])
            moves[f.m_Uuid.AsString()] = move
            features.append((geom, move, f.IsFlipped()))
    validate_features(features, outer, outline)
    areas = [(f.m_Uuid.AsString(), z) for f, z in owned_areas(board, constraints)]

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
    for key, zone in areas:
        if move := moves.get(key):
            zone.Move(vector(move))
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


def resize_file(source, out, dx, dy, prefixes=(), constraint_path=None, move_mounting_holes=False):
    pairs = [(source.with_suffix(ext), out.with_suffix(ext)) for ext in (".kicad_pro", ".kicad_dru")]
    inputs = [source, *(a for a, _ in pairs)]
    for target in [out, *(b for _, b in pairs)]:
        if any(target.resolve() == a.resolve() or
               (target.exists() and a.exists() and target.samefile(a)) for a in inputs):
            raise ValueError("output would overwrite the input board or its project files")
    if not all(math.isfinite(d) and 0 <= d < 2**31 / MM for d in (dx, dy)):
        raise ValueError("reductions must be finite, nonnegative distances in mm")
    board = pcbnew.LoadBoard(str(source))
    if board is None:
        raise ValueError(f"could not load {source}")
    path = constraint_path or find(source)
    resize(board, round(dx * MM), round(dy * MM), prefixes, load(path) if path else None, move_mounting_holes)
    if not pcbnew.SaveBoard(str(out), board, True):
        raise ValueError(f"could not save {out}")
    for a, b in pairs:
        if a.is_file():
            shutil.copyfile(a, b)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--dx", required=True, type=float)
    parser.add_argument("--dy", required=True, type=float)
    parser.add_argument("--pin", action="append", default=[])
    parser.add_argument("--constraints", type=Path)
    parser.add_argument("--move-mounting-holes", action="store_true")
    a = parser.parse_args()
    prefixes = [p.strip() for arg in a.pin for p in arg.split(",") if p.strip()]
    try:
        resize_file(a.board, a.out, a.dx, a.dy, prefixes, a.constraints, a.move_mounting_holes)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")


if __name__ == "__main__":
    main()
