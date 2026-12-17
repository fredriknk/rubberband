"""Use the same saved mechanical fixture for the engine and KiCad checkers."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import pcbnew

from export import main as export
from intent_check import report
from test_zones_preflight import board_with_pads, point


ROOT = Path(__file__).resolve().parent.parent


def envelope(x0, y0, x1, y1):
    return [dict(x=x, y=y) for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]


def fixture():
    parts = [
        ("Card1", "Side-entry microSD", 5, 10),
        ("R1", "Blocker", 1.5, 11),
        ("Card2", "Top-entry microSD", 12, 10),
        ("J3", "Terminal block", 16, 5),
        ("USB1", "USB connector", 3, 16),
    ]
    board = board_with_pads(*[(ref, x, y, False) for ref, _, x, y in parts], end=24)
    by_ref = {}
    for f, (ref, value, x, y) in zip(sorted(board.GetFootprints(), key=lambda f: f.GetReference()), parts):
        f.SetReference(ref)
        f.SetValue(value)
        by_ref[ref] = f
        pad = next(iter(f.Pads()))
        pad.SetSize(point(0.36, 0.36))
        pad.SetPosition(point(x + (0.8 if ref != "R1" else 0), y))
        if ref == "R1":
            courtyard = next(g for g in f.GraphicalItems() if isinstance(g, pcbnew.PCB_SHAPE))
            courtyard.SetStart(point(x - 0.5, y - 0.5))
            courtyard.SetEnd(point(x + 0.5, y + 0.5))
    def claim(ref, id, purpose, **fields):
        return dict(partId=by_ref[ref].m_Uuid.AsString(), id=id, kind="access", purpose=purpose, entry=fields.pop("entry", "side"),
                    decision="accepted", priority=fields.pop("priority", "required"), dimensionSource="Mechanical fixture",
                    evidence=[dict(source="designer")], **fields)
    claims = [
        claim("Card1", "card", "insertion", reach="external", direction=dict(x=-1, y=0), edges=["left", "top"],
              envelope=envelope(-8, 0.25, -1.5, 2)),
        claim("Card2", "top", "insertion", entry="top", envelope=envelope(-1, -1, 1, 1)),
        claim("J3", "screwdriver", "tool", entry="top", envelope=envelope(-0.8, -0.8, 0.8, 0.8), heightMm=6),
        claim("J3", "wire", "cable", reach="internal", envelope=envelope(-4, -1, -1.5, 1)),
        claim("USB1", "usb", "cable", reach="external", depthMm=4, widthMm=3, priority="strong"),
    ]
    return board, by_ref, claims


class MechanicalAccessTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "the checker comparison uses Node")
    def test_saved_fixture_matches_engine_after_turn_flip_and_resize(self):
        board, parts, claims = fixture()
        card, blocker = parts["Card1"], parts["R1"]
        edge = next(iter(board.GetDrawings()))
        with TemporaryDirectory() as name:
            folder = Path(name)
            paths = {}
            for stage in ("blocked", "clear", "turned", "back-clear", "back-blocked", "shrunk"):
                if stage == "clear":
                    blocker.SetPosition(point(8, 11))
                elif stage == "turned":
                    card.SetPosition(point(8, 5))
                    card.SetOrientationDegrees(270)
                    blocker.SetPosition(point(7, 1.5))
                elif stage == "back-clear":
                    card.SetPosition(point(5, 10))
                    card.SetOrientationDegrees(0)
                    card.Flip(card.GetPosition(), True)
                    blocker.SetPosition(point(1.5, 9))
                elif stage == "back-blocked":
                    blocker.Flip(blocker.GetPosition(), True)
                elif stage == "shrunk":
                    edge.SetStart(point(2.1, 0))
                pcb = folder / f"{stage}.kicad_pcb"
                self.assertTrue(pcbnew.SaveBoard(str(pcb), board))
                paths[stage] = pcb
                export(stage, str(pcb.with_suffix(".json")), str(pcb),
                       circuit=str(folder / "circuit.json") if stage == "blocked" else None)
            claims_path = folder / "claims.json"
            claims_path.write_text(json.dumps(claims), encoding="utf-8")
            result = subprocess.run(["node", "--input-type=module", "-e", """
                import { readFileSync } from 'node:fs';
                import { join } from 'node:path';
                import { compileIntent } from './src/engine/compile-intent.ts';
                import { evaluateIntent } from './src/engine/evaluate-intent.ts';
                const [dir, ...stages] = process.argv.slice(1);
                const read = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
                const circuit = read('circuit');
                const original = read('blocked');
                const intent = compileIntent(original, circuit, {
                  format: 'rubberband-intent', version: 1,
                  circuit: { name: circuit.name, digest: circuit.digest }, claims: read('claims'),
                });
                const results = Object.fromEntries(stages.map(name => {
                  const board = read(name);
                  const access = intent.access.map(r => ({
                    ...r, part: board.parts.findIndex(p => p.id === original.parts[r.part].id),
                  }));
                  return [name, evaluateIntent({ ...board, intent: { ...intent, access } }, board.starts.human)];
                }));
                process.stdout.write(JSON.stringify({ intent, results }));
                """, str(folder), *paths], cwd=ROOT, capture_output=True, text=True, timeout=20, check=True)
            engine = json.loads(result.stdout)
            self.assertFalse([d for d in engine["intent"]["diagnostics"] if d["severity"] == "error"])
            for (stage, path), status in zip(paths.items(), ("failed", "passed", "failed", "passed", "failed", "passed")):
                with self.subTest(stage=stage):
                    checked = report(path, engine["intent"])["rows"]
                    placed = engine["results"][stage]
                    self.assertEqual([row["status"] for row in checked], [status, "passed", "unsupported", "passed", "passed"])
                    for a, b in zip(checked, placed):
                        for key in ("status", "blockers", "measuredMm", "what", "reason"):
                            self.assertEqual(a.get(key), b.get(key), (key, a, b))
            intent = folder / "compiled.json"
            intent.write_text(json.dumps(engine["intent"]), encoding="utf-8")
            run = subprocess.run([sys.executable, "-B", str(ROOT / "kicad" / "constraints.py"), str(paths["blocked"]),
                                  "--reference", str(paths["blocked"]), "--intent", str(intent), "--json"],
                                 capture_output=True, text=True, timeout=20)
            self.assertEqual(run.returncode, 1, run.stderr)
            self.assertTrue(any(row["rule"] == "access" and "R1" in row["parts"] for row in json.loads(run.stdout)))
