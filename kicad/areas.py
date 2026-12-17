"""Keep-out areas drawn on the board that really belong to a part, such as the one at a module's antenna."""

import json
from math import cos, radians, sin

import pcbnew

from constraints import MM, matches

OWNER = "rubberband-owner:"  # zone name prefix that ties an area to a part it does not lie under
ANTENNA_MARGIN = "rubberband-antenna-margin:"


def restricts_parts(zone):
    return zone.GetIsRuleArea() and (zone.GetDoNotAllowTracks() or zone.GetDoNotAllowVias()
                                     or zone.GetDoNotAllowPads() or zone.GetDoNotAllowFootprints())


def bans_parts(zone):
    return zone.GetDoNotAllowPads() or zone.GetDoNotAllowFootprints()


def area_side(zone):
    front, back = (zone.IsOnLayer(layer) for layer in (pcbnew.F_Cu, pcbnew.B_Cu))
    return "both" if front == back else "F" if front else "B"


def area_name(zone):
    return zone.GetZoneName() or zone.m_Uuid.AsString()


def bounds(box):
    return box.GetLeft(), box.GetTop(), box.GetRight(), box.GetBottom()


def overlap(a, b):
    return tuple(min(a[i + 2], b[i + 2]) - max(a[i], b[i]) for i in (0, 1))


def corners(box, at, inset=0):
    x0, y0, x1, y1 = (box[k] + d for k, d in zip(("x0", "y0", "x1", "y1"), (inset, inset, -inset, -inset)))
    if x0 >= x1 or y0 >= y1:
        return []
    a = radians(at["rot"])
    c, s = cos(a), sin(a)
    return [(at["x"] + x * c + y * s, at["y"] - x * s + y * c)
            for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]


def polygon(points):
    shape = pcbnew.SHAPE_POLY_SET()
    if points:
        shape.NewOutline()
        for x, y in points:
            shape.Append(round(x * MM), round(y * MM))
    return shape


def overlaps(shape, other):
    if not shape.OutlineCount() or min(overlap(bounds(shape.BBox()), bounds(other.BBox()))) <= 0:
        return False
    intersection = pcbnew.SHAPE_POLY_SET(shape)
    intersection.BooleanIntersection(other)
    return intersection.Area() > 0


def part_area(footprint):
    """The part's courtyard, or else the box around its pads and drawn body."""
    footprint.BuildCourtyardCaches()
    back = footprint.IsFlipped()
    shape = pcbnew.SHAPE_POLY_SET(footprint.GetCourtyard(pcbnew.B_CrtYd if back else pcbnew.F_CrtYd))
    if shape.OutlineCount():
        return shape
    boxes = [p.GetBoundingBox() for p in footprint.Pads()]
    boxes += [g.GetBoundingBox() for g in footprint.GraphicalItems()
              if g.GetLayer() == (pcbnew.B_Fab if back else pcbnew.F_Fab) and isinstance(g, pcbnew.PCB_SHAPE)]
    if boxes:
        x0, y0 = min(b.GetLeft() for b in boxes), min(b.GetTop() for b in boxes)
        x1, y1 = max(b.GetRight() for b in boxes), max(b.GetBottom() for b in boxes)
        shape.NewOutline()
        for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
            shape.Append(x, y)
    return shape


def classify_areas(board, constraints=None):
    """Return owned pairs, board-level areas, and ambiguous areas with candidate parts."""
    zones = [z for z in board.Zones() if z.GetIsRuleArea() and z.Outline().Area()
             and not z.GetZoneName().startswith(ANTENNA_MARGIN)]
    if not zones:
        return [], [], []
    overrides = (constraints or {}).get("keepoutOwners", {})
    footprints = list(board.GetFootprints())
    named = {f.m_Uuid.AsString(): f for f in footprints}
    parts = [(f, shape, bounds(shape.BBox())) for f in footprints if (shape := part_area(f)).Area()]
    pairs, unowned, ambiguous = [], [], []
    for zone in zones:
        outline = zone.Outline()
        area, box = outline.Area(), bounds(outline.BBox())
        uuid, name = zone.m_Uuid.AsString(), zone.GetZoneName()
        if uuid in overrides or name in overrides:
            owner = overrides.get(uuid, overrides.get(name))
            if owner is None:
                unowned.append(zone)
            else:
                found = [f for f in footprints if matches(owner, f.GetReference())]
                if len(found) != 1:
                    raise ValueError(f"keepoutOwners.{area_name(zone)}: {owner!r} must match one part")
                pairs.append((found[0], zone))
            continue
        if name.startswith(OWNER) and (owner := named.get(name[len(OWNER):])):
            pairs.append((owner, zone))
            continue
        shares, candidates = [], []
        restrictive = restricts_parts(zone) or zone.GetDoNotAllowZoneFills()
        for f, shape, part_box in parts:
            dx, dy = overlap(box, part_box)
            shared = 0
            if dx > 0 and dy > 0:
                intersection = pcbnew.SHAPE_POLY_SET(shape)
                intersection.BooleanIntersection(outline)
                shared = intersection.Area()
            if shared >= 0.6 * area:
                shares.append((shape.Area(), f))
                continue
            beside = any(along >= 0.5 * (part_box[i + 2] - part_box[i]) and -MM <= across <= 0
                         for i, (along, across) in enumerate(((dx, dy), (dy, dx))))
            if restrictive and f.GetReference() and (shared or beside):
                candidates.append(f)
        if shares:
            pairs.append((min(shares, key=lambda s: s[0])[1], zone))
        else:
            unowned.append(zone)
            if candidates:
                # Large parts first: an area is more often a module's than a capacitor's.
                ambiguous.append((zone, sorted(candidates, key=lambda f: -part_area(f).Area())))
    return pairs, unowned, ambiguous


def area_warnings(ambiguous):
    warnings = []
    for zone, candidates in ambiguous:
        name = area_name(zone)
        refs = sorted({f.GetReference() for f in candidates})
        fix = '"keepoutOwners": ' + json.dumps({name: refs[0]}, ensure_ascii=False)
        warnings.append(f"Rule area {name!r} has no owner and may belong to {', '.join(refs)}. Set {fix}")
    return warnings


def owned_areas(board, constraints=None):
    """Pairs of (footprint, rule area): an area belongs to the part that covers most of it."""
    return classify_areas(board, constraints)[0]


def move_area(zone, old_position, new_position, turn=0):
    zone.Move(new_position - old_position)
    if turn:
        zone.Rotate(new_position, pcbnew.EDA_ANGLE(turn, pcbnew.DEGREES_T))
