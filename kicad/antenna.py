"""Lateral antenna clearance, derived from a footprint or owned rule area."""
import re

import pcbnew

from areas import ANTENNA_MARGIN, bounds, corners, overlaps, polygon
from constraints import MM, TOL, matches

MODULE = re.compile(r"ESP[\w-]*[-_]WROOM[-_](?:02|32E?)(?![\w-])|antenna[ _-]+module", re.I)


def role_override(data, ref):
    return next((role for key, role in reversed(list(data.get("roles", {}).items())) if matches(key, ref)), None)


def footprint_name(f):
    return str(f.GetFPID().GetUniStringLibId())


def spatial_role(f, data):
    override = role_override(data, f.GetReference())
    if override is not None:
        return override
    library = footprint_name(f)
    info = f"{f.GetValue()} {library}"
    pads = list(f.Pads())
    drilled = any(p.HasDrilledHole() for p in pads)
    if (re.search(r"mounting[ _-]?hole", library, re.I)
            or drilled and re.search(r"mounting[ _-]?hole", f.GetValue(), re.I)
            or re.match(r"(?:H|MH)\d", f.GetReference(), re.I)
            and (drilled or len(pads) <= 1 and not any(p.GetNetname() for p in pads))):
        return "mounting-hole"
    if MODULE.search(info) or re.match(r"U\d", f.GetReference(), re.I) and any(
            z.GetIsRuleArea() and z.GetDoNotAllowZoneFills() for z in f.Zones()):
        return "antenna-module"
    if re.match(r"(?:ANT|AE)\d", f.GetReference(), re.I) or re.search(r"(?:^|[ :])antenna[: _-]", info, re.I):
        return "antenna"
    return None


def dimensions(pads, box):
    x0, y0, x1, y1 = (box[k] for k in ("x0", "y0", "x1", "y1"))
    sides = [(min(p["x"] - p["w"] / 2 for p in pads) - x1, "y"),
             (x0 - max(p["x"] + p["w"] / 2 for p in pads), "y"),
             (min(p["y"] - p["h"] / 2 for p in pads) - y1, "x"),
             (y0 - max(p["y"] + p["h"] / 2 for p in pads), "x")]
    gap, axis = max(sides, key=lambda side: side[0])
    return gap, axis, (x1 - x0) * (y1 - y0)


def keepout_box(footprint, pads, owned=()):
    from export import owned_box, r

    if not pads:
        return None
    boxes = [owned_box(footprint, z) for z in owned if z.GetDoNotAllowZoneFills()]
    local = pcbnew.FOOTPRINT(footprint)
    local.SetOrientationDegrees(0)
    local.SetPosition(pcbnew.VECTOR2I(0, 0))
    for z in local.Zones():
        if z.GetIsRuleArea() and z.GetDoNotAllowZoneFills() and z.Outline().OutlineCount():
            boxes.append(dict(zip(("x0", "y0", "x1", "y1"), map(r, bounds(z.Outline().BBox())))))
    return max((b for b in boxes if dimensions(pads, b)[0] >= -0.05),
               key=lambda b: dimensions(pads, b)[2], default=None)


def margins(board, data):
    from areas import owned_areas
    from export import local, pose

    distance = data.get("antennaMargin", 5)
    parts = [f for f in board.GetFootprints() if spatial_role(f, data) in ("antenna-module", "antenna")]
    if not distance or not parts:
        return {}
    edge = pcbnew.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(edge, True) or not edge.OutlineCount():
        return {}
    owned = {}
    for f, zone in owned_areas(board, data):
        owned.setdefault(f.m_Uuid.AsString(), []).append(zone)
    result = {}
    for f in parts:
        key = f.m_Uuid.AsString()
        pads, _, _, _ = local(pcbnew.FOOTPRINT(f), 0)
        box = keepout_box(f, pads, owned.get(key, []))
        if box is None:
            continue
        _, axis, _ = dimensions(pads, box)
        start, end = axis + "0", axis + "1"
        for side, strip in enumerate(({**box, start: box[start] - distance, end: box[start]},
                                      {**box, start: box[end], end: box[end] + distance})):
            shape = polygon(corners(strip, pose(f)))
            shape.BooleanIntersection(edge)
            if shape.Area():
                result[key, side] = f, shape
    return result


def occupants(board, owner, shape):
    from export import local, pose

    parts, tracks, pours = [], [], []
    extent = bounds(shape.BBox())
    layers = list(board.GetEnabledLayers().CuStack())

    def close(item):
        x0, y0, x1, y1 = bounds(item.GetBoundingBox())
        return x0 < extent[2] and x1 > extent[0] and y0 < extent[3] and y1 > extent[1]

    def touches(item):
        for layer in layers:
            if item.IsOnLayer(layer):
                copper = pcbnew.SHAPE_POLY_SET()
                item.TransformShapeToPolygon(copper, layer, 0, 5000, pcbnew.ERROR_OUTSIDE)
                if overlaps(copper, shape):
                    return True
        return False

    owner_id = owner.m_Uuid.AsString()
    footprints = list(board.GetFootprints())
    for f in footprints:
        if f.m_Uuid.AsString() == owner_id or not close(f):
            continue
        _, body, _, _ = local(pcbnew.FOOTPRINT(f), 0)
        body_hit = body and overlaps(polygon(corners(body, pose(f), TOL)), shape)
        pads_hit = any(p.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH and close(p) and touches(p) for p in f.Pads())
        if body_hit or pads_hit:
            parts.append(f.GetReference())
    for track in board.GetTracks():
        if close(track) and touches(track):
            tracks.append("via" if isinstance(track, pcbnew.PCB_VIA) else "track")
    for item in list(board.GetDrawings()) + [g for f in footprints for g in f.GraphicalItems()]:
        if close(item) and isinstance(item, pcbnew.PCB_SHAPE) and touches(item):
            tracks.append("copper graphic")
    for zone in list(board.Zones()) + [z for f in footprints for z in f.Zones()]:
        if not zone.GetIsRuleArea() and zone.IsFilled() and any(
                zone.HasFilledPolysForLayer(layer) and overlaps(zone.GetFilledPolysList(layer), shape) for layer in layers):
            pours.append(zone.GetZoneName() or zone.GetNetname() or "unnamed zone")
    return parts, tracks, pours


def reference_usage(board, data):
    return {key: occupants(board, owner, shape) for key, (owner, shape) in margins(board, data).items()}


def add_rule_areas(board, data, usage):
    for zone in list(board.Zones()):
        if zone.GetZoneName().startswith(ANTENNA_MARGIN):
            board.Delete(zone)
    for (key, side), (_, shape) in margins(board, data).items():
        if any(usage.get((key, side), ())):
            continue
        zone = pcbnew.ZONE(board)
        zone.SetZoneName(f"{ANTENNA_MARGIN}{key}:{side}")
        zone.SetIsRuleArea(True)
        zone.SetDoNotAllowTracks(True)
        zone.SetDoNotAllowVias(True)
        zone.SetDoNotAllowZoneFills(True)
        zone.SetDoNotAllowPads(True)
        zone.SetDoNotAllowFootprints(False)
        zone.SetLayerSet(pcbnew.LSET.AllCuMask(board.GetCopperLayerCount()))
        zone.Outline().Append(shape)
        board.Add(zone)


def findings(board, reference, data):
    usage = reference_usage(reference, data)
    for key, (owner, shape) in margins(board, data).items():
        old_parts, old_tracks, old_pours = usage.get(key, ((), (), ()))
        parts, tracks, pours = occupants(board, owner, shape)
        ref = owner.GetReference()
        unguarded = any((old_parts, old_tracks, old_pours))  # no rule area, so the router may use the strip
        for part in parts:
            yield dict(rule="antenna", parts=[ref, part], detail="part enters the antenna margin", soft=bool(old_parts))
        for kind in sorted(set(tracks)):
            yield dict(rule="antenna", parts=[ref], detail=f"{kind} enters the antenna margin", soft=unguarded)
        for name in sorted(set(pours)):
            yield dict(rule="antenna", parts=[ref], detail=f"pour {name!r} enters the antenna margin", soft=unguarded)
