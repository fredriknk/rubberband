import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import pcbnew

import route
from router_rules import edit_design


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
