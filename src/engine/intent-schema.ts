/** One JSON Schema for hand-written files, model responses and the published docs/intent.schema.json, with a small checker. */
import { EDGES } from './constraint-schema.ts';
import { INTENT_FORMAT, INTENT_VERSION } from './intent.ts';
import type { Intent, IntentDiagnostic } from './intent.ts';

export interface Schema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  const?: unknown; enum?: readonly string[]; description?: string;
  minLength?: number; minimum?: number; exclusiveMinimum?: number; maximum?: number;
  items?: Schema; minItems?: number; maxItems?: number;
  properties?: Record<string, Schema>; required?: string[]; additionalProperties?: false | Schema;
  /** Alternatives told apart by a constant `kind`. */
  anyOf?: Schema[];
}

const string: Schema = { type: 'string', minLength: 1 }, number: Schema = { type: 'number' };
const positive: Schema = { type: 'number', exclusiveMinimum: 0 }, nonnegative: Schema = { type: 'number', minimum: 0 };
const oneOf = (...values: readonly string[]): Schema => ({ type: 'string', enum: values });
const list = (items: Schema, minItems = 0): Schema => ({ type: 'array', items, minItems });
const object = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } });

const point = object({ x: number, y: number });
const terminal = object({ partId: string, pad: string }, { padId: string, equivalent: { const: true } });
const endpoint = object({ partId: string }, { pad: string, padId: string });
const priority = oneOf('required', 'strong', 'moderate', 'weak');
const evidence = object({ source: oneOf('schematic', 'board', 'heuristic', 'model', 'datasheet', 'designer') },
  { instance: string, wire: string, net: string, partId: string, document: string, page: { type: 'integer', minimum: 1 }, reason: string });
const claim = (kind: string, required: Record<string, Schema>, optional: Record<string, Schema> = {}) => object(
  { id: string, kind: { const: kind }, decision: oneOf('proposed', 'accepted', 'rejected', 'deferred'), evidence: list(evidence, 1), ...required },
  { priority, confidence: { type: 'number', minimum: 0, maximum: 1 }, label: string, note: string, ...optional });

export const claimSchemas: Schema[] = [
  claim('decoupling', { capacitor: terminal, target: terminal, net: string }, { targetMm: nonnegative, toleranceMm: positive }),
  claim('group', { name: string, members: list(string, 2) }, { role: string, anchor: string, parent: string,
    cohesion: oneOf('tight', 'normal', 'loose'), deformation: oneOf('rigid', 'flexible'), externals: list(terminal) }),
  claim('relationship', { purpose: string, relation: oneOf('near', 'apart'), a: endpoint, b: endpoint },
    { targetMm: nonnegative, toleranceMm: positive }),
  claim('power', { net: string, purpose: oneOf('supply', 'ground', 'switching') }, { domain: string, voltageV: number, source: terminal,
    loads: list(object({ terminal }, { currentA: nonnegative })), currentA: nonnegative,
    width: object({}, { preferredMm: positive, minimumMm: positive,
      exceptions: list(object({ partId: string, radiusMm: positive, minimumMm: positive, reason: string })) }) }),
  claim('interface', { name: string, type: oneOf('differential', 'bus', 'single'),
    paths: list(object({ name: string, from: terminal, to: terminal, nets: list(string, 1) }, { polarity: oneOf('+', '-'), through: list(string) }), 1) },
  { impedance: object({ mode: oneOf('single', 'differential'), targetOhm: positive, toleranceOhm: positive }, { referenceNet: string }),
    geometry: list(object({ layer: string, widthMm: positive, source: string }, { gapMm: positive, toleranceMm: positive })),
    layers: list(string, 1), maxSkewMm: nonnegative, maxUncoupledMm: nonnegative, maxLengthMm: positive }),
  claim('access', { partId: string, entry: oneOf('side', 'top'), purpose: oneOf('insertion', 'cable', 'tool', 'actuator') },
    { reach: oneOf('external', 'internal'), direction: point, envelope: list(point, 3),
      depthMm: positive, widthMm: positive, heightMm: positive, edges: list(oneOf(...EDGES), 1),
      offsetMm: number, toleranceMm: positive, dimensionSource: string }),
  claim('isolation', { nets: list(string, 1), distanceMm: positive, purpose: oneOf('safety', 'noise') }, { from: list(string, 1) }),
];
export const questionSchema = object({ id: string, text: string, affects: list(string), consequence: string, decision: oneOf('open', 'answered', 'deferred') },
  { suggestion: string, answer: string });
export const intentSchema: Schema = object({
  format: { const: INTENT_FORMAT }, version: { const: INTENT_VERSION },
  circuit: object({ name: string, digest: string }, { facts: string, sources: { type: 'object', additionalProperties: string } }),
  claims: list({ anyOf: claimSchemas }),
}, { $schema: string, generator: object({ provider: string }, { model: string, thinking: string, prompt: string }), questions: list(questionSchema) });

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Reports every problem. Understands only the keywords of `Schema`. */
export function checkSchema(schema: Schema, x: unknown, fail: (path: string, message: string) => void, path = ''): void {
  const at = (key: string) => path ? path + '.' + key : key;
  if (schema.anyOf) {
    const kind = isObject(x) ? x.kind : undefined;
    const match = schema.anyOf.find(s => s.properties?.kind.const === kind);
    if (match) checkSchema(match, x, fail, path);
    else fail(at('kind'), 'Expected ' + schema.anyOf.map(s => s.properties?.kind.const).join(', ') + '.');
    return;
  }
  if ('const' in schema) { if (x !== schema.const) fail(path, 'Expected ' + JSON.stringify(schema.const) + '.'); return; }
  if (schema.type === 'object') {
    if (!isObject(x)) { fail(path, 'Expected an object.'); return; }
    for (const key of schema.required ?? []) if (!Object.hasOwn(x, key)) fail(at(key), 'Required key is missing.');
    for (const [key, value] of Object.entries(x)) {
      const child = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : schema.additionalProperties;
      if (child) checkSchema(child, value, fail, at(key)); else fail(at(key), 'Unknown key.');
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(x)) { fail(path, 'Expected an array.'); return; }
    if (x.length < (schema.minItems ?? 0)) fail(path, 'Expected at least ' + schema.minItems + ' entries.');
    if (x.length > (schema.maxItems ?? Infinity)) fail(path, 'Expected at most ' + schema.maxItems + ' entries.');
    x.forEach((value, i) => checkSchema(schema.items!, value, fail, path + '[' + i + ']'));
  } else if (schema.type === 'string') {
    if (typeof x !== 'string') fail(path, 'Expected text.');
    else if (schema.enum && !schema.enum.includes(x)) fail(path, 'Expected ' + schema.enum.join(', ') + '.');
    else if (schema.minLength && !x.trim()) fail(path, 'Expected nonempty text.');
  } else if (schema.type === 'boolean') {
    if (typeof x !== 'boolean') fail(path, 'Expected true or false.');
  } else if (typeof x !== 'number' || !Number.isFinite(x)) fail(path, 'Expected a finite number.');
  else if (schema.type === 'integer' && !Number.isInteger(x)) fail(path, 'Expected a whole number.');
  else if (x < (schema.minimum ?? -Infinity)) fail(path, 'Expected at least ' + schema.minimum + '.');
  else if (x <= (schema.exclusiveMinimum ?? -Infinity)) fail(path, 'Expected more than ' + schema.exclusiveMinimum + '.');
  else if (x > (schema.maximum ?? Infinity)) fail(path, 'Expected at most ' + schema.maximum + '.');
}

export function validateIntent(raw: unknown, diagnostics: IntentDiagnostic[]): raw is Intent {
  const before = diagnostics.length;
  if (isObject(raw) && raw.format === INTENT_FORMAT && raw.version !== INTENT_VERSION) {
    diagnostics.push({ severity: 'error', code: 'version', path: 'version', message: 'This file uses intent format version ' +
      JSON.stringify(raw.version) + '. These tools read version ' + INTENT_VERSION + '.' });
    return false;
  }
  const claims = isObject(raw) && Array.isArray(raw.claims) ? raw.claims : [];
  checkSchema(intentSchema, raw, (path, message) => {
    const id = claims[Number(/^claims\[(\d+)\]/.exec(path)?.[1])]?.id;
    diagnostics.push({ severity: 'error', code: 'schema', ...(typeof id === 'string' ? { claim: id } : {}), path, message });
  });
  return diagnostics.length === before;
}
