import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import pcbnew

import route
from areas import overlaps
from ground import ground_nets, is_ground
from route_faults import describe_faults
from zones import compare_zones, inventory, prepare_zones, repour


def point(x, y):
    return pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y))


def board_with_pads(*pads, end=30):
    board = pcbnew.BOARD()
    board.SetCopperLayerCount(4)
    edge = pcbnew.PCB_SHAPE(board)
    edge.SetShape(pcbnew.SHAPE_T_RECT)
    edge.SetLayer(pcbnew.Edge_Cuts)
    edge.SetStart(point(0, 0))
    edge.SetEnd(point(end, 20))
    board.Add(edge)
    for index, (name, x, y, through) in enumerate(pads, 1):
        net = board.FindNet(name)
        if net is None:
            net = pcbnew.NETINFO_ITEM(board, name)
            board.Add(net)
        footprint = pcbnew.FOOTPRINT(board)
        footprint.SetReference(f"U{index}")
        footprint.SetPosition(point(x, y))
        board.Add(footprint)
        courtyard = pcbnew.PCB_SHAPE(footprint)
        courtyard.SetShape(pcbnew.SHAPE_T_RECT)
        courtyard.SetLayer(pcbnew.F_CrtYd)
        courtyard.SetStart(point(x - 1.5, y - 1.5))
        courtyard.SetEnd(point(x + 1.5, y + 1.5))
        footprint.Add(courtyard)
        pad = pcbnew.PAD(footprint)
        pad.SetNumber("1")
        pad.SetSize(point(1.4, 1.4))
        pad.SetPosition(point(x, y))
        pad.SetNet(net)
        if through:
            pad.SetAttribute(pcbnew.PAD_ATTRIB_PTH)
            pad.SetLayerSet(pcbnew.PAD.PTHMask())
            pad.SetDrillSize(point(0.6, 0.6))
        else:
            pad.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
            pad.SetLayerSet(pcbnew.PAD.SMDMask())
        footprint.Add(pad)
    return board


def add_zone(board, net, name, layers, priority, bounds):
    zone = pcbnew.ZONE(board)
    zone.SetNet(board.FindNet(net))
    zone.SetZoneName(name)
    layer_set = pcbnew.LSET()
    for layer in layers:
        layer_set.AddLayer(layer)
    zone.SetLayerSet(layer_set)
    zone.SetAssignedPriority(priority)
    zone.SetLocalClearance(pcbnew.FromMM(0.25))
    zone.SetPadConnection(pcbnew.ZONE_CONNECTION_FULL)
    zone.Outline().NewOutline()
    x1, y1, x2, y2 = bounds
    for x, y in ((x1, y1), (x2, y1), (x2, y2), (x1, y2)):
        p = point(x, y)
        zone.Outline().Append(p.x, p.y)
    board.Add(zone)
    return zone


class ZonesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)

    def script(self, board, *args):
        return subprocess.run([sys.executable, "-B", route.__file__, str(board), *map(str, args)],
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=90, env={**os.environ, "TEMP": str(self.work), "TMP": str(self.work)})

    def placed_copy(self, board):
        source = self.work / "source.kicad_pcb"
        route.save(board, source)
        return route.load(source)

    def test_a_stuck_fill_falls_back_to_one_pour_at_a_time(self):
        board = board_with_pads(("VCC", 6, 10, True), ("GND", 14, 10, True))
        add_zone(board, "VCC", "left", [pcbnew.F_Cu, pcbnew.B_Cu], 2, (3, 3, 11, 16))
        add_zone(board, "GND", "right", [pcbnew.F_Cu], 2, (8, 3, 18, 16))
        filled = []
        for seconds in (30, 0.01):
            path = self.work / f"fill-{seconds}.kicad_pcb"
            route.save(board, path)
            route.fill(path, seconds=seconds)
            filled.append({z.GetZoneName(): round(z.GetFilledPolysList(pcbnew.F_Cu).Area() / 1e9)
                           for z in route.load(path).Zones()})
        self.assertEqual(*filled)
        self.assertTrue(all(filled[0].values()))

    def test_follow_rotates_local_pour_and_leaves_large_and_untouched_pours(self):
        reference = board_with_pads(("VCC", 5, 5, True), ("VCC", 8, 5, True), ("GND", 15, 10, True))
        add_zone(reference, "VCC", "local", [pcbnew.F_Cu, pcbnew.B_Cu], 3, (3, 3, 10, 7))
        add_zone(reference, "GND", "plane", [pcbnew.F_Cu], 0, (0.1, 0.1, 29.9, 19.9))
        placed = self.placed_copy(reference)
        changes = {}
        before = {z.key: z for z in inventory(placed)}
        prepare_zones(placed, "follow", reference, (), {}, changes)
        self.assertEqual(changes, {})
        self.assertEqual(before, {z.key: z for z in inventory(placed)})
        for f in placed.GetFootprints():
            if f.GetReference() in {"U1", "U2"}:
                f.SetOrientationDegrees(90)
                f.SetPosition(point(20, 12 if f.GetReference() == "U1" else 9))
        lineage = {}
        prepare_zones(placed, "follow", reference, (), lineage, changes)
        zones = {z.GetZoneName(): z for z in placed.Zones()}
        self.assertEqual(zones["local"].Outline().BBox().GetLeft(), pcbnew.FromMM(18))
        self.assertEqual(zones["local"].Outline().BBox().GetTop(), pcbnew.FromMM(7))
        self.assertAlmostEqual(zones["local"].Outline().Area() / 1e12, 28)
        after = {z.key: z for z in inventory(placed)}
        self.assertEqual([z for z in before.values() if z.key[2] == "plane"],
                         [z for z in after.values() if z.key[2] == "plane"])
        local = next(k for k in before if k[2] == "local")
        self.assertEqual(after[local].settings, before[local].settings)
        self.assertEqual(changes, {after[local].uuid: {"action": "moved"}})

    def test_follow_refits_clips_and_reports_separated_pads(self):
        reference = board_with_pads(("VCC", 5, 5, True), ("VCC", 8, 5, True), ("GND", 15, 5, True))
        add_zone(reference, "VCC", "local", [pcbnew.F_Cu], 3, (3, 3, 10, 7))
        add_zone(reference, "GND", "other", [pcbnew.F_Cu], 3, (14, 3, 17, 7))
        rule = add_zone(reference, "GND", "exclusion", [pcbnew.F_Cu], 0, (10, 5.8, 14, 8))
        rule.SetIsRuleArea(True)
        rule.SetDoNotAllowZoneFills(True)
        rule.SetNetCode(0)
        placed = self.placed_copy(reference)
        parts = {f.GetReference(): f for f in placed.GetFootprints()}
        parts["U1"].SetPosition(point(10, 5))
        parts["U2"].SetPosition(point(13, 5))
        parts["U2"].SetOrientationDegrees(90)
        changes = {}
        prepare_zones(placed, "follow", reference, (), {}, changes)
        zones = {z.GetZoneName(): z for z in placed.Zones()}
        local = zones["local"]
        self.assertEqual(changes[local.m_Uuid.AsString()], {"action": "refit"})
        self.assertFalse(overlaps(local.Outline(), zones["other"].Outline()))
        self.assertFalse(overlaps(local.Outline(), zones["exclusion"].Outline()))
        self.assertTrue(all(local.Outline().Collide(p.GetPosition())
                            for p in placed.GetPads() if p.GetNetname() == "VCC"))

        placed = self.placed_copy(reference)
        parts = {f.GetReference(): f for f in placed.GetFootprints()}
        parts["U2"].SetPosition(point(26, 5))
        changes = {}
        prepare_zones(placed, "follow", reference, (), {}, changes)
        pcbnew.ZONE_FILLER(reference).Fill(reference.Zones())
        before = inventory(placed)
        pcbnew.ZONE_FILLER(placed).Fill(placed.Zones())
        report, hard = compare_zones("follow", inventory(reference), before, inventory(placed), {}, changes)
        self.assertEqual(report["missing"][0]["reason"], "pads too far apart")
        self.assertEqual(hard, 1)

    def test_corridor_reports_ends_and_blocks_on_other_nets_and_rule_areas(self):
        board = board_with_pads(("VCC", 4, 5, False), ("VCC", 16, 5, False), ("GND", 7, 5, True),
                                ("GND", 10, 5, False), ("GND", 9, 9, False))
        add_zone(board, "GND", "foreign", [pcbnew.B_Cu], 3, (6, 4, 8, 6))
        add_zone(board, "VCC", "same", [pcbnew.F_Cu], 3, (5, 4, 6, 6))
        rule = add_zone(board, "GND", "blocked", [pcbnew.F_Cu], 0, (13, 4, 14, 6))
        rule.SetIsRuleArea(True)
        rule.SetDoNotAllowTracks(True)
        ends = [p for p in board.GetPads() if p.GetNetname() == "VCC"]
        report = {"unconnected_items": [{"items": [
            {"description": "Pad 1 [VCC]", "uuid": p.m_Uuid.AsString(),
             "pos": {"x": p.GetPosition().x / 1e6, "y": p.GetPosition().y / 1e6}} for p in ends]}], "violations": []}
        fault, = describe_faults(board, report, report, {}, {})
        self.assertEqual(fault["nets"], ["VCC"])
        self.assertEqual(set(e["ref"] for e in fault["endpoints"]), {"U1", "U2"})
        self.assertEqual(set(b["kind"] for b in fault["blockers"]), {"pad", "hole", "body", "pour", "rule area"})
        self.assertFalse({"same", "U5"} & {b["ref"] for b in fault["blockers"]})

    def test_ground_domains_and_standardized_pours(self):
        for name in ("GND", "AGND", "DGND", "PGND", "GNDA", "GNDD", "GNDREF", "GND1",
                     "VSS", "VSSA", "EARTH", "GROUND", "/power/GNDREF"):
            self.assertTrue(is_ground(name), name)
        for name in ("GNDSWITCH_EN", "PGND_SENSE", "/GND/signal", "AVSS_EN"):
            self.assertFalse(is_ground(name), name)
        board = board_with_pads(("GNDREF", 4, 8, True), ("AGND", 12, 8, False),
                                ("DGND", 14, 8, False), ("GNDREF", 20, 8, True))
        self.assertEqual(ground_nets(board), ["GNDREF", "AGND", "DGND"])
        self.assertEqual(ground_nets(board, ["DGND", "AGND"]), ["AGND", "DGND"])
        self.assertEqual(prepare_zones(board, "preserve", None, (), {}), 0)
        self.assertEqual(compare_zones("preserve", [], [], [], {})[1], 0)
        self.assertEqual(repour(board), 1)
        net, layers, _, _ = inventory(board)[0].key
        self.assertEqual(net, "GNDREF")
        self.assertEqual(set(layers), {"F.Cu", "In1.Cu", "In2.Cu", "B.Cu"})
        self.assertEqual(repour(board, override=["DGND"]), 1)
        self.assertEqual(inventory(board)[0].key[0], "DGND")

    def test_preserve_and_rebuild(self):
        pads = (("AGND", 5, 5, True), ("DGND", 18, 8, True))
        reference = board_with_pads(*pads)
        full = add_zone(reference, "AGND", "full", [pcbnew.F_Cu, pcbnew.B_Cu], 0, (0.1, 0.1, 29.9, 19.9))
        local = add_zone(reference, "DGND", "local", [pcbnew.F_Cu], 3, (12, 2, 26, 14))
        source, bare = (self.work / name for name in ("source.kicad_pcb", "bare.kicad_pcb"))
        route.save(reference, source)
        self.assertEqual(route.prepare(source, bare, None), 2)
        self.assertEqual(inventory(route.load(bare)), inventory(route.load(source)))

        candidate = board_with_pads(*pads, end=20)
        lineage = {}
        self.assertEqual(prepare_zones(candidate, "rebuild", reference, (), lineage), 2)
        areas = {z.GetZoneName(): z for z in candidate.Zones()}
        self.assertAlmostEqual(areas["full"].Outline().Area() / 1e12, 400)
        self.assertAlmostEqual(areas["local"].Outline().Area() / 1e12, 96)
        self.assertEqual(list(areas["full"].GetLayerSet().Seq()), list(full.GetLayerSet().Seq()))
        self.assertEqual(areas["local"].GetAssignedPriority(), local.GetAssignedPriority())
        self.assertEqual(areas["local"].GetLocalClearance(), local.GetLocalClearance())
        with self.assertRaisesRegex(ValueError, "missing net"):
            prepare_zones(board_with_pads(pads[0]), "rebuild", reference, (), {})

    def test_missing_and_unfilled_pours(self):
        board = board_with_pads(("GND", 5, 5, True))
        zone = add_zone(board, "GND", "bottom and top", [pcbnew.F_Cu, pcbnew.B_Cu], 0, (1, 1, 10, 10))
        pcbnew.ZONE_FILLER(board).Fill(board.Zones())
        expected = inventory(board)
        self.assertEqual(expected[0].filled, {"F.Cu", "B.Cu"})
        zone.UnFill()
        unfilled = inventory(board)
        report, hard = compare_zones("preserve", expected, expected, unfilled, {})
        self.assertEqual(hard, 2)
        self.assertEqual({z["layer"] for z in report["unfilled"]}, {"F.Cu", "B.Cu"})
        report, hard = compare_zones("preserve", expected, expected, [], {})
        self.assertEqual(hard, 1)
        self.assertEqual(report["missing"][0]["name"], "bottom and top")
        self.assertEqual(compare_zones("preserve", unfilled, unfilled, unfilled, {})[1], 0)
        next(iter(board.GetPads())).SetPosition(point(20, 15))
        report, hard = compare_zones("preserve", expected, expected, inventory(board), {})
        self.assertEqual((hard, len(report["unfilled"])), (0, 2))

    def test_rebuild_counts_a_filled_local_pour_cut_off_by_the_new_outline(self):
        reference = board_with_pads(("GND", 25, 8, True))
        add_zone(reference, "GND", "local", [pcbnew.F_Cu], 0, (22, 2, 29, 14))
        pcbnew.ZONE_FILLER(reference).Fill(reference.Zones())
        candidate = board_with_pads(("GND", 15, 8, True), end=20)
        lineage = {}
        self.assertEqual(prepare_zones(candidate, "rebuild", reference, (), lineage), 0)
        report, hard = compare_zones("rebuild", inventory(reference), inventory(candidate), inventory(candidate), lineage)
        self.assertEqual(hard, 1)
        self.assertTrue(report["missing"][0]["fault"])

    def test_preflight_reject_report_and_reference_cache(self):
        board = board_with_pads(("GND", 5, 5, False), ("signal", 10, 5, False), ("signal", 20, 5, False))
        clean, short, out = (self.work / f"{name}.kicad_pcb" for name in ("clean", "short", "out"))
        route.save(board, clean)
        ok = self.script(clean, "--preflight-only")
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertEqual(json.loads(ok.stdout)["faults"], 0)

        footprint = next(f for f in board.GetFootprints() if f.GetReference() == "U2")
        footprint.SetPosition(point(5, 5))
        route.save(board, short)
        rejected = self.script(short, out, "--preflight", "reject", "--tool", self.work / "unused")
        self.assertEqual(rejected.returncode, 1, rejected.stdout + rejected.stderr)
        result = json.loads(rejected.stdout)
        self.assertTrue(result["rejected"])
        self.assertIn("shorting_items", result["preflight"]["kinds"])
        self.assertIn({"kind": "courtyards_overlap", "refs": ["U1", "U2"]}, result["preflight"]["courtyards"])
        self.assertFalse(out.exists())
        self.assertNotIn("log", result)

        reference = self.work / "reference.kicad_pcb"
        route.save(board, reference)
        cache = self.work / "cache"
        for _ in range(2):
            accepted = self.script(short, "--preflight-only", "--reference", reference, "--reference-cache", cache)
            self.assertEqual(accepted.returncode, 0, accepted.stdout + accepted.stderr)
            result = json.loads(accepted.stdout)
            self.assertEqual(result["faults"], 0)
            self.assertGreater(result["excused"], 0)
        self.assertEqual(len(list(cache.iterdir())), 1)

    def test_broken_constraints_are_hard_faults(self):
        source, moved = self.work / "source.kicad_pcb", self.work / "moved.kicad_pcb"
        route.save(board_with_pads(("HV", 4, 8, False), ("LOW", 12, 8, False)), source)
        source.with_suffix(".rubberband.json").write_text(json.dumps({
            "fixed": ["U1"], "isolation": [{"nets": ["HV"], "distance": 3}]}))
        self.assertEqual(self.script(source, "--preflight-only").returncode, 0)
        board = route.load(source)
        board.FindFootprintByReference("U1").SetPosition(point(9, 8))
        route.save(board, moved)
        done = self.script(moved, self.work / "out.kicad_pcb", "--reference", source, "--tool", "unused", "--preflight", "reject", "--json")
        result = json.loads(done.stdout.splitlines()[-1])
        self.assertTrue(result["rejected"])
        self.assertEqual({r["rule"] for r in result["preflight"]["constraints"]}, {"fixed", "isolation"})
        self.assertEqual(result["preflight"]["kinds"], {"clearance": 1})

    def test_routing_checks_fixed_parts_against_the_resized_reference(self):
        from resize import resize_file

        source, resized = self.work / "source.kicad_pcb", self.work / "resized.kicad_pcb"
        route.save(board_with_pads(("GND", 25, 8, True)), source)
        source.with_suffix(".rubberband.json").write_text('{"fixed":["U1"]}', encoding="utf-8")
        resize_file(source, resized, 3, 1)
        done = self.script(resized, "--preflight-only", "--reference", source, "--placement-reference", resized)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(json.loads(done.stdout)["constraints"], [])
        done = self.script(resized, "--preflight-only", "--reference", source)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertEqual([r["rule"] for r in json.loads(done.stdout)["constraints"]], ["fixed"])

    @unittest.skipUnless(os.environ.get("FREEROUTING"), "set FREEROUTING")
    def test_freerouting_preserves_overlapping_ground_and_power_zones_and_routes_outside_local_pour(self):
        board = board_with_pads(("AGND", 5, 5, True), ("AGND", 23, 5, False),
                                ("DGND", 16, 12, True), ("VCC", 7, 15, True), ("VCC", 25, 15, True))
        board.SetLayerName(pcbnew.In1_Cu, "Power Plane")
        board.SetLayerType(pcbnew.In1_Cu, pcbnew.LT_POWER)
        add_zone(board, "AGND", "local", [pcbnew.F_Cu, pcbnew.B_Cu], 2, (1, 1, 10, 10))
        add_zone(board, "DGND", "overlap", [pcbnew.F_Cu], 1, (7, 8, 20, 18))
        add_zone(board, "VCC", "power", [pcbnew.In1_Cu], 4, (1, 1, 29, 19))
        keepout = add_zone(board, "DGND", "no fill", [pcbnew.F_Cu], 0, (7, 6, 8, 7))
        keepout.SetIsRuleArea(True)
        keepout.SetNetCode(0)
        keepout.SetDoNotAllowZoneFills(True)
        keepout.SetDoNotAllowTracks(False)
        keepout.SetDoNotAllowVias(False)
        source, out = (self.work / f"{name}.kicad_pcb" for name in ("source", "out"))
        route.save(board, source)
        done = self.script(source, out, "--tool", os.environ["FREEROUTING"], "--fast", "--threads", 1, "--json")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        result = json.loads(done.stdout)
        self.assertEqual((result["zones"]["kept"], result["hard"], result["unrouted"]), (3, 0, 0), result)
        self.assertGreater(result["nets"].get("AGND", 0), 10)
        self.assertEqual(result["zones"]["changed"], [])
        output = route.load(out)
        self.assertEqual([z.GetZoneName() for z in output.Zones() if z.GetIsRuleArea()], ["no fill"])
        self.assertEqual(output.GetLayerName(pcbnew.In1_Cu), "Power Plane")
        self.assertEqual(output.GetLayerType(pcbnew.In1_Cu), pcbnew.LT_POWER)
