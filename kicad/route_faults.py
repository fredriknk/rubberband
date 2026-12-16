"""Locate routing faults and the obstacles in their direct corridors."""
from collections import defaultdict
from math import hypot
import re

import pcbnew

from areas import bounds, overlaps, owned_areas, part_area, polygon
from preflight import fault_key, part_ref
from zones import board_plane, design_zones, zone_pads

MM = 1_000_000
NET = re.compile(r"\[([^\]]+)\]")


def closest_pad(pads, at):
    return min(pads, key=lambda p: (hypot(p.GetPosition().x / MM - at["x"],
                                          p.GetPosition().y / MM - at["y"]), p.m_Uuid.AsString()),
               default=None)


def corridor(a, b, width):
    dx, dy = b["x"] - a["x"], b["y"] - a["y"]
    length = hypot(dx, dy)
    if not length:
        return polygon([])
    x, y = -dy / length * width, dx / length * width
    return polygon([(a["x"] + x, a["y"] + y), (b["x"] + x, b["y"] + y),
                    (b["x"] - x, b["y"] - y), (a["x"] - x, a["y"] - y)])


def box_shape(box):
    x0, y0, x1, y1 = (v / MM for v in bounds(box))
    return polygon([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])


def blockers(board, pads, limits):
    def obstacle(kind, shape, parts=(), *, net="", layers=(), ref=""):
        return (shape, dict(kind=kind, parts=sorted({f.m_Uuid.AsString() for f in parts}),
                            net=net, layers=list(layers), ref=ref))

    def layers(item):
        return [board.GetStandardLayerName(layer) for layer in item.GetLayerSet().Seq()
                if pcbnew.IsCopperLayer(layer)]

    for f in board.GetFootprints():
        yield obstacle("body", part_area(f), [f], layers=["B.Cu" if f.IsFlipped() else "F.Cu"], ref=f.GetReference())
        for p in f.Pads():
            if p.IsOnCopperLayer() or p.GetDrillSizeX():
                yield obstacle("hole" if p.GetDrillSizeX() else "pad", box_shape(p.GetBoundingBox()), [f],
                               net=p.GetNetname(), layers=layers(p), ref=f.GetReference())
    owners = {z.m_Uuid.AsString(): f for f, z in owned_areas(board, limits)}
    for zone in board.Zones():
        if zone.GetIsRuleArea() and (zone.GetDoNotAllowTracks() or zone.GetDoNotAllowVias()):
            owner = owners.get(zone.m_Uuid.AsString())
            yield obstacle("rule area", zone.Outline(), [owner] if owner else [], layers=layers(zone),
                           ref=zone.GetZoneName() or zone.m_Uuid.AsString())
    outline = pcbnew.SHAPE_POLY_SET()
    board.GetBoardPolygonOutlines(outline, True)
    for zone in design_zones(board):
        net = zone.GetNetname()
        if not net:
            continue
        inside = [] if outline.OutlineCount() and board_plane(zone, outline) else zone_pads(zone, pads[net])
        yield obstacle("pour", zone.Outline(), [p.GetParentFootprint() for p in inside], net=net, layers=layers(zone),
                       ref=zone.GetZoneName() or zone.m_Uuid.AsString())


def corridor_blockers(area, obstacles, net, ends):
    found = [item for shape, item in obstacles if shape.OutlineCount()
             and not (net and item["net"] == net)
             and not (item["kind"] == "body" and ends.intersection(item["parts"]))
             and overlaps(area, shape)]
    # Several pads on the same footprint can have the same net and layers.
    return [item for i, item in enumerate(found) if item not in found[:i]]


def describe_faults(board, bare, routed, counted, limits, constraints=()):
    pads, by_net = {}, defaultdict(list)
    for p in board.GetPads():
        pads[p.m_Uuid.AsString()] = p
        if p.IsOnCopperLayer() and p.GetNetname():
            by_net[p.GetNetname()].append(p)
    items = {x.m_Uuid.AsString(): x for x in [*board.GetTracks(), *board.Zones(), *pads.values()]}
    refs = defaultdict(list)
    for f in board.GetFootprints():
        refs[f.GetReference()].append(f)

    def describe(fault, kind):
        endpoints = []
        for index, entry in enumerate(fault["items"]):
            if "pos" not in entry:
                continue
            uuid = entry.get("uuid")
            description = entry["description"]
            match = NET.search(description)
            obj = items.get(uuid)
            net = obj.GetNetname() if isinstance(obj, (pcbnew.BOARD_CONNECTED_ITEM, pcbnew.ZONE)) else (
                match[1] if match and match[1] in by_net else "")
            pad = pads.get(uuid)
            at = entry["pos"]
            if kind == "unrouted" and isinstance(obj, pcbnew.ZONE):
                other = next((e for i, e in enumerate(fault["items"]) if i != index and "pos" in e), None)
                anchors = [p for p in zone_pads(obj, by_net[net]) if not other or p.m_Uuid.AsString() != other.get("uuid")]
                pad = closest_pad(anchors, other["pos"] if other else at)
                if pad:
                    at = dict(x=pad.GetPosition().x / MM, y=pad.GetPosition().y / MM)
            elif pad is None and net and kind == "unrouted":
                pad = closest_pad(by_net[net], entry["pos"])
            endpoint = dict(at, net=net, kind=description.split(" ", 1)[0])
            if pad is not None:
                f = pad.GetParentFootprint()
                position = pad.GetPosition()
                endpoint.update(part=f.m_Uuid.AsString(), ref=f.GetReference(), pad=pad.m_Uuid.AsString(),
                                pad_at=dict(x=position.x / MM, y=position.y / MM))
            elif len(refs[part_ref(entry)]) == 1:
                endpoint.update(part=refs[part_ref(entry)][0].m_Uuid.AsString(), ref=part_ref(entry))
            endpoints.append(endpoint)
        nets = sorted({e["net"] for e in endpoints if e["net"]})
        parts = sorted({e["part"] for e in endpoints if "part" in e})
        pins = sorted(e["pad"] for e in endpoints if "pad" in e)
        return dict(kind=kind, nets=nets, parts=parts, pins=pins, endpoints=endpoints, blockers=[])

    faults = [describe(fault, "unrouted") for fault in routed["unconnected_items"]]
    if faults:
        obstacles = list(blockers(board, by_net, limits))
        settings = board.GetDesignSettings().m_NetSettings
        for fault in faults:
            if len(fault["endpoints"]) != 2 or any(e["kind"] == "Zone" and "pad" not in e for e in fault["endpoints"]):
                continue
            net = next(iter(fault["nets"]), "")
            rules = settings.GetEffectiveNetClass(net)
            width = (rules.GetTrackWidth() / 2 + rules.GetClearance()) / MM
            area = corridor(*fault["endpoints"], width)
            fault["blockers"] = corridor_blockers(area, obstacles, net, set(fault["parts"]))
    remaining = counted.copy()
    for report in (routed, bare):
        for fault in report["violations"]:
            key = fault_key(fault)
            if remaining[key]:
                faults.append(describe(fault, key[0]))
                remaining[key] -= 1
    for finding in constraints:
        if finding.get("soft"):
            continue
        kind = "constraint " + finding["rule"]
        parts = [f for ref in finding.get("parts", []) for f in refs[ref]]
        points = [dict(x=f.GetPosition().x / MM, y=f.GetPosition().y / MM, kind=kind,
                       net="", part=f.m_Uuid.AsString(), ref=f.GetReference()) for f in parts]
        faults.append(dict(kind=kind, nets=[], parts=sorted({p["part"] for p in points}), pins=[],
                           endpoints=points, blockers=[]))
    return sorted(faults, key=lambda f: (f["kind"], f["nets"], f["parts"], f["pins"],
                                         [(e["x"], e["y"]) for e in f["endpoints"]]))
