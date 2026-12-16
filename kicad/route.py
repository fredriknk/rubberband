"""Autoroute a placed board and judge the result with KiCad's own rule check.

usage: python route.py BOARD.kicad_pcb OUT.kicad_pcb --router freerouting|krt --tool PATH
                       [--reference ORIGINAL.kicad_pcb] [--rules PROJECT.kicad_pro] [--widths]
                       [--passes N] [--fast] [--fanout on|off|both] [--give-up N] [--python PYTHON] [--json] [--keep-work]

Run with KiCad's own Python. Every layout is treated the same way: old tracks, vias and zones
are removed and one ground pour covers the whole board.
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pcbnew

COPPER = {"clearance", "shorting_items", "tracks_crossing", "hole_clearance", "hole_to_hole", "copper_edge_clearance",
          "items_not_allowed", "annular_width", "via_diameter", "drill_out_of_range", "track_width", "zones_intersect"}
GROUND = re.compile(r"(?<![a-z0-9])(?:[adp]?gnd|vss|earth)(?![a-z0-9])", re.I)
PART_REF = re.compile(r" of (\S+)(?: on | \(|$)")
# Score in "equivalent mm of track", lower is better. A missing connection or a rule violation is a
# fault someone must fix by hand, so one costs more than any sensible amount of extra track.
FAULT_MM, VIA_MM = 200, 5
KICAD_CLI = Path(sys.executable).with_name("kicad-cli.exe" if os.name == "nt" else "kicad-cli")
WIDE_STEPS = (300_000, 500_000, 800_000, 1_200_000)
FINE_WIDTH = 150_000


def run(cmd, timeout, log, cwd=None, env=None):
    with open(log, "w", encoding="utf-8", errors="replace") as fh:
        try:
            return subprocess.run([str(c) for c in cmd], stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                  timeout=timeout, cwd=cwd, env={**os.environ, "PYTHONUTF8": "1", **(env or {})}).returncode
        except subprocess.TimeoutExpired:
            return "timeout"


PASS = re.compile(r"Auto-routing pass #\d+ .*\((\d+) unrouted")


def stuck(log, patience):
    """Whether the last passes brought no fewer missing connections than an earlier one."""
    counts = [int(n) for n in PASS.findall(log.read_text(encoding="utf-8", errors="replace"))]
    best = counts.index(min(counts)) if counts else 0
    return bool(counts) and counts[best] > 0 and len(counts) - 1 - best >= patience


def run_until_stuck(cmd, timeout, log, cwd, patience):
    """Like run, but stop the router once it keeps failing on the same connections."""
    end = time.monotonic() + timeout
    with open(log, "w", encoding="utf-8", errors="replace") as fh:
        process = subprocess.Popen([str(c) for c in cmd], stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=cwd)
        try:
            while True:
                try:
                    return process.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    if stuck(log, patience):
                        return "stuck"
                    if time.monotonic() > end:
                        return "timeout"
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


def prepare(src, dst, rules, template=None):
    """Strip routing and give the board one standard ground pour. Returns the number of pours."""
    shutil.copyfile(src, dst)
    copy_rules(rules, dst)
    b = load(dst)
    for t in list(b.GetTracks()):
        b.Delete(t)
    for f in list(b.GetFootprints()):
        if not f.Pads():
            b.Delete(f)  # logos: not placed by Rubberband, so they would sit in the way at random
            continue
        for p in f.Pads():
            if p.GetAttribute() == pcbnew.PAD_ATTRIB_PTH and p.GetSizeX() <= p.GetDrillSizeX() and p.GetSizeY() <= p.GetDrillSizeY():
                p.SetNetCode(0)  # a locating peg without copper cannot be connected
    pours = repour(b, template)
    save(b, dst)
    return pours


def repour(b, template=None):
    """Cover every copper layer with the most common ground net.

    Reuse the reference zone's settings when available, and replace its outline.
    """
    nets = Counter(p.GetNetname() for p in b.GetPads() if GROUND.search(p.GetNetname()))
    net = min(nets, key=lambda n: (-nets[n], n.casefold(), n)) if nets else None
    source = b if template is None else template
    settings = max(
        (z for z in source.Zones() if not z.GetIsRuleArea() and net and z.GetNetname() == net),
        key=lambda z: z.Outline().Area(), default=None,
    )
    keep = settings if source is b else None
    for z in list(b.Zones()):
        if z.GetIsRuleArea():
            continue
        if keep is None or z.m_Uuid.AsString() != keep.m_Uuid.AsString():
            b.Delete(z)
    if net is None:
        return 0
    edge = pcbnew.SHAPE_POLY_SET()
    if not b.GetBoardPolygonOutlines(edge, True) or not edge.OutlineCount():
        raise ValueError("board has no closed Edge.Cuts outline")
    if keep is None:
        keep = pcbnew.ZONE(settings) if settings is not None else pcbnew.ZONE(b)
        keep.SetParent(b)
        keep.SetNet(b.FindNet(net))
        b.Add(keep)
    layers = pcbnew.LSET.AllCuMask(b.GetCopperLayerCount())
    # A saved KiCad zone keeps only one exterior contour, so use a zone for each island.
    for index in range(edge.OutlineCount()):
        zone = keep
        if index:
            zone = pcbnew.ZONE(keep)
            zone.ResetUuid()
            b.Add(zone)
        zone.UnFill()
        zone.SetLayerSet(layers)
        zone.Outline().RemoveAllContours()
        zone.Outline().Append(edge.UnitSet(index))
    return edge.OutlineCount()


def load(path):
    board = pcbnew.LoadBoard(str(path))
    if board is None:
        raise ValueError(f"could not load {path}")
    return board


def save(b, path):
    if not pcbnew.SaveBoard(str(path), b, True):
        raise ValueError(f"could not save {path}")


def copy_rules(project, board):
    if project:
        shutil.copyfile(project, board.with_suffix(".kicad_pro"))
        custom = project.with_suffix(".kicad_dru")
        if custom.is_file():
            shutil.copyfile(custom, board.with_suffix(".kicad_dru"))


def net_pads(board):
    pads = defaultdict(list)
    for pad in board.GetPads():
        name = str(pad.GetNetname())
        if name and pad.IsOnCopperLayer() and pad.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
            pads[name].append(pad)
    return pads


def pad_signature(pads):
    return frozenset((str(pad.GetParentFootprint().GetReference()), str(pad.GetNumber())) for pad in pads)


def reference_widths(board, reference):
    lengths = defaultdict(Counter)
    for track in reference.GetTracks():
        if track.GetClass() != "PCB_VIA" and track.GetLength() > 0:
            lengths[str(track.GetNetname())][track.GetWidth()] += track.GetLength()
    poured = {str(z.GetNetname()) for z in reference.Zones()
              if not z.GetIsRuleArea() and z.IsOnCopperLayer() and z.Outline().Area() > 0}
    pads_by_net = net_pads(reference)
    by_signature = defaultdict(list)
    for name, pads in pads_by_net.items():
        by_signature[pad_signature(pads)].append(name)

    settings = board.GetDesignSettings()
    default = settings.m_NetSettings.GetDefaultNetclass().GetTrackWidth()
    minimum = settings.m_TrackMinWidth
    steps = sorted(set(WIDE_STEPS) | {default})
    widths = {}
    for name, pads in sorted(net_pads(board).items()):
        original = name
        if name not in pads_by_net and name not in lengths and name not in poured:
            matches = by_signature.get(pad_signature(pads), [])
            if len(matches) != 1:
                continue
            original = matches[0]
        histogram = lengths.get(original)
        if not histogram and original not in poured:
            continue
        typical = default
        if histogram:
            remaining = sum(histogram.values()) / 2
            for width, length in sorted(histogram.items()):
                remaining -= length
                if remaining <= 0:
                    typical = width
                    break
        # Use sub-default widths only when the original routing supports them.
        width = typical if typical < default else min(steps, key=lambda step: (abs(typical - step), step))
        if original in poured:
            width = next((step for step in steps if step > max(width, default)), max(width, default))
        pad_limit = min(min(p.GetSizeX(), p.GetSizeY()) for p in pads)
        if width > pad_limit:
            # A narrow pad can require a sub-default width. Below the fine
            # width, require evidence from the original net or its default.
            floor = min(default, FINE_WIDTH, min(histogram) if histogram else default)
            width = max(min(width, pad_limit // 25_000 * 25_000), floor)
        widths[name] = max(minimum, width)
    return widths


def apply_reference_widths(board_path, reference_path):
    board = load(board_path)
    widths = reference_widths(board, load(reference_path))
    if not widths:
        return widths
    project = board_path.with_suffix(".kicad_pro")
    data = json.loads(project.read_text(encoding="utf-8-sig")) if project.exists() else {}
    settings = data.setdefault("net_settings", {"meta": {"version": 4}})
    classes = settings.setdefault("classes", [])
    assignments = settings.get("netclass_assignments") or {}
    settings["netclass_assignments"] = assignments
    priority = min((c.get("priority", 0) for c in classes), default=1) - 1
    used_names = {c["name"] for c in classes}
    class_names = {}
    for width in sorted(set(widths.values())):
        base = f"Rubberband width {width / 1e6:g} mm"
        name = base
        suffix = 2
        while name in used_names:
            name = f"{base} ({suffix})"
            suffix += 1
        used_names.add(name)
        class_names[width] = name
        # Leave other properties unset so existing classes still supply clearance and via sizes.
        classes.append({"name": name, "priority": priority, "track_width": width / 1e6})
    for net, width in widths.items():
        assignments[net] = [class_names[width], *(assignments.get(net) or [])]
    project.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # The netclass width is a routing preference in KiCad. Add a minimum so DRC
    # also catches a router silently substituting narrower tracks.
    custom = board_path.with_suffix(".kicad_dru")
    original = custom.read_text(encoding="utf-8-sig") if custom.exists() else "(version 1)\n"
    version = re.search(r"(?m)^\s*\(version\s+\d+\)", original)
    if not version:
        raise ValueError(f"missing rule version in {custom}")
    generated = "\n".join(
        f'(rule "{name}"\n'
        f'  (condition "A.hasNetclass(\'{name}\')")\n'
        f'  (constraint track_width (min {width / 1e6:g}mm)))'
        for width, name in class_names.items()
    )
    # Existing explicit rules keep priority over these inferred minima.
    custom.write_text(original[:version.end()] + "\n\n" + generated + "\n" + original[version.end():], encoding="utf-8")
    return widths


def fill(path):
    b = load(path)
    pcbnew.ZONE_FILLER(b).Fill(b.Zones())
    save(b, path)


def drc(path, work):
    out = work / (path.stem + "-drc.json")
    # With the user's own settings every check spent ten seconds of processor time before starting.
    # Copper rules do not depend on them, so use an empty settings folder.
    config = work / "kicad-config"
    config.mkdir(exist_ok=True)
    code = run([KICAD_CLI, "pcb", "drc", "--format", "json", "--severity-error", "--severity-warning", "-o", out, path], 180, work / "drc.log",
               env={"KICAD_CONFIG_HOME": str(config)})
    if code != 0 or not out.exists():
        raise ValueError("KiCad rule check failed: " + (work / "drc.log").read_text(errors="replace")[-400:])
    d = json.loads(out.read_text(encoding="utf-8"))
    d["violations"] = [v for v in d["violations"] if v["type"] in COPPER]
    return len(d["unconnected_items"]), Counter(map(fault_key, d["violations"])), d


def part_ref(item):
    match = PART_REF.search(item["description"])
    return match[1] if match else ""


def fault_key(violation):
    items = []
    for item in violation["items"]:
        # KiCad keeps the same UUID when a pad or board edge moves.
        items.append((part_ref(item), item.get("uuid") or item["description"]))
    return violation["type"], tuple(sorted(items))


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


def hot_spots(bare, routed, counted):
    hot = [p for fault in routed["unconnected_items"] for p in fault_points(fault, "unrouted")]
    remaining = counted.copy()
    # Use routed coordinates for faults present in both reports, then placement-only faults.
    for report in (routed, bare):
        for fault in report["violations"]:
            key = fault_key(fault)
            if remaining[key]:
                hot.extend(fault_points(fault, key[0]))
                remaining[key] -= 1
    return sorted(hot, key=lambda p: (p["kind"], p["x"], p["y"], p["refs"]))


def prepare_router_areas(b):
    """Represent pour, track and via restrictions separately in the router input."""
    zones = list(b.Zones())
    rules = [z for z in zones if z.GetIsRuleArea()]
    exclusions = [z for z in rules if z.GetDoNotAllowZoneFills()]
    for zone in zones:
        if not exclusions or zone.GetIsRuleArea():
            continue
        for layer in zone.GetLayerSet().Seq():
            area = pcbnew.SHAPE_POLY_SET(zone.Outline())
            for rule in exclusions:
                if rule.IsOnLayer(layer):
                    area.BooleanSubtract(rule.Outline())
            for index in range(area.OutlineCount()):
                plane = pcbnew.ZONE(zone)
                plane.ResetUuid()
                plane.SetLayer(layer)
                plane.Outline().RemoveAllContours()
                plane.Outline().Append(area.UnitSet(index))
                b.Add(plane)
        b.Delete(zone)
    changed = bool(exclusions)
    for rule in rules:
        tracks, vias = rule.GetDoNotAllowTracks(), rule.GetDoNotAllowVias()
        if tracks and vias:
            # Freerouting may drop generic keep-outs around SMD pads. Export each
            # restriction explicitly so it can distinguish them from pour exclusions.
            via_rule = pcbnew.ZONE(rule)
            via_rule.ResetUuid()
            via_rule.SetDoNotAllowTracks(False)
            rule.SetDoNotAllowVias(False)
            b.Add(via_rule)
            changed = True
        elif rule.GetDoNotAllowZoneFills() and not (tracks or vias):
            b.Delete(rule)
    return changed


def guard_cutouts(b):
    """Keep tracks and vias the full edge clearance away from cutouts; Freerouting only keeps the track spacing there."""
    settings = b.GetDesignSettings()
    extra = settings.m_CopperEdgeClearance - settings.m_NetSettings.GetDefaultNetclass().GetClearance() + 20000
    edge = pcbnew.SHAPE_POLY_SET()
    if extra <= 0 or not b.GetBoardPolygonOutlines(edge, True):
        return False
    guarded = False
    for hole in (edge.Hole(i, k) for i in range(edge.OutlineCount()) for k in range(edge.HoleCount(i))):
        area = pcbnew.SHAPE_POLY_SET()
        area.AddOutline(hole)
        area.Inflate(int(extra), pcbnew.CORNER_STRATEGY_ROUND_ALL_CORNERS, 5000)
        for tracks in (True, False):  # one restriction per area, see prepare_router_areas
            zone = pcbnew.ZONE(b)
            zone.SetIsRuleArea(True)
            zone.SetDoNotAllowTracks(tracks)
            zone.SetDoNotAllowVias(not tracks)
            zone.SetDoNotAllowPads(False)
            zone.SetDoNotAllowZoneFills(False)
            zone.SetDoNotAllowFootprints(False)
            zone.SetLayerSet(pcbnew.LSET.AllCuMask(b.GetCopperLayerCount()))
            zone.Outline().Append(area)
            b.Add(zone)
        guarded = True
    return guarded


def freerouting(a, src, dst, work):
    dsn, ses = work / "board.dsn", work / "board.ses"
    b = load(src)
    multilayer = b.GetCopperLayerCount() > 2
    names = {}
    changed_types = False
    router_board = src
    if multilayer:
        # KiCad zones use standard layer names. Signal layers remain routable even with a pour.
        for layer in pcbnew.LSET.AllCuMask(b.GetCopperLayerCount()).Seq():
            current, standard = b.GetLayerName(layer), b.GetStandardLayerName(layer)
            if current != standard:
                names[layer] = current
                b.SetLayerName(layer, standard)
            if b.GetLayerType(layer) == pcbnew.LT_POWER:
                b.SetLayerType(layer, pcbnew.LT_SIGNAL)
                changed_types = True
    changed_areas = prepare_router_areas(b)
    if names or changed_types or changed_areas:
        router_board = work / "router.kicad_pcb"
        save(b, router_board)
    if guard_cutouts(b):
        router_board = work / "router.kicad_pcb"
        save(b, router_board)
    if not pcbnew.ExportSpecctraDSN(b, str(dsn)):
        raise ValueError("KiCad could not export the board for Freerouting")
    # KiCad's export leaves out edge, hole and zone rules; Freerouting reads them from the KiCad files.
    design = "+".join(str(x) for x in (dsn, src.with_suffix(".kicad_pro"), router_board) if x.exists())
    cmd = [a.tool, "-de", design, "-do", ses, f"--router.autorouter.max_passes={a.passes}",
           f"--router.max_threads={a.threads}"]
    if getattr(a, "widths", False):
        # Freerouting can retry an entire connection at its neck width.
        cmd += ["--router.automatic_neckdown=false", "--profile.allow_telemetry=false",
                "--usage_and_diagnostic_data.disable_analytics=true"]
    if getattr(a, "fast", False):
        cmd.append("--router.optimizer.enabled=false")
    if getattr(a, "fanout", "on") == "off":
        cmd.append("--router.fanout.enabled=false")
    patience = getattr(a, "give_up", None)
    code = (run_until_stuck(cmd, a.timeout, work / "router.log", work, patience) if patience
            else run(cmd, a.timeout, work / "router.log", cwd=work))
    if code != 0 or not ses.is_file() or ses.stat().st_size == 0:
        return code
    if multilayer:
        # Placement is fixed. Importing it can raise a modal warning for anonymous footprints.
        routes = re.sub(r"(?ms)^  \(placement\r?\n.*?^  \)\r?\n", "", ses.read_text(encoding="utf-8"), count=1)
        ses.write_text(routes, encoding="utf-8")
    if router_board != src:
        b = load(src)
        for layer in names:
            b.SetLayerName(layer, b.GetStandardLayerName(layer))
    if not pcbnew.ImportSpecctraSES(b, str(ses)):
        raise ValueError("KiCad could not import Freerouting's result")
    for layer, name in names.items():
        b.SetLayerName(layer, name)
    save(b, dst)
    return code


def krt(a, src, dst, work):
    return run([a.python, Path(a.tool) / "py_router" / "autoroute.py", src, dst, "--board-rules", "--keep-placement"], a.timeout, work / "router.log", cwd=work)


def score_layout(a, work):
    bare, routed = work / "bare.kicad_pcb", work / "routed.kicad_pcb"
    rules = None
    if a.rules:
        snapshot = work / "rules.kicad_pcb"
        copy_rules(a.rules, snapshot)
        rules = snapshot.with_suffix(".kicad_pro")
    same_reference = a.reference and a.reference.resolve() == a.board.resolve()
    template = None
    if a.reference and not same_reference:
        ref = work / "reference.kicad_pcb"
        prepare(a.reference, ref, rules)
        excused = drc(ref, work)[1]
        template = load(ref)
    pours = prepare(a.board, bare, rules, template)
    if getattr(a, "widths", False):
        apply_reference_widths(bare, a.reference or a.board)
        project = bare.with_suffix(".kicad_pro")
        if project.exists():
            # pcbnew caches project settings when a board is loaded. Use a new
            # basename so the DSN exporter sees the generated project.
            fresh = work / "widths.kicad_pcb"
            shutil.copyfile(bare, fresh)
            copy_rules(project, fresh)
            bare = fresh
            rules = project
    needed, own, bare_report = drc(bare, work)
    if same_reference:
        excused = own
    elif not a.reference:
        excused = Counter()
    t = time.monotonic()
    code = {"freerouting": freerouting, "krt": krt}[a.router](a, bare, routed, work)
    seconds = time.monotonic() - t
    if code != 0 or not routed.is_file():
        return {"failed": True, "exit": code, "seconds": round(seconds, 1),
                "error": "router did not produce a successful result"}
    copy_rules(rules, routed)
    fill(routed)
    unrouted, after, routed_report = drc(routed, work)
    b = load(routed)
    tracks = list(b.GetTracks())
    vias = [x for x in tracks if x.GetClass() == "PCB_VIA"]
    counted = (own | after) - excused
    added = Counter()
    for (kind, _), n in counted.items():
        added[kind] += n
    placement = sum((own - excused).values())
    lengths = Counter()
    length = 0
    for track in tracks:
        if track.GetClass() != "PCB_VIA":
            length_iu = track.GetLength()
            lengths[track.GetNetname()] += length_iu
            length += length_iu
    length /= 1e6
    result = {"score": round(length + VIA_MM * len(vias) + FAULT_MM * (unrouted + sum(added.values())), 1), "connections": needed, "unrouted": unrouted, "violations": sum(added.values()), "from_placement": placement, "kinds": added, "vias": len(vias),
              "track_mm": round(length, 1),
              "nets": {net: round(size / 1e6, 3) for net, size in sorted(lengths.items())},
              "net_vias": dict(sorted(Counter(v.GetNetname() for v in vias).items())),
              "hot": hot_spots(bare_report, routed_report, counted),
              "via_positions": sorted(({"x": v.GetPosition().x / 1e6, "y": v.GetPosition().y / 1e6}
                                       for v in vias), key=lambda p: (p["x"], p["y"])),
              "pours": pours, "seconds": round(seconds, 1), "exit": code}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    copy_rules(rules, a.out)
    shutil.copyfile(routed, a.out)
    return result


def better_of_both(a, work):
    """Route with and without fanout side by side. Neither is better on average, but the better of the two is 5% ahead."""
    def attempt(fanout):
        out = work / fanout / a.out.name
        out.parent.mkdir()
        cmd = [sys.executable, "-B", str(Path(__file__).resolve()), str(a.board), str(out), "--tool", a.tool, "--json",
               "--fanout", fanout, "--passes", str(a.passes), "--threads", str(a.threads), "--timeout", str(a.timeout)]
        for flag, value in (("--reference", a.reference), ("--rules", a.rules), ("--give-up", a.give_up)):
            if value is not None:
                cmd += [flag, str(value)]
        cmd += ["--fast"] * a.fast + ["--keep-work"] * a.keep_work + ["--widths"] * a.widths
        done = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
        line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("{")), None)
        if line is None:
            return {"failed": True, "error": (done.stderr or done.stdout).strip()[-2000:]}, out
        return {**json.loads(line), "fanout": fanout}, out

    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(attempt, ("on", "off")))
    routed = [x for x in attempts if not x[0].get("failed")]
    if not routed:
        return attempts[0][0]
    result, out = min(routed, key=lambda x: x[0]["score"])
    a.out.parent.mkdir(parents=True, exist_ok=True)
    for ext in (".kicad_pro", ".kicad_dru", ".kicad_pcb"):
        if out.with_suffix(ext).exists():
            shutil.copyfile(out.with_suffix(ext), a.out.with_suffix(ext))
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("board", type=Path); p.add_argument("out", type=Path)
    p.add_argument("--router", choices=["freerouting", "krt"], default="freerouting")
    p.add_argument("--tool", required=True, help="freerouting-cli executable, or the KiCadRoutingTools folder")
    p.add_argument("--python", default="python", help="Python with KiCadRoutingTools' requirements")
    p.add_argument("--reference", type=Path, help="original layout; faults it already has are excused")
    p.add_argument("--rules", type=Path); p.add_argument("--passes", type=int)
    p.add_argument("--widths", action="store_true", help="infer routing widths from the reference or input board")
    p.add_argument("--fast", action="store_true", help="screen with at most six passes, no fanout and no optimizer")
    p.add_argument("--fanout", choices=["on", "off", "both"],
                   help="bring every pin out to a via first; 'both' routes each way and keeps the better (default: on, off with --fast)")
    p.add_argument("--give-up", type=int, metavar="N",
                   help="fail once N passes in a row bring no fewer missing connections")
    p.add_argument("--threads", type=int, default=4); p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--json", action="store_true"); p.add_argument("--keep-work", action="store_true")
    a = p.parse_args()
    if a.fast and a.router != "freerouting":
        p.error("--fast requires Freerouting")
    if a.fanout and a.router != "freerouting":
        p.error("--fanout requires Freerouting")
    a.fanout = a.fanout or ("off" if a.fast else "on")
    a.passes = min(a.passes if a.passes is not None else 6, 6) if a.fast else (
        a.passes if a.passes is not None else 20)
    a.tool = str(Path(a.tool).resolve())
    if a.rules is None:
        project = (a.reference or a.board).with_suffix(".kicad_pro")
        if project.exists():
            a.rules = project
    inputs = [a.board, a.reference, a.rules]
    for board in (a.board, a.reference):
        if board:
            inputs.extend(board.with_suffix(ext) for ext in (".kicad_pro", ".kicad_dru"))
    if a.rules:
        inputs.append(a.rules.with_suffix(".kicad_dru"))
    for output in (a.out, a.out.with_suffix(".kicad_pro"), a.out.with_suffix(".kicad_dru")):
        if any(source and (output.resolve() == source.resolve()
                           or (output.exists() and source.exists() and output.samefile(source)))
               for source in inputs):
            p.error(f"output would overwrite an input: {output}")
    work = Path(tempfile.mkdtemp(prefix="rubberband-route-"))
    try:
        result = (better_of_both if a.fanout == "both" else score_layout)(a, work)
    except (OSError, ValueError, RuntimeError) as error:
        result = {"failed": True, "error": str(error)}
    if a.fanout == "both":
        shutil.rmtree(work, ignore_errors=True)  # each attempt reports its own work folder
    elif result.get("failed"):
        result["work"] = str(work)
        if (work / "router.log").exists():
            result["log"] = str(work / "router.log")
    elif a.keep_work:
        result["work"] = str(work)
    else:
        shutil.rmtree(work)
    print(json.dumps(result) if a.json else "\n".join(f"{k}: {v}" for k, v in result.items()))
    if result.get("failed"):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
