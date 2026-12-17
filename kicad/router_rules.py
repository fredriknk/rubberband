"""Routing-only overrides for KiCad's Specctra export."""
from collections import defaultdict
from itertools import combinations
import re

from constraints import select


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


def edit_design(path, isolation, widths, default_width=None):
    """Split exported classes by width and isolation membership and emit typed class pairs."""
    if not isolation and not widths:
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
