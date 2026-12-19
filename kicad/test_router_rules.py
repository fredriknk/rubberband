import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import pcbnew

import route
from router_rules import custom_floors, edit_design, power_widths, raise_classes, router_project


def bridge_board():
    b = pcbnew.BOARD()

    def point(x, y):
        return pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y))

    edge = pcbnew.PCB_SHAPE(b)
    edge.SetShape(pcbnew.SHAPE_T_RECT)
    edge.SetLayer(pcbnew.Edge_Cuts)
    edge.SetStart(point(0, 0))
    edge.SetEnd(point(25, 18))
    b.Add(edge)
    high, low = [pcbnew.NETINFO_ITEM(b, name) for name in ("HV", "LV")]
    for net in (high, low):
        b.Add(net)
    for i, x in enumerate((4, 21, 12), 1):
        part = pcbnew.FOOTPRINT(b)
        part.SetReference(f"J{i}")
        part.SetPosition(point(x, 7))
        b.Add(part)
        pins = ((high, 7), (low, 8.48)) if i < 3 else ((high, 7.65),)
        for n, (net, y) in enumerate(pins, 1):
            pad = pcbnew.PAD(part)
            pad.SetNumber(str(n))
            pad.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
            pad.SetLayerSet(pcbnew.PAD.SMDMask())
            pad.SetShape(pcbnew.PAD_SHAPE_RECT)
            pad.SetSize(point(1.5, 0.65))
            pad.SetPosition(point(x, y))
            pad.SetNet(net)
            part.Add(pad)
    return b


class RouterRulesTests(unittest.TestCase):
    def test_custom_floors_keep_rules_for_ordinary_tracks_only(self):
        with TemporaryDirectory() as directory:
            project = Path(directory) / "board.kicad_pro"
            self.assertEqual(custom_floors(project), {})
            project.with_suffix(".kicad_dru").write_text("""(version 1)
(rule "outer" (constraint track_width (min 5mil)) (condition "A.Type == 'track'"))
(rule "inner" (constraint track_width (min 3.5mil)) (condition "A.Type == 'track'"))
(rule "spacing" (constraint clearance (min 0.2mm)) (condition "A.Type == 'track' && B.Type == A.Type"))
(rule "one layer" (layer F.Cu) (constraint track_width (min 2mm)))
(rule "outer layers" (layer outer) (constraint via_diameter (min 0.25mm)))
(rule "one net" (constraint clearance (min 2mm)) (condition "A.NetName == 'HV'"))
(rule "warning only" (severity ignore) (constraint hole_to_hole (min 3mm)))
#(rule "old" (constraint via_diameter (min 9mm)))
(rule "drill" (constraint hole_size (min 0.2mm) (max 6mm)))
(rule "holes" (constraint hole_clearance (min 0.33mm)) (condition "A.isPlated() && B.Type == 'track'"))
""", encoding="utf-8")
            self.assertEqual(custom_floors(project), {"track_width": 127000, "clearance": 200000, "via_diameter": 250000,
                                                      "hole_size": 200000, "hole_clearance": 330000})

    def test_net_classes_below_the_board_minimums_are_raised(self):
        board = pcbnew.BOARD()
        settings = board.GetDesignSettings()
        settings.m_TrackMinWidth = pcbnew.FromMM(0.3)
        settings.m_MinClearance = pcbnew.FromMM(0.3)
        settings.m_ViasMinSize = pcbnew.FromMM(1.5)
        settings.m_MinThroughDrill = pcbnew.FromMM(0.8)
        settings.m_ViasMinAnnularWidth = pcbnew.FromMM(0.1)
        default = settings.m_NetSettings.GetDefaultNetclass()
        for change, amount in ((default.SetTrackWidth, 0.5), (default.SetClearance, 0.2),
                               (default.SetViaDiameter, 0.6), (default.SetViaDrill, 0.3)):
            change(pcbnew.FromMM(amount))

        def values():
            return [pcbnew.ToMM(x()) for x in (default.GetTrackWidth, default.GetClearance,
                                                default.GetViaDiameter, default.GetViaDrill)]
        raise_classes(board, {})
        self.assertEqual(values(), [0.5, 0.3, 1.5, 0.8])
        raise_classes(board, {"clearance": pcbnew.FromMM(0.4), "hole_size": pcbnew.FromMM(1.5)})
        self.assertEqual(values(), [0.5, 0.4, 1.7, 1.5])
        # KiCad lets a custom rule allow narrower tracks than the board setup.
        settings.m_TrackMinWidth = pcbnew.FromMM(0.8)
        raise_classes(board, {"track_width": pcbnew.FromMM(0.6)})
        self.assertEqual(values()[0], 0.6)

    def test_router_project_raises_limits_without_changing_the_users_file(self):
        with TemporaryDirectory() as directory:
            project, target = Path(directory) / "board.kicad_pro", Path(directory) / "router.kicad_pro"
            source = json.dumps({"board": {"design_settings": {"rules": {
                "min_track_width": 0.01, "min_hole_clearance": 0.5, "min_clearance": 0.1}}}})
            project.write_text(source, encoding="utf-8")
            self.assertEqual(router_project(project, {}, target), project)
            self.assertFalse(target.exists())
            self.assertEqual(router_project(project, {"track_width": 127000, "hole_clearance": 330000}, target), target)
            self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["board"]["design_settings"]["rules"],
                             {"min_track_width": 0.127, "min_hole_clearance": 0.5, "min_clearance": 0.1})
            self.assertEqual(project.read_text(encoding="utf-8"), source)

    def test_reviewed_width_uses_preference_when_pads_fit_and_preserves_clearance(self):
        fixture = Path(__file__).parent / "fixtures" / "two-chips" / "two-chips.kicad_pcb"
        board = route.load(fixture)
        args = SimpleNamespace(board=fixture, reference=fixture, rules=fixture.with_suffix(".kicad_pro"),
                               router="freerouting", width_mode=None, compiled_intent={"checks": [
                                   {"id": "rail", "kind": "power", "net": "+3V3",
                                    "width": {"minimumMm": 0.55, "preferredMm": 0.6}}]})
        with TemporaryDirectory() as directory:
            dsn = Path(directory) / "board.dsn"
            self.assertTrue(pcbnew.ExportSpecctraDSN(board, str(dsn)))
            original = dsn.read_bytes()
            plan = route.reviewed_widths(args, board)
            self.assertEqual(plan["+3V3"], (400_000, 400_000, 600_000, 600_000))
            overridden = power_widths(board, route.net_pads(board), args.compiled_intent["checks"], args.rules, {"+3V3": 800_000})
            self.assertEqual(overridden["+3V3"], (800_000, 800_000, 600_000, 600_000))
            edit_design(dsn, [], {}, reviewed={"+3V3": plan["+3V3"][2]})
            changed = dsn.read_text(encoding="utf-8")
            self.assertRegex(changed, r'\(class Supply,Default \+3V3[\s\S]*?\(width 600\)\s*\(clearance 230\)')
            self.assertEqual(changed.count("(width 250)"), original.count(b"(width 250)"))
            claim, = args.compiled_intent["checks"]
            claim["width"]["preferredMm"] = 0.8
            self.assertEqual(route.reviewed_widths(args, board)["+3V3"], (400_000, 400_000, 550_000, 800_000))
            claim["decision"] = "proposed"
            dsn.write_bytes(original)
            edit_design(dsn, [], {}, reviewed=route.reviewed_widths(args, board))
            self.assertEqual(dsn.read_bytes(), original)

    def test_reviewed_width_reports_project_and_custom_rule_conflicts(self):
        board = bridge_board()
        board.GetDesignSettings().m_TrackMinWidth = 300_000
        pads = route.net_pads(board)
        claim = {"id": "reviewed-rail", "kind": "power", "net": "HV", "width": {"minimumMm": 0.25}}
        with TemporaryDirectory() as directory:
            project = Path(directory) / "project.kicad_pro"
            with self.assertRaisesRegex(ValueError, r'reviewed-rail.*HV.*0.25 mm.*0.3 mm.*project.kicad_pro'):
                power_widths(board, pads, [claim], project, {})
            claim["width"] = {"minimumMm": 0.6, "exceptions": [
                {"partId": "J1", "radiusMm": 1.5, "minimumMm": 0.25}]}
            with self.assertRaisesRegex(ValueError, r'reviewed-rail.*HV.*exception at J1.*0.3 mm'):
                power_widths(board, pads, [claim], project, {})
            project.with_suffix(".kicad_dru").write_text("""
(version 1)
(rule "HV width"
  (condition "A.NetName == 'HV'")
  (constraint track_width (min 0.35mm) (max 20mil)))
""", encoding="utf-8")
            claim["width"] = {"minimumMm": 0.6}
            with self.assertRaisesRegex(ValueError, r'reviewed-rail.*HV.*0.508 mm maximum.*HV width.*0.6 mm minimum'):
                power_widths(board, pads, [claim], project, {})
            claim["width"] = {"preferredMm": 0.6}
            self.assertEqual(power_widths(board, pads, [claim], project, {})["HV"][2:], (508_000, 508_000))
            with project.with_suffix(".kicad_dru").open("a", encoding="utf-8") as rules:
                rules.write("""(rule "LV in one area" (condition "A.NetName == 'LV' && A.insideArea('X')")
  (constraint track_width (max 2mm)))
""")
            self.assertEqual(power_widths(board, pads, [claim], project, {})["HV"][2:], (508_000, 508_000))

    def test_split_classes_keep_widths_and_emit_the_greatest_pair_clearance(self):
        dsn = """(pcb test
  (network
    (class kicad_default "Net-(U1-HV)" LOW OTHER
      (circuit (use_via default))
      (rule (width 250) (clearance 150))
    )
  )
  (wiring)
)
"""
        with TemporaryDirectory() as directory:
            path = Path(directory) / "test.dsn"
            path.write_text(dsn, encoding="utf-8")
            isolation = [{"nets": ["Net-*"], "from": ["LOW"], "distance": 0.7},
                         {"nets": ["LOW"], "from": ["Net-*"], "distance": 1.2}]
            edit_design(path, isolation, {"Net-(U1-HV)": 800_000})
            changed = path.read_text(encoding="utf-8")
        self.assertIn('(class kicad_default "Net-(U1-HV)"', changed)
        self.assertIn("(rule (width 800) (clearance 150))", changed)
        self.assertEqual(changed.count("(rule (width 250) (clearance 150))"), 2)
        self.assertEqual(changed.count("(use_via default)"), 3)
        self.assertEqual(changed.count("(class_class"), 1)
        self.assertIn("(clearance 1200 (type wire_smd))", changed)
        self.assertIn("(clearance 1200 (type via_via))", changed)
        self.assertNotIn("(type smd_smd)", changed)

    @unittest.skipUnless(os.environ.get("FREEROUTING"), "set FREEROUTING")
    def test_isolation_routes_a_bridge_without_imposing_pad_to_pad_clearance(self):
        with TemporaryDirectory() as directory:
            work = Path(directory)
            src, dst = work / "bare.kicad_pcb", work / "out.kicad_pcb"
            route.save(bridge_board(), src)
            limits = {"isolation": [{"nets": ["HV"], "from": ["LV"], "distance": 0.95}]}
            constraints = work / "board.rubberband.json"
            constraints.write_text(json.dumps(limits), encoding="utf-8")
            script = [sys.executable, "-B", str(Path(route.__file__)), src]
            options = ["--tool", os.environ["FREEROUTING"], "--fast", "--threads", "1", "--timeout", "30", "--json"]
            done = subprocess.run([*script, dst, *options, "--constraints", constraints, "--keep-work"],
                                  capture_output=True, text=True, timeout=120)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            result = json.loads(done.stdout.splitlines()[-1])
            self.addCleanup(shutil.rmtree, result["work"], ignore_errors=True)
            router_design = (Path(result["work"]) / "board.dsn").read_text(encoding="utf-8")
            self.assertIn("(clearance 950 (type wire_smd))", router_design)
            self.assertEqual((result["unrouted"], result["violations"], result["hard"]), (0, 0, 0), result)
            self.assertIn("0.95mm", dst.with_suffix(".kicad_dru").read_text(encoding="utf-8"))
            self.assertFalse(src.with_suffix(".kicad_pro").exists())
            plain = work / "plain.kicad_pcb"
            raw = subprocess.run([*script, plain, *options], capture_output=True, text=True, timeout=120)
            self.assertEqual(raw.returncode, 0, raw.stdout + raw.stderr)
            route.copy_rules(dst.with_suffix(".kicad_pro"), plain)
            _, faults, _ = route.drc(plain, work, full=True)
            self.assertTrue(any(kind == "clearance" for kind, _ in faults), faults)
