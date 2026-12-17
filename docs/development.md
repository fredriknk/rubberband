# Development

The [design intent implementation plan](design-intent-plan.md) covers AI-assisted schematic preparation, scoring, flexible groups and routing checks. It describes proposed work.

## Checks

```powershell
npm test
npm run typecheck
cargo test --manifest-path router/Cargo.toml
& 'C:\Program Files\KiCad\10.0\bin\python.exe' -m unittest discover -s kicad
npm run bench     # band length against the human layouts, without routing
```

Some tests need files that are not in the repository, and are skipped without them:

| Variable | Points to |
| --- | --- |
| `RUBBERBAND_EXAMPLES` | The `examples` folder of [atoplace](https://github.com/glovepost/atoplace) |
| `FREEROUTING` | The `freerouting-cli` executable |
| `RUBBERBAND_CONNECTOR_BOARDS` | A folder of private test boards, see `kicad/test_connectors.py` |

The WebAssembly test needs `npm run build:router` first, which needs `rustup target add wasm32-unknown-unknown`.

## Code layout

| Folder | Contents |
| --- | --- |
| `src/engine` | Placement engine in TypeScript, with no dependencies. Runs in Node and the browser |
| `src/ui` | The placement editor. `npm run build` packs it into one HTML file |
| `scripts` | Command-line tools. `pool.ts` shares the processor between them |
| `router` | Rough router in Rust, as a command-line tool and as WebAssembly |
| `kicad` | Everything that reads or writes KiCad files, run with KiCad's Python |
| `boards` | Sample boards |
| `tests` | Tests for the engine and scripts. The KiCad tests are in `kicad/test_*.py` |

In the engine, start with `sim.ts` (forces, settling and moves) and `geometry.ts` (bands, overlaps and the placement score). `rails.ts` handles connectors on edges, `grouping.ts` schematic hints, `blocks.ts` repeated sheets and `shrink.ts` board sizes. `constraints.ts` compiles a constraints file, `roles.ts` recognises what parts are for, and `legalize.ts` repacks crowded boards.

In the scripts, `routing.ts` runs and caches routes, `ranking.ts` orders them, `runs.ts` records a search and `repair.ts` turns routing faults into moves.

## Experimental: tracks that push parts

`scripts/spring.ts` lets the rough router ask for more room where tracks are crowded, then settles the parts again:

```powershell
npm run build:router
node scripts/spring.ts board.json my.kicad_pcb spring --tries 12 --rounds 4 --keep 3 --jobs 4
```

It does not beat trying more random placements so far. `--rounds 0` gives the same tries without feedback, for comparison, and `--fast` judges them with quick routes.

## Measuring a change

- Compare with the same random seeds, on several boards, at full routing quality. One board or one seed proves little.
- If every result is identical, check that the change was active at all.
- Do not edit the scripts while a run is using them.
- Look at the picture as well as the score.

## KiCad pitfalls

- KiCad's Python objects can become invalid. Collect a board's footprints or tracks in a list before you delete anything, use `board.Delete` rather than `board.Remove`, and do not touch an item after deleting it.
- Getters often return live references, not copies.
- `PCB_TRACK(track)` makes an item without a net. Create it with `PCB_TRACK(board)` and set the layer, net and width.
- Teardrops are stored as zones. Skip them with `IsTeardropArea()`.
- KiCad's zone filler can wait on itself forever. It depends on the board: the same tracks and pours hang every time, also without other copies running. `route.py` fills in a separate process and falls back to one pour at a time.
- KiCad now and then hangs when many copies run at once. `pool.ts` stops and retries such a script once.
