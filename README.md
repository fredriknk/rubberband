<img src="assets/icon.svg" width="64" height="64" alt="">

# Rubberband

Rubberband places the parts on a circuit board. It treats the connections between parts as rubber bands: they contract, pull the parts together and twist them around, with a preference for 45° steps. An autorouter then routes the best layouts, and KiCad's own rule check decides which one wins.

![The same board placed by a person and by Rubberband](docs/example.png)

*Left: the original placement. Right: placed by Rubberband from a random start. Both went through the same autorouter and are fully connected. The original scores 171 and Rubberband 167 (lower is better). The board comes from [atoplace's examples](boards/README.md).*

## Status

This is an experiment, not a finished tool. Starting from scattered parts, it beat the human placement on six of ten test boards, counting track length, vias and missing connections. On crowded boards it can do much worse, and nudging the original with `--profile preserve` works better. The score is also blind to much of what makes a good board. **Have someone check every layout before you order it**, especially:

- **Antennas.** The antenna's matching network and feed are placed like any other parts.
- **High voltage.** Spacing is only kept if your KiCad rules or a [constraints file](docs/constraints.md) ask for it.
- **Heat.** A temperature sensor can end up beside a hot chip unless you add an `apart` rule.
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
node scripts/place.ts board.json poses.json
& $py kicad/apply.py my.kicad_pcb poses.json placed.kicad_pcb --clear-routing
& $py kicad/check.py placed.kicad_pcb
```

Mounting holes and parts locked in KiCad stay where they are. Add `--pin J` to also hold every part whose reference starts with `J`. A [constraints file](docs/constraints.md) describes the rest: board edges, enclosure areas, groups, distances and high-voltage spacing.

For better results, let an autorouter judge many layouts. [The guide](docs/guide.md) shows how.

## What each script does

| Script | Use it to |
| --- | --- |
| `scripts/place.ts` | Place a board once, without routing |
| `scripts/route-score.ts` | Place many layouts, route the best ones and rank them for the goal you choose |
| `scripts/improve.ts` | Repair one layout by moving the parts that block its connections, and routing again |
| `scripts/shrink.ts` | Find the smallest board that still routes |
| `scripts/blocks.ts` | Lay out a repeated schematic sheet once and copy it in a grid |
| `scripts/intent.ts` | Work out which capacitor belongs to which pin and similar relationships, and review them before placement |
| `kicad/route.py` | Autoroute and score one board |
| `kicad/widen.py` | Widen the tracks of a routed board |
| `kicad/rectangle.py` | Swap the outline for a plain rectangle, with holes in the corners |
| `kicad/render.py` | Draw boards side by side as an SVG |

## Documentation

- [Guide](docs/guide.md): setup, every workflow and its options
- [Constraints](docs/constraints.md): the rules a layout must keep and the wishes it should meet
- [How it works](docs/how-it-works.md): the placement engine, the score and the file format
- [Results](docs/results.md): what was measured, what helped and what did not
- [Development](docs/development.md): tests, code layout and KiCad pitfalls

The sample boards come from atoplace under the MIT license. See [boards/README.md](boards/README.md).
