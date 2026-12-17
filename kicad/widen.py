"""Widen the tracks of a routed board as far as there is room. Run with KiCad's Python.

usage: python widen.py ROUTED.kicad_pcb OUT.kicad_pcb --reference ORIGINAL.kicad_pcb [--json]

Autorouters either keep one width from pin to pin or fail at fine pins. So the board is routed with ordinary
tracks first. Then every net gets the typical width it has on the reference board, narrowing only where a
pin or another net is in the way. Connections never change, only widths.
"""
import argparse
import json
from collections import defaultdict
from pathlib import Path

import pcbnew

import route
from router_rules import isolation_distance

MM = 1_000_000
PIECE = MM  # a track is split into pieces this long, so one tight spot does not narrow all of it
STEP = 25_000
CELL = 2 * MM


class Obstacles:
    """Copper, holes and forbidden areas, looked up by place and layer."""

    def __init__(self, board):
        self.cells = defaultdict(list)
        self.settings = board.GetDesignSettings()
        self.hole = self.settings.m_HoleClearance
        for pad in board.GetPads():
            for layer in pad.GetLayerSet().CuStack():
                self.add(layer, pad.GetNetCode(), pad.GetEffectiveShape(layer), pad.GetBoundingBox(), pad.GetOwnClearance(layer))
            if pad.HasHole():
                box = pad.GetBoundingBox()
                for layer in board.GetEnabledLayers().CuStack():
                    self.add(layer, None, pad.GetEffectiveHoleShape(), box, self.hole)
        for track in board.GetTracks():
            self.track(track)
        for zone in [*board.Zones(), *(z for f in board.GetFootprints() for z in f.Zones())]:
            if zone.GetIsRuleArea() and zone.GetDoNotAllowTracks():
                for layer in zone.GetLayerSet().CuStack():
                    self.add(layer, None, zone.Outline(), zone.GetBoundingBox(), 0)
        for shape in board.GetDrawings():
            if shape.GetLayer() == pcbnew.Edge_Cuts and isinstance(shape, pcbnew.PCB_SHAPE):
                for layer in board.GetEnabledLayers().CuStack():
                    self.add(layer, None, shape.GetEffectiveShape(), shape.GetBoundingBox(),
                             self.settings.m_CopperEdgeClearance + shape.GetWidth() // 2)

    def track(self, track):
        layers = track.GetLayerSet().CuStack()
        for layer in layers:
            self.add(layer, track.GetNetCode(), track.GetEffectiveShape(layer), track.GetBoundingBox(), track.GetOwnClearance(layer))

    def add(self, layer, net, shape, box, clearance):
        entry = (net, shape, clearance)
        for x in range(box.GetLeft() // CELL, box.GetRight() // CELL + 1):
            for y in range(box.GetTop() // CELL, box.GetBottom() // CELL + 1):
                self.cells[layer, x, y].append(entry)

    def near(self, track, reach):
        box, layer, seen = track.GetBoundingBox(), track.GetLayer(), {}
        for x in range((box.GetLeft() - reach) // CELL, (box.GetRight() + reach) // CELL + 1):
            for y in range((box.GetTop() - reach) // CELL, (box.GetBottom() + reach) // CELL + 1):
                for entry in self.cells[layer, x, y]:
                    if entry[0] is None or entry[0] != track.GetNetCode():
                        seen[id(entry)] = entry
        return list(seen.values())


def fits(track, width, near, margin=0):
    track.SetWidth(width)
    shape, own = track.GetEffectiveShape(), track.GetOwnClearance(track.GetLayer())
    return not any(other.Collide(shape, margin + (clearance if net is None else max(own, clearance)))
                   for net, other, clearance in near)


def split(board, track):
    """Cut a straight track into pieces on a line; returns all of them."""
    count = min(400, -(-int(track.GetLength()) // PIECE))
    if count < 2 or track.GetClass() != "PCB_TRACK":
        return [track]
    a, b = track.GetStart(), track.GetEnd()
    a, b = pcbnew.VECTOR2I(a.x, a.y), pcbnew.VECTOR2I(b.x, b.y)  # the getters refer to the live track
    points = [pcbnew.VECTOR2I(a.x + (b.x - a.x) * i // count, a.y + (b.y - a.y) * i // count) for i in range(count)] + [b]
    pieces = [track]
    track.SetEnd(points[1])
    for start, end in zip(points[1:], points[2:]):
        piece = pcbnew.PCB_TRACK(board)
        piece.SetLayer(track.GetLayer())
        piece.SetNet(track.GetNet())
        piece.SetWidth(track.GetWidth())
        piece.SetStart(start)
        piece.SetEnd(end)
        board.Add(piece)
        pieces.append(piece)
    return pieces


def join(board, pieces):
    """Merge neighbouring pieces that ended up equally wide."""
    last = pieces[0]
    for piece in pieces[1:]:
        if piece.GetWidth() == last.GetWidth():
            last.SetEnd(piece.GetEnd())
            board.Delete(piece)
        else:
            last = piece


def widen(board, wanted, isolation=(), *, reviewed=()):
    """Returns per net: wanted width, track length and the length that got there, mm."""
    obstacles = Obstacles(board)
    names = {net.GetNetCode(): net.GetNetname() for net in board.GetNetsByName().values()} if isolation else {}
    reach = max((int(distance * MM) for _, _, distance in isolation), default=0)
    jobs = [t for t in board.GetTracks() if t.GetClass() != "PCB_VIA" and wanted.get(str(t.GetNetname()), 0) > t.GetWidth()]
    # The widest nets choose first.
    jobs.sort(key=lambda t: (-wanted[str(t.GetNetname())], str(t.GetNetname()), -t.GetLength()))
    report = defaultdict(lambda: [0, 0.0, 0.0, 0.0])
    for job in jobs:
        net, narrow = str(job.GetNetname()), job.GetWidth()
        goal, pieces = wanted[net], split(board, job)
        # Rounded copper geometry can otherwise let a 1 nm change touch a different net.
        margin, step = (2, 1) if net in reviewed else (0, STEP)
        for piece in pieces:
            near = obstacles.near(piece, goal + max(MM, reach))
            if isolation:
                near = [(netcode, shape, max(clearance, int(isolation_distance(isolation, net, names[netcode]) * MM))
                         if netcode in names else clearance) for netcode, shape, clearance in near]
            best = narrow
            if fits(piece, goal, near, margin):
                best = goal
            else:
                low, high = 0, (goal - narrow) // step
                while low < high:
                    middle = (low + high + 1) // 2
                    low, high = (middle, high) if fits(piece, narrow + middle * step, near, margin) else (low, middle - 1)
                best = narrow + low * step
            piece.SetWidth(best)
            row, length = report[net], piece.GetLength() / MM
            row[0] = goal / MM
            row[1] += length
            row[2] += length * (best >= goal)
            row[3] += length * best / MM
            if best > narrow:
                obstacles.track(piece)
        join(board, pieces)
    return {net: {"wanted": w, "length": round(n, 1), "reached": round(r, 1), "mean": round(m / n, 2) if n else w}
            for net, (w, n, r, m) in sorted(report.items())}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("board", type=Path); p.add_argument("out", type=Path)
    p.add_argument("--reference", type=Path, required=True); p.add_argument("--json", action="store_true")
    a = p.parse_args()
    if a.out.resolve() in (a.board.resolve(), a.reference.resolve()):
        p.error("output would overwrite an input")
    route.copy_rules(a.board.with_suffix(".kicad_pro") if a.board.with_suffix(".kicad_pro").exists() else None, a.out)
    board = route.load(a.board)
    report = widen(board, route.reference_widths(board, route.load(a.reference)))
    route.save(board, a.out)
    route.fill(a.out)
    if a.json:
        print(json.dumps(report))
    else:
        for net, r in report.items():
            print(f"{net}: wanted {r['wanted']} mm, {r['reached']} of {r['length']} mm reached it, mean {r['mean']} mm")


if __name__ == "__main__":
    main()
