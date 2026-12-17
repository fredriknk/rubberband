# Two chips

Two original eight-pin logic symbols share the supply from edge connector J1. Each chip has two +3V3 terminals and one 100 nF capacitor per terminal. R1 and R2 connect the chip outputs to the opposite inputs. R3 pulls SEL low.

C1 belongs to U1 pad 1 even though its footprint sits closer to both U2 supply pads. C4 and U2 pad 8 meet the same rail through separate labels. Its intended terminal comes from the design assignment in expected.json.

The board has two copper layers and no tracks. The schematic symbols and PCB footprints are embedded. Run ../generate.py to regenerate the KiCad inputs and keep the hand-written intent file.
