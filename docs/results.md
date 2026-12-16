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

Connector placement blocked the next step down. The full run, including repeats, took 494.4 seconds. These repeats used one placement per gap, far less effort than the search itself, so they understate how often the size can be reached. Repeats now use the search's own effort.

A small WiFi relay board was repeated with the search's effort, five new random starts per size and its placement constraints enforced. The right edge moved in 1 mm steps:

| Outline (mm) | Starts passed | Track and vias in successful repeats |
| --- | --- | --- |
| 52.25 × 20.00 (original) | 4 of 5 | 589 to 754 mm, 41 to 75 vias |
| 51.25 × 20.00 | 3 of 5 | 611 to 769 mm, 51 to 70 vias |

A separate search found no fault-free layout at 50.25 × 20.00 mm, where four connections stayed open.

## Ideas that were tested

| Idea | Result | Status |
| --- | --- | --- |
| Judge by autorouting instead of band length | Needed: the tightest layouts often fail to route | In use |
| Route with and without fanout, keep the better | 5% better over 28 layouts. Turning fanout off everywhere was 1.5% worse | `route.py --fanout both` |
| Route thin, then widen | Widened a large board with no new faults. Routing with wide tracks from the start left 50 connections open | `--widths` |
| Repeat one sheet in a grid | Fully connected a 12-channel board that ordinary placement scattered | `blocks.ts` |
| [Grouping by role and schematic](#schematic-grouping) | Capacitors much closer, better routes on three of four boards | `grouping`, on by default |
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

In one later run per board with the same random starts, 0.5 was better on the analog board (632 against 705) and worse on the more crowded digital board (1953 against 1428).

Grouping has since learned what each part does, and eases off where the board is crowded. Four boards, 16 random starts each, the same starts with grouping on and off. Eight of each were routed quickly and the best two in full:

| Board | Best full route, off | Best full route, on | Median quick route, off | Median quick route, on |
| --- | --- | --- | ---: | ---: |
| Relay board | 15 open, 3854 | 10 open, 2796 | 4925 | 4977 |
| ESP relay board | 1 open, 1028 | 0 open, 941 | 1745 | 1490 |
| Digital board | 6 open, 2117 | 1 open, 1252 | 3203 | 3105 |
| Analog board | 0 open, 669 | 2 open, 1085 | 1522 | 2323 |

It is on by default because three boards routed better and the capacitors end up where they work best. One run per board is not much, and the analog board was clearly better without. To try both, use `--variant on:gap=0.1 --variant off:gap=0.1,grouping=0`.

## Diverse shortlist

The first full-route comparison used a 90-second router timeout, fanout on, 20 passes and one router thread per layout. Every run timed out, so this comparison gave no winner.

| Board | Legal placements out of 24 | Routes attempted, including human | Timeouts |
| --- | ---: | ---: | ---: |
| Relay board | 2 | 3 | 3 |
| Analog board | 24 | 20 | 20 |
| Digital board | 24 | 20 | 20 |

The matched rerun used the same 24 random starts at a 0.2 mm gap, with a 360-second timeout, fanout off, eight passes and two threads per route. Each shortlist had 12 places. Shared layouts were routed once, and four layouts outside both shortlists were also routed. A result lists hard faults, new DRC violations, open connections and score, in that priority order.

| Board | Rough routes returned | Diverse routes returned | Best rough | Best diverse | Best discarded | Better shortlist |
| --- | ---: | ---: | --- | --- | --- | --- |
| Analog board | 8 / 12 | 8 / 12 | 0 / 0 / 2 / 1,166.5 | 0 / 0 / 2 / 1,166.5 | 0 / 1 / 16 / 4,217.0 | Tie |
| Digital board | 12 / 12 | 12 / 12 | 0 / 0 / 6 / 2,064.0 | 0 / 0 / 10 / 2,784.7 | 0 / 0 / 25 / 5,803.9 | Rough |

Both shortlists picked the same analog winner. Rough picked it by rough score and diverse picked it by placement cost. On the digital board the rough winner was picked by placement cost, and the diverse winner was picked by rough score. Each board had 20 distinct attempts including the human layout. Fifteen finished on the analog board and all 20 finished on the digital board. All eight discarded attempts finished. The human layouts had one and six open connections with scores of 722.5 and 1,940.7, respectively.

Rough remains the default because diverse tied on the analog board and left four more open connections on the digital board. Every winning automatic placement in this comparison still had open connections.

### Duplicate threshold

Distances were measured within each start group on three boards, using up to 16 legal placements from the human start and up to 24 from random starts at a 0.2 mm gap. Each distance is to the nearest other layout in the group.

| Board | Start | Legal layouts | Smallest | Upper median | Kept at 0.01 |
| --- | --- | ---: | ---: | ---: | ---: |
| Relay board | Human | 4 | 0.6731 | 0.6735 | 4 |
| Relay board | Random | 2 | 0.9015 | 0.9015 | 2 |
| Analog board | Human | 16 | 0.3260 | 0.3786 | 16 |
| Analog board | Random | 24 | 0.3979 | 0.5116 | 24 |
| Digital board | Human | 16 | 0.2345 | 0.4124 | 16 |
| Digital board | Random | 24 | 0.4160 | 0.5320 | 24 |

The smallest measured distance was 0.2345. The 0.01 cutoff stays well below that gap and only merges layouts when every footprint has moved by at most 1% of the board diagonal and turned by at most 9°. That is about 0.38 mm on these boards. The sample contained no near-duplicates and gives no estimate of the fraction of routing time deduplication saves. Two identical legal placements in a pinned smoke test resulted in one candidate route shared by both shortlists. The focused tests cover small shifts and rotations near the cutoff.

## Adaptive routing

An adaptive smoke run on a synthetic three-footprint board used a five-minute budget, a 20-second router timeout and two jobs. The ordinary pass routed the human board and one finalist. All five attempts on the finalist were fault-free.

| Finalist strategy | Pass limit | Fanout | Score | Wall seconds |
| --- | ---: | --- | ---: | ---: |
| Ordinary | 4 | Off | 34.6 | 6.2 |
| Opposite fanout | 4 | On | 35.3 | 2.9 |
| Different pass limit | 2 | Off | 34.6 | 2.6 |
| Reference widths from the start | 4 | Off | 34.5 | 2.8 |
| Thin then widen | 4 | Off | 34.6 | 3.0 |

The ordinary route used 0.2 mm tracks on the target net, and both width strategies finished with 0.5 mm tracks. Widening reached that width along all 17.6 mm of the target net. The reference-width attempt won by 0.1 score on this fixture. Resuming the run kept all six attempts and the same winner. A fresh run with the warm cache reused six out of six routes. A three-minute budget for the same settings was rejected before the first route because it could not cover an ordinary wave.

A bridge fixture routed both nets with a 0.95 mm isolation rule and no new faults. The ordinary DSN produced a clearance violation when judged against the same KiCad rule.

On the analog board, eight random placements produced one finalist picked by placement cost. The adaptive run used an 18-minute budget, a 300-second router timeout and two routing threads. Each attempt below had zero hard faults and zero new DRC violations.

| Finalist strategy | Pass limit | Fanout | Open connections | Score | Wall seconds |
| --- | ---: | --- | ---: | ---: | ---: |
| Ordinary | 8 | Off | 2 | 1,166.5 | 61.8 |
| Opposite fanout | 8 | On | 6 | 2,035.0 | 175.0 |
| Different pass limit | 4 | Off | 3 | 1,313.0 | 82.0 |
| Reference widths from the start | 8 | Off | 9 | 2,499.0 | 79.4 |
| Thin then widen | 8 | Off | 3 | 1,378.4 | 38.8 |

The ordinary route won on this finalist. Thin routing followed by widening left six fewer connections open than starting wide. The human placement had one connection open after its ordinary route.

## Local repair

`improve.ts` was run from six generated layouts with the old random nudges and with the new targeted repair. Both got six minutes, two parallel jobs and the same router settings. The numbers are missing connections:

| Start | Before | Old nudges | Targeted repair |
| --- | ---: | ---: | ---: |
| Relay board A | 16 | 16 | 16 |
| Relay board B | 15 | 15 | **11** |
| Analog board A | 3 | 1 | **0** |
| Analog board B | 2 | **0** | 1 |
| Digital board A | 7 | 2 | **0** |
| Digital board B | 6 | 4 | 4 |
| Total | 49 | 38 | **32** |

Each entry is one run, and repeated runs of the same start have differed by three connections, so this is a modest gain. Turning a part to face its target cleared the fault in 14 of 19 measured tries. Clearing a corridor produced a routed candidate in only 6 of 56 tries, mostly because the moved parts had nowhere legal to go.

## Preserving the original

`--profile preserve` with 24 tries for each of two gaps, against the original placement through the same autorouter:

| Board | Original | Preserve | Mean move | Largest move |
| --- | --- | --- | ---: | ---: |
| Small WiFi relay board | 776.8 | 772.3 | 0.25 mm | 3.4 mm |
| Small WiFi analog board | 800.0, 1 connection missing | **529.5**, all connected | 0.12 mm | 2.0 mm |

Eight near-identical layouts get a full route and the best one wins, so part of the gain is luck in the router.

## Copper pours following placement

The same generated placement on each board was routed with `preserve` and `follow`. Both modes used eight passes, two threads, fanout off and the optimizer disabled. Every route had zero new DRC violations.

| Board | Preserve open | Follow open | Preserve hard | Follow hard | Preserve score | Follow score | Follow changes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Relay board | 16 | 18 | 0 | 5 | 3,880.6 | 4,256.2 | 2 moved, 5 omitted |
| Analog board | 3 | 6 | 0 | 2 | 1,164.4 | 1,729.0 | 1 moved, 1 refit, 2 omitted |
| Digital board | 7 | 5 | 0 | 3 | 2,180.7 | 1,676.7 | 1 moved, 3 omitted |

The digital board routed two more connections with following, but lost three pours that the reference could fill. The relay and analog boards lost pours and had more open connections. `preserve` remains the default.

## Known problems

- The ground net is found by name. Use `--ground-net` or `groundNets` in the constraints file if yours is unusual.
- By default copper areas stay where the original board has them. With `--zones follow`, local pours can be omitted if their pads spread too far apart.
- A copper-free area that is not mostly under its module does not move with it unless you [name its owner](constraints.md#hard-rules).
- Rubberband does not work out heat or high voltage by itself. Describe them with `apart` and `isolation` in the [constraints file](constraints.md).
- Parts never move to the other side of the board.
