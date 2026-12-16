"""Prepare design pours and check that they survive routing and refill."""
from collections import defaultdict
from dataclasses import dataclass, replace

import pcbnew

from ground import ground_nets


def design_zones(board):
    return [z for z in board.Zones()
            if z.IsOnCopperLayer() and not z.GetIsRuleArea() and not z.IsTeardropArea()]


def board_outline(board):
    outline = pcbnew.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(outline, True) or not outline.OutlineCount():
        raise ValueError("board has no closed Edge.Cuts outline")
    return outline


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


def prepare_zones(board, mode, template, override, lineage):
    if mode == "standardized":
        return repour(board, template, override)
    for zone in list(board.Zones()):
        if zone.IsTeardropArea():
            board.Delete(zone)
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


def compare_zones(mode, reference, before, after, lineage):
    expected = []
    for zone in reference:
        pieces = [z for z in before if lineage.get(z.uuid) == zone.uuid]
        expected.extend(replace(z, filled=zone.filled) for z in pieces)
        if not pieces:
            expected.append(zone)
    pairs, _ = match_pours(expected, after)
    report = dict(mode=mode, expected=len(expected), kept=len(pairs), missing=[], unfilled=[], changed=[])
    hard = 0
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
