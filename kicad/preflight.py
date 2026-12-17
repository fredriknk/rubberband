"""KiCad DRC reports, placement fault classification and reference cache."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

import pcbnew
from zones import design_zones


COPPER = {"clearance", "shorting_items", "tracks_crossing", "hole_clearance", "hole_to_hole", "copper_edge_clearance",
          "items_not_allowed", "annular_width", "via_diameter", "drill_out_of_range", "track_width", "zones_intersect"}
PLACEMENT = COPPER - {"zones_intersect", "tracks_crossing", "via_diameter", "track_width"}
COURTYARDS = {"courtyards_overlap", "pth_inside_courtyard", "npth_inside_courtyard"}
PART_REF = re.compile(r" of (\S+)(?: on | \(|$)")
KICAD_CLI = Path(sys.executable).with_name("kicad-cli.exe" if os.name == "nt" else "kicad-cli")


def drc_file(path):
    return path.with_suffix(".drc.json")


def drc(path, work, *, full=False, timeout=180):
    out = drc_file(work / path.name)
    # User settings can add several seconds to each invocation.
    config = work / "kicad-config"
    config.mkdir(exist_ok=True)
    severity = ["--severity-all"] if full else ["--severity-error", "--severity-warning"]
    with (work / "drc.log").open("w", encoding="utf-8") as log:
        try:
            result = subprocess.run(
                [str(KICAD_CLI), "pcb", "drc", "--format", "json", *severity, "-o", str(out), str(path)],
                stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=timeout,
                env={**os.environ, "KICAD_CONFIG_HOME": str(config), "PYTHONUTF8": "1"},
            )
        except subprocess.TimeoutExpired as error:
            raise ValueError("KiCad rule check timed out") from error
    if result.returncode or not out.exists():
        raise ValueError("KiCad rule check failed: " + (work / "drc.log").read_text(errors="replace")[-400:])
    report = json.loads(out.read_text(encoding="utf-8"))
    # The file retains every severity. Scoring still uses errors and warnings only.
    active = {**report}
    for key in ("violations", "unconnected_items"):
        active[key] = [v for v in report[key] if not v.get("excluded")]
    return len(active["unconnected_items"]), counts(active, lambda v: v["type"] in COPPER), active


def part_ref(item):
    match = PART_REF.search(item["description"])
    return match[1] if match else ""


def fault_key(violation):
    # KiCad keeps the same UUID when a pad or board edge moves.
    return violation["type"], tuple(sorted((part_ref(item), item.get("uuid") or item["description"])
                                           for item in violation["items"]))


def counts(report, include):
    return Counter(fault_key(v) for v in report["violations"] if include(v))


def placement_violations(board, report):
    pours = {z.m_Uuid.AsString() for z in design_zones(board)}
    return [v for v in report["violations"] if v["type"] in PLACEMENT
            and all(item.get("uuid") not in pours for item in v["items"])]


def reference_counts(board, report):
    copper = counts(report, lambda v: v["type"] in COPPER)
    placement = Counter(map(fault_key, placement_violations(board, report)))
    courtyards = counts(report, lambda v: v["type"] in COURTYARDS)
    return copper, placement, courtyards


def cached_reference(directory, reference, rules, mode, override, measure):
    if directory is None:
        return measure()
    directory.mkdir(parents=True, exist_ok=True)
    source = Path(__file__).parent
    files = (reference, rules, rules.with_suffix(".kicad_dru") if rules else None,
             *(source / name for name in ("route.py", "preflight.py", "zones.py", "ground.py")))
    key = [pcbnew.Version(), mode, sorted(set(override)),
           [hashlib.sha256(p.read_bytes()).hexdigest() if p and p.is_file() else None for p in files]]
    cache = directory / (hashlib.sha256(json.dumps(key).encode()).hexdigest() + ".json")
    try:
        return tuple(Counter({(kind, tuple(map(tuple, items))): n for kind, items, n in group})
                     for group in json.loads(cache.read_text(encoding="utf-8")))
    except (FileNotFoundError, ValueError, TypeError):
        pass
    result = measure()
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as fh:
        tmp = Path(fh.name)
        json.dump([[(kind, items, n) for (kind, items), n in group.items()] for group in result], fh)
    try:
        os.replace(tmp, cache)
    except PermissionError:
        if not cache.is_file():
            raise
    finally:
        tmp.unlink(missing_ok=True)
    return result


def fault_points(fault, kind):
    items = fault["items"]
    refs = sorted({ref for item in items if (ref := part_ref(item))})
    non_zone_positions = [item["pos"] for item in items
                          if "pos" in item and not item["description"].startswith("Zone ")]
    for item in items:
        pos = item.get("pos")
        if kind == "unrouted" and item["description"].startswith("Zone ") and non_zone_positions:
            # A zone has no meaningful endpoint. Its reported anchor is on the outline.
            pos = non_zone_positions[0]
        if pos is not None:
            yield {**pos, "kind": kind, "refs": refs}


def sort_points(points):
    return sorted(points, key=lambda p: (p["kind"], p["x"], p["y"], p["refs"]))


def placement_report(board, report, own, reference, seconds):
    _, placement, courtyards = own
    _, ref_placement, ref_courtyards = reference
    new = placement - ref_placement
    kinds = Counter()
    for (kind, _), n in new.items():
        kinds[kind] += n
    hot, overlaps = [], []
    courtyard_faults = courtyards - ref_courtyards
    refs_by_uuid = {f.m_Uuid.AsString(): str(f.GetReference()) for f in board.GetFootprints()}
    for v in placement_violations(board, report):
        key = fault_key(v)
        if new[key]:
            hot.extend(fault_points(v, v["type"]))
            new[key] -= 1
    for v in report["violations"]:
        key = fault_key(v)
        if courtyard_faults[key]:
            refs = sorted({ref for item in v["items"]
                           if (ref := refs_by_uuid.get(item.get("uuid")) or part_ref(item))})
            overlaps.append({"kind": v["type"], "refs": refs})
            courtyard_faults[key] -= 1
    return dict(faults=sum(kinds.values()), excused=sum((placement & ref_placement).values()),
                kinds=kinds, hot=sort_points(hot), courtyards=overlaps, seconds=round(seconds, 3))
