"""Export a .kicad_pcb to Rubberband's board JSON. Run with KiCad's own Python.

usage: python export.py NAME OUT.json BOARD.kicad_pcb [start_name=OTHER.kicad_pcb ...]
                       [--schematic ROOT.kicad_sch] [--circuit CIRCUIT.json]
Extra boards must hold the same footprints; only their positions are read.
"""
import argparse
import json
from math import cos, radians, sin
from pathlib import Path
import sys
import pcbnew
from areas import ANTENNA_MARGIN, area_name, area_side, area_warnings, bans_parts, bounds, classify_areas, corners, overlaps, polygon, restricts_parts
from antenna import footprint_name, keepout_box
from connectors import detect
from check import POLYGON_ERROR, pad_polygon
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


def rings(shape):
    for i in range(shape.OutlineCount()):
        ring = shape.COutline(i)
        yield [{"x": r(ring.CPoint(j).x), "y": r(ring.CPoint(j).y)} for j in range(ring.PointCount())]


def local(f, clearance, layers=(), pad_ids=None):
    """Geometry in the part's own frame. Moves f, so read its pose first."""
    f.SetOrientationDegrees(0)
    f.SetPosition(pcbnew.VECTOR2I(0, 0))
    pads, through = [], []
    for p in f.Pads():
        b, c = p.GetBoundingBox(), p.GetPosition()
        pads.append({"num": p.GetNumber(), "net": p.GetNetname(), "x": r(c.x), "y": r(c.y), "w": r(b.GetWidth()), "h": r(b.GetHeight())})
        if pad_ids is not None and (uid := p.m_Uuid.AsString()) in pad_ids:
            pads[-1]["id"] = uid
        if layers:
            pads[-1]["copper"] = {str(layer): list(rings(pad_polygon(p, layer))) for layer in layers
                                  if p.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH and p.IsOnLayer(layer)}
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


def owned_box(f, zone):
    """Antenna area in its owner's frame."""
    at, shape = pose(f), zone.Outline()
    a, points = radians(at["rot"]), []
    for i in range(shape.TotalVertices()):
        v = shape.CVertex(i)
        x, y = v.x / MM - at["x"], v.y / MM - at["y"]
        points.append((x * cos(a) - y * sin(a), x * sin(a) + y * cos(a)))
    xs, ys = zip(*points)
    return dict(x0=round(min(xs), 4), y0=round(min(ys), 4), x1=round(max(xs), 4), y1=round(max(ys), 4))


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


def net_clearances(board):
    settings = board.GetDesignSettings().m_NetSettings
    default = settings.GetDefaultNetclass().GetClearance()
    values = {str(net): settings.GetEffectiveNetClass(net).GetClearance() for net in board.GetNetsByName().keys() if str(net)}
    return {net: r(value) for net, value in values.items() if value > default}


def copper_keepouts(board):
    areas = []
    for item in board.GetDrawings():
        layer = item.GetLayer()
        if not pcbnew.IsCopperLayer(layer):
            continue
        shape = pcbnew.SHAPE_POLY_SET()
        item.TransformShapeToPolygon(shape, layer, 0, POLYGON_ERROR, pcbnew.ERROR_OUTSIDE)
        name = "copper text" if isinstance(item, pcbnew.PCB_TEXT) else "copper graphic"
        for points in rings(shape):
            xs, ys = [p["x"] for p in points], [p["y"] for p in points]
            if len(points) >= 3 and min(xs) < max(xs) and min(ys) < max(ys):
                side = "F" if layer == pcbnew.F_Cu else "B" if layer == pcbnew.B_Cu else "both"
                areas.append(dict(name=name, side=side,
                                  x0=min(xs), x1=max(xs), y0=min(ys), y1=max(ys), points=points))
    return areas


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


def main(name, out, src, *extra, schematic=None, constraint_path=None, circuit=None):
    if circuit and Path(circuit).resolve() == Path(out).resolve():
        raise ValueError("board and circuit outputs must be different files")
    b = pcbnew.LoadBoard(src)
    if b is None:
        raise ValueError(f"could not load {src}")
    constraint_file = constraint_path or find(src)
    constraints = load(constraint_file) if constraint_file else None
    edge, holes = outline(b)
    clearance = r(b.GetDesignSettings().m_CopperEdgeClearance)
    layers = list(b.GetEnabledLayers().CuStack())
    clearances = net_clearances(b)
    graphics = copper_keepouts(b)
    if circuit:
        from circuit import canonical, extract, pcb_source, rule_keepouts
        pcb = pcb_source(src)
        keepouts = list(rule_keepouts(b))
    owned, unowned, ambiguous = classify_areas(b, constraints)
    default_owned = classify_areas(b)[0] if (constraints or {}).get("keepoutOwners") else owned
    owner_by_id = {z.m_Uuid.AsString(): f for f, z in owned}
    inferred = {z.m_Uuid.AsString(): f.m_Uuid.AsString() for f, z in default_owned}
    parts, human, paths, antennas, areas, antenna_zones = [], [], [], {}, [], {}
    for f, z in owned:
        antenna_zones.setdefault(f.m_Uuid.AsString(), []).append(z)
    for z in b.Zones():
        if not z.GetIsRuleArea() or z.GetZoneName().startswith(ANTENNA_MARGIN):
            continue
        uuid = z.m_Uuid.AsString()
        entry = dict(id=uuid, name=z.GetZoneName())
        if uuid in inferred:
            entry["defaultOwner"] = inferred[uuid]
        if owner := owner_by_id.get(uuid):
            entry["owner"] = owner.m_Uuid.AsString()
        if restricts_parts(z) and z.Outline().TotalVertices():
            entry["points"] = [p for ring in rings(z.Outline()) for p in ring]
            if owner:
                entry["box"] = owned_box(owner, z)
                antennas.setdefault(entry["owner"], []).append(entry["box"])
        areas.append((z, entry))
    for f in b.GetFootprints():
        ps = pose(f)
        key = f.m_Uuid.AsString()
        source = pcbnew.FOOTPRINT(f) if f.Zones() or key in antenna_zones else None
        pads, body, through, connector = local(f, clearance, layers, pcb[1].get(key, set()) if circuit else None)
        if body is None:
            continue  # logo or text-only footprint
        human.append(ps)
        part = {"id": key, "ref": f.GetReference(), "value": f.GetValue(), "footprint": footprint_name(f),
                "side": "B" if f.IsFlipped() else "F", "locked": f.IsLocked(), "body": body, "pads": pads}
        if source is not None and (box := keepout_box(source, pads, antenna_zones.get(key, []))):
            part["antennaKeepout"] = box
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
    pad_nets = {p["net"] for part in parts for p in part["pads"]}
    if extra_nets := sorted(str(net) for net in b.GetNetsByName().keys() if str(net) and str(net) not in pad_nets):
        data["nets"] = extra_nets
    if areas:
        data["ruleAreas"] = []
        for zone, entry in areas:
            entry["keepouts"] = board_keepouts([zone], parts, human)
            data["ruleAreas"].append(entry)
    if clearances:
        data["clearances"] = clearances
    if constraints is not None:
        validate_matches(constraints, b, [p["ref"] for p in parts])
        data["constraints"] = constraints
    if keepouts := board_keepouts(unowned, parts, human) + graphics:
        data["keepouts"] = keepouts
    if warnings := area_warnings(ambiguous):
        data["warnings"] = warnings
        for warning in warnings:
            print(f"Warning: {warning}", file=sys.stderr)
    if copies := repeats(paths, parts):
        data["repeats"] = copies
    if schematic:
        try:
            data["schematic"] = hints(schematic, parts, paths)
        except (OSError, ValueError, IndexError):
            if not circuit:
                raise
    if circuit:
        facts = extract(b, data, paths, src, schematic, constraint_file, pcb, keepouts, graphics)
        with open(circuit, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(canonical(facts) + "\n")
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
    parser.add_argument("--circuit")
    args = parser.parse_intermixed_args()
    try:
        main(args.name, args.out, args.src, *args.extra, schematic=args.schematic,
             constraint_path=args.constraints, circuit=args.circuit)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")
