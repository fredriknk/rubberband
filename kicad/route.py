"""Autoroute a placed board and judge the result with KiCad's own rule check.

usage: python route.py BOARD.kicad_pcb OUT.kicad_pcb --router freerouting|krt --tool PATH
                       [--reference ORIGINAL.kicad_pcb] [--rules PROJECT.kicad_pro]
                       [--passes N] [--python PYTHON] [--json] [--keep-work]

Run with KiCad's own Python. Every layout is treated the same way: old tracks, vias and zones
are removed, one ground pour covers the whole board, then the router starts from nothing.
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, time
from collections import Counter
from pathlib import Path
import pcbnew

COPPER = {"clearance", "shorting_items", "tracks_crossing", "hole_clearance", "hole_to_hole", "copper_edge_clearance",
          "items_not_allowed", "annular_width", "via_diameter", "drill_out_of_range", "track_width", "zones_intersect"}
GROUND = re.compile(r"(?<![a-z0-9])(?:[adp]?gnd|vss)(?![a-z0-9])", re.I)
PART_REF = re.compile(r" of (\S+)(?: on | \(|$)")
# Score in "equivalent mm of track", lower is better. A missing connection or a rule violation is a
# fault someone must fix by hand, so one costs more than any sensible amount of extra track.
FAULT_MM, VIA_MM = 200, 5
KICAD_CLI = Path(sys.executable).with_name("kicad-cli.exe" if os.name == "nt" else "kicad-cli")


def run(cmd, timeout, log, cwd=None):
    with open(log, "w", encoding="utf-8", errors="replace") as fh:
        try:
            return subprocess.run([str(c) for c in cmd], stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                  timeout=timeout, cwd=cwd, env={**os.environ, "PYTHONUTF8": "1"}).returncode
        except subprocess.TimeoutExpired:
            return "timeout"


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
    """Cover the board with the most common ground net on both outer layers.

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
    layers = pcbnew.LSET()
    layers.AddLayer(pcbnew.F_Cu); layers.AddLayer(pcbnew.B_Cu)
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


def fill(path):
    b = load(path)
    pcbnew.ZONE_FILLER(b).Fill(b.Zones())
    save(b, path)


def drc(path, work):
    out = work / (path.stem + "-drc.json")
    code = run([KICAD_CLI, "pcb", "drc", "--format", "json", "--severity-error", "--severity-warning", "-o", out, path], 180, work / "drc.log")
    if code != 0 or not out.exists():
        raise ValueError("KiCad rule check failed: " + (work / "drc.log").read_text(errors="replace")[-400:])
    d = json.loads(out.read_text(encoding="utf-8"))
    return len(d["unconnected_items"]), Counter(
        fault_key(v) for v in d["violations"] if v["type"] in COPPER
    )


def fault_key(violation):
    items = []
    for item in violation["items"]:
        match = PART_REF.search(item["description"])
        ref = match[1] if match else ""
        # KiCad keeps the same UUID when a pad or board edge moves.
        items.append((ref, item.get("uuid") or item["description"]))
    return violation["type"], tuple(sorted(items))


def freerouting(a, src, dst, work):
    dsn, ses = work / "board.dsn", work / "board.ses"
    b = load(src)
    if not pcbnew.ExportSpecctraDSN(b, str(dsn)):
        raise ValueError("KiCad could not export the board for Freerouting")
    # KiCad's export leaves out edge, hole and zone rules; Freerouting reads them from the KiCad files.
    design = "+".join(str(x) for x in (dsn, src.with_suffix(".kicad_pro"), src) if x.exists())
    code = run([a.tool, "-de", design, "-do", ses, f"--router.autorouter.max_passes={a.passes}", f"--router.max_threads={a.threads}"], a.timeout, work / "router.log", cwd=work)
    if code != 0 or not ses.is_file() or ses.stat().st_size == 0:
        return code
    if not pcbnew.ImportSpecctraSES(b, str(ses)):
        raise ValueError("KiCad could not import Freerouting's result")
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
    needed, own = drc(bare, work)
    if same_reference:
        excused = own
    elif not a.reference:
        excused = Counter()
    t = time.monotonic()
    code = {"freerouting": freerouting, "krt": krt}[a.router](a, bare, routed, work)
    seconds = time.monotonic() - t
    if code != 0 or not routed.is_file():
        return {"failed": True, "exit": code, "error": "router did not produce a successful result"}
    copy_rules(rules, routed)
    fill(routed)
    unrouted, after = drc(routed, work)
    b = load(routed)
    tracks = list(b.GetTracks())
    vias = [x for x in tracks if x.GetClass() == "PCB_VIA"]
    added = Counter()
    for (kind, _), n in ((own | after) - excused).items():
        added[kind] += n
    placement = sum((own - excused).values())
    length = sum(x.GetLength() for x in tracks if x.GetClass() != "PCB_VIA") / 1e6
    result = {"score": round(length + VIA_MM * len(vias) + FAULT_MM * (unrouted + sum(added.values())), 1), "connections": needed, "unrouted": unrouted, "violations": sum(added.values()), "from_placement": placement, "kinds": added, "vias": len(vias),
              "track_mm": round(length, 1),
              "pours": pours, "seconds": round(seconds, 1), "exit": code}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    copy_rules(rules, a.out)
    shutil.copyfile(routed, a.out)
    return result


def main():
    p = argparse.ArgumentParser()
    p.add_argument("board", type=Path); p.add_argument("out", type=Path)
    p.add_argument("--router", choices=["freerouting", "krt"], default="freerouting")
    p.add_argument("--tool", required=True, help="freerouting-cli executable, or the KiCadRoutingTools folder")
    p.add_argument("--python", default="python", help="Python with KiCadRoutingTools' requirements")
    p.add_argument("--reference", type=Path, help="original layout; faults it already has are excused")
    p.add_argument("--rules", type=Path); p.add_argument("--passes", type=int, default=20)
    p.add_argument("--threads", type=int, default=4); p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--json", action="store_true"); p.add_argument("--keep-work", action="store_true")
    a = p.parse_args()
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
        result = score_layout(a, work)
    except (OSError, ValueError, RuntimeError) as error:
        result = {"failed": True, "error": str(error)}
    if result.get("failed"):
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
