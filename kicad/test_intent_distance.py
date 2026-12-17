"""Saved-board checks for local connectivity and distance."""

import json
from pathlib import Path
import tempfile
import unittest

import pcbnew

from intent_check import report
from intent_distance import judge
from test_intent_check import B, F, claim, details, document, pad_spec, parts, small_pads, track
from test_zones_preflight import add_zone, board_with_pads, point
from route import save


def via(board, net, x, y):
    item = pcbnew.PCB_VIA(board)
    item.SetNet(board.FindNet(net))
    item.SetPosition(point(x, y))
    item.SetLayerPair(F, B)
    item.SetWidth(500000)
    item.SetDrill(250000)
    board.Add(item)


class DistanceTests(unittest.TestCase):
    def saved(self, board, *claims):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "local.kicad_pcb"
            save(board, path)
            return report(path, document(*claims))["rows"]

    def test_shared_distance_vectors(self):
        path = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "intent-distance.json"
        for case in json.loads(path.read_text()):
            with self.subTest(case=case):
                status, _, over = judge(case["measuredMm"], case)
                self.assertEqual(status, case["status"])
                self.assertAlmostEqual(over, case["overTolerance"])

    def test_owner_route_length_and_via_are_separate_from_pad_spacing(self):
        board = board_with_pads(("VDD", 3, 8, False), ("VDD", 11, 8, True), ("GND", 3, 10, False))
        small_pads(board)
        a, b, g = (list(f.Pads())[0] for f in parts(board))
        b.SetSize(point(1.4, 1.4))
        ground = pcbnew.PAD(a.GetParentFootprint())
        ground.SetNumber("2")
        ground.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
        ground.SetLayerSet(pcbnew.PAD.SMDMask())
        ground.SetPosition(g.GetPosition())
        ground.SetSize(point(0.2, 0.2))
        ground.SetNet(board.FindNet("GND"))
        a.GetParentFootprint().Add(ground)
        track(board, "VDD", (3, 8), (3, 6))
        track(board, "VDD", (3, 6), (7, 6))
        via(board, "VDD", 7, 6)
        track(board, "VDD", (7, 6), (11, 6), layer=B)
        track(board, "VDD", (11, 6), (11, 8), layer=B)
        via(board, "GND", 5, 10)
        owner = claim("decoupling", net="VDD", capacitor=pad_spec(a, True), target=pad_spec(b), targetMm=8)
        result, = self.saved(board, owner)
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["measuredMm"], 8)
        self.assertEqual([d["part"] for d in details(result, "pad")], ["U1", "U2"])
        path, = details(result, "path")
        self.assertEqual(path["planarLengthMm"], 12)
        self.assertEqual([p["position"] for p in path["vias"]], [dict(x=7, y=6)])
        self.assertNotIn("lengthMm", path)
        ground, = details(result, "return-loop")[0]["pads"]
        self.assertEqual(ground["nearestGround"]["distanceMm"], 2)
        self.assertIn("return loop is not judged", result["reason"])

    def test_relationship_needs_connected_pads_and_pour_has_no_length(self):
        board = board_with_pads(("N", 3, 8, False), ("N", 8, 8, False))
        a, b = (list(f.Pads())[0] for f in parts(board))
        relationship = claim("relationship", purpose="test", relation="near", a=pad_spec(a, True), b=pad_spec(b), targetMm=5)
        made_up_pad = {**relationship, "a": {**relationship["a"], "pad": "2"}}
        body = {**relationship, "a": {"partId": relationship["a"]["partId"]}, "targetMm": 3}
        opened, absent, body_only = self.saved(board, relationship, made_up_pad, body)
        self.assertEqual([r["status"] for r in (opened, absent, body_only)], ["failed", "unknown", "unknown"])
        self.assertAlmostEqual(body_only["measuredMm"], 1.81)
        zone = add_zone(board, "N", "Rail", [F], 0, (2, 7, 9, 9))
        zone.SetFilledPolysList(F, zone.Outline())
        zone.SetIsFilled(True)
        result, short = self.saved(board, relationship, {**relationship, "targetMm": 4})
        self.assertEqual([result["status"], short["status"]], ["passed", "failed"])
        path, = details(result, "path")
        self.assertEqual(path["link"], "pour")
        self.assertIn("joined by a pour", result["reason"])
        self.assertNotIn("planarLengthMm", path)

    def test_apart_measures_pads_on_different_nets_without_a_path(self):
        board = board_with_pads(("N", 3, 8, False), ("M", 8, 8, False))
        a, b = (list(f.Pads())[0] for f in parts(board))
        apart = claim("relationship", purpose="test", relation="apart", a=pad_spec(a), b=pad_spec(b), targetMm=4)
        passed, failed = self.saved(board, apart, {**apart, "targetMm": 6})
        self.assertEqual([passed["status"], failed["status"]], ["passed", "failed"])
        self.assertEqual(passed["measuredMm"], 5)
        self.assertFalse(details(passed, "path"))
