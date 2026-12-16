"""Synthetic placement and DRC regressions for project constraints."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import pcbnew

from areas import OWNER, classify_areas
from constraints import check, find, load, write_rules
from test_kicad import run_script
from test_rectangle import at, rect


def new_board():
    board = pcbnew.BOARD()
    rect(board, pcbnew.Edge_Cuts, (0, 0), (50, 40))
    return board


def net(board, name):
    item = pcbnew.NETINFO_ITEM(board, name)
    board.Add(item)
    return item


def add_pad(f, x, y, signal=None, number="1"):
    pad = pcbnew.PAD(f)
    pad.SetNumber(number)
    pad.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
    pad.SetShape(pcbnew.PAD_SHAPE_RECT)
    pad.SetLayerSet(pad.SMDMask())
    pad.SetSize(at(1, 1))
    pad.SetPosition(at(x, y))
    if signal:
        pad.SetNet(signal)
    f.Add(pad)
    return pad


def part(board, ref, x, y, signal=None):
    f = pcbnew.FOOTPRINT(board)
    f.SetReference(ref)
    board.Add(f)
    f.SetPosition(at(x, y))
    add_pad(f, x, y, signal)
    return f


def zone(board, name, points, signal=None):
    item = pcbnew.ZONE(board)
    item.SetZoneName(name)
    item.SetLayer(pcbnew.F_Cu)
    item.Outline().NewOutline()
    for x, y in points:
        item.Outline().Append(at(x, y))
    if signal:
        item.SetNet(signal)
    else:
        item.SetIsRuleArea(True)
        item.SetDoNotAllowFootprints(True)
    board.Add(item)
    return item


def track(board, signal, a, b):
    item = pcbnew.PCB_TRACK(board)
    item.SetStart(at(*a))
    item.SetEnd(at(*b))
    item.SetLayer(pcbnew.F_Cu)
    item.SetWidth(200_000)
    item.SetNet(signal)
    board.Add(item)
    return item


class ConstraintsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.src = self.root / "source.kicad_pcb"
        self.rules = self.src.with_suffix(".rubberband.json")

    def save(self, board):
        self.assertTrue(pcbnew.SaveBoard(str(self.src), board, True))

    def test_validation_and_default_path(self):
        self.assertIsNone(find(self.src))
        for data, field in [
            ('{"mystery": 1}', "mystery"),
            ('{"fixed": "U1"}', "fixed"),
            ('{"edges":{"U1":"F"}}', "edges.U1"),
            ('{"orientation":{"U1":[true]}}', "orientation.U1[0]"),
            ('{"orientation":{"U1":[1e999]}}', "orientation.U1[0]"),
            ('{"keepouts":[{"x0":0,"x1":1,"y0":0,"y1":1,"side":"left"}]}', "keepouts[0].side"),
            ('{"isolation":[{"nets":["HV"], "distance":NaN}]}', "isolation[0].distance"),
            ('{"groups":[{"parts":["U1"], "typo":1}]}', "groups[0].typo"),
        ]:
            with self.subTest(field=field):
                self.rules.write_text(data, encoding="utf-8")
                with self.assertRaises(ValueError) as error:
                    load(self.rules)
                self.assertIn(field, str(error.exception))
        self.assertEqual(find(self.src), self.rules)

    def test_export_without_file_and_explicit_override(self):
        board = new_board()
        part(board, "U1", 10, 10, net(board, "/HV/LINE"))
        self.save(board)
        result = self.root / "board.json"

        def export(*args):
            return run_script("export.py", "synthetic", result, self.src, *args)

        bare = export()
        self.assertEqual(bare.returncode, 0, bare.stderr)
        baseline = json.loads(result.read_text(encoding="utf-8"))
        self.assertEqual(set(baseline), {"name", "outline", "holes", "edgeClearance", "layers", "rules", "parts", "starts"})
        self.assertEqual(baseline["parts"][0]["body"], dict(x0=-0.65, y0=-0.65, x1=0.65, y1=0.65))
        self.rules.write_text('{"fixed":["missing"]}', encoding="utf-8")
        self.assertIn("matches no part", export().stderr)
        override = self.root / "other.json"
        override.write_text('{"isolation":[{"nets":["/missing/*"],"distance":3}]}', encoding="utf-8")
        self.assertIn("matches no net", export("--constraints", override).stderr)
        data = {"fixed": ["u*"], "isolation": [{"nets": ["/hv/*"], "distance": 3}]}
        override.write_text(json.dumps(data), encoding="utf-8")
        explicit = export("--constraints", override)
        self.assertEqual(explicit.returncode, 0, explicit.stderr)
        self.assertEqual(json.loads(result.read_text(encoding="utf-8")), {**baseline, "constraints": data})

    def test_export_copper_drawings_as_keepouts(self):
        board = new_board()
        part(board, "U1", 10, 10)
        label = pcbnew.PCB_TEXT(board)
        label.SetText("X")
        label.SetTextSize(at(1, 1))
        label.SetPosition(at(16, 16))
        label.SetLayer(pcbnew.F_Cu)
        board.Add(label)
        rect(board, pcbnew.B_Cu, (20, 20), (22, 22))
        self.save(board)
        out = self.root / "board.json"
        result = run_script("export.py", "synthetic", out, self.src)
        self.assertEqual(result.returncode, 0, result.stderr)
        keepouts = json.loads(out.read_text(encoding="utf-8"))["keepouts"]
        self.assertEqual({(k["name"], k["side"]) for k in keepouts}, {("copper text", "F"), ("copper graphic", "B")})
        self.assertTrue(all(k["points"] and not k.get("except") for k in keepouts))

    def test_placement_rules_pass_and_fail(self):
        old, new = new_board(), new_board()
        for b in (old, new):
            a = part(b, "U1", 1, 10)
            c = part(b, "U2", 49, 10)
            c.SetOrientationDegrees(180)
            d = part(b, "U3", 20, 20)
            part(b, "U4", 23, 20)
        rules = {
            "fixed": ["u1"], "edges": {"u1": ["left", "top"]}, "oppositeEdges": [["U1", "u2"]],
            "orientation": {"u2": [0, -180]},
            "regions": {"U2": dict(x0=48, y0=9, x1=50, y1=11)},
            "keepouts": [
                {"x0": 27, "y0": 27, "x1": 32, "y1": 32, "side": "F", "except": ["U4"]},
                dict(x0=0, y0=0, x1=3, y1=12, side="B"),
            ],
            "lockedGroups": [["U3", "U4"]],
        }
        self.assertEqual(check(new, old, rules), [])
        g = next(f for f in new.GetFootprints() if f.GetReference() == "U4")
        d.SetPosition(at(30, 20))
        g.SetPosition(at(30, 17))
        for f in (d, g):
            f.SetOrientationDegrees(90)
        self.assertEqual(check(new, old, rules), [])
        a.SetPosition(at(30, 30))
        c.SetPosition(at(40, 10))
        c.SetOrientationDegrees(179)
        d.SetOrientationDegrees(0)
        self.assertEqual({e["rule"] for e in check(new, old, rules)}, set(rules))
        self.assertEqual(check(new, old, {"keepouts": rules["keepouts"]}), [
            dict(rule="keepouts", parts=["U1"], detail="body enters 'keepout'"),
        ])

    def test_connector_faces_the_edge(self):
        board = new_board()
        f = part(board, "J1", 48, 20)
        rect(f, pcbnew.F_Fab, (48, 19), (50, 21))
        rules = {"edges": {"J1": "right"}}
        self.assertEqual(check(board, board, rules), [])
        f.SetOrientationDegrees(180)
        self.assertEqual([e["rule"] for e in check(board, board, rules)], ["edges"])

    def test_isolation_between_pads(self):
        board = new_board()
        power, ground, signal = (net(board, n) for n in ("HV", "GND", "SIG"))
        a = part(board, "U1", 10, 10, power)
        add_pad(a, 10, 11.2, ground, number="2")
        part(board, "U2", 10, 8.8, signal)
        b = part(board, "U3", 10, 15, ground)
        rule = {"nets": ["h*"], "from": ["gnd"], "distance": 3}
        self.assertEqual(check(board, board, {"isolation": [rule]}), [])
        b.SetPosition(at(10, 13))
        broken = check(board, board, {"isolation": [rule]})
        self.assertEqual([set(e["parts"]) for e in broken], [{"U1", "U3"}])
        b.SetPosition(at(10, 13.995))
        self.assertEqual(check(board, board, {"isolation": [rule]}), [])

    def test_owner_precedence_and_ambiguous_keepout_export(self):
        board = new_board()
        u1 = part(board, "U1", 10, 10)
        part(board, "U2", 20, 20)
        name = OWNER + u1.m_Uuid.AsString()
        near = zone(board, name, [(9.5, 11), (10.5, 11), (10, 12)])
        zone(board, "partial", [(19, 19), (20, 19), (20, 21), (19, 21)])
        covered = zone(board, "covered", [(9.8, 9.8), (10.2, 9.8), (10.2, 10.2), (9.8, 10.2)])
        owned, _, _ = classify_areas(board)
        self.assertEqual({z.GetZoneName(): f.GetReference() for f, z in owned}, {name: "U1", "covered": "U1"})
        data = {"keepoutOwners": {near.m_Uuid.AsString(): "u2", "covered": None}}
        owned, unowned, ambiguous = classify_areas(board, data)
        self.assertEqual([(f.GetReference(), z.GetZoneName()) for f, z in owned], [("U2", name)])
        self.assertIn(covered.GetZoneName(), {z.GetZoneName() for z in unowned})
        self.assertEqual([(z.GetZoneName(), [f.GetReference() for f in fs]) for z, fs in ambiguous], [("partial", ["U2"])])
        near.SetZoneName("beside")
        self.save(board)
        result = self.root / "export.json"
        out = run_script("export.py", "synthetic", result, self.src)
        self.assertEqual(out.returncode, 0, out.stderr)
        exported = json.loads(result.read_text(encoding="utf-8"))
        keepouts = {k["name"]: k for k in exported["keepouts"]}
        self.assertEqual(keepouts["partial"]["except"], ["U2"])
        self.assertEqual(len(keepouts["beside"]["points"]), 3)
        self.assertIn('"keepoutOwners": {"beside": "U1"}', out.stderr)
        self.assertTrue(any("beside" in w for w in exported["warnings"]))
        u1.SetPosition(at(19.5, 20))
        reference = pcbnew.LoadBoard(str(self.src))
        self.assertTrue(any(e["rule"] == "keepouts" and e["parts"] == ["U1"]
                            for e in check(board, reference, {})))

    def test_owned_area_moves_and_rotates_with_part(self):
        board = new_board()
        f = part(board, "U1", 10, 10)
        zone(board, "moving", [(12, 11), (13, 11), (13, 12), (12, 12)])
        zone(board, "stays", [(9.8, 9.8), (10.2, 9.8), (10.2, 10.2), (9.8, 10.2)])
        rules = {"keepoutOwners": {"moving": "U1", "stays": None}}
        self.rules.write_text(json.dumps(rules), encoding="utf-8")
        self.save(board)
        poses = self.root / "poses.json"
        poses.write_text(json.dumps({"poses": {f.m_Uuid.AsString(): dict(x=20, y=25, rot=90)}}), encoding="utf-8")
        out = self.root / "placed.kicad_pcb"
        result = run_script("apply.py", self.src, poses, out)
        self.assertEqual(result.returncode, 0, result.stderr)
        placed = pcbnew.LoadBoard(str(out))
        zones = {z.GetZoneName(): z for z in placed.Zones()}
        box = zones["moving"].Outline().BBox()
        self.assertEqual(box.GetOrigin(), at(21, 22))
        self.assertEqual(check(placed, board, rules), [])
        cli = run_script("constraints.py", out, "--reference", self.src, "--json")
        self.assertEqual((cli.returncode, json.loads(cli.stdout)), (0, []))
        zones["moving"].Move(at(1, 0))
        zones["stays"].Move(at(0, 1))
        self.assertEqual([e["rule"] for e in check(placed, board, rules)], ["keepoutOwners"] * 2)
        pcbnew.SaveBoard(str(out), placed, True)
        cli = run_script("constraints.py", out, "--reference", self.src, "--json")
        self.assertEqual(cli.returncode, 1, cli.stderr)
        self.assertEqual(len(json.loads(cli.stdout)), 2)

    def test_kicad_drc_checks_tracks_and_filled_zones(self):
        cli = Path(sys.executable).with_name("kicad-cli.exe" if sys.platform == "win32" else "kicad-cli")
        if not cli.is_file():
            self.skipTest("kicad-cli is unavailable beside KiCad Python")
        board = new_board()
        hv, gnd, excluded = (net(board, n) for n in ("HV'1", "G?D", "GND"))
        hv_track = track(board, hv, (8, 10), (29, 10))
        near = track(board, gnd, (8, 9), (11, 9))
        far = track(board, gnd, (8, 5), (11, 5))
        ignored = track(board, excluded, (8, 11), (11, 11))
        via_track = track(board, hv, (24, 20), (29, 20))
        via = pcbnew.PCB_VIA(board)
        via.SetPosition(at(26, 21))
        via.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
        via.SetWidth(600_000)
        via.SetDrill(300_000)
        via.SetNet(gnd)
        board.Add(via)
        pour = zone(board, "pour", [(16, 11), (19, 11), (19, 13), (16, 13)], gnd)
        pour.SetFilledPolysList(pcbnew.F_Cu, pour.Outline())
        pour.SetIsFilled(True)
        far_pour = zone(board, "far pour", [(16, 5), (19, 5), (19, 6), (16, 6)], gnd)
        far_pour.SetFilledPolysList(pcbnew.F_Cu, far_pour.Outline())
        far_pour.SetIsFilled(True)
        one = part(board, "U1", 35, 10, hv)
        other_pad = add_pad(one, 35, 12, gnd, number="2")
        test_pad = part(board, "U2", 37, 12, hv)
        other = next(iter(test_pad.Pads()))
        self.save(board)
        self.src.with_suffix(".kicad_pro").write_text("{}", encoding="utf-8")
        dru = self.src.with_suffix(".kicad_dru")
        existing = b'(version 1)\r\n# Existing user rule\r\n(rule "base" (constraint clearance (min 0.2mm)))\r\n'
        dru.write_bytes(existing)
        rules = {"isolation": [{"name": "large", "nets": ["hv*"], "from": ["g?d"], "distance": 3},
                               {"name": "small", "nets": ["hv*"], "from": ["g?d"], "distance": 0.5}]}
        write_rules(rules, board, dru)
        saved = dru.read_bytes()
        self.assertTrue(saved.startswith(existing))
        write_rules(rules, board, dru)
        self.assertEqual(dru.read_bytes(), saved)
        report = self.root / "drc.json"
        result = subprocess.run([str(cli), "pcb", "drc", "--format", "json", "-o", str(report), str(self.src)],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        violations = json.loads(report.read_text(encoding="utf-8"))["violations"]
        pairs = [{item["uuid"] for item in v["items"]} for v in violations
                 if v["type"] == "clearance" and "Rubberband isolation large" in v["description"]]

        def ids(*items):
            return {item.m_Uuid.AsString() for item in items}

        self.assertIn(ids(hv_track, near), pairs, violations)
        self.assertIn(ids(hv_track, pour), pairs, violations)
        self.assertIn(ids(via_track, via), pairs, violations)
        self.assertIn(ids(other_pad, other), pairs, violations)
        self.assertTrue(all(not p.intersection(ids(far, far_pour, ignored)) for p in pairs))
        self.assertNotIn(ids(next(p for p in one.Pads() if p.GetNumber() == "1"), other_pad), pairs)
        write_rules({}, board, dru)
        self.assertEqual(dru.read_bytes(), existing)


if __name__ == "__main__":
    unittest.main()
