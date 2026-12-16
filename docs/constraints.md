# Constraints

Locks and connector detection cover only part of what a designer knows. A constraints file tells Rubberband the rest: what must stay put, what belongs on which edge, what goes together.

Save it next to the board as `my.rubberband.json`. The exporter finds it and copies it into `board.json`, so every tool sees the same rules. Use `--constraints FILE` to name another file.

```json
{
  "fixed": ["H*"],
  "edges": { "J1": "left", "J2": "right", "USB1": ["bottom", "top"] },
  "oppositeEdges": [["J1", "J2"]],
  "orientation": { "U3": [0, 180] },
  "regions": { "SW1": { "x0": 10, "y0": 40, "x1": 30, "y1": 50 } },
  "keepouts": [{ "name": "enclosure rib", "x0": 0, "y0": 20, "x1": 5, "y1": 24, "side": "both", "except": ["J1"] }],
  "keepoutOwners": { "antenna area": "U1" },
  "isolation": [{ "name": "mains", "nets": ["/HV/*"], "distance": 3.2 }],
  "lockedGroups": [["U4", "L1", "C7", "C8"]],

  "groups": [{ "name": "power-supply", "parts": ["U1", "L1", "C1", "C2"], "compact": true }],
  "align": [["LED1", "LED2", "LED3", "LED4"]],
  "near": [{ "a": "Y1", "b": "U1", "distance": 4 }],
  "apart": [{ "a": "Q1", "b": ["C5", "U7"], "distance": 10 }],
  "symmetric": [{ "pairs": [["C1", "C2"]], "around": "U1" }],
  "prefer": { "U1": [0] },
  "roles": { "U9": "antenna", "R4": "none" },

  "preserveZones": true,
  "groundNets": ["GNDREF"]
}
```

Everything is optional. References and nets accept `*` and ignore case. Positions are board coordinates in mm, as KiCad shows them, with y pointing down.

## Hard rules

A layout that breaks one of these is never accepted as finished.

| Key | Meaning |
| --- | --- |
| `fixed` | The part keeps its position and rotation from the original board |
| `edges` | The part sits on this side of the board: `left`, `right`, `top`, `bottom`, or a list of allowed sides. A connector faces outward there. Any other part has its body within 1 mm of the edge |
| `oppositeEdges` | The two parts sit on opposite sides |
| `orientation` | Allowed rotations in degrees |
| `regions` | The part's body stays inside this box |
| `keepouts` | No part body may enter this box on the given `side` (`F`, `B` or `both`, default `both`), apart from those in `except` |
| `keepoutOwners` | A copper-free area, by zone name or UUID, moves with this part. `null` means it belongs to the board and stays |
| `isolation` | Copper of the listed `nets` keeps `distance` mm from copper of every other net, or only from the nets in `from`. Pads of one part are not compared with each other |
| `lockedGroups` | The parts keep their arrangement from the original board and move as one |

## Soft wishes

These pull on the placement. The result reports how well each one was met.

| Key | Meaning |
| --- | --- |
| `groups` | Keep the parts together. `compact` pulls harder |
| `align` | Put the parts in a row with the same rotation and even spacing, in the order given |
| `near` | Body edges at most `distance` mm apart |
| `apart` | Body edges at least `distance` mm apart, for example from a hot part |
| `symmetric` | Place each pair as mirror images around a part |
| `prefer` | Preferred rotations |
| `roles` | Correct what Rubberband thinks a part is |

`preserveZones: false` switches to one standard ground pour. `groundNets` names the ground nets when the names are unusual.

## Conflicts

Rules that cannot all hold are reported with the parts involved before anything is placed, and the run stops. Unknown keys, unknown parts and malformed values also stop it. Rubberband never drops a hard rule by itself.
