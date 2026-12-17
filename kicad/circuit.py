"""Extract the board and schematic facts defined by src/engine/circuit.ts."""

from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from uuid import UUID

import pcbnew

from areas import area_name, area_side
from schematic import child, children, load, match_instances, parse, value


def canonical(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def file_hash(file):
    return sha256(file.read_bytes()).hexdigest()


def saved_uuid(item):
    stamp = value(item, "uuid") or value(item, "tstamp", "")
    try:
        uid = UUID(int=int(stamp, 16)) if re.fullmatch(r"[0-9a-fA-F]{1,8}", stamp) else UUID(stamp)
    except ValueError:
        return None
    return str(uid) if uid.int else None


def pcb_source(file):
    """Read saved identities before pcbnew supplies UUIDs for older pads."""
    raw = Path(file).read_bytes()
    board = parse(raw.decode("utf-8-sig"))
    pads = {saved_uuid(f): {uid for p in children(f, "pad") if (uid := saved_uuid(p))}
            for kind in ("footprint", "module") for f in children(board, kind)}
    nets = {n[2] for n in children(board, "net") if len(n) == 3 and n[2]}
    return sha256(raw).hexdigest(), pads, nets, child(child(board, "setup"), "stackup")


def stackup_layers(stackup, unknown):
    kinds = {"copper": "copper", "prepreg": "dielectric", "core": "dielectric"}
    for layer in children(stackup, "layer"):
        name = layer[1]
        kind = kinds.get(value(layer, "type"), "mask" if name.endswith(".Mask") else "other")
        # KiCad can store several dielectric plies between two copper layers.
        plies = [[]]
        for item in layer[2:]:
            if item == "add_sublayer" or item == ["add_sublayer"]:
                plies.append([])
            else:
                plies[-1].append(item)
        for ply in plies:
            data = dict(name=name, kind=kind)
            for tag, key in (("thickness", "thickness"), ("epsilon_r", "epsilonR"),
                             ("loss_tangent", "lossTangent"), ("material", "material")):
                if (v := value(ply, tag)) is not None:
                    data[key] = v if tag == "material" else float(v)
                elif (key == "thickness" and kind != "other") or (
                        kind in ("dielectric", "mask") and key != "thickness"):
                    unknown.add(f"stackup.{key}")
            yield data


def rule_keepouts(board):
    """Capture rule area geometry in board coordinates, before local() moves footprints."""
    for owner in [board, *board.GetFootprints()]:
        for zone in owner.Zones():
            if not zone.GetIsRuleArea():
                continue
            shape = zone.Outline()
            for i in range(shape.OutlineCount()):
                ring = shape.COutline(i)
                points = [dict(x=round(ring.CPoint(j).x / 1e6, 4), y=round(ring.CPoint(j).y / 1e6, 4))
                          for j in range(ring.PointCount())]
                if len(points) < 3:
                    continue
                xs, ys = [p["x"] for p in points], [p["y"] for p in points]
                yield dict(name=area_name(zone), side=area_side(zone), points=points,
                           x0=min(xs), y0=min(ys), x1=max(xs), y1=max(ys))


def facts(parts, nets, repeats, outline):
    """Hash what a review depends on. Positions, wires and file formatting are left out on purpose."""
    return sha256(canonical(dict(
        parts=[dict({k: p.get(k) for k in ("id", "ref", "value", "footprint", "match", "fields")},
                    symbols=[dict(path=s["path"], unit=s["unit"], library=s["library"]) for s in p["symbols"]],
                    pads=sorted(({k: pad.get(k) for k in ("num", "net", "name", "type")} for pad in p["pads"]), key=canonical))
               for p in parts],
        nets=nets, repeats=repeats, **{k: outline.get(k) for k in ("rules", "copperLayers", "stackup", "edgeClearance")},
    )).encode("utf-8")).hexdigest()


def extract(board, data, paths, source, schematic, constraints, pcb, keepouts, graphics):
    board_hash, _, saved_nets, stackup = pcb
    sources = {"board": board_hash}
    unknown, diagnostics = set(), []

    def diagnostic(code, message, *, severity="warning", **details):
        diagnostics.append(dict(code=code, severity=severity, message=message,
                                **{key: sorted(set(items)) for key, items in details.items() if items}))

    def add_source(role, file):
        try:
            sources[role] = file_hash(file)
        except OSError:
            unknown.add(role)
            diagnostic("unreadable", f"Cannot read {role}")

    source = Path(source)
    for role, file in (("project", source.with_suffix(".kicad_pro")),
                       ("rules", source.with_suffix(".kicad_dru")), ("constraints", constraints)):
        if file and Path(file).is_file():
            add_source(role, Path(file))
    if "project" not in sources:
        unknown.update(("project", "board.rules", "board.edgeClearance", "nets.netclass"))
    if source.with_suffix(".kicad_dru").is_file():
        unknown.add("board.customRules")

    parts = []
    for part, path, pose in zip(data["parts"], paths, data["starts"]["human"]):
        entry = {k: part[k] for k in ("id", "ref", "value", "footprint", "side", "locked", "body", "connector")
                 if k in part}
        pads = [{k: pad[k] for k in ("id", "num", "net", "x", "y", "w", "h") if k in pad}
                for pad in part["pads"]]
        if missing := sum("id" not in pad for pad in pads):
            diagnostic("pad-id-missing", f'{part["ref"]} has {missing} pads without a saved UUID',
                       parts=[part["id"]])
        parts.append(dict(entry, path=path, pose=pose, match="missing", symbols=[], pads=pads))

    by_ref = defaultdict(list)
    for part in parts:
        by_ref[part["ref"]].append(part["id"])
    for ref, ids in by_ref.items():
        if len(ids) > 1:
            diagnostic("duplicate-reference", f"Board reference {ref} is duplicated", parts=ids)

    sheet_entries, repeats, wires = [], [], {}
    if schematic:
        root = Path(schematic).resolve()

        def relative(file):
            try:
                return Path(os.path.relpath(file, root.parent)).as_posix()
            except ValueError:  # a sheet on a different Windows drive
                return file.as_posix()

        def unreadable(file, _error):
            role = "schematic:" + relative(file)
            if role not in unknown:
                unknown.add(role)
                diagnostic("unreadable", f"Cannot read {role}")
                if file.is_file():
                    add_source(role, file)

        sheets = load(root, details=True, unreadable=unreadable)
        complete = not any(key.startswith("schematic:") for key in unknown)
        copies = defaultdict(list)
        for sheet in sorted(sheets, key=lambda sheet: sheet.path):
            file = relative(sheet.file)
            entry = dict(path=sheet.path, name=sheet.name, file=file)
            if sheet.parent:
                entry["parent"] = sheet.parent
            sheet_entries.append(entry)
            copies[file].append(sheet.path)
        for file in sorted(copies):
            add_source("schematic:" + file, root.parent / file)
        repeats = sorted(paths for paths in copies.values() if len(paths) > 1)
        if sheets:
            wires = connect(sheets, parts, paths, diagnostic, complete)
        else:
            unknown.add("schematic")
    else:
        unknown.add("schematic")
        diagnostic("symbol-missing", f"No schematic supplied for {len(parts)} parts", severity="info")

    nb = Counter(pad["net"] for p in parts for pad in p["pads"] if pad["net"])
    names = set(nb) | saved_nets | {str(n) for n in board.GetNetsByName().keys() if str(n)}
    settings = board.GetDesignSettings().m_NetSettings
    nets = []
    for name in sorted(names):
        cls = settings.GetEffectiveNetClass(name)
        net = dict(name=name, pads=nb[name], netclass=cls.GetName())
        for key, getter in (("track", cls.GetTrackWidth), ("clearance", cls.GetClearance),
                            ("via", cls.GetViaDiameter), ("pairWidth", cls.GetDiffPairWidth),
                            ("pairGap", cls.GetDiffPairGap)):
            v = getter()
            if v >= 0:
                net[key] = v / 1e6
            else:
                unknown.add(f"nets.{key}")
        nets.append(net)
    outline = {k: data[k] for k in ("outline", "holes", "edgeClearance", "rules")}
    outline["copperLayers"] = [board.GetLayerName(n) for n in board.GetEnabledLayers().CuStack()]
    if keepouts:
        unknown.add("board.keepoutRestrictions")
    outline["keepouts"] = sorted(keepouts + graphics +
                                 (data.get("constraints") or {}).get("keepouts", []), key=canonical)
    if stackup:
        outline["stackup"] = list(stackup_layers(stackup, unknown))
    else:
        unknown.add("stackup")
    for part in parts:
        part["pads"].sort(key=lambda p: (p["num"], p.get("id", ""), canonical(p)))
    parts.sort(key=lambda p: p["id"])
    return dict(format="rubberband-circuit", version=1, name=data["name"], sources=sources,
                digest=sha256(canonical(sources).encode("utf-8")).hexdigest(), facts=facts(parts, nets, repeats, outline),
                parts=parts, nets=nets, wires=[wires[k] for k in sorted(wires)],
                sheets=sheet_entries, repeats=repeats, board=outline, unknown=sorted(unknown),
                diagnostics=sorted(diagnostics, key=canonical))


def connect(sheets, parts, paths, diagnostic, complete):
    exact, matched, candidates = match_instances(sheets, parts, paths, complete=complete)
    wires, terminals, ambiguous, fields = {}, defaultdict(list), set(), defaultdict(lambda: defaultdict(set))
    unmatched = defaultdict(list)
    exact_parts = set(exact.values())
    for sheet in sheets:
        groups = {group: f"{sheet.path}:w{group}" for group in sheet.groups}
        for id in groups.values():
            wires[id] = dict(id=id, sheet=sheet.path, pins=[], labels=[], nets=[])
        for at, kind, name in sheet.labels:
            wires[groups[sheet.wires[at]]]["labels"].append(dict(kind=kind, text=name))
        for s in sheet.symbols:
            if not s.on_board or s.power or s.ref.startswith("#"):
                continue
            index = matched.get(s.path)
            if index is None:
                if indices := candidates.get(s.path):
                    unmatched[s.ref].append(s.path)
                    ambiguous.update(indices)
                else:
                    diagnostic("not-on-board", f"{s.ref} is absent from the board", symbols=[s.path], severity="info")
                continue
            part = parts[index]
            part["symbols"].append(dict(path=s.path, ref=s.ref, unit=s.unit, library=s.library,
                                        sheet=sheet.path, at=dict(x=s.at[0], y=s.at[1])))
            if s.path in exact or "sheet" not in part:
                part["sheet"] = sheet.path
            for key, text in s.fields.items():
                if text != "~":
                    fields[index][key].add(text)
            for pin in s.pins:
                wire = groups.get(sheet.wires.get(pin.at)) if pin.kind != "no_connect" else None
                terminals[index, pin.number].append((s, pin, wire))
    for index, part in enumerate(parts):
        id, ref = part["id"], part["ref"]
        if not part["symbols"]:
            if index in ambiguous:
                part["match"] = "ambiguous"
            else:
                diagnostic("symbol-missing", f"No schematic symbol for {ref}", parts=[id])
            continue
        part["match"] = "path" if index in exact_parts else "reference"
        part["symbols"].sort(key=lambda s: (s["unit"], s["path"]))
        if common := {k: next(iter(v)) for k, v in fields[index].items() if len(v) == 1}:
            part["fields"] = common
        missing = set()
        for pad in part["pads"]:
            num = pad["num"]
            pins = terminals[index, num]
            if not pins and num:
                missing.add(num)
            for key, values in (("name", {p.name for _, p, _ in pins if p.name}),
                                ("type", {p.kind for _, p, _ in pins}),
                                ("unit", {s.unit for s, _, _ in pins}),
                                ("wire", {wire for _, _, wire in pins if wire})):
                if len(values) == 1:
                    pad[key] = next(iter(values))
            for wire in {wire for _, _, wire in pins if wire}:
                wires[wire]["pins"].append(dict(part=id, pad=num))
                if pad["net"]:
                    wires[wire]["nets"].append(pad["net"])
        if missing:
            diagnostic("pin-missing", f'{ref} has no schematic pin for pad(s) {", ".join(sorted(missing))}',
                       parts=[id])
    for ref, symbols in unmatched.items():
        affected = {parts[i]["id"] for s in symbols for i in candidates[s]}
        diagnostic("symbol-ambiguous", f"Schematic symbol for {ref} is ambiguous",
                   parts=affected, symbols=symbols)
    for wire in wires.values():
        for key in ("pins", "labels"):
            unique = {canonical(item): item for item in wire[key]}
            wire[key] = [unique[k] for k in sorted(unique)]
        wire["nets"] = sorted(set(wire["nets"]))
        if len(wire["nets"]) > 1:
            diagnostic("net-mismatch", f'Wire {wire["id"]} joins pins on different board nets',
                       severity="error", parts=[p["part"] for p in wire["pins"]], nets=wire["nets"])
    return wires
