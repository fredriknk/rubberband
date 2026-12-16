<img src="assets/icon.svg" width="64" height="64" alt="">

# Rubberband

Automatic PCB placement where the ratsnest lines are rubber bands. They contract, pull and twist the parts together, and everything prefers 45° steps.

## Try it

```
npm install
npm run build      # then open dist/index.html
npm run bench      # compare against the human layouts
npm test
```

## Use it on a KiCad board

Run the Python scripts with KiCad's own Python, for example `C:\Program Files\KiCad\10.0\bin\python.exe`. The original board is never changed.

```
python kicad/export.py "My board" board.json my.kicad_pcb
node scripts/place.ts board.json poses.json --tries 8 --pin J,USB
python kicad/apply.py my.kicad_pcb poses.json placed.kicad_pcb --clear-routing
python kicad/check.py placed.kicad_pcb
```

`--pin` keeps parts whose reference starts with those letters where they are. Parts locked in KiCad never move.

## Score by autorouting

`scripts/route-score.ts` places several candidates, routes each from scratch, and ranks them using KiCad's rule check. Freerouting is a GPL-3.0 program distributed separately from Rubberband. Get `freerouting-cli` from [Freerouting's GitHub releases](https://github.com/freerouting/freerouting/releases).

```powershell
$env:FREEROUTING = 'C:\path\to\freerouting-cli.exe'
node scripts/route-score.ts board.json my.kicad_pcb scores
python kicad/render.py routed.svg Human=scores/human-routed.kicad_pcb Best=scores/best.kicad_pcb
```

The score is millimeters of track plus 5 per via and 200 per missing connection or scored rule violation. Lower is better. The original board supplies the reference faults. Band length alone is a poor predictor because the tightest layouts often do not route. `render.py` draws an SVG with faint copper pours under the tracks.

Add `--screen` to quick-route a shortlist of legal layouts and fully route only the best ones. Build the optional rough router with `cargo build --release --manifest-path router/Cargo.toml`, or point `RUBBERBAND_ROUTER` to its executable. With it, `--screen` estimates every legal layout and quick-routes up to 12 per variant by default, reserving about one in six slots for low placement costs. The estimate is saved as `roughScore` in `screened.json` and `results.json`. Without the rough router, the default is 40, ordered by placement cost. Set `--most` to change either limit.

`scripts/improve.ts` starts from one layout, routes it, nudges the parts around the missing connections and crowded spots, and routes again. It keeps only changes that lower the routed score. With the rough router built, it tries three versions of every nudge and routes only the one with the best estimate.

```powershell
node scripts/improve.ts board.json my.kicad_pcb improved --from scores/NAME.json --rounds 6
```

### Let congested tracks push parts apart

```powershell
rustup target add wasm32-unknown-unknown
npm run build:router
node scripts/spring.ts board.json my.kicad_pcb spring --tries 12 --rounds 4 --keep 3 --jobs 4
```

This is an experiment. So far it does not beat trying more random placements: gains in the rough score rarely carry over to the real router.

The spring search starts from random placements. The rough router asks for extra room near shared routing cells and isolated pads. The annealer treats that room as a preference, and the real courtyards still determine whether a placement fits. The rough score selects the finalists, and Freerouting and KiCad pick the winner. The output includes `best.json`, `best.kicad_pcb`, and `results.json`. Use `--rounds 0` for the same seed sequence without routing feedback, and `--fast` for quick judging. `--pin H,J` keeps those footprint prefixes fixed, and `--set gap=0.1` overrides a placement setting.

The build writes `router/rough_router.wasm`. Node workers load it from disk. `Router` also accepts a `WebAssembly.Module` compiled in the browser. Each instance builds the board grid once and reuses it in synchronous calls to `route(poses)` or `estimate(poses)`. The native CLI still accepts the same JSON, with optional `feedback: true` for congestion and pad locations.

### Give critical nets more pull

Add `--critical` to either script to give USB data, crystal, switching, antenna/RF, and feedback nets more pull. Use repeatable `--weight 'GLOB=N'` to set weights from 0.1 to 20. Globs ignore case and support `*`. The last match wins, and a weight of 1 makes a net ordinary.

The routed ranking uses the same weights for track length and vias. The output shows the plain score, the total routed length of weighted nets under `critical`, and the adjusted score under `ranked`. Set `priority=0` in a variant or with `--set` to use ordinary placement pull while keeping the critical routed ranking.

### Schematic grouping

Pass the root schematic to the exporter to use its drawing as a placement hint.

```sh
python kicad/export.py "My board" board.json my.kicad_pcb --schematic my.kicad_sch
node scripts/route-score.ts board.json my.kicad_pcb scores --start random --screen --variant grouped:gap=0.15,grouping=0.5
```

`grouping` runs from 0 to 1 and defaults to 0. A supply capacitor is tied to the power pin of the chip it is wired to or drawn next to. Parts drawn close together get a weak pull that goes slack near contact. When several sheets contain parts, each sheet also gets a loose cluster sized to its parts. These hints leave the placement score formula unchanged. Use `--set grouping=0.5` with `improve.ts` or `shrink.ts`.

### Power tracks

Boards are routed with ordinary track widths. Add `--widths` to any of the scripts, or to `kicad/route.py`, to widen the tracks afterwards: every net grows towards its usual width on the reference board and stays narrow only beside pins and other nets. `kicad/widen.py` does the same to a board that is already routed, and lists how much of each net reached its width.

Freerouting normally sends usage statistics, including its command line with file paths, to its makers. Rubberband always switches that off.

### Repeated sheets

When a schematic uses the same sheet several times, `scripts/blocks.ts` lays out one copy, repeats it in a grid and places everything else around the grid. The exporter finds repeated sheets by itself. Copies are assigned to grid cells so that their connections are short. Lock connectors and mounting holes first, because the grid is fitted around locked parts.

```powershell
node scripts/blocks.ts board.json my.kicad_pcb blocks --tries 40 --most 16 --keep 3
```

Only the sheet with the most parts is repeated this way. Every copy has the same placement, but tracks are routed for the whole board and can differ between copies.

## Shrink a board

`scripts/shrink.ts` looks for the smallest outline that still meets simple goals, by default no missing connections and no new rule violations. It removes strips from the middle of the board, so corners, cutouts and mounting holes keep their shape.

```powershell
node scripts/shrink.ts board.json my.kicad_pcb smaller --goal unrouted=0,violations=0,vias=30
```

Every attempt is placed, routed and checked from scratch, several at a time. A small board takes minutes, a dense one longer. The search is heuristic: a smaller board may exist.

With the optional rough router, shrink tries three times as many placement seeds and quick-routes up to 12 distinct candidates per size attempt. Freerouting and KiCad still decide whether a board meets the goals.

To forget the original outline, swap it for a plain rectangle first. Start larger than you expect to end up, and try a few shapes:

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" kicad/rectangle.py my.kicad_pcb board.json plain.kicad_pcb plain.json --size 45x30 --holes M3
node scripts/shrink.ts plain.json plain.kicad_pcb smallest --reference my.kicad_pcb --start random --min-gap 0.1
```

`--holes` sets what happens to mounting holes. They always sit in the corners and follow them as the rectangle shrinks: `keep` uses the board's own holes (default), `none` leaves them out, and `M2`, `M2.5` or `M3` puts in four new ones. Cutouts are dropped, including any that are there for high-voltage spacing.

## How it works

1. **Bands (0 to 60 %)**: constant tension between pads, measured as the length of a 45° trace. Pulling off-centre turns the part; notches hold it at 45° steps. Parts start as ghosts and grow solid.
2. **Settle (60 to 100 %)**: parts snap to a 0.1 mm grid without overlaps, then keep making small moves, turns and swaps that relax the bands.

Nets with more than 12 pads (usually power and ground) do not pull. Capacitors are tied to one nearby power pin instead.

## Not handled yet

Antenna keep-outs, connectors that belong on the board edge (pin them), thermal and signal rules, and moving parts to the other side.
