"""Autoroute a placed board and judge the result with KiCad's own rule check.

usage: python route.py BOARD.kicad_pcb OUT.kicad_pcb --router freerouting|krt --tool PATH
                       [--reference ORIGINAL.kicad_pcb] [--rules PROJECT.kicad_pro] [--widths] [--intent COMPILED.json]
                       [--passes N] [--fast] [--fanout on|off|both] [--give-up N] [--python PYTHON] [--json] [--keep-work]

Run with KiCad's own Python. Old tracks and vias are removed and design pours are kept by default.
"""
import argparse, faulthandler, json, os, re, shutil, subprocess, sys, tempfile, time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def expect(seconds=90):
    """KiCad now and then hangs when many copies run at once. Stop the script if its next step takes longer than this."""
    if __name__ == "__main__":
        faulthandler.dump_traceback_later(seconds, exit=True)


expect()
import pcbnew

from constraints import check, find, load as load_constraints, nets, select, write_rules
from antenna import add_rule_areas, findings as antenna_findings, reference_usage
from ground import ground_nets
from preflight import (cached_reference, drc, drc_file, fault_key, fault_points, placement_report,
                       reference_counts, sort_points)
from router_rules import custom_floors, edit_design, isolation_groups, power_claims, power_widths, raise_classes, router_project
from route_faults import describe_faults
from zones import compare_zones, design_zones, fill_separately, inventory, prepare_zones


# Score in "equivalent mm of track", lower is better. A missing connection or a rule violation is a
# fault someone must fix by hand, so one costs more than any sensible amount of extra track.
FAULT_MM, VIA_MM = 200, 5
# Freerouting reports usage, with its command line, to its makers unless told not to. It also logs to one ever-growing file.
PRIVATE = ["--profile.allow_telemetry=false", "--profile.allow_contact=false", "--usage_and_diagnostic_data.disable_analytics=true",
           "--logging.file.enabled=false"]
WIDE_STEPS = (300_000, 500_000, 800_000, 1_200_000)


def remaining(a, limit):
    deadline = getattr(a, "deadline", None)
    if deadline is None:
        return limit
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise ValueError("routing budget expired before the next step")
    return min(limit, seconds)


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


def prepare(src, dst, rules, template=None, *, mode="preserve", override=(), lineage=None, changes=None,
            antenna=None):
    """Strip routing and prepare the design pours. Returns the number of pours."""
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
    if antenna:
        add_rule_areas(b, *antenna)
    pours = prepare_zones(b, mode, template, override, {} if lineage is None else lineage, changes)
    save(b, dst)
    return pours


def load(path):
    board = pcbnew.LoadBoard(str(path))
    if board is None:
        raise ValueError(f"could not load {path}")
    return board


def save(b, path):
    if not pcbnew.SaveBoard(str(path), b, True):
        raise ValueError(f"could not save {path}")


def copy_rules(project, board, *, custom_only=False):
    if project:
        custom = project.with_suffix(".kicad_dru")
        if custom_only and not project.is_file() and custom.is_file():
            board.with_suffix(".kicad_pro").write_text("{}")
        else:
            shutil.copyfile(project, board.with_suffix(".kicad_pro"))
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
    """Typical width of every net on the reference board, one step more where it has a copper area there."""
    lengths = defaultdict(Counter)
    for track in reference.GetTracks():
        if track.GetClass() != "PCB_VIA" and track.GetLength() > 0:
            lengths[str(track.GetNetname())][track.GetWidth()] += track.GetLength()
    poured = {str(z.GetNetname()) for z in reference.Zones()
              if not z.GetIsRuleArea() and not z.IsTeardropArea() and z.IsOnCopperLayer() and z.Outline().Area() > 0}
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
        width = typical if typical < default else min(steps, key=lambda step: (abs(typical - step), step))
        if original in poured:
            width = next((step for step in steps if step > max(width, default)), max(width, default))
        widths[name] = max(minimum, width)
    return widths


def wide_nets(board, reference):
    settings = board.GetDesignSettings().m_NetSettings
    default = settings.GetDefaultNetclass().GetTrackWidth()
    widths = reference_widths(board, reference)
    for name in net_pads(board):
        width = settings.GetEffectiveNetClass(name).GetTrackWidth()
        if width > default:
            widths[name] = max(width, widths.get(name, 0))
    return {name: width for name, width in widths.items() if width > default}


def reviewed_widths(a, board):
    claims = power_claims(getattr(a, "compiled_intent", None))
    if not claims or a.router != "freerouting":
        return {}
    ordinary = wide_nets(board, load(a.reference or a.board)) if a.width_mode else {}
    if a.width_mode == "thin":
        default = board.GetDesignSettings().m_NetSettings.GetDefaultNetclass().GetTrackWidth()
        ordinary = dict.fromkeys(ordinary, default)
    return power_widths(board, net_pads(board), claims, a.rules, ordinary)


FILL = """
import sys, pcbnew
for path in sys.argv[1:]:
    b = pcbnew.LoadBoard(path)
    pcbnew.ZONE_FILLER(b).Fill(b.Zones())
    pcbnew.SaveBoard(path, b, True)
    print(path, flush=True)
"""


def fill(*paths, seconds=20):
    """Fill the pours. On some boards KiCad's filler waits on itself forever, so it runs in a process that can be stopped."""
    paths = [str(p) for p in paths]
    try:
        subprocess.run([sys.executable, "-B", "-c", FILL, *paths], timeout=seconds, check=True, capture_output=True,
                       encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    except subprocess.CalledProcessError as error:
        raise ValueError("KiCad could not fill the pours: " + error.stderr[-400:]) from error
    except subprocess.TimeoutExpired as error:
        output = error.stdout or ""
        done = (output if isinstance(output, str) else output.decode("utf-8", "replace")).splitlines()
        for path in paths:
            if path not in done:
                b = load(path)
                fill_separately(b)
                save(b, path)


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
    return sort_points(hot)


def prepare_router_areas(b):
    """Represent pour, track and via restrictions separately in the router input."""
    zones = list(b.Zones())
    rules = [z for z in zones if z.GetIsRuleArea()]
    exclusions = [z for z in rules if z.GetDoNotAllowZoneFills()]
    for zone in design_zones(b) if exclusions else ():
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
    project = src.with_suffix(".kicad_pro")
    floors = custom_floors(project)
    raise_classes(b, floors)
    if not pcbnew.ExportSpecctraDSN(b, str(dsn)):
        raise ValueError("KiCad could not export the board for Freerouting")
    isolation = getattr(a, "limits", {}).get("isolation", [])
    width_mode = getattr(a, "width_mode", None)
    reviewed = getattr(a, "reviewed_router_widths", {})
    if isolation or width_mode or reviewed:
        widths = wide_nets(b, load(a.reference or a.board)) if width_mode else {}
        default_width = b.GetDesignSettings().m_NetSettings.GetDefaultNetclass().GetTrackWidth()
        edit_design(dsn, isolation, widths, default_width if width_mode == "thin" else None, reviewed=reviewed)
    # KiCad's export leaves out edge, hole and zone rules; Freerouting reads them from the KiCad files.
    if project.is_file():
        project = router_project(project, floors, work / "router.kicad_pro")
    design = "+".join(str(x) for x in (dsn, project, router_board) if x.exists())
    cmd = [a.tool, "-de", design, "-do", ses, f"--router.autorouter.max_passes={a.passes}",
           f"--router.max_threads={a.threads}", *PRIVATE]
    if getattr(a, "fast", False):
        cmd.append("--router.optimizer.enabled=false")
    if getattr(a, "fanout", "on") == "off":
        cmd.append("--router.fanout.enabled=false")
    patience = getattr(a, "give_up", None)
    timeout = remaining(a, a.timeout)
    expect(timeout + 60)
    code = (run_until_stuck(cmd, timeout, work / "router.log", work, patience) if patience
            else run(cmd, timeout, work / "router.log", cwd=work))
    expect()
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
    timeout = remaining(a, a.timeout)
    expect(timeout + 60)
    code = run([a.python, Path(a.tool) / "py_router" / "autoroute.py", src, dst, "--board-rules", "--keep-placement"],
               timeout, work / "router.log", cwd=work)
    expect()
    return code


def choose_width_route(wide, ordinary):
    if wide is None and ordinary is None:
        return "reviewed", "Neither route finished."
    if wide is None:
        return "ordinary", "The reviewed-width route did not finish."
    if ordinary is None:
        return "reviewed", "The ordinary-width route did not finish."
    for i, fault in enumerate(("missing connections", "hard faults", "KiCad violations")):
        if wide[i] != ordinary[i]:
            choice = "reviewed" if wide < ordinary else "ordinary"
            return choice, f"The {choice}-width route had fewer {fault} ({min(wide[i], ordinary[i])} versus {max(wide[i], ordinary[i])})."
    return "reviewed", "Both routes had the same fault counts."


def widen_tracks(a, path, isolation, plan=()):
    from widen import widen
    b = load(path)
    wanted = {}
    if a.widths:
        reference = load(a.reference or a.board)
        wanted = reference_widths(b, reference)
        if a.width_mode == "thin":
            wanted.update(wide_nets(b, reference))
    if plan:
        wanted.update({net: width.widen for net, width in plan.items()})
    report = widen(b, wanted, isolation_groups(isolation, nets(b)) if isolation else (), reviewed=plan)
    save(b, path)
    return report


def score_layout(a, work):
    def check_board(path, *, full=False):
        timeout = remaining(a, 180)
        expect(timeout + 60)
        report = drc(path, path.parent, full=full, timeout=timeout)
        expect()
        return report

    bare, routed = work / "bare.kicad_pcb", work / "routed.kicad_pcb"
    rules = None
    isolation = a.limits.get("isolation")
    if a.rules or isolation:
        rules = work / "rules.kicad_pro"
        if a.rules:
            copy_rules(a.rules, rules, custom_only=a.router == "freerouting" and bool(power_claims(getattr(a, "compiled_intent", None))))
        else:
            rules.write_text("{}")
        if isolation:
            write_rules(a.limits, load(a.board), rules.with_suffix(".kicad_dru"))
    mode, override = a.zones, a.ground_net
    same_reference = a.reference and a.reference.resolve() == a.board.resolve()
    placement_reference = getattr(a, "placement_reference", None)
    reference_board = load(placement_reference or a.reference or a.board)
    usage = reference_usage(reference_board, a.limits)
    template = reference_board if mode == "follow" else None
    started = time.monotonic()
    if a.reference and not same_reference and mode in {"rebuild", "standardized"}:
        template = load(a.reference)
        if mode == "standardized":
            prepare_zones(template, mode, None, override, {})
    lineage, changes = {}, {}
    pours = prepare(a.board, bare, rules, template, mode=mode, override=override, lineage=lineage, changes=changes,
                    antenna=(a.limits, usage) if usage else None)
    placement_board = load(a.board)
    needed, own, bare_report = check_board(bare)
    bare_board = load(bare)
    width_plan = reviewed_widths(a, bare_board) if not a.preflight_only else {}
    grounds = ground_nets(bare_board, override)
    broken = (check(placement_board, reference_board, a.limits) if a.limits or placement_reference
              else list(antenna_findings(placement_board, reference_board, {})))
    hard_constraints = [item for item in broken if not item.get("soft")]
    own_counts = reference_counts(bare_board, bare_report)
    reference = own_counts if same_reference else (Counter(), Counter(), Counter())
    if a.reference and not same_reference:
        def measure():
            ref = work / "reference.kicad_pcb"
            prepare(a.reference, ref, rules, mode=mode, override=override)
            return reference_counts(load(ref), check_board(ref)[2])

        reference = cached_reference(a.reference_cache, a.reference, rules, mode, override, measure)
    excused = reference[0]
    preflight = None
    if a.preflight != "off" or a.preflight_only:
        preflight = placement_report(bare_board, bare_report, own_counts, reference, time.monotonic() - started)
        preflight["constraints"] = broken
    if a.preflight_only:
        return preflight
    if a.preflight == "reject" and (preflight["faults"] or hard_constraints):
        return {"failed": True, "rejected": True, "preflight": preflight, "hot": preflight["hot"],
                "error": "KiCad preflight found new placement faults" if preflight["faults"] else "placement breaks hard constraints"}
    before = inventory(bare_board)
    router = {"freerouting": freerouting, "krt": krt}[a.router]

    def prepare_original():
        original = work / "original.kicad_pcb"
        shutil.copyfile(a.reference or a.board, original)
        copy_rules(rules, original)
        if mode == "standardized":
            design = load(original)
            prepare_zones(design, mode, None, override, {})
            save(design, original)
        return original

    def hard_faults(path):
        board = load(path)
        _, hard = compare_zones(mode, original_zones, before, inventory(board), lineage, changes)
        return hard + sum(not item.get("soft") for item in antenna_findings(board, reference_board, a.limits) if item not in broken)

    def copper(args, path, folder):
        nonlocal seconds, code
        started = time.monotonic()
        code = router(args, bare, path, folder)
        seconds += time.monotonic() - started
        if code != 0 or not path.is_file():
            return None
        copy_rules(rules, path)
        untouched = path.with_name("before-widening.kicad_pcb")
        shutil.copyfile(path, untouched)
        copy_rules(rules, untouched)
        widened = widen_tracks(a, path, isolation, width_plan)
        fill(path, *([untouched] if widened else []))
        checked = check_board(path, full=True)
        if widened:
            raw = check_board(untouched, full=True)
            new = Counter(map(fault_key, checked[2]["violations"])) - Counter(map(fault_key, raw[2]["violations"]))
            if checked[0] > raw[0] or new or hard_faults(path) > hard_faults(untouched):
                shutil.copyfile(untouched, path)
                shutil.copyfile(drc_file(untouched), drc_file(path))
                return raw, None, True
        return checked, widened, False

    seconds, code = 0.0, None
    width_routing = None
    if width_plan:
        original = prepare_original()
        fill(original)
        original_zones = inventory(load(original))

        def attempt(path, folder, guided):
            overrides = {}
            for net, width in width_plan.items():
                target = width.router if guided else width.ordinary
                if target != width.baseline:
                    overrides[net] = target
            budget = a.timeout - seconds
            if budget <= 0:
                return None
            return copper(argparse.Namespace(**{**vars(a), "reviewed_router_widths": overrides, "timeout": budget}), path, folder)

        def faults(attempt, path):
            if attempt is not None:
                missing, violations, _ = attempt[0]
                return missing, hard_faults(path), sum((violations - (own | excused)).values())

        selected = attempt(routed, work, True)
        wide_faults = faults(selected, routed)
        choice, reason = "reviewed", "The reviewed-width route added no faults."
        width_routing = {"nets": {net: {"routerMm": w.router / 1e6, "ordinaryMm": w.ordinary / 1e6, "widenMm": w.widen / 1e6}
                                  for net, w in width_plan.items()}}
        if any(w.ordinary != w.router for w in width_plan.values()) and (wide_faults is None or any(wide_faults)):
            alternate = work / "ordinary"
            alternate.mkdir()
            ordinary_board = alternate / routed.name
            try:
                ordinary = attempt(ordinary_board, alternate, False)
            except (OSError, ValueError, RuntimeError):
                if selected is None:
                    raise
                ordinary = None
            ordinary_faults = faults(ordinary, ordinary_board)
            choice, reason = choose_width_route(wide_faults, ordinary_faults)
            if choice == "ordinary" and ordinary is not None:
                routed, selected = ordinary_board, ordinary
            width_routing["attempts"] = {
                name: {"unrouted": f[0], "hard": f[1], "violations": f[2]} if f is not None else None
                for name, f in (("reviewed", wide_faults), ("ordinary", ordinary_faults))}
        elif wide_faults is None or any(wide_faults):
            reason = "The router used the same width as the ordinary route on these nets."
        width_routing.update(selected=choice, reason=reason)
        if selected:
            (unrouted, after, routed_report), widened, reverted = selected
            if reverted:
                width_routing["widening"] = "Kept the original tracks because widening added KiCad faults."
    else:
        t = time.monotonic()
        code = router(a, bare, routed, work)
        seconds = time.monotonic() - t
        if code == 0 and routed.is_file():
            copy_rules(rules, routed)
            widened = widen_tracks(a, routed, isolation) if getattr(a, "widths", False) else None
    if not routed.is_file() or (width_plan and selected is None) or (not width_plan and code != 0):
        return {"failed": True, "exit": code, "seconds": round(seconds, 1),
                "error": "router did not produce a successful result", **({"widthRouting": width_routing} if width_routing else {})}
    if width_plan:
        code = 0
    else:
        original = prepare_original()
        fill(routed, original)
        unrouted, after, routed_report = check_board(routed, full=True)
    b = load(routed)
    if not width_plan:
        original_zones = inventory(load(original))
    zones, hard = compare_zones(mode, original_zones, before, inventory(b), lineage, changes)
    for missing in zones["missing"]:
        if b.FindNet(missing["net"]) is None:
            missing["reason"] = "net_missing"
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
    for item in antenna_findings(b, reference_board, a.limits):
        if item not in broken:
            broken.append(item)
    result = {"score": round(length + VIA_MM * len(vias) + FAULT_MM * (unrouted + sum(added.values())), 1), "connections": needed, "unrouted": unrouted, "violations": sum(added.values()), "from_placement": placement, "kinds": added, "vias": len(vias),
              "track_mm": round(length, 1),
              "nets": {net: round(size / 1e6, 3) for net, size in sorted(lengths.items())},
              "net_vias": dict(sorted(Counter(v.GetNetname() for v in vias).items())),
              "hot": hot_spots(bare_report, routed_report, counted),
              "fault_details": describe_faults(b, bare_report, routed_report, counted, a.limits, broken),
              "via_positions": sorted(({"x": v.GetPosition().x / 1e6, "y": v.GetPosition().y / 1e6}
                                       for v in vias), key=lambda p: (p["x"], p["y"])),
              "pours": pours, "ground_nets": grounds, "zones": zones,
              "hard": hard + sum(not item.get("soft") for item in broken), "constraints": broken,
              "seconds": round(seconds, 1), "exit": code}
    if preflight is not None:
        result["preflight"] = preflight
    if widened is not None:
        result["widths"] = widened
    if width_routing is not None:
        result["widthRouting"] = width_routing
    if getattr(a, "intent", None):
        from intent_check import report
        result["intentSha256"] = a.compiled_intent["intentSha256"]
        try:
            checked = report(routed, a.compiled_intent, b, a.limits)
            result["intent"] = checked["rows"]
            result["checkedBoardSha256"] = checked["board"]
        except (OSError, ValueError, RuntimeError) as error:
            result["intentError"] = f"The routed checker could not complete ({type(error).__name__})."
    a.out.parent.mkdir(parents=True, exist_ok=True)
    copy_rules(rules, a.out)
    shutil.copyfile(routed, a.out)
    shutil.copyfile(drc_file(routed), drc_file(a.out))
    return result


def better_of_both(a, work):
    """Route with and without fanout side by side. Neither is better on average, but the better of the two is 5% ahead."""
    def attempt(fanout):
        out = work / fanout / a.out.name
        out.parent.mkdir()
        cmd = [sys.executable, "-B", str(Path(__file__).resolve()), str(a.board), str(out), "--tool", a.tool, "--json",
               "--fanout", fanout, "--passes", str(a.passes), "--threads", str(a.threads), "--timeout", str(a.timeout),
               "--zones", a.zones, "--preflight", a.preflight]
        for name in a.ground_net:
            cmd += ["--ground-net", name]
        for flag, value in (("--constraints", a.constraints), ("--reference", a.reference), ("--rules", a.rules), ("--give-up", a.give_up),
                            ("--reference-cache", a.reference_cache), ("--placement-reference", a.placement_reference),
                            ("--intent", getattr(a, "intent", None))):
            if value is not None:
                cmd += [flag, str(value)]
        cmd += ["--fast"] * a.fast + ["--keep-work"] * a.keep_work + ["--widths"] * a.widths
        if a.width_mode:
            cmd += ["--width-mode", a.width_mode]
        if a.finish_by is not None:
            cmd += ["--finish-by", str(a.finish_by)]
        done = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
        line = next((x for x in reversed(done.stdout.splitlines()) if x.startswith("{")), None)
        if line is None:
            return {"failed": True, "error": (done.stderr or done.stdout).strip()[-2000:]}, out
        return {**json.loads(line), "fanout": fanout}, out

    faulthandler.cancel_dump_traceback_later()  # the attempts watch themselves
    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(attempt, ("on", "off")))
    routed = [x for x in attempts if not x[0].get("failed")]
    if not routed:
        return attempts[0][0]
    required = {c["id"] for c in a.compiled_intent["checks"] if c.get("priority") == "required"} if getattr(a, "intent", None) else set()
    if getattr(a, "intent", None) and any(r.get("intentSha256") != a.compiled_intent["intentSha256"] for r, _ in routed):
        for r, _ in routed:
            r.pop("intent", None)
            r["intentSha256"] = None
            r["intentError"] = "The compiled intent changed during routing."

    def rank(attempt):
        result, _ = attempt
        rows = [r for r in result.get("intent", []) if r["claim"] in required]
        return (result["hard"], result["violations"], result["unrouted"],
                len(required) - sum(r["status"] == "passed" for r in rows),
                sum(r["status"] == "failed" for r in rows), result["score"])

    result, out = min(routed, key=rank)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    for ext in (".kicad_pro", ".kicad_dru", ".kicad_pcb", ".drc.json"):
        if out.with_suffix(ext).exists():
            shutil.copyfile(out.with_suffix(ext), a.out.with_suffix(ext))
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("board", type=Path); p.add_argument("out", type=Path, nargs="?")
    p.add_argument("--router", choices=["freerouting", "krt"], default="freerouting")
    p.add_argument("--tool", help="freerouting-cli executable, or the KiCadRoutingTools folder")
    p.add_argument("--python", default="python", help="Python with KiCadRoutingTools' requirements")
    p.add_argument("--reference", type=Path, help="original layout; faults it already has are excused")
    p.add_argument("--placement-reference", type=Path, help="layout before placement, if different from the routing reference")
    p.add_argument("--rules", type=Path); p.add_argument("--passes", type=int)
    p.add_argument("--widths", action="store_true", help="afterwards widen each net towards its width on the reference board")
    p.add_argument("--intent", type=Path, help="route reviewed power widths and check electrical intent on the finished board")
    p.add_argument("--width-mode", choices=["reference", "thin"], help="route wide nets at reference or default width")
    p.add_argument("--width-plan", action="store_true", help="print the nets wider than the default track width")
    p.add_argument("--intent-width-plan", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--fast", action="store_true", help="screen with at most six passes, no fanout and no optimizer")
    p.add_argument("--fanout", choices=["on", "off", "both"],
                   help="bring every pin out to a via first; 'both' routes each way and keeps the better (default: on, off with --fast)")
    p.add_argument("--give-up", type=int, metavar="N",
                   help="fail once N passes in a row bring no fewer missing connections")
    p.add_argument("--threads", type=int, default=4); p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--finish-by", type=float, help=argparse.SUPPRESS)
    p.add_argument("--json", action="store_true"); p.add_argument("--keep-work", action="store_true")
    p.add_argument("--constraints", type=Path, help="constraints file (default: BOARD.rubberband.json beside the reference)")
    p.add_argument("--zones", choices=["preserve", "follow", "rebuild", "standardized"],
                   help="keep design pours, move local pours with their pads, refit to the board, or use one ground pour")
    p.add_argument("--ground-net", action="append", default=[], metavar="NAME",
                   help="override ground detection with a net name (repeatable)")
    p.add_argument("--preflight", choices=["reject", "report", "off"], default="report",
                   help="skip routing on new placement faults, report them, or omit the report (default: report)")
    p.add_argument("--preflight-only", action="store_true", help="check placement and exit before routing")
    p.add_argument("--reference-cache", type=Path, metavar="DIR", help="cache the reference placement checks")
    a = p.parse_args()
    a.deadline = time.monotonic() + (a.finish_by - time.time()) if a.finish_by is not None else None
    if a.width_plan:
        with tempfile.TemporaryDirectory(prefix="rubberband-widths-") as folder:
            src = Path(folder) / "board.kicad_pcb"
            shutil.copyfile(a.board, src)
            project = (a.reference or a.board).with_suffix(".kicad_pro")
            copy_rules(a.rules or (project if project.exists() else None), src)
            print(json.dumps(sorted(wide_nets(load(src), load(a.reference or a.board)))))
        return
    if not (a.preflight_only or a.intent_width_plan) and (a.out is None or a.tool is None):
        p.error("routing requires an output board and --tool")
    if a.fast and a.router != "freerouting":
        p.error("--fast requires Freerouting")
    if a.fanout and a.router != "freerouting":
        p.error("--fanout requires Freerouting")
    if a.width_mode and a.router != "freerouting":
        p.error("--width-mode requires Freerouting")
    a.fanout = a.fanout or ("off" if a.fast else "on")
    a.passes = min(a.passes if a.passes is not None else 6, 6) if a.fast else (
        a.passes if a.passes is not None else 20)
    if a.tool:
        a.tool = str(Path(a.tool).resolve())
    if a.rules is None:
        project = (a.reference or a.board).with_suffix(".kicad_pro")
        if project.exists():
            a.rules = project
    try:
        if a.intent:
            from intent_check import load_intent
            a.compiled_intent = load_intent(a.intent)
            if a.router == "freerouting" and not a.rules and power_claims(a.compiled_intent) and project.with_suffix(".kicad_dru").is_file():
                a.rules = project
        if a.intent_width_plan:
            with tempfile.TemporaryDirectory(prefix="rubberband-widths-") as folder:
                src = Path(folder) / "board.kicad_pcb"
                rules = Path(folder) / "rules.kicad_pro" if a.rules else None
                if rules:
                    copy_rules(a.rules, rules, custom_only=True)
                prepare(a.board, src, rules)
                print(json.dumps(reviewed_widths(a, load(src))))
            return
        a.constraints = a.constraints or find(a.placement_reference or a.reference or a.board)
        a.limits = load_constraints(a.constraints) if a.constraints else {}
        if a.limits.get("groundNets") and not a.ground_net:
            a.ground_net = select(a.limits["groundNets"], sorted(nets(load(a.board))))
    except (OSError, ValueError) as error:
        p.error(str(error))
    a.zones = a.zones or ("preserve" if a.limits.get("preserveZones", True) else "standardized")
    inputs = [a.board, a.reference, a.placement_reference, a.rules, a.constraints, a.intent]
    for board in (a.board, a.reference, a.placement_reference):
        if board:
            inputs.extend(board.with_suffix(ext) for ext in (".kicad_pro", ".kicad_dru"))
    if a.rules:
        inputs.append(a.rules.with_suffix(".kicad_dru"))
    outputs = () if a.preflight_only else (a.out, a.out.with_suffix(".kicad_pro"),
                                          a.out.with_suffix(".kicad_dru"), drc_file(a.out))
    for output in outputs:
        if any(source and (output.resolve() == source.resolve()
                           or (output.exists() and source.exists() and output.samefile(source)))
               for source in inputs):
            p.error(f"output would overwrite an input: {output}")
    work = Path(tempfile.mkdtemp(prefix="rubberband-route-"))
    both = a.fanout == "both" and not a.preflight_only
    try:
        result = (better_of_both if both else score_layout)(a, work)
    except (OSError, ValueError, RuntimeError) as error:
        result = {"failed": True, "error": str(error)}
    if both:
        shutil.rmtree(work, ignore_errors=True)  # each attempt reports its own work folder
    elif result.get("failed") and not result.get("rejected"):
        result["work"] = str(work)
        if (work / "router.log").exists():
            result["log"] = str(work / "router.log")
    elif a.keep_work:
        result["work"] = str(work)
    else:
        shutil.rmtree(work)
    print(json.dumps(result) if a.json or a.preflight_only or result.get("rejected") else "\n".join(f"{k}: {v}" for k, v in result.items()))
    if result.get("failed") or (a.preflight_only and (result.get("faults")
                            or any(not item.get("soft") for item in result.get("constraints", [])))):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
