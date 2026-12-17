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

The export also includes board-level rule areas that ban pads or footprints. Nonrectangular outer contours include polygon points, and parts already overlapping them are listed as exceptions. Interior holes are treated as part of the keepout. When a restrictive area partly overlaps a part or sits within about 1 mm beside it, the exporter suggests a `keepoutOwners` entry if the area has no inferred owner. Explicit entries take priority over the zone name's owner prefix and the 60% overlap heuristic.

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
| `antennaMargin` | Lateral clearance on each side of an antenna keepout, up to the board edge. Defaults to 5 mm. Set to 0 to disable the extra clearance |
| `isolation` | Copper of the listed `nets` keeps `distance` mm from copper of every other net, or only from the nets in `from`. Pads of one part are not compared with each other |
| `lockedGroups` | The parts keep their arrangement from the original board and move as one |

Run `python kicad/constraints.py PLACED.kicad_pcb --reference ORIGINAL.kicad_pcb --json` with KiCad's Python to check a placement. The checker reads the original board's constraints file by default and accepts `--constraints FILE`. It checks isolation between pads of different footprints on shared copper layers. The generated KiCad design rules check the remaining copper clearances, using the greatest matching isolation distance.

The checker reports `antenna` findings for parts, tracks, vias or filled pours in either strip. Strips with neither parts nor copper in the reference get a marked no-copper rule area, both when a placement is applied and when a board is routed. In the other strips copper is only a soft finding, and so is a part if the reference had one there.

The Freerouting input also carries the isolation distance between the affected net classes for pairs involving tracks, vias and copper areas. Pad-to-pad isolation is left to the placement checker and KiCad, since Freerouting's class-pair rules cannot distinguish pads on the same footprint from pads on different footprints. A track still needs a path out of each pad that meets the requested spacing from other nets. The router-only classes are temporary. The saved project keeps its original net classes and KiCad applies the full isolation rules to the result.

## Mechanical access

Accept an `access` claim for the space needed to insert or remove a card, plug in a cable, use a tool or move an actuator. Give `entry` as `side` or `top` and supply an `envelope` polygon in the part's unrotated exported frame (mm, y down). The envelope follows rotation and mirrors if the footprint changes sides. For a side-entry part with a detected opening, `depthMm` and `widthMm` can describe a rectangle centered on the footprint body box. The report identifies that default. A required claim needs an explicit envelope.

Use `reach: "external"` for side access from outside the board. The envelope must reach an outward edge in the opening direction. Optional `edges` restrict which edges it can use, and `offsetMm` sets the front face's signed distance from the edge. Use `reach: "internal"` for an inland connector. Top-entry parts can sit inland. With no reach specified, an envelope checks clearance alone unless the claim specifies an edge or offset.

The check uses the current outline and cutouts. Parts block the envelope on its own side, and through-holes can block it on the opposite side. The portion outside the outline is available for access unless it meets an explicit mechanical `keepouts` area. Reported overlap depth is penetration into the blocking body measured from its nearest edge, with 0.01 mm tolerance by default. Height requirements and access through a top enclosure opening remain unsupported. The editor marks a blocked envelope and its obstructing parts.

Run `python kicad/intent_check.py PLACED.kicad_pcb COMPILED.json` to check the saved board. Pass `--constraints FILE` if the enclosure rules are stored separately, such as after resizing. The placement constraints checker also accepts `--intent COMPILED.json`. [Clear and blocked microSD insertion paths](../assets/mechanical-access.svg)

### Resizing

For shrink results, use the winner's `reference` and `constraints` paths in `shrink.json` with `--reference` and `--constraints`. These point to the resized board before parts were placed and its resized rules. The original board still supplies the design pours for `--zones rebuild`.

Shrinking removes a strip through the middle of the board, and everything on either side moves with it. Regions, enclosure keepouts and board-level KiCad rule areas do the same: one that lies on one side keeps its size, and one that crosses the middle loses the strip, unless it is narrower than the strip and stays whole. Footprint-owned areas follow their owners rigidly. Copper graphics and text stay at their artwork coordinates. Explicit keepout exceptions stay in force. Exceptions inferred from overlaps in KiCad rule areas are measured against the resized reference.

Locked footprints, parts in `fixed`, command-line pins and detected mounting-hole footprints move rigidly with their side of the outline. An anchored locked group shares a single translation. A rigid feature that straddles the board's midpoint stays put along that axis. Use `roles: { "H1": "none" }` in the constraints file for an individual mounting-hole override, or `--move-mounting-holes` to allow all otherwise unpinned mounting-hole footprints to move. Cutouts remain rigid.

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
| `roles` | Override a detected role with `decoupling`, `crystal`, `crystal-load`, `usb-connector`, `antenna-module`, `antenna`, `mounting-hole`, `led`, `button`, `power-stage`, `test-point` or `none`. Use `none` to switch off automatic role behavior, including mounting-hole pinning |

`preserveZones: false` switches to one standard ground pour. `groundNets` names the ground nets when the names are unusual.

## Conflicts

Rules that cannot all hold are reported with the parts involved before anything is placed, and the run stops. Unknown keys, unknown parts and malformed values also stop it. Rubberband never drops a hard rule by itself.
