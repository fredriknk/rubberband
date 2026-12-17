# Board fixtures

## Open-source benchmark

The [manifest](open-source.json) pins six upstream layouts and their hardware licenses. The three development projects have [schematic annotations](annotations) keyed by footprint UUID, pad and net. The `unclear` entries identify bypass capacitors whose individual owner terminal cannot be derived from the schematic. The three holdout projects come from separate project families. Counts use exported footprints with a body or pads. The KiCad mixer is a routed four-channel layout demo. Open LCC R2C is a routed prototype revision derived from earlier hardware.

From the repository root, with Node.js 24 and KiCad 10 installed, run:

```powershell
node scripts/fetch-boards.ts 'C:/path/to/benchmark'
```

Set `KICAD_PYTHON` to override the default KiCad Python path. Each board gets its own directory with the upstream project tree, `board.json` and `circuit.json`. The script verifies each listed design file against its SHA-256 before export. Use a fresh destination for another fetch. Marble Pico's upstream project has no `.kicad_pro`, so its project-level rules are unknown.

All exported footprints matched by schematic path and there were no error-level circuit diagnostics. Marble Pico reports three schematic-only references (`B1`, `L1`, `P1`). Open LCC reports two connector footprints with unmodeled pads. The KiCad mixer reports five jack footprints with unused switch contacts and sixteen potentiometers with unmodeled mounting pads. The circuit extractor warns on numbered footprint pads without a schematic pin, including unused contacts and mounting pads with no net. Its repeated-sheet extraction found all four mixer channels.

KiCad 10 DRC found three opens on the STM32 board, all on USB shield pads marked no-connect in the schematic. The other boards had zero unconnected-item reports. These references can still have other DRC violations, so compare routing results with the original board's DRC baseline.

## Existing fixtures

The JSON fixtures are derived from the examples in [glovepost/atoplace](https://github.com/glovepost/atoplace).

| Fixture | Source example | Copyright notice |
| --- | --- | --- |
| `esp32.json` | `led_badge/layouts/esp32_minimal/esp32_minimal.kicad_pcb` | Copyright (c) 2025, Pepper Powderly |
| `aipin.json` | `ai-pin/layouts/default/default.kicad_pcb` | Copyright (c) 2025, atopile |
| `espaper.json` | `hivehaus/src/products/espaper/layouts/default/default.kicad_pcb` | Copyright (c) 2025, Ioannis Papamanoglou (hivehaus) |

The nested `hivehaus/src/products/espaper/LICENSE.txt` also lists Copyright (c) 2025, Nicholas Krstevski.

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
