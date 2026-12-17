"""Run with KiCad's Python: python -m unittest discover -s kicad."""

from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
import unittest

import pcbnew

from export import main
from schematic import Pin, Symbol, load, match_instances, parse, wire_groups


FIXTURES = Path(__file__).parent / "fixtures"


def parts_by_ref(circuit):
    return {part["ref"]: part for part in circuit["parts"]}


class CircuitTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def fixture(self, name):
        folder = self.folder / name
        shutil.copytree(FIXTURES / name, folder)
        return folder / name

    def export(self, base, *, circuit=True, schematic=True):
        board, facts = self.folder / "board.json", self.folder / "circuit.json"
        main(base.name, str(board), str(base.with_suffix(".kicad_pcb")),
             schematic=base.with_suffix(".kicad_sch") if schematic else None,
             circuit=facts if circuit else None)
        return board.read_bytes(), facts.read_bytes() if circuit else None

    def test_contract_and_determinism(self):
        base = self.fixture("two-chips")
        rules = base.with_suffix(".kicad_dru")
        rules.write_text("(version 1)", encoding="utf-8")
        constraints = base.with_suffix(".rubberband.json")
        constraints.write_text('{"keepouts":[{"x0":50,"y0":51,"x1":51,"y1":52}]}', encoding="utf-8")
        board = base.with_suffix(".kicad_pcb")
        board.write_text(board.read_text(encoding="utf-8").replace("(setup", '(net 99 "Unused")\n(setup', 1),
                         encoding="utf-8")
        first = self.export(base)
        self.assertEqual(first, self.export(base))
        c = json.loads(first[1])
        self.assertEqual(set(c), set("format version name sources digest facts parts nets wires sheets repeats board unknown diagnostics".split()))
        self.assertEqual((c["format"], c["version"]), ("rubberband-circuit", 1))
        self.assertEqual(set(c["board"]), set("outline holes edgeClearance copperLayers stackup rules keepouts".split()))
        self.assertEqual(c["board"]["copperLayers"], ["F.Cu", "B.Cu"])
        self.assertEqual(c["board"]["keepouts"], [{"x0": 50, "y0": 51, "x1": 51, "y1": 52}])
        self.assertIn({"kind": "dielectric", "name": "dielectric 1", "thickness": 1.51, "epsilonR": 4.5,
                       "lossTangent": 0.02, "material": "FR4"}, c["board"]["stackup"])
        self.assertEqual(c["sources"], {key: sha256(file.read_bytes()).hexdigest() for key, file in {
            "board": board, "project": base.with_suffix(".kicad_pro"), "rules": rules, "constraints": constraints,
            "schematic:two-chips.kicad_sch": base.with_suffix(".kicad_sch")}.items()})
        self.assertEqual(c["digest"], sha256(json.dumps(c["sources"], sort_keys=True,
                                                      separators=(",", ":")).encode()).hexdigest())
        nets = {n["name"]: n for n in c["nets"]}
        self.assertEqual(nets["Unused"]["pads"], 0)
        self.assertEqual({k: nets["+3V3"][k] for k in ("track", "clearance", "via", "pairWidth", "pairGap")},
                         dict(track=0.4, clearance=0.23, via=0.7, pairWidth=0.2, pairGap=0.25))
        connector = parts_by_ref(c)["J1"]
        self.assertEqual(set(connector), set("id ref value footprint side locked pose body path match symbols sheet connector pads".split()))
        self.assertEqual(set(connector["pads"][0]), set("id num net x y w h name type unit wire".split()))
        self.assertEqual([(p["name"], p["type"]) for p in connector["pads"]], [("VIN", "power_out"), ("GND", "power_out")])

    def test_facts_ignore_moved_parts_but_not_changed_nets(self):
        base = self.fixture("two-chips")
        board = base.with_suffix(".kicad_pcb")
        first = json.loads(self.export(base)[1])
        b = pcbnew.LoadBoard(str(board))
        f = next(f for f in b.GetFootprints() if f.GetReference() == "C1")
        f.SetPosition(f.GetPosition() + pcbnew.VECTOR2I(1000000, 0))
        b.Save(str(board))
        moved = json.loads(self.export(base)[1])
        self.assertNotEqual(first["digest"], moved["digest"])
        self.assertEqual(first["facts"], moved["facts"])
        next(p for p in f.Pads() if p.GetNetname() == "+3V3").SetNet(b.FindNet("GND"))
        b.Save(str(board))
        self.assertNotEqual(first["facts"], json.loads(self.export(base)[1])["facts"])

    def test_legacy_export_bytes(self):
        base = self.fixture("two-chips")
        # Captured with the pre-circuit exporter on the same KiCad 10 fixture.
        for schematic, digest in ((False, "bea1fad4e3fbf2ee332f3ccde2965748296f11d23be758d3adca1ffc0ae0d6d6"),
                                  (True, "ee2e2f07fdd5e7ebd3241aae112f9c6e735105e8656b7e5299e9ed47c852dee0")):
            legacy, _ = self.export(base, circuit=False, schematic=schematic)
            self.assertEqual(sha256(legacy).hexdigest(), digest)
            with_ids, facts = self.export(base, schematic=schematic)
            board = json.loads(with_ids)
            for part in board["parts"]:
                for pad in part["pads"]:
                    self.assertTrue(pad.pop("id"))
            self.assertEqual(json.dumps(board, separators=(",", ":"), ensure_ascii=False).encode("utf-8"), legacy)
            if not schematic:
                c = json.loads(facts)
                self.assertEqual({p["match"] for p in c["parts"]}, {"missing"})
                self.assertEqual([d["code"] for d in c["diagnostics"]], ["symbol-missing"])

    def test_pad_ids_survive_reorder_and_unsaved_ids_are_omitted(self):
        base = self.fixture("two-chips")
        original = parts_by_ref(json.loads(self.export(base)[1]))["U1"]["pads"]
        board = base.with_suffix(".kicad_pcb")
        contents = board.read_text(encoding="utf-8")
        pads = re.findall(r'^ \(pad.*$', contents, re.MULTILINE)
        a, b = pads[:2]
        self.assertIn(a + "\n" + b, contents)
        reordered = contents.replace(a + "\n" + b, b + "\n" + a, 1)
        stamped = re.sub(r'\(uuid "([^"]+)"\)', lambda m: f'(tstamp "{m[1].upper()}")', a)
        board.write_text(reordered.replace(a, stamped, 1), encoding="utf-8")
        rotated = parts_by_ref(json.loads(self.export(base)[1]))["U1"]["pads"]
        self.assertEqual(rotated, original)
        missing = re.sub(r' \(uuid "[^"]+"\)', "", a)
        board.write_text(reordered.replace(a, missing, 1), encoding="utf-8")
        _, facts = self.export(base)
        self.assertEqual(self.export(base)[1], facts)
        c = json.loads(facts)
        first, second, *_ = parts_by_ref(c)["U1"]["pads"]
        self.assertNotIn("id", first)
        self.assertEqual(second, original[1])
        self.assertEqual([d["code"] for d in c["diagnostics"]], ["pad-id-missing"])

    def test_repeats_units_duplicate_references_and_mismatch(self):
        base = self.fixture("repeated")
        c = json.loads(self.export(base)[1])
        by_ref = parts_by_ref(c)
        repeated, = c["repeats"]
        self.assertEqual({by_ref["U1"]["sheet"], by_ref["U2"]["sheet"]}, set(repeated))
        self.assertEqual(c["sources"]["schematic:channel.kicad_sch"],
                         sha256(base.with_name("channel.kicad_sch").read_bytes()).hexdigest())
        for i in (1, 2):
            chip = by_ref[f"U{i}"]
            self.assertEqual(chip["match"], "path")
            self.assertEqual([s["unit"] for s in chip["symbols"]], [1, 2])
            self.assertEqual([p["unit"] for p in chip["pads"]], [1, 1, 2, 2])
        self.assertNotEqual(by_ref["U1"]["symbols"][0]["path"], by_ref["U2"]["symbols"][0]["path"])
        for p in (p for p in c["parts"] if p["ref"] == "R9"):
            self.assertEqual((p["match"], p["symbols"]), ("ambiguous", []))
        diagnostics = {d["code"]: d for d in c["diagnostics"]}
        self.assertEqual(set(diagnostics), {"duplicate-reference", "symbol-ambiguous", "net-mismatch"})
        self.assertEqual(diagnostics["net-mismatch"]["nets"], ["GND", "STALE_GND"])
        self.assertEqual(set(diagnostics["net-mismatch"]["parts"]), {by_ref["U2"]["id"], by_ref["C2"]["id"]})
        self.assertIn("stackup", c["unknown"])
        self.assertTrue({"hierarchical", "sheet-pin"} <= {l["kind"] for w in c["wires"] for l in w["labels"]})
        self.check_expected(base, c)

    def test_label_evidence_and_handwritten_owners(self):
        base = self.fixture("two-chips")
        c = json.loads(self.export(base)[1])
        parts = self.check_expected(base, c)
        by_ref = parts_by_ref(c)
        self.assertTrue({"local", "global", "power"} <= {l["kind"] for w in c["wires"] for l in w["labels"]})
        for assignment in json.loads(base.with_name("expected.json").read_text())["decoupling"]:
            a, b = (parts[t["part"]][t["pad"]]["wire"] for t in (assignment["capacitor"], assignment["owner"]))
            self.assertEqual(a == b, assignment["ref"] != "C4")
        self.assertEqual({p["match"] for p in by_ref.values()}, {"path"})

    def test_reference_fallback_requires_a_unique_package_and_footprint(self):
        base = self.fixture("repeated")
        sheets = load(base.with_suffix(".kicad_sch"), details=True)
        r9 = [s for s in sheets[0].symbols if s.ref == "R9"]
        parts = [dict(ref="U1"), dict(ref="R9")]
        exact, matched, ambiguous = match_instances(sheets, parts, ["", ""])
        self.assertFalse(exact)
        self.assertEqual(list(matched.values()), [0, 0])
        self.assertEqual(ambiguous, {s.path: {1} for s in r9})
        # Exact paths still disambiguate independently of the duplicate references.
        parts.append(dict(ref="R9"))
        exact, matched, ambiguous = match_instances(sheets, parts, ["", r9[0].path, r9[1].path])
        self.assertEqual(exact, {r9[0].path: 1, r9[1].path: 2})
        self.assertFalse(ambiguous)

    def check_expected(self, base, c):
        expected = json.loads(base.with_name("expected.json").read_text(encoding="utf-8"))
        parts = {p["id"]: {pad["num"]: pad for pad in p["pads"]} for p in c["parts"]}
        for claim in expected["decoupling"]:
            for t in (claim["capacitor"], claim["owner"]):
                self.assertEqual(parts[t["part"]][t["pad"]]["net"], t["net"])
        for group in expected["groups"]:
            self.assertTrue(set(group["parts"]) <= parts.keys())
        return parts

    def test_coincident_pins_without_a_wire(self):
        drawing = parse("(kicad_sch)")
        symbols = [Symbol(f"/root/{i}", f"R{i}", "R", (0, 0), [Pin("1", (0, 0), "passive")], True, False)
                   for i in range(2)]
        groups, ids = wire_groups(drawing, symbols, [])
        self.assertEqual(ids, {groups[0, 0]})
        # Some KiCad libraries stack several hidden NC pins on one point.
        for symbol in symbols:
            symbol.pins[0].kind = "no_connect"
        self.assertEqual(wire_groups(drawing, symbols, []), ({}, set()))


if __name__ == "__main__":
    unittest.main()
