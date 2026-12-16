# Results

Measured in December 2026 on three open-source boards and seven private ones. Scores are *track in mm + 5 per via + 200 per missing connection or new rule violation*, so lower is better. Both placements go through the same autorouter. See [How it works](how-it-works.md#choosing-the-best-layout).

Most figures are the best of many random tries on a handful of boards. Treat small differences as noise.

## Against human placements

Best layout found for each board, with long searches:

| Board | Human | Rubberband | Change |
| --- | --- | --- | --- |
| AI pin | 1159 | **879** | −24% |
| Private: small WiFi relay board | 1060 | **772** | −27% |
| Private: small WiFi analog board | 769 | **522** | −32% |
| Private: small WiFi digital board | 1282 | **985** | −23% |
| Private: relay multiplexer | 1839 | **1484** | −19%, but its mounting holes may have moved |
| Private: motion controller | 1997 | **1671** | −16%, but its antenna was badly placed |
| Private: high-voltage detector | 2130 | **1825** | −14%, routed without its ground pour |
| ESP32 minimal | **140** | 157 | +12% |
| E-paper | **1141** | 1573 | +38% |
| Private: very full relay board | **791** | 2189 | 6 connections missing |

Rubberband won on seven of ten boards by score. A better score does not mean a better board.

## What the score missed

A later, shorter run on the seven private boards was also checked by eye and by measurement. Four scored better than the human placement. None was ready to order:

- **Antennas.** On one board the module moved and left its copper-free area behind. On two others, ground copper filled the strips beside the antenna.
- **High voltage.** High-voltage nets ended up 0.15 mm from ground and logic, against at least 1.7 mm on the original. KiCad had no rule against it.
- **Connectors.** Two connectors that belong on opposite ends of the board landed on the same edge.
- **Order.** Rows of identical parts were scattered.
- **Full boards.** None of the 120 tries on the fullest board gave a legal layout.

## Board size

The smallest board that still routed with no faults, compared with the original area:

| Board | Change in area |
| --- | --- |
| ESP32 minimal | −16% |
| Private: small WiFi analog board | −12% |
| Private: small WiFi relay board | −5% |
| Private: very full relay board | +10% |

### Constrained shrink with pour rebuilding

A relay multiplexer shrank from 124.00 × 60.00 mm to 121.00 × 58.55 mm, saving 4.79% of its outline area. The run used fixed aspect, a 3 mm step, and movement on the right and top edges. The left and bottom coordinates matched exactly in KiCad. The winning route measured 1446.1 mm of track and 27 vias. KiCad's constraint checker returned no findings. The route had zero open connections, counted copper violations or hard faults, and retained the original pour on both filled layers. The full KiCad report listed 23 silkscreen errors and 19 footprint-library warnings.

| Outline (mm) | Independent seeds passed | Track and vias in successful repeats |
| --- | --- | --- |
| 124.00 × 60.00 | 1 of 3 | 1441.4 mm, 26 vias |
| 121.00 × 58.55 | 1 of 3 | 1485.8 mm, 25 vias |
| 118.00 × 57.10 | 0 of 3 | — |

Connector placement blocked the next step down. The full run, including repeats, took 494.4 seconds.

## Ideas that were tested

| Idea | Result | Status |
| --- | --- | --- |
| Judge by autorouting instead of band length | Needed: the tightest layouts often fail to route | In use |
| Route with and without fanout, keep the better | 5% better over 28 layouts. Turning fanout off everywhere was 1.5% worse | `route.py --fanout both` |
| Route thin, then widen | Widened a large board with no new faults. Routing with wide tracks from the start left 50 connections open | `--widths` |
| Repeat one sheet in a grid | Fully connected a 12-channel board that ordinary placement scattered | `blocks.ts` |
| [Schematic grouping](#schematic-grouping) | Capacitors much closer, score unchanged on average | `grouping`, off by default |
| Let congested tracks push parts apart | Better rough scores, which rarely carried over to the real router | `spring.ts`, experimental |
| Polish with the best of three nudges | No gain in five paired runs | Removed |
| Add the ground pour only after routing | Took 38 to 69% of the time. The score changed from 26% better to 33% worse, depending on the board | Not added |
| Critical nets pull harder | Not measured yet | `--critical` |

### Schematic grouping

Average distance from a supply capacitor to its chip, from placement-only runs:

| Board | Off | 0.5 | 1 | Human |
| --- | --- | --- | --- | --- |
| Small WiFi digital board | 5.3 mm | 4.0 mm | 2.9 mm | 1.8 mm |
| Small WiFi analog board | 5.5 mm | 3.0 mm | 2.4 mm | 1.9 mm |
| High-voltage detector | 21.0 mm | 9.3 mm | 7.9 mm | 3.2 mm |

In one later run per board with the same random starts, 0.5 was better on the analog board (632 against 705) and worse on the more crowded digital board (1953 against 1428). Try both on a full board.

## Known problems

- The ground net is found by name. `GND`, `AGND`, `DGND`, `PGND`, `VSS` and `Earth` work, but `GNDREF` does not, so such a board is routed without a ground pour.
- A copper-free area that is not mostly under its module does not move with it. The [guide](guide.md#connectors-holes-and-antennas) has a workaround.
- There are no rules for heat, high voltage, opposite connectors or lining up identical parts.
- Parts never move to the other side of the board.
