"""Run with KiCad's Python: python -B -m unittest discover -s kicad -p test_route.py."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

import pcbnew

import route


HERE = Path(__file__).resolve().parent
EXAMPLES = os.environ.get("RUBBERBAND_EXAMPLES")
FREEROUTING = os.environ.get("FREEROUTING")
ESP32 = "led_badge/layouts/esp32_minimal/esp32_minimal.kicad_pcb"


@unittest.skipUnless(EXAMPLES and FREEROUTING, "set RUBBERBAND_EXAMPLES and FREEROUTING")
class RouteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.source = Path(EXAMPLES) / ESP32
        self.project = self.source.with_suffix(".kicad_pro")

    def script(self, name, *args):
        return subprocess.run(
            [sys.executable, "-B", str(HERE / name), *map(str, args)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
            env={**os.environ, "TEMP": str(self.work), "TMP": str(self.work)},
        )

    def test_human_routing_is_repeatable_and_renderable(self):
        original = self.source.read_bytes(), self.project.read_bytes()
        scores = []
        for i, options in enumerate(((), ("--keep-work",))):
            output = self.work / f"human{i}.kicad_pcb"
            proc = self.script("route.py", self.source, output, "--tool", FREEROUTING,
                               "--reference", self.source, "--json", *options)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            result = json.loads(proc.stdout)
            scores.append({k: v for k, v in result.items() if k not in {"seconds", "work"}})
            self.assertEqual(output.with_suffix(".kicad_pro").read_bytes(), original[1])
            if options:
                self.assertTrue((Path(result["work"]) / "router.log").is_file())
            else:
                self.assertNotIn("work", result)
                self.assertEqual(list(self.work.glob("rubberband-route-*")), [])

        self.assertEqual(scores[0], scores[1])
        self.assertEqual((result["score"], result["unrouted"], result["violations"], result["vias"]),
                         (172.2, 0, 0, 11))
        self.assertEqual((self.source.read_bytes(), self.project.read_bytes()), original)

        svg = self.work / "routed.svg"
        proc = self.script("render.py", svg, f"Human & best={output}")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        root = ElementTree.parse(svg).getroot()
        ns = "{http://www.w3.org/2000/svg}"
        group = root.find(ns + "g")
        self.assertEqual(group.find(ns + "text").text, "Human & best")
        pours = [i for i, item in enumerate(group) if item.get("fill-opacity") == ".13"]
        tracks = [i for i, item in enumerate(group) if item.tag == ns + "line"]
        self.assertTrue(pours and tracks)
        self.assertLess(max(pours), min(tracks))

    def test_edge_and_overlap_are_new_faults_with_the_same_pour_outline(self):
        reference = self.work / "reference.kicad_pcb"
        route.prepare(self.source, reference, self.project)
        excused = route.drc(reference, self.work)[1]
        template = pcbnew.LoadBoard(str(reference))
        expected_outline = next(iter(template.Zones())).Outline().Format()
        for case in ("edge", "overlap"):
            with self.subTest(case=case):
                board = pcbnew.LoadBoard(str(self.source))
                footprints = {f.GetReference(): f for f in board.GetFootprints()}
                moved = footprints["R6"]
                if case == "edge":
                    edge = pcbnew.SHAPE_POLY_SET()
                    self.assertTrue(board.GetBoardPolygonOutlines(edge, True))
                    box = edge.BBox()
                    pad_top = min(p.GetBoundingBox().GetTop() for p in moved.Pads())
                    moved.Move(pcbnew.VECTOR2I(
                        box.GetCenter().x - moved.GetPosition().x,
                        box.GetTop() + 100_000 - pad_top,
                    ))
                    kind = "copper_edge_clearance"
                else:
                    other = footprints["R7"]
                    moved.SetOrientationDegrees(other.GetOrientationDegrees())
                    moved.SetPosition(other.GetPosition())
                    kind = "shorting_items"
                # Force preparation to use the reference pour, even if the layout has none.
                for zone in list(board.Zones()):
                    board.Delete(zone)
                candidate = self.work / f"{case}.kicad_pcb"
                bare = self.work / f"{case}-bare.kicad_pcb"
                route.save(board, candidate)
                route.prepare(candidate, bare, self.project, template)
                prepared = pcbnew.LoadBoard(str(bare))
                zone = next(iter(prepared.Zones()))
                self.assertEqual(zone.Outline().Format(), expected_outline)
                faults = route.drc(bare, self.work)[1] - excused
                self.assertTrue(any(k == kind and any(ref == "R6" for ref, _ in items)
                                    for k, items in faults), faults)

    def test_cutout_and_no_ground(self):
        board = pcbnew.LoadBoard(str(self.source))
        edge = pcbnew.SHAPE_POLY_SET()
        self.assertTrue(board.GetBoardPolygonOutlines(edge, True))
        center = edge.BBox().GetCenter()
        cutout = pcbnew.PCB_SHAPE()
        cutout.SetShape(pcbnew.SHAPE_T_RECT)
        cutout.SetLayer(pcbnew.Edge_Cuts)
        cutout.SetStart(center - pcbnew.VECTOR2I(500_000, 500_000))
        cutout.SetEnd(center + pcbnew.VECTOR2I(500_000, 500_000))
        board.Add(cutout)
        island = pcbnew.PCB_SHAPE()
        island.SetShape(pcbnew.SHAPE_T_RECT)
        island.SetLayer(pcbnew.Edge_Cuts)
        island.SetStart(edge.BBox().GetOrigin() - pcbnew.VECTOR2I(4_000_000, 0))
        island.SetEnd(edge.BBox().GetOrigin() - pcbnew.VECTOR2I(2_000_000, -2_000_000))
        board.Add(island)
        ground_pads = [pad for pad in board.GetPads() if pad.GetNetname() == "gnd"]
        self.assertGreater(len(ground_pads), 2)
        alternate = pcbnew.NETINFO_ITEM(board, "AGND")
        board.Add(alternate)
        ground_pads[0].SetNet(alternate)
        self.assertEqual(route.repour(board), 2)
        output = self.work / "cutout.kicad_pcb"
        route.save(board, output)
        board = pcbnew.LoadBoard(str(output))
        self.assertEqual(sorted(z.Outline().HoleCount(0) for z in board.Zones()), [0, 1])
        self.assertEqual({z.GetNetname() for z in board.Zones()}, {"gnd"})
        for pad in board.GetPads():
            if route.GROUND.search(pad.GetNetname()):
                pad.SetNetCode(0)
        self.assertEqual(route.repour(board), 0)
        self.assertEqual(list(board.Zones()), [])

    def test_router_timeout_does_not_import_its_partial_session(self):
        bare = self.work / "bare.kicad_pcb"
        shutil.copyfile(self.source, bare)
        routed = self.work / "routed.kicad_pcb"

        def partial_session(*args, **kwargs):
            (self.work / "board.ses").write_text("(session", encoding="utf-8")
            return "timeout"

        args = SimpleNamespace(tool=FREEROUTING, passes=1, threads=1, timeout=1)
        with patch.object(route, "run", side_effect=partial_session), patch.object(
            pcbnew, "ImportSpecctraSES", side_effect=AssertionError("must not import a partial session")
        ):
            self.assertEqual(route.freerouting(args, bare, routed, self.work), "timeout")
        self.assertFalse(routed.exists())


if __name__ == "__main__":
    unittest.main()
