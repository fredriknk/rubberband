import { netWeights } from '../src/engine/nets.ts';
import type { Board } from '../src/engine/types.ts';

export interface CriticalRoute {
  nets?: Record<string, number>;
  net_vias?: Record<string, number>;
  critical?: number;
  critical_score?: number;
}

export function criticalWeights(board: Board, enabled: boolean | undefined, overrides: string[]): Map<string, number> | undefined {
  if (!enabled && !overrides.length) return;
  const reasons = new Map<string, string>();
  const weights = netWeights(board, overrides, reasons);
  board.weights = Object.fromEntries(weights);
  console.log(weights.size ? 'Critical nets' : 'No critical nets found');
  for (const [net, weight] of [...weights].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${net} ×${weight} (${reasons.get(net)})`);
  }
  return weights;
}

export function withCriticalScore<T extends CriticalRoute & { score: number }>(route: T, weights?: Map<string, number>) {
  const { nets, net_vias, ...plain } = route;
  if (!weights) return plain;
  let critical = 0, adjustment = 0;
  for (const [net, weight] of weights) {
    const mm = nets && Object.hasOwn(nets, net) ? nets[net] : 0;
    const vias = net_vias && Object.hasOwn(net_vias, net) ? net_vias[net] : 0;
    critical += mm;
    adjustment += (weight - 1) * (mm + 5 * vias);
  }
  return { ...plain, nets, net_vias, critical, critical_score: route.score + adjustment };
}

export const routedRank = (route: CriticalRoute & { score: number }) => route.critical_score ?? route.score;
