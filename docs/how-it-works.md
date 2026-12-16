# How it works

## From KiCad and back

```
my.kicad_pcb ── export.py ──> board.json ── place / route-score ──> poses.json ── apply.py ──> placed.kicad_pcb
                                                                                                     │
                                  score  <── KiCad rule check <── routed.kicad_pcb <── Freerouting <─┘
```

`board.json` holds the outline, cutouts, parts, pads, nets and starting positions. A placement is a position and angle for each part, matched by the footprint's UUID because references can repeat. [`src/engine/types.ts`](../src/engine/types.ts) documents every field. Lengths are in mm, y points down as in KiCad, and positive angles turn counter-clockwise on screen.

## Placing the parts

One run takes 1500 ticks and has two phases.

1. **Bands (0 to 60%).** Every connection is a band with constant pull, as long as a track with 45° corners would be. A band that pulls off-centre also turns the part, and notches hold it at 45° steps. Parts start as ghosts that can pass through each other, and grow solid on the way.
2. **Settle (60 to 100%).** Parts snap to a 0.1 mm grid without overlaps. Then they keep making small moves, turns and swaps that shorten the bands and remove crossings.

Nets with more than 12 pads, usually ground and power, do not pull, because they would drag everything into one heap. Capacitors are tied to one nearby power pin instead.

Other forces and rules can be added on top:

- Connectors slide along the board edge, facing out.
- Copper-free antenna areas that belong to a part move with it and keep other parts out.
- Schematic hints tie capacitors to their chip and gather related parts.
- Critical nets can pull harder.

A layout is *legal* when no parts overlap and nothing leaves the board that should not. Only legal layouts are routed.

## Choosing the best layout

Short bands alone do not make a board that routes: the tightest layouts often fail. So layouts pass through finer and slower sieves:

1. **Placement cost.** Band length and crossings, known as soon as a run ends.
2. **Rough router** (optional, in Rust). A coarse grid router that ranks a layout in milliseconds. Its tracks are never used.
3. **Quick route.** Freerouting with at most six passes and no optimiser.
4. **Full route.** Freerouting with all its passes, judged by KiCad's rule check.

The final score is:

```
track in mm  +  5 per via  +  200 per missing connection or new rule violation
```

Every layout gets the same treatment, the original included. Old tracks, vias and copper areas are removed, and one ground pour covers the whole board on every copper layer. Faults the reference board already has are excused.

The score cannot see anything KiCad's rules do not cover, such as antennas, heat, current or high-voltage spacing.

## Routing thin, then widening

Autorouters tend to keep one width from pin to pin, or fail at fine pins when told to use wide tracks. So Rubberband routes with ordinary tracks first. `widen.py` then grows each net towards its typical width on the reference board, as far as pins and other nets allow. Connections never change, only widths.
