"""Export a .kicad_pcb to Rubberband's board JSON. Run with KiCad's own Python.

usage: python export.py NAME OUT.json BOARD.kicad_pcb [start_name=OTHER.kicad_pcb ...]
                       [--schematic ROOT.kicad_sch]
Extra boards must hold the same footprints; only their positions are read.
"""
import argparse
import json
from math import cos, radians, sin
import sys
import pcbnew
from areas import area_name, area_side, area_warnings, bans_parts, bounds, classify_areas, corners, overlaps, polygon, restricts_parts
from connectors import detect
from constraints import find, load, validate_matches
from schematic import hints

MM = 1e6
MARGIN = 0.15  # added around parts that have no courtyard
COURTYARD_AIR = 0.25  # same as in geometry.ts


def r(v):
    return round(v / MM, 4)


def pose(f):
    p = f.GetPosition()
    return {"x": r(p.x), "y": r(p.y), "rot": round(f.GetOrientationDegrees(), 3)}


def through_box(pad, box, center):
    if pad.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
        return dict(x0=r(box.GetLeft()), y0=r(box.GetTop()), x1=r(box.GetRight()), y1=r(box.GetBottom()))
    angle = radians(pad.GetOrientationDegrees())
    # An oblong drill is a line segment swept by a circle.
    w, h = pad.GetDrillSizeX(), pad.GetDrillSizeY()
    diameter = min(w, h)
    dx = (diameter + (w - diameter) * abs(cos(angle)) + (h - diameter) * abs(sin(angle))) / 2
    dy = (diameter + (w - diameter) * abs(sin(angle)) + (h - diameter) * abs(cos(angle))) / 2
    return dict(x0=r(center.x - dx), y0=r(center.y - dy), x1=r(center.x + dx), y1=r(center.y + dy))


def local(f, clearance):
    """Geometry in the part's own frame. Moves f, so read its pose first."""
    f.SetOrientationDegrees(0)
    f.SetPosition(pcbnew.VECTOR2I(0, 0))
    pads, through = [], []
    for p in f.Pads():
        b, c = p.GetBoundingBox(), p.GetPosition()
        pads.append({"num": p.GetNumber(), "net": p.GetNetname(), "x": r(c.x), "y": r(c.y), "w": r(b.GetWidth()), "h": r(b.GetHeight())})
        if p.HasDrilledHole():
            through.append(through_box(p, b, c))
    for z in f.Zones():
        # An antenna keep-out that belongs to the part bans parts on both sides of the board.
        if z.GetIsRuleArea() and (z.GetDoNotAllowFootprints() or z.GetDoNotAllowPads()):
            b = z.Outline().BBox()
            through.append(dict(x0=r(b.GetLeft()), y0=r(b.GetTop()), x1=r(b.GetRight()), y1=r(b.GetBottom())))
    back = f.IsFlipped()
    f.BuildCourtyardCaches()
    cy = f.GetCourtyard(pcbnew.B_CrtYd if back else pcbnew.F_CrtYd)
    if cy.OutlineCount():
        b = cy.BBox()
        box = [r(b.GetLeft()), r(b.GetTop()), r(b.GetRight()), r(b.GetBottom())]
        for p in pads:  # some courtyards leave out a few pads
            x, y = p["w"] / 2 + MARGIN, p["h"] / 2 + MARGIN
            if max(box[0] - p["x"] + x, p["x"] + x - box[2], box[1] - p["y"] + y, p["y"] + y - box[3]) > MARGIN + 0.05:
                box = [min(box[0], p["x"] - x), min(box[1], p["y"] - y), max(box[2], p["x"] + x), max(box[3], p["y"] + y)]
    else:
        fab = pcbnew.B_Fab if back else pcbnew.F_Fab
        bs = [p.GetBoundingBox() for p in f.Pads()]
        bs += [g.GetBoundingBox() for g in f.GraphicalItems() if g.GetLayer() == fab and isinstance(g, pcbnew.PCB_SHAPE)]
        if not bs:
            return pads, None, through, None
        box = [r(min(b.GetLeft() for b in bs)) - MARGIN, r(min(b.GetTop() for b in bs)) - MARGIN,
               r(max(b.GetRight() for b in bs)) + MARGIN, r(max(b.GetBottom() for b in bs)) + MARGIN]
    body = dict(zip(("x0", "y0", "x1", "y1"), (round(v, 4) for v in box)))
    return pads, body, through, detect(f, cy, clearance)


def outline(b):
    s = pcbnew.SHAPE_POLY_SET()
    if not b.GetBoardPolygonOutlines(s, True) or not s.OutlineCount():
        raise SystemExit("board has no closed Edge.Cuts outline")
    k = max(range(s.OutlineCount()), key=lambda i: abs(s.Outline(i).Area()))
    ring = lambda o: [{"x": r(o.CPoint(i).x), "y": r(o.CPoint(i).y)} for i in range(o.PointCount())]
    return ring(s.Outline(k)), [ring(s.Hole(k, i)) for i in range(s.HoleCount(k))]


def overhang(b, body, at):
    """How far the part's body, without the usual courtyard air, reaches past the board or over a cutout, mm."""
    board = pcbnew.SHAPE_POLY_SET()
    b.GetBoardPolygonOutlines(board, True)
    a = radians(at["rot"])

    def fits(inset):
        x0, y0, x1, y1 = (body[k] + d for k, d in zip(("x0", "y0", "x1", "y1"), (inset, inset, -inset, -inset)))
        if x0 >= x1 or y0 >= y1:
            return True
        quad = pcbnew.SHAPE_POLY_SET()
        quad.NewOutline()
        for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
            quad.Append(round((at["x"] + x * cos(a) + y * sin(a)) * MM), round((at["y"] - x * sin(a) + y * cos(a)) * MM))
        quad.BooleanSubtract(board)
        return quad.Area() <= 0.0001 * MM * MM  # less is rounding

    low, high = 0.0, max(body["x1"] - body["x0"], body["y1"] - body["y0"]) / 2
    if fits(COURTYARD_AIR):
        return 0
    while high - low > 0.005:
        middle = (low + high) / 2
        low, high = (low, middle) if fits(COURTYARD_AIR + middle) else (middle, high)
    return round(high + 0.03, 2)


def beyond(edge, body, at):
    """How far the part's body, without courtyard air, sticks out of the board's overall rectangle, mm."""
    a = radians(at["rot"])
    xs, ys = [p["x"] for p in edge], [p["y"] for p in edge]
    past = 0
    for x in (body["x0"], body["x1"]):
        for y in (body["y0"], body["y1"]):
            u, v = at["x"] + x * cos(a) + y * sin(a), at["y"] - x * sin(a) + y * cos(a)
            past = max(past, min(xs) - u, u - max(xs), min(ys) - v, v - max(ys))
    return round(max(0, past - COURTYARD_AIR), 2)


def owned_boxes(owned):
    """Antenna areas drawn on the board, as boxes in the frame of the part they belong to."""
    boxes = {}
    for f, zone in owned:
        if not restricts_parts(zone):
            continue  # only keeps the pour away
        at, shape = pose(f), zone.Outline()
        a, points = radians(at["rot"]), []
        for i in range(shape.TotalVertices()):
            v = shape.CVertex(i)
            x, y = v.x / MM - at["x"], v.y / MM - at["y"]
            points.append((x * cos(a) - y * sin(a), x * sin(a) + y * cos(a)))
        xs, ys = zip(*points)
        boxes.setdefault(f.m_Uuid.AsString(), []).append(
            dict(x0=round(min(xs), 4), y0=round(min(ys), 4), x1=round(max(xs), 4), y1=round(max(ys), 4)))
    return boxes


def board_keepouts(zones, parts, poses):
    areas = []
    bodies = [(part, polygon(corners(part["body"], at))) for part, at in zip(parts, poses)] if zones else []
    for zone in zones:
        if not bans_parts(zone):
            continue
        side, shape = area_side(zone), zone.Outline()
        for i in range(shape.OutlineCount()):
            ring = shape.COutline(i)
            outer = pcbnew.SHAPE_POLY_SET(ring)
            x0, y0, x1, y1 = bounds(outer.BBox())
            area = dict(name=area_name(zone), x0=r(x0), y0=r(y0), x1=r(x1), y1=r(y1), side=side)
            if outer.Area() < (x1 - x0) * (y1 - y0) - 1:
                area["points"] = [{"x": r(ring.CPoint(j).x), "y": r(ring.CPoint(j).y)}
                                  for j in range(ring.PointCount())]
            excepted = sorted({p["ref"] for p, body in bodies
                               if side in ("both", p["side"]) and overlaps(body, outer)})
            if excepted:
                area["except"] = excepted
            areas.append(area)
    return areas


def rules(b):
    """Default track width, clearance and via diameter, for judging how much room tracks need."""
    c = b.GetDesignSettings().m_NetSettings.GetDefaultNetclass()
    return {"track": r(c.GetTrackWidth()), "clearance": r(c.GetClearance()), "via": r(c.GetViaDiameter())}


def repeats(paths, parts):
    """Sheets placed more than once: for each, its copies as lists of part indices, the same symbol at the same spot."""
    copies = {}
    for i, path in enumerate(paths):
        sheet, _, symbol = path.rpartition("/")
        if sheet:
            copies.setdefault(sheet, {})[symbol] = i
    kinds = {}
    for copy in copies.values():
        if len(copy) > 1 and not any(parts[i]["locked"] for i in copy.values()):
            look = tuple((symbol, parts[i]["side"], len(parts[i]["pads"])) for symbol, i in sorted(copy.items()))
            kinds.setdefault(look, []).append([i for _, i in sorted(copy.items())])
    return [found for found in kinds.values() if len(found) > 1]


def main(name, out, src, *extra, schematic=None, constraint_path=None):
    b = pcbnew.LoadBoard(src)
    if b is None:
        raise ValueError(f"could not load {src}")
    path = constraint_path or find(src)
    constraints = load(path) if path else None
    edge, holes = outline(b)
    clearance = r(b.GetDesignSettings().m_CopperEdgeClearance)
    owned, unowned, ambiguous = classify_areas(b, constraints)
    parts, human, paths, antennas = [], [], [], owned_boxes(owned)
    for f in b.GetFootprints():
        ps = pose(f)
        pads, body, through, connector = local(f, clearance)
        if body is None:
            continue  # logo or text-only footprint
        human.append(ps)
        part = {"id": f.m_Uuid.AsString(), "ref": f.GetReference(), "value": f.GetValue(),
                "side": "B" if f.IsFlipped() else "F", "locked": f.IsLocked(), "body": body, "pads": pads}
        through += antennas.get(part["id"], [])
        if through:
            part["through"] = through
        if connector:
            part["connector"] = connector
        elif pads and (past := overhang(b, body, ps)):
            part["overhangs"] = past
            if sticks_out := beyond(edge, body, ps):
                part["beyond"] = sticks_out
        parts.append(part)
        paths.append(f.GetPath().AsString())
    starts = {"human": human}
    for e in extra:
        k, path = e.split("=", 1)
        eb = pcbnew.LoadBoard(path)
        by = {f.m_Uuid.AsString(): pose(f) for f in eb.GetFootprints()}
        starts[k] = [by[p["id"]] for p in parts]
    data = {"name": name, "outline": edge, "holes": holes, "edgeClearance": clearance,
            "layers": b.GetCopperLayerCount(), "rules": rules(b), "parts": parts, "starts": starts}
    if constraints is not None:
        validate_matches(constraints, b, [p["ref"] for p in parts])
        data["constraints"] = constraints
    if keepouts := board_keepouts(unowned, parts, human):
        data["keepouts"] = keepouts
    if warnings := area_warnings(ambiguous):
        data["warnings"] = warnings
        for warning in warnings:
            print(f"Warning: {warning}", file=sys.stderr)
    if copies := repeats(paths, parts):
        data["repeats"] = copies
    if schematic:
        data["schematic"] = hints(schematic, parts, paths)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(data, fh, separators=(",", ":"), ensure_ascii=False)
    print(name, len(parts), "parts", len(edge), "outline points")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("out")
    parser.add_argument("src")
    parser.add_argument("extra", nargs="*")
    parser.add_argument("--schematic")
    parser.add_argument("--constraints")
    args = parser.parse_intermixed_args()
    try:
        main(args.name, args.out, args.src, *args.extra, schematic=args.schematic, constraint_path=args.constraints)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")
