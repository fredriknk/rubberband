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
- A [constraints file](constraints.md) adds hard rules, which every legal layout keeps, and wishes, which count toward the placement cost.
- Schematic hints tie capacitors to their chip and gather related parts.
- Critical nets can pull harder.

A layout is *legal* when no parts overlap and nothing leaves the board that should not. Only legal layouts are routed.

### Moving related parts together

Set `--variant flexible:groupMoves=0.04` in `route-score.ts` to spend 4% of settle proposals on groups. The default is zero. The separate `grouping` setting controls the strength of placement hints.

The solver first uses reviewed groups, including their anchors and nested groups. It then looks for parts that serve the same chip or power stage, repeated sheet instances and schematic sheets. Among the remaining parts, a short signal net can suggest a group. Schematic proximity can break a tie. Shared supplies and ground do not create groups, but an explicit capacitor assignment still links its two pads.

A proposal can slide a group, turn it about its anchor or centre, exchange places with another group, or squeeze the spacing along one axis and spread it along the other. Tight groups change shape less. Only positions and angles change. Pinned parts stay put, locked sets move as one and edge connectors stay on allowed rails. Other parts can sit in the gaps. The solver checks each body and scores all affected connections together. `Sim.groupMoves` and the placement worker report proposals, acceptances and cost-reducing acceptances by kind.

During repair, `move group` preserves the current arrangement. `flex group` starts with a group shift and lets the members and up to six nearby parts settle. Both are judged against their parent layout. Moving a missing connection to different pins on the same net still counts as a failure if the number of missing connections stays the same.

## Choosing the best layout

Short bands alone do not make a board that routes: the tightest layouts often fail. So layouts pass through finer and slower sieves:

1. **Placement cost.** Band length and crossings, known as soon as a run ends.
2. **Rough router** (optional, in Rust). A coarse grid router that ranks a layout in milliseconds. Its tracks are never used.
3. **Placement check.** KiCad checks the unrouted board, and layouts with new faults are skipped.
4. **Quick route.** Freerouting with at most six passes and no optimiser.
5. **Full route.** Freerouting with all its passes, judged by KiCad's rule check.

Fewer faults always win, in this order: failed routes, hard faults, new rule violations, missing connections. A broken hard rule and a lost copper pour are hard faults. The score decides between layouts with equal faults:

```
track in mm  +  5 per via  +  200 per missing connection or new rule violation
```

Every layout gets the same treatment, the original included. Old tracks and vias are removed, and the board's own copper pours are kept and refilled. Faults the reference board already has are excused.

The checks cannot see anything that KiCad's rules and your constraints do not cover, such as heat, current or an unmarked high-voltage net.

## Routing thin, then widening

Autorouters tend to keep one width from pin to pin, or fail at fine pins when told to use wide tracks. So Rubberband routes with ordinary tracks first. `widen.py` then grows each net towards its typical width on the reference board, as far as pins and other nets allow. Connections never change, only widths.
