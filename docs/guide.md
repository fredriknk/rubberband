# Guide

- [Setup](#setup)
- [Placement editor](#placement-editor)
- [Find the best layout](#find-the-best-layout)
- [Polish a layout](#polish-a-layout)
- [Make the board smaller](#make-the-board-smaller)
- [Use the schematic](#use-the-schematic)
- [Repeated sheets](#repeated-sheets)
- [Power tracks](#power-tracks)
- [Critical nets](#critical-nets)
- [Copper areas and checks](#copper-areas-and-checks)
- [Connectors, holes and antennas](#connectors-holes-and-antennas)
- [Placement settings](#placement-settings)
- [Draw a board](#draw-a-board)

## Setup

| Tool | Needed for | How Rubberband finds it |
| --- | --- | --- |
| Node.js 24 | Everything | On your path |
| KiCad 10 | Reading, writing and checking boards | `KICAD_PYTHON`, or `C:/Program Files/KiCad/10.0/bin/python.exe` |
| [Freerouting](https://github.com/freerouting/freerouting/releases) (tested with 2.6) | Routing and scoring | `FREEROUTING`, the path to `freerouting-cli` |
| Rust | Optional. Ranks placements quickly, so more can be tried | `RUBBERBAND_ROUTER`, or the build in `router/target/release` |

```powershell
npm install
$env:FREEROUTING = 'C:\path\to\freerouting-cli.exe'
cargo build --release --manifest-path router/Cargo.toml   # optional
```

Freerouting is a separate GPL-3.0 program. It normally sends usage statistics to its makers, including its command line with your file paths. Rubberband always switches that off. If you run Freerouting yourself, switch it off there too.

The examples below use `$py` for KiCad's Python:

```powershell
$py = 'C:\Program Files\KiCad\10.0\bin\python.exe'
```

Everything starts with an export. The scripts take both the exported `board.json` and the original `.kicad_pcb`, and write their results to a folder you name.

```powershell
& $py kicad/export.py "My board" board.json my.kicad_pcb
```

## Placement editor

Build with `npm ci` and `npm run build`, then open `dist/index.html`. Choose a bundled board, open a JSON export from `kicad/export.py`, or drop the export on the editor. **Project files** loads and saves [constraints](constraints.md) and downloads poses for `kicad/apply.py`. The editor works locally.

- Click a footprint to select it, Shift-click to extend the selection, or drag a selection box. Use the arrow keys on the canvas to pick parts with the keyboard. Drag to move a part and watch the bands pull on nearby footprints. Press **R** or double-click to rotate and **P** to pin.
- **Fix original** restores the KiCad position and rotation and saves a `fixed` rule. **Pin here** holds the current placement for the session. The poses download includes that placement. **Locked group** uses the original relative arrangement. **Restore original** resets a selection and its locked groups.
- Assign edges or rotations, group or align a selection, and draw a keepout. Set its side and bounds in the inspector. Choose **Selection** or **Whole board** before optimizing. To move a locked group during selection optimization, select all its members.
- Click a finding to locate the associated footprints. Toggle congestion or critical nets on the board. **Compare** shows the original and current layout by default. Save snapshots to compare later with their captured constraints. Press **Ctrl+Z** to undo and **Ctrl+Shift+Z** or **Ctrl+Y** to redo.

## Find the best layout

`route-score.ts` places many layouts, routes them from scratch and ranks them next to your original placement.

```powershell
node scripts/route-score.ts board.json my.kicad_pcb scores --pin H --start random --screen --tries 60 `
  --variant even:gap=0.2 --variant halo:gap=0.15,halo=0.6
```

Open `scores/report.html` for the run status, metrics, route results and a preview. The winning placement is in `scores/best/board.kicad_pcb`, with its project, any custom rules, DRC and SVG. `placements.json` records every placement try, `screened.json` records quick routes and preflight rejects, and `results.json` records full routes. Leave out `scores` to create a new folder under `runs/<date>-<board>-NNN`.

The full-routing success rate, time to first fault-free route and median score describe generated layouts. The report summarizes the original and any comparison boards separately. Failed attempts include quick and full routes, including adaptive retries. Timeouts also count as failures.

For the winning placement, the report counts eligible, assigned and unresolved bypass capacitors. It measures the mean, median, 95th percentile and longest distance to the exact supply pins chosen during placement and names the pair with the longest distance.

| Option | Default | Meaning |
| --- | --- | --- |
| `--tries N` | 8 | Placements per variant |
| `--keep N` | 3 | Layouts per variant to route fully |
| `--screen` | off | Quick-route a shortlist first and fully route only the best of it |
| `--most N` | 12, or 40 without the rough router | Maximum quick routing attempts per variant. Preflight rejects are skipped and backfilled |
| `--shortlist rough\|diverse` | rough | Choose which placements go to screening |
| `--compare-shortlists N` | off | Fully route both shortlists and sample up to N other placements per variant |
| `--adaptive --route-minutes N` | off | Route every finalist with the ordinary settings, then try alternatives within N minutes |
| `--variant NAME:key=value,...` | three gaps | A named set of [placement settings](#placement-settings). Repeat it to compare sets |
| `--gaps 0,0.3,0.6` | `0,0.3,0.6` | The gaps to try when no variant is given |
| `--start NAME` | `human` | Where the parts start. `random` gives every try its own start, which crowded boards need |
| `--profile NAME` | `balanced` | Choose what to favor. Repeat it to compare profiles |
| `--alternatives N` | 3 with `--profile`, otherwise 1 | Maximum layouts to save, including `best/`. Use 1 to skip extra boards |
| `--pin H,J` | none | Hold parts whose reference starts with these letters |
| `--compare NAME=FILE` | none | Rank another layout alongside. Repeatable |
| `--reference FILE` | the input board | Board whose existing faults are excused |
| `--widths` | off | Widen [power tracks](#power-tracks) afterwards |
| `--critical`, `--weight`, `--no-critical` | on for `signal` | Enable, customize or disable [critical-net weighting](#critical-nets) |
| `--jobs N` | all threads but two | How much of the computer to use |

Use `--resume` with the same output folder, inputs and search options to continue an interrupted run. `--audit-rejects N` routes up to N preflight rejects as a check. If preflight rejects the entire shortlist and all its replacements, the candidates with the fewest faults get a route anyway.

### Optimization profiles

Pass `--profile compact --profile low-cost` to compare two objectives in one run. Profiles share identical placements and routes. Every ranking compares failed routes, hard faults, new violations and missing connections before applying its preference.

| Profile | Preference among routes with equal faults |
| --- | --- |
| `balanced` | Lowest score, with weighted critical-net score first when enabled |
| `compact` | Smallest upright rectangle around all part bodies, including fixed parts. Tries tighter gaps. The board outline stays the same. Use `scripts/shrink.ts` to resize it |
| `low-cost` | Fewer vias, then score, among routes within 10% of the shortest track length for those faults |
| `signal` | Weighted critical-net score, then plain score |
| `mechanical` | Fewer unmet connector, alignment and symmetry wishes, then smaller total shortfall in mm and lower score. Edge, opposite-edge and region rules remain hard constraints |
| `preserve` | Moves a part only when that shortens the connections enough. Connectors and parts that already overlap stay where they are. Accepts layouts with a better fault rank than the routed original, or a lower score at equal fault rank. Final selection favors the smallest mean displacement, then the smallest maximum displacement |

Explicit `--start`, `--gaps` and variant settings override profile defaults. Choose `--gaps` or `--variant` for a run. Use `--no-critical` to turn off signal weighting.

The first profile with an eligible result supplies `best/`. The report and terminal list up to `--alternatives N` distinct layouts from the profiles in the order requested. Extra boards must be fault-free and pass the same distance test as the shortlist. They appear in `alternative-2/` and subsequent folders beside `best/`. The table shows footprint translation in mm from the original positions. Displacement uses the same measure as the preserve search, adding body center travel to the arc a corner sweeps through the shortest turn. If the preserve profile finds no qualifying improvement, it supplies no layout.

### Compare shortlists

Use `--screen --shortlist diverse` to split a 12-place shortlist into five picks by rough score, two by placement cost, two by rough-router overlapping cells, one by weighted critical-net pad distance and two by geometry. The last two picks maximize the distance to the closest layout already picked. Shortlists of other sizes use the same proportions. When estimates have no overlap count or there are no weighted critical nets, the rough ranking fills the extra places. Critical-net detection uses the same rules as `--critical` and only affects the shortlist unless you ask for critical-net scoring.

Both strategies remove near-duplicate placements within each variant, keeping the rough router's higher-ranked placement first. Distance is the largest difference across all footprints. For each footprint it is the greater of its translation divided by the board diagonal and its shortest rotation divided by 900 degrees. A distance of 0.01 admits up to 1% of the diagonal and 9° of rotation as near-duplicates. Footprint IDs match across layouts and each footprint keeps its side. Equal-value parts still have separate IDs. `rough` keeps the familiar rough-score ranking and reserves about a sixth of its places for low-cost placements.

`--compare-shortlists 4` gives each strategy the same placements and up to `--most` full routes per variant. It routes each shared candidate once and samples up to four discarded layouts at evenly spaced rough ranks. Read `shortlist-comparison.json` for the best fault-first result per strategy and among the discarded sample. This mode measures shortlist quality directly with full routes. It skips quick screening and `--keep`.

Compare completed or partial runs with `node scripts/compare-runs.ts scores-a scores-b`. The CPU-minute metric uses allocated cores and elapsed job time. Estimated routing time saved uses the rejection count and median quick-route time.

### Adapt finalist routing

Use `--adaptive --route-minutes 20` to give full routing a 20-minute wall-clock budget. Placement, quick screening and output rendering happen outside that budget. Every finalist and comparison board gets an ordinary route first. Use `--timeout` and `--jobs` to control how many ordinary routes can fit. Each wave needs its full router timeout plus up to three minutes for KiCad checks and output. A smaller budget can require a shorter timeout. An interrupted run charges the time its active routing attempts used before it resumes.

The most competitive placements then try the opposite fanout setting and a different pass count. When the reference calls for wider nets, they also try routing with those widths from the start and routing at ordinary widths before widening. Each attempt is recorded with its settings, result, wall time and board in `results.json`. Successful cached attempts still participate in the same ranking. The winning artifacts come from the best attempt in fault-first order.

Every attempt refills pours and runs KiCad DRC with the same saved project rules and the same reference fault exclusions. Widened tracks are checked after widening. The score ranks connectivity, violations and route cost using the same rules in every mode. Width coverage is reported by the widening step and does not add a ranking bonus or penalty.

### Shared routing options

`route-score.ts`, `improve.ts`, `shrink.ts`, `blocks.ts` and `spring.ts` accept `--zones preserve|follow|rebuild|standardized`, repeatable `--ground-net NAME`, `--constraints FILE`, `--reference FILE`, `--rules FILE` and `--widths`. `shrink.ts` defaults to `--zones rebuild` because it changes the outline. Use `--fanout on|off|both`, `--threads N`, `--passes N`, `--timeout SECONDS` and `--fast-timeout SECONDS` to override routing limits.

`--cache DIR` reuses placed boards and successful routes across runs with matching inputs and settings. Each search uses a `best/board.kicad_pcb` output when it finds a winner.

Start with your original position only if you want something close to it. Use `--start random` for a fresh layout.

### Reading the score

The score is millimetres of track, plus 5 for each via, plus 200 for each missing connection or new rule violation. Failed routes rank last. Among routed layouts, fewer hard design faults come first, then fewer new rule violations, then fewer missing connections. Ties go to the lower critical-net score when enabled, then to the lower score. Faults that the original board also has do not count toward new violations.

Your original is listed as `human`. Its placement is kept, but its tracks are removed and it goes through the same autorouter, so the comparison is fair. This also means its score says nothing about the tracks you drew yourself.

## Polish a layout

`improve.ts` starts from one layout, tracks which parts, nets and locations recur in routing faults, and reroutes local repairs. It looks along each missing connection for obstructing pads, through holes, bodies, pours and rule areas. It can move blockers aside, turn or bring connected parts closer, shift a nearby functional group together, or spread neighboring parts. Other parts stay fixed during the repair. The search favors strategies that have cleared faults in the current run and keeps trying the alternatives.

The best layout still comes from the fault-first ranking. The search keeps geometrically distinct layouts for the next round. `results.json` lists each strategy attempt, its target, and whether a comparable route showed the fault had cleared. Quick routes and full routes can give different answers, so the attempt also records which kind of route it used as evidence. When KiCad reports a track as an endpoint, the search estimates the associated pin from nearby pads on the same net.

```powershell
node scripts/improve.ts board.json my.kicad_pcb improved --from scores/even-seed7.json --pin H
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--from FILE` | none | Placement to start from |
| `--start NAME` | none | A start from `board.json` instead |
| `--rounds N` | 6 | Rounds of nudging |
| `--children N` | 10 | Changed layouts per round |
| `--beam N` | 2 | Layouts kept from one round to the next |
| `--set key=value,...` | none | [Placement settings](#placement-settings) |

`--pin`, `--widths`, `--reference`, `--critical`, `--weight` and `--jobs` work as above. Set `RUBBERBAND_IMPROVE_MINUTES` to limit the time.

## Make the board smaller

`shrink.ts` looks for a smaller outline that can be placed and routed within your constraints. It removes strips from the middle of the board, so corners, cutouts and pinned footprints keep their shape. Every accepted board must have zero unrouted connections and zero hard faults.

```powershell
node scripts/shrink.ts board.json my.kicad_pcb smaller --goal unrouted=0,violations=0,vias=30
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--goal` | `unrouted=0,violations=0` | Limits for new KiCad violations, vias and track length. Use `track` for length in mm |
| `--min-size WxH` | none | Minimum outline width and height in mm |
| `--axis x\|y\|both\|fixed-aspect` | `both` | `fixed-aspect` reduces width and height by the same fraction, to KiCad's nearest nanometre |
| `--edges left,top` | `right,bottom` | Only listed edges may move. If both edges on an axis may move, they share the reduction |
| `--step MM` | 0.5 | Size grid in mm. With fixed aspect, it applies to the longer dimension |
| `--min-gap MM` | 0.2 | Smallest gap between parts to try |
| `--min-connector-gap MM` | 0 | Minimum body-to-body space for connectors on the same straight edge and board side |
| `--move-mounting-holes` | off | Allow detected mounting-hole footprints to move during placement |
| `--tries N`, `--keep N` | 8, 2 | Placements, and full routes, per size |
| `--repeat N` | 0 | Run N independent seeds at the winning size and up to two neighboring sizes |

Parts beside a stationary edge keep their offset from that edge when pinned. With `--edges left,top`, for example, the right and bottom edges stay at their exact coordinates. The [constraints guide](constraints.md#resizing) describes how rule areas follow the new outline.

The search prints the closest rejected size and what blocked it when the checks identify a rule, a part or a routing hot spot. `shrink.json` records the attempts and the winner's resized reference and constraints alongside the routed board in `best/`. The search can miss a smaller board. Each repeat searches the size again with new random starts and the same effort, so it costs about as much as one size in the search. The report includes the pass count and the range of track lengths, via counts and scores across successful runs.

To forget the original outline, swap it for a plain rectangle first. Start larger than you expect to end up, and try a few shapes:

```powershell
& $py kicad/rectangle.py my.kicad_pcb board.json plain.kicad_pcb plain.json --size 45x30 --holes M3
node scripts/shrink.ts plain.json plain.kicad_pcb smallest --reference my.kicad_pcb --start random --min-gap 0.1
```

`--holes` puts mounting holes in the corners, and they follow the corners as the board shrinks. `keep` uses the board's own holes, `none` leaves them out, and `M2`, `M2.5` or `M3` makes four new ones.

**Cutouts are dropped, including slots that are there for high-voltage spacing.**

## Use the schematic

Give the exporter your root schematic to use the drawing as a placement hint:

```powershell
& $py kicad/export.py "My board" board.json my.kicad_pcb --schematic my.kicad_sch
node scripts/route-score.ts board.json my.kicad_pcb scores --pin H --start random --screen --variant grouped:gap=0.15,grouping=0.5
```

`grouping` runs from 0 to 1. It defaults to 0.55 when there are role-based pulls, and 0 otherwise. Bypass capacitors pull toward individual supply pads, crystals and load capacitors toward oscillator pads, and switching stages stay compact. Without a schematic, bypass capacitors use nearby chip pins on the same net. The schematic helps choose the intended chip and pin.

Schematic neighbours pull moderately and sheet groups pull weakly. Crowding weakens those pulls while preserving the electrical ones. Grouping reduces capacitor pad distance, and band lengths vary by board. See [Results](results.md#schematic-grouping).

## Analyze and review design intent

Analyze a `circuit.json` exported alongside the board, then review the suggestions before compiling them for placement.

```powershell
node scripts/intent.ts analyze circuit.json --provider none --out intent.proposed.json
node scripts/intent.ts review intent.proposed.json --circuit circuit.json --out myboard.intent.json
node scripts/intent.ts check board.json circuit.json myboard.intent.json
```

The terminal shows the affected parts and pads, evidence, confidence, and what each open question prevents you from verifying. You can accept, edit as JSON, reject, defer or skip a claim. For scripts, use `--accept ID`, `--reject ID`, `--defer ID`, or `--answer 'ID=TEXT'`. Quote selectors containing `*` to match several IDs. By default, `--accept-all` leaves capacitor ownership suggestions below 0.5 for review. Set a threshold for all claims with `--accept-all --min-confidence 0.8`. Conflicting alternatives require explicit review.

Use `--owner C7=U2.14` to assign a capacitor to a specific supply pin. References must be unique. Use a footprint UUID in place of a repeated reference. For repeated pad numbers, append `@PAD_UUID`, as in `U2.14@PAD_UUID`. You can also specify the capacitor pad explicitly, as in `C7.1=U2.14`.

Use the same reviewed output file on subsequent runs. Review edits update the selected claim by ID. New proposals are matched to existing decisions, and an edited owner carries forward for that capacitor. A rejected assignment stays rejected and leaves a different supply pin available for review. When circuit facts change, review keeps decisions that still compile and defers invalid decisions with an explanation. Pass `--reviewed myboard.intent.json` to analysis to hide suggestions covered by saved decisions.

In the browser editor, use **Open board** to select the board, circuit and intent JSON files together. You can also drop the files onto the editor, or use **Load design intent** under **Project files** for a board that is already open. The files stay local. To review new proposals after reanalysis, load them into the same board session or load your saved review first.

Filter **Design intent** by kind or status. Select an item to see its evidence, affected pads and current placement measurement. For a capacitor, choose a compatible supply pin from the list or use **Pick on board**. **Edit claim** lets you set a target and priority, and **Batch acceptance** applies a confidence threshold to all proposed claims. **Enable intent grouping** corresponds to the CLI placement option `--intent-grouping`.

Undo and redo include review decisions. Use **Export reviewed intent** to save an `.intent.json` for the terminal commands above. The editor prompts before discarding unsaved decisions.

The model is optional. Use `--provider local --model NAME` for an OpenAI-compatible endpoint at `http://127.0.0.1:11434/v1` or set `--url`. Non-loopback endpoints require `--allow-upload`. Analysis prints the destination and counts of parts, nets and text before it sends circuit data. Put any API key in `RUBBERBAND_AI_KEY`. Thinking models are slow, so each request may take 600 seconds and the whole analysis an hour. Change these with `--timeout` and `--time-limit` in seconds. `--thinking none|low|medium|high|xhigh` sets the model's reasoning effort, `--max-tokens` its reply budget including thinking (by default the server decides) and `--jobs` how many requests run at once (4). A server that answers one request at a time works best with `--jobs 1`. `--record FILE` saves responses for `--provider replay --replay FILE`. The replay file has a `responses` object keyed by neighbourhood ID and may include a shared `fallback`. On a model failure, analysis keeps the circuit-based suggestions and flags the affected neighbourhoods. Reviewed intent compiles offline.

```powershell
$intent = @('--intent', 'myboard.intent.json', '--circuit', 'circuit.json')
node scripts/place.ts board.json poses.json @intent --intent-grouping
node scripts/route-score.ts board.json my.kicad_pcb runs/reviewed @intent --profile intent --cache runs/cache
node scripts/improve.ts board.json my.kicad_pcb runs/improved @intent
node scripts/shrink.ts board.json my.kicad_pcb runs/smaller @intent
node scripts/blocks.ts board.json my.kicad_pcb runs/repeated @intent
```

`--intent-grouping` enables the reviewed grouping forces. Repeated-sheet placement supports routed checks and reviewed placement claims on parts outside the stamped sheets. Use `route-score.ts` for placement claims that touch a stamped part or when moving from the experimental `spring.ts` workflow.

The route report shows placement estimates and measurements from the routed board for each claim. **Verified** means every required claim passed a routed check. Required claims with missing or unsupported checks keep the result unverified, even if the placement estimate passed. Routing moves no parts, so layouts that already miss fewer required distances are routed first. KiCad faults are reported separately and take precedence when ranking routes. Required checks break ties in KiCad faults in every profile. Optional checks affect ranking in the `intent` profile.

Repeat the original `route-score.ts` command with `--resume` to use the saved reviewed snapshot. Changes to reviewed input require a new run directory. Cached and resumed measurements are reused only when the saved board matches the board that was scored. The route cache can reuse saved copper for a new check on a single-fanout route. Routing and routed checks also use constraints embedded in the board JSON when no constraints file applies.

An impedance claim that names a reference net stays unknown unless the checker confirms filled copper on an adjacent layer beneath the routed tracks.

## Repeated sheets

When a schematic uses the same sheet several times, `blocks.ts` lays out one copy, repeats it in a grid and places everything else around it. The exporter finds repeated sheets by itself. Lock connectors and mounting holes first, because the grid is fitted around locked parts.

```powershell
node scripts/blocks.ts board.json my.kicad_pcb blocks --tries 40 --most 16 --keep 3
```

`--gap` and `--widest` set the smallest and largest space to try between copies, 0.5 and 3 mm by default. Only the sheet with the most parts is repeated this way. Every copy has the same placement, but the tracks are routed for the whole board and can differ between copies.

## Power tracks

Freerouting gets at least the sizes and spacing the board itself requires. If a net class asks for less than the board setup or the custom rules allow, `route.py` raises it for that route. Custom rules count when they cover ordinary tracks or vias. Your files are not changed.

Reviewed power widths guide Freerouting. It tries the preferred width if it fits the pads, or the reviewed minimum if there is one. Project width limits still apply. If the wider rule adds faults, the router can try ordinary widths within the same routing budget. The comparison favours fewer missing connections, then fewer hard faults and KiCad violations.

Reviewed rails are automatically widened where there is room. The routed report lists the width requested for each net and shows narrow sections by position and length. A minimum fails anywhere outside a reviewed exception, and a preferred width reports the fraction of track length that reached it.

Add `--widths` to `route-score.ts`, `improve.ts`, `shrink.ts`, `blocks.ts` or `route.py` to widen other nets towards their usual widths on the reference board.

To widen a board that is already routed, and list how much of each net reached its width:

```powershell
& $py kicad/widen.py routed.kicad_pcb wide.kicad_pcb --reference my.kicad_pcb
```

The result can still be too thin or too long for the current. Copper areas on the reference board are not copied. Check your power nets.

## Critical nets

Add `--critical` to `route-score.ts` or `improve.ts` to give USB data, crystal, switching, antenna and feedback nets more pull. Use `--weight 'GLOB=N'` to set weights yourself, from 0.1 to 20. Globs ignore case and support `*`, the last match wins, and a weight of 1 makes a net ordinary.

The ranking uses the same weights for track length and vias. The output shows the plain score, the length of the weighted nets under `critical`, and the adjusted score under `ranked`. How much this helps has not been measured yet.

## Copper areas and checks

`kicad/route.py` keeps and refills the board's copper zones by default (`--zones preserve`).
Use `--zones follow` after placement to move local copper with the original pads of its net. It
moves and rotates the outline with pads that kept their arrangement, or draws a new outline
around nearby pads with the original margin. It clips moved pours to the board, copper-fill
keepouts and same-priority pours of other nets. A local pour with widely separated pads or no
room after clipping is omitted and listed in the route summary. The mode keeps board-wide
pours and leaves untouched placements' pour outlines as drawn. See the [zone comparison](results.md#copper-pours-following-placement).

Use `--zones rebuild` to take zones from `--reference` and fit them to a changed outline. Board-wide
pours follow the new outline and local pours are clipped to it. Use `--zones standardized` for
benchmarks that need one ground pour across all copper layers. Repeat `--ground-net NAME` to
specify the ground domains. Standardized mode pours the selected net with the most pads.

`--preflight report` reports new placement faults before routing. Use `--preflight reject` to
skip routing and exit 1 when it finds new faults, or `--preflight off` to omit that report.
Courtyard overlaps are reported separately. Use `--preflight-only` with just the input board to
screen a placement without a router. It prints JSON and exits 1 on new placement faults.
`--reference-cache DIR` reuses reference checks when screening several placements with the same rules.

Each routed board has a complete KiCad report beside it as `<output stem>.drc.json`. The route
summary includes missing and unfilled pours. A [constraints file](constraints.md) beside the reference board is
read as well, and every broken hard rule counts toward `hard`. Pours the reference can fill contribute to `hard`
when they are lost, independently of the routing score. With `preserve`, a local pour can end up
with no pad of its net left inside. In that case the report lists it under `unfilled` without adding a fault.

## Connectors, holes and antennas

**Connectors.** The exporter recognises USB, JST, card slots, terminal blocks and similar connectors, and keeps them on a board edge facing out. Rubberband chooses which edge. To decide that yourself, lock the connector in KiCad or use `--pin`. Use `--set rails=false`, or `rails=0` in a variant, to switch this off.

**Mounting holes.** They keep their positions by default. Set a hole's role to `none` to let it move. `rectangle.py` can move recognized holes to the corners or replace them.

**Antennas.** Rubberband places a recognized module's antenna end at a board edge when it has a usable keepout. Use `keepoutOwners` to attach a board-level area to its module. Each side of the keepout gets up to 5 mm of clearance on both board faces. When applying a placement, Rubberband adds a rule area against tracks, vias, pads and pours on each clear reference strip. The constraints checker reports anything that enters the strips. Adjust `antennaMargin` to match the module's layout requirements.

## Placement settings

Use these in `--variant NAME:key=value,...` or `--set key=value,...`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `gap` | 0 | Extra space between parts, mm |
| `halo` | 0 | Extra space around parts with many connected pads, mm |
| `crossCost` | 1.5 | How many mm of band one crossing is worth |
| `congestion` | 0 | Penalty for crowding the routing |
| `grouping` | 0.55 with role-based pulls, otherwise 0 | Strength of component-role and schematic pulls, 0 to 1 |
| `priority` | 0 | Strength of critical nets, 0 to 1 |
| `tension` | 1 | Pull of the bands, 0 to 3 |
| `detent` | 1 | Strength of the 45° notches, 0 to 3 |
| `shake` | 1 | Random shaking, 0 to 3 |
| `rails` | true | Keep connectors on the board edge |

Good starting points are `gap=0.2`, and `gap=0.15,halo=0.6` for boards with big chips. The tightest layout is rarely the best, because the tracks need room.

## Draw a board

```powershell
& $py kicad/render.py boards.svg Human=scores/human-routed.kicad_pcb Best=scores/best/board.kicad_pcb
```

Front tracks are red, back tracks blue. Copper pours are drawn faintly underneath, so that the tracks stay visible.
