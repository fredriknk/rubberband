"""Run with KiCad's Python using python -m unittest discover -s kicad -p test_rectangle.py."""

from pathlib import Path
import tempfile
import unittest

import pcbnew

from areas import owned_areas
from export import local, outline
from rectangle import MM, corner_holes, rectangle, screw_hole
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
    return z


def zone_origins(board):
    return {z.GetZoneName(): (z.Outline().BBox().GetLeft(), z.Outline().BBox().GetTop())
            for z in board.Zones()}


class RectangleTests(unittest.TestCase):
    def test_slotted_pads_block_both_sides_of_the_board(self):
        board = pcbnew.BOARD()
        part = pcbnew.FOOTPRINT(board)
        for number, x, attribute, drill in ((1, 0, pcbnew.PAD_ATTRIB_PTH, (1, 1)), (2, 5, pcbnew.PAD_ATTRIB_PTH, (2.1, 1.8)),
                                            (3, 10, pcbnew.PAD_ATTRIB_NPTH, (1, 2)), (4, 15, pcbnew.PAD_ATTRIB_SMD, (0, 0))):
            pad = pcbnew.PAD(part)
            pad.SetNumber(str(number))
            pad.SetAttribute(attribute)
            pad.SetShape(pcbnew.PAD_SHAPE_RECT)
            pad.SetSize(at(3, 4))
            pad.SetDrillSize(at(*drill))
            pad.SetPosition(at(x, 0))
            part.Add(pad)
        self.assertEqual(sorted(local(part, 0)[2], key=lambda b: b["x0"]), [{"x0": -1.5, "y0": -2, "x1": 1.5, "y1": 2}, {"x0": 3.5, "y0": -2, "x1": 6.5, "y1": 2},
                                             {"x0": 9.5, "y0": -1, "x1": 10.5, "y1": 1}])

    def test_holes_take_the_nearest_free_corner(self):
        got = corner_holes({"a": (3, 3), "b": (3, 28), "c": (113, 3), "d": (79, 28)}, (0, 0, 116, 31), (0, 0, 50, 40))
        self.assertEqual(got, {"a": (3, 3), "b": (3, 37), "c": (47, 3), "d": (47, 37)})

    def test_corner_holes_are_an_option(self):
        board = pcbnew.BOARD()
        rect(board, pcbnew.Edge_Cuts, (0, 0), (60, 40))
        old, hole = screw_hole(board, 1, "M3")
        hole.SetPosition(at(55, 35))
        copper_free(board, (54, 34), (56, 36)).SetZoneName("hole")
        copper_free(board, (53, 33), (57, 37)).SetZoneName("board")
        constraints = {"keepoutOwners": {"hole": "H1", "board": None}}
        with tempfile.TemporaryDirectory() as folder:
            source, out = Path(folder) / "a.kicad_pcb", Path(folder) / "b.kicad_pcb"
            pcbnew.SaveBoard(str(source), board, True)
            data = {"parts": [old], "outline": [], "holes": [], "starts": {"human": [{"x": 55, "y": 35, "rot": 0}]},
                    "constraints": constraints}
            rectangle(source, data, out, 30, 25)
            transformed = pcbnew.LoadBoard(str(out))
            self.assertEqual(zone_origins(transformed), {"hole": (24 * MM, 19 * MM), "board": (53 * MM, 33 * MM)})
            resize(transformed, 5 * MM, 4 * MM, constraints=constraints)
            self.assertEqual(zone_origins(transformed), {"hole": (19 * MM, 15 * MM), "board": (48 * MM, 29 * MM)})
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
        copper_free(board, (0, 0), (40, 6))  # partially overlaps the part
        copper_free(board, (45, 30), (46, 31))  # beside the old cutout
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
        self.assertEqual(owned_areas(result), [])
        self.assertEqual(set(data["parts"][0]), {"id", "ref"})
        self.assertEqual({z.Outline().BBox().GetWidth() / MM for z in result.Zones()}, {1, 40})


if __name__ == "__main__":
    unittest.main()
