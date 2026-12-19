"""Run with KiCad's Python: python -B -m unittest discover -s kicad -p test_route.py."""

import json
import os
from collections import Counter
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
import widen
from ground import is_ground
from zones import repour


HERE = Path(__file__).resolve().parent
EXAMPLES = os.environ.get("RUBBERBAND_EXAMPLES")
FREEROUTING = os.environ.get("FREEROUTING")
ESP32 = "led_badge/layouts/esp32_minimal/esp32_minimal.kicad_pcb"


def pours(board):
    return [zone for zone in board.Zones() if not zone.GetIsRuleArea()]


class WidthTests(unittest.TestCase):
    def board(self, nets):
        board = pcbnew.BOARD()
        for number, (name, pin, size) in enumerate(nets, 1):
            net = pcbnew.NETINFO_ITEM(board, name)
            board.Add(net)
            footprint = pcbnew.FOOTPRINT(board)
            footprint.SetReference(f"U{pin}")
            board.Add(footprint)
            for n in ("1", "2"):
                pad = pcbnew.PAD(footprint)
                pad.SetNumber(n)
                pad.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
                pad.SetLayerSet(pcbnew.PAD.SMDMask())
                pad.SetSize(pcbnew.VECTOR2I(size, 1_500_000))
                pad.SetPosition(pcbnew.VECTOR2I(number * 4_000_000, int(n) * 2_000_000))
                pad.SetNet(net)
                footprint.Add(pad)
        return board

    def track(self, board, name, length, width):
        track = pcbnew.PCB_TRACK(board)
        track.SetStart(pcbnew.VECTOR2I(0, 0))
        track.SetEnd(pcbnew.VECTOR2I(length, 0))
        track.SetWidth(width)
        track.SetNet(board.FindNet(name))
        board.Add(track)

    def test_widths_use_length_renamed_pad_set_and_pours(self):
        ref = self.board([("input", 1, 1_200_000), ("power", 2, 1_200_000),
                          ("signal", 3, 300_000), ("qfn", 4, 180_000)])
        for _ in range(4):
            self.track(ref, "input", 100_000, 300_000)
        self.track(ref, "input", 4_000_000, 800_000)
        self.track(ref, "signal", 1_000_000, 150_000)
        self.track(ref, "qfn", 1_000_000, 800_000)
        zone = pcbnew.ZONE(ref)
        zone.SetNet(ref.FindNet("power"))
        zone.SetLayer(pcbnew.F_Cu)
        zone.Outline().NewOutline()
        for x, y in ((0, 0), (1_000_000, 0), (0, 1_000_000)):
            zone.Outline().Append(x, y)
        ref.Add(zone)
        board = self.board([("renamed", 1, 1_200_000), ("power", 2, 1_200_000),
                            ("signal", 3, 300_000), ("qfn", 4, 180_000), ("new", 5, 1_200_000)])
        board.GetDesignSettings().m_TrackMinWidth = 150_000
        default = board.GetDesignSettings().m_NetSettings.GetDefaultNetclass().GetTrackWidth()
        self.assertEqual(route.reference_widths(board, ref), {
            "renamed": 800_000, "power": next(w for w in route.WIDE_STEPS if w > default),
            "signal": 150_000, "qfn": 800_000,
        })

    def test_widening_narrows_only_beside_other_nets_and_keeps_every_connection(self):
        board = self.board([("power", 1, 1_200_000), ("signal", 2, 300_000)])
        for pad in board.GetPads():
            pad.SetPosition(pcbnew.VECTOR2I(50_000_000, pad.GetPosition().x))  # out of the way
        self.track(board, "power", 20_000_000, 200_000)
        other = pcbnew.PCB_TRACK(board)
        other.SetStart(pcbnew.VECTOR2I(9_000_000, 500_000))
        other.SetEnd(pcbnew.VECTOR2I(11_000_000, 500_000))
        other.SetWidth(200_000)
        other.SetNet(board.FindNet("signal"))
        board.Add(other)
        report = widen.widen(board, {"power": 800_000})
        power = sorted((t for t in board.GetTracks() if t.GetNetname() == "power"), key=lambda t: t.GetStart().x)
        self.assertEqual((power[0].GetStart().x, power[-1].GetEnd().x), (0, 20_000_000))
        for a, b in zip(power, power[1:]):
            self.assertEqual((a.GetEnd().x, a.GetEnd().y), (b.GetStart().x, b.GetStart().y))
        self.assertEqual([power[0].GetWidth(), power[-1].GetWidth()], [800_000, 800_000])
        clearance = other.GetOwnClearance(pcbnew.F_Cu)
        tight = [t.GetWidth() for t in power if t.GetStart().x < 11_000_000 and t.GetEnd().x > 9_000_000]
        self.assertTrue(tight and all(200_000 <= w <= 2 * (500_000 - 100_000 - clearance) for w in tight), tight)
        self.assertEqual(other.GetWidth(), 200_000)
        self.assertEqual(report["power"]["wanted"], 0.8)
        self.assertGreaterEqual(report["power"]["reached"], 15)

    def test_teardrops_are_not_copper_areas(self):
        ref, board = (self.board([("signal", 1, 1_200_000)]) for _ in range(2))
        self.track(ref, "signal", 1_000_000, 200_000)
        zone = pcbnew.ZONE(ref)
        zone.SetNet(ref.FindNet("signal"))
        zone.SetLayer(pcbnew.F_Cu)
        zone.Outline().NewOutline()
        for x, y in ((0, 0), (1_000_000, 0), (0, 1_000_000)):
            zone.Outline().Append(x, y)
        ref.Add(zone)
        # KiCad's Python cannot mark a zone as a teardrop, so pretend it is one.
        with patch.object(pcbnew.ZONE, "IsTeardropArea", return_value=True):
            self.assertEqual(route.reference_widths(board, ref), {"signal": 200_000})
        self.assertGreater(route.reference_widths(board, ref)["signal"], 200_000)


class FeedbackTests(unittest.TestCase):
    def test_reviewed_width_retries_only_when_needed_and_keeps_the_more_complete_route(self):
        source = HERE / "fixtures" / "two-chips" / "two-chips.kicad_pcb"
        claim = {"id": "rail", "kind": "power", "net": "+3V3", "width": {"minimumMm": 0.6}}
        for guided, wide_open in ((False, 0), (True, 0), (True, 1)):
            with self.subTest(guided=guided, wide_open=wide_open), tempfile.TemporaryDirectory() as folder:
                work = Path(folder)
                calls = []

                def router(args, bare, routed, _work):
                    reviewed = getattr(args, "reviewed_router_widths", {})
                    calls.append(reviewed)
                    shutil.copyfile(bare, routed)
                    return 0

                def drc(path, folder, **_options):
                    self.assertEqual(path.parent, folder)
                    missing = 23 if path.stem == "bare" else wide_open if calls[-1] else 0
                    route.drc_file(path).write_text(str(missing), encoding="utf-8")
                    return missing, Counter(), {"unconnected_items": [], "violations": []}

                args = SimpleNamespace(board=source, out=work / "out.kicad_pcb", timeout=20, widths=False, width_mode=None,
                                       reference=None, rules=source.with_suffix(".kicad_pro"), router="freerouting",
                                       zones="preserve", ground_net=[], limits={}, preflight="off", preflight_only=False,
                                       compiled_intent={"checks": [claim] if guided else []})
                with (patch.object(route, "freerouting", router), patch.object(route, "drc", drc), patch.object(route, "fill")):
                    result = route.score_layout(args, work)
                self.assertEqual(result["unrouted"], 0)
                self.assertEqual(route.drc_file(args.out).read_text(encoding="utf-8"), "0")
                if not guided:
                    self.assertEqual(calls, [{}])
                    self.assertNotIn("widthRouting", result)
                else:
                    self.assertEqual(calls, [{"+3V3": 600_000}] + ([{}] if wide_open else []))
                    width = result["widthRouting"]
                    self.assertEqual(width["selected"], "ordinary" if wide_open else "reviewed")
                    if wide_open:
                        self.assertIn("fewer missing connections (0 versus 1)", width["reason"])

    def test_child_timeouts_use_the_remaining_attempt_budget(self):
        with patch.object(route.time, "monotonic", return_value=20):
            self.assertEqual(route.remaining(SimpleNamespace(deadline=25.5), 180), 5.5)
            self.assertEqual(route.remaining(SimpleNamespace(deadline=25.5), 3), 3)
            self.assertEqual(route.remaining(SimpleNamespace(), 180), 180)
            with self.assertRaisesRegex(ValueError, "budget expired"):
                route.remaining(SimpleNamespace(deadline=19), 180)

    def test_score_layout_breaks_out_track_and_arc_length_and_vias_by_net(self):
        board = pcbnew.BOARD()
        critical = pcbnew.NETINFO_ITEM(board, "critical")
        ordinary = pcbnew.NETINFO_ITEM(board, "ordinary")
        board.Add(critical)
        board.Add(ordinary)

        def point(x, y):
            return pcbnew.VECTOR2I(pcbnew.FromMM(x), pcbnew.FromMM(y))

        def add(item, net):
            item.SetNet(net)
            board.Add(item)

        track = pcbnew.PCB_TRACK(board)
        track.SetStart(point(0, 0))
        track.SetEnd(point(3, 4))
        add(track, critical)
        arc = pcbnew.PCB_ARC(board)
        arc.SetStart(point(3, 4))
        arc.SetMid(point(4, 5))
        arc.SetEnd(point(5, 4))
        add(arc, critical)
        other = pcbnew.PCB_TRACK(board)
        other.SetStart(point(10, 0))
        other.SetEnd(point(12, 0))
        add(other, ordinary)
        via = pcbnew.PCB_VIA(board)
        via.SetPosition(point(5, 4))
        add(via, critical)

        def router(_args, _bare, routed, _work):
            routed.touch()
            return 0

        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            args = SimpleNamespace(board=work / "board.kicad_pcb", out=work / "out.kicad_pcb",
                                   reference=None, rules=None, router="freerouting", zones="preserve",
                                   ground_net=[], limits={}, preflight="off", preflight_only=False)
            report = {"unconnected_items": [], "violations": []}
            args.board.touch()
            route.drc_file(work / "routed.kicad_pcb").touch()
            with (patch.object(route, "prepare"), patch.object(route, "fill"), patch.object(route, "freerouting", router),
                  patch.object(route, "drc", return_value=(0, Counter(), report)), patch.object(route, "load", return_value=board)):
                result = route.score_layout(args, work)
        self.assertAlmostEqual(result["nets"]["critical"], 8.142, places=6)
        self.assertEqual(result["nets"]["ordinary"], 2)
        self.assertEqual(result["net_vias"], {"critical": 1})
        self.assertEqual((result["track_mm"], result["vias"], result["score"]), (10.1, 1, 15.1))

    def test_stuck_only_after_passes_without_progress(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / "router.log"
            for counts, expected in (([], False), ([7, 3, 4, 3], False), ([7, 3, 4, 3, 5], True),
                                     ([9, 8, 7, 6, 5], False), ([4, 0, 0, 0, 0], False)):
                log.write_text("".join(f"Auto-routing pass #{i} on board 'x' was completed in 1 seconds with score 9 ({n} unrouted and 0 violations).\n"
                                       for i, n in enumerate(counts, 1)), encoding="utf-8")
                self.assertEqual(route.stuck(log, 3), expected, counts)

    def test_hot_spots_use_non_zone_end_and_counted_faults(self):
        def item(description, uuid, x, y):
            return {"description": description, "uuid": uuid, "pos": {"x": x, "y": y}}

        pad = item("Pad 1 [gnd] of R3 on F.Cu", "pad", 10, 20)
        zone = item("Zone [gnd] on F.Cu", "zone", 0, 0)
        track = item("Track [gnd] on F.Cu", "track", 11, 21)
        other = item("Pad 4 [gnd] of U4 on F.Cu", "other", 12, 22)
        new = {"type": "clearance", "items": [pad, other]}
        excused = {"type": "shorting_items", "items": [other, track]}
        placement_only = {"type": "copper_edge_clearance", "items": [other]}
        bare = {"violations": [new, placement_only]}
        routed = {"violations": [new, excused],
                  "unconnected_items": [{"items": [zone, pad]}, {"items": [track, zone]}]}
        hot = route.hot_spots(bare, routed, Counter(map(route.fault_key, [new, placement_only])))
        self.assertEqual(hot, [
            {"kind": "clearance", "x": 10, "y": 20, "refs": ["R3", "U4"]},
            {"kind": "clearance", "x": 12, "y": 22, "refs": ["R3", "U4"]},
            {"kind": "copper_edge_clearance", "x": 12, "y": 22, "refs": ["U4"]},
            *([{"kind": "unrouted", "x": 10, "y": 20, "refs": ["R3"]}] * 2),
            *([{"kind": "unrouted", "x": 11, "y": 21, "refs": []}] * 2),
        ])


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
                               "--reference", self.source, "--json", "--zones", "standardized", *options)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            result = json.loads(proc.stdout)
            scores.append({k: v for k, v in result.items() if k not in {"seconds", "work", "preflight"}})
            self.assertEqual(output.with_suffix(".kicad_pro").read_bytes(), original[1])
            if options:
                self.assertTrue((Path(result["work"]) / "router.log").is_file())
            else:
                self.assertNotIn("work", result)
                self.assertEqual(list(self.work.glob("rubberband-route-*")), [])

        self.assertEqual(scores[0], scores[1])
        self.assertEqual((result["score"], result["unrouted"], result["violations"], result["vias"]),
                         (140.4, 0, 0, 8))
        self.assertEqual(result["hot"], [])
        self.assertEqual(len(result["via_positions"]), result["vias"])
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
        route.prepare(self.source, reference, self.project, mode="standardized")
        excused = route.drc(reference, self.work)[1]
        template = pcbnew.LoadBoard(str(reference))
        expected_outline = pours(template)[0].Outline().Format()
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
                route.prepare(candidate, bare, self.project, template, mode="standardized")
                prepared = pcbnew.LoadBoard(str(bare))
                zone = pours(prepared)[0]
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
        self.assertEqual(repour(board), 2)
        output = self.work / "cutout.kicad_pcb"
        route.save(board, output)
        board = pcbnew.LoadBoard(str(output))
        self.assertEqual(sorted(z.Outline().HoleCount(0) for z in pours(board)), [0, 1])
        self.assertEqual({z.GetNetname() for z in pours(board)}, {"gnd"})
        for pad in board.GetPads():
            if is_ground(pad.GetNetname()):
                pad.SetNetCode(0)
        self.assertEqual(repour(board), 0)
        self.assertEqual(pours(board), [])

    def test_both_fanout_modes_keeps_the_better_board(self):
        results = {}
        for mode in ("on", "off", "both"):
            output = self.work / mode / "board.kicad_pcb"
            proc = self.script("route.py", self.source, output, "--tool", FREEROUTING,
                               "--reference", self.source, "--json", "--zones", "standardized", "--fanout", mode)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            results[mode] = json.loads(proc.stdout)
            self.assertIn("violations", json.loads(output.with_suffix(".drc.json").read_text(encoding="utf-8")))
            self.assertEqual(output.with_suffix(".kicad_pro").read_bytes(), self.project.read_bytes())
        best = min(("on", "off"), key=lambda mode: tuple(results[mode][k] for k in ("hard", "violations", "unrouted", "score")))
        self.assertEqual(results["both"]["score"], results[best]["score"])
        self.assertEqual(results["both"]["fanout"], best)
        self.assertEqual(len(route.load(self.work / "both" / "board.kicad_pcb").GetTracks()),
                         len(route.load(self.work / best / "board.kicad_pcb").GetTracks()))
        self.assertEqual(list(self.work.glob("rubberband-route-*")), [])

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

    def test_multilayer_pour_keeps_rule_areas(self):
        board = route.load(self.source)
        board.SetCopperLayerCount(4)
        keepouts = {zone.m_Uuid.AsString() for zone in board.Zones() if zone.GetIsRuleArea()}
        self.assertTrue(keepouts)
        self.assertEqual(repour(board), 1)
        output = self.work / "multilayer.kicad_pcb"
        route.save(board, output)
        zones = list(route.load(output).Zones())
        self.assertEqual({z.m_Uuid.AsString() for z in zones if z.GetIsRuleArea()}, keepouts)
        pour, = [zone for zone in zones if not zone.GetIsRuleArea()]
        self.assertEqual(set(pour.GetLayerSet().Seq()), {pcbnew.F_Cu, pcbnew.In1_Cu, pcbnew.In2_Cu, pcbnew.B_Cu})

    def test_multilayer_router_uses_signal_layers_and_keeps_placement(self):
        board = route.load(self.source)
        board.SetCopperLayerCount(4)
        board.SetLayerName(pcbnew.In1_Cu, "Ground Plane")
        board.SetLayerType(pcbnew.In1_Cu, pcbnew.LT_POWER)
        repour(board)
        bare, routed = self.work / "bare.kicad_pcb", self.work / "routed.kicad_pcb"
        route.save(board, bare)

        def router(cmd, *args, **kwargs):
            self.assertIn("--router.optimizer.enabled=false", cmd)
            self.assertIn("--router.autorouter.max_passes=1", cmd)
            dsn = (self.work / "board.dsn").read_text(encoding="utf-8")
            self.assertRegex(dsn, r"\(layer In1\.Cu\s+\(type signal\)")
            self.assertIn("(wire_keepout ", dsn)
            self.assertIn("(via_keepout ", dsn)
            self.assertNotIn("Ground Plane", dsn)
            (self.work / "board.ses").write_text(
                "(session board\n  (placement\n    (resolution um 10)\n  )\n  (routes)\n)\n",
                encoding="utf-8",
            )
            return 0

        def import_routes(import_board, session):
            self.assertNotIn("(placement", Path(session).read_text(encoding="utf-8"))
            self.assertEqual(import_board.GetLayerName(pcbnew.In1_Cu), "In1.Cu")
            return True

        args = SimpleNamespace(tool=FREEROUTING, passes=1, threads=1, timeout=1, fast=True)
        with patch.object(route, "run", side_effect=router), patch.object(
            pcbnew, "ImportSpecctraSES", side_effect=import_routes
        ):
            self.assertEqual(route.freerouting(args, bare, routed, self.work), 0)
        output = route.load(routed)
        self.assertEqual(output.GetLayerName(pcbnew.In1_Cu), "Ground Plane")
        self.assertEqual(output.GetLayerType(pcbnew.In1_Cu), pcbnew.LT_POWER)


if __name__ == "__main__":
    unittest.main()
