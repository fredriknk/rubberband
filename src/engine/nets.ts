import { MAX_SIGNAL_PADS, netPads } from './geometry.ts';
import type { Board } from './types.ts';

const usbData = /(?:^|[^a-z0-9])(?:DP|DM|D[+-]|USB[_./-]*D[_./-]*[PNM])(?=$|[^a-z0-9])/i;
const usbPins = ['A6', 'A7', 'B6', 'B7'];
const crystal = /^[YX]\d/i;
const inductor = /^L\d/i;
const active = /^[UQ]\d/i;
const button = /^SW\d/i;
const series = /^(?:R|L|FB)\d/i;
const switching = /^(?:SW|SWITCH|LX|PHASE)$/;
const rf = /^(?:ANT|RF)$/;
const feedback = /^(?:FB|VFB|RFB)$/;
const supply = /(?:^|[^a-z0-9])(?:[ADP]?GND(?:\d+|[ADP]|REF)?|GROUND|EARTH|[ADP]?V(?:SS|DD|CC|EE)\w*|V(?:BUS|BAT|SYS|REF|CORE|USB)\w*|VIN|VOUT|PWR|POWER|SUPPLY|\d+(?:[.]\d+)?V(?:\d+|UP|OUT|IN)?)(?=$|[^a-z0-9])/i;

export const isSupply = (net: string) => supply.test(net.slice(net.lastIndexOf('/') + 1));

/** Same names as kicad/ground.py. Only the last part of a name counts, as in model-power-GND. */
export const isGround = (net: string) =>
  /^(?:.*[-/.])?(?:[ADP]?GND(?:\d+|[ADP]|REF)?|[ADP]?VSS(?:[ADP]|\d+)?|EARTH|GROUND)$/i.test(net);

/** Reasons are optional so the command-line tools can report the rule that selected each weight. */
export function netWeights(board: Board, overrides: readonly string[] = [], reasons?: Map<string, string>): Map<string, number> {
  const pads = netPads(board.parts);
  const weights = new Map<string, number>();
  const set = (net: string, weight: number, reason: string) => {
    if (weight === 1) {
      weights.delete(net);
      reasons?.delete(net);
    } else {
      weights.set(net, weight);
      reasons?.set(net, reason);
    }
  };
  if (board.weights !== undefined) {
    for (const [net, weight] of Object.entries(board.weights)) {
      if (pads.has(net) && weight >= 0.1 && weight <= 20) set(net, weight, 'board weights');
    }
  } else {
    const signal = new Map([...pads].filter(([net, refs]) =>
      refs.length >= 2 && !net.startsWith('unconnected-') && refs.length <= MAX_SIGNAL_PADS && !isSupply(net)));
    const detect = (net: string, weight: number, reason: string) => {
      if (signal.has(net) && weight > (weights.get(net) ?? 1)) set(net, weight, reason);
    };
    const usb = new Map<string, string>();
    for (const [net, refs] of signal) {
      const tokens = net.toUpperCase().split(/[^A-Z0-9]+/);
      if (usbData.test(net)) usb.set(net, 'USB data name');
      if (refs.some(({ part }) => crystal.test(board.parts[part].ref))) detect(net, 3, 'crystal');
      if (tokens.some(t => switching.test(t)) && !refs.some(({ part }) => button.test(board.parts[part].ref))) {
        detect(net, 3, 'switching name');
      }
      if (tokens.some(t => rf.test(t))) detect(net, 4, 'antenna/RF');
      if (tokens.some(t => feedback.test(t))) detect(net, 2, 'feedback');
    }
    for (const part of board.parts) {
      const pins = new Set(part.pads.map(p => p.num.toUpperCase()));
      if (usbPins.every(pin => pins.has(pin))) {
        for (const pad of part.pads) {
          if (signal.has(pad.net) && usbPins.includes(pad.num.toUpperCase())) usb.set(pad.net, `USB-C data pin on ${part.ref}`);
        }
      } else if (/USB/i.test(`${part.ref} ${part.value}`) && !active.test(part.ref)) {
        // Footprints that just count their pins: the data pair is what runs straight to a chip. CC only meets resistors.
        const direct = [...new Set(part.pads.map(p => p.net))].filter(net =>
          signal.get(net)?.some(({ part }) => /^U\d/i.test(board.parts[part].ref)));
        if (direct.length === 2) for (const net of direct) usb.set(net, `data pair of ${part.ref}`);
      }
      if (!inductor.test(part.ref)) continue;
      const sides = [...new Set(part.pads.map(p => p.net))].flatMap(net => {
        const refs = signal.get(net);
        return refs?.some(({ part }) => active.test(board.parts[part].ref)) &&
          !refs.some(({ part }) => button.test(board.parts[part].ref)) ? [{ net, count: refs.length }] : [];
      });
      const smallest = Math.min(...sides.map(side => side.count));
      // A single extra pad is common on either side of a switching stage.
      for (const { net, count } of sides) {
        if (count <= smallest + 1) detect(net, 3, `switching node at ${part.ref}`);
      }
    }
    for (const [net, reason] of usb) detect(net, 3, reason);
    for (const part of board.parts) {
      if (!series.test(part.ref) || part.pads.length !== 2) continue;
      const [a, b] = part.pads.map(p => p.net);
      if (usb.has(a)) detect(b, 3, `USB data through ${part.ref}`);
      if (usb.has(b)) detect(a, 3, `USB data through ${part.ref}`);
    }
  }
  for (const override of overrides) {
    const match = /^(.+)=(\S+)$/.exec(override);
    const weight = Number(match?.[2]);
    if (!match || !(weight >= 0.1 && weight <= 20) || !/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(match[2])) {
      throw new Error(`invalid --weight "${override}", expected GLOB=WEIGHT from 0.1 to 20`);
    }
    const glob = match[1].split('*').map(literal => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const pattern = new RegExp(`^${glob}$`, 'i');
    for (const net of pads.keys()) if (pattern.test(net)) set(net, weight, `override ${override}`);
  }
  return weights;
}
