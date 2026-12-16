"""Prepare design pours and check that they survive routing and refill."""
from collections import defaultdict
from dataclasses import dataclass, replace
from itertools import combinations
from math import cos, hypot, radians, remainder, sin

import pcbnew

from areas import bounds, overlaps
from ground import ground_nets

MM = 1_000_000
RIGID_TOLERANCE = 1000


def design_zones(board):
    return [z for z in board.Zones()
            if z.IsOnCopperLayer() and not z.GetIsRuleArea() and not z.IsTeardropArea()]


def fill_separately(board):
    """Fill one pour at a time, in KiCad's order. Unlike filling them together this cannot lock up."""
    zones = [z for z in board.Zones() if not z.GetIsRuleArea()]
    for zone in zones:
        zone.UnFill()
    teardrops = pcbnew.ZONES()
    for zone in zones:
        if zone.IsTeardropArea():
            teardrops.append(zone)
    pcbnew.ZONE_FILLER(board).Fill(teardrops)
    for zone in sorted((z for z in zones if not z.IsTeardropArea()),
                       key=lambda z: (z.GetAssignedPriority(), z.m_Uuid.AsString()), reverse=True):
        single = pcbnew.ZONES()
        single.append(zone)
        pcbnew.ZONE_FILLER(board).Fill(single)


def board_outline(board):
    outline = pcbnew.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(outline, True) or not outline.OutlineCount():
        raise ValueError("board has no closed Edge.Cuts outline")
    return outline


def board_plane(zone, outline):
    area = pcbnew.SHAPE_POLY_SET(zone.Outline())
    area.BooleanIntersection(outline)
    return area.Area() >= 0.5 * outline.Area()


def place_zone(board, source, area, *, original=None, layers=None, lineage=None):
    for index in range(area.OutlineCount()):
        zone = original if index == 0 else None
        if zone is None:
            zone = pcbnew.ZONE(source)
            if index or lineage is None:
                zone.ResetUuid()
            zone.SetParent(board)
            zone.SetNet(board.FindNet(source.GetNetname()))
            board.Add(zone)
        if layers is not None:
            zone.SetLayerSet(layers)
        zone.UnFill()
        zone.Outline().RemoveAllContours()
        zone.Outline().Append(area.UnitSet(index))
        if lineage is not None:
            lineage[zone.m_Uuid.AsString()] = source.m_Uuid.AsString()


def repour(board, template=None, override=()):
    """Standardize to the most common ground net on all copper layers."""
    grounds = ground_nets(board, override)
    pad_nets = {p.GetNetname() for p in board.GetPads()}
    net = next((name for name in grounds if override or name in pad_nets), None)
    source = board if template is None else template
    settings = max((z for z in design_zones(source) if z.GetNetname() == net),
                   key=lambda z: z.Outline().Area(), default=None)
    keep = settings if source is board else None
    for zone in list(board.Zones()):
        if not zone.GetIsRuleArea() and (keep is None or zone.m_Uuid.AsString() != keep.m_Uuid.AsString()):
            board.Delete(zone)
    if net is None:
        return 0
    if settings is None:
        settings = pcbnew.ZONE(board)
        settings.SetNet(board.FindNet(net))
    outline = board_outline(board)
    place_zone(board, settings, outline, original=keep, layers=pcbnew.LSET.AllCuMask(board.GetCopperLayerCount()))
    return outline.OutlineCount()


def zone_pads(zone, pads):
    layers = zone.GetLayerSet().Seq()
    return [p for p in pads if p.GetNetname() == zone.GetNetname()
            and any(p.IsOnLayer(layer) for layer in layers) and zone.Outline().Collide(p.GetPosition())]


def rigid_transform(pairs):
    old, new = (p.GetParentFootprint() for p in pairs[0])
    origin, target = old.GetPosition(), new.GetPosition()
    turn = remainder(new.GetOrientationDegrees() - old.GetOrientationDegrees(), 360)
    c, s = cos(radians(turn)), sin(radians(turn))
    for original, placed in pairs:
        a, b = original.GetParentFootprint(), placed.GetParentFootprint()
        angle = b.GetOrientationDegrees() - a.GetOrientationDegrees()
        offset = original.GetPosition() - origin
        x, y = target.x + c * offset.x + s * offset.y, target.y - s * offset.x + c * offset.y
        point = placed.GetPosition()
        if (a.IsFlipped() != b.IsFlipped() or abs(remainder(angle - turn, 360)) > 0.01
                or hypot(point.x - x, point.y - y) > RIGID_TOLERANCE):
            return None
    return origin, target, pcbnew.EDA_ANGLE(turn, pcbnew.DEGREES_T)


def pad_box(pad):
    return bounds(pad.GetBoundingBox())


def pad_hull(pads):
    corners = sorted({(x, y) for p in pads for x0, y0, x1, y1 in [pad_box(p)]
                      for x in (x0, x1) for y in (y0, y1)})

    def chain(points):
        side = []
        for x, y in points:
            while len(side) >= 2:
                a, b = side[-2:]
                if (b[0] - a[0]) * (y - a[1]) > (b[1] - a[1]) * (x - a[0]):
                    break
                side.pop()
            side.append((x, y))
        return side[:-1]

    area = pcbnew.SHAPE_POLY_SET()
    area.NewOutline()
    for x, y in chain(corners) + chain(reversed(corners)):
        area.Append(x, y)
    return area


def refit_zone(source, pairs):
    x0, y0, x1, y1 = bounds(source.Outline().BBox())
    old_hull = pad_hull([old for old, _ in pairs])
    a, b, c, d = bounds(old_hull.BBox())
    new_pads = [p for _, p in pairs]
    positions = [p.GetPosition() for p in new_pads]
    span = max(x1 - x0, y1 - y0)
    if any(hypot(p.x - q.x, p.y - q.y) > span for p, q in combinations(positions, 2)):
        return None
    area = pad_hull(new_pads)
    margin = max(0, min(a - x0, b - y0, x1 - c, y1 - d))
    if margin:
        area.Inflate(margin, pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, 5000)
    return area


def shared_layers(a, b):
    return not set(a.GetLayerSet().Seq()).isdisjoint(b.GetLayerSet().Seq())


def follow_zones(board, template, lineage, changes):
    sources = {z.m_Uuid.AsString(): z for z in design_zones(template) if z.GetNetname()}
    if not sources:
        return
    original_pads = list(template.GetPads())
    placed_pads = {p.m_Uuid.AsString(): p for p in board.GetPads()}
    outline = None
    moving, fixed = [], []
    for zone in sorted(design_zones(board), key=lambda z: z.m_Uuid.AsString()):
        uuid = zone.m_Uuid.AsString()
        source = sources.get(uuid)
        fixed.append(zone)
        if (source is None or zone.GetNetname() != source.GetNetname()
                or set(zone.GetLayerSet().Seq()) != set(source.GetLayerSet().Seq())):
            continue
        if zone.Outline().Format() != source.Outline().Format():
            continue
        pads = zone_pads(source, original_pads)
        pairs = [(p, placed_pads.get(p.m_Uuid.AsString())) for p in pads]
        if not pairs or any(new is None or new.GetNetname() != zone.GetNetname() for _, new in pairs):
            continue
        if all(p.GetPosition() == q.GetPosition() and
               p.GetParentFootprint().GetOrientationDegrees() == q.GetParentFootprint().GetOrientationDegrees()
               and p.GetParentFootprint().IsFlipped() == q.GetParentFootprint().IsFlipped() for p, q in pairs):
            continue
        if outline is None:
            outline = board_outline(template)
        if board_plane(source, outline):
            continue
        fixed.pop()
        moving.append((zone, source, pairs))

    if not moving:
        return
    board_edge = board_outline(board)
    avoid = [z for z in board.Zones() if z.GetIsRuleArea() and z.GetDoNotAllowZoneFills()]
    for zone, source, pairs in moving:
        uuid = zone.m_Uuid.AsString()
        transform = rigid_transform(pairs)
        if transform:
            origin, target, turn = transform
            area = pcbnew.SHAPE_POLY_SET(zone.Outline())
            area.Rotate(turn, origin)
            area.Move(target - origin)
            action = "moved"
        else:
            area = refit_zone(source, pairs)
            action = "refit"
        reason = "pads too far apart"
        if area is not None:
            area.BooleanIntersection(board_edge)
            for rule in avoid:
                if shared_layers(zone, rule) and overlaps(area, rule.Outline()):
                    area.BooleanSubtract(rule.Outline())
            for other in fixed:
                if (other.GetNetname() == zone.GetNetname() or other.GetAssignedPriority() != zone.GetAssignedPriority()
                        or not shared_layers(zone, other)):
                    continue
                obstacle = pcbnew.SHAPE_POLY_SET(other.Outline())
                obstacle.Inflate(1000, pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, 100)
                if overlaps(area, obstacle):
                    area.BooleanSubtract(obstacle)
            reason = "no room for the original pads"
        # A clipped outline is useful only if at least one of its original pads can still anchor it.
        pads = [p for _, p in pairs if any(p.IsOnLayer(layer) for layer in zone.GetLayerSet().Seq())]
        kept = pcbnew.SHAPE_POLY_SET()
        if area is not None:
            for i in range(area.OutlineCount()):
                piece = area.UnitSet(i)
                if any(piece.Collide(p.GetPosition()) for p in pads):
                    kept.Append(piece)
        if not kept.OutlineCount():
            changes[uuid] = dict(action="omitted", reason=reason)
            board.Delete(zone)
            continue
        uncovered = [f"{p.GetParentFootprint().GetReference()}:{p.GetNumber()}" for _, p in pairs
                     if p not in pads or not kept.Collide(p.GetPosition())]
        changes[uuid] = dict(action=action, **({"uncovered": sorted(uncovered)} if uncovered else {}))
        place_zone(board, zone, kept, original=zone, lineage=lineage)
        fixed.extend(z for z in design_zones(board) if lineage.get(z.m_Uuid.AsString()) == uuid)


def prepare_zones(board, mode, template, override, lineage, changes=None):
    if mode == "standardized":
        return repour(board, template, override)
    for zone in list(board.Zones()):
        if zone.IsTeardropArea():
            board.Delete(zone)
    if mode == "follow" and template is not None:
        follow_zones(board, template, lineage, {} if changes is None else changes)
    if mode == "rebuild" and template is not None and design_zones(template):
        old, new = board_outline(template), board_outline(board)
        difference = pcbnew.SHAPE_POLY_SET(old)
        difference.BooleanXor(new)
        for zone in design_zones(board):
            board.Delete(zone)
        for source in design_zones(template):
            net = source.GetNetname()
            if net and board.FindNet(net) is None:
                raise ValueError(f"zone {source.GetZoneName()!r} uses missing net {net!r}")
            if not set(source.GetLayerSet().Seq()) <= set(board.GetEnabledLayers().Seq()):
                raise ValueError(f"zone {source.GetZoneName()!r} uses a missing layer")
            area = pcbnew.SHAPE_POLY_SET(source.Outline())
            if difference.Area() > 0:
                area.BooleanIntersection(old)
                if area.Area() >= 0.95 * old.Area():
                    area = new
                else:
                    area = pcbnew.SHAPE_POLY_SET(source.Outline())
                    area.BooleanIntersection(new)
            place_zone(board, source, area, lineage=lineage)
    elif mode == "rebuild" and template is not None:
        for zone in design_zones(board):
            board.Delete(zone)
    for zone in design_zones(board):
        zone.UnFill()
    return len(design_zones(board))


@dataclass(frozen=True)
class Pour:
    key: tuple
    uuid: str
    outline: str
    settings: tuple
    filled: frozenset
    used: frozenset  # layers where a pad of the net sits in the outline

    def describe(self):
        net, layers, name, priority = self.key
        return dict(net=net, layers=layers, name=name, priority=priority)


def inventory(board):
    pours, pads = [], defaultdict(list)
    for pad in board.GetPads():
        pads[pad.GetNetCode()].append(pad)
    for zone in design_zones(board):
        if not zone.GetNetname():
            continue
        layers = zone.GetLayerSet().Seq()
        key = (str(zone.GetNetname()), tuple(str(board.GetStandardLayerName(layer)) for layer in layers),
               str(zone.GetZoneName()), zone.GetAssignedPriority())
        settings = (zone.GetLocalClearance(), zone.GetMinThickness(), zone.GetPadConnection(),
                    zone.GetThermalReliefGap(), zone.GetThermalReliefSpokeWidth(), zone.GetFillMode(),
                    zone.GetIslandRemovalMode(), zone.GetMinIslandArea(), zone.GetCornerSmoothingType(),
                    zone.GetCornerRadius(), zone.GetHatchGap(), zone.GetHatchThickness(),
                    zone.GetHatchOrientation().AsDegrees(), zone.GetHatchSmoothingLevel(),
                    zone.GetHatchSmoothingValue(), zone.GetHatchHoleMinArea(), zone.GetHatchBorderAlgorithm(),
                    zone.GetBorderHatchPitch(), zone.GetHatchStyle())
        filled = frozenset(str(board.GetStandardLayerName(layer)) for layer in layers
                           if zone.HasFilledPolysForLayer(layer) and zone.GetFilledPolysList(layer).Area() > 0)
        inside = [p for p in pads[zone.GetNetCode()] if zone.Outline().Collide(p.GetPosition())]
        used = frozenset(str(board.GetStandardLayerName(layer)) for layer in layers
                         if any(p.IsOnLayer(layer) for p in inside))
        pours.append(Pour(key, zone.m_Uuid.AsString(), str(zone.Outline().Format()), settings, filled, used))
    return pours


def match_pours(expected, actual):
    by_key = defaultdict(list)
    for index, zone in enumerate(actual):
        by_key[zone.key].append(index)
    pairs = {}
    for same in (lambda a, b: a.uuid == b.uuid, lambda a, b: a.outline == b.outline, lambda a, b: True):
        for index, old in enumerate(expected):
            if index in pairs:
                continue
            candidates = by_key[old.key]
            for i, candidate in enumerate(candidates):
                if same(old, actual[candidate]):
                    pairs[index] = candidates.pop(i)
                    break
    return pairs, [actual[i] for indices in by_key.values() for i in indices]


def compare_zones(mode, reference, before, after, lineage, following=None):
    expected, omitted, followed = [], [], []
    following = following or {}
    for zone in reference:
        change = following.get(zone.uuid)
        if change:
            followed.append(dict(zone.describe(), **change))
            if change["action"] == "omitted":
                omitted.append(dict(zone.describe(), reason=change["reason"], fault=bool(zone.filled)))
                continue
        pieces = [z for z in before if lineage.get(z.uuid) == zone.uuid]
        expected.extend(replace(z, filled=zone.filled) for z in pieces)
        if not pieces:
            expected.append(zone)
    pairs, _ = match_pours(expected, after)
    report = dict(mode=mode, expected=len(expected), kept=len(pairs), missing=[], unfilled=[], changed=[])
    if mode == "follow":
        report.update(expected=len(expected) + len(omitted), followed=followed, missing=omitted[:])
    hard = sum(z["fault"] for z in omitted)
    for i, zone in enumerate(expected):
        if i not in pairs:
            fault = bool(zone.filled)
            report["missing"].append(dict(zone.describe(), fault=fault))
            hard += int(fault)
            continue
        actual = after[pairs[i]]
        for layer in zone.key[1]:
            if layer not in actual.filled:
                fault = layer in zone.filled and layer in actual.used
                report["unfilled"].append(dict(zone.describe(), layer=layer, fault=fault))
                hard += int(fault)
    pairs, added = match_pours(before, after)
    for i, j in pairs.items():
        old, new = before[i], after[j]
        changes = [field for field in ("outline", "settings") if getattr(old, field) != getattr(new, field)]
        if changes:
            report["changed"].append(dict(old.describe(), changes=changes))
    report["changed"].extend(dict(z.describe(), changes=["removed"]) for i, z in enumerate(before) if i not in pairs)
    report["changed"].extend(dict(z.describe(), changes=["added"]) for z in added)
    return report, hard
