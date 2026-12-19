"""Saved copper shapes and track centrelines for routed intent checks."""

from collections import defaultdict
from dataclasses import dataclass
from math import acos, atan2, ceil, cos, dist, pi, sin, sqrt, tau

import pcbnew

from check import pad_polygon
from constraints import MM


def xy(v):
    return v.x / MM, v.y / MM


def vector(p):
    return pcbnew.VECTOR2I(*(round(v * MM) for v in p))


def pos(p):
    return dict(x=p[0], y=p[1])


def sub(a, b):
    return a[0] - b[0], a[1] - b[1]


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1]


def lerp(a, b, t):
    return a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t


def uuid(item):
    return item.m_Uuid.AsString()


def complement(spans):
    end = 0
    for a, b in sorted(spans):
        if a > end + 1e-9:
            yield end, a
        end = max(end, b)
    if end < 1 - 1e-9:
        yield end, 1


class Trace:
    def __init__(self, item):
        self.item = item
        self.a, self.b = xy(item.GetStart()), xy(item.GetEnd())
        self.length = item.GetLength() / MM
        self.width = item.GetWidth() / MM
        self.center = None
        if isinstance(item, pcbnew.PCB_ARC) and item.GetRadius() > 0 and item.GetAngle().AsRadians():
            self.center = xy(item.GetCenter())
            self.radius = item.GetRadius() / MM
            self.start = self.angle(self.a)
            self.sweep = item.GetAngle().AsRadians()

    def angle(self, p):
        x, y = sub(p, self.center)
        return atan2(y, x)

    def point(self, t):
        if t == 0 or t == 1:
            return self.a if t == 0 else self.b
        if self.center is None:
            return lerp(self.a, self.b, t)
        angle = self.start + t * self.sweep
        return self.center[0] + self.radius * cos(angle), self.center[1] + self.radius * sin(angle)

    def project(self, p):
        if self.center is None:
            direction = sub(self.b, self.a)
            return max(0, min(1, dot(sub(p, self.a), direction) / dot(direction, direction))) if self.length else 0
        t = ((self.angle(p) - self.start) * (1 if self.sweep > 0 else -1)) % tau / abs(self.sweep)
        if t <= 1:
            return t
        return float(dist(p, self.b) < dist(p, self.a))

    def in_circle(self, center, radius):
        if self.center is None:
            direction = sub(self.b, self.a)
            closest = dot(sub(center, self.a), direction) / self.length**2
            h2 = radius**2 - dist(center, self.point(closest))**2
            if h2 > 0:
                span = sqrt(h2) / self.length
                a, b = max(0, closest - span), min(1, closest + span)
                if a < b:
                    yield a, b
            return
        d = dist(self.center, center)
        if d + self.radius <= radius:
            yield 0, 1
        elif d and abs(d - self.radius) < radius:
            half = acos(max(-1, min(1, (d*d + self.radius**2 - radius**2) / (2*d*self.radius))))
            mid = (self.angle(center) - self.start) * (1 if self.sweep > 0 else -1) % tau
            sweep = abs(self.sweep)
            for offset in (-tau, 0, tau):
                a, b = max(0, (mid + offset - half) / sweep), min(1, (mid + offset + half) / sweep)
                if a < b:
                    yield a, b

    def chords(self, a, b):
        count = 1
        if self.center is not None:
            # Bound arc sagitta to 1 µm and tangent error to 1.5 degrees.
            step = min(pi / 60, 2 * acos(max(-1, 1 - 0.001 / self.radius)))
            count = max(1, ceil(abs(self.sweep * (b - a)) / step))
        for k in range(count):
            yield a + (b - a) * k / count, a + (b - a) * (k + 1) / count

    def detail(self, layer, a=0, b=1):
        return dict(type="arc" if self.center is not None else "track", item=uuid(self.item), layer=layer,
                    position=pos(self.point((a + b) / 2)), start=pos(self.point(a)), end=pos(self.point(b)),
                    widthMm=self.width, lengthMm=self.length * abs(b - a))


@dataclass(eq=False)
class Copper:
    item: object
    net: str
    layer: int
    kind: str
    shape: object
    effective: object
    box: object
    trace: Trace | None

    def detail(self, board, p=None):
        layer = board.GetLayerName(self.layer)
        if self.trace:
            return {**self.trace.detail(layer), **({"position": pos(p)} if p is not None else {})}
        detail = dict(type=self.kind, item=uuid(self.item), net=self.net, layer=layer)
        if p is not None or self.kind in ("pad", "via"):
            detail["position"] = pos(p if p is not None else xy(self.item.GetPosition()))
        if self.kind == "pad":
            detail.update(part=self.item.GetParentFootprint().GetReference(), pad=self.item.GetNumber())
        if self.kind in ("pour", "teardrop"):
            detail["areaMm2"] = self.shape.Area() / MM**2
        return detail


def nearby(items, reach, match):
    ordered = sorted(items, key=lambda p: p.box.GetLeft())
    for i, a in enumerate(ordered):
        for j in range(i + 1, len(ordered)):
            b = ordered[j]
            dx = b.box.GetLeft() - a.box.GetRight()
            if dx > reach():
                break
            dy = max(a.box.GetTop() - b.box.GetBottom(), b.box.GetTop() - a.box.GetBottom())
            if dy <= reach() and match(a, b):
                yield a, b


def gap(a, b):
    """Minimum gap and witness points, using KiCad's polygon edges and holes."""
    p, q = pcbnew.VECTOR2I(), pcbnew.VECTOR2I()
    if a.effective.Collide(b.effective, 0, None, p):
        return 0, xy(p), xy(p)
    if not a.effective.NearestPoints(b.effective, p, q):
        a.shape.NearestPoints(b.shape, p, q)
    return dist(xy(p), xy(q)), xy(p), xy(q)


class CopperIndex:
    def __init__(self, board):
        self.board = board
        self.layers = list(board.GetEnabledLayers().CuStack())
        self.by_layer, self.by_net = defaultdict(list), defaultdict(list)
        self.unmeasured = defaultdict(set)
        self.parts = {uuid(f): f for f in board.GetFootprints()}
        self.pads = defaultdict(list)
        self._contacts = {}
        for item in board.GetTracks():
            via = isinstance(item, pcbnew.PCB_VIA)
            trace = None if via else Trace(item)
            for layer in item.GetLayerSet().CuStack():
                if layer in self.layers:
                    self.add(item, layer, "via" if via else "track", trace)
        for item in board.GetPads():
            if item.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
                for layer in self.layers:
                    if item.IsOnLayer(layer):
                        self.add(item, layer, "pad")
                if item.IsOnCopperLayer() and item.GetNetname():
                    self.pads[str(item.GetNetname())].append(item)
        for owner in (board, *self.parts.values()):
            for item in owner.Zones():
                if not item.GetIsRuleArea() and item.IsFilled():
                    for layer in self.layers:
                        if item.HasFilledPolysForLayer(layer):
                            shape = item.GetFilledPolysList(layer)
                            for i in range(shape.OutlineCount()):
                                self.add(item, layer, "teardrop" if item.IsTeardropArea() else "pour",
                                         polygon=shape.Subset(i, i + 1))
        drawings = list(board.GetDrawings())
        for fp in self.parts.values():
            drawings.extend(fp.GraphicalItems())
            drawings.extend(g for g in fp.GetFields() if g.IsVisible())
        for item in drawings:
            if isinstance(item, pcbnew.PCB_REFERENCE_IMAGE):
                continue
            for layer in self.layers:
                if not item.IsOnLayer(layer):
                    continue
                try:
                    if self.add(item, layer, "graphic"):
                        continue
                except (AttributeError, NotImplementedError, RuntimeError, TypeError):
                    pass
                net = str(item.GetNetname()) if hasattr(item, "GetNetname") else ""
                self.unmeasured[layer].add(net)

    def add(self, item, layer, kind, trace=None, polygon=None):
        effective = None
        if polygon is None:
            if kind == "pad":
                polygon = pad_polygon(item, layer)
                if item.HasHole():
                    hole = pcbnew.SHAPE_POLY_SET()
                    item.TransformHoleToPolygon(hole, 0, 1000, pcbnew.ERROR_INSIDE)
                    polygon.BooleanSubtract(hole)
                else:
                    effective = item.GetEffectiveShape(layer)
            else:
                polygon = pcbnew.SHAPE_POLY_SET()
                item.TransformShapeToPolygon(polygon, layer, 0, 100, pcbnew.ERROR_INSIDE)
                if kind == "via" and item.GetDrillValue() > 0:
                    hole = pcbnew.SHAPE_POLY_SET()
                    item.GetEffectiveHoleShape().TransformToPolygon(hole, 100, pcbnew.ERROR_INSIDE)
                    polygon.BooleanSubtract(hole)
                elif trace:
                    effective = item.GetEffectiveShape(layer)
        if polygon.OutlineCount():
            net = str(item.GetNetname()) if hasattr(item, "GetNetname") else ""
            effective = effective if effective is not None else polygon
            copper = Copper(item, net, layer, kind, polygon, effective, effective.BBox(), trace)
            self.by_layer[layer].append(copper)
            self.by_net[net].append(copper)
            return True
        return False

    def contacts(self, net):
        if net not in self._contacts:
            layers = defaultdict(list)
            for p in self.by_net[net]:
                layers[p.layer].append(p)
            self._contacts[net] = [(a, b) for items in layers.values()
                                   for a, b in nearby(items, lambda: 0, lambda a, b: True)
                                   if a.effective.Collide(b.effective)]
        return self._contacts[net]

    def component(self, net, starts, exclude=None):
        links = defaultdict(set)
        for a, b in self.contacts(net):
            if exclude in (a.kind, b.kind):
                continue
            links[identity(a)].add(identity(b))
            links[identity(b)].add(identity(a))
        seen = set(starts)
        pending = list(starts)
        while pending:
            for other in links[pending.pop()] - seen:
                seen.add(other)
                pending.append(other)
        return seen


def identity(copper):
    return copper if copper.kind in ("pour", "teardrop", "graphic") else uuid(copper.item)
