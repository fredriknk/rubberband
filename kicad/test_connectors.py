"""Set RUBBERBAND_CONNECTOR_BOARDS to the directory containing mine/ and gh/."""
import json
import math
import os
from pathlib import Path
import unittest

import pcbnew

from export import local, outline, pose, r

ROOT = os.environ.get("RUBBERBAND_CONNECTOR_BOARDS")
BOARDS = {
    "mine": ("relay", "digital", "analog", "soilsense", "methane"),
    "gh": ("motion", "geiger", "esprelay", "nrf", "soil", "manualmux"),
}


def nearest_edge(ring, x, y):
    area = sum(a["x"] * b["y"] - a["y"] * b["x"] for a, b in zip(ring, ring[1:] + ring[:1]))
    winding = 1 if area > 0 else -1
    candidates = []
    for a, b in zip(ring, ring[1:] + ring[:1]):
        dx, dy = b["x"] - a["x"], b["y"] - a["y"]
        length = math.hypot(dx, dy)
        if not length:
            continue
        vx, vy = x - a["x"], y - a["y"]
        t = max(0, min(1, (vx * dx + vy * dy) / length**2))
        distance = math.hypot(vx - t * dx, vy - t * dy)
        nx, ny = winding * dy / length, -winding * dx / length
        candidates.append((distance, nx, ny, vx * nx + vy * ny))
    return min(candidates)


def opening_at_edge(ring, placement, body, connector):
    angle = math.radians(placement["rot"])
    c, s = math.cos(angle), math.sin(angle)
    fx, fy = connector["facing"]["x"], connector["facing"]["y"]
    wx, wy = fx * c + fy * s, -fx * s + fy * c
    x, y = (body["x0"] + body["x1"]) / 2, (body["y0"] + body["y1"]) / 2
    reach = connector["front"] - x * fx - y * fy
    results = []
    # A deep slot in a corner may lie closer to another edge than its opening does, so measure from both.
    for at, left in ((0, reach), (reach, 0)):
        u, v = x + at * fx, y + at * fy
        _, nx, ny, distance = nearest_edge(ring, placement["x"] + u * c + v * s, placement["y"] - u * s + v * c)
        dot = wx * nx + wy * ny
        results.append((abs(math.degrees(math.atan2(wx * ny - wy * nx, dot))), distance + left * dot))
    return min(results)


class ConnectorTests(unittest.TestCase):
    @unittest.skipUnless(ROOT and Path(ROOT).is_dir(), "set RUBBERBAND_CONNECTOR_BOARDS")
    def test_openings_face_out(self):
        print("\nBoard        Part   Opening      Angle  Real (mm)  Chosen (mm)")
        marked = 0
        for group, names in BOARDS.items():
            for name in names:
                with self.subTest(board=name):
                    board = pcbnew.LoadBoard(str(Path(ROOT) / group / f"{name}.kicad_pcb"))
                    ring, _ = outline(board)
                    clearance = r(board.GetDesignSettings().m_CopperEdgeClearance)
                    for fp in board.GetFootprints():
                        placement = pose(fp)
                        _, body, _, connector = local(fp, clearance)
                        if not connector:
                            continue
                        marked += 1
                        fx, fy = connector["facing"]["x"], connector["facing"]["y"]
                        deviation, actual = opening_at_edge(ring, placement, body, connector)
                        print(f"{name:<12} {fp.GetReference():<6} ({fx:2},{fy:2}) {deviation:8.2f}"
                              f" {actual:10.2f} {connector['overhang']:12.2f}")
                        with self.subTest(part=fp.GetReference()):
                            self.assertLessEqual(deviation, 2)
        self.assertGreaterEqual(marked, 17)

    def test_fixture_openings_face_out(self):
        root = Path(__file__).resolve().parents[1] / "boards"
        for name, expected in (("esp32", {"USB1"}), ("aipin", {"USB1", "Card1"}), ("espaper", {"USB1", "FPC1"})):
            with self.subTest(board=name):
                board = json.loads((root / f"{name}.json").read_text(encoding="utf-8"))
                marked = set()
                for part, placement in zip(board["parts"], board["starts"]["human"]):
                    if connector := part.get("connector"):
                        marked.add(part["ref"])
                        deviation, _ = opening_at_edge(board["outline"], placement, part["body"], connector)
                        self.assertLessEqual(deviation, 2, part["ref"])
                self.assertEqual(marked, expected)
