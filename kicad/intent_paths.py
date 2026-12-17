"""Trace ordered interface legs and measure their routed geometry."""

from collections import defaultdict, deque
from dataclasses import dataclass
from itertools import combinations
from math import cos, dist, radians

import pcbnew

from intent_copper import complement, dot, gap, identity, lerp, pos, sub, uuid, vector, xy


TOL = 0.001  # mm, for projected geometry


def terminal(copper, spec, net=None):
    part = copper.parts.get(spec["partId"])
    if part is None:
        return []
    pads = [p for p in part.Pads() if p.GetNumber() == spec["pad"] and ("padId" not in spec or uuid(p) == spec["padId"])]
    if len(pads) > 1 and not spec.get("equivalent"):
        return []
    return [p for p in pads if net is None or p.GetNetname() == net]


def pad_name(pad):
    return f"{pad.GetParentFootprint().GetReference()}.{pad.GetNumber()}"


@dataclass(eq=False)
class Edge:
    start: object
    end: object
    copper: object
    length: float
    a: float = 0
    b: float = 1
    uncertain: bool = False

    def other(self, node):
        return self.end if node == self.start else self.start


class NetPath:
    def __init__(self, copper, net):
        self.index, self.net = copper, net
        self.edges, self.positions = defaultdict(list), {}
        self.splits = defaultdict(dict)
        for p in copper.by_net[net]:
            if p.trace:
                self.point(p, 0)
                self.point(p, 1)
        for a, b in copper.contacts(net):
            if a.kind in ("track", "pad", "via") and b.kind in ("track", "pad", "via"):
                self.join(a, b)
        for p, points in self.splits.items():
            cuts = sorted(points.items())
            for (a, start), (b, end) in zip(cuts, cuts[1:]):
                self.link(Edge(start, end, p, (b - a) * p.trace.length, a, b))

    def point(self, p, t):
        # Exact track endpoints and projected endpoints share layer-specific junctions.
        at = p.trace.point(t)
        node = p.layer, round(at[0] * 1e6), round(at[1] * 1e6)
        self.positions[node] = at
        self.splits[p][t] = node
        return node

    def anchor(self, p):
        node = identity(p)
        self.positions[node] = xy(p.item.GetPosition())
        return node

    def link(self, edge):
        if edge.start == edge.end:
            return
        for node in (edge.start, edge.end):
            if any(e.other(node) == edge.other(node) and e.copper.layer == edge.copper.layer
                   and not (e.copper.trace and edge.copper.trace) for e in self.edges[node]):
                return
        self.edges[edge.start].append(edge)
        self.edges[edge.end].append(edge)

    def join(self, a, b):
        if a.trace and b.trace:
            found = False
            for first, other in ((a, b), (b, a)):
                for t in (0, 1):
                    p = first.trace.point(t)
                    u = other.trace.project(p)
                    if dist(p, other.trace.point(u)) <= 0.000002:
                        left, right = self.point(first, t), self.point(other, u)
                        self.link(Edge(left, right, first, 0, t, t))
                        found = True
            if not found:
                _, p, _ = gap(a, b)
                self.link(Edge(self.point(a, a.trace.project(p)), self.point(b, b.trace.project(p)), a, 0,
                               uncertain=True))
        elif a.trace or b.trace:
            trace, pad = (a, b) if a.trace else (b, a)
            node = self.anchor(pad)
            anchor = self.positions[node]
            t = trace.trace.project(anchor)
            p = trace.trace.point(t)
            # A plated hole is normally at the trace endpoint. Its annulus still joins the trace.
            drilled = isinstance(pad.item, pcbnew.PCB_VIA) or pad.item.HasHole()
            uncertain = not (pad.shape.Contains(vector(p)) or drilled and dist(p, anchor) <= TOL)
            self.link(Edge(node, self.point(trace, t), pad, dist(p, anchor), uncertain=uncertain))
        else:
            self.link(Edge(self.anchor(a), self.anchor(b), a,
                           dist(xy(a.item.GetPosition()), xy(b.item.GetPosition())), uncertain=True))

    def find(self, starts, ends):
        starts, ends = {uuid(p) for p in starts}, {uuid(p) for p in ends}
        queue = deque(sorted(starts))
        seen = dict.fromkeys(starts)
        while queue:
            node = queue.popleft()
            if node in ends:
                result = []
                while (edge := seen[node]) is not None:
                    previous = edge.other(node)
                    result.append((previous, edge, node))
                    node = previous
                return list(reversed(result))
            for edge in self.edges[node]:
                other = edge.other(node)
                if other not in seen:
                    seen[other] = edge
                    queue.append(other)
        return None

    def measure(self, starts, ends, depth):
        path = self.find(starts, ends)
        if path is None:
            connected = self.index.component(self.net, [uuid(p) for p in starts])
            if any(uuid(p) in connected for p in ends):
                return "unknown", "Connection depends on a pour or other copper without a measurable centreline.", {}, []
            return "failed", "Open path between the reviewed pads.", {}, []
        if not path:
            return "unknown", "Both ends resolve to the same pad.", {}, []
        pieces, traces, branches, changes = [], [], [], []
        length = 0
        for i, (a, edge, b) in enumerate(path):
            p = edge.copper
            layer = self.index.board.GetLayerName(p.layer)
            if len(self.edges[a]) > (2 if i else 1) or edge.uncertain:
                branches.append(dict(position=pos(self.positions[a]), layer=layer,
                                     reason="Ambiguous copper contact." if edge.uncertain else "Branch on the routed path."))
            length += edge.length
            if p.trace and edge.length:
                x, y = (edge.a, edge.b) if a == edge.start else (edge.b, edge.a)
                traces.append((p, x, y))
                pieces.append(p.trace.detail(layer, x, y))
            elif not p.trace:
                pieces.append({**p.detail(self.index.board), "lengthMm": edge.length})
            if i:
                previous = path[i - 1][1].copper.layer
                if previous != p.layer:
                    vertical = abs(depth[previous] - depth[p.layer]) if previous in depth and p.layer in depth else None
                    changes.append(dict(position=pos(self.positions[a]), fromLayer=self.index.board.GetLayerName(previous),
                                        toLayer=layer, lengthMm=vertical))
        end = path[-1][2]
        if len(self.edges[end]) > 1:
            branches.append(dict(position=pos(self.positions[end]), layer=layer, reason="Branch at the destination pad."))
        used = {identity(edge.copper) for _, edge, _ in path}
        for left, right in self.index.contacts(self.net):
            for a, b in ((left, right), (right, left)):
                if a.kind in ("pour", "graphic") and identity(b) in used:
                    _, p, _ = gap(a, b)
                    branches.append(dict(position=pos(p), layer=self.index.board.GetLayerName(a.layer),
                                         reason="Pour or other copper branches off the centreline."))
        detail = dict(planarLengthMm=length, copper=pieces, layerChanges=changes, branches=branches)
        if all(c["lengthMm"] is not None for c in changes):
            detail["lengthMm"] = length + sum(c["lengthMm"] for c in changes)
        return ("unknown", "Branch or ambiguous copper contact on the routed path.", detail, traces) if branches else (
            "passed", "The reviewed pads are connected.", detail, traces)


def cross(a, b):
    return a[0] * b[1] - a[1] * b[0]


def chords(traces):
    for p, a, b in traces:
        for lo, hi in p.trace.chords(a, b):
            x, y = p.trace.point(lo), p.trace.point(hi)
            n = dist(x, y)
            if n:
                d = sub(y, x)
                yield p, lo, hi, x, n, (d[0] / n, d[1] / n)


def spacing(source, mates):
    """Nearest roughly parallel same-layer mate over each projected interval."""
    p, _, _, start, n, direction = source
    spans, cuts = [], {0, 1}
    for q, _, _, other, length, tangent in mates:
        if p.layer != q.layer or abs(dot(direction, tangent)) < cos(radians(5)):
            continue
        offset = sub(start, other)
        at, step = dot(offset, tangent), n * dot(direction, tangent)
        lo, hi = sorted((-at / step, (length - at) / step))
        lo, hi = max(0, lo), min(1, hi)
        if lo >= hi:
            continue
        base, slope = cross(offset, tangent), n * cross(direction, tangent)
        zero = -base / slope if slope else lo
        halves = [(lo, zero), (zero, hi)] if lo < zero < hi else [(lo, hi)]
        for a, b in halves:
            sign = 1 if base + slope * (a + b) / 2 >= 0 else -1
            spans.append((a, b, sign * base - (p.trace.width + q.trace.width) / 2, sign * slope, q))
            cuts.update((a, b))
    for (a, b, x, dx, _), (c, d, y, dy, _) in combinations(spans, 2):
        if dx != dy and max(a, c) < (at := (y - x) / (dx - dy)) < min(b, d):
            cuts.add(at)
    ordered = sorted(cuts)
    for a, b in zip(ordered, ordered[1:]):
        middle = (a + b) / 2
        candidates = [(base + slope * middle, base, slope, q) for lo, hi, base, slope, q in spans if lo <= middle <= hi]
        if candidates:
            _, base, slope, q = min(candidates, key=lambda s: s[0])
            yield a, b, base, slope, q


def within(a, b, base, slope, low, high):
    if not slope:
        return [(a, b)] if low <= base <= high else []
    lo, hi = sorted(((low - base) / slope, (high - base) / slope))
    return [(max(a, lo), min(b, hi))] if max(a, lo) < min(b, hi) else []


def pair_geometry(board, traces, mates, approved):
    mates = list(chords(mates))
    distribution, offending = [], []
    uncoupled = 0
    for source in chords(traces):
        p, lo, hi, _, _, _ = source
        layer = board.GetLayerName(p.layer)
        table = approved[layer]
        covered = []
        for a, b, base, slope, q in spacing(source, mates):
            width = [g for g in table if abs(q.trace.width - g["widthMm"]) <= g.get("toleranceMm", TOL)]
            ends = base + slope * a, base + slope * b
            distribution.append(dict(layer=layer, minimumMm=min(ends), maximumMm=max(ends),
                                     lengthMm=abs(hi - lo) * (b - a) * p.trace.length))
            for g in width:
                target, tol = g["gapMm"], g.get("toleranceMm", TOL)
                covered.extend(within(a, b, base, slope, target - tol, target + tol))
        for a, b in complement(covered):
            length = abs(hi - lo) * (b - a) * p.trace.length
            uncoupled += length
            if table and length > 1e-8:
                x, y = lo + (hi - lo) * a, lo + (hi - lo) * b
                offending.append(p.trace.detail(layer, x, y))
    return distribution, uncoupled, offending
