"""Run with KiCad's Python using python -m unittest discover -s kicad -p test_resize.py."""

import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import pcbnew

from constraints import check, load
from export import outline
from resize import ARC, CIRCLE, EDGE, MM, POLYGON, RECT, contours, resize, resize_file, vector


ROOT = Path(__file__).resolve().parents[1]


def shape(board, kind, start, end):
    graphic = pcbnew.PCB_SHAPE(board)
    graphic.SetShape(kind)
    graphic.SetLayer(EDGE)
    graphic.SetStartEnd(vector(tuple(round(p * MM) for p in start)), vector(tuple(round(p * MM) for p in end)))
    board.Add(graphic)
    return graphic


class ResizeTests(unittest.TestCase):
    def test_fixed_reference_and_resized_constraints(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "source.kicad_pcb"
            dst = Path(folder) / "resized.kicad_pcb"
            board = pcbnew.BOARD()
            shape(board, RECT, (0, 0), (20.000001, 20.000001))
            for ref, x, y in (("R1", 5, 5), ("R10", 7, 5), ("H1", 5, 15)):
                f = pcbnew.FOOTPRINT(board)
                f.SetReference(ref)
                f.SetPosition(vector((x * MM, y * MM)))
                board.Add(f)
                pad = pcbnew.PAD(f)
                pad.SetSize(vector((MM, MM)))
                pad.SetPosition(f.GetPosition())
                f.Add(pad)
            pcbnew.SaveBoard(str(src), board)
            limits = src.with_suffix(".rubberband.json")
            limits.write_text(json.dumps({
                "fixed": ["R1"], "roles": {"H1": "none"},
                "regions": {"R1": {"x0": 2, "y0": 2, "x1": 10, "y1": 10}},
                "keepouts": [{"x0": 12, "y0": 12, "x1": 16, "y1": 16,
                              "points": [{"x": 12, "y": 12}, {"x": 16, "y": 12}, {"x": 16, "y": 16}]}],
            }), encoding="utf-8")
            resize_file(src, dst, 4, 3, fixed_refs=("R1",), movable=("left", "top"))
            resized = pcbnew.LoadBoard(str(dst))
            self.assertEqual({f.GetReference(): tuple(f.GetPosition()) for f in resized.GetFootprints()},
                             {"R1": (9 * MM, 8 * MM), "R10": (7 * MM, 5 * MM), "H1": (5 * MM, 15 * MM)})
            outer = contours(resized)[0]
            self.assertEqual((max(x for x, _ in outer), max(y for _, y in outer)), (20 * MM + 1, 20 * MM + 1))
            data = load(dst.with_suffix(".rubberband.json"))
            self.assertAlmostEqual(data["regions"]["R1"]["x0"], 6, places=6)
            self.assertAlmostEqual(data["keepouts"][0]["points"][0]["y"], 12, places=6)
            self.assertEqual(check(resized, pcbnew.LoadBoard(str(dst)), data), [])
            self.assertIn("fixed", {e["rule"] for e in check(resized, pcbnew.LoadBoard(str(src)), data)})

    def test_rule_area_loses_the_strip_and_holes_inside_it(self):
        board = pcbnew.BOARD()
        shape(board, RECT, (0, 0), (20, 20))
        area = pcbnew.ZONE(board)
        area.SetIsRuleArea(True)
        board.Add(area)
        outline = area.Outline()
        outline.NewOutline()
        for x, y in [(4, 4), (16, 4), (16, 16), (4, 16)]:
            outline.Append(x * MM, y * MM)
        outline.NewHole(0)
        for x, y in [(5, 5), (5, 9), (15, 9), (15, 5)]:
            outline.Append(x * MM, y * MM, 0, 0)
        outline.NewHole(0)
        for x, y in [(9, 12), (9, 14), (11, 14), (11, 12)]:
            outline.Append(x * MM, y * MM, 0, 1)
        data = resize(board, 5 * MM, 4 * MM, movable=("left", "bottom"))
        self.assertEqual(outline.HoleCount(0), 1)
        self.assertEqual({tuple(outline.CHole(0, 0).CPoint(i)) for i in range(4)},
                         {(10 * MM, 5 * MM), (10 * MM, 9 * MM), (15 * MM, 5 * MM), (15 * MM, 9 * MM)})
        self.assertEqual(data["keepoutOwners"], {area.m_Uuid.AsString(): None})

    def test_rectangle_circle_and_fixed_footprints(self):
        board = pcbnew.BOARD()
        shape(board, RECT, (0, 0), (20, 20))
        circle = shape(board, CIRCLE, (15, 6), (16, 6))
        foot = pcbnew.FOOTPRINT(board)
        foot.SetReference("U1")
        foot.SetLocked(True)
        foot.SetPosition(vector((16 * MM, 16 * MM)))
        board.Add(foot)
        mount = pcbnew.FOOTPRINT(board)
        mount.SetReference("H1")
        mount.SetValue("MountingHole")
        mount.SetPosition(vector((4 * MM, 16 * MM)))
        pad = pcbnew.PAD(mount)
        pad.SetAttribute(pcbnew.PAD_ATTRIB_NPTH)
        pad.SetSize(vector((MM, MM)))
        pad.SetDrillSize(vector((MM, MM)))
        pad.SetPosition(mount.GetPosition())
        mount.Add(pad)
        board.Add(mount)

        resize(board, 3 * MM, 4 * MM)
        outer, hole = contours(board)
        self.assertEqual(max(x for x, _ in outer), 17 * MM)
        self.assertEqual(max(y for _, y in outer), 16 * MM)
        self.assertTrue(hole)
        self.assertEqual(circle.GetCenter(), vector((12 * MM, 6 * MM)))
        self.assertEqual(circle.GetRadius(), MM)
        self.assertEqual(foot.GetPosition(), vector((13 * MM, 12 * MM)))
        self.assertEqual(mount.GetPosition(), vector((4 * MM, 12 * MM)))

    def test_spanning_cutout_blocks_the_moving_edge(self):
        board = pcbnew.BOARD()
        shape(board, RECT, (0, 0), (20, 20))
        shape(board, CIRCLE, (10, 6), (12, 6))
        with self.assertRaisesRegex(ValueError, "fixed feature|cutout"):
            resize(board, 9 * MM, 0)
        self.assertEqual(max(x for x, _ in contours(board)[0]), 20 * MM)

    def test_polygon_notch_moves_with_its_side(self):
        board = pcbnew.BOARD()
        graphic = pcbnew.PCB_SHAPE(board)
        graphic.SetShape(POLYGON)
        graphic.SetLayer(EDGE)
        graphic.SetPolyPoints([vector((x * MM, y * MM)) for x, y in
                               [(0, 0), (30, 0), (30, 9), (18, 9), (18, 24), (0, 24)]])
        board.Add(graphic)
        resize(board, 4 * MM, 3 * MM)
        self.assertEqual({(x / MM, y / MM) for x, y in contours(board)[0]},
                         {(0, 0), (26, 0), (26, 9), (14, 9), (14, 21), (0, 21)})

    def test_standalone_preserves_project_and_source(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "source.kicad_pcb"
            dst = Path(folder) / "resized.kicad_pcb"
            board = pcbnew.BOARD()
            shape(board, RECT, (0, 0), (20, 20))
            self.assertTrue(pcbnew.SaveBoard(str(src), board))
            original = src.read_bytes()
            src.with_suffix(".kicad_pro").write_text("{}", encoding="utf-8")
            resize_file(src, dst, 3, 2)
            self.assertEqual(src.read_bytes(), original)
            self.assertEqual(dst.with_suffix(".kicad_pro").read_text(encoding="utf-8"), "{}")
            with self.assertRaisesRegex(ValueError, "overwrite"):
                resize_file(src, src, 1, 1)

    @unittest.skipUnless(os.environ.get("RUBBERBAND_EXAMPLES"), "RUBBERBAND_EXAMPLES is missing")
    def test_esp32_outline_matches_typescript(self):
        source = (Path(os.environ["RUBBERBAND_EXAMPLES"]) /
                  "led_badge/layouts/esp32_minimal/esp32_minimal.kicad_pcb")
        if not source.is_file():
            self.skipTest(f"missing example {source}")
        board = pcbnew.LoadBoard(str(source))
        before = [g.GetRadius() for g in board.GetDrawings()
                  if isinstance(g, pcbnew.PCB_SHAPE) and g.GetLayer() == EDGE and g.GetShape() == ARC]
        with tempfile.TemporaryDirectory() as folder:
            dst = Path(folder) / "resized.kicad_pcb"
            resize_file(source, dst, 3, 2)
            board = pcbnew.LoadBoard(str(dst))
        after = [g.GetRadius() for g in board.GetDrawings()
                 if isinstance(g, pcbnew.PCB_SHAPE) and g.GetLayer() == EDGE and g.GetShape() == ARC]
        self.assertEqual(sorted(before), sorted(after))
        expected = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", """
            import { readFileSync } from 'node:fs';
            import { shrinkBoard } from './src/engine/shrink.ts';
            const b = JSON.parse(readFileSync('boards/esp32.json', 'utf8'));
            console.log(JSON.stringify(shrinkBoard(b, 3, 2).outline));
        """], cwd=ROOT, text=True))
        actual = outline(board)[0]
        for a, b in [(actual, expected), (expected, actual)]:
            for p in a:
                self.assertLessEqual(min(math.hypot(p["x"] - q["x"], p["y"] - q["y"]) for q in b), 0.01)
