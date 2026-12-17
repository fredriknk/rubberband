"""Export placement hints from KiCad schematic instances and drawn wires."""

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from itertools import combinations, pairwise
from math import cos, hypot, radians, sin
from pathlib import Path
import re


TOKEN = re.compile(r'"((?:[^"\\]|\\.)*)"|([()])|([^\s()"]+)')
GROUND = re.compile(r"^(?:[ADP]?GND(?:\d+|[ADP]|REF)?|GROUND|EARTH|[ADP]?VSS\w*)$", re.I)
SUPPLY = re.compile(
    r"^(?:[ADP]?V(?:DD|CC|EE)\w*|V(?:BUS|BAT|SYS|REF|CORE|USB)\w*|VIN|VOUT|"
    r"PWR|POWER|SUPPLY|\d+(?:\.\d+)?V(?:\d+|UP|OUT|IN)?)$", re.I
)
NEAR_MM = 15
NEIGHBOURS = 4
FIELD_NAMES = {name.casefold(): name for name in ("Datasheet", "Description", "MPN", "Manufacturer")}

Point = tuple[float, float]


def parse(source):
    stack = [[]]
    for token in TOKEN.finditer(source):
        quoted, paren, atom = token.groups()
        if paren == "(":
            stack.append([])
        elif paren == ")":
            if len(stack) == 1:
                raise ValueError("unexpected closing parenthesis")
            node = stack.pop()
            stack[-1].append(node)
        else:
            stack[-1].append(atom if atom else re.sub(r'\\(["\\])', r'\1', quoted))
    if len(stack) != 1 or len(stack[0]) != 1 or not isinstance(stack[0][0], list):
        raise ValueError("expected one complete S-expression")
    return stack[0][0]


def children(node, key):
    return (item for item in node if isinstance(item, list) and item and item[0] == key)


def child(node, key):
    return next(children(node, key), [])


def value(node, key, default=None):
    item = child(node, key)
    return item[1] if item else default


def property_value(node, key):
    return next((item[2] for item in children(node, "property") if item[1].casefold() == key), None)


def point(values):
    return float(values[1]), float(values[2])


@dataclass
class Pin:
    number: str
    at: Point
    kind: str
    name: str = ""


@dataclass
class Symbol:
    path: str
    ref: str
    library: str
    at: Point
    pins: list[Pin]
    on_board: bool
    power: bool
    unit: int = 1
    fields: dict[str, str] = field(default_factory=dict)
    value: str = ""


@dataclass
class Sheet:
    path: str
    symbols: list[Symbol]
    wires: dict[Point, int]
    file: Path
    name: str
    parent: str
    groups: set[int] = field(default_factory=set)
    labels: list[tuple[Point, str, str]] = field(default_factory=list)


def symbol_pins(symbol, library, at, unit=None):
    unit = unit if unit is not None else int(value(symbol, "unit", 1))
    style = int(value(symbol, "body_style", value(symbol, "convert", 1)))
    angle = radians(float(child(symbol, "at")[3]))
    c, s = round(cos(angle)), round(sin(angle))
    mirror = value(symbol, "mirror")
    for sub in children(library, "symbol"):
        match = re.search(r"_(\d+)_(\d+)$", sub[1])
        if not match or int(match[1]) not in (0, unit) or int(match[2]) not in (0, style):
            continue
        for pin in children(sub, "pin"):
            x, y = point(child(pin, "at"))
            dx, dy = x * c - y * s, -x * s - y * c
            yield Pin(value(pin, "number"), (round(at[0] + (-dx if mirror == "y" else dx), 6),
                                             round(at[1] + (-dy if mirror == "x" else dy), 6)),
                      pin[1], value(pin, "name", ""))


def wire_groups(drawing, symbols, contacts=None):
    """Connect wire endpoints and explicit junctions, leaving plain crossings open."""
    segments = []
    for wire in children(drawing, "wire"):
        segments.extend(pairwise(point(p) for p in children(child(wire, "pts"), "xy")))
    vertical, horizontal, diagonal = defaultdict(list), defaultdict(list), []
    nodes = set()
    for i, (a, b) in enumerate(segments):
        nodes.update((a, b))
        if a[0] == b[0]:
            vertical[a[0]].append(i)
        elif a[1] == b[1]:
            horizontal[a[1]].append(i)
        else:
            diagonal.append(i)
    nodes.update(point(child(j, "at")) for j in children(drawing, "junction"))
    parent = list(range(len(segments)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def touching(p):
        x, y = p
        for i in vertical.get(x, ()):
            a, b = segments[i]
            if min(a[1], b[1]) <= y <= max(a[1], b[1]):
                yield i
        for i in horizontal.get(y, ()):
            a, b = segments[i]
            if min(a[0], b[0]) <= x <= max(a[0], b[0]):
                yield i
        for i in diagonal:
            (x0, y0), (x1, y1) = segments[i]
            if (min(x0, x1) <= x <= max(x0, x1) and min(y0, y1) <= y <= max(y0, y1)
                    and abs((x1 - x0) * (y - y0) - (y1 - y0) * (x - x0)) < 1e-5):
                yield i

    for p in nodes:
        edges = list(touching(p))
        for i in edges[1:]:
            parent[root(i)] = root(edges[0])
    pins = [pin for symbol in symbols for pin in symbol.pins]
    groups = {}
    if contacts is not None:
        # Include label-only wires and coincidences without a drawn segment.
        positions = [pin.at for pin in pins if pin.kind != "no_connect"] + contacts
        marked = {point(child(item, "at")) for item in children(drawing, "no_connect")}
        isolated = ({p for p, count in Counter(positions).items() if count > 1} - marked) | set(contacts)
        group_ids = set(map(root, range(len(segments))))
        for i, p in enumerate(sorted(set(positions)), len(segments)):
            edge = next(touching(p), None)
            if edge is not None:
                groups[p] = root(edge)
            elif p in isolated:
                groups[p] = i
        return groups, group_ids | set(groups.values())
    for pin in pins:
        edge = next(touching(pin.at), None)
        if edge is not None:
            groups[pin.at] = root(edge)
    return groups


def load(root, *, details=False, unreadable=None):
    """Read each sheet occurrence, using the root project's reference annotations."""
    root = Path(root).resolve()
    drawings = {}
    sheets = []

    def visit(file, parents="", ancestors=(), name=""):
        if file in ancestors:
            error = ValueError(f"recursive schematic sheet: {file}")
            if unreadable is None:
                raise error
            unreadable(file, error)
            return
        if file not in drawings:
            try:
                drawing = parse(file.read_text(encoding="utf-8-sig"))
                if not drawing or drawing[0] != "kicad_sch" or not value(drawing, "uuid"):
                    raise ValueError(f"expected a KiCad schematic with a root UUID: {file}")
                drawings[file] = drawing
            except (OSError, ValueError, IndexError) as error:
                if unreadable is None:
                    raise
                unreadable(file, error)
                return
        drawing = drawings[file]
        path = parents or "/" + value(drawing, "uuid")
        libraries = {lib[1]: lib for lib in children(child(drawing, "lib_symbols"), "symbol")}
        symbols = []
        for item in children(drawing, "symbol"):
            library = value(item, "lib_name") or value(item, "lib_id", "")
            lib = libraries.get(library, [])
            ref = property_value(item, "reference")
            annotations = [
                (project[1] == root.stem, instance)
                for project in children(child(item, "instances"), "project")
                for instance in children(project, "path") if instance[1] == path
            ]
            instance = max(annotations, key=lambda annotation: annotation[0])[1] if annotations else []
            if annotations:
                ref = value(instance, "reference")
            if not ref:
                continue
            at = point(child(item, "at"))
            unit = int(value(instance if details else [], "unit", value(item, "unit", 1)))
            fields = {}
            if details:
                for key, field in FIELD_NAMES.items():
                    if v := property_value(item, key) or property_value(lib, key):
                        fields[field] = v
                for p in children(item, "property"):
                    key = p[1].casefold()
                    if p[2] and key not in FIELD_NAMES and not key.startswith("ki_") and key not in (
                            "reference", "footprint", "value"):
                        fields[p[1]] = p[2]
            symbols.append(Symbol(path + "/" + value(item, "uuid"), ref, library, at,
                                  list(symbol_pins(item, lib, at, unit)), value(item, "on_board") != "no",
                                  bool(child(lib, "power")) or library.startswith("power:"), unit, fields,
                                  property_value(item, "value") or property_value(lib, "value") or ""))
        if details:
            labels = [(point(child(item, "at")), kind, item[1])
                      for tag, kind in (("label", "local"), ("global_label", "global"),
                                        ("hierarchical_label", "hierarchical"))
                      for item in children(drawing, tag)]
            labels += [(point(child(pin, "at")), "sheet-pin", pin[1])
                       for sheet in children(drawing, "sheet") for pin in children(sheet, "pin")]
            labels += [(pin.at, "power", s.value or s.library.split(":", 1)[-1])
                       for s in symbols if s.power for pin in s.pins]
            wires, groups = wire_groups(drawing, symbols, [p for p, _, _ in labels])
        else:
            wires, groups, labels = wire_groups(drawing, symbols), set(), []
        sheets.append(Sheet(path, symbols, wires, file, name or root.stem,
                            path.rsplit("/", 1)[0], groups, labels))
        for item in children(drawing, "sheet"):
            filename = property_value(item, "sheetfile") or property_value(item, "sheet file")
            if filename:
                filename = filename.replace("${KIPRJMOD}", str(root.parent))
                visit((file.parent / filename.replace("\\", "/")).resolve(),
                      path + "/" + value(item, "uuid"), (*ancestors, file),
                      property_value(item, "sheetname") or property_value(item, "sheet name") or filename)

    visit(root)
    return sheets


def eligible(part):
    return part["pads"] and not part.get("connector") and not re.match(r"^(?:J|P|H|MH)\d", part["ref"], re.I)


def pin_box(symbol):
    xs, ys = zip(*(p.at for p in symbol.pins)) if symbol.pins else ([symbol.at[0]], [symbol.at[1]])
    return min(xs), min(ys), max(xs), max(ys)


def box_gap(a, b):
    return hypot(max(0, a[0] - b[2], b[0] - a[2]), max(0, a[1] - b[3], b[1] - a[3]))


def match_instances(sheets, parts, footprint_paths, *, legacy=False, complete=True):
    """Return path anchors, resolved matches and unresolved candidate footprint indices."""
    root_id = sheets[0].path
    paths, refs = defaultdict(set), defaultdict(set)
    for i, (part, path) in enumerate(zip(parts, footprint_paths)):
        refs[part["ref"]].add(i)
        if path:
            relative = "/" + path.removeprefix(root_id + "/").lstrip("/")
            paths[path if legacy else relative].add(i)

    # First match exact instance paths. Other units of those symbols can then use
    # the annotated reference, provided it identifies a unique footprint.
    exact, candidates, by_ref = {}, {}, defaultdict(list)
    for sheet in sheets:
        for symbol in sheet.symbols:
            if not symbol.on_board or symbol.ref.startswith("#"):
                continue
            by_ref[symbol.ref].append(symbol)
            indices = (paths.get(symbol.path) or paths.get(symbol.path.removeprefix(root_id))) if legacy else (
                paths.get(symbol.path.removeprefix(root_id)))
            if indices and len(indices) == 1:
                exact[symbol.path] = next(iter(indices))
            elif indices:
                candidates[symbol.path] = indices

    matched = exact.copy()
    for ref, symbols in by_ref.items():
        if legacy:
            if len(refs[ref]) == 1:
                for symbol in symbols:
                    matched.setdefault(symbol.path, next(iter(refs[ref])))
            continue
        # A multi-unit annotation uses one library and each unit at most once.
        # Multiple copies of a sheet can have the same symbol UUIDs, but their
        # instance paths and annotations are distinct.
        same_part = (len({s.library for s in symbols}) == 1 and
                     len({s.unit for s in symbols}) == len(symbols))
        anchored = {exact[s.path] for s in symbols if s.path in exact}
        blocked = set().union(*(candidates.get(s.path, set()) for s in symbols))
        possible = refs[ref] | anchored | blocked
        for symbol in symbols:
            if symbol.path in matched:
                continue
            if complete and same_part and not blocked and (len(anchored) == 1 or len(possible) == 1):
                matched[symbol.path] = next(iter(anchored or possible))
            elif possible:
                candidates[symbol.path] = possible
    return exact, matched, candidates


def hints(root, parts, footprint_paths):
    """Return sparse placement hints indexed by exported footprint and pad order."""
    sheets = load(root)
    exact, matched, _ = match_instances(sheets, parts, footprint_paths, legacy=True)
    primary = {i: path.rsplit("/", 1)[0] for path, i in exact.items()}
    drawings = []
    power, ground = set(), set()
    for sheet in sheets:
        boxes, groups, pins = defaultdict(list), defaultdict(set), defaultdict(list)
        power_wires = {sheet.wires[p.at] for s in sheet.symbols if s.power
                       for p in s.pins if p.at in sheet.wires}
        for symbol in sheet.symbols:
            if not symbol.on_board or symbol.ref.startswith("#"):
                continue
            i = matched.get(symbol.path)
            if i is None:
                continue
            parts[i].setdefault("symbol", symbol.library)
            if not eligible(parts[i]) or re.match(r"^(?:Connector|MountingHole)", symbol.library, re.I):
                continue
            primary.setdefault(i, sheet.path)
            boxes[i].append(pin_box(symbol))
            by_number = defaultdict(list)
            for k, pad in enumerate(parts[i]["pads"]):
                by_number[pad["num"]].append((k, pad["net"]))
            for p in symbol.pins:
                wire = sheet.wires.get(p.at)
                for k, net in by_number[p.number]:
                    if not net or net.startswith("unconnected-"):
                        continue
                    if wire is not None:
                        groups[i].add((wire, net))
                    if GROUND.fullmatch(net.rsplit("/", 1)[-1]):
                        ground.add(net)
                    if wire in power_wires or p.kind in ("power_in", "power_out") or SUPPLY.fullmatch(net.rsplit("/", 1)[-1]):
                        power.add(net)
                    pins[i].append((k, net, wire, p.at))
        drawings.append((sheet.path, boxes, groups, pins))

    owners, pair_weights, members = {}, {}, []
    for path, boxes, groups, pins in drawings:
        members.append([i for i in sorted(boxes) if primary[i] == path])
        chips = defaultdict(list)
        for i, entries in pins.items():
            if re.match(r"^U\d", parts[i]["ref"], re.I) and len(parts[i]["pads"]) >= 4:
                for k, net, wire, at in entries:
                    chips[net].append((i, k, wire, at))
        for i, entries in pins.items():
            pads = parts[i]["pads"]
            nets = {p["net"] for p in pads}
            if len(pads) >= 4 or not nets & ground or not nets <= power | ground:
                continue
            for pin, net, wire, at in entries:
                if net in ground:
                    continue
                for j, owner_pin, other_wire, other_at in chips[net]:
                    distance = hypot(at[0] - other_at[0], at[1] - other_at[1])
                    wired = wire is not None and wire == other_wire
                    if wired or distance < NEAR_MM:
                        rank = (not wired, distance, j, owner_pin)
                        if (i, pin) not in owners or rank < owners[i, pin]:
                            owners[i, pin] = rank

        for a, b in combinations(sorted(boxes), 2):
            wired = not groups[a].isdisjoint(groups[b])
            if not wired and all(re.match(r"^K\d", parts[i]["ref"], re.I) for i in (a, b)):
                continue
            distance = min(box_gap(x, y) for x in boxes[a] for y in boxes[b])
            if distance < NEAR_MM:
                weight = (1 - (distance / NEAR_MM) ** 2) ** 2 * (1 if wired else 0.5)
                pair_weights[a, b] = max(pair_weights.get((a, b), 0), weight)

    near, degree = [], defaultdict(int)
    for (a, b), weight in sorted(pair_weights.items(), key=lambda entry: (-entry[1], entry[0])):
        if max(degree[a], degree[b]) < NEIGHBOURS and round(weight, 3) > 0:
            near.append(dict(a=a, b=b, weight=round(weight, 3)))
            degree[a] += 1
            degree[b] += 1
    return {
        "owners": [dict(part=i, pin=pin, owner=rank[2], ownerPin=rank[3])
                   for (i, pin), rank in sorted(owners.items())],
        "near": near,
        "sheets": [group for group in members if len(group) > 1] if sum(bool(g) for g in members) > 1 else [],
    }
