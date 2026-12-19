"""Measure compiled intent on a saved KiCad board, including its saved zone fills."""

import argparse
from collections import defaultdict
from hashlib import sha256
from itertools import combinations
import json
from pathlib import Path

import pcbnew

from circuit import pcb_source, stackup_layers
from constraints import MM, find as find_constraints, load as load_constraints
from intent_copper import CopperIndex, complement, gap, identity, nearby, pos, uuid, xy
from intent_distance import DistanceChecks
from intent_paths import NetPath, TOL, pad_name, pair_geometry, terminal


def load_intent(path):
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    if not (isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("digest"), str)
            and isinstance(data.get("checks"), list)):
        raise ValueError("expected version 1 compiled intent")
    errors = [d for d in data.get("diagnostics", []) if d["severity"] == "error"]
    if errors:
        raise ValueError("compiled intent has errors: " + "; ".join(d["message"] for d in errors))
    data["intentSha256"] = sha256(raw).hexdigest()
    return data


def row(claim, what, status, reason, details=(), **values):
    return dict(claim=claim["id"], kind=claim["kind"], what=what, priority=claim.get("priority", "moderate"),
                basis="routed", status=status, reason=reason, details=list(details), **values)


def connection(index, net, pads):
    routed = {identity(p) for p in index.by_net[net] if p.kind != "pad"}
    if not pads or not routed:
        return False, list(pads)
    connected = index.component(net, [uuid(pads[0])])
    missing = [p for p in pads if uuid(p) not in connected]
    return bool(connected & routed) and not missing, missing if connected & routed else list(pads)


def separation(index, sources, targets, limit, contact_only=False):
    best, closest, conflicts = float("inf"), None, []
    for items in index.by_layer.values():
        relevant = [p for p in items if p.net in sources or p.net in targets]
        nets = {p.net for p in relevant}
        if len(nets) < 2 or not (nets & sources and nets & targets):
            continue

        def match(a, b):
            return a.net != b.net and ((a.net in sources and b.net in targets) or (b.net in sources and a.net in targets))

        def reach():
            return 0 if contact_only else max(best, limit) * MM

        for a, b in nearby(relevant, reach, match):
            distance, p, q = gap(a, b)
            if contact_only and distance:
                continue
            detail = dict(type="contact" if contact_only else "clearance", distanceMm=distance,
                          layer=index.board.GetLayerName(a.layer), copper=[a.detail(index.board, p), b.detail(index.board, q)])
            if distance < best:
                best, closest = distance, detail
            if contact_only or distance < limit:
                conflicts.append(detail)
    return closest, conflicts


def isolation(index, claim):
    sources = set(claim["nets"])
    targets = set(claim["from"]) if "from" in claim else (
        set(index.by_net) | {net for nets in index.unmeasured.values() for net in nets}) - sources
    limit = claim["distanceMm"]
    what = ", ".join(claim["nets"])
    missing = sorted(n for n in sources | (targets if "from" in claim else set()) if not index.by_net[n])
    closest, conflicts = separation(index, sources, targets, limit)
    values = {"targetMm": limit, **({"measuredMm": closest["distanceMm"]} if closest else {})}
    if conflicts:
        return row(claim, what, "failed", "Saved same-layer copper is closer than the isolation requirement.", conflicts, **values)
    if missing:
        return row(claim, what, "unknown", "No saved copper for " + ", ".join(missing) + ".", **values)
    for layer, unknown in index.unmeasured.items():
        nets = {p.net for p in index.by_layer[layer]} | unknown
        if (unknown & sources and nets & targets) or (unknown & targets and nets & sources):
            return row(claim, what, "unknown", "A copper drawing on " + index.board.GetLayerName(layer)
                       + " could not be measured.", **values)
    if closest is None:
        return row(claim, what, "passed", "There is no opposing copper on the same layer.", **values)
    return row(claim, what, "passed", "Saved same-layer copper meets the separation requirement.", [closest], **values)


def ground_contacts(index, checks):
    grounds = [c for c in checks if c["kind"] == "power" and c["purpose"] == "ground"]
    contacts = defaultdict(list)
    for a, b in combinations(grounds, 2):
        if a.get("domain", a["net"]) == b.get("domain", b["net"]):
            continue
        if a["net"] == b["net"]:
            found = [dict(type="shared-net", net=a["net"], domains=[c.get("domain", c["net"]) for c in (a, b)])]
        else:
            _, found = separation(index, {a["net"]}, {b["net"]}, 0, contact_only=True)
        contacts[a["id"]].extend(found)
        contacts[b["id"]].extend(found)
    return contacts


def power(index, claim, conflicts):
    net = claim["net"]
    ground = claim["purpose"] == "ground"
    pads = index.pads[net]
    expected = [claim["source"]] if "source" in claim else []
    expected += [load["terminal"] for load in claim.get("loads", [])]
    missing_terminal = any(not terminal(index, spec, net) for spec in expected)
    connected, missing = connection(index, net, pads)
    copper = index.by_net[net]
    details = [p.detail(index.board) for p in copper if p.kind == "pour"]
    details.extend(dict(type="unconnected", pad=pad_name(p), position=pos(xy(p.GetPosition())),
                        layers=[index.board.GetLayerName(layer) for layer in index.layers if p.IsOnLayer(layer)]) for p in missing)
    details.extend(conflicts)
    width = claim.get("width", {})
    minimum, preferred = width.get("minimumMm"), width.get("preferredMm")
    tracks = [p for p in copper if p.trace and p.trace.length]
    errors, measured = [], {}
    if minimum is not None:
        exceptions = [(xy(part.GetPosition()), e["radiusMm"], e["minimumMm"])
                      for e in width.get("exceptions", []) if (part := index.parts.get(e["partId"])) is not None]
        for p in tracks:
            trace = p.trace
            if trace.width >= minimum:
                continue
            allowed = [interval for at, radius, floor in exceptions if trace.width >= floor
                       for interval in trace.in_circle(at, radius)]
            layer = index.board.GetLayerName(p.layer)
            uncovered = list(complement(allowed))
            errors.extend(trace.detail(layer, a, b) for a, b in uncovered)
            details.extend({**trace.detail(layer, a, b), "type": "width-exception"}
                           for a, b in complement(uncovered))
        measured = dict(targetMm=minimum)
        if tracks:
            measured["measuredMm"] = min(p.trace.width for p in tracks)
    if preferred is not None and tracks:
        length = sum(p.trace.length for p in tracks)
        reached = sum(p.trace.length for p in tracks if p.trace.width >= preferred)
        details.append(dict(type="preferred-width", targetMm=preferred, lengthMm=length,
                            reachedMm=reached, fraction=reached / length))
        details.extend({**p.detail(index.board), "type": "below-preferred"} for p in tracks if p.trace.width < preferred)
    details.extend({**d, "type": "below-minimum"} for d in errors)
    if conflicts:
        return row(claim, net, "failed", "Distinct ground domains share or touch copper.", details, **measured)
    if errors:
        return row(claim, net, "failed", "Track or arc width falls below the minimum outside an applicable exception.", details, **measured)
    if missing_terminal:
        return row(claim, net, "unknown", "A reviewed terminal is missing or has changed net.", details, **measured)
    if not connected:
        routed = any(p.kind != "pad" for p in copper)
        return row(claim, net, "failed" if ground and routed and missing and minimum is None and preferred is None else "unknown",
                   "Missing connections on this net." if routed and pads else "No routed copper connecting known pads.", details, **measured)
    if minimum is not None or preferred is not None:
        if not tracks:
            return row(claim, net, "unknown", "There are no tracks or arcs to measure. Filled pours are listed separately.", details, **measured)
        if minimum is not None:
            return row(claim, net, "passed", "Track and arc widths meet the minimum, including scoped exceptions.", details, **measured)
        return row(claim, net, "unknown", "Preferred width coverage is reported as a fraction. A minimum width was not specified.", details)
    if ground and "currentA" not in claim and not any("currentA" in load for load in claim.get("loads", [])):
        return row(claim, net, "passed", "The ground net is connected on the saved board.", details)
    return row(claim, net, "unknown", "No reviewed track width was specified.", details)


def swapped(index, paths):
    a, b = paths
    for field, offset in (("from", 0), ("to", -1)):
        if all(terminal(index, p[field], q["nets"][offset]) for p, q in ((a, b), (b, a))):
            return f"Differential polarity is swapped at the {field} terminals."
    for i, (left, right) in enumerate(zip(a.get("through", []), b.get("through", []))):
        if left == right or left not in index.parts or right not in index.parts:
            continue
        def across(p, q, part):
            nets = {pad.GetNetname() for pad in index.parts[part].Pads()}
            return p["nets"][i] in nets and q["nets"][i + 1] in nets and p["nets"][i + 1] not in nets

        if any(across(a, b, x) and across(b, a, y) for x, y in ((left, right), (right, left))):
            return f"Differential polarity is swapped across {index.parts[left].GetReference()} and {index.parts[right].GetReference()}."
    return None


def through_pads(index, id, net):
    part = index.parts.get(id)
    return [] if part is None else [p for p in part.Pads() if p.GetNetname() == net]


def path_measure(index, path, depth):
    segments, traces = [], []
    detail = dict(type="path", name=path["name"], segments=segments)
    if "polarity" in path:
        detail["polarity"] = path["polarity"]
    through = path.get("through", [])
    for i, net in enumerate(path["nets"]):
        start = through_pads(index, through[i - 1], net) if i else terminal(index, path["from"])
        end = through_pads(index, through[i], net) if i < len(through) else terminal(index, path["to"])
        segment = dict(net=net, start=[pad_name(p) for p in start], end=[pad_name(p) for p in end])
        if not start or not end or any(p.GetNetname() != net for p in (*start, *end)):
            status, reason, result, pieces = "failed", "A reviewed path pad is absent or on a different net.", {}, []
        elif (i and len(start) > 1) or (i < len(through) and len(end) > 1):
            status, reason, pieces = "unknown", "Multiple pads on the net at an intermediate part.", []
            result = {"branches": [dict(position=pos(xy(p.GetPosition())), layer=index.board.GetLayerName(p.GetLayer()))
                                   for group in (start, end) if len(group) > 1 for p in group]}
        else:
            status, reason, result, pieces = NetPath(index, net).measure(start, end, depth)
        segments.append({**segment, **result, "status": status, "reason": reason})
        traces.append(pieces)
    detail["status"] = worst(s["status"] for s in segments)
    if detail["status"] == "passed":
        detail["planarLengthMm"] = sum(s["planarLengthMm"] for s in segments)
        if all("lengthMm" in s for s in segments):
            detail["lengthMm"] = sum(s["lengthMm"] for s in segments)
    return detail, traces


def worst(statuses):
    return max(statuses, key=("passed", "unknown", "failed").index)


def has_reference_plane(index, traces, net):
    pours = defaultdict(list)
    for p in index.by_net[net]:
        if p.kind == "pour":
            pours[p.layer].append(p.shape)
    for p in dict.fromkeys(traces):
        i = index.layers.index(p.layer)
        neighbours = [layer for layer in index.layers[max(0, i - 1):i + 2] if layer != p.layer]
        for layer in neighbours:
            uncovered = pcbnew.SHAPE_POLY_SET(p.shape)
            for pour in pours[layer]:
                uncovered.BooleanSubtract(pour)
            if not uncovered.OutlineCount():
                break
        else:
            return False
    return True


def interface(index, claim, depth):
    paths = claim["paths"]
    differential = claim["type"] == "differential"
    swap = swapped(index, paths) if differential else None
    measured = [path_measure(index, p, depth) for p in paths]
    details = [d for d, _ in measured]
    status = worst(d["status"] for d in details)
    if swap or status != "passed":
        reason = swap or next(s["reason"] for d in details for s in d["segments"] if s["status"] == status)
        return row(claim, claim["name"], "failed" if swap else status, reason, details)

    outcomes = []

    def metric(name, status, reason, **data):
        details.append(dict(type=name, status=status, reason=reason, **data))
        outcomes.append((status, reason))

    lengths = [d.get("lengthMm") for d, _ in measured]
    for name, budget in (("length", "maxLengthMm"), ("skew", "maxSkewMm")):
        if budget not in claim:
            continue
        target = claim[budget]
        planar = max(d["planarLengthMm"] for d, _ in measured)
        if name == "length" and None in lengths and planar > target + 1e-9:
            metric(name, "failed", "Planar route length alone exceeds the limit.", measuredMm=planar, targetMm=target)
        elif None in lengths or (name == "skew" and len(lengths) < 2):
            metric(name, "unknown", "Length comparison needs via depths from the saved stackup and, for skew, multiple paths.", targetMm=target)
        else:
            length = max(lengths) - (min(lengths) if name == "skew" else 0)
            exceeded = length > target + 1e-9
            metric(name, "failed" if exceeded else "passed", f"Routed {name} {'exceeds' if exceeded else 'meets'} the limit.",
                   measuredMm=length, targetMm=target)

    table, approved = defaultdict(list), defaultdict(list)
    for g in claim.get("geometry", []):
        table[g["layer"]].append(g)
        if "gapMm" in g:
            approved[g["layer"]].append(g)
    traces = [p for _, segments in measured for items in segments for p, _, _ in items]
    invalid_layers, invalid_widths = [], []
    for p in dict.fromkeys(traces):
        layer = index.board.GetLayerName(p.layer)
        if ("layers" in claim and layer not in claim["layers"]) or (table and layer not in table):
            invalid_layers.append(p.detail(index.board))
        elif table and not any(abs(p.trace.width - g["widthMm"]) <= g.get("toleranceMm", TOL) for g in table[layer]):
            invalid_widths.append(p.detail(index.board))
    if invalid_layers:
        metric("layers", "failed", "A trace uses a layer outside the permitted geometry.", copper=invalid_layers)

    gap_offenders, uncoupled = [], []
    gap_resolved = differential and bool(traces) and all(approved[index.board.GetLayerName(p.layer)] for p in traces)
    if differential:
        for n, (detail, segments) in enumerate(measured):
            distance, spacings = 0, []
            mates = measured[1 - n][1]
            for i, segment in enumerate(segments):
                distribution, length, offending = pair_geometry(index.board, segment,
                                                                mates[i] if i < len(mates) else [], approved)
                spacings.append(dict(net=detail["segments"][i]["net"], intervals=distribution))
                distance += length
                gap_offenders.extend(offending)
            uncoupled.append(distance)
            detail["spacing"] = spacings
            if gap_resolved:
                detail["uncoupledMm"] = distance
    if "maxUncoupledMm" in claim:
        target = claim["maxUncoupledMm"]
        if not gap_resolved:
            metric("uncoupled", "unknown", "Uncoupled length needs approved differential gaps on every routed layer.", targetMm=target)
        else:
            length = max(uncoupled)
            exceeded = length > target + TOL
            metric("uncoupled", "failed" if exceeded else "passed", f"Uncoupled length {'exceeds' if exceeded else 'meets'} the limit.",
                   measuredMm=length, targetMm=target, copper=gap_offenders)

    impedance = claim.get("impedance", {})
    reference = impedance.get("referenceNet")
    if impedance or table:
        caveat = " A matching cross-section does not prove end-to-end signal integrity."
        if not table:
            metric("impedance", "unknown", "Approved track geometry was not supplied." + caveat)
        elif invalid_layers or invalid_widths or sum(d["lengthMm"] for d in gap_offenders) > TOL:
            metric("impedance", "failed", "Routed width, gap or layer differs from the approved geometry." + caveat,
                   copper=invalid_layers + invalid_widths + gap_offenders)
        elif not traces or differential and not gap_resolved or impedance and (
                (impedance["mode"] == "differential") != differential):
            metric("impedance", "unknown", "The approved geometry does not cover a measurable cross-section for this interface." + caveat)
        elif reference and not has_reference_plane(index, traces, reference):
            metric("impedance", "unknown", f"Could not confirm a filled {reference} reference plane on an adjacent layer under every routed track." + caveat)
        else:
            metric("impedance", "passed", "Routed track geometry matches the approved cross-section." + caveat)
    if not outcomes:
        return row(claim, claim["name"], "passed", "Every reviewed path is connected and measurable.", details)
    status = worst(s for s, _ in outcomes)
    reason = " ".join(r for s, r in outcomes if s == status)
    metrics = [d for d in details if "targetMm" in d and d["status"] == status]
    values = {k: metrics[0][k] for k in ("measuredMm", "targetMm") if k in metrics[0]} if len(metrics) == 1 else {}
    return row(claim, claim["name"], status, reason, details, **values)


def depths(index, stackup):
    at, previous_end, result = 0, None, {}
    for layer in stackup_layers(stackup or [], set()):
        if layer["kind"] in ("copper", "dielectric"):
            if "thickness" not in layer:
                return {}
            thickness = layer["thickness"]
            if layer["kind"] == "copper":
                if previous_end is not None and at <= previous_end:
                    return {}
                result[index.board.GetLayerID(layer["name"])] = at + thickness / 2
                previous_end = at + thickness
            at += thickness
    return result if set(index.layers) == result.keys() else {}


def check(board, intent, stackup=None, constraints=None):
    checks = intent["checks"]
    if any(c["kind"] != "access" for c in checks):
        index = CopperIndex(board)
        contacts, depth = ground_contacts(index, checks), depths(index, stackup)
        distance = DistanceChecks(index, depth, checks)
    if any(c["kind"] == "access" for c in checks):
        from access import AccessCheck
        access = AccessCheck(board, intent, constraints or {})
    results = []
    for claim in checks:
        kind = claim["kind"]
        if kind in ("decoupling", "relationship"):
            what, status, reason, details, values = distance.measure(claim)
            results.append(row(claim, what, status, reason, details, **values))
        elif kind == "power":
            results.append(power(index, claim, contacts[claim["id"]]))
        elif kind == "interface":
            results.append(interface(index, claim, depth))
        elif kind == "isolation":
            results.append(isolation(index, claim))
        elif kind == "access":
            what, status, reason, values = access.measure(claim)
            results.append(row(claim, what, status, reason, **values))
    return results


def report(path, intent, board=None, constraints=None):
    digest, _, _, stackup = pcb_source(path)
    if board is None:
        board = pcbnew.LoadBoard(str(path))
        if sha256(Path(path).read_bytes()).hexdigest() != digest:
            raise ValueError("the board changed while it was being loaded")
    if board is None:
        raise ValueError(f"could not load {path}")
    if constraints is None:
        rules = find_constraints(path)
        constraints = load_constraints(rules) if rules else {}
    result = dict(board=digest, intent=intent["digest"], rows=check(board, intent, stackup, constraints))
    if "intentSha256" in intent:
        result["intentSha256"] = intent["intentSha256"]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path)
    parser.add_argument("intent", type=Path)
    parser.add_argument("--constraints", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    try:
        rules = args.constraints or find_constraints(args.board)
        if args.out and any(args.out.resolve() == source.resolve() or args.out.exists() and source.exists()
                            and args.out.samefile(source) for source in (args.board, args.intent, rules) if source):
            raise ValueError("output would overwrite an input")
        data = report(args.board, load_intent(args.intent), constraints=load_constraints(rules) if rules else {})
        output = json.dumps(data, ensure_ascii=True, allow_nan=False)
        if args.out:
            args.out.write_text(output + "\n", encoding="utf-8")
        else:
            print(output)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
