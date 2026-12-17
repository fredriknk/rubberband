"""Routing-only overrides for KiCad's Specctra export."""
from collections import defaultdict
from decimal import Decimal
from itertools import combinations
from math import ceil
import re
from typing import NamedTuple

from constraints import MM, select
from schematic import children, parse, value


def isolation_groups(rules, names):
    return [(set(select(rule["nets"], names)), set(select(rule["from"], names)) if "from" in rule else set(names),
             rule["distance"]) for rule in rules]


def isolation_distance(groups, a, b):
    return max((distance for left, right, distance in groups
                if (a in left and b in right) or (b in left and a in right)), default=0)


CLASS = re.compile(r"(?m)^    \(class ([\s\S]*?)^    \)")
ATOM = re.compile(r'"[^"\r\n]*"|[^\s()]+')
WIDTH = re.compile(r"\(width ([\d.]+)\)")
CLEARANCE = re.compile(r"\(clearance ([\d.]+)\)")
CLASS_BODY = re.compile(r"(?m)^      \(")
ROUTED_TYPES = ("wire", "via", "area")
ROUTED_PAIRS = [f"{a}_{b}" for i, a in enumerate(ROUTED_TYPES)
                for b in (*ROUTED_TYPES[i:], "smd", "pin")]


def power_claims(intent):
    return [c for c in (intent or {}).get("checks", []) if c["kind"] == "power"
            and c.get("decision", "accepted") == "accepted"
            and any(k in c.get("width", {}) for k in ("minimumMm", "preferredMm"))]


def custom_width_bounds(project, net, netclass):
    """Recognise whole-net width bounds. KiCad checks geometry-dependent rules on the saved copper."""
    path = project.with_suffix(".kicad_dru") if project else None
    if not path or not path.is_file():
        return None, {}
    source = re.sub(r'"(?:[^"\\]|\\.)*"|#[^\r\n]*', lambda m: "" if m[0].startswith("#") else m[0],
                    path.read_text(encoding="utf-8-sig"))
    for rule in reversed(list(children(parse("(" + source + ")"), "rule"))):
        constraint = next((c for c in children(rule, "constraint") if c[1] == "track_width"), None)
        if constraint is None:
            continue
        condition = value(rule, "condition", "").strip()
        if condition:
            match = re.fullmatch(r"A\.(NetName|NetClass|Type)\s*==\s*'([^']+)'", condition)
            if not match:
                return None, {}
            field, pattern = match.groups()
            actual = {"NetName": net, "NetClass": netclass, "Type": "Track"}[field]
            if not select([pattern], [actual]):
                continue
        if value(rule, "layer") is not None:
            return None, {}
        if value(rule, "severity") == "ignore":
            return None, {}
        bounds = {}
        for key in ("min", "max"):
            if (amount := value(constraint, key)) is not None:
                literal = re.fullmatch(r"([\d.]+)\s*(mm|mil|in|um)?", amount)
                if literal:
                    number, unit = literal.groups()
                    bounds[key] = round(float(number) * {None: 1, "mm": MM, "mil": 25400, "in": 25400000, "um": 1000}[unit])
        return f'KiCad rule "{rule[1]}" in {path.name}', bounds
    return None, {}


class PowerWidth(NamedTuple):
    baseline: int
    ordinary: int
    router: int
    widen: int


def power_widths(board, pads, claims, project, ordinary):
    """Plan fixed router widths and widening targets in board units."""
    settings = board.GetDesignSettings()
    result = {}

    def track_width(mm):
        return ceil(Decimal(str(mm)) * MM)

    for claim in claims:
        net, width = claim["net"], claim["width"]
        if not pads.get(net):
            raise ValueError(f'Reviewed power claim "{claim["id"]}" refers to {net}, which has no copper pads on the routing board.')
        netclass = settings.m_NetSettings.GetEffectiveNetClass(net)
        custom, bounds = custom_width_bounds(project, net, netclass.GetName())
        floor = max(settings.m_TrackMinWidth, bounds.get("min", 0))
        ceiling = bounds.get("max", float("inf"))
        floor_source = custom if bounds.get("min", 0) > settings.m_TrackMinWidth else (
            f'KiCad project minimum track width in {project.name}' if project else 'KiCad minimum track width')
        minimum = track_width(width.get("minimumMm", 0))
        preferred = track_width(width.get("preferredMm", 0))
        subject = f'Reviewed power claim "{claim["id"]}" on {net}'
        requested = [("minimum", minimum)] if "minimumMm" in width else []
        requested.extend((f'exception at {e["partId"]}', track_width(e["minimumMm"])) for e in width.get("exceptions", []))
        for field, number in requested:
            if number < floor:
                raise ValueError(f"{subject} sets {field} to {number / MM:g} mm, below the {floor / MM:g} mm {floor_source}.")
        if max(minimum, floor) > ceiling:
            lower = f'{minimum / MM:g} mm minimum' if minimum >= floor else f'{floor / MM:g} mm {floor_source}'
            raise ValueError(f'{subject} conflicts with the {ceiling / MM:g} mm maximum from {custom} and the {lower}.')
        baseline = ordinary.get(net, netclass.GetTrackWidth())
        project_width = max(floor, min(netclass.GetTrackWidth(), ceiling))
        ordinary_width = max(project_width, min(baseline, ceiling))
        pad_limit = min(min(p.GetSizeX(), p.GetSizeY()) for p in pads[net])
        request = preferred if 0 < preferred <= pad_limit else minimum
        router = max(project_width, min(request, ceiling)) if request else ordinary_width
        widen = max(router, min(preferred, ceiling))
        previous = result.get(net, PowerWidth(baseline, ordinary_width, 0, 0))
        result[net] = PowerWidth(baseline, ordinary_width, max(previous.router, router), max(previous.widen, widen))
    return dict(sorted(result.items()))


def edit_design(path, isolation, widths, default_width=None, *, reviewed=None):
    """Split exported classes by width and isolation membership and emit typed class pairs."""
    if not isolation and not widths and not reviewed:
        return
    original = path.read_text(encoding="utf-8")
    net_names = [token.strip('"') for block in CLASS.finditer(original)
                 for token in ATOM.findall(CLASS_BODY.split(block[1], maxsplit=1)[0])[1:]]
    groups = isolation_groups(isolation, net_names)
    classes = []
    used = {ATOM.match(block[1])[0] for block in CLASS.finditer(original)}

    def split(block):
        head, *tail = CLASS_BODY.split(block[1], maxsplit=1)
        body = tail[0] if tail else ""
        name, *members = ATOM.findall(head)
        by_rule = defaultdict(list)
        for token in members:
            net = token.strip('"')
            width = widths.get(net)
            if width is not None and default_width is not None:
                width = default_width
            if reviewed and net in reviewed:
                width = reviewed[net]
            signature = tuple((net in a, net in b) for a, b, _ in groups)
            # Class-pair rules have two distinct classes, even when both nets match the same sets.
            separate = any(a and b for a, b in signature)
            by_rule[width, signature, net if separate else None].append(token)
        if not by_rule:
            return block[0]
        rewritten = []
        for i, ((width, _, _), members) in enumerate(by_rule.items()):
            label = name
            if i:
                label = f"rubberband{len(classes)}"
                while label in used:
                    label += "x"
                used.add(label)
            clearance = CLEARANCE.search(body)
            classes.append((label, members[0].strip('"'), float(clearance[1]) if clearance else 0))
            settings = WIDTH.sub(f"(width {width / 1000:g})", body) if width is not None else body
            settings = "\n      (" + settings.rstrip() if body else ""
            rewritten.append(f"    (class {label} {' '.join(members)}{settings}\n    )")
        return "\n".join(rewritten)

    design = CLASS.sub(split, original)
    pairs = []
    for (a, net_a, clearance_a), (b, net_b, clearance_b) in combinations(classes, 2):
        clearance = 1000 * isolation_distance(groups, net_a, net_b)
        if clearance <= max(clearance_a, clearance_b):
            continue
        rules = "\n".join(f"        (clearance {clearance:g} (type {pair}))" for pair in ROUTED_PAIRS)
        pairs.append(f"    (class_class (classes {a} {b})\n      (rule\n{rules}\n      )\n    )")
    if pairs:
        design, count = re.subn(r"(?m)(^  \)\n  \(wiring\b)", lambda m: "\n".join(pairs) + "\n" + m[1], design, count=1)
        if not count:
            raise ValueError("could not add isolation rules to the Specctra design")
    if design != original:
        path.write_text(design, encoding="utf-8")
