"""Read and check Rubberband project constraints using KiCad's Python."""

import argparse
from itertools import combinations, product
import json
from math import cos, dist, isfinite, radians, remainder, sin, sqrt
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
    box(key, value, name=string, side=one_of("F", "B", "both"), **{"except": array(string)})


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
    prefer=mapping(ANGLES), roles=mapping(string), preserveZones=boolean, groundNets=array(string),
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
    return {str(name) for name in board.GetNetsByName().keys() if name}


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
    base = re.sub(rf"(?m)^{re.escape(BEGIN)}[^S
]*?
.*?^{re.escape(END)}[^S
]*(?:?
|$)",
                  "", old, flags=re.S)
    names = sorted(nets(board))
    rules = []
    # Overlapping constraints must retain the greatest minimum.
    for i, rule in sorted(enumerate(constraints.get("isolation", [])), key=lambda pair: pair[1]["distance"]):
        fields = {key: select(rule[key], names) for key in ("nets", "from") if key in rule}
        for key, found in fields.items():
            require(f"isolation[{i}].{key}", bool(found), "matches no net")

        def net_test(obj, key):
            if key not in fields:
                return ""
            literals = [name.replace("\", "\\").replace("'", "\'") for name in fields[key]]
            return "(" + " || ".join(f"{obj}.NetName == '{name}'" for name in literals) + ")"

        pairs = ["(" + " && ".join(filter(None, (net_test(a, "nets"), net_test(b, "from")))) + ")"
                 for a, b in (("A", "B"), ("B", "A"))]
        condition = ("(" + " || ".join(pairs) + ") && A.NetName != B.NetName"
                     " && !(A.Type == 'Pad' && B.Type == 'Pad' && A.Parent == B.Parent)")
        name = json.dumps(f"Rubberband isolation {rule.get('name', i + 1)}", ensure_ascii=False)
        expression = json.dumps(condition, ensure_ascii=False)
        mm = format(rule["distance"], ".15f").rstrip("0").rstrip(".") or "0"
        rules.append(f"(rule {name}
  (condition {expression})
  (constraint clearance (min {mm}mm)))
")
    if rules:
        if not re.search(r"(?m)^s*(versions+d+s*)", base):
            base = "(version 1)
" + base
        if base and not base.endswith("
"):
            base += "
"
        base += BEGIN + "
" + "".join(rules) + END + "
"
    if base != old:
        path.write_bytes(base.encode("utf-8"))
