"""Run with KiCad's Python: python -m unittest discover -s kicad."""

import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import pcbnew

from check import pad_conflicts


HERE = Path(__file__).resolve().parent
EXAMPLES = os.environ.get("RUBBERBAND_EXAMPLES")
BOARDS = {
    "esp32": "led_badge/layouts/esp32_minimal/esp32_minimal.kicad_pcb",
    "aipin": "ai-pin/layouts/default/default.kicad_pcb",
    "espaper": "hivehaus/src/products/espaper/layouts/default/default.kicad_pcb",
}


def run_script(script, *args):
    return subprocess.run([sys.executable, str(HERE / script), *map(str, args)],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")


def by_uuid(board):
    return {footprint.m_Uuid.AsString(): footprint for footprint in board.GetFootprints()}


class PadGeometryTests(unittest.TestCase):
    def test_polygon_overlap_and_strict_clearance(self):
        def square(part, net, x):
            ring = pcbnew.SHAPE_LINE_CHAIN()
            for dx, y in [(0, 0), (100_000, 0), (100_000, 100_000), (0, 100_000)]:
                ring.Append(pcbnew.VECTOR2I(x + dx, y))
            ring.SetClosed(True)
            shape = pcbnew.SHAPE_POLY_SET(ring)
            return part, net, shape, shape.BBox()

        for offset, part, net, expected in [
            (99_999, 1, 2, (1, 1)),
            (100_000, 1, 2, (0, 1)),
            (249_999, 1, 2, (0, 1)),
            (250_000, 1, 2, (0, 0)),
            (99_999, 0, 2, (0, 0)),
            (249_999, 1, 1, (0, 0)),
        ]:
            with self.subTest(offset=offset, part=part, net=net):
                self.assertEqual(pad_conflicts([square(0, 1, 0), square(part, net, offset)]), expected)


@unittest.skipUnless(EXAMPLES and Path(EXAMPLES).is_dir(), "RUBBERBAND_EXAMPLES is missing")
class KiCadTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp = Path(temporary.name)
        self.pose_path = self.temp / "poses.json"
        self.out = self.temp / "placed.kicad_pcb"

    def source(self, name):
        path = Path(EXAMPLES) / BOARDS[name]
        if not path.is_file():
            self.skipTest(f"missing example {path}")
        return path

    def fixture(self, name):
        return json.loads((HERE.parent / "boards" / f"{name}.json").read_text(encoding="utf-8"))

    def apply(self, src, poses, *flags, out=None):
        self.pose_path.write_text(json.dumps({"poses": poses}), encoding="utf-8")
        return run_script("apply.py", src, self.pose_path, out or self.out, *flags)

    def assert_success(self, process):
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)

    def assert_round_trip(self, name, fixture, targets, original=None):
        original = original or self.source(name)
        self.assert_success(self.apply(original, targets))
        export = self.temp / "export.json"
        self.assert_success(run_script("export.py", name, export, self.out))
        result = json.loads(export.read_text(encoding="utf-8"))
        result_poses = dict(zip((part["id"] for part in result["parts"]), result["starts"]["human"]))
        board = pcbnew.LoadBoard(str(self.out))
        footprints = by_uuid(board)
        for part in fixture["parts"]:
            uuid = part["id"]
            if uuid not in targets:
                continue
            with self.subTest(board=name, ref=part["ref"]):
                target = targets[uuid]
                actual = result_poses[uuid]
                for axis in ("x", "y"):
                    self.assertAlmostEqual(actual[axis], target[axis], delta=0.01)
                self.assertAlmostEqual(math.remainder(actual["rot"] - target["rot"], 360),
                                       0, delta=0.001)
                footprint = footprints[uuid]
                self.assertEqual(footprint.IsFlipped(), part["side"] == "B")
                cosine, sine = math.cos(math.radians(target["rot"])), math.sin(math.radians(target["rot"]))
                actual_pads = list(footprint.Pads())
                self.assertEqual(len(actual_pads), len(part["pads"]))
                for pad, actual_pad in zip(part["pads"], actual_pads):
                    self.assertEqual(actual_pad.GetNumber(), pad["num"])
                    expected_x = target["x"] + cosine * pad["x"] + sine * pad["y"]
                    expected_y = target["y"] - sine * pad["x"] + cosine * pad["y"]
                    position = actual_pad.GetPosition()
                    self.assertLessEqual(math.hypot(position.x / 1e6 - expected_x,
                                                   position.y / 1e6 - expected_y), 0.01)

    def test_export_marks_parts_that_hang_over_an_edge(self):
        export = self.temp / "export.json"
        for name, expected in (("aipin", ["LED1"]), ("esp32", [])):  # LED1 shines through a cutout
            self.assert_success(run_script("export.py", name, export, self.source(name)))
            parts = json.loads(export.read_text(encoding="utf-8"))["parts"]
            self.assertEqual([p["ref"] for p in parts if p.get("overhangs")], expected)

    def test_export_blocks_both_sides_of_an_antenna_keep_out(self):
        board = pcbnew.LoadBoard(str(self.source("esp32")))
        module = next(f for f in board.GetFootprints() if f.GetReference() == "U2")
        center = module.GetPosition()
        zone = pcbnew.ZONE(module)
        zone.SetIsRuleArea(True)
        zone.SetDoNotAllowFootprints(True)
        zone.SetLayerSet(pcbnew.LSET.AllCuMask(2))
        zone.Outline().NewOutline()
        for x, y in ((-9, -16), (9, -16), (9, -10), (-9, -10)):
            zone.Outline().Append(center.x + round(x * 1e6), center.y + round(y * 1e6))
        module.Add(zone)
        source, export = self.temp / "antenna.kicad_pcb", self.temp / "export.json"
        pcbnew.SaveBoard(str(source), board, True)
        self.assert_success(run_script("export.py", "antenna", export, source))
        part = next(p for p in json.loads(export.read_text(encoding="utf-8"))["parts"] if p["ref"] == "U2")
        self.assertIn({"x0": -9, "y0": -16, "x1": 9, "y1": -10}, part["through"])

    def test_antenna_area_on_the_board_moves_with_its_module(self):
        source, poses, export = self.source("aipin"), self.temp / "poses.json", self.temp / "export.json"
        self.assert_success(run_script("export.py", "aipin", export, source))
        before = next(p for p in json.loads(export.read_text(encoding="utf-8"))["parts"] if p["ref"] == "U2")
        poses.write_text(json.dumps({"poses": {before["id"]: {"x": 130, "y": 95, "rot": 90}}}), encoding="utf-8")
        self.assert_success(run_script("apply.py", source, poses, self.out))
        self.assert_success(run_script("export.py", "aipin", export, self.out))
        after = next(p for p in json.loads(export.read_text(encoding="utf-8"))["parts"] if p["ref"] == "U2")
        self.assertTrue(before["through"])
        for a, b in zip(before["through"], after["through"], strict=True):
            for side in a:
                self.assertAlmostEqual(a[side], b[side], delta=0.001)

    def test_scramble_round_trips(self):
        for name in BOARDS:
            with self.subTest(board=name):
                fixture = self.fixture(name)
                targets = dict(zip((part["id"] for part in fixture["parts"]), fixture["starts"]["scramble1"]))
                self.assert_round_trip(name, fixture, targets)

    def test_oblique_rotations_on_both_sides(self):
        board = pcbnew.LoadBoard(str(self.source("aipin")))
        footprint = next(f for f in board.GetFootprints() if not f.IsFlipped()
                         and any(p.GetPosition() != f.GetPosition() for p in f.Pads()))
        footprint.Flip(footprint.GetPosition(), pcbnew.FLIP_DIRECTION_LEFT_RIGHT)
        original = self.temp / "with-back-pad.kicad_pcb"
        self.assertTrue(pcbnew.SaveBoard(str(original), board, True))
        baseline = self.temp / "baseline.json"
        self.assert_success(run_script("export.py", "aipin", baseline, original))
        fixture = json.loads(baseline.read_text(encoding="utf-8"))
        targets = {}
        for side, rotation in [("F", 45), ("B", 135)]:
            part, human = next((part, pose) for part, pose in zip(fixture["parts"], fixture["starts"]["human"])
                               if part["side"] == side and any(p["x"] or p["y"] for p in part["pads"]))
            targets[part["id"]] = dict(human, x=human["x"] + 0.7, y=human["y"] - 0.3, rot=rotation)
        self.assert_round_trip("aipin", fixture, targets, original)

    def test_apply_refusals(self):
        src = self.source("esp32")
        uid = self.fixture("esp32")["parts"][0]["id"]
        pose = {"x": 10, "y": 20, "rot": 0}
        for poses, message in [
            ({"unknown": pose}, "unknown footprint UUID"),
            ({uid: dict(pose, x=float("nan"))}, "x must be a finite number"),
            ({uid: dict(pose, rot=float("inf"))}, "rot must be a finite number"),
            ({uid: dict(pose, y=True)}, "y must be a finite number"),
        ]:
            with self.subTest(message=message):
                process = self.apply(src, poses)
                self.assertNotEqual(process.returncode, 0)
                self.assertIn(message, process.stderr)
                self.assertFalse(self.out.exists())
        process = self.apply(src, {uid: pose}, out=src)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("separate from the input board", process.stderr)

    def test_locked_movement_requires_override(self):
        board = pcbnew.LoadBoard(str(self.source("esp32")))
        uid, footprint = next(iter(by_uuid(board).items()))
        footprint.SetLocked(True)
        src = self.temp / "locked.kicad_pcb"
        self.assertTrue(pcbnew.SaveBoard(str(src), board, True))
        pose = {"x": footprint.GetPosition().x / 1e6 + 1, "y": footprint.GetPosition().y / 1e6,
                "rot": footprint.GetOrientationDegrees()}
        process = self.apply(src, {uid: pose})
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("--move-locked", process.stderr)
        self.assertFalse(self.out.exists())
        self.assert_success(self.apply(src, {uid: pose}, "--move-locked"))
        placed = pcbnew.LoadBoard(str(self.out))
        self.assertTrue(by_uuid(placed)[uid].IsLocked())
        self.assertAlmostEqual(by_uuid(placed)[uid].GetPosition().x / 1e6, pose["x"])

    def test_routing_warning_and_clear(self):
        src = self.source("esp32")
        original = pcbnew.LoadBoard(str(src))
        tracks = list(original.GetTracks())
        vias = sum(isinstance(track, pcbnew.PCB_VIA) for track in tracks)
        filled = sum(zone.IsFilled() for zone in original.Zones())
        self.assertGreater(len(tracks) - vias, 0)
        self.assertGreater(vias, 0)
        self.assertGreater(filled, 0)
        fixture = self.fixture("esp32")
        targets = {fixture["parts"][0]["id"]: fixture["starts"]["scramble1"][0]}
        warning = self.apply(src, targets)
        self.assert_success(warning)
        self.assertIn(f"{len(tracks) - vias} tracks, {vias} vias, {filled} filled zones", warning.stderr)
        preserved = pcbnew.LoadBoard(str(self.out))
        self.assertEqual(len(preserved.GetTracks()), len(tracks))
        self.assertEqual(sum(zone.IsFilled() for zone in preserved.Zones()), filled)
        self.assert_success(self.apply(src, targets, "--clear-routing"))
        cleared = pcbnew.LoadBoard(str(self.out))
        self.assertEqual(len(cleared.GetTracks()), 0)
        self.assertEqual(len(cleared.Zones()), len(original.Zones()))
        self.assertFalse(any(zone.IsFilled() for zone in cleared.Zones()))

    def test_check_originals(self):
        for name, length, crossings in [("esp32", 85.292, 3), ("aipin", 289.367, 25), ("espaper", 374.136, 43)]:
            with self.subTest(board=name):
                process = run_script("check.py", self.source(name), "--json")
                self.assert_success(process)
                result = json.loads(process.stdout)
                self.assertAlmostEqual(result["length"], length, delta=0.001)
                self.assertEqual(result["crossings"], crossings)
                self.assertEqual(result["padOverlaps"], 0)
                self.assertEqual(result["padClearance"], 0)
                self.assertEqual(result["outside"], 0)


if __name__ == "__main__":
    unittest.main()
