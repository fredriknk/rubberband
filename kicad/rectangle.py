"""Replace a board's outline by a plain rectangle, as a start for shrinking. Run with KiCad's Python.

usage: python rectangle.py BOARD.kicad_pcb BOARD.json OUT.kicad_pcb OUT.json --size WxH [--holes keep|none|M2|M2.5|M3]

Cutouts and loose drawings go. Mounting holes sit in the corners and follow them when the size changes:
the board's own, as far from the edges as before (keep), none, or four new ones for a screw size.
Copper-free areas stay only where they lie under or right beside a part, trimmed to that part so they follow it.
No part except a connector may hang over an edge.
"""
import argparse
import json
from pathlib import Path
import shutil

import pcbnew

from areas import OWNER, owned_areas, part_area
from resize import contours

MM = 1_000_000
SCREWS = {"M2": (2.2, 4.4), "M2.5": (2.7, 5.4), "M3": (3.2, 6.4)}  # drill and head, mm
MIN_SHARE = 0.2  # of a copper-free area that a part must cover to take it along


def limits(shape):
    box = shape.BBox()
    return box.GetLeft(), box.GetTop(), box.GetRight(), box.GetBottom()


def screw_hole(board, number, size):
    """A plain drilled hole with a courtyard as wide as the screw head."""
    drill, head = SCREWS[size]
    hole = pcbnew.FOOTPRINT(board)
    hole.SetReference(f"H{number}")
    hole.SetValue(f"MountingHole_{size}")
    hole.SetAttributes(pcbnew.FP_EXCLUDE_FROM_POS_FILES | pcbnew.FP_EXCLUDE_FROM_BOM | pcbnew.FP_BOARD_ONLY)
    for text in (hole.Reference(), hole.Value()):
        text.SetVisible(False)
    pad = pcbnew.PAD(hole)
    pad.SetAttribute(pcbnew.PAD_ATTRIB_NPTH)
    pad.SetShape(pcbnew.PAD_SHAPE_CIRCLE)
    for resize in (pad.SetSize, pad.SetDrillSize):
        resize(pcbnew.VECTOR2I(round(drill * MM), round(drill * MM)))
    pad.SetLayerSet(pad.UnplatedHoleMask())
    hole.Add(pad)
    for layer in (pcbnew.F_CrtYd, pcbnew.B_CrtYd):
        ring = pcbnew.PCB_SHAPE(hole)
        ring.SetShape(pcbnew.SHAPE_T_CIRCLE)
        ring.SetLayer(layer)
        ring.SetWidth(50_000)
        ring.SetCenter(pcbnew.VECTOR2I(0, 0))
        ring.SetEnd(pcbnew.VECTOR2I(round(head * MM / 2), 0))
        hole.Add(ring)
    board.Add(hole)
    half = head / 2
    box = dict(x0=-half, y0=-half, x1=half, y1=half)
    # The head or nut also needs its room on the other side, so the whole box goes through.
    part = {"id": hole.m_Uuid.AsString(), "ref": f"H{number}", "value": hole.GetValue(), "side": "F", "locked": False,
            "body": box, "pads": [], "through": [dict(box)]}
    return part, hole


def is_hole(part):
    return part["ref"][:1].upper() == "H" and part["ref"][1:2].isdigit() and bool(part.get("through"))


def trimmed(area, part):
    """The piece of a copper-free box that goes with a part under it or right beside it, and its share; or None."""
    near = 500_000  # nm, so half a millimetre
    x0, y0, x1, y1 = (max(area[0], part[0]), max(area[1], part[1]), min(area[2], part[2]), min(area[3], part[3]))
    size = (area[2] - area[0]) * (area[3] - area[1])
    if x1 > x0 and y1 > y0 and (x1 - x0) * (y1 - y0) >= MIN_SHARE * size:
        return (x1 - x0) * (y1 - y0) / size, (x0, y0, x1, y1)
    # Beside it, like the free strip in front of a module whose antenna sticks out.
    if x1 - x0 >= 0.5 * (area[2] - area[0]) and y1 - y0 >= -near:
        return 0, (x0, area[1], x1, area[3])
    if y1 - y0 >= 0.5 * (area[3] - area[1]) and x1 - x0 >= -near:
        return 0, (area[0], y0, area[2], y1)
    return None


def trim_areas(board):
    owned = {zone.m_Uuid.AsString() for _, zone in owned_areas(board)}
    parts = [(f.m_Uuid.AsString(), part_area(f)) for f in board.GetFootprints()]
    parts = [(key, limits(shape), shape.Area()) for key, shape in parts if shape.OutlineCount()]
    for zone in [z for z in board.Zones() if z.GetIsRuleArea() and z.m_Uuid.AsString() not in owned]:
        outline = zone.Outline()
        found = [(*hit, size, key) for key, box, size in parts if (hit := trimmed(limits(outline), box))]
        if not found:
            board.Delete(zone)
            continue
        _, box, _, key = max(found, key=lambda f: (f[0], f[2]))  # the part over most of it, else the largest beside it
        outline.RemoveAllContours()
        outline.NewOutline()
        for x, y in ((box[0], box[1]), (box[2], box[1]), (box[2], box[3]), (box[0], box[3])):
            outline.Append(x, y)
        zone.SetZoneName(OWNER + key)


def corner_holes(holes, old, new):
    """New centres: every hole takes the nearest free corner, all with the same distance to the edges."""
    x0, y0, x1, y1 = old
    inset = min(min(x - x0, x1 - x, y - y0, y1 - y) for x, y in holes.values())
    corners = [(a, b) for a in (0, 1) for b in (0, 1)]
    if len(holes) > len(corners):
        raise ValueError("more than four mounting holes")
    distance = lambda p, c: abs(p[0] - (x1 if c[0] else x0)) + abs(p[1] - (y1 if c[1] else y0))
    placed = {}
    while len(placed) < len(holes):
        key, corner = min(((k, c) for k in holes if k not in placed for c in corners),
                          key=lambda pair: distance(holes[pair[0]], pair[1]))
        corners.remove(corner)
        placed[key] = (new[2] - inset if corner[0] else new[0] + inset, new[3] - inset if corner[1] else new[1] + inset)
    return placed


def rectangle(source, data, out, width, height, holes="keep"):
    """Write the rectangular board to out and return its JSON."""
    board = pcbnew.LoadBoard(str(source))
    ring = contours(board)[0]
    old = min(p[0] for p in ring), min(p[1] for p in ring), max(p[0] for p in ring), max(p[1] for p in ring)
    x0, y0 = (round(v / 1e5) * 100_000 for v in old[:2])
    new = x0, y0, x0 + round(width * MM), y0 + round(height * MM)
    # Look the parts up first: the Python wrapper loses track of them once items are deleted.
    footprints = {f.m_Uuid.AsString(): f for f in board.GetFootprints()}
    trim_areas(board)
    if any(g.GetLayer() == pcbnew.Edge_Cuts for f in footprints.values() for g in f.GraphicalItems()):
        raise ValueError("a part draws its own board edge")
    for item in list(board.GetDrawings()):
        board.Delete(item)

    parts, human = list(data["parts"]), list(data["starts"]["human"])
    centres = {}
    if holes == "keep":
        own = [footprints[p["id"]] for p in parts if is_hole(p)]
        if own:
            centres = corner_holes({f.m_Uuid.AsString(): (f.GetPosition().x, f.GetPosition().y) for f in own}, old, new)
    else:
        for part in [p for p in parts if is_hole(p)]:
            i = parts.index(part)
            del parts[i], human[i]
            board.Delete(footprints[part["id"]])
        if holes != "none":
            inset = round(SCREWS[holes][1] * MM / 2)
            spots = [(x, y) for y in (new[1] + inset, new[3] - inset) for x in (new[0] + inset, new[2] - inset)]
            for number, spot in enumerate(spots, 1):
                part, footprints[part["id"]] = screw_hole(board, number, holes)
                parts.append(part)
                human.append({"x": 0, "y": 0, "rot": 0})
                centres[part["id"]] = spot
    for key, (x, y) in centres.items():
        footprints[key].SetPosition(pcbnew.VECTOR2I(x, y))
    corners = [(new[0], new[1]), (new[2], new[1]), (new[2], new[3]), (new[0], new[3])]
    for a, b in zip(corners, corners[1:] + corners[:1]):
        line = pcbnew.PCB_SHAPE(board)
        line.SetShape(pcbnew.SHAPE_T_SEGMENT)
        line.SetLayer(pcbnew.Edge_Cuts)
        line.SetWidth(100_000)
        line.SetStart(pcbnew.VECTOR2I(*a))
        line.SetEnd(pcbnew.VECTOR2I(*b))
        board.Add(line)
    if not pcbnew.SaveBoard(str(out), board, True):
        raise ValueError(f"could not save {out}")
    for ext in (".kicad_pro", ".kicad_dru"):
        if source.with_suffix(ext).is_file():
            shutil.copyfile(source.with_suffix(ext), out.with_suffix(ext))

    at = lambda part, pose: ({**pose, "x": centres[part["id"]][0] / MM, "y": centres[part["id"]][1] / MM}
                             if part["id"] in centres else pose)
    human = [at(part, pose) for part, pose in zip(parts, human)]
    return {**data, "outline": [{"x": x / MM, "y": y / MM} for x, y in corners], "holes": [],
            "parts": [{k: v for k, v in p.items() if k not in ("overhangs", "beyond")} for p in parts],
            "starts": {"human": human}}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("board", "json", "out", "out_json"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--size", required=True, help="WxH in mm")
    parser.add_argument("--holes", choices=["keep", "none", *SCREWS], default="keep", help="mounting holes in the corners")
    a = parser.parse_args()
    try:
        width, height = (float(v) for v in a.size.lower().split("x"))
        if not (0 < width < 1000 and 0 < height < 1000):
            raise ValueError("--size is out of range")
        if a.out.resolve() == a.board.resolve() or a.out_json.resolve() == a.json.resolve():
            raise ValueError("output must be separate from the input")
        data = rectangle(a.board, json.loads(a.json.read_text(encoding="utf-8")), a.out, width, height, a.holes)
        a.out_json.write_text(json.dumps(data) + "\n", encoding="utf-8")
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")


if __name__ == "__main__":
    main()
