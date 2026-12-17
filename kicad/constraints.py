"""Read and check Rubberband project constraints using KiCad's Python."""

import argparse
from itertools import combinations, product
import json
from math import atan2, cos, degrees, dist, isfinite, radians, remainder, sin
from pathlib import Path
import re

import pcbnew

MM = 1_000_000
TOL = 0.01
SIDES = {"left": (-1, 0), "right": (1, 0), "top": (0, -1), "bottom": (0, 1)}
OPPOSITE = dict(zip(SIDES, ("right", "left", "bottom", "top")))
BEGIN = "# BEGIN Rubberband isolation"
END = "# END Rubberband isolation"


def one_of(*values):
    return lambda key, value: require(key, value in values, f"expected one of {values}")


def require(key, ok, message):
    if not ok:
        raise ValueError(f"{key}: {message}")


def string(key, value):
    require(key, isinstance(value, str) and bool(value.strip()), "expected a nonempty string")


def boolean(key, value):
    require(key, isinstance(value, bool), "expected a boolean")


def number(key, value):
    require(key, type(value) in (int, float) and abs(value) <= 1.7976931348623157e308
            and isfinite(value), "expected a finite number")


def distance(key, value):
    number(key, value)
    require(key, value >= 0, "expected a nonnegative distance")


def either(first, second):
    def validate(key, value):
        (second if isinstance(value, list) else first)(key, value)
    return validate


def array(item, minimum=0, maximum=None):
    def validate(key, value):
        require(key, isinstance(value, list), "expected an array")
        require(key, len(value) >= minimum and (maximum is None or len(value) <= maximum),
                f"expected {minimum}" + (" or more entries" if maximum is None else " entries"))
        for i, entry in enumerate(value):
            item(f"{key}[{i}]", entry)
    return validate


def mapping(item):
    def validate(key, value):
        require(key, isinstance(value, dict), "expected an object")
        for name, entry in value.items():
            string(key, name)
            item(f"{key}.{name}", entry)
    return validate


def record(required, **optional):
    def validate(key, value):
        require(key, isinstance(value, dict), "expected an object")
        fields = {**required, **optional}
        for name, entry in value.items():
            field = f"{key}.{name}" if key else name
            require(field, name in fields, "unknown key")
            fields[name](field, entry)
        for name in required:
            require(f"{key}.{name}", name in value, "required key")
    return validate


def box(key, value, **options):
    record(dict.fromkeys(("x0", "y0", "x1", "y1"), number), **options)(key, value)
    for axis in ("x", "y"):
        require(f"{key}.{axis}1", value[f"{axis}1"] > value[f"{axis}0"], f"must exceed {axis}0")


def keepout(key, value):
    box(key, value, name=string, side=one_of("F", "B", "both"),
        points=array(record({"x": number, "y": number}), 3), **{"except": array(string)})


REFS = array(string, 1)
PAIR = array(string, 2, 2)
ANGLES = array(number, 1)
SIDE = one_of(*SIDES)
RELATION = record({"a": string, "b": either(string, REFS), "distance": distance})
SCHEMA = record(
    {}, fixed=array(string), edges=mapping(either(SIDE, array(SIDE, 1))),
    oppositeEdges=array(PAIR), orientation=mapping(ANGLES), regions=mapping(box), keepouts=array(keepout),
    keepoutOwners=mapping(lambda key, value: None if value is None else string(key, value)),
    isolation=array(record({"nets": REFS, "distance": distance}, name=string, **{"from": REFS})),
    lockedGroups=array(array(string, 2)),
    groups=array(record({"parts": REFS}, name=string, compact=boolean)), align=array(array(string, 2)),
    near=array(RELATION), apart=array(RELATION),
    symmetric=array(record({"pairs": array(PAIR, 1), "around": string})),
    prefer=mapping(ANGLES), roles=mapping(string), antennaMargin=distance, preserveZones=boolean, groundNets=array(string),
)


def load(path):
    data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    SCHEMA("", data)
    return data


def find(board_path):
    path = Path(board_path).with_suffix(".rubberband.json")
    return path if path.is_file() else None


def matches(pattern, value):
    return re.fullmatch(".*".join(map(re.escape, pattern.casefold().split("*"))),
                        value.casefold(), re.DOTALL) is not None


def select(patterns, names):
    return [name for name in names if any(matches(pattern, name) for pattern in patterns)]


def nets(board):
    return {str(name) for name in board.GetNetsByName().keys() if str(name)}


def validate_matches(data, board, refs=None):
    """Resolve patterns against the source board before placement."""
    if refs is None:
        refs = [f.GetReference() for f in board.GetFootprints()]
    net_names = nets(board)
    ref_fields = {key: list(data.get(key, {})) for key in ("edges", "orientation", "regions", "prefer", "roles")}
    ref_fields["fixed"] = data.get("fixed", [])
    for key in ("oppositeEdges", "lockedGroups", "align"):
        for i, group in enumerate(data.get(key, [])):
            ref_fields[f"{key}[{i}]"] = group
    for i, group in enumerate(data.get("groups", [])):
        ref_fields[f"groups[{i}].parts"] = group["parts"]
    for key in ("near", "apart"):
        for i, rule in enumerate(data.get(key, [])):
            ref_fields[f"{key}[{i}].a"] = [rule["a"]]
            ref_fields[f"{key}[{i}].b"] = [rule["b"]] if isinstance(rule["b"], str) else rule["b"]
    for i, rule in enumerate(data.get("symmetric", [])):
        ref_fields[f"symmetric[{i}].around"] = [rule["around"]]
        for j, pair in enumerate(rule["pairs"]):
            ref_fields[f"symmetric[{i}].pairs[{j}]"] = pair
    for i, area in enumerate(data.get("keepouts", [])):
        ref_fields[f"keepouts[{i}].except"] = area.get("except", [])
    zone_keys = {key for z in board.Zones() if z.GetIsRuleArea()
                 for key in (z.GetZoneName(), z.m_Uuid.AsString())}
    for key, owner in data.get("keepoutOwners", {}).items():
        field = f"keepoutOwners.{key}"
        require(field, key in zone_keys, "no rule area with this name or UUID")
        if owner is not None:
            require(field, len(select([owner], refs)) == 1, f"{owner!r} must match one part")
    net_fields = {"groundNets": data.get("groundNets", [])}
    for i, rule in enumerate(data.get("isolation", [])):
        for key in ("nets", "from"):
            net_fields[f"isolation[{i}].{key}"] = rule.get(key, [])
    for fields, names, kind in ((ref_fields, refs, "part"), (net_fields, net_names, "net")):
        for key, patterns in fields.items():
            for pattern in patterns:
                require(key, bool(select([pattern], names)), f"{pattern!r} matches no {kind}")


def write_rules(constraints, board, dru_path):
    """Replace the generated block at the end, where KiCad checks it first."""
    path = Path(dru_path)
    old = path.read_bytes().decode("utf-8") if path.exists() else ""
    base = re.sub(rf"^{re.escape(BEGIN)}[ \t]*\r?\n.*?^{re.escape(END)}[ \t]*(?:\r?\n|$)",
                  "", old, flags=re.M | re.S)
    names = sorted(nets(board))
    rules = []

    def literal(name):
        return "'" + name.replace("\\", "\\\\").replace("'", "\\'") + "'"

    def net_test(obj, field):
        if field is None:
            return f"{obj}.Net > 0"
        tests = []
        for name in field:
            match = f"{obj}.NetName == {literal(name)}"
            if "*" in name or "?" in name:
                # KiCad expands wildcards in NetName literals, even after our patterns are resolved.
                glob = re.compile(re.escape(name.casefold()).replace(r"\*", ".*").replace(r"\?", "."), re.S)
                excluded = [n for n in names if n not in field and glob.fullmatch(n.casefold())]
                if any("*" in n or "?" in n for n in excluded):
                    code = board.GetNetsByName()[name].GetNetCode()
                    match = f"({match} && {obj}.Net == {code})"
                elif excluded:
                    match = "(" + " && ".join([match] + [f"{obj}.NetName != {literal(n)}" for n in excluded]) + ")"
            tests.append(match)
        return "(" + " || ".join(tests) + ")"

    # Overlapping constraints must retain the greatest minimum.
    for i, rule in sorted(enumerate(constraints.get("isolation", [])), key=lambda pair: pair[1]["distance"]):
        fields = {}
        for key in ("nets", "from"):
            if key in rule:
                for pattern in rule[key]:
                    require(f"isolation[{i}].{key}", bool(select([pattern], names)), f"{pattern!r} matches no net")
                fields[key] = select(rule[key], names)

        pairs = [f"({net_test(a, fields['nets'])} && {net_test(b, fields.get('from'))})"
                 for a, b in (("A", "B"), ("B", "A"))]
        condition = ("(" + " || ".join(pairs) + ") && A.Net != B.Net"
                     " && (A.Type != 'Pad' || B.Type != 'Pad' || A.Parent != B.Parent)")
        name = json.dumps(f"Rubberband isolation {rule.get('name', i + 1)}", ensure_ascii=False)
        expression = json.dumps(condition, ensure_ascii=False)
        mm = format(rule["distance"], ".15f").rstrip("0").rstrip(".") or "0"
        rules.append(f"(rule {name}\n  (condition {expression})\n  (constraint clearance (min {mm}mm)))\n")
    if rules:
        if not re.search(r"(?m)^[ \t]*\(version\s+\d+\s*\)", base):
            base = "(version 1)\n" + base
        if not base.endswith("\n"):
            base += "\n"
        base += BEGIN + "\n" + "".join(rules) + END + "\n"
    if base != old:
        path.write_bytes(base.encode("utf-8"))


def point(v):
    return v.x / MM, v.y / MM


def angle_error(a, b):
    return abs(remainder(a - b, 360))


def relative(position, origin, angle):
    x, y = (a - b for a, b in zip(position, origin))
    a = radians(angle)
    return x * cos(a) - y * sin(a), x * sin(a) + y * cos(a)


def rotation(f):
    return f.GetOrientationDegrees()


def position(f):
    return point(f.GetPosition())


def same_outline(a, b):
    def rings(shape):
        for i in range(shape.OutlineCount()):
            yield shape.COutline(i)
            for j in range(shape.HoleCount(i)):
                yield shape.CHole(i, j)

    def coordinates(ring):
        return [point(ring.CPoint(i)) for i in range(ring.PointCount())]

    def same_ring(p, q):
        return len(p) == len(q) and any(
            all(dist(v, q[(start + direction * i) % len(q)]) <= TOL for i, v in enumerate(p))
            for start, w in enumerate(q) if dist(p[0], w) <= TOL for direction in (1, -1)
        )

    remaining = list(map(coordinates, rings(b)))
    for ring in rings(a):
        p = coordinates(ring)
        for i, q in enumerate(remaining):
            if same_ring(p, q):
                remaining.pop(i)
                break
        else:
            return False
    return not remaining


def isolation_errors(board, rules):
    from check import boundary_segments, pad_polygon

    names = nets(board)
    limits = {}
    for rule in rules:
        sources = select(rule["nets"], names)
        targets = select(rule["from"], names) if "from" in rule else names
        for a, b in product(sources, targets):
            if a != b:
                pair = tuple(sorted((a, b)))
                limits[pair] = max(rule["distance"], limits.get(pair, 0))
    if not limits:
        return
    max_gap = max(limits.values()) * MM
    relevant = {name for pair in limits for name in pair}
    for layer in board.GetEnabledLayers().CuStack():
        pads = []
        for part, f in enumerate(board.GetFootprints()):
            for pad in f.Pads():
                net = pad.GetNetname()
                if net not in relevant or not pad.IsOnLayer(layer) or pad.GetAttribute() == pcbnew.PAD_ATTRIB_NPTH:
                    continue
                shape = pad_polygon(pad, layer)
                if shape.OutlineCount():
                    pads.append((part, f.GetReference(), pad.GetNumber(), net, shape, shape.BBox()))
        pads.sort(key=lambda p: p[5].GetLeft())
        for i, (part, ref, pad, net, shape, box) in enumerate(pads):
            for j in range(i + 1, len(pads)):
                other_part, other, other_pad, other_net, other_shape, other_box = pads[j]
                dx = other_box.GetLeft() - box.GetRight()
                if dx >= max_gap:
                    break
                limit = limits.get(tuple(sorted((net, other_net))), 0)
                gap = (limit - TOL) * MM
                dy = max(other_box.GetTop() - box.GetBottom(), box.GetTop() - other_box.GetBottom())
                if part == other_part or gap <= 0 or max(dx, dy) >= gap:
                    continue
                distance2 = (0 if shape.Collide(other_shape) else
                             min(shape.SquaredDistanceToSeg(edge) for edge in boundary_segments(other_shape)))
                if distance2**0.5 < gap:
                    yield [ref, other], (f"{pad} ({net}) to {other_pad} ({other_net}) on "
                                         f"{board.GetLayerName(layer)}: {distance2**0.5 / MM:.3f} mm, need {limit:g} mm")


def check(board, reference, constraints, intent=None):
    """Check placement against a source board without moving either board's items."""
    from areas import area_name, bans_parts, bounds, classify_areas, corners, overlaps, polygon
    from export import board_keepouts, copper_keepouts, local
    from antenna import findings

    data = constraints or {}
    validate_matches(data, reference)
    current = {f.GetReference(): f for f in board.GetFootprints()}
    original = {f.GetReference(): f for f in reference.GetFootprints()}
    errors = []

    def fail(rule, refs, detail):
        errors.append(dict(rule=rule, parts=list(refs), detail=detail))

    def geometry(f, source):
        clearance = source.GetDesignSettings().m_CopperEdgeClearance / MM
        _, body, _, connector = local(pcbnew.FOOTPRINT(f), clearance)
        x, y = position(f)
        return body, connector, dict(x=x, y=y, rot=rotation(f))

    def matching(patterns):
        return select(patterns, original)

    def present(rule, refs):
        missing = [ref for ref in refs if ref not in current]
        if missing:
            fail(rule, missing, "part missing from board")
        return not missing

    for ref in matching(data.get("fixed", [])):
        if not present("fixed", [ref]):
            continue
        f, old = current[ref], original[ref]
        if dist(position(f), position(old)) > TOL or angle_error(rotation(f), rotation(old)) > TOL:
            fail("fixed", [ref], "position or rotation changed")

    for pattern, angles in data.get("orientation", {}).items():
        for ref in matching([pattern]):
            if present("orientation", [ref]) and all(angle_error(rotation(current[ref]), a) > TOL for a in angles):
                fail("orientation", [ref], f"rotation {rotation(current[ref]):g}° is outside {angles}")

    for patterns in data.get("lockedGroups", []):
        refs = matching(patterns)
        if not present("lockedGroups", refs):
            continue
        for a, b in combinations(refs, 2):
            f, g, old_f, old_g = current[a], current[b], original[a], original[b]
            offset = relative(position(g), position(f), rotation(f))
            old_offset = relative(position(old_g), position(old_f), rotation(old_f))
            if (dist(offset, old_offset) > TOL
                    or angle_error(rotation(g) - rotation(f), rotation(old_g) - rotation(old_f)) > TOL
                    or f.IsFlipped() != old_f.IsFlipped() or g.IsFlipped() != old_g.IsFlipped()):
                fail("lockedGroups", [a, b], "relative position, rotation or board side changed")

    owned, unowned, _ = classify_areas(reference, data)
    override_keys = data.get("keepoutOwners", {})
    frozen = [(None, z) for z in unowned if any(k in override_keys for k in (z.GetZoneName(), z.m_Uuid.AsString()))]
    if owned or frozen:
        actual_zones = {z.m_Uuid.AsString(): z for z in board.Zones() if z.GetIsRuleArea()}
        for owner, zone in owned + frozen:
            ref = owner.GetReference() if owner else None
            refs = [ref] if ref else []
            if not present("keepoutOwners", refs):
                continue
            expected = pcbnew.SHAPE_POLY_SET(zone.Outline())
            if ref:
                f = current[ref]
                p, q = owner.GetPosition(), f.GetPosition()
                expected.Move(q - p)
                expected.Rotate(pcbnew.EDA_ANGLE(rotation(f) - rotation(owner), pcbnew.DEGREES_T), q)
            z = actual_zones.get(zone.m_Uuid.AsString())
            if z is None or not same_outline(expected, z.Outline()):
                fail("keepoutOwners", refs, f"area {area_name(zone)!r} should " + ("follow its owner" if ref else "stay in place"))

    board_areas = copper_keepouts(reference)
    if any(bans_parts(z) for z in unowned):
        parts, poses = [], []
        for ref, f in original.items():
            body, _, at = geometry(f, reference)
            if body:
                parts.append(dict(ref=ref, side="B" if f.IsFlipped() else "F", body=body))
                poses.append(at)
        board_areas.extend(board_keepouts(unowned, parts, poses))

    edge = {}
    if data.get("edges") or data.get("oppositeEdges"):
        shape = pcbnew.SHAPE_POLY_SET()
        require("edges", board.GetBoardPolygonOutlines(shape, True) and shape.OutlineCount(),
                "board has no closed Edge.Cuts outline")
        x0, y0, x1, y1 = bounds(shape.BBox())
        edge = dict(left=-x0 / MM, right=x1 / MM, top=-y0 / MM, bottom=y1 / MM)
    keepouts = [(rule, polygon([(p["x"], p["y"]) for p in rule["points"]] if "points" in rule
                               else corners(rule, dict(x=0, y=0, rot=0))))
                for rule in data.get("keepouts", []) + board_areas]
    edges = {}
    if edge or keepouts or data.get("regions"):
        for ref, f in current.items():
            body, connector, at = geometry(f, board)
            quad = corners(body, at) if body else []
            edges[ref] = set()
            if quad:
                for side, (dx, dy) in SIDES.items() if edge else ():
                    if connector:
                        facing = connector["facing"]
                        world = degrees(atan2(facing["y"], facing["x"])) - at["rot"]
                        if angle_error(world, degrees(atan2(dy, dx))) > TOL:
                            continue
                        reach = dx * at["x"] + dy * at["y"] + connector["front"] - connector["overhang"]
                    else:
                        reach = max(dx * x + dy * y for x, y in quad)
                    if abs(reach - edge[side]) <= 1 + TOL:
                        edges[ref].add(side)
            for pattern, box in data.get("regions", {}).items():
                if matches(pattern, ref) and (not quad or any(
                        not (box["x0"] - TOL <= x <= box["x1"] + TOL and box["y0"] - TOL <= y <= box["y1"] + TOL)
                        for x, y in quad)):
                    fail("regions", [ref], f"body extends outside region for {pattern}")
            if quad and keepouts:
                shape = polygon(corners(body, at, TOL))
                side = "B" if f.IsFlipped() else "F"
                for rule, area in keepouts:
                    if (rule.get("side", "both") in ("both", side)
                            and not any(matches(p, ref) for p in rule.get("except", []))
                            and area.OutlineCount() and overlaps(shape, area)):
                        fail("keepouts", [ref], f"body enters {rule.get('name', 'keepout')!r}")

    for pattern in data.get("regions", {}):
        present("regions", matching([pattern]))
    for pattern, allowed in data.get("edges", {}).items():
        sides = [allowed] if isinstance(allowed, str) else allowed
        for ref in matching([pattern]):
            if present("edges", [ref]) and not edges[ref].intersection(sides):
                fail("edges", [ref], f"must sit on {' or '.join(sides)}")
    for a, b in data.get("oppositeEdges", []):
        for first, second in product(matching([a]), matching([b])):
            if present("oppositeEdges", [first, second]) and (first == second or not any(
                    OPPOSITE[side] in edges[second] for side in edges[first])):
                fail("oppositeEdges", [first, second], "must sit on opposite sides")
    for refs, detail in isolation_errors(board, data.get("isolation", [])):
        fail("isolation", refs, detail)
    errors.extend(findings(board, reference, data))
    claims = [c for c in intent["checks"] if c["kind"] == "access"] if intent else []
    if claims:
        from access import AccessCheck
        access = AccessCheck(board, intent, data)
        for claim in claims:
            what, status, reason, values = access.measure(claim)
            if status != "passed":
                refs = [what] + [b["ref"] for b in values.get("blockers", [])]
                errors.append(dict(rule="access", parts=refs, detail=reason, status=status,
                                   soft=claim.get("priority") != "required"))
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--constraints", type=Path)
    parser.add_argument("--intent", type=Path, help="also check mechanical access from compiled intent")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        path = args.constraints or find(args.reference)
        board, reference = (pcbnew.LoadBoard(str(p)) for p in (args.board, args.reference))
        if board is None or reference is None:
            raise ValueError("could not load board or reference")
        rules = load(path) if path else {}
        intent = None
        if args.intent:
            from intent_check import load_intent
            intent = load_intent(args.intent)
        broken = check(board, reference, rules, intent)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")
    if args.json:
        print(json.dumps(broken))
    else:
        for issue in broken:
            print(f"{issue['rule']} ({', '.join(issue['parts'])}): {issue['detail']}")
    return int(any(not issue.get("soft") for issue in broken))


if __name__ == "__main__":
    raise SystemExit(main())
