"""Infer edge connector geometry from an unrotated KiCad footprint."""
import re
from math import hypot

import pcbnew

MM = 1_000_000
REFERENCE = re.compile(r"^(?:J|P|CN|USB|CON|CARD|X)\d", re.I)
FAMILY = re.compile(
    r"usb|jst|molex|phoenix|terminal|mstba|idc|pin.?header|right.angle|"
    r"fpc|ffc|\bm(?:8|12)\b|rj(?:11|12|45)|sma.*edge|edge.*sma|"
    r"(?:micro|\b)sd\b|(?:sd|tf|memory).?card|card.?(?:slot|socket)|barrel|jack|hdmi|displayport|receptacle", re.I,
)
EXCLUDED = re.compile(
    r"oscillator|crystal|xtal|test[ _-]?point|pogo|tag[ _-]?connect|"
    r"vertical|soil.probe|\bsim\b", re.I,  # SIM holders usually sit inside the board
)
SIDE_ENTRY = re.compile(r"horizontal|right.angle|side.entry|edge", re.I)
MOUNTING = re.compile(r"^(?:mp|mh|mtg|mech|mount(?:ing)?|s|sh|shield|shell)\d*$", re.I)
OVERHANG = (
    (r"usb(?:[- ]type)?[- ]?c\b", 0.3),
    (r"jst", -0.1),
    (r"fpc|ffc", 0),
    (r"idc|pin.?header", 4.8),
    (r"mstba", 3.4),
    (r"\bm(?:8|12)\b", 7),
    (r"terminal|phoenix", -3),
)


def front_edge(box, x, y):
    return max(x * box.GetLeft(), x * box.GetRight()) + max(y * box.GetTop(), y * box.GetBottom())


def opening_center(facing, body):
    """Default lateral position of the opening, using the exported body box."""
    x, y = facing
    return (x * (body["y0"] + body["y1"]) - y * (body["x0"] + body["x1"])) / 2


def detect(footprint, courtyard, clearance):
    """Return the opening, body front and allowed overhang in the footprint frame."""
    name = str(footprint.GetFPID().GetLibItemName())
    family = name.replace("_", " ")
    description = " ".join((family, footprint.GetValue(), footprint.GetLibDescription()))
    if EXCLUDED.search(description) or re.match(r"^(?:TP|Y)\d", footprint.GetReference(), re.I):
        return None
    if not (REFERENCE.match(footprint.GetReference()) or FAMILY.search(family)):
        return None
    if re.search(r"u\.?fl|pin.?header|\bidc\b", family, re.I) and not SIDE_ENTRY.search(family):
        return None

    pads = [
        pad for pad in footprint.Pads()
        if pad.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH
        and (pad.IsOnLayer(pcbnew.F_Cu) or pad.IsOnLayer(pcbnew.B_Cu))
    ]
    signal = [
        pad.GetPosition() for pad in pads
        if pad.GetNumber() and not MOUNTING.fullmatch(pad.GetNumber())
        and pad.GetProperty() != pcbnew.PAD_PROP_MECHANICAL
    ]
    if not signal:
        return None

    layers = (pcbnew.B_Fab, pcbnew.B_SilkS) if footprint.IsFlipped() else (pcbnew.F_Fab, pcbnew.F_SilkS)
    boxes = [
        item.GetBoundingBox() for item in footprint.GraphicalItems()
        if isinstance(item, pcbnew.PCB_SHAPE) and item.GetLayer() in layers
    ]
    if not boxes:
        if not courtyard.OutlineCount():
            return None
        boxes = [courtyard.BBox()]

    cx = (min(box.GetLeft() for box in boxes) + max(box.GetRight() for box in boxes)) / 2
    cy = (min(box.GetTop() for box in boxes) + max(box.GetBottom() for box in boxes)) / 2
    dx = cx - sum(p.x for p in signal) / len(signal)
    dy = cy - sum(p.y for p in signal) / len(signal)
    if hypot(dx, dy) < 0.5 * MM:
        return None

    x, y = max(((1, 0), (-1, 0), (0, 1), (0, -1)), key=lambda v: v[0] * dx + v[1] * dy)
    front = max(front_edge(box, x, y) for box in boxes) / MM
    copper = max(front_edge(pad.GetBoundingBox(), x, y) for pad in pads) / MM
    desired = next((distance for pattern, distance in OVERHANG if re.search(pattern, family, re.I)), 0)
    return {"facing": {"x": x, "y": y}, "front": front, "overhang": min(desired, front - copper - clearance - 0.02)}  # 0.02 mm for rounding
