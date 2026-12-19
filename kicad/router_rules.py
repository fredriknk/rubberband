"""Routing-only overrides for KiCad's Specctra export."""
from collections import defaultdict
from decimal import Decimal
from itertools import combinations
import json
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


def custom_rules(project):
    path = project.with_suffix(".kicad_dru") if project else None
    if not path or not path.is_file():
        return []
    source = re.sub(r'"(?:[^"\\]|\\.)*"|#[^\r\n]*', lambda m: "" if m[0].startswith("#") else m[0],
                    path.read_text(encoding="utf-8-sig"))
    return list(children(parse("(" + source + ")"), "rule"))


def length(amount):
    literal = re.fullmatch(r"([\d.]+)\s*(mm|mil|in|um)?", amount or "")
    if literal:
        number, unit = literal.groups()
        return round(float(number) * {None: 1, "mm": MM, "mil": 25400, "in": 25400000, "um": 1000}[unit])


# Terms that hold for any routed track or via, whatever its net or position.
BROAD = {"width": r"A\.Type == 'track'", "clearance": r"[AB]\.Type == 'track'|[AB]\.Type == [AB]\.Type|A\.Net != B\.Net",
         "via": r"A\.Type == 'via'", "hole": r"[AB]\.Type == '(?:track|via)'|A\.Net != B\.Net|A\.isPlated\(\)|A\.Type != 'via'"}
CUSTOM = {"track_width": "width", "clearance": "clearance", "via_diameter": "via", "hole_size": "via",
          "hole_clearance": "hole", "hole_to_hole": "hole"}


def custom_floors(project):
    """The largest minimum each kind of custom rule asks of ordinary tracks and vias, in board units."""
    floors = {}
    for rule in custom_rules(project):
        # Every pad is on an outer layer. A limit for one named or inner layer must not bind the whole board.
        if value(rule, "severity") == "ignore" or value(rule, "layer", "outer") != "outer":
            continue
        terms = [t.strip() for t in value(rule, "condition", "").split("&&") if t.strip()]
        for constraint in children(rule, "constraint"):
            kind = constraint[1]
            if kind in CUSTOM and all(re.fullmatch(BROAD[CUSTOM[kind]], t, re.I) for t in terms):
                if minimum := length(value(constraint, "min")):
                    floors[kind] = max(floors.get(kind, 0), minimum)
    return floors


def raise_classes(board, floors):
    """A net class may ask for less than the project allows. KiCad then flags every track or via the router draws."""
    settings = board.GetDesignSettings()
    net_settings = settings.m_NetSettings
    # KiCad lets a custom rule go below these board setup minimums, but not below the minimum clearance.
    width = floors.get("track_width", settings.m_TrackMinWidth)
    clearance = max(settings.m_MinClearance, floors.get("clearance", 0))
    via = floors.get("via_diameter", settings.m_ViasMinSize)
    drill = floors.get("hole_size", settings.m_MinThroughDrill)
    for netclass in (net_settings.GetDefaultNetclass(), *net_settings.GetNetclasses().values()):
        hole = max(drill, netclass.GetViaDrill())
        for minimum, current, change in ((width, netclass.GetTrackWidth, netclass.SetTrackWidth),
                                         (clearance, netclass.GetClearance, netclass.SetClearance),
                                         (drill, netclass.GetViaDrill, netclass.SetViaDrill),
                                         (max(via, hole + 2 * settings.m_ViasMinAnnularWidth), netclass.GetViaDiameter, netclass.SetViaDiameter)):
            # A class without a value of its own inherits the default class.
            if 0 < current() < minimum:
                change(minimum)
    net_settings.RecomputeEffectiveNetclasses()


def router_project(project, floors, target):
    """Freerouting reads hole spacing and how far it may narrow a track from the project file, but not from custom rules."""
    data = json.loads(project.read_text(encoding="utf-8-sig"))
    rules = data.setdefault("board", {}).setdefault("design_settings", {}).setdefault("rules", {})
    raised = {key: floors[kind] / MM for key, kind in (("min_hole_clearance", "hole_clearance"), ("min_hole_to_hole", "hole_to_hole"),
                                                        ("min_track_width", "track_width"))
              if floors.get(kind, 0) / MM > rules.get(key, 0)}
    if not raised:
        return project
    rules.update(raised)
    target.write_text(json.dumps(data), encoding="utf-8")
    return target


def custom_width_bounds(project, net, netclass):
    """Recognise whole-net width bounds. KiCad checks geometry-dependent rules on the saved copper."""
    for rule in reversed(custom_rules(project)):
        constraint = next((c for c in children(rule, "constraint") if c[1] == "track_width"), None)
        if constraint is None:
            continue
        condition = value(rule, "condition", "").strip()
        terms = [condition] if "||" in condition else [t.strip() for t in condition.split("&&") if t.strip()]
        matches = [re.fullmatch(r"A\.(NetName|NetClass|Type)\s*==\s*'([^']+)'", t) for t in terms]
        actual = {"NetName": net, "NetClass": netclass, "Type": "Track"}
        # One false term rules the whole condition out, even if another term cannot be judged here.
        if any(m and not select([m[2]], [actual[m[1]]]) for m in matches):
            continue
        if not all(matches) or value(rule, "layer") is not None:
            return None, {}
        if value(rule, "severity") == "ignore":
            return None, {}
        bounds = {}
        for key in ("min", "max"):
            if (amount := length(value(constraint, key))) is not None:
                bounds[key] = amount
        return f'KiCad rule "{rule[1]}" in {project.stem}.kicad_dru', bounds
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
