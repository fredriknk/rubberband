<img src="assets/icon.svg" width="64" height="64" alt="">

# Rubberband

Rubberband places the parts on a circuit board. It treats the connections between parts as rubber bands: they contract, pull the parts together and twist them around, with a preference for 45° steps. An autorouter then routes the best layouts, and KiCad's own rule check decides which one wins.

![The same board placed by a person and by Rubberband](docs/example.png)

*Left: the original board as its designer routed it. Right: placed by Rubberband and autorouted. When both placements go through the same autorouter, the original scores 1159 and Rubberband 879 (lower is better), with 2 and 1 connections left open. The board comes from [atoplace's examples](boards/README.md).*

## Status

This is an experiment, not a finished tool. It often beats a human placement on track length, vias and missing connections, but that score is blind to much of what makes a good board. **Have someone check every layout before you order it**, especially:

- **Antennas.** The antenna's matching network and feed are placed like any other parts.
- **High voltage.** Spacing is only kept if your KiCad rules ask for it.
- **Heat.** A temperature sensor can end up beside a hot chip.
- **Very full boards.** Some cannot be placed at all.

[Results](docs/results.md) has the measurements, including the ideas that did not work.

## Open the placement editor

The browser editor includes three sample boards and opens exports from KiCad. You need [Node.js](https://nodejs.org) 24 to build it.

```
npm install
npm run build
```

Open `dist/index.html` to move parts, edit constraints, optimize a selection or the whole board, and download poses and constraints. Files stay in your browser. See the [editor guide](docs/guide.md#placement-editor).

## Place your own KiCad board

You also need [KiCad](https://www.kicad.org) 10. Run the Python scripts with the Python that comes with KiCad. Your board file is never changed: every step writes a new file.

```powershell
$py = 'C:\Program Files\KiCad\10.0\bin\python.exe'
& $py kicad/export.py "My board" board.json my.kicad_pcb
node scripts/place.ts board.json poses.json --pin H
& $py kicad/apply.py my.kicad_pcb poses.json placed.kicad_pcb --clear-routing
& $py kicad/check.py placed.kicad_pcb
```

`--pin H` holds parts whose reference starts with `H`, usually the mounting holes. Without it they move like everything else. Parts locked in KiCad never move.

For better results, let an autorouter judge many layouts. [The guide](docs/guide.md) shows how.

## What each script does

| Script | Use it to |
| --- | --- |
| `scripts/place.ts` | Place a board once, without routing |
| `scripts/route-score.ts` | Place many layouts, route the best ones and rank them |
| `scripts/improve.ts` | Polish one layout by nudging parts and routing again |
| `scripts/shrink.ts` | Find the smallest board that still routes |
| `scripts/blocks.ts` | Lay out a repeated schematic sheet once and copy it in a grid |
| `kicad/route.py` | Autoroute and score one board |
| `kicad/widen.py` | Widen the tracks of a routed board |
| `kicad/rectangle.py` | Swap the outline for a plain rectangle, with holes in the corners |
| `kicad/render.py` | Draw boards side by side as an SVG |

## Documentation

- [Guide](docs/guide.md): setup, every workflow and its options
- [How it works](docs/how-it-works.md): the placement engine, the score and the file format
- [Results](docs/results.md): what was measured, what helped and what did not
- [Development](docs/development.md): tests, code layout and KiCad pitfalls

The sample boards come from atoplace under the MIT license. See [boards/README.md](boards/README.md).
