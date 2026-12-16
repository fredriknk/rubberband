"""Run with KiCad's Python using python -m unittest discover -s kicad -p test_rectangle.py."""

from pathlib import Path
import tempfile
import unittest

import pcbnew

from areas import owned_areas
from export import outline
from rectangle import MM, corner_holes, rectangle, screw_hole, trimmed
from resize import resize


def at(x, y):
    return pcbnew.VECTOR2I(round(x * MM), round(y * MM))


def rect(parent, layer, a, b):
    s = pcbnew.PCB_SHAPE(parent)
    s.SetShape(pcbnew.SHAPE_T_RECT)
    s.SetLayer(layer)
    s.SetStart(at(*a))
    s.SetEnd(at(*b))
    parent.Add(s)


def copper_free(board, a, b):
    z = pcbnew.ZONE(board)
    z.SetIsRuleArea(True)
    z.SetDoNotAllowZoneFills(True)
    z.SetLayerSet(pcbnew.LSET.AllCuMask())
    z.Outline().NewOutline()
    for x, y in (a, (b[0], a[1]), b, (a[0], b[1])):
        z.Outline().Append(at(x, y))
    board.Add(z)


class RectangleTests(unittest.TestCase):
    def test_holes_take_the_nearest_free_corner(self):
        got = corner_holes({"a": (3, 3), "b": (3, 28), "c": (113, 3), "d": (79, 28)}, (0, 0, 116, 31), (0, 0, 50, 40))
        self.assertEqual(got, {"a": (3, 3), "b": (3, 37), "c": (47, 3), "d": (47, 37)})

    def test_strip_in_front_of_a_module_follows_it(self):
        mm = lambda *v: tuple(round(x * MM) for x in v)
        self.assertEqual(trimmed(mm(24, 0, 66, 6), mm(31.5, 5.9, 57, 69)), (0, mm(31.5, 0, 57, 6)))
        self.assertIsNone(trimmed(mm(24, 0, 66, 6), mm(31.5, 9, 57, 69)))

    def test_corner_holes_are_an_option(self):
        board = pcbnew.BOARD()
        rect(board, pcbnew.Edge_Cuts, (0, 0), (60, 40))
        old, _ = screw_hole(board, 1, "M3")
        with tempfile.TemporaryDirectory() as folder:
            source, out = Path(folder) / "a.kicad_pcb", Path(folder) / "b.kicad_pcb"
            pcbnew.SaveBoard(str(source), board, True)
            data = {"parts": [old], "outline": [], "holes": [], "starts": {"human": [{"x": 0, "y": 0, "rot": 0}]}}
            none = rectangle(source, data, out, 30, 25, "none")
            self.assertEqual((none["parts"], len(pcbnew.LoadBoard(str(out)).GetFootprints())), ([], 0))
            new = rectangle(source, data, out, 30, 25, "M2")
            spots = {(p["x"], p["y"]) for p in new["starts"]["human"]}
            self.assertEqual(spots, {(2.2, 2.2), (27.8, 2.2), (2.2, 22.8), (27.8, 22.8)})
            placed = pcbnew.LoadBoard(str(out))
            self.assertEqual({(f.GetPosition().x / MM, f.GetPosition().y / MM) for f in placed.GetFootprints()}, spots)
            # They follow the corners when the board shrinks.
            resize(placed, 10 * MM, 5 * MM)
            self.assertEqual({(f.GetPosition().x / MM, f.GetPosition().y / MM) for f in placed.GetFootprints()},
                             {(2.2, 2.2), (17.8, 2.2), (2.2, 17.8), (17.8, 17.8)})

    def test_outline_cutout_and_copper_free_areas(self):
        board = pcbnew.BOARD()
        rect(board, pcbnew.Edge_Cuts, (0, 0), (60, 40))
        rect(board, pcbnew.Edge_Cuts, (50, 30), (55, 35))
        module = pcbnew.FOOTPRINT(board)
        module.SetReference("U1")
        board.Add(module)
        module.SetPosition(at(20, 10))
        rect(module, pcbnew.F_CrtYd, (10, 0), (30, 20))
        copper_free(board, (0, 0), (40, 6))  # wider than the module: trimmed to it
        copper_free(board, (45, 30), (46, 31))  # belongs to the old cutout
        part = {"id": module.m_Uuid.AsString(), "ref": "U1", "overhangs": 4, "beyond": 2}
        with tempfile.TemporaryDirectory() as folder:
            source, out = Path(folder) / "a.kicad_pcb", Path(folder) / "b.kicad_pcb"
            pcbnew.SaveBoard(str(source), board, True)
            data = rectangle(source, {"parts": [part], "outline": [], "holes": [[]],
                                      "starts": {"human": [{"x": 20, "y": 10, "rot": 0}]}}, out, 30, 25)
            result = pcbnew.LoadBoard(str(out))
        ring, holes = outline(result)
        self.assertEqual({(p["x"], p["y"]) for p in ring}, {(0, 0), (30, 0), (30, 25), (0, 25)})
        self.assertEqual({(p["x"], p["y"]) for p in data["outline"]}, {(0, 0), (30, 0), (30, 25), (0, 25)})
        self.assertEqual((holes, data["holes"]), ([], []))
        (owner, _), = owned_areas(result)
        self.assertEqual(owner.GetReference(), "U1")
        self.assertEqual(set(data["parts"][0]), {"id", "ref"})
        zone, = result.Zones()
        box = zone.Outline().BBox()
        self.assertAlmostEqual(box.GetWidth() / MM, 20, delta=0.2)
        self.assertAlmostEqual(box.GetHeight() / MM, 6, delta=0.1)


if __name__ == "__main__":
    unittest.main()
