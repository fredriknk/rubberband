"""Apply Rubberband poses to a separate KiCad board using KiCad's Python."""

import argparse
import json
import math
from pathlib import Path
import sys

import pcbnew

from areas import move_area, owned_areas
from antenna import add_rule_areas, reference_usage
from constraints import find, load, validate_matches


IU_PER_MM = 1_000_000


def read_updates(board, pose_path, move_locked):
    data = json.loads(pose_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("poses"), dict):
        raise ValueError('expected a JSON object with a "poses" object')
    footprints = {f.m_Uuid.AsString(): f for f in board.GetFootprints()}
    updates = []
    for uuid, pose in data["poses"].items():
        if uuid not in footprints:
            raise ValueError(f"unknown footprint UUID {uuid}")
        if not isinstance(pose, dict):
            raise ValueError(f"{uuid}: expected a pose object")
        for field in ("x", "y", "rot"):
            value = pose.get(field)
            if (type(value) not in (int, float)
                    or abs(value) > sys.float_info.max or not math.isfinite(value)):
                raise ValueError(f"{uuid}: {field} must be a finite number")
        if any(abs(pose[axis]) > (2**31 - 1) / IU_PER_MM for axis in ("x", "y")):
            raise ValueError(f"{uuid}: position is outside KiCad's coordinate range")
        position = pcbnew.VECTOR2I(*(round(pose[axis] * IU_PER_MM) for axis in ("x", "y")))
        rotation = math.remainder(pose["rot"], 360)
        footprint = footprints[uuid]
        angle_delta = math.remainder(rotation - footprint.GetOrientationDegrees(), 360)
        if position == footprint.GetPosition() and abs(angle_delta) < 1e-9:
            continue
        if footprint.IsLocked() and not move_locked:
            raise ValueError(f"{uuid} ({footprint.GetReference()}) is locked; use --move-locked")
        updates.append((footprint, position, rotation))
    return updates


def apply(board_path, pose_path, out_path, move_locked=False, clear_routing=False, constraint_path=None):
    if (board_path.resolve() == out_path.resolve()
            or (out_path.exists() and board_path.samefile(out_path))):
        raise ValueError("output must be separate from the input board")
    board = pcbnew.LoadBoard(str(board_path))
    if board is None:
        raise ValueError(f"could not load {board_path}")
    updates = read_updates(board, pose_path, move_locked)
    path = constraint_path or find(board_path)
    constraints = load(path) if path else {}
    validate_matches(constraints, board)
    antenna_usage = reference_usage(board, constraints)
    areas = {}
    for owner, zone in owned_areas(board, constraints):
        areas.setdefault(owner.m_Uuid.AsString(), []).append(zone)
    for footprint, position, rotation in updates:
        for zone in areas.get(footprint.m_Uuid.AsString(), []):
            move_area(zone, footprint.GetPosition(), position, rotation - footprint.GetOrientationDegrees())
        footprint.SetOrientationDegrees(rotation)
        footprint.SetPosition(position)

    if updates or clear_routing:
        routing = list(board.GetTracks())
        zones = list(board.Zones())
        for footprint in board.GetFootprints():
            zones.extend(footprint.Zones())
        filled = [zone for zone in zones if zone.IsFilled()]
        vias = sum(isinstance(item, pcbnew.PCB_VIA) for item in routing)
        counts = f"{len(routing) - vias} tracks, {vias} vias, {len(filled)} filled zones"
        if clear_routing:
            for item in routing:
                board.Delete(item)
            for zone in zones:
                zone.UnFill()
            print(f"Cleared routing: {counts}", file=sys.stderr)
        elif routing or filled:
            print(f"Warning: placement changed; routing may be stale: {counts}",
                  file=sys.stderr)
    add_rule_areas(board, constraints, antenna_usage)
    if not pcbnew.SaveBoard(str(out_path), board, True):
        raise ValueError(f"could not save {out_path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path)
    parser.add_argument("poses", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--move-locked", action="store_true")
    parser.add_argument("--clear-routing", action="store_true")
    parser.add_argument("--constraints", type=Path)
    args = parser.parse_args()
    try:
        apply(args.board, args.poses, args.out, args.move_locked, args.clear_routing, args.constraints)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"error: {error}\n")


if __name__ == "__main__":
    main()
