import json
from pathlib import Path
import tempfile
import unittest

import pcbnew

from antenna import add_rule_areas, margins, reference_usage
from apply import apply
from areas import ANTENNA_MARGIN, polygon
from constraints import check

MM = 1_000_000


def at(x, y):
    return pcbnew.VECTOR2I(round(x * MM), round(y * MM))


def rectangular_board():
    board = pcbnew.BOARD()
    for p, q in [((0, 0), (30, 0)), ((30, 0), (30, 24)), ((30, 24), (0, 24)), ((0, 24), (0, 0))]:
        item = pcbnew.PCB_SHAPE(board)
        item.SetShape(pcbnew.SHAPE_T_SEGMENT)
        item.SetLayer(pcbnew.Edge_Cuts)
        item.SetStart(at(*p))
        item.SetEnd(at(*q))
        board.Add(item)
    return board


def footprint(board, ref, x, y):
    f = pcbnew.FOOTPRINT(board)
    f.SetReference(ref)
    f.SetValue("ESP32-C3-WROOM-02" if ref == "U1" else "resistor")
    p = pcbnew.PAD(f)
    p.SetAttribute(pcbnew.PAD_ATTRIB_SMD)
    layers = pcbnew.LSET()
    layers.AddLayer(pcbnew.F_Cu)
    p.SetLayerSet(layers)
    p.SetSize(at(0.6, 0.6))
    f.Add(p)
    if ref == "U1":
        p.SetPosition(at(0, -2))
        zone = pcbnew.ZONE(f)
        zone.SetIsRuleArea(True)
        zone.SetDoNotAllowZoneFills(True)
        zone.SetDoNotAllowPads(True)
        zone.SetLayerSet(layers)
        zone.Outline().Append(polygon([(-2, 1), (2, 1), (2, 4), (-2, 4)]))
        f.Add(zone)
    f.SetPosition(at(x, y))
    board.Add(f)
    return f


def track_and_pour(board):
    track = pcbnew.PCB_TRACK(board)
    track.SetStart(at(6, 22))
    track.SetEnd(at(7, 22))
    track.SetWidth(150_000)
    track.SetLayer(pcbnew.B_Cu)
    board.Add(track)
    shape = polygon([(13, 21.5), (15, 21.5), (15, 23), (13, 23)])
    zone = pcbnew.ZONE(board)
    zone.SetZoneName("test pour")
    zone.SetLayer(pcbnew.F_Cu)
    zone.Outline().Append(shape)
    zone.SetFilledPolysList(pcbnew.F_Cu, shape)
    zone.SetIsFilled(True)
    board.Add(zone)
    return zone


class AntennaMarginTest(unittest.TestCase):
    def test_apply_moves_antenna_guards_and_report_measures_parts_tracks_and_pours(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            src, placed, again, poses = (root / name for name in ("base.kicad_pcb", "placed.kicad_pcb", "again.kicad_pcb", "poses.json"))
            board = rectangular_board()
            module = footprint(board, "U1", 9, 20)
            footprint(board, "R1", 19, 10)
            key = module.m_Uuid.AsString()
            self.assertTrue(pcbnew.SaveBoard(str(src), board))
            original = pcbnew.LoadBoard(str(src))
            poses.write_text(json.dumps({"poses": {key: {"x": 10, "y": 20, "rot": 0}}}), encoding="utf-8")
            apply(src, poses, placed)
            candidate = pcbnew.LoadBoard(str(placed))
            guards = [z for z in candidate.Zones() if z.GetZoneName().startswith(ANTENNA_MARGIN)]
            self.assertEqual(len(guards), 2)
            self.assertTrue(all(z.GetDoNotAllowZoneFills() and z.GetDoNotAllowTracks() and z.GetDoNotAllowVias()
                                and z.IsOnLayer(pcbnew.F_Cu) and z.IsOnLayer(pcbnew.B_Cu) for z in guards))
            self.assertEqual(sorted(z.Outline().BBox().GetLeft() for z in guards), [3 * MM, 12 * MM])
            apply(placed, poses, again)
            self.assertEqual(len(list(pcbnew.LoadBoard(str(again)).Zones())), 2)
            next(f for f in candidate.GetFootprints() if f.GetReference() == "R1").SetPosition(at(5, 22))
            track_and_pour(candidate)
            issues = [item for item in check(candidate, original, {}) if item["rule"] == "antenna"]
            self.assertEqual({item["detail"].split()[0] for item in issues}, {"part", "track", "pour"})
            self.assertTrue(all(not item["soft"] for item in issues))
            self.assertEqual(len(margins(candidate, {"roles": {"U1": "none"}})), 0)
            reference = pcbnew.LoadBoard(str(placed))
            track_and_pour(reference)
            usage = reference_usage(reference, {})
            add_rule_areas(reference, {}, usage)
            self.assertFalse(any(z.GetZoneName().startswith(ANTENNA_MARGIN) for z in reference.Zones()))
            soft = [item for item in check(candidate, reference, {}) if item["rule"] == "antenna" and item["soft"]]
            self.assertEqual({item["detail"].split()[0] for item in soft}, {"track", "pour"})
