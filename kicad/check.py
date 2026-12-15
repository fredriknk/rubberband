"""Measure placement on a KiCad board using its on-disk pad and outline geometry."""

import argparse
from collections import defaultdict
from itertools import combinations
import json

import pcbnew


IU_PER_MM = 1_000_000
CLEARANCE = 150_000  # 0.15 mm
POLYGON_ERROR = 1_000  # 0.001 mm


def octilinear(a, b):
    short, long = sorted((abs(a.x - b.x), abs(a.y - b.y)))
    return long + 0.41421356 * short


def spanning_edges(points):
    """Kruskal's algorithm on the complete graph of pad centers."""
    parent = list(range(len(points)))

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i

    candidates = sorted((octilinear(points[i], points[j]), i, j)
                        for i, j in combinations(range(len(points)), 2))
    for length, i, j in candidates:
        left, right = root(i), root(j)
        if left != right:
            parent[left] = right
            yield length, points[i], points[j]


def proper_crossing(a, b, c, d):
    # Solve the segment intersection with integer numerators to exclude endpoints.
    dx, dy = b.x - a.x, b.y - a.y
    ex, ey = d.x - c.x, d.y - c.y
    ox, oy = c.x - a.x, c.y - a.y
    denominator = dx * ey - dy * ex
    t, u = ox * ey - oy * ex, ox * dy - oy * dx
    low, high = sorted((0, denominator))
    return low < t < high and low < u < high


def pad_polygon(pad, side):
    polygon = pcbnew.SHAPE_POLY_SET()
    pad.TransformShapeToPolygon(polygon, side, 0, POLYGON_ERROR, pcbnew.ERROR_INSIDE)
    if not polygon.OutlineCount():
        pad.TransformHoleToPolygon(polygon, 0, POLYGON_ERROR, pcbnew.ERROR_INSIDE)
    return polygon


def boundary_segments(polygon):
    for i in range(polygon.OutlineCount()):
        rings = [polygon.COutline(i)]
        rings.extend(polygon.CHole(i, j) for j in range(polygon.HoleCount(i)))
        for ring in rings:
            for j in range(ring.SegmentCount()):
                yield ring.CSegment(j)


def pad_conflicts(pads):
    """Count overlaps between different footprints, and their different-net clearance pairs."""
    overlaps = clearance = 0
    pads.sort(key=lambda entry: entry[3].GetLeft())
    for i, (part, net, shape, box) in enumerate(pads):
        for j in range(i + 1, len(pads)):
            other, other_net, other_shape, other_box = pads[j]
            if other_box.GetLeft() - box.GetRight() >= CLEARANCE:
                break
            if part == other or max(other_box.GetTop() - box.GetBottom(),
                                    box.GetTop() - other_box.GetBottom()) >= CLEARANCE:
                continue
            intersection = pcbnew.SHAPE_POLY_SET()
            intersection.BooleanIntersection(shape, other_shape)
            overlaps_here = intersection.Area() > 0
            overlaps += overlaps_here
            if net != other_net:
                clearance += overlaps_here or any(
                    shape.SquaredDistanceToSeg(edge) < CLEARANCE**2
                    for edge in boundary_segments(other_shape)
                )
    return overlaps, clearance


def check(board):
    outline = pcbnew.SHAPE_POLY_SET()
    if not board.GetBoardPolygonOutlines(outline, True) or not outline.OutlineCount():
        raise ValueError("board has no closed Edge.Cuts outline")

    nets = defaultdict(list)
    pads_by_side = defaultdict(list)
    outside = 0
    for index, footprint in enumerate(board.GetFootprints()):
        side = pcbnew.B_Cu if footprint.IsFlipped() else pcbnew.F_Cu
        has_outside_pad = False
        for pad in footprint.Pads():
            net = pad.GetNetCode()
            if net > 0:
                nets[net].append(pad.GetPosition())
            shape = pad_polygon(pad, side)
            if not shape.OutlineCount():
                continue
            pads_by_side[side].append((index, net, shape, shape.BBox()))
            if not has_outside_pad:
                difference = pcbnew.SHAPE_POLY_SET()
                difference.BooleanSubtract(shape, outline)
                has_outside_pad = difference.Area() > 0
        outside += has_outside_pad

    length = 0.0
    edges = []
    for net, points in nets.items():
        if 2 <= len(points) <= 12:
            for distance, a, b in spanning_edges(points):
                length += distance
                edges.append((net, a, b))
    crossings = sum(net != other and proper_crossing(a, b, c, d)
                    for (net, a, b), (other, c, d) in combinations(edges, 2))
    conflicts = [pad_conflicts(pads) for pads in pads_by_side.values()]
    return {
        "length": length / IU_PER_MM,
        "crossings": crossings,
        "padOverlaps": sum(overlaps for overlaps, _ in conflicts),
        "padClearance": sum(clearance for _, clearance in conflicts),
        "outside": outside,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        board = pcbnew.LoadBoard(args.board)
        if board is None:
            raise ValueError(f"could not load {args.board}")
        result = check(board)
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"error: {error}\n")
    if args.json:
        print(json.dumps(result))
    else:
        print(f"MST length: {result['length']:.3f} mm")
        print(f"Crossings: {result['crossings']}")
        print(f"Same-side pad overlaps: {result['padOverlaps']}")
        print(f"Different-net pad pairs below 0.15 mm: {result['padClearance']}")
        print(f"Parts with pads outside the outline: {result['outside']}")


if __name__ == "__main__":
    main()
