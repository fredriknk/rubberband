"""Export placement hints from KiCad schematic instances and drawn wires."""

from collections import defaultdict
from dataclasses import dataclass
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

Point = tuple[float, float]


def parse(source):
    stack = [[]]
    for quoted, paren, atom in TOKEN.findall(source):
        if paren == "(":
            stack.append([])
        elif paren == ")":
            node = stack.pop()
            stack[-1].append(node)
        else:
            stack[-1].append(atom if atom else re.sub(r'\\(["\\])', r'\1', quoted))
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


@dataclass
class Symbol:
    path: str
    ref: str
    library: str
    at: Point
    pins: list[Pin]
    on_board: bool
    power: bool


@dataclass
class Sheet:
    path: str
    symbols: list[Symbol]
    wires: dict[Point, int]


def symbol_pins(symbol, library, at):
    unit = int(value(symbol, "unit", 1))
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
                                             round(at[1] + (-dy if mirror == "x" else dy), 6)), pin[1])


def wire_groups(drawing, symbols):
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
    groups = {}
    for symbol in symbols:
        for pin in symbol.pins:
            edge = next(touching(pin.at), None)
            if edge is not None:
                groups[pin.at] = root(edge)
    return groups


def load(root):
    """Read each sheet occurrence, using the root project's reference annotations."""
    root = Path(root).resolve()
    drawings = {}
    sheets = []

    def visit(file, parents="", ancestors=()):
        if file in ancestors:
            raise ValueError(f"recursive schematic sheet: {file}")
        if file not in drawings:
            drawings[file] = parse(file.read_text(encoding="utf-8-sig"))
        drawing = drawings[file]
        path = parents or "/" + value(drawing, "uuid")
        libraries = {lib[1]: lib for lib in children(child(drawing, "lib_symbols"), "symbol")}
        symbols = []
        for item in children(drawing, "symbol"):
            library = value(item, "lib_name") or value(item, "lib_id", "")
            lib = libraries.get(library, [])
            ref = property_value(item, "reference")
            annotations = [
                (project[1] == root.stem, value(instance, "reference"))
                for project in children(child(item, "instances"), "project")
                for instance in children(project, "path") if instance[1] == path
            ]
            if annotations:
                ref = max(annotations, key=lambda annotation: annotation[0])[1]
            if not ref:
                continue
            at = point(child(item, "at"))
            symbols.append(Symbol(path + "/" + value(item, "uuid"), ref, library, at,
                                  list(symbol_pins(item, lib, at)), value(item, "on_board") != "no",
                                  bool(child(lib, "power")) or library.startswith("power:")))
        sheets.append(Sheet(path, symbols, wire_groups(drawing, symbols)))
        for item in children(drawing, "sheet"):
            filename = property_value(item, "sheetfile") or property_value(item, "sheet file")
            if filename:
                filename = filename.replace("${KIPRJMOD}", str(root.parent))
                visit((file.parent / filename.replace("\\", "/")).resolve(),
                      path + "/" + value(item, "uuid"), (*ancestors, file))

    visit(root)
    return sheets


def eligible(part):
    return part["pads"] and not part.get("connector") and not re.match(r"^(?:J|P|H|MH)\d", part["ref"], re.I)


def pin_box(symbol):
    xs, ys = zip(*(p.at for p in symbol.pins)) if symbol.pins else ([symbol.at[0]], [symbol.at[1]])
    return min(xs), min(ys), max(xs), max(ys)


def box_gap(a, b):
    return hypot(max(0, a[0] - b[2], b[0] - a[2]), max(0, a[1] - b[3], b[1] - a[3]))


def hints(root, parts, footprint_paths):
    """Return sparse placement hints indexed by exported footprint and pad order."""
    sheets = load(root)
    root_id = sheets[0].path
    paths, refs = defaultdict(set), defaultdict(set)
    for i, (part, path) in enumerate(zip(parts, footprint_paths)):
        refs[part["ref"]].add(i)
        if path:
            paths[path].add(i)

    # First match exact instance paths. Other units of those symbols can then use
    # the annotated reference, provided it identifies a unique footprint.
    matched = {}
    for sheet in sheets:
        for symbol in sheet.symbols:
            if not symbol.on_board or symbol.ref.startswith("#"):
                continue
            indices = paths.get(symbol.path) or paths.get(symbol.path.removeprefix(root_id))
            if indices and len(indices) == 1:
                matched[symbol.path] = next(iter(indices))

    primary = {i: path.rsplit("/", 1)[0] for path, i in matched.items()}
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
            if i is None and len(refs[symbol.ref]) == 1:
                i = next(iter(refs[symbol.ref]))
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
