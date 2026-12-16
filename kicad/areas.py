"""Keep-out areas drawn on the board that really belong to a part, such as the one at a module's antenna."""

import pcbnew

OWNER = "rubberband-owner:"  # zone name prefix that ties an area to a part it does not lie under

def restricts_parts(zone):
    return zone.GetIsRuleArea() and (zone.GetDoNotAllowTracks() or zone.GetDoNotAllowVias()
                                     or zone.GetDoNotAllowPads() or zone.GetDoNotAllowFootprints())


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


def owned_areas(board):
    """Pairs of (footprint, rule area): an area belongs to the part that covers most of it."""
    pairs = []
    named = {f.m_Uuid.AsString(): f for f in board.GetFootprints()}
    for zone in board.Zones():
        area = zone.Outline().Area()
        if not zone.GetIsRuleArea() or not area:
            continue
        if zone.GetZoneName().startswith(OWNER) and (owner := named.get(zone.GetZoneName()[len(OWNER):])):
            pairs.append((owner, zone))
            continue
        shares = []
        for footprint in board.GetFootprints():
            shape = part_area(footprint)
            size = shape.Area()
            if not size:
                continue
            shape.BooleanIntersection(zone.Outline())
            if shape.Area() >= 0.6 * area:
                shares.append((size, footprint))
        if shares:
            pairs.append((min(shares, key=lambda s: s[0])[1], zone))
    return pairs
