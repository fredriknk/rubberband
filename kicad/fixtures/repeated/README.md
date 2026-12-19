# Repeated channels

The Left and Right sheet instances use channel.kicad_sch. Each contains a two-unit chip and a 100 nF capacitor connected to its supply unit. The parent sheet carries the two OUT ports.

Two root resistors intentionally share the reference R9, and their PCB footprints lack schematic paths. KiCad reports the deliberate annotation error. In the Right channel, the drawing labels the rail at U2 pad 2 and C2 pad 2 as GND. The PCB still has C2 pad 2 on STALE_GND. The two supply assignments in expected.json use the +3V3 pads.

The schematic symbols and PCB footprints are embedded. Run ../generate.py to regenerate the KiCad inputs and keep the hand-written intent file.
