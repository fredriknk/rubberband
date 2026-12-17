"""Small routed boards with hand-measured intent limits."""

from contextlib import redirect_stdout
from copy import deepcopy
from hashlib import sha256
from io import StringIO
import json
from math import asin, pi
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import pcbnew

import intent_check
import route
from intent_copper import uuid
from test_zones_preflight import add_zone, board_with_pads, point
from widen import widen


F, B = pcbnew.F_Cu, pcbnew.B_Cu


def track(board, net, a, b, width=0.2, layer=F, via_mid=None):
    t = pcbnew.PCB_ARC(board) if via_mid else pcbnew.PCB_TRACK(board)
    t.SetNet(board.FindNet(net))
    t.SetLayer(layer)
    t.SetWidth(pcbnew.FromMM(width))
    t.SetStart(point(*a))
    if via_mid:
        t.SetMid(point(*via_mid))
    t.SetEnd(point(*b))
    board.Add(t)
    return t


def parts(board):
    return sorted(board.GetFootprints(), key=lambda f: f.GetReference())


def pad_spec(pad, by_id=False):
    spec = dict(partId=uuid(pad.GetParentFootprint()), pad=pad.GetNumber())
    return {**spec, "padId": uuid(pad)} if by_id else spec


def document(*claims):
    return dict(version=1, digest="2" * 64, checks=list(claims))


def claim(kind, **fields):
    return dict(id=fields.get("net", kind), kind=kind, priority="required", decision="accepted", evidence=[], **fields)


def details(result, kind):
    return [d for d in result["details"] if d["type"] == kind]


def small_pads(board):
    for pad in board.GetPads():
        pad.SetSize(point(0.2, 0.2))


def pair(gap=0.35, layer=F, detour=False, opened=False, swap=False):
    # Two 5 mm legs per sign, with 2 mm between pads of each series resistor.
    y, z = 8, 8 + gap + 0.2
    board = board_with_pads(("P1", 3, y, False), ("P1", 8, y, False), ("P2", 15, y, False),
                            ("N1", 3, z, False), ("N1", 8, z, False), ("N2", 15, z, False))
    small_pads(board)
    a, rp, c, b, rn, d = parts(board)
    for series, net, py in ((rp, "N2" if swap else "P2", y), (rn, "P2" if swap else "N2", z)):
        pad = pcbnew.PAD(series)
        pad.SetNumber("2")
        pad.SetNet(board.FindNet(net))
        pad.SetSize(point(0.2, 0.2))
        pad.SetPosition(point(10, py))
        pad.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
        pad.SetLayerSet(pcbnew.PAD.SMDMask())
        series.Add(pad)
    if layer == B:
        for pad in board.GetPads():
            layer_set = pcbnew.LSET()
            layer_set.AddLayer(B)
            pad.SetLayerSet(layer_set)
    if detour:
        for s, t in zip([(3, y), (3, y - 2), (8, y - 2)], [(3, y - 2), (8, y - 2), (8, y)]):
            track(board, "P1", s, t, layer=layer)
    else:
        track(board, "P1", (3, y), (7 if opened else 8, y), layer=layer)
    track(board, "N1", (3, z), (8, z), layer=layer)
    if swap:
        track(board, "N2", (10, y), (15, z), layer=layer)
        track(board, "P2", (10, z), (15, y), layer=B)
    else:
        track(board, "P2", (10, y), (15, y), layer=layer)
        track(board, "N2", (10, z), (15, z), layer=layer)
    paths = [dict(name=sign, polarity=sign, nets=nets, through=[uuid(series)],
                  **{"from": pad_spec(tuple(src.Pads())[0], by_id=True), "to": pad_spec(tuple(dst.Pads())[0])})
             for sign, nets, src, series, dst in (("+", ["P1", "P2"], a, rp, c), ("-", ["N1", "N2"], b, rn, d))]
    return board, claim("interface", name="USB", type="differential", paths=paths)


class IntentCheckTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.board_path = self.folder / "test.kicad_pcb"
        self.intent_path = self.folder / "intent.compiled.json"

    def saved(self, board, *claims):
        route.save(board, self.board_path)
        return intent_check.report(self.board_path, document(*claims))["rows"]

    def test_width_exceptions_clip_the_escape_and_preference_is_coverage(self):
        board = board_with_pads(("POWER", 3, 8, False), ("POWER", 13, 8, False))
        track(board, "POWER", (3, 8), (5, 8))
        track(board, "POWER", (5, 8), (13, 8), 0.6)
        required = claim("power", net="POWER", purpose="supply", width=dict(minimumMm=0.4, preferredMm=0.6))
        escaped = deepcopy(required)
        exception = dict(partId=uuid(parts(board)[0]), radiusMm=1.25, minimumMm=0.2, reason="Pin escape")
        escaped["width"]["exceptions"] = [exception]
        plain, partial = self.saved(board, required, escaped)
        self.assertEqual(plain["status"], "failed")
        self.assertAlmostEqual(details(plain, "below-minimum")[0]["lengthMm"], 2)
        self.assertEqual(partial["status"], "failed")
        narrow, = details(partial, "below-minimum")
        self.assertEqual(narrow["layer"], "F.Cu")
        self.assertEqual(narrow["start"], dict(x=4.25, y=8))
        self.assertAlmostEqual(narrow["lengthMm"], 0.75)
        self.assertEqual(narrow["widthMm"], 0.2)
        self.assertAlmostEqual(details(partial, "preferred-width")[0]["fraction"], 0.8)
        exception["radiusMm"] = 2
        preferred = {**required, "width": dict(preferredMm=0.6)}
        allowed, preference = self.saved(board, escaped, preferred)
        self.assertEqual(allowed["status"], "passed")
        self.assertEqual(preference["status"], "unknown")
        self.assertAlmostEqual(details(preference, "preferred-width")[0]["fraction"], 0.8)
        exception["minimumMm"] = 0.25
        self.assertEqual(self.saved(board, escaped)[0]["status"], "failed")

    def test_arc_endpoints_inside_an_exception_do_not_cover_the_middle(self):
        board = board_with_pads(("POWER", 8, 10, False), ("POWER", 12, 10, False), ("OTHER", 10, 11, False))
        track(board, "POWER", (8, 10), (12, 10), via_mid=(10, 8))
        width = dict(minimumMm=0.3, exceptions=[dict(partId=uuid(parts(board)[2]), radiusMm=2.5,
                                                   minimumMm=0.2, reason="Escape")])
        result, = self.saved(board, claim("power", net="POWER", purpose="switching", width=width))
        self.assertEqual(result["status"], "failed")
        arc, = details(result, "below-minimum")
        self.assertAlmostEqual(arc["position"]["y"], 8)
        self.assertAlmostEqual(arc["lengthMm"], 2 * (pi - 2 * asin(0.3125)))

    def test_an_actual_widener_leaves_a_narrow_escape(self):
        board = board_with_pads(("POWER", 3, 10, False), ("POWER", 13, 10, False), ("SIGNAL", 4, 12, False))
        small_pads(board)
        track(board, "POWER", (3, 10), (13, 10))
        track(board, "SIGNAL", (3, 10.3), (4, 10.3))
        widen(board, {"POWER": 800000}, reviewed={"POWER"})
        required = claim("power", net="POWER", purpose="supply", width=dict(minimumMm=0.5, preferredMm=0.8))
        escaped = deepcopy(required)
        escaped["width"]["exceptions"] = [dict(partId=uuid(parts(board)[0]), radiusMm=2, minimumMm=0.2, reason="Pin escape")]
        result, allowed = self.saved(board, required, escaped)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(allowed["status"], "passed")
        self.assertAlmostEqual(sum(t["lengthMm"] for t in details(result, "below-minimum")), 2)
        self.assertAlmostEqual(details(result, "preferred-width")[0]["fraction"], 0.8)

    def test_power_stays_unknown_for_missing_connections_and_current_alone(self):
        board = board_with_pads(("VDD", 3, 8, False), ("VDD", 8, 8, False), ("VDD", 13, 8, False))
        track(board, "VDD", (3, 8), (8, 8), 0.6)
        width = claim("power", net="VDD", purpose="supply", width=dict(minimumMm=0.3))
        result, = self.saved(board, width)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(details(result, "unconnected")[0]["pad"], "U3.1")
        too_thin = {**width, "width": {"minimumMm": 0.7}}
        self.assertEqual(self.saved(board, too_thin)[0]["status"], "failed")
        track(board, "VDD", (8, 8), (13, 8), 0.6)
        current = claim("power", net="VDD", purpose="supply", currentA=1)
        self.assertEqual([r["status"] for r in self.saved(board, width, current)], ["passed", "unknown"])

    def test_ground_domains_are_independent_and_saved_copper_contact_is_reported(self):
        board = board_with_pads(("GA", 3, 8, False), ("GA", 8, 8, False), ("GB", 3, 11, False), ("GB", 8, 11, False))
        track(board, "GA", (3, 8), (8, 8))
        track(board, "GB", (3, 11), (8, 11))
        grounds = [claim("power", net=net, purpose="ground", domain=net.lower()) for net in ("GA", "GB")]
        self.assertEqual([r["status"] for r in self.saved(board, *grounds)], ["passed", "passed"])
        tangent = track(board, "GA", (5, 8), (5, 10.8))
        for result in self.saved(board, *grounds):
            self.assertEqual(result["status"], "failed")
            contact, = details(result, "contact")
            self.assertEqual(contact["distanceMm"], 0)
            self.assertEqual([p["type"] for p in contact["copper"]], ["track", "track"])
        board.Delete(tangent)
        for net, box in (("GA", (2, 7, 9, 9.6)), ("GB", (2, 9.5, 9, 12))):
            zone = add_zone(board, net, net, [F], 0, box)
            zone.SetFilledPolysList(F, zone.Outline())
            zone.SetIsFilled(True)
        for result in self.saved(board, *grounds):
            self.assertEqual(result["status"], "failed")
            contact, = details(result, "contact")
            self.assertEqual([p["type"] for p in contact["copper"]], ["pour", "pour"])
            self.assertEqual(contact["distanceMm"], 0)

    def test_a_pour_connects_pads_without_measurable_track_width_or_path_length(self):
        board = board_with_pads(("GND", 3, 8, False), ("GND", 8, 8, False))
        zone = add_zone(board, "GND", "Ground plane", [F], 0, (2, 7, 9, 9))
        zone.SetFilledPolysList(F, zone.Outline())
        zone.SetIsFilled(True)
        a, b = (tuple(f.Pads())[0] for f in parts(board))
        ground = claim("power", net="GND", purpose="ground")
        width = {**ground, "width": dict(minimumMm=0.25)}
        signal = claim("interface", name="Plane path", type="single", maxLengthMm=8,
                       paths=[dict(name="Ground", nets=["GND"], **{"from": pad_spec(a), "to": pad_spec(b)})])
        connectivity, measured_width, path = self.saved(board, ground, width, signal)
        self.assertEqual(connectivity["status"], "passed")
        self.assertAlmostEqual(details(connectivity, "pour")[0]["areaMm2"], 14)
        self.assertEqual(measured_width["status"], "unknown")
        self.assertNotIn("measuredMm", measured_width)
        self.assertEqual(path["status"], "unknown")
        self.assertIn("pour", path["reason"])
        track(board, "GND", (3, 8), (8, 8))
        with_track, = self.saved(board, signal)
        self.assertEqual(with_track["status"], "unknown")
        branches = details(with_track, "path")[0]["segments"][0]["branches"]
        self.assertTrue(any("Pour" in branch["reason"] for branch in branches))

    def test_isolation_fails_only_after_refilling_a_saved_pour(self):
        board = board_with_pads(("FB", 5, 6, False), ("FB", 15, 6, False), ("SW", 10, 12, False))
        track(board, "FB", (5, 6), (15, 6))
        add_zone(board, "SW", "switching copper", [F], 0, (2, 5, 18, 16))
        rule = claim("isolation", nets=["FB"], **{"from": ["SW"]}, distanceMm=0.75, purpose="noise")
        before, = self.saved(board, rule)
        self.assertEqual(before["status"], "passed")
        self.assertAlmostEqual(before["measuredMm"], 5.2, delta=0.001)
        route.fill(self.board_path)
        after, = intent_check.report(self.board_path, document(rule))["rows"]
        self.assertEqual(after["status"], "failed")
        self.assertAlmostEqual(after["measuredMm"], 0.25, places=2)
        self.assertTrue(any(p["type"] == "pour" for e in details(after, "clearance") for p in e["copper"]))

    def test_pair_through_series_parts_with_equal_lengths_and_approved_gap(self):
        board, rule = pair()
        rule.update(maxSkewMm=0, maxLengthMm=10, maxUncoupledMm=0,
                    geometry=[dict(layer="F.Cu", widthMm=0.2, gapMm=0.35, source="Fabricator")],
                    impedance=dict(mode="differential", targetOhm=90, toleranceOhm=9))
        result, = self.saved(board, rule)
        self.assertEqual(result["status"], "passed", result)
        for path in details(result, "path"):
            self.assertAlmostEqual(path["lengthMm"], 10)
            self.assertEqual([s["lengthMm"] for s in path["segments"]], [5, 5])
            self.assertAlmostEqual(path["spacing"][0]["intervals"][0]["minimumMm"], 0.35, places=5)
        self.assertAlmostEqual(details(result, "skew")[0]["measuredMm"], 0)
        self.assertAlmostEqual(details(result, "uncoupled")[0]["measuredMm"], 0)
        self.assertIn("end-to-end", details(result, "impedance")[0]["reason"])

    def test_impedance_needs_saved_reference_copper_under_each_track(self):
        board, rule = pair()
        board.SetCopperLayerCount(2)
        ground = pcbnew.NETINFO_ITEM(board, "GND")
        board.Add(ground)
        rule.update(geometry=[dict(layer="F.Cu", widthMm=0.2, gapMm=0.35, source="Fabricator")],
                    impedance=dict(mode="differential", targetOhm=90, toleranceOhm=9, referenceNet="GND"))
        absent, = self.saved(board, rule)
        self.assertEqual(absent["status"], "unknown")
        self.assertIn("GND", absent["reason"])
        for name, box in (("partial", (2, 7, 9, 10)), ("rest", (9, 7, 16, 10))):
            zone = add_zone(board, "GND", name, [B], 0, box)
            zone.SetFilledPolysList(B, zone.Outline())
            zone.SetIsFilled(True)
            result, = self.saved(board, rule)
            self.assertEqual(result["status"], "unknown" if name == "partial" else "passed", result["reason"])
        board.SetCopperLayerCount(4)
        nonadjacent, = self.saved(board, rule)
        self.assertEqual(nonadjacent["status"], "unknown")

    def test_copper_text_and_textbox_break_isolation(self):
        for drawing in (pcbnew.PCB_TEXT, pcbnew.PCB_TEXTBOX):
            with self.subTest(drawing=drawing):
                board = board_with_pads(("FB", 5, 6, False), ("FB", 15, 6, False))
                track(board, "FB", (5, 6), (15, 6))
                label = drawing(board)
                label.SetLayer(F)
                label.SetText("X")
                label.SetTextSize(point(1, 1))
                label.SetTextThickness(pcbnew.FromMM(0.15))
                if drawing is pcbnew.PCB_TEXTBOX:
                    label.SetStart(point(9, 5))
                    label.SetEnd(point(12, 8))
                else:
                    label.SetPosition(point(10, 6))
                board.Add(label)
                rule = claim("isolation", nets=["FB"], distanceMm=1, purpose="noise")
                result, = self.saved(board, rule)
                self.assertEqual(result["status"], "failed", result)
                self.assertTrue(any(p["type"] == "graphic" for e in details(result, "clearance") for p in e["copper"]))

    def test_isolation_is_unknown_when_a_copper_drawing_cannot_be_measured(self):
        board = board_with_pads(("FB", 5, 6, False), ("FB", 15, 6, False))
        track(board, "FB", (5, 6), (15, 6))
        label = pcbnew.PCB_TEXT(board)
        label.SetText("X")
        label.SetLayer(F)
        label.SetPosition(point(10, 6))
        board.Add(label)
        rule = claim("isolation", nets=["FB"], distanceMm=1, purpose="noise")
        with patch.object(pcbnew.PCB_TEXT, "TransformShapeToPolygon", side_effect=NotImplementedError):
            result, = self.saved(board, rule)
        self.assertEqual(result["status"], "unknown")
        self.assertIn("copper drawing on F.Cu could not be measured", result["reason"])

    def test_swapped_and_open_paths_fail_before_matching(self):
        for setup, reason in (({"swap": True}, "swapped"), ({"opened": True}, "Open path")):
            with self.subTest(setup=setup):
                board, rule = pair(**setup)
                rule.update(maxSkewMm=5, maxLengthMm=20, maxUncoupledMm=20)
                result, = self.saved(board, rule)
                self.assertEqual(result["status"], "failed")
                self.assertIn(reason, result["reason"])
                self.assertFalse(details(result, "skew"))
                self.assertFalse(details(result, "uncoupled"))

    def test_detour_exceeds_length_and_skew_limits(self):
        board, rule = pair(detour=True)
        rule.update(maxSkewMm=3, maxLengthMm=12, maxUncoupledMm=8,
                    geometry=[dict(layer="F.Cu", widthMm=0.2, gapMm=0.35, source="Fabricator")])
        result, = self.saved(board, rule)
        self.assertEqual(result["status"], "failed")
        self.assertEqual([p["lengthMm"] for p in details(result, "path")], [14, 10])
        self.assertEqual(details(result, "skew")[0]["measuredMm"], 4)
        self.assertEqual(details(result, "length")[0]["measuredMm"], 14)
        self.assertEqual(details(result, "uncoupled")[0]["measuredMm"], 9)

    def test_equal_lengths_cannot_hide_the_wrong_gap_or_layer(self):
        for setup in ({"gap": 0.7}, {"layer": B}):
            with self.subTest(setup=setup):
                board, rule = pair(**setup)
                rule.update(maxSkewMm=0, geometry=[dict(layer="F.Cu", widthMm=0.2, gapMm=0.35, source="Fabricator")],
                            impedance=dict(mode="differential", targetOhm=90, toleranceOhm=9))
                result, = self.saved(board, rule)
                self.assertEqual(result["status"], "failed")
                self.assertEqual(details(result, "skew")[0]["status"], "passed")
                impedance, = details(result, "impedance")
                self.assertEqual(impedance["status"], "failed")
                self.assertEqual(impedance["copper"][0]["layer"], "B.Cu" if "layer" in setup else "F.Cu")
                if "gap" in setup:
                    self.assertAlmostEqual(details(result, "path")[0]["spacing"][0]["intervals"][0]["minimumMm"], 0.7, places=5)

    def test_branch_and_missing_geometry_stay_unknown(self):
        board, rule = pair()
        rule["impedance"] = dict(mode="differential", targetOhm=90, toleranceOhm=9)
        result, = self.saved(board, rule)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(details(result, "impedance")[0]["status"], "unknown")
        track(board, "P1", (5, 8), (5, 6))
        result, = self.saved(board, rule)
        self.assertEqual(result["status"], "unknown", result)
        branch, = details(result, "path")[0]["segments"][0]["branches"]
        self.assertEqual(branch["position"], dict(x=5, y=8))

    def test_single_path_measures_arc_and_via_transition_from_stackup(self):
        board = board_with_pads(("S", 3, 8, False), ("S", 11, 8, True))
        track(board, "S", (3, 8), (7, 8), via_mid=(5, 6))
        via = pcbnew.PCB_VIA(board)
        via.SetNet(board.FindNet("S"))
        via.SetPosition(point(7, 8))
        via.SetLayerPair(F, B)
        via.SetWidth(500000)
        via.SetDrill(250000)
        board.Add(via)
        track(board, "S", (7, 8), (11, 8), layer=B)
        a, b = (tuple(f.Pads())[0] for f in parts(board))
        rule = claim("interface", name="Clock", type="single", maxLengthMm=12,
                     paths=[dict(name="Clock", nets=["S"], **{"from": pad_spec(a), "to": pad_spec(b)})])
        unknown, = intent_check.check(board, document(rule))
        self.assertEqual(unknown["status"], "unknown")
        stackup = ["stackup", ["layer", "F.Cu", ["type", "copper"], ["thickness", "0.04"]],
                   ["layer", "dielectric 1", ["type", "core"], ["thickness", "1.46"]],
                   ["layer", "In1.Cu", ["type", "copper"], ["thickness", "0.04"]],
                   ["layer", "dielectric 2", ["type", "core"], ["thickness", "0.46"]],
                   ["layer", "In2.Cu", ["type", "copper"], ["thickness", "0.04"]],
                   ["layer", "dielectric 3", ["type", "core"], ["thickness", "0.46"]],
                   ["layer", "B.Cu", ["type", "copper"], ["thickness", "0.04"]]]
        result, = intent_check.check(board, document(rule), stackup)
        self.assertEqual(result["status"], "failed")
        segment, = details(result, "path")[0]["segments"]
        self.assertAlmostEqual(segment["planarLengthMm"], 2*pi + 4)
        via_change, = segment["layerChanges"]
        self.assertEqual([via_change[k] for k in ("fromLayer", "toLayer")], ["F.Cu", "B.Cu"])
        self.assertAlmostEqual(via_change["lengthMm"], 2.5)
        self.assertAlmostEqual(segment["lengthMm"], 2*pi + 6.5)

    def test_cli_hashes_board_and_preserves_its_bytes(self):
        board, rule = pair()
        access = claim("access", partId=uuid(parts(board)[0]), entry="side", purpose="cable")
        route.save(board, self.board_path)
        before = self.board_path.read_bytes()
        self.intent_path.write_text(json.dumps(document(rule, access)), encoding="utf-8")
        out = self.folder / "report.json"
        done = subprocess.run([sys.executable, "-B", intent_check.__file__, str(self.board_path),
                               str(self.intent_path), "--out", str(out)], capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        result = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(result["board"], sha256(before).hexdigest())
        self.assertEqual(result["intent"], document()["digest"])
        self.assertEqual(result["intentSha256"], sha256(self.intent_path.read_bytes()).hexdigest())
        self.assertEqual([r["status"] for r in result["rows"]], ["passed", "unknown"])
        self.assertEqual(self.board_path.read_bytes(), before)

    def test_route_adds_intent_without_excusing_a_kicad_fault(self):
        board = board_with_pads(("POWER", 3, 8, False), ("POWER", 13, 8, False),
                                ("SIGNAL", 8, 3, False), ("SIGNAL", 8, 13, False))
        route.save(board, self.board_path)
        minimum = claim("power", net="POWER", purpose="supply", width=dict(minimumMm=0.25))
        self.intent_path.write_text(json.dumps(document(minimum)), encoding="utf-8")

        def crossing(_, src, dst, work):
            routed = route.load(src)
            track(routed, "POWER", (3, 8), (13, 8), 0.3)
            track(routed, "SIGNAL", (8, 3), (8, 13))
            route.save(routed, dst)
            return 0

        out = self.folder / "routed.kicad_pcb"
        args = [route.__file__, str(self.board_path), str(out), "--router", "krt", "--tool", str(self.folder),
                "--intent", str(self.intent_path), "--json"]
        with patch.object(route, "krt", crossing), patch.object(sys, "argv", args), redirect_stdout(StringIO()) as stdout:
            route.main()
        result = json.loads(stdout.getvalue())
        self.assertGreater(result["violations"], 0)
        self.assertEqual(result["intent"][0]["status"], "passed")
        self.assertEqual(result["intentSha256"], sha256(self.intent_path.read_bytes()).hexdigest())
        self.assertEqual(result["intent"], intent_check.report(out, document(minimum))["rows"])


if __name__ == "__main__":
    unittest.main()
