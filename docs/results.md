# Results

Measured in December 2026 on three open-source boards and seven private ones, unless a section names others. Scores are *track in mm + 5 per via + 200 per missing connection or new rule violation*, so lower is better. Both placements go through the same autorouter. See [How it works](how-it-works.md#choosing-the-best-layout).

Most figures are the best of many random tries on a handful of boards. Treat small differences as noise.

## Against human placements

Every board got 60 random starts at each of three gaps, full routes for the best few, and then up to ten minutes of [local repair](#local-repair). No board had a constraints file. Copper pours and module keepouts were kept as the designer drew them.

| Board | Human | Rubberband | Change | Missing connections, human → Rubberband |
| --- | ---: | ---: | ---: | --- |
| Private: small WiFi digital board | 2102 | **1303** | −38% | 6 → 1 |
| Private: small WiFi analog board | 800 | **518** | −35% | 1 → 0 |
| Private: relay multiplexer | 1839 | **1536** | −16% | 0 → 0 |
| Private: motion controller | 1966 | **1779** | −10% | 0 → 0 |
| Private: small WiFi relay board | 777 | **704** | −9% | 0 → 0 |
| ESP32 minimal | 171 | **167** | −2% | 0 → 0 |
| Private: high-voltage detector | **1692** | 1766 | +4% | 0 → 0 |
| E-paper | **1751** | 2233 | +27% | 4 → 4 |
| AI pin | **953** | 1396 | +47% | 1 → 2 |
| Private: very full relay board | **703** | 1500 | +114% | 0 → 2 |

Rubberband won on six of ten boards by score, and no final layout had a rule violation. Repair improved six of the ten searches. On the small WiFi relay board it turned a layout 28% worse than the human one into the 9% win.

Earlier versions of this page reported other scores, including a 24% win on the AI pin. Those runs often replaced the designer's pours with a single ground pour and let parts enter a module's keepout, so the two sets cannot be compared.

On the boards Rubberband loses, [start from the original](#preserving-the-original) instead.

## What the score missed

A better score does not mean a better board. These layouts were also checked by eye and partly by measurement:

- **High voltage.** On the detector, high-voltage nets run 0.17 mm from a processor signal. Nothing told Rubberband or KiCad to keep them apart. Autorouting the human placement also left only 0.40 mm, so this needs an [`isolation` rule](constraints.md) either way.
- **Connectors.** They stay on a board edge, but not always on the same one. On the relay multiplexer, two connectors from opposite ends landed in the same corner. Use `edges` or `oppositeEdges` to hold them.
- **Order.** Solder jumpers in two neat columns were scattered, and a straight row of relays was broken up.
- **Power supplies.** On the motion controller, the converter's parts ended up further apart than on the original.

An earlier run also left antenna keepouts behind when their module moved. Keepouts now follow the module, and parts stay out of them.

## Board size

The smallest board that still routed with no faults, compared with the original area. These four were measured before pours and module keepouts were enforced:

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
| [Reviewed design intent](#design-intent) | Capacitors much closer on all six boards, no measurable effect on routing | `--intent`, opt-in |
| [Moving whole groups](#moving-groups) | Every move was legal, no gain at equal time | `groupMoves`, off by default |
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

`--profile preserve` with 24 tries for each of two gaps, against the original placement through the same autorouter. The last four are the boards Rubberband lost from random starts:

| Board | Original | Preserve | Change | Mean move | Largest move |
| --- | --- | --- | ---: | ---: | ---: |
| Small WiFi relay board | 777 | **772** | −1% | 0.25 mm | 3.4 mm |
| Small WiFi analog board | 800, 1 missing | **530**, all connected | −34% | 0.12 mm | 2.0 mm |
| AI pin | 953, 1 missing | **725**, all connected | −24% | 0.38 mm | 4.1 mm |
| E-paper | 1751, 4 missing | **1157**, 1 missing | −34% | 0.31 mm | 1.5 mm |
| High-voltage detector | 1692 | **1602** | −5% | 0.21 mm | 3.9 mm |
| Very full relay board | **703** | no improvement found | | | |

The four new runs took 106 to 341 seconds each. The profile picks the layout that moves least among those that improve, so its score is not always the lowest: e-paper also had one at 1019.

Eight near-identical layouts get a full route, so part of the gain is luck in the router.

## Copper pours following placement

The same generated placement on each board was routed with `preserve` and `follow`. Both modes used eight passes, two threads, fanout off and the optimizer disabled. Every route had zero new DRC violations.

| Board | Preserve open | Follow open | Preserve hard | Follow hard | Preserve score | Follow score | Follow changes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Relay board | 16 | 18 | 0 | 5 | 3,880.6 | 4,256.2 | 2 moved, 5 omitted |
| Analog board | 3 | 6 | 0 | 2 | 1,164.4 | 1,729.0 | 1 moved, 1 refit, 2 omitted |
| Digital board | 7 | 5 | 0 | 3 | 2,180.7 | 1,676.7 | 1 moved, 3 omitted |

The digital board routed two more connections with following, but lost three pours that the reference could fill. The relay and analog boards lost pours and had more open connections. `preserve` remains the default.

## Design intent

Six open-source boards had each capacitor matched to its supply pin by hand, see `boards/annotations`. The three holdout boards were labelled without seeing Rubberband's suggestions, and nothing was tuned on them.

### Suggested capacitor owners

How often the suggested supply pin matches the label:

| Method | Development, 31 capacitors | Holdout, 48 capacitors |
| --- | ---: | ---: |
| Nearest chip | 16 | 30 |
| Schematic hints | 21 | 30 |
| `intent.ts analyze`, without a model | **31** | **39** |

The analysis was improved on the development boards, so only the holdout column is a fair test. There it gave 33 suggestions a confidence of at least 0.5, and 32 were right.

A local Qwen4 35B-A3B on its own thinking level then answered all 85 neighbourhood questions, about one to two minutes each. Its suggestions are merged with those from the circuit, so a capacitor can end up with several candidate pins:

| Holdout, 48 capacitors | Without a model | With Qwen |
| --- | ---: | ---: |
| One suggestion, the right pin | 39 | 16 |
| Several suggestions, one of them right | 0 | 27 |
| Wrong or no suggestion | 9 | 5 |
| Most confident suggestion at 0.5 or above: right / wrong | 32 / 1 | 36 / 8 |

The model found the connector pins on Open LCC that the circuit rules miss, but it gave each of the mixer's five op-amp capacitors to another op-amp, all at 0.5. On the development boards it offered a second, wrong pin for 9 of 31 capacitors and got none wrong. More suggestions are correct, but the designer has many more choices to make, so the model stays optional.

### Placement and routing

The same random seeds were placed with and without the reviewed links, from the human placement and with grouping on in both. A capacitor counts as too far when it is more than 3 mm from its pin. The numbers are averages per layout, without → with the links:

| Board | Pairs | Capacitors too far | Human | Missing connections | Human | New violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| QSPI module | 24 | 3.7 → **2.7** of 6 | 4 | 1.2 → 1.3 | 0 | 4.0 → 4.0 |
| STM32 board | 24 | 2.7 → **0.8** of 5 | 3 | 5.1 → 5.8 | 3 | 0 → 0 |
| Lidar | 12 | 9.1 → **3.9** of 20 | 3 | 24.6 → 20.8 | 8 | 0 → 0 |
| Holdout: mixer | 24 | 5.0 → **1.5** of 5 | 5 | 21.9 → 23.1 | 11 | 0 → 0 |
| Holdout: Open LCC | 24 | 11.1 → **7.7** of 13 | 8 | 84.3 → 87.1 | 82 | 5.9 → 4.1 |
| Holdout: Marble Pico | 8 | 17.6 → **11.0** of 20 | 2 | 72.0 → 72.9 | 56 | 28.5 → 28.3 |

These were quick routes. The three smaller boards were also routed in full:

| Board | Pairs | Capacitors too far | Missing connections | New violations | Average score |
| --- | ---: | ---: | ---: | ---: | ---: |
| QSPI module | 16 | 3.6 → **2.7** of 6 | 0.1 → 0.1 | 3.9 → 4.4 | 1301 → 1426 |
| STM32 board | 16 | 2.6 → **0.9** of 5 | 2.5 → 2.4 | 0.3 → 0.3 | 958 → 915 |
| Holdout: mixer | 12 | 4.9 → **1.3** of 5 | 10.5 → 10.3 | 0 → 0 | 4168 → 4216 |

The capacitor gain is far outside the noise on every board. The score differences are not: each is within about 1.5 standard errors in the full routes. Only one of the 88 full routes was clean, with links on the STM32 board, so the runs say little about how often a board comes out finished. Design intent therefore stays opt-in.

- These runs test capacitor links only. Reviewed widths, pairs and access rules have tests and small fixtures, but no comparison on real boards.
- On the Marble Pico 32 of 48 placements were illegal. It has no project file, so KiCad's default rules apply and the human placement breaks 26 of them too.
- The QSPI module cannot come out clean. Its connector footprint joins pins with copper of its own.

### Moving groups

With `groupMoves` at 0.04, all 288 placements were legal and the average cost fell from 654.1 to 651.3. The moves take time, and at equal time it was 539.5 with them and 541.2 without. None of 208,000 proposed swaps was accepted.

### Two faults this uncovered

- **Minimum sizes.** The router was given net class values below the board's own minimums. Even the human mixer placement came back with 222 violations. `route.py` now raises them first, which brought the mixer to 0.
- **Slotted holes.** The exporter only saw round holes, so parts could land on the back over the mounting tabs of connectors and potentiometers. Generated mixer layouts had about 46 violations each, now 0. Export your board again if it has slotted pads.

The other results on this page are from before these two fixes.

## Known problems

- The ground net is found by name. Use `--ground-net` or `groundNets` in the constraints file if yours is unusual.
- By default copper areas stay where the original board has them. With `--zones follow`, local pours can be omitted if their pads spread too far apart.
- A copper-free area that is not mostly under its module does not move with it unless you [name its owner](constraints.md#hard-rules).
- Rubberband does not work out heat or high voltage by itself. Describe them with `apart` and `isolation` in the [constraints file](constraints.md).
- Parts never move to the other side of the board.
