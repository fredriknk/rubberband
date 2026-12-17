"""Check reviewed mechanical access from the saved footprint geometry and Edge.Cuts."""
from math import cos, hypot, radians, sin

import pcbnew

from areas import classify_areas, corners, polygon
from connectors import opening_center
from constraints import MM, SIDES, matches
from export import local, outline, owned_box, pose, r

EPS = 1e-8
TOL = 0.01
EDGE_REASON = "The envelope does not reach an allowed outer edge in its opening direction or at its specified offset."
HEIGHT_REASON = "Height-dependent access needs part and enclosure heights."
DEFAULT_REASON = "Default: the envelope is centered on the footprint body box. Give an explicit envelope to verify a required claim."


def xy(point):
    return point["x"], point["y"]


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1]


def delta(a, b):
    return a[0] - b[0], a[1] - b[1]


def transform(p, at):
    x, y = p
    angle = radians(at["rot"])
    c, s = cos(angle), sin(angle)
    return at["x"] + x * c + y * s, at["y"] - x * s + y * c


def edge_runs(ring):
    area = sum(a[0] * b[1] - a[1] * b[0] for a, b in zip(ring, ring[1:] + ring[:1]))
    sign = 1 if area > 0 else -1
    edges = []
    for a, b in zip(ring, ring[1:] + ring[:1]):
        x, y = delta(b, a)
        if length := hypot(x, y):
            edges.append((a, (x / length, y / length), length))
    def parallel(a, b):
        return dot(a[1], b[1]) > 0 and abs(a[1][0] * b[1][1] - a[1][1] * b[1][0]) < EPS
    start = next((i for i, e in enumerate(edges) if not parallel(e, edges[i - 1])), None)
    if start is None:
        return []
    runs = []
    for a, tangent, length in edges[start:] + edges[:start]:
        if runs and parallel(runs[-1], (a, tangent)):
            p, t, old, normal = runs.pop()
            runs.append((p, t, old + length, normal))
        else:
            runs.append((a, tangent, length, (sign * tangent[1], -sign * tangent[0])))
    return runs


def opening(claim, connector, body, flip):
    points = [xy(p) for p in claim.get("envelope", [])]
    explicit = claim.get("direction")
    if explicit:
        x, y = xy(explicit)
        length = hypot(x, y)
        direction = (x / length, (-y if flip else y) / length)
    else:
        direction = xy(connector["facing"]) if connector and claim["entry"] == "side" else None
    front = connector["front"] if connector and direction and dot(direction, xy(connector["facing"])) > 1 - EPS else None
    if flip:
        points = [(x, -y) for x, y in points]
    missing = []
    if not points and claim["entry"] == "side":
        if direction is None:
            missing.append("direction")
        if front is None:
            missing.append("opening plane (give envelope)")
        for key in ("depthMm", "widthMm"):
            if key not in claim:
                missing.append(key)
        if not missing:
            x, y = direction
            center = opening_center(direction, body)
            lo, hi = center - claim["widthMm"] / 2, center + claim["widthMm"] / 2
            end = front + claim["depthMm"]
            points = [(u * x - t * y, u * y + t * x) for u, t in ((front, lo), (end, lo), (end, hi), (front, hi))]
    elif not points:
        missing.append("envelope")
    if front is None and direction and points:
        front = min(dot(p, direction) for p in points)
    return points, direction, front, missing


def clip(points, distance):
    out = []
    for p, q in zip(points[-1:] + points[:-1], points):
        d, e = distance(p), distance(q)
        if (d < 0) != (e < 0):
            t = d / (d - e)
            out.append((p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])))
        if e >= 0:
            out.append(q)
    return out


def reaches_edge(claim, runs, at, facing, front, points):
    direction = transform(facing, dict(x=0, y=0, rot=at["rot"]))
    for a, tangent, length, outward in runs:
        if claim.get("edges") and not any(dot(outward, SIDES[e]) > 1 - EPS for e in claim["edges"]):
            continue
        normal = dot(direction, outward)
        if normal <= EPS:
            continue
        offset = claim.get("offsetMm")
        if offset is not None and abs(dot(delta(xy(at), a), outward) + front * normal - offset) > claim.get("toleranceMm", TOL):
            continue
        along = dot(direction, tangent)
        def distance(p):
            return dot(delta(p, a), outward)
        def projected(p):
            return dot(delta(p, a), tangent) * normal - distance(p) * along
        outside = clip(points, lambda p: distance(p) + TOL)
        passage = clip(clip(outside, projected), lambda p: length * normal - projected(p))
        if polygon(passage).Area() / MM**2 > EPS:
            return True
    return False


def intersection(a, b):
    out = pcbnew.SHAPE_POLY_SET(a)
    if a.OutlineCount() and b.OutlineCount() and a.BBox().Intersects(b.BBox()):
        out.BooleanIntersection(b)
        return out


def area(a, b):
    overlap = intersection(a, b)
    return overlap.Area() / MM**2 if overlap else 0


def depth(region, box, at, tolerance):
    lo, hi = tolerance, min(box["x1"] - box["x0"], box["y1"] - box["y0"]) / 2
    if hi <= lo or area(region, polygon(corners(box, at, lo))) <= EPS:
        return 0
    while hi - lo > 0.001:
        mid = (hi + lo) / 2
        if area(region, polygon(corners(box, at, mid))) > EPS:
            lo = mid
        else:
            hi = mid
    return max(0.001, round(lo, 3))


class AccessCheck:
    def __init__(self, board, intent, rules):
        shape = pcbnew.SHAPE_POLY_SET()
        self.valid = board.GetBoardPolygonOutlines(shape, True) and bool(shape.OutlineCount())
        ring, holes = outline(board) if self.valid else ([], [])
        self.board = polygon([xy(p) for p in ring])
        for hole in holes:
            self.board.BooleanSubtract(polygon([xy(p) for p in hole]))
        self.runs = edge_runs([xy(p) for p in ring])
        self.review = {entry["claim"]: entry for entry in intent.get("access", [])}
        self.keepouts = [(k, polygon([xy(p) for p in k["points"]] if "points" in k else
                                    corners(k, dict(x=0, y=0, rot=0)))) for k in rules.get("keepouts", [])]
        clearance = r(board.GetDesignSettings().m_CopperEdgeClearance)
        owned = {}
        for f, z in classify_areas(board, rules)[0]:
            owned.setdefault(f.m_Uuid.AsString(), []).append(owned_box(f, z))
        self.parts = {}
        for f in board.GetFootprints():
            key = f.m_Uuid.AsString()
            _, body, through, connector = local(pcbnew.FOOTPRINT(f), clearance)
            if body:
                self.parts[key] = (f.GetReference(), "B" if f.IsFlipped() else "F", pose(f), body,
                                   through + owned.get(key, []), connector)

    def measure(self, claim):
        part = self.parts.get(claim["partId"])
        what = (part[0] if part else claim["partId"]) + " " + claim["purpose"]
        if part is None:
            return what, "unknown", "The access footprint is missing.", {}
        ref, side, at, body, _, connector = part
        review = self.review.get(claim["id"], {})
        points, facing, front, missing = opening(claim, connector, body, review.get("side", side) != side)
        reach = claim.get("reach", "external" if "edges" in claim or "offsetMm" in claim else "")
        external = claim["entry"] == "side" and reach == "external"
        if points and external and facing is None:
            missing.append("direction")
        if missing or not self.valid:
            reason = "Missing access input: " + ", ".join(missing) + "." if missing else "The board has no closed outline."
            return what, "unknown", reason, {}
        defaulted = not claim.get("envelope")
        points = [transform(p, at) for p in points]
        shape = polygon(points)
        region = intersection(shape, self.board)
        edge = external and not reaches_edge(claim, self.runs, at, facing, front, points)
        tolerance = claim.get("toleranceMm", TOL)
        blockers = []
        if region:
            for key, (name, other_side, position, body, through, _) in self.parts.items():
                if key != claim["partId"]:
                    overlap = max((depth(region, box, position, tolerance) for box in
                                   ([body] if other_side == side else through)), default=0)
                    if overlap:
                        blockers.append(dict(ref=name, overlapMm=overlap))
        for rule, keepout in self.keepouts:
            if (rule.get("side", "both") in ("both", side) and not any(matches(p, ref) for p in rule.get("except", []))
                    and area(shape, keepout) > EPS):
                blockers.append(dict(ref=rule.get("name", "keepout")))
        blockers.sort(key=lambda b: (b["ref"], b.get("overlapMm", 0)))
        reasons = [EDGE_REASON] if edge else []
        if blockers:
            text = ", ".join(b["ref"] + (f" ({b['overlapMm']:.2f} mm)" if "overlapMm" in b else "") for b in blockers)
            reasons.append("Blocked by " + text + ".")
        if defaulted:
            reasons.append(DEFAULT_REASON)
        external_top = claim["entry"] == "top" and reach == "external"
        height = "heightMm" in claim or external_top
        if external_top:
            reasons.append("External top access needs the enclosure opening and height.")
        elif height:
            reasons.append(HEIGHT_REASON)
        status = ("unsupported" if defaulted and claim.get("priority") == "required" else
                  "failed" if edge or blockers else "unsupported" if height else "passed")
        return what, status, " ".join(reasons) or None, dict(
            blockers=blockers, measuredMm=max((b.get("overlapMm", 0) for b in blockers), default=0), targetMm=0)
