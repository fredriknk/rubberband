import { bounds, enters } from './constraint-geometry.ts';
import { boxCorners } from './geometry.ts';
import { edgeRuns, connectorRails, nearestRail } from './rails.ts';
import type { Rail } from './rails.ts';
import type { Board, Box, Part, Pose, Pt } from './types.ts';
import type { PartRole } from './roles.ts';

export interface Antenna {
  part: number;
  box: Box;
  keepout: Box;
  strips: { box: Box; hard: boolean }[];
  rails: Rail[];
}

function antennaEnd(p: Part, box: Box) {
  const pads = {
    x0: Math.min(...p.pads.map(q => q.x - q.w / 2)), x1: Math.max(...p.pads.map(q => q.x + q.w / 2)),
    y0: Math.min(...p.pads.map(q => q.y - q.h / 2)), y1: Math.max(...p.pads.map(q => q.y + q.h / 2)),
  };
  const ends = [
    { gap: pads.x0 - box.x1, facing: { x: -1, y: 0 }, front: -box.x0 },
    { gap: box.x0 - pads.x1, facing: { x: 1, y: 0 }, front: box.x1 },
    { gap: pads.y0 - box.y1, facing: { x: 0, y: -1 }, front: -box.y0 },
    { gap: box.y0 - pads.y1, facing: { x: 0, y: 1 }, front: box.y1 },
  ];
  return ends.sort((a, b) => b.gap - a.gap)[0];
}

export function antennaMargins(board: Board, roles: PartRole[], margin: number): Antenna[] {
  const runs = edgeRuns(board.outline);
  return board.parts.flatMap((part, i) => {
    if (!['antenna-module', 'antenna'].includes(roles[i].role)) return [];
    const candidates = part.antennaKeepout ? [part.antennaKeepout] :
      [...board.ruleAreas?.filter(r => r.owner === part.id && r.box).map(r => r.box!) ?? [], ...part.through ?? []];
    const keepout = candidates.filter(b => antennaEnd(part, b).gap >= -0.05)
      .sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0))[0];
    if (!keepout || !part.pads.length) return [];
    const { facing, front } = antennaEnd(part, keepout);
    const box = { ...keepout };
    if (facing.x) { box.y0 -= margin; box.y1 += margin; }
    else { box.x0 -= margin; box.x1 += margin; }
    const human = board.starts.human;
    const strips = marginStrips(box, keepout).map(box => ({ box,
      hard: !board.parts.some((p, j) => i !== j && bodyEnters(box, human[i], p, human[j])),
    }));
    const overhang = Math.max(0, (part.beyond ?? 0) - 0.3);
    let rails = connectorRails(runs, { ...part, connector: { facing, front, overhang } });
    // Keep an already installed module on its edge when the edge has a rail.
    const at = human[i], matching = rails.filter(r => Math.abs(Math.sin((at.rot - r.rot) * Math.PI / 360)) < 0.01);
    const installed = nearestRail(matching, at);
    if (installed && installed.distance <= 0.6) rails = [installed.rail];
    return [{ part: i, box, keepout, strips, rails }];
  });
}

/** Test only the extension. The original area has its own placement rules. */
export function partsInMargin(box: Box, keepout: Box, at: Pose, other: Part, pose: Pose): boolean {
  return marginStrips(box, keepout).some(strip => bodyEnters(strip, at, other, pose));
}

export function bodyEnters(box: Box, at: Pose, other: Part, pose: Pose): boolean {
  if (Math.abs(at.x - pose.x) + Math.abs(at.y - pose.y) >
      2 * (Math.max(Math.abs(box.x0), Math.abs(box.x1), Math.abs(box.y0), Math.abs(box.y1)) +
           Math.max(Math.abs(other.body.x0), Math.abs(other.body.x1), Math.abs(other.body.y0), Math.abs(other.body.y1)))) return false;
  const body = other.body, inset = 0.01;
  if (body.x1 - body.x0 <= 2 * inset || body.y1 - body.y0 <= 2 * inset) return false;
  const quad = boxCorners(pose, { x0: body.x0 + inset, y0: body.y0 + inset, x1: body.x1 - inset, y1: body.y1 - inset });
  const q = bounds(quad);
  const points = boxCorners(at, box), s = bounds(points);
  return q.x0 < s.x1 && q.x1 > s.x0 && q.y0 < s.y1 && q.y1 > s.y0 && enters(points, quad);
}

export function marginStrips(box: Box, keepout: Box): Box[] {
  return [
    { ...box, x1: keepout.x0 }, { ...box, x0: keepout.x1 },
    { ...keepout, y0: box.y0, y1: keepout.y0 }, { ...keepout, y0: keepout.y1, y1: box.y1 },
  ].filter(b => b.x0 < b.x1 && b.y0 < b.y1);
}
