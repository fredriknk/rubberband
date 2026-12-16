"""Ground domains are identified by the leaf of a KiCad net name."""
import re
from collections import Counter


GROUND = re.compile(r"(?:[ADP]?GND(?:\d+|[ADP]|REF)?|[ADP]?VSS(?:[ADP]|\d+)?|EARTH|GROUND)", re.I)


def is_ground(name):
    return GROUND.fullmatch(str(name).rsplit("/", 1)[-1]) is not None


def ground_nets(board, override=()):
    names = set(map(str, board.GetNetsByName()))
    unknown = sorted(set(override) - set(names))
    if unknown:
        raise ValueError("ground net not found: " + ", ".join(unknown))
    grounds = set(override) if override else {name for name in names if is_ground(name)}
    counts = Counter(pad.GetNetname() for pad in board.GetPads())
    return sorted(grounds, key=lambda name: (-counts[name], name.casefold(), name))
