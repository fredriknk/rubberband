# Rubberband implementation and run review

Reviewed 16 December 2026 at commit `546e13b`. This document covers the placement engine, routing pipeline, KiCad integration, optimization experiments and browser demo. The recommendations describe proposed work.

The recommendations in phases 1 to 4 have since been implemented, except two-sided placement and the items in [section 7](#7-work-to-defer). [Results](results.md) has the measurements. The scores quoted below are from before that work. The results page has since been measured again.

**Prioritize electrical correctness, constraint handling and routing reliability.** Rubberband beat the human placement on routing score for seven of ten boards. In a later, shorter evaluation of the seven private boards, none was ready to order. The next milestone should be a connected, constraint-compliant layout that requires less manual correction.

## 1. What the runs tell us

### Published full-routing results

The [results report](results.md) compares human and generated placements using the same autorouter. Lower scores are better. These are mostly the best results from long searches on a small sample. They do not measure typical performance.

| Board | Human score | Rubberband score | Outcome |
| --- | ---: | ---: | --- |
| WiFi analog | 769 | 522 | 32% lower |
| WiFi relay | 1060 | 772 | 27% lower |
| AI pin | 1159 | 879 | 24% lower |
| WiFi digital | 1282 | 985 | 23% lower |
| Relay multiplexer | 1839 | 1484 | 19% lower, mounting holes may have moved |
| Motion controller | 1997 | 1671 | 16% lower, poor antenna placement |
| High-voltage detector | 2130 | 1825 | 14% lower, ground pour missing |
| ESP32 minimal | 140 | 157 | 12% higher |
| E-paper | 1141 | 1573 | 38% higher |
| Full relay board | 791 | 2189 | Six missing connections |

The follow-up inspection also found antenna keepouts left behind when modules moved, copper beside antennas, connectors intended for opposite ends placed on the same edge, and scattered rows of identical parts. The high-voltage design lost separation present in the original layout because the project did not encode that requirement. These issues can escape the routing score.

### Historical quick-routing experiments

I examined 794 candidates in 25 saved grouping batches. The sample covers five boards and five numbered batches per board (`0`, `8`, `16`, `24`, `32`). The source files were local `rubberband-grouping-*/routed-project/<board>/<batch>/screened.json` files in temporary storage. The raw runs are outside the repository.

| Board | Candidates | Zero reported faults | Candidates with placement faults |
| --- | ---: | ---: | ---: |
| Analog | 180 | 0 | 85 |
| Digital | 144 | 0 | 85 |
| ESP relay | 113 | 4 | 0 |
| High-voltage detector | 177 | 8 | 89 |
| Motion controller | 180 | 118 | 0 |
| **Total** | **794** | **130** | **259** |

Zero reported faults means both `fast.unrouted` and `fast.violations` were zero. The last column counts candidates with `fast.from_placement > 0`. Each candidate counts once regardless of how many violations it had.

- **32.6% of candidates** already had a reported placement fault before routing.
- All 177 high-voltage detector candidates reported zero pours. Even the eight with zero reported faults need review.
- In two batches the lowest score belonged to a faulty candidate despite an available candidate with zero reported faults.

These figures measure quick routing. The corresponding final result arrays were empty, so the sample cannot establish full-routing success rates or how often screening retained the eventual full-routing winner.

## 2. Priorities

Impact and effort are engineering estimates. P0 covers correctness, P1 covers placement and routing quality, P2 covers workflow and optimization, and P3 covers longer-term experiments.

| Priority | Improvement | Expected impact | Effort |
| --- | --- | --- | --- |
| P0 | Fault-first scoring | Very high | Low |
| P0 | Preserve copper zones and ground configuration | Very high | Medium |
| P0 | Electrical and mechanical constraints | Very high | High |
| P0 | KiCad placement validation | Very high | Medium |
| P1 | Component-specific placement rules | Very high | Medium |
| P1 | Dense-board legalization | Very high | High |
| P1 | Adaptive routing strategy | High | Medium |
| P1 | Better candidate selection | High | Medium |
| P1 | Automatic functional grouping | High | Medium |
| P2 | Multiple optimization objectives | High | Medium |
| P2 | Routing feedback and local repair | High | High |
| P2 | Automatic board-size optimization | Medium | Medium |
| P2 | Interactive placement constraints | High | Medium |
| P2 | Benchmarking and experiment management | High | Low |
| P3 | Two-sided placement | Medium | High |
| P3 | Native performance optimization | Medium | High |

## 3. Critical improvements · P0

### 3.1 Make fault-free layouts always win

Implement this first. The current base score is expressed in equivalent millimeters of track.

```text
score = track length in mm
      + 5 × vias
      + 200 × missing connections
      + 200 × new counted violations
```

A short layout can save enough track and vias to outweigh a fault. Both examples below come from the high-voltage detector quick routes. All four candidates lacked the ground pour.

| Batch | Candidate | Score | Missing | Violations | Lowest score in batch |
| --- | --- | ---: | ---: | ---: | --- |
| 16 | all25-seed23 | 2703.0 | 1 | 0 | Yes |
| 16 | all50-seed23 | 2990.2 | 0 | 0 | No |
| 32 | owners50-seed35 | 2469.3 | 0 | 1 | Yes |
| 32 | all50-seed36 | 2636.7 | 0 | 0 | No |

Compare candidates in the following order, using each criterion only to break a tie on the previous ones.

1. Satisfy all hard design constraints.
2. Minimize new electrical rule violations.
3. Minimize missing connections.
4. Optimize critical-net quality when enabled.
5. Minimize combined track and via cost.

Keep the numerical score for comparisons within equivalent categories. Use the same ordering for screening, improvement rounds, fanout selection and final output. Label the best incomplete result clearly when no valid layout exists. Add both examples as regression tests, including a run with critical-net weighting enabled.

Implementation references include [route scoring](../kicad/route.py#L443), [fanout selection](../kicad/route.py#L459), [critical-net ranking](../scripts/critical.ts#L36), [improvement rounds](../scripts/improve.ts#L93) and [final selection](../scripts/route-score.ts#L142).

### 3.2 Preserve copper zones and ground configuration

The [routing preparation code](../kicad/route.py#L88) removes ordinary copper zones and builds a standardized pour using the most common recognized ground net. This simplifies benchmarking but can change the electrical design. [TypeScript supply detection](../src/engine/nets.ts#L14) recognizes GNDREF while [Python ground detection](../kicad/route.py#L18) misses it.

| Proposed mode | Behaviour |
| --- | --- |
| `preserve` | Keep original zone outlines, nets, layers and settings. Default for real projects. |
| `rebuild` | Rebuild pours from the original design configuration when geometry changes. |
| `standardized` | Retain the current normalization for controlled benchmarks. |

Allow explicit ground-net selection, recognize common aliases consistently, detect multiple ground domains and preserve dedicated power planes. Compare zone assignments before and after routing. Report changes and flag missing expected pours before accepting a result. Test single-ground, split-ground, GNDREF and intentionally pour-free boards.

### 3.3 Introduce project-level constraints

Locked footprints and connector rails capture only part of the designer's intent. A proposed project file could express the following relationships.

```json
{
  "fixed": ["H1", "H2", "H3", "H4"],
  "edges": {
    "J1": "left",
    "J2": "right",
    "USB1": "bottom"
  },
  "oppositeEdges": [["J1", "J2"]],
  "groups": [
    {
      "name": "power-supply",
      "parts": ["U1", "L1", "C1", "C2"],
      "compact": true
    }
  ],
  "align": [["LED1", "LED2", "LED3", "LED4"]],
  "preserveZones": true
}
```

**Hard constraints** should cover mounting holes, connector orientation and accessibility, mechanical exclusions, antenna keepouts, designer-specified electrical isolation and locked groups. Preserve explicit keepout ownership across movement and rotation. Flag ambiguous ownership for review. The current [area association logic](../kicad/areas.py) uses explicit names or a 60% overlap threshold.

**Soft constraints** should cover alignment, proximity, preferred orientation, symmetry, functional grouping and distance from heat-producing components.

Apply the same constraints during placement, refinement, shrinking and final validation. Report conflicting rules with the affected references. Never silently relax a hard constraint.

### 3.4 Validate placement before expensive routing

Internal geometry checks and KiCad can disagree on legality. Use three validation stages.

| Stage | Checks |
| --- | --- |
| Placement engine | Fast collision, board-edge and clearance checks |
| KiCad preflight | Actual pads, courtyards, keepouts and project rules |
| Final validation | Full routed design rule check (DRC) and project constraints |

[Routing already runs a placement-only DRC](../kicad/route.py#L407). Use it to reject or repair new placement faults that routing cannot fix before starting Freerouting. Keep genuinely routable candidates and distinguish pre-existing reference issues. Save the full DRC alongside the [filtered copper report](../kicad/route.py#L213). Measure avoided routing time and check for false rejections.

Compare failures against the [geometry model](../src/engine/geometry.ts) and [simulator legality check](../src/engine/sim.ts#L986) to identify recurring differences.

## 4. Placement and routing quality · P1

### 4.1 Make placement component-aware

Use schematic data, footprint metadata and user overrides to identify component roles. Build on [schematic grouping](../src/engine/grouping.ts).

| Component | Preferred behaviour |
| --- | --- |
| Decoupling capacitor | Stay close to the associated supply pin |
| Crystal | Stay close to associated oscillator pins |
| USB connector | Preserve edge access and orientation |
| Antenna module | Keep associated exclusions and edge requirements |
| Mounting hole | Preserve mechanical coordinates by default |
| LED | Support alignment and spacing |
| Button | Respect enclosure access |
| Power circuitry | Preserve functional groups and declared constraints |
| Test point | Maintain physical access |

### 4.2 Improve dense-board legalization

The fullest relay board produced **zero legal placements in 120 attempts**. The [simulator](../src/engine/sim.ts#L715) already resolves collisions and can legalize pairs. Extend it with large neighborhood search so several mutually blocking parts can move together.

1. Place mechanically constrained parts first.
2. Place large and difficult components next.
3. Reserve space for constrained groups.
4. Fill remaining space with smaller parts.
5. Identify neighborhoods responsible for unresolved collisions.
6. Temporarily remove and repack those neighborhoods.
7. Try alternative orientations and placement orders.

Report search failure separately from proven infeasibility. An illustrative diagnostic could look like this.

```text
Placement search exhausted
Unresolved components     4
Conflicting components    K3, K4, J2, C17
Restricted by             Connector rail and keepout
Legal placements found    0 / 120

Options for designer review
  Allow J2 to move along its edge
  Increase available placement area
```

### 4.3 Adapt routing strategy to each board

The [published experiments](results.md) found a 5% improvement across 28 layouts when trying fanout both ways. The [Python router](../kicad/route.py#L459) supports this already. Expose it in the main search and use it on competitive finalists.

Try fanout on and off, thin routing followed by widening where permitted, alternative pass counts, placement gaps and congestion settings. Allocate additional routing time to competitive candidates under a fixed budget. Keep the thin-then-widen strategy in the comparison. On one large board, starting with wide tracks left 50 connections open while later widening introduced no new faults.

### 4.4 Select a diverse shortlist

Within each saved batch, group candidates by placement strategy. For the 111 groups containing at least four candidates, compare the lowest quick-routing score with the ordering by rough score.

| Rough-router selection | Groups containing the quick-routing winner |
| --- | ---: |
| First candidate | 38 / 111 (34%) |
| First three candidates | 89 / 111 (80%) |

The rough router is useful for screening, but relying on its first pick loses many promising candidates. The [current shortlist](../scripts/rough.ts) already reserves some places for low placement costs. Test a broader mix and remove near-duplicate layouts before spending routing time.

| Proposed selection criterion | Slots in a 12-candidate shortlist |
| --- | ---: |
| Best rough routing scores | 5 |
| Lowest placement costs | 2 |
| Lowest congestion | 2 |
| Best critical-net geometry | 1 |
| Most geometrically different | 2 |

These allocations are a hypothesis. Compare them against the existing shortlist using matched seeds, equal compute budgets and full-routing outcomes. Include a fully routed sample of discarded candidates to estimate missed winners.

### 4.5 Adapt schematic grouping to local conditions

The [grouping experiments](results.md#schematic-grouping) measured average supply-capacitor distance to the associated chip in placement-only runs.

| Board | Centre, off | Centre, 0.5 | Centre, 1.0 | Centre, human | Pad, off | Pad, 0.55 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| WiFi digital | 5.3 mm | 4.0 mm | 2.9 mm | 1.8 mm | 11.02 mm | 1.00 mm |
| WiFi analog | 5.5 mm | 3.0 mm | 2.4 mm | 1.9 mm | 7.85 mm | 2.36 mm |
| High-voltage detector | 21.0 mm | 9.3 mm | 7.9 mm | 3.2 mm | 26.94 mm | 17.30 mm |

Pad columns are the medians of each placement's average capacitor-to-supply-pin distance over 12 paired seeds. These runs used component roles and a zero courtyard gap.

Closer placement did not consistently improve routing. In one paired run, grouping at 0.5 improved analog from 705 to 632 but worsened digital from 1428 to 1953.

Use strong grouping for clear electrical dependencies, moderate grouping for ordinary schematic blocks and weak grouping for loose associations. Reduce soft grouping pressure in crowded neighborhoods. Measure associated pad distances alongside component-center distances.

## 5. Optimization and workflow · P2

### 5.1 Support multiple objectives

| Profile | Primary objective |
| --- | --- |
| Balanced | Overall routing quality |
| Compact | Minimum viable board area |
| Low-cost | Fewer vias and simpler manufacturing |
| Signal-sensitive | Critical-net geometry |
| Mechanical | Connector, enclosure and alignment requirements |
| Preserve | Improve an existing design with minimal movement |

Enforce the same hard constraints in every profile. Optionally return several distinct solutions with their trade-offs so the designer can choose.

### 5.2 Improve routing-driven local repair

[The improvement search](../scripts/improve.ts) already uses routing hotspots. Track repeated failures by component, identify obstructed routing corridors and move neighboring components together. Temporarily lock successful groups, retain geometrically diverse candidates and record which repair strategies resolve each fault type. Prioritize targeted repairs over generic polishing.

### 5.3 Improve board shrinking

Extend [board shrinking](../scripts/shrink.ts) with fixed aspect ratios, independently movable edges, preserved mounting-hole coordinates, minimum enclosure dimensions and connector spacing. Identify the regions limiting shrinkage. Repeat searches near the size limit and report both the smallest successful board and a size with a measured repeatable success rate.

### 5.4 Turn the browser demo into an interactive placement editor

Build on the [browser UI](../src/ui/main.ts) to support a workflow where the designer defines physical requirements and optimizes the remaining placement.

- Drag and lock components, assign board edges and draw keepouts.
- Create functional groups and optimize a selected subset of components.
- Display violations on the board, show congestion heatmaps and highlight critical nets.
- Compare layouts side by side, undo and redo edits, and save or reload project constraints.

## 6. Benchmarking and experiment management

Start this work early to make the other changes measurable. Historical runs were scattered across temporary directories, and some experiments retained screening data with empty final results. Record whether a run was screening-only, completed, interrupted or failed.

### Proposed run structure

```text
runs/
  2026-12-16-analog-001/
    manifest.json
    settings.json
    constraints.json
    placements.json
    screened.json
    results.json
    metrics.json
    report.html
    best/
      board.kicad_pcb
      board.kicad_pro
      board.kicad_dru
      drc.json
      preview.png
```

Record the Git commit, input hashes, seeds, tool versions, routing parameters and execution times. Support resuming interrupted runs and caching identical placements and routing configurations. Include project rules, constraints and tool versions in cache keys.

| Metric | What it measures |
| --- | --- |
| Legal placement rate | Placement reliability |
| Fault-free full-routing rate | Practical routing success |
| Time to first fault-free board | User waiting time |
| Best and median routing score | Quality and consistency |
| Critical-net quality | Electrical placement priorities |
| Capacitor proximity | Functional placement |
| Constraint violations | Design correctness |
| Rough-router shortlist recall | Screening effectiveness |
| Board utilization | Compactness |
| Improvement per CPU-minute | Optimization efficiency |

Follow the [development guide](development.md#measuring-a-change). Compare the same seeds on several boards with equal compute budgets and full routing. Confirm each feature was active, inspect the board visually and keep private artifacts out of public fixtures.

## 7. Work to defer

| Idea | Reason |
| --- | --- |
| More random polishing | Three-nudge polishing showed no gain in five paired runs |
| More aggressive spring feedback | Matched-compute experiments were mixed and rough-score gains did not reliably transfer |
| Complete engine rewrite in Rust | Correctness currently offers a clearer benefit. Improve the existing Rust rough router's predictive accuracy first |
| Machine-learning placement | Too little validated training and benchmark data |
| Fully automatic two-sided placement | Additional mechanical and manufacturing complexity |
| More random attempts alone | Systematic constraint failures need targeted changes |

## 8. Recommended roadmap

### Phase 1 — Correctness and trustworthy results

Implement fault-first ranking, correct ground detection, preserve copper zones, introduce KiCad preflight, save complete DRC reports and standardize run manifests and metrics.

**Exit criteria.** A faulty candidate never outranks an available fault-free candidate under the same constraints. Missing expected pours and lost design constraints are detected and reported.

### Phase 2 — Practical PCB placement

Add project constraints, preserve mechanical features, improve antenna and connector handling, introduce component-aware grouping and extend dense-board legalization.

**Exit criteria.** Automated regression tests cover antenna keepouts, mounting holes, connector relationships and grouping. Report the legal placement rate on the previously failing full board.

### Phase 3 — Routing efficiency and quality

Implement diverse shortlists, adaptive routing, targeted local repair, optimization profiles and repeatable shrinking measurements.

**Exit criteria.** Demonstrate higher fault-free routing rates and lower time to the first acceptable layout under identical compute budgets.

### Phase 4 — Interactive design workflow

Add interactive constraints, visual violation reports, side-by-side comparison and partial-board optimization. Explore two-sided placement separately once the constraint model can represent it.

## 9. Verification and limitations

| Check | Result |
| --- | --- |
| TypeScript tests | 62 passed |
| TypeScript type checking | Passed |
| Rust tests | 6 passed |
| KiCad Python tests | 19 passed, 18 skipped |
| Fresh placement benchmarks | 30 runs across three boards, two starts and five seeds |
| Historical quick-routing results analyzed | 794 candidates across 25 batches |

The fresh [placement benchmark](../scripts/bench.ts) illustrates why band length alone is insufficient. E-paper reached 313 mm versus 374 mm for the human layout, yet the separate published full-routing comparison scored Rubberband 38% worse. The two measurements cover different runs and do not establish the routed score of that specific 313 mm placement.

Freerouting was not configured for the review session, so no fresh end-to-end routing comparison was performed. Routing conclusions rely on the published measurements and historical experiments. The [development guide](development.md#checks) lists the commands and optional external fixtures. The review made no implementation changes.

## 10. Next release recommendation

1. Make fault-free candidates win and validate final outputs.
2. Preserve copper zones, ground nets and electrical rules.
3. Introduce declarative mechanical and electrical constraints.
4. Add component-aware placement and improve dense-board legalization.
5. Adapt routing strategies and diversify candidate selection.

Judge the release by how often it produces a connected board that respects the designer's constraints, how long that takes and how much manual correction remains.
