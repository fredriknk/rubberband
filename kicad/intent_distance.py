"""Pad spacing and local copper connections on the saved board."""

from math import dist

import pcbnew

from areas import corners, polygon
from export import local, pose
from ground import is_ground
from intent_copper import gap, identity, pos, uuid, xy
from intent_paths import NetPath, terminal


def judge(measured, claim):
    target = claim.get("targetMm")
    sign = -1 if claim.get("relation") == "apart" else 1
    fallback = 3 if claim["kind"] == "decoupling" else 2
    tolerance = claim.get("toleranceMm", 1.5)
    over = max(0, sign * (measured - (fallback if target is None else target)) / tolerance)
    if target is None:
        return "unknown", "No target distance given.", over
    if sign * measured <= sign * target + 0.01:
        return "passed", "Saved distance meets the target.", over
    return "failed", "Saved distance misses the target.", over


def body_shape(part):
    _, body, _, _ = local(pcbnew.FOOTPRINT(part), 0)
    return polygon(corners(body, pose(part))) if body else None


def body_gap(a, b):
    a, b = body_shape(a), body_shape(b)
    if a is None or b is None:
        return None
    if a.Collide(b):
        return 0
    p, q = pcbnew.VECTOR2I(), pcbnew.VECTOR2I()
    return dist(xy(p), xy(q)) if a.NearestPoints(b, p, q) else None


class DistanceChecks:
    def __init__(self, index, depth, checks):
        self.index, self.depth = index, depth
        self.paths = {}
        self.grounds = {c["net"] for c in checks if c["kind"] == "power" and c["purpose"] == "ground"}

    def pad_detail(self, p):
        return dict(type="pad", part=p.GetParentFootprint().GetReference(), pad=p.GetNumber(),
                    item=uuid(p), net=p.GetNetname(), position=pos(xy(p.GetPosition())))

    def ground(self, cap, claim):
        index = self.index
        pads = {uuid(p): p for spec in claim.get("groundPads", []) for p in terminal(index, spec)}
        if cap is not None:
            for p in cap.Pads():
                net = p.GetNetname()
                if is_ground(net) or net in self.grounds:
                    pads[uuid(p)] = p
        report = dict(type="return-loop", reason="The return loop is not judged.", pads=[])
        for uid, pad in pads.items():
            net, at = pad.GetNetname(), xy(pad.GetPosition())
            connected = index.component(net, [uid])
            nearest = [(dist(at, xy(p.item.GetPosition())), p.detail(index.board), identity(p) in connected)
                       for p in index.by_net[net] if p.kind == "via"]
            for left, right in index.contacts(net):
                pour, other = (left, right) if left.kind == "pour" else (right, left)
                if pour.kind != "pour" or pour not in connected or other.kind == "pour":
                    continue
                _, p, _ = gap(pour, other)
                distance = 0 if identity(other) == uid else dist(at, p)
                nearest.append((distance, pour.detail(index.board, p), True))
            detail = self.pad_detail(pad)
            if nearest:
                distance, copper, joined = min(nearest, key=lambda candidate: candidate[0])
                detail["nearestGround"] = dict(distanceMm=distance, connected=joined, copper=copper)
            else:
                detail["reason"] = "No ground via or saved pour contact found."
            report["pads"].append(detail)
        if not pads:
            report["reason"] += " No ground pad was identified."
        return report

    def connection(self, a, b):
        index = self.index
        net = a.GetNetname()
        connected = net and b.GetNetname() == net and uuid(b) in index.component(net, [uuid(a)])
        if not connected:
            return dict(type="path", status="failed", reason="The reviewed pads are disconnected.")
        if net not in self.paths:
            self.paths[net] = NetPath(index, net)
        _, reason, detail, tracks = self.paths[net].measure([a], [b], self.depth)
        if tracks:
            vias = {p["item"]: p for p in detail["copper"] if p["type"] == "via"}
            return dict(type="path", link="track", net=net, reason=reason, vias=list(vias.values()), **detail)
        pour = uuid(b) not in index.component(net, [uuid(a)], exclude="pour")
        return dict(type="path", link="pour" if pour else "copper", net=net,
                    reason="The reviewed pads are joined by a pour." if pour else "The reviewed pads are joined by copper.")

    def measure(self, claim):
        index = self.index
        owner = claim["kind"] == "decoupling"
        connects = owner or claim["relation"] == "near"
        specs = (claim["capacitor"], claim["target"]) if owner else (claim["a"], claim["b"])
        parts = [index.parts.get(t["partId"]) for t in specs]
        names = [(p.GetReference() if p is not None else t["partId"]) + ("." + t["pad"] if "pad" in t else "")
                 for p, t in zip(parts, specs)]
        what = (" to " if owner else " away from " if claim["relation"] == "apart" else " near ").join(names)
        net = claim.get("net")
        ends = [terminal(index, t, net) if "pad" in t else [] for t in specs]
        details = [self.ground(parts[0], claim)] if owner else []
        values = {k: claim[k] for k in ("targetMm",) if k in claim}
        if any(p is None or ("pad" in t and not pads) for p, t, pads in zip(parts, specs, ends)):
            details.extend(self.pad_detail(p) for pads in ends for p in pads)
            return what, "unknown", "A reviewed endpoint is missing or has changed net.", details, values
        if all(ends):
            measured, a, b = min(((dist(xy(a.GetPosition()), xy(b.GetPosition())), a, b)
                                  for a in ends[0] for b in ends[1]), key=lambda pair: pair[0])
            path = self.connection(a, b) if connects else None
            details += [self.pad_detail(a), self.pad_detail(b)]
            if path is not None:
                details.append(path)
        else:
            measured, path = body_gap(*parts), None
            details.extend(dict(type="footprint", part=p.GetReference(), position=pos(xy(p.GetPosition()))) for p in parts)
            if measured is None:
                return what, "unknown", "A reviewed footprint has no measurable body.", details, values
        status, reason, over = judge(measured, claim)
        values["measuredMm"] = measured
        details.append(dict(type="distance", overTolerance=over, toleranceMm=claim.get("toleranceMm", 1.5), **values))
        if path is not None and path.get("status") == "failed":
            status, reason = "failed", reason + " " + path["reason"]
        elif connects and path is None and status == "passed":
            status, reason = "unknown", reason + " A copper connection needs two specified pads."
        elif path is not None and path["link"] != "track":
            reason += " " + path["reason"]
        if owner:
            reason += " The return loop is not judged."
        return what, status, reason, details, values
