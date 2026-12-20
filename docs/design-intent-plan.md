# Implementation plan for AI-assisted schematic preparation

**Status** — Steps 1 to 8 are built and opt-in. See the [guide](guide.md#analyze-and-review-design-intent) for how to use them and the [results](results.md#design-intent) for what they gain. Not built or not tried yet:

- Reading datasheets, the last part of step 3.
- A model that beats the circuit rules. A local Qwen [found some pins they miss and added wrong ones](results.md#suggested-capacitor-owners).
- The coarse-to-fine initializer in step 5. It depended on group moves helping, and they [did not](results.md#moving-groups).
- Steering the router for pairs, impedance and net spacing. Only widths and isolation guide it. The rest is checked on the finished board.

Rubberband should learn what the circuit does before it starts moving parts. Read the schematic and PCB together, ask a model to explain ambiguous relationships, let the designer correct the result, then give placement, routing and scoring the same reviewed description of the design. A saved description must work offline for every seed and every subsequent run.

**First milestone** — On a small board with two identical chips sharing a supply, identify which supply pad each capacitor serves. Let the designer correct one assignment, place the board using those assignments, and report the distances to those exact pads before and after placement. Demonstrate the entire path with a recorded model response and with no model at all.

### Plan at a glance

| Work | Deliverable |
| --- | --- |
| [Workflow](#workflow-and-file-ownership) and [data contract](#data-contract) | Reviewable claims tied to the exact schematic and board |
| [1. Baseline](#1-establish-a-trustworthy-baseline) | Reliable candidate metrics and reference fixtures |
| [2. Extraction and compilation](#2-export-the-graph-and-compile-reviewed-intent-without-ai) | Hand-authored intent works end to end |
| [3. AI analysis and review](#3-add-analysis-review-and-revision-handling) | Evidence, questions and persistent designer decisions |
| [4. Scoring](#4-measure-intent-and-close-the-first-loop) | Explainable measurements and an experimental ranking profile |
| [5. Flexible groups](#5-give-functional-groups-coordinated-flexible-movement) | Coordinated moves, local settling and a conditional hierarchical pass |
| [6. Electrical rules](#6-compile-electrical-requirements-into-routing-and-checks) | Power, width, differential pair, impedance and isolation checks |
| [7. Mechanical access](#7-model-real-mechanical-access) | Card, cable and tool clearance checks |
| [8. Integration](#8-integrate-every-workflow-and-make-results-reproducible) and [rollout](#benchmark-and-rollout) | Reproducible runs, comparisons and release criteria |

## What exists today

| Starting point | Reuse | Gap to close |
| --- | --- | --- |
| [KiCad export](../kicad/export.py) and [schematic reader](../kicad/schematic.py) | Footprint UUIDs, hierarchical symbol matching, wire groups, ownership hints and repeated sheets | Export the evidence behind each match, pin functions and connections across sheets. Preserve unresolved matches. |
| [Roles](../src/engine/roles.ts), [nets](../src/engine/nets.ts) and [connectors](../kicad/connectors.py) | Decoupling, oscillators, switching stages, critical nets and connector openings including card sockets | Distinguish facts from guesses. Avoid relying on initial PCB proximity when the design has never been placed. |
| [Board preparation](../src/engine/board.ts) and [constraints](../src/engine/constraints.ts) | Common compilation path, hard checks, soft wishes, role overrides and locks | Accept reviewed relationships without broadening a UUID into a reference pattern or changing the designer's file. |
| [Grouping](../src/engine/grouping.ts), [repeated blocks](../src/engine/blocks.ts) and [repair](../scripts/repair.ts) | Slack around sheet centers, local placement of a copy, rigid movement of selected parts | Share group membership across search and repair. Move a group and let its members rearrange. |
| [Routing](../kicad/route.py), [widening](../kicad/widen.py) and [ranking](../scripts/ranking.ts) | Route from scratch, refill pours, measure copper, check faults first | Verify each requested property separately. A net weight cannot establish pair coupling, track width or impedance. |

## Workflow and file ownership

Keep the source schematic, board, project rules and designer's `.rubberband.json` read-only. Make preparation explicit. Opening a board or starting a placement must never trigger a model call.

| Proposed artifact | Written by | Contents |
| --- | --- | --- |
| `board.json` | Existing exporter | Ordinary placement input. Keep the existing format usable without preparation. |
| `circuit.json` | Extended exporter | Versioned facts, stable identities, source hashes, connectivity, physical geometry and extraction diagnostics. |
| `intent.proposed.json` | Analyzer | Candidate claims, evidence, alternatives, conflicts and questions. Safe to regenerate. |
| `myboard.intent.json` | Review command or editor | Accepted rules, edits, rejections, unresolved decisions and their evidence. Store this alongside the project. |
| `intent.compiled.json` | Deterministic compiler | Resolved IDs, applicable checks, placement preferences, routing requests, diagnostics and hashes for one run. Rebuild from reviewed input. |
| `intent-report.json` | Evaluator | Measurements for the reference and candidates, missed targets, unsupported checks and reasons. Include a summary in the existing HTML report. |

Proposed PowerShell workflow after the first complete integration, using KiCad's Python as in the [development guide](development.md#checks) and a local provider for this example.

```powershell
$py = 'C:\Program Files\KiCad\10.0\bin\python.exe'
& $py kicad/export.py "Demo" board.json demo.kicad_pcb --schematic demo.kicad_sch --circuit circuit.json
node scripts/intent.ts analyze circuit.json --provider local --out intent.proposed.json
node scripts/intent.ts review intent.proposed.json --out demo.intent.json
node scripts/intent.ts check board.json circuit.json demo.intent.json
node scripts/route-score.ts board.json demo.kicad_pcb run --intent demo.intent.json --circuit circuit.json
```

Support `--provider none` for deterministic suggestions and `--provider replay` with a fixture for tests. The compiler must also accept a hand-authored intent file. Without `--intent`, existing commands, seeds, default grouping and file discovery keep their current behavior.

## Data contract

### Facts and identity

- Match PCB footprints by UUID and schematic symbols by full instance path. Record unit numbers, repeated instances, on-board status, symbol library ID, value, manufacturer part number when available, footprint, side, locks and local geometry. Use references for display. Flag ambiguous matches instead of guessing by reference.
- Identify a terminal by footprint UUID, pad number and exact board net. Disambiguate repeated pad numbers with a pad UUID where available or an explicitly validated set of equivalent pads. Resolve array indices only when compiling for a specific export. A pad reorder must never change an assignment.
- Use PCB pad connectivity as the routing graph. Preserve schematic labels, sheet ports, electrical pin types, names, drawn positions and wire membership as evidence. Report schematic/PCB disagreements. Keep the distinct nets on either side of a series component, even when they belong to one signal path.
- Record board rules, effective net classes, available layer information, board outline, cutouts, fixed parts, existing keepouts and connector opening vectors. Accept a separate fabrication profile for missing stackup, copper and manufacturing data. State which fields could be read and which remain unknown.
- Hash the board, root and included schematic files, project and custom rules, explicit constraints and optional fabrication profile. Use canonical ordering and consistent units. A change to a dependency invalidates its derived claims. Start with whole-document invalidation and add selective reuse once tested.

### Reviewed claims

Define a versioned, discriminated union in a proposed `src/engine/intent.ts`. Publish a JSON Schema for model responses and file authors. Check both the schema and the meaning of the values. Use mm, degrees, A, V, ohms and ps with explicit field names. Missing data stays unknown.

Example excerpt of a reviewed ownership claim, using illustrative identifiers. The two endpoints must resolve to the stated net.

```json
{
  "id": "decoupling-c7-u2",
  "kind": "decoupling",
  "capacitor": { "partId": "fp-c7", "pad": "1" },
  "target": { "partId": "fp-u2", "pad": "14" },
  "net": "+3V3",
  "decision": "accepted",
  "priority": "strong",
  "evidence": [
    { "source": "schematic", "instance": "/channel-b", "wire": "w17" },
    { "source": "designer", "reason": "Confirmed U2 supply pin 14" }
  ]
}
```

Every claim carries an ID, kind, subject, evidence and decision. Keep model confidence separate from engineering priority. Track revisions by subject and relationship so regeneration preserves corrections and rejections. Include the input digest and schema version in the document envelope.

| Claim | Required meaning |
| --- | --- |
| Functional group | Members, optional anchor and parent, role, preferred cohesion, permitted deformation and external terminals. Keep one primary movement group per part at each level. |
| Relationship | Endpoints, purpose, priority, optional target and tolerance. Allow cross-group links such as a protection device near a connector. |
| Net and power path | Exact nets, source and loads where known, domain, purpose, expected current by branch, width requirements and evidence. A shared supply can have different trunk and branch requirements. |
| Interface | Ordered endpoint paths, polarity, intermediate parts, pair or bus membership, and any supported impedance, skew, layer and return-path requirements. |
| Mechanical access | Opening direction, allowed edges, offset and clearance envelope in footprint coordinates. Include the source of dimensions. |
| Open question | Missing input, affected rules, suggested evidence and what can proceed without it. |

### Precedence and verification

1. Keep KiCad locks, project rules and explicit designer constraints in force. Report contradictory hard requirements with their sources and affected objects. Stop the affected run before search.
2. Apply reviewed decisions to the remaining choices. A rejected inference must stay rejected on reanalysis. Preserve explicit role overrides, including `none`.
3. Use existing heuristics only where no decision covers the same relationship. Deduplicate equivalent springs and wishes. Proposals have no effect until accepted. Promotion to a hard requirement requires an explicit designer decision and a working verifier.
4. Keep review state separate from enforcement. For each accepted rule, report whether the current toolchain can guide placement, guide routing and independently check the result. Record the final check as passed, failed, unknown or unsupported, with a reason.
5. Keep route fault status and intent verification status separate. An unchecked required property prevents an overall verified result. An optional unsupported preference stays visible. Exploratory runs may produce candidates with unresolved questions and must label them accordingly.

## Delivery sequence

Each numbered step should be independently testable. Steps 1–4 deliver the first useful workflow. Steps 5–7 can proceed independently once the contract and evaluator are stable.

### 1. Establish a trustworthy baseline

- In [run metrics](../scripts/runs.ts), separate generated candidates from the human and comparison boards when counting routing success, elapsed time to first success and median scores. Report reference results separately. Count failed attempts and timeouts explicitly. If only the reference is clean, the generated success rate is zero and its time to first success is absent.
- Share one resolved capacitor-to-pin list between [role detection](../src/engine/roles.ts), placement and reporting. Prefer an explicit target pad over the nearest same-net pad. Record the number of eligible, assigned and unresolved capacitors alongside mean, median, 95th percentile, maximum and the offending pair.
- Resolve two [preserve profile](../scripts/profiles.ts) policy choices in separate changes. Recommend accepting a better fault rank before comparing numeric cost, and using the same rotation-aware displacement for search and final selection. Keep translation in mm visible separately. Update the guide and test both changes against the current behavior.
- Add small, redistributable schematic and PCB fixtures with independently annotated expected relationships. The three bundled JSON boards lack schematic hints. Keep them as compatibility and placement benchmarks.

**Exit test** — A synthetic run with a clean reference and a single open generated board cannot claim a generated success. Two same-net pins at different distances prove that the report measures the chosen pin. Reproduce the baseline before enabling new scoring.

### 2. Export the graph and compile reviewed intent without AI

- Extend [schematic.py](../kicad/schematic.py) and [export.py](../kicad/export.py) with optional circuit output. Reuse instance matching and extract connector pins even where the current proximity heuristic excludes connectors. Enumerate all populated pad nets as well as nets without pads.
- Add proposed modules `intent-schema.ts` and `compile-intent.ts` beside the engine constraints. Reject unknown versions, missing IDs, incompatible nets, invalid polarity, cyclic group parents, non-finite numbers and impossible dimensions. Emit diagnostics with claim IDs and source locations.
- Add `intent.ts check` to the scripts. Integrate through [loadBoard](../scripts/board.ts) and [prepareBoard](../src/engine/board.ts). Compile accepted owners into exact pad links and accepted group wishes into the existing soft cost path. Keep hard rules and user-authored soft wishes intact.
- Use an explicit switch for intent-driven grouping. Today [Sim](../src/engine/sim.ts) enables grouping by default when role links or role wishes exist. A sheet-only case must show whether its forces were actually active. Record fallback attempts when [placement](../scripts/place-worker.ts) relaxes automatic grouping.

**Exit test** — A hand-authored assignment survives reorder, repeated sheets and duplicate references. Changing the target net produces a diagnostic. The same seed without intent reproduces the existing poses. A sheet-only fixture demonstrates measurable movement when enabled.

### 3. Add analysis, review and revision handling

- Build deterministic candidates from connectivity, existing roles, repeated sheets, pin types, net names and connector geometry. Run the model on structured neighborhoods with external terminals and a shared power/interface summary. Reconcile overlapping proposals in a board-wide pass. A sheet is evidence for membership, never an automatic rigid block.
- Start with a provider interface for deterministic analysis, recorded responses and one configurable local model. Add hosted models as an explicit opt-in. Keep credentials outside artifacts. Show which data would leave the machine. Treat schematic notes, model output and datasheet text as untrusted input. The model returns bounded structured data and has no file-writing or command execution privileges.
- Require evidence for proposed relationships. Validate references against an allowlist from the graph. Limit response size and retries. On invalid output or timeout, retain valid deterministic suggestions, identify unresolved regions and leave the reviewed file untouched.
- Add a terminal review flow to accept, edit, reject or defer individual suggestions and review related items together. Ask about requirements the files cannot establish, such as load current, enclosure openings and stackup. Show the consequence of skipping each question. Save decisions atomically and show a diff on subsequent runs.
- Later add the same workflow to the [editor](../src/ui/main.ts). Highlight group members, supply pads, signal paths and insertion corridors. Let users import proposals and export reviewed decisions locally. Keep the browser free of provider credentials.
- For datasheet input, start with designer-supplied documents. Match exact part and package, record revision, page and relevant condition, then present the extracted rule for review. A typical application diagram alone cannot establish actual board loads.

**Exit test** — Replay a response with one correct group, an invented pad and a conflicting edge. Keep the valid item available, explain both errors, and preserve an earlier correction across reanalysis. Disconnect the provider and reproduce the same placement from reviewed input.

### 4. Measure intent and close the first loop

Add a shared evaluator for the editor, placement workers, shortlist reports and final routes. Begin with observation. Keep new terms out of default ranking until paired benchmarks justify their use.

| Objective | Placement estimate | Routed check or limitation |
| --- | --- | --- |
| Decoupling | Exact supply pad distance and worst offenders | Measure a connected path when available. Report missing return-path information separately. |
| Switching stage | Distances along specified local connections | Measure switching-net copper extent and vias. A closed-loop estimate requires an identified return path. |
| Pair or bus | Escape direction, endpoint ordering and estimated imbalance | Check both complete paths, skew, spacing, coupled length and layer changes where supported. |
| Mechanical access | Test rotated access envelopes against parts, outline and keepouts | Repeat on the saved board. A 2D check leaves height and enclosure fit unresolved. |
| Organization | Group spread, row deviations and relative positions of repeated copies | Report deviations separately from electrical measurements. |

Continue to order failed routes, hard faults, new violations and missing connections using [compareFaults](../scripts/ranking.ts). Compare design quality among candidates with equal faults. For an upper-bound preference with measured value `m`, target `t` and positive tolerance `s`, try `max(0, (m - t) / s)^2`. Normalize within a family and show both worst and average penalties. A missing measurement cannot earn a perfect score. Use identical eligible relationships for every candidate and the reference.

Add an experimental profile in [profiles.ts](../scripts/profiles.ts). Compare target misses and worst normalized deviations before route cost. Show how the winner changes under the existing balanced profile. Test shortlist recall by full-routing a sample of discarded placements using the [existing comparison workflow](guide.md). Keep the simulation cost cheap enough to evaluate frequently.

**Exit test** — Two layouts with equal connectivity and similar copper cost differ on a reviewed pin assignment. The report explains the difference, the experimental profile prefers the better assignment, and a new hard fault still loses. The designer can change the owner and see the evaluation update without calling a model.

### 5. Give functional groups coordinated, flexible movement

Start with a new move in the existing solver. Measure whether it helps before building a separate coarse placement pass.

1. **Compile a movement hierarchy.** Begin with explicit groups, reviewed roles and repeated sheet instances. For unassigned parts, propose clusters from sparse signal connectivity and schematic proximity. Downweight shared rails and ground while preserving explicit supply-pin links. Leave uncertain parts loose. Represent a locked group as one indivisible member. Keep cross-group relationships as ordinary links.
2. **Try a coordinated move.** In [Sim](../src/engine/sim.ts), select a group and propose translation or an allowed rotation about its anchor. For a pinned anchor, move only eligible members. Project edge-bound parts onto allowed rails or reject the proposal. Include all affected nets, pad links, wishes, congestion cells and hard constraints in the evaluation. Restore every modified position and cache on rejection.
3. **Let the group change shape.** Propose smaller offsets along a crowded axis, spread members across a free axis, or release peripheral parts for a short local settle. Only change poses. Never scale footprint bodies, pads or copper. Use slack around preferred distances so a row can bend around a cutout or stretch to leave a routing channel. Keep strong electrical links active as weaker sheet preferences relax.
4. **Check actual geometry.** Use group bounds for fast rejection of obviously impossible moves. Check final legality on individual footprints, through-holes, keepouts and access corridors. Empty space inside a group can hold unrelated parts. Test rollback by comparing incremental cost with a full recomputation.
5. **Share the move with repair.** Extend the current rigid group strategy in [repair.ts](../scripts/repair.ts) with a flexible alternative. Allow a small neighborhood around the failing endpoint to settle. Compare its result against the same parent and record which fault was cleared or displaced.

If coordinated moves improve results, add an optional coarse-to-fine initializer for larger boards. Generate a bounded set of compact, wide and tall local layouts per group, including different orientations of interface pins. Use temporary endpoints for nets leaving the group, directed toward fixed connectors or estimated neighboring group positions. Preserve original net identities and pad counts so slicing a large rail cannot turn it into a signal that pulls everything together.

Place group outlines globally using external links, estimated routing demand and fixed obstacles. Recompute temporary endpoints, expand to component poses and run the ordinary solver. Reuse [block placement](../src/engine/blocks.ts) for truly identical channels. Retain an ungrouped search variant for misleading hierarchies. Route the whole board after expansion. [KiCad preparation](../kicad/route.py) currently removes existing tracks, so retaining locally routed copper would require a separate workflow.

**Exit test** — A fixture forces one group around a fixed obstruction while another needs a channel between its members. Preserve anchor location, edge access, locked offsets and specified pad ownership. Show a legal flexible solution where rigid placement cannot fit, and compare full routes against flat placement on real boards.

### 6. Compile electrical requirements into routing and checks

Implement each capability independently. Accepting an interface classification should immediately make the path visible, even when its electrical checks are still unavailable.

| Work package | Inputs and implementation | Acceptance fixture |
| --- | --- | --- |
| Power and ground | Review power domains, sources, loads and returns. Keep distinct ground domains separate. Use classifications to avoid global attraction and to report connectivity and pour coverage per domain. | Two isolated grounds and a shared rail with local bypass capacitors. No accidental merging or incorrect owner. |
| Minimum track width | Distinguish project defaults, preferred width and mandatory minimum. Require explicit design values or a reviewed calculation with current, copper, layer and thermal assumptions. Carry validated rules through [router preparation](../kicad/router_rules.py) and [widening](../kicad/widen.py). Inspect every final segment and identify narrow sections by position and length. | A narrow escape survives widening. A hard minimum fails unless an explicit, scoped exception applies. A preferred width reports partial coverage. |
| Differential paths | Trace both polarities through approved intermediate parts. Preserve segment identities, branch points and endpoints. Measure routed path length, spacing distribution, uncoupled sections, layer changes and skew. Flag ambiguous branches. Evaluate router support with a fixture before promising coupled routing. | A pair through series resistors with one polarity swapped, one open path and one excessive detour in separate cases. |
| Impedance and matching | Store target, tolerance, single-ended or differential mode, reference plane and permitted layers. Import fabricator geometry or integrate a validated solver using the selected stackup. Compare routed geometry with the approved width and gap by layer. Record length or delay budgets separately. | With no stackup, geometry stays unresolved. With a supplied geometry table, detect the wrong gap or layer even if total lengths match. |
| Sensitive nets and isolation | Compile reviewed spacing and avoidance requirements using existing [isolation rules](constraints.md#hard-rules) where semantics agree. Check filled copper and reference exceptions. Preserve unknown safety requirements as outstanding questions. | A sensitive feedback path passes near a switching node. A separate case fails only after refilling a pour. |

Add these measurements after zone fill and widening in [route.py](../kicad/route.py). Keep estimation, measured geometry and electrical verification distinct in the report. A matching cross-section alone cannot establish end-to-end signal integrity. If a backend cannot construct a requested geometry, report that limitation and evaluate the finished result wherever a checker exists.

Reviewed power widths now guide Freerouting and widening. The routed check measures every final segment and applies the reviewed escape limits.

**Exit test** — An ordinary routing success can still fail a reviewed mandatory width. A missing impedance input never yields a pass. A differentially classified pair receives no credit for matching when either endpoint is disconnected.

### 7. Model real mechanical access

Extend [connector geometry](../kicad/connectors.py) and [edge rails](../src/engine/rails.ts) with local polygons for insertion, removal, cable clearance, tool access and actuator travel. Start with a side-entry microSD socket, a USB connector and a terminal block. Distinguish top-entry from edge-entry parts and externally accessible from internal connectors.

Transform envelopes with the part pose, test the portion inside the board against obstructions and allow the intended opening to extend beyond the outline. Reevaluate when the board shrinks. Add matching checks to [KiCad constraints](../kicad/constraints.py) and show the obstructing part in the editor. Use explicit enclosure geometry for edge restrictions. Defer height-dependent checks until part and enclosure heights are available.

**Exit test** — A correctly oriented card socket with a blocked insertion path fails. Turning the socket turns its access region. An unrelated top-entry socket can remain away from the edge.

### 8. Integrate every workflow and make results reproducible

- Thread the reviewed input through [place](../scripts/place.ts), [route-score](../scripts/route-score.ts), [improve](../scripts/improve.ts), [shrink](../scripts/shrink.ts) and [blocks](../scripts/blocks.ts). For each transformed board, remap by UUID and repeat validation. Reject unsupported combinations explicitly until implemented.
- Pass the same effective rules to placement, preflight, route generation and final checking. For rules expressible in the existing constraints language, generate one merged file in the run directory and pass it explicitly. For UUID-only or new checks, add a separate typed input to the Python tools. Never convert ambiguous identifiers to reference globs.
- Include input digests, schema and compiler versions, resolved decisions, active features, model and prompt revisions, fabrication profile and solver versions in [run manifests](../scripts/runs.ts). Keep provider secrets and private document contents out of reports. Preserve the reviewed snapshot or a local reproducible reference.
- Extend [cache keys](../scripts/routing.ts) and resume validation. Invalidate placement or routing when its effective inputs change. If only reporting weights change, rescore cached raw measurements when sufficient. Reject incompatible resumes and never reuse a prior verification after its inputs change.
- Report the effective settings per attempt, including disabled groups, relaxed heuristics, fallback variants and unsupported checks. Keep a direct link from each reported failure to its claim and affected parts or copper.

**Exit test** — A resumed run and a warm-cache replay use the same reviewed snapshot and select the same winner from identical route results. Editing a width target forces the relevant routing and checking work to run again.

## Benchmark and rollout

Use the [development checks](development.md#checks) and [measurement guidance](development.md#measuring-a-change). Add deterministic tests to the ordinary suites. Make live provider evaluation and full routing separate, explicitly configured jobs. Report skipped checks and unavailable tools.

| Test set | Cases | What to measure |
| --- | --- | --- |
| Extraction and review | Repeated sheets, duplicate references, multi-unit symbols, conflicting labels, malformed responses, renamed nets and stale approvals | Exact endpoint resolution, rejection reasons, retained edits and absence of silent reassignment |
| Interpretation | Hand-labeled regulator, USB, oscillator, sensors and repeated channels. Include unfamiliar part names and misleading sheet boundaries. | Per-role precision and recall, exact owner-pin accuracy, pair polarity, pairwise group membership, abstentions and designer edits |
| Placement | Human, scrambled and unplaced starts, narrow channels, cutouts, locked groups and crowded boards | Legal rate, group move acceptance, fallback frequency, worst target miss, runtime and memory |
| Routing | The same placements with reference and generated candidates separated | Clean full-route rate, elapsed time to first clean generated candidate, opens, new violations, missed engineering targets, vias and track length |
| Scale | Generated 50, 200 and 500 component boards with repeated and irregular groups | Preparation cost, solver time, peak memory and fraction reaching full routing within budget |

Split evaluation by project family so copies of a repeated channel cannot appear in both development and holdout data. Keep a human-reviewed annotation set independent of model output. Compare deterministic suggestions, model proposals and reviewed intent separately. This reveals whether gains come from the model or from designer corrections.

For the first placement experiment, compare the current solver, reviewed links alone, reviewed links plus flexible moves, and the optional hierarchical initializer. Start with the same 16 seeds per board and variant, matching starts, gap settings, routing limits and worker counts. Also compare equal wall-clock budgets. Repeat finalist routes to estimate router variability. Report per-board distributions and failures alongside winners. Publish only redistributable inputs and aggregate private-board measurements in [results](results.md).

**Release decisions**

- Keep the feature opt-in until the no-intent path passes existing tests, reviewed input is reproducible offline and every mandatory rule receives an explicit verification result.
- Require zero silent hard-rule losses, false passes on negative fixtures or unresolved identity substitutions. Keep a regression test for every discovered failure.
- Enable a new scoring or placement default only after paired full routes show repeatable gains in the intended measurements without a material loss of clean boards or time to first success. Set acceptable trade-offs before the comparison. If results vary by board type, retain named variants and document when each helps.
- Defer general reuse of routed copper in deformable groups, automatic impedance synthesis without fabrication data and full 3D access checks. Revisit each when a representative fixture, a suitable backend and an independent check exist.
