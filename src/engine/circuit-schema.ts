import { CIRCUIT_FORMAT, CIRCUIT_VERSION } from './circuit.ts';
import type { Circuit } from './circuit.ts';
import { checkSchema } from './intent-schema.ts';
import type { Schema } from './intent-schema.ts';

const text: Schema = { type: 'string' }, number: Schema = { type: 'number' };
const list = (items: Schema, minItems = 0): Schema => ({ type: 'array', items, minItems });
const object = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema =>
  ({ type: 'object', required: Object.keys(required), properties: { ...required, ...optional } });
const point = { x: number, y: number };
const polygon = list(object(point), 3);
const box = { x0: number, y0: number, x1: number, y1: number };
const pad = object({ num: text, net: text, ...point, w: number, h: number }, { id: text, name: text, type: text, unit: number, wire: text });
const dictionary = { type: 'object', additionalProperties: text } as const;
const circuitSchema = object({
  format: { const: CIRCUIT_FORMAT }, version: { const: CIRCUIT_VERSION }, name: text,
  sources: dictionary, digest: { ...text, minLength: 1 }, facts: { ...text, minLength: 1 },
  parts: list(object({ id: { ...text, minLength: 1 }, ref: text, value: text,
    side: { type: 'string', enum: ['F', 'B'] }, locked: { type: 'boolean' }, pose: object({ ...point, rot: number }),
    body: object(box), path: text, match: { type: 'string', enum: ['path', 'reference', 'ambiguous', 'missing'] }, pads: list(pad),
    symbols: list(object({ path: text, ref: text, unit: number, library: text, sheet: text, at: object(point) })),
  }, { footprint: text, sheet: text, fields: dictionary, connector: object({ facing: object(point), front: number, overhang: number }) })),
  nets: list(object({ name: text, pads: number }, { netclass: text, track: number, clearance: number, via: number, pairWidth: number, pairGap: number })),
  wires: list(object({ id: text, sheet: text, pins: list(object({ part: text, pad: text })),
    labels: list(object({ kind: { type: 'string', enum: ['local', 'global', 'hierarchical', 'sheet-pin', 'power'] }, text })), nets: list(text) })),
  sheets: list(object({ path: text, name: text, file: text }, { parent: text })),
  repeats: list(list(text)),
  board: object({ outline: polygon, holes: list(polygon), edgeClearance: number,
    copperLayers: list(text, 1), rules: object({ track: number, clearance: number, via: number }),
    keepouts: list(object(box, { name: text, side: { type: 'string', enum: ['F', 'B', 'both'] }, except: list(text), points: polygon })),
  }, { stackup: list(object({ name: text, kind: { type: 'string', enum: ['copper', 'dielectric', 'mask', 'other'] } },
    { thickness: number, epsilonR: number, lossTangent: number, material: text })) }),
  unknown: list(text), diagnostics: list(object({ severity: { type: 'string', enum: ['error', 'warning', 'info'] },
    code: text, message: text }, { parts: list(text), nets: list(text), symbols: list(text) })),
});

export function checkedCircuit(raw: unknown): Circuit {
  checkSchema(circuitSchema, raw, (path, message) => { throw new Error(path + ' ' + message); }, 'Circuit');
  return raw as Circuit;
}
