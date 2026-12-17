"""Generate the original KiCad inputs for both fixtures with standard Python."""

from pathlib import Path
import json
from uuid import NAMESPACE_URL, uuid5


HERE = Path(__file__).parent
FONT = "(effects (font (size 1 1)))"
HIDDEN = "(effects (font (size 1 1)) (hide yes))"
STROKE = "(stroke (width 0) (type default))"


def uid(key):
    return str(uuid5(NAMESPACE_URL, f"rubberband/kicad-fixtures/{key}"))


def footprint_id(number):
    return f"9ab20000-0000-4000-8000-{number:012d}"


def q(text):
    return json.dumps(text)


def xy(point):
    return " ".join(f"{n:.4f}".rstrip("0").rstrip(".") for n in point)


def prop(key, val, at, hidden=False):
    return f'(property "{key}" {q(val)} (at {xy(at)} 0) {HIDDEN if hidden else FONT})'


def library(name, units, reference, *, power=False):
    out = [f'(symbol "Fixture:{name}"', "(power)" if power else "",
           "(pin_names (offset 0.5)) (in_bom yes) (on_board yes)",
           prop("Reference", reference, (0, 11.43)), prop("Value", name, (0, -11.43))]
    for unit, pins in enumerate(units, 1):
        height = max(abs(at[1]) for _, _, _, at in pins) + 1.27
        out.append(f'(symbol "{name}_{unit}_1"')
        if power:
            out.append(f'(polyline (pts (xy 0 0) (xy 0 2.54) (xy -1.27 1.27) (xy 0 2.54) (xy 1.27 1.27))'
                       f' {STROKE} (fill (type none)))')
        else:
            out.append(f'(rectangle (start -2.54 {height:g}) (end 2.54 {-height:g}) {STROKE}'
                       ' (fill (type background)))')
        for number, label, kind, at in pins:
            angle = 0 if at[0] < 0 else 180
            length = abs(at[0]) - 2.54 if not power else 0
            out.append(f'(pin {kind} line (at {xy(at)} {angle}) (length {length:g})'
                       f' (name {q(label)} {FONT}) (number "{number}" {FONT}))')
        out.append(")")
    return "\n".join(out) + ")"


def pair(left, right, kinds=("passive", "passive"), start=1):
    return [(start, left, kinds[0], (-5.08, 0)), (start + 1, right, kinds[1], (5.08, 0))]


CHIP = [[(n, name, kind, (x, y)) for n, (name, kind, x, y) in enumerate((
    ("VDD_A", "power_in", -10.16, 7.62), ("IN", "input", -10.16, 2.54),
    ("OUT", "output", -10.16, -2.54), ("GND_A", "power_in", -10.16, -7.62),
    ("GND_B", "power_in", 10.16, -7.62), ("SEL", "input", 10.16, -2.54),
    ("AUX", "output", 10.16, 2.54), ("VDD_B", "power_in", 10.16, 7.62)), 1)]]
LIBRARIES = {
    "Logic": (CHIP, "U"),
    "Dual": ([pair("VDD", "GND", ("power_in", "power_in")),
              pair("IN", "OUT", ("input", "output"), start=3)], "U"),
    "C": ([pair("1", "2")], "C"),
    "R": ([pair("1", "2")], "R"),
    "PowerJack": ([pair("VIN", "GND", ("power_out", "power_out"))], "J"),
    "Supply": ([[(1, "+3V3", "power_in", (0, 0))]], "#PWR"),
}


class Drawing:
    def __init__(self, project, filename=None):
        self.project = project
        self.filename = filename or project
        self.root = "/" + uid(project)
        self.items = []
        self.libraries = set()

    def add(self, s):
        self.items.append(s)

    def key(self, name):
        return uid(f"{self.project}/{self.filename}/{name}")

    def symbol(self, lib, ref, at, *, unit=1, aliases=None, val=None):
        self.libraries.add(lib)
        id = self.key(f"{ref}/{unit}")
        aliases = aliases or [(self.root, ref)]
        instances = " ".join(f'(path {q(path)} (reference {q(alias)}) (unit {unit}))' for path, alias in aliases)
        x, y = at
        display = aliases[0][1]
        power = lib == "Supply"
        self.add(f'(symbol (lib_id "Fixture:{lib}") (at {xy(at)} 0) (unit {unit})'
                 f' (in_bom yes) (on_board {"no" if power else "yes"}) (dnp no) (uuid "{id}")\n'
                 f' {prop("Reference", display, (x, y - 2.54), power)}\n'
                 f' {prop("Value", val or lib, (x, y + 2.54))}\n'
                 f' (instances (project "{self.project}" {instances})))')
        return id

    def wire(self, a, b):
        self.add(f'(wire (pts (xy {xy(a)}) (xy {xy(b)})) {STROKE} (uuid "{self.key((a, b))}"))')

    def label(self, name, at, kind="global_label", angle=0):
        extra = "(shape passive)" if kind != "label" else ""
        self.add(f'({kind} {q(name)} {extra} (at {xy(at)} {angle})'
                 f' (effects (font (size 1 1)) (justify left)) (uuid "{self.key((kind, name, at))}"))')

    def lead(self, name, at, dx, kind="global_label"):
        end = at[0] + dx, at[1]
        self.wire(at, end)
        self.label(name, end, kind, 0 if dx < 0 else 180)

    def sheet(self, name, file, at, page):
        x, y = at
        pin = x + 25.4, y + 5.08
        id = self.key(name)
        self.add(f'(sheet (at {xy(at)}) (size 25.4 10.16) {STROKE}'
                 f' (fill (color 0 0 0 0)) (uuid "{id}")\n'
                 f' {prop("Sheetname", name, (x, y - 1.27))}\n'
                 f' {prop("Sheetfile", file + ".kicad_sch", (x, y + 11.43))}\n'
                 f' (pin "OUT" output (at {xy(pin)} 180) {FONT} (uuid "{self.key(name + "/OUT")}"))\n'
                 f' (instances (project "{self.project}" (path "{self.root}" (page "{page}")))))')
        self.lead(name.upper(), pin, 5.08)
        return self.root + "/" + id

    def write(self, folder):
        libraries = [library(name, *LIBRARIES[name], power=(name == "Supply")) for name in sorted(self.libraries)]
        root = str(self.root[1:]) if self.filename == self.project else uid(f"{self.project}/{self.filename}")
        data = [f'(kicad_sch (version 20260306) (generator "eeschema") (generator_version "10.0")'
                f' (uuid "{root}") (paper "A4")', "(lib_symbols", *libraries, ")",
                *self.items, '(sheet_instances (path "/" (page "1")))', ")"]
        (folder / f"{self.filename}.kicad_sch").write_text("\n".join(data) + "\n", encoding="utf-8")


class Board:
    def __init__(self, folder, *, stackup=False):
        self.folder = folder
        self.items = []
        self.stackup = stackup

    def part(self, n, ref, footprint, at, nets, *, path="", val=None):
        if len(nets) == 8:
            coords = [(-2.65, y) for y in (-1.905, -0.635, 0.635, 1.905)]
            coords += [(2.65, y) for y in (1.905, 0.635, -0.635, -1.905)]
            size, body = "1.35 0.64", (3.5, 2.7)
        elif len(nets) == 4:
            coords = [(-2, -0.85), (-2, 0.85), (2, 0.85), (2, -0.85)]
            size, body = "1.2 0.8", (2.85, 1.55)
        elif ref.startswith("J"):
            coords, size, body = [(0, -1.27), (0, 1.27)], "1.8 1.8", (2.2, 2.75)
        else:
            coords, size, body = [(-0.9, 0), (0.9, 0)], "0.8 0.9", (1.5, 0.7)
        x, y = body
        linked = f" (path {q(path)})" if path else ""
        self.items.append(f'(footprint "Fixture:{footprint}" (layer "F.Cu") (uuid "{footprint_id(n)}")'
                          f' (at {xy(at)}){linked}\n'
                          f' {prop("Reference", ref, (0, -y - 0.8))[:-1]} (layer "F.SilkS"))\n'
                          f' {prop("Value", val or footprint, (0, y + 0.8))[:-1]} (layer "F.Fab"))\n'
                          f' (fp_rect (start {-x} {-y}) (end {x} {y}) {STROKE}'
                          f' (fill no) (layer "F.CrtYd") (uuid "{uid((n, "courtyard"))}"))')
        if ref.startswith("J"):
            self.items.append(f'(fp_rect (start -2.15 -2.5) (end 0.9 2.5) {STROKE}'
                              f' (fill no) (layer "F.Fab") (uuid "{uid((n, "opening"))}"))')
        for i, (point, net) in enumerate(zip(coords, nets), 1):
            kind = 'thru_hole circle' if ref.startswith("J") else 'smd rect'
            layers = '(drill 1) (layers "*.Cu" "*.Mask")' if ref.startswith("J") else '(layers "F.Cu" "F.Paste" "F.Mask")'
            self.items.append(f' (pad "{i}" {kind} (at {xy(point)}) (size {size}) {layers}'
                              f' (net {q(net)}) (uuid "{uid((n, i))}"))')
        self.items.append(")")

    def write(self):
        stack = """(stackup
          (layer "F.Mask" (type "Top Solder Mask") (thickness 0.01))
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "core") (thickness 1.51) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
          (layer "B.Cu" (type "copper") (thickness 0.035))
          (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.01)))"""
        content = ['(kicad_pcb (version 20260206) (generator "pcbnew") (generator_version "10.0")',
                   '(general (thickness 1.6)) (paper "A4")',
                   '(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "B.Mask" user)'
                   ' (5 "F.SilkS" user "F.Silkscreen") (13 "F.Paste" user)'
                   ' (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (35 "F.Fab" user))',
                   f'(setup (pad_to_mask_clearance 0) {stack if self.stackup else ""})',
                   f'(gr_rect (start 49 50) (end 94 76) (stroke (width 0.05) (type default))'
                   f' (fill no) (layer "Edge.Cuts") (uuid "{uid(self.folder.name + "/edge")}"))',
                   *self.items, ")"]
        base = self.folder / self.folder.name
        base.with_suffix(".kicad_pcb").write_text("\n".join(content) + "\n", encoding="utf-8")
        classes = [dict(name="Default", track_width=0.25, clearance=0.2, via_diameter=0.65, via_drill=0.3,
                        diff_pair_width=0.2, diff_pair_gap=0.25),
                   dict(name="Supply", track_width=0.4, clearance=0.23, via_diameter=0.7, via_drill=0.3)]
        project = dict(board=dict(design_settings=dict(rules=dict(min_track_width=0.2,
                                                                 min_through_hole_diameter=0.3))),
                       net_settings=dict(meta=dict(version=3), classes=classes,
                                         netclass_patterns=[dict(netclass="Supply", pattern="+3V3")]))
        base.with_suffix(".kicad_pro").write_text(json.dumps(project, indent=2) + "\n", encoding="utf-8")


def two_chips():
    folder = HERE / "two-chips"
    board, sch = Board(folder, stackup=True), Drawing(folder.name)
    for k, x, bx in ((1, 66.04, 63), (2, 172.72, 82)):
        ref = f"U{k}"
        id = sch.symbol("Logic", ref, (x, 50.8))
        nets = ["+3V3", f"IN{k}", "/OUT1" if k == 1 else "OUT2", "GND", "GND", "SEL", f"AUX{k}", "+3V3"]
        board.part(k, ref, "SOIC8", (bx, 63), nets, path="/" + id, val="Logic")
        for (_, _, _, (dx, dy)), net in zip(CHIP[0], nets):
            at = x + dx, 50.8 - dy
            if net != "+3V3":
                sch.lead(net.lstrip("/"), at, -5.08 if dx < 0 else 5.08,
                         "label" if net.startswith("/") else "global_label")
        for cap, dx, pos in ((2 * k - 1, -1, (77.5, 57) if k == 1 else (77.5, 69)),
                             (2 * k, 1, (68, 57) if k == 1 else (87, 57))):
            # C4 shares the rail via power symbols and labels only.
            if cap == 4:
                sch.symbol("Supply", "#PWR01", (x + 10.16, 43.18), val="+3V3")
                cx, cy = x + 10.16, 76.2
                sch.lead("+3V3", (cx - 5.08, cy), -5.08)
                sch.lead("GND", (cx + 5.08, cy), 5.08)
                cap_nets = ["+3V3", "GND"]
            else:
                cx, cy = x + dx * 25.4, 43.18
                pin, end = (x + dx * 10.16, cy), (cx - dx * 5.08, cy)
                sch.wire(pin, end)
                sch.label("+3V3", pin, angle=0 if dx < 0 else 180)
                sch.lead("GND", (cx + dx * 5.08, cy), dx * 5.08)
                cap_nets = ["GND", "+3V3"] if dx < 0 else ["+3V3", "GND"]
            id = sch.symbol("C", f"C{cap}", (cx, cy), val="100n")
            board.part(10 + cap, f"C{cap}", "C0603", pos, cap_nets, path="/" + id, val="100n")
    id = sch.symbol("PowerJack", "J1", (66.04, 91.44))
    board.part(20, "J1", "PowerJack", (51.25, 63), ["+3V3", "GND"], path="/" + id)
    sch.lead("+3V3", (60.96, 91.44), -5.08)
    sch.lead("GND", (71.12, 91.44), 5.08)
    for k, (a, b) in enumerate((("/OUT1", "IN2"), ("OUT2", "IN1"), ("SEL", "GND")), 1):
        y = 101.6 + k * 10.16
        id = sch.symbol("R", f"R{k}", (101.6, y), val="4k7")
        sch.lead(a.lstrip("/"), (96.52, y), -5.08, "label" if a.startswith("/") else "global_label")
        sch.lead(b, (106.68, y), 5.08)
        board.part(20 + k, f"R{k}", "R0603", (69.5 + (k - 1) * 4.5, 73), [a, b], path="/" + id, val="4k7")
    board.write()
    sch.write(folder)


def repeated():
    folder = HERE / "repeated"
    board, root, child = Board(folder), Drawing(folder.name), Drawing(folder.name, "channel")
    copies = [root.sheet(name, child.filename, (66.04, y), k + 2)
              for k, (name, y) in enumerate((("Left", 48.26), ("Right", 71.12)))]
    aliases = lambda ref: [(path, f"{ref}{i}") for i, path in enumerate(copies, 1)]
    unit = child.symbol("Dual", "U", (66.04, 50.8), aliases=aliases("U"))
    child.symbol("Dual", "U", (66.04, 73.66), aliases=aliases("U"), unit=2)
    cap = child.symbol("C", "C", (66.04, 60.96), aliases=aliases("C"), val="100n")
    for net, x, dx in (("+3V3", 60.96, -5.08), ("GND", 71.12, 5.08)):
        a, b, corner = (x, 50.8), (x, 60.96), (x + dx, 50.8)
        child.wire(a, corner)
        child.wire(corner, (x + dx, 60.96))
        child.wire((x + dx, 60.96), b)
        child.label(net, corner)
    child.label("GND", (60.96, 73.66))
    child.lead("OUT", (71.12, 73.66), 5.08, "hierarchical_label")
    for i, path in enumerate(copies, 1):
        x = 60 + 19 * (i - 1)
        board.part(30 + i, f"U{i}", "Duo", (x, 63), ["+3V3", "GND", "GND", ("/Left/OUT", "/Right/OUT")[i - 1]],
                   path=path.removeprefix(root.root) + "/" + unit, val="Dual")
        board.part(40 + i, f"C{i}", "C0603", (x, 58), ["+3V3", "GND" if i == 1 else "STALE_GND"],
                   path=path.removeprefix(root.root) + "/" + cap, val="100n")
        at = 101.6, 96.52 + (i - 1) * 10.16
        root.symbol("R", f"dup{i}", at, aliases=[(root.root, "R9")], val="10k")
        root.lead("+3V3", (at[0] - 5.08, at[1]), -5.08)
        root.lead("GND", (at[0] + 5.08, at[1]), 5.08)
        board.part(50 + i, "R9", "R0603", (x, 68), ["+3V3", "GND"], val="10k")
    board.write()
    root.write(folder)
    child.write(folder)


if __name__ == "__main__":
    for name in ("two-chips", "repeated"):
        (HERE / name).mkdir(exist_ok=True)
    two_chips()
    repeated()
