"""Run with KiCad's Python: python -B -m unittest discover -s kicad."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from schematic import hints, load


LIBRARIES = """
(lib_symbols
  (symbol "Demo:Chip"
    (symbol "Chip_0_1" (pin power_in line (at 0 0 0) (number "1")))
    (symbol "Chip_1_1" (pin passive line (at 1 2 0) (number "2")))
    (symbol "Chip_2_1" (pin passive line (at -1 3 0) (number "3")))
    (symbol "Chip_2_2" (pin passive line (at -2 4 0) (number "3"))))
  (symbol "Demo:Cap"
    (symbol "Cap_1_1"
      (pin passive line (at 0 0 0) (number "1"))
      (pin passive line (at 0 -1 0) (number "2")))))
"""


def symbol(library, name, at, ref, extra=""):
    return f"""
      (symbol (lib_id "Demo:{library}") (uuid "{name}") (at {at})
        (property "Reference" "{ref}") {extra})
    """


def footprint(ref, *nets):
    return {"ref": ref, "pads": [{"num": str(i), "net": net} for i, net in enumerate(nets, 1)]}


class SchematicTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "demo.kicad_sch"

    def write(self, drawing, file=None, uuid="root"):
        (file or self.root).write_text(f'(kicad_sch (uuid "{uuid}") {LIBRARIES} {drawing})', encoding="utf-8")

    def test_rotation_mirror_units_and_alternate_body_style(self):
        self.write(symbol("Chip", "first", "10 10 90", "U1", "(unit 1) (mirror x)") +
                   symbol("Chip", "second", "20 20 90", "U1", "(unit 2) (mirror y) (body_style 2)"))
        first, second = load(self.root)[0].symbols
        self.assertEqual([(pin.number, pin.at) for pin in first.pins], [("1", (10, 10)), ("2", (8, 11))])
        self.assertEqual([(pin.number, pin.at) for pin in second.pins], [("3", (24, 22))])

    def test_wires_and_t_junction_prefer_drawn_owner_over_nearer_label(self):
        self.write(symbol("Chip", "far", "12 4 0", "U1") +
                   symbol("Chip", "near", "6 1 0", "U2") +
                   symbol("Cap", "cap", "4 0 0", "C1") +
                   symbol("Cap", "crossing", "10 -2 0", "C2") +
                   symbol("Cap", "branch", "8 2 0", "C3") +
                   """
                   (wire (pts (xy 4 0) (xy 12 0)))
                   (wire (pts (xy 12 0) (xy 12 4)))
                   (wire (pts (xy 8 0) (xy 8 2)))
                   (wire (pts (xy 10 -2) (xy 10 2)))
                   (junction (at 8 0))
                   """)
        sheet = load(self.root)[0]
        self.assertEqual(sheet.wires[(4, 0)], sheet.wires[(12, 4)])
        self.assertEqual(sheet.wires[(4, 0)], sheet.wires[(8, 2)])
        self.assertNotEqual(sheet.wires[(4, 0)], sheet.wires[(10, -2)])
        parts = [footprint("U1", "VCC", "in", "out", "GND"),
                 footprint("U2", "VCC", "in", "out", "GND"),
                 footprint("C1", "VCC", "GND"), footprint("C2", "VCC", "GND")]
        result = hints(self.root, parts, [""] * len(parts))
        self.assertEqual(result["owners"], [
            {"part": 2, "pin": 0, "owner": 0, "ownerPin": 0},
            {"part": 3, "pin": 0, "owner": 1, "ownerPin": 0},
        ])
        weights = {(edge["a"], edge["b"]): edge["weight"] for edge in result["near"]}
        self.assertGreater(weights[0, 2], weights[1, 2])
        self.assertEqual(result["sheets"], [])

    def test_reused_sheet_annotations_and_path_match_combine_units(self):
        self.write("""
          (sheet (uuid "left") (property "Sheetfile" "child.kicad_sch"))
          (sheet (uuid "right") (property "Sheet file" "child.kicad_sch"))
        """)
        chip_instances = """
          (instances
            (project "other" (path "/root/left" (reference "U99")))
            (project "demo" (path "/root/left" (reference "U1")) (path "/root/right" (reference "U2"))))
        """
        cap_instances = """
          (instances
            (project "demo" (path "/root/left" (reference "C1")) (path "/root/right" (reference "C2"))))
        """
        self.write(symbol("Chip", "chip", "3 1 0", "U99", "(unit 1) " + chip_instances) +
                   symbol("Chip", "power", "20 1 0", "U99", "(unit 2) " + chip_instances) +
                   symbol("Cap", "cap", "15 -2 0", "C99", cap_instances) +
                   '(wire (pts (xy 15 -2) (xy 19 -2)))',
                   self.root.with_name("child.kicad_sch"), uuid="child")
        self.assertEqual([s.path for s in load(self.root)], ["/root", "/root/left", "/root/right"])
        parts = [footprint("U1", "in", "out", "VCC", "GND"), footprint("U2", "in", "out", "VCC", "GND"),
                 footprint("C10", "VCC", "GND"), footprint("C2", "VCC", "GND")]
        result = hints(self.root, parts, ["/left/chip", "/root/right/chip", "/left/cap", ""])
        self.assertEqual(result["sheets"], [[0, 2], [1, 3]])
        self.assertEqual(result["owners"], [
            {"part": 2, "pin": 0, "owner": 0, "ownerPin": 2},
            {"part": 3, "pin": 0, "owner": 1, "ownerPin": 2},
        ])


if __name__ == "__main__":
    unittest.main()
