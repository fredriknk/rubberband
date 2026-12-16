//! Rough two-or-more-layer grid router. It does not make usable tracks: it ranks placements.
//! Every grid cell holds one track. Nets may share cells at a price that rises each round
//! (negotiated congestion), and whatever still overlaps at the end counts as missing.
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

#[derive(Deserialize, Clone, Copy)]
pub struct Pt { pub x: f32, pub y: f32 }
#[derive(Deserialize, Clone, Copy)]
pub struct Pose { pub x: f32, pub y: f32, pub rot: f32 }
#[derive(Deserialize, Clone, Copy)]
pub struct Rect { pub x0: f32, pub y0: f32, pub x1: f32, pub y1: f32 }
#[derive(Deserialize)]
pub struct Pad { pub net: String, pub x: f32, pub y: f32, pub w: f32, pub h: f32 }
#[derive(Deserialize)]
pub struct Part { pub side: String, pub pads: Vec<Pad>, #[serde(default)] pub through: Vec<Rect> }
#[derive(Deserialize, Clone, Copy)]
pub struct Rules { pub track: f32, pub clearance: f32, pub via: f32 }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub outline: Vec<Pt>,
    #[serde(default)] pub holes: Vec<Vec<Pt>>,
    #[serde(default)] pub edge_clearance: f32,
    #[serde(default)] pub layers: Option<usize>,
    #[serde(default)] pub rules: Option<Rules>,
    pub parts: Vec<Part>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(default)]
pub struct Settings { pub rounds: usize, pub via_cost: f32, pub missing: f32, pub overlap: f32, pub press: f32, pub growth: f32, pub pitch: f32 }
impl Default for Settings {
    fn default() -> Self { Settings { rounds: 12, via_cost: 5.0, missing: 200.0, overlap: 0.0, press: 0.6, growth: 1.6, pitch: 1.0 } }
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct Estimate { pub score: f32, pub unrouted: u32, pub overlaps: u32, pub vias: u32, pub track_mm: f32 }

const FREE: i32 = -1;
const BLOCKED: i32 = -2;
const D: [(i32, i32, f32); 8] = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
    (1, 1, 1.4142), (1, -1, 1.4142), (-1, 1, 1.4142), (-1, -1, 1.4142)];

/// The part of the problem that no placement changes.
pub struct Grid {
    x0: f32, y0: f32, pitch: f32, w: usize, h: usize, layers: usize,
    edge: Vec<bool>,
    rules: Rules,
    /// Net number of every pad, or None when the pour or nothing connects it.
    nets: Vec<Vec<Option<u32>>>,
    net_count: usize,
}

fn inside(ring: &[Pt], x: f32, y: f32) -> bool {
    let mut hit = false;
    let mut j = ring.len() - 1;
    for i in 0..ring.len() {
        let (a, b) = (ring[i], ring[j]);
        if (a.y > y) != (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x { hit = !hit; }
        j = i;
    }
    hit
}

fn near(ring: &[Pt], x: f32, y: f32, d: f32) -> bool {
    (0..ring.len()).any(|i| {
        let (a, b) = (ring[i], ring[(i + 1) % ring.len()]);
        let (dx, dy) = (b.x - a.x, b.y - a.y);
        let t = (((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy).max(1e-9)).clamp(0.0, 1.0);
        let (u, v) = (a.x + t * dx - x, a.y + t * dy - y);
        u * u + v * v < d * d
    })
}

/// The same words route.py looks for when it chooses the net to pour.
fn is_ground(net: &str) -> bool {
    net.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|w| ["gnd", "agnd", "dgnd", "pgnd", "vss"].iter().any(|g| w.eq_ignore_ascii_case(g)))
}

impl Grid {
    pub fn new(board: &Board, s: &Settings) -> Grid {
        let rules = board.rules.unwrap_or(Rules { track: 0.2, clearance: 0.2, via: 0.6 });
        let pitch = (rules.track + rules.clearance) * s.pitch;
        let xs = || board.outline.iter().map(|p| p.x);
        let ys = || board.outline.iter().map(|p| p.y);
        let (x0, x1) = (xs().fold(f32::MAX, f32::min), xs().fold(f32::MIN, f32::max));
        let (y0, y1) = (ys().fold(f32::MAX, f32::min), ys().fold(f32::MIN, f32::max));
        let (w, h) = (((x1 - x0) / pitch) as usize + 1, ((y1 - y0) / pitch) as usize + 1);
        let keep = board.edge_clearance.max(rules.clearance) + rules.track / 2.0;
        let mut edge = vec![false; w * h];
        for j in 0..h {
            for i in 0..w {
                let (x, y) = (x0 + i as f32 * pitch, y0 + j as f32 * pitch);
                edge[j * w + i] = !inside(&board.outline, x, y) || near(&board.outline, x, y, keep)
                    || board.holes.iter().any(|r| inside(r, x, y) || near(r, x, y, keep));
            }
        }
        let mut count: HashMap<&str, usize> = HashMap::new();
        for pad in board.parts.iter().flat_map(|p| &p.pads) { *count.entry(&pad.net).or_default() += 1; }
        let pour = count.iter().filter(|(n, _)| is_ground(n)).max_by_key(|(n, c)| (**c, std::cmp::Reverse(**n))).map(|(n, _)| *n);
        let mut ids: HashMap<&str, u32> = HashMap::new();
        let mut nets = vec![];
        for p in &board.parts {
            nets.push(p.pads.iter().map(|q| {
                if q.net.is_empty() || Some(q.net.as_str()) == pour || count[q.net.as_str()] < 2 { return None; }
                let next = ids.len() as u32;
                Some(*ids.entry(&q.net).or_insert(next))
            }).collect());
        }
        Grid { x0, y0, pitch, w, h, layers: board.layers.unwrap_or(2).clamp(1, 8), edge, rules, nets, net_count: ids.len() }
    }

    fn cells(&self, quad: &Turned, grow: f32, mut f: impl FnMut(usize, bool)) {
        let (hw, hh) = (quad.hw + grow, quad.hh + grow);
        let (ex, ey) = (hw * quad.c.abs() + hh * quad.s.abs(), hw * quad.s.abs() + hh * quad.c.abs());
        let lo = |v: f32, o: f32| (((v - o) / self.pitch).ceil().max(0.0)) as usize;
        let hi = |v: f32, o: f32, n: usize| (((v - o) / self.pitch).floor() + 1.0).clamp(0.0, n as f32) as usize;
        for j in lo(quad.y - ey, self.y0)..hi(quad.y + ey, self.y0, self.h) {
            for i in lo(quad.x - ex, self.x0)..hi(quad.x + ex, self.x0, self.w) {
                let (dx, dy) = (self.x0 + i as f32 * self.pitch - quad.x, self.y0 + j as f32 * self.pitch - quad.y);
                let (u, v) = ((dx * quad.c - dy * quad.s).abs(), (dx * quad.s + dy * quad.c).abs());
                if u <= hw && v <= hh { f(j * self.w + i, u <= quad.hw && v <= quad.hh); }
            }
        }
    }

    fn nearest(&self, x: f32, y: f32) -> usize {
        let i = ((x - self.x0) / self.pitch).round().clamp(0.0, self.w as f32 - 1.0) as usize;
        let j = ((y - self.y0) / self.pitch).round().clamp(0.0, self.h as f32 - 1.0) as usize;
        j * self.w + i
    }
}

/// A rectangle in the plane, turned like its part.
struct Turned { x: f32, y: f32, hw: f32, hh: f32, c: f32, s: f32 }
impl Turned {
    fn new(pose: &Pose, x: f32, y: f32, hw: f32, hh: f32) -> Turned {
        let a = pose.rot.to_radians();
        let (s, c) = a.sin_cos();
        Turned { x: pose.x + x * c + y * s, y: pose.y - x * s + y * c, hw, hh, c, s }
    }
}

struct Item { f: f32, g: f32, at: u32 }
impl PartialEq for Item { fn eq(&self, o: &Self) -> bool { self.f == o.f } }
impl Eq for Item {}
impl PartialOrd for Item { fn partial_cmp(&self, o: &Self) -> Option<Ordering> { Some(self.cmp(o)) } }
impl Ord for Item { fn cmp(&self, o: &Self) -> Ordering { o.f.total_cmp(&self.f).then(o.at.cmp(&self.at)) } }

#[derive(Default, Clone)]
struct Route { cells: Vec<u32>, vias: u32, mm: f32, failed: u32 }

struct Terminal { cell: usize, both: bool, layer: usize }

/// Buffers kept between layouts.
#[derive(Default)]
pub struct Scratch { owner: Vec<i32>, usage: Vec<u16>, history: Vec<f32>, cost: Vec<f32>, from: Vec<u32>, seen: Vec<u32>, stamp: u32, heap: BinaryHeap<Item>, goal: Vec<u32>, tree: Vec<u32> }

pub fn estimate(board: &Board, g: &Grid, poses: &[Pose], s: &Settings, k: &mut Scratch) -> Estimate {
    let (plane, all) = (g.w * g.h, g.w * g.h * g.layers);
    k.owner.clear();
    for _ in 0..g.layers { k.owner.extend(g.edge.iter().map(|&e| if e { BLOCKED } else { FREE })); }
    k.usage.clear(); k.usage.resize(all, 0);
    k.history.clear(); k.history.resize(all, 0.0);
    k.cost.resize(all, 0.0); k.from.resize(all, 0);
    k.seen.clear(); k.seen.resize(all, 0); k.stamp = 0;
    k.goal.clear(); k.goal.resize(all, 0);
    k.tree.clear(); k.tree.resize(all, 0);

    let halo = g.rules.clearance + g.rules.track / 2.0;
    let mut terminals: Vec<Vec<Terminal>> = (0..g.net_count).map(|_| vec![]).collect();
    // First the halos, then the copper itself, so a pad always owns its own cells.
    for copper in [false, true] {
        for (i, part) in board.parts.iter().enumerate() {
            let side = if part.side == "B" { g.layers - 1 } else { 0 };
            for (n, pad) in part.pads.iter().enumerate() {
                let both = part.through.iter().any(|t| pad.x > t.x0 && pad.x < t.x1 && pad.y > t.y0 && pad.y < t.y1);
                let quad = Turned::new(&poses[i], pad.x, pad.y, pad.w / 2.0, pad.h / 2.0);
                let net = g.nets[i][n];
                let mine = net.map_or(BLOCKED, |v| v as i32);
                let range = if both { 0..g.layers } else { side..side + 1 };
                for layer in range {
                    let owner = &mut k.owner[layer * plane..(layer + 1) * plane];
                    g.cells(&quad, if copper { 0.0 } else { halo }, |c, own| {
                        if copper { if own { owner[c] = mine; } }
                        else if owner[c] == FREE { owner[c] = mine; }
                        else if owner[c] != mine { owner[c] = BLOCKED; }
                    });
                    if copper { owner[g.nearest(quad.x, quad.y)] = mine; }
                }
                if copper { if let Some(net) = net {
                    terminals[net as usize].push(Terminal { cell: g.nearest(quad.x, quad.y), both, layer: side });
                } }
            }
            if !copper {
                for t in &part.through {
                    if part.pads.iter().any(|p| p.x > t.x0 && p.x < t.x1 && p.y > t.y0 && p.y < t.y1) { continue; }
                    let quad = Turned::new(&poses[i], (t.x0 + t.x1) / 2.0, (t.y0 + t.y1) / 2.0, (t.x1 - t.x0) / 2.0, (t.y1 - t.y0) / 2.0);
                    for layer in 0..g.layers { g.cells(&quad, halo, |c, _| k.owner[layer * plane + c] = BLOCKED); }
                }
            }
        }
    }

    let span = |t: &[Terminal]| {
        let x = t.iter().map(|t| t.cell % g.w); let y = t.iter().map(|t| t.cell / g.w);
        x.clone().max().unwrap_or(0) - x.min().unwrap_or(0) + y.clone().max().unwrap_or(0) - y.min().unwrap_or(0)
    };
    let mut order: Vec<usize> = (0..g.net_count).filter(|&n| terminals[n].len() > 1).collect();
    order.sort_by_key(|&n| (span(&terminals[n]), n));
    // How far a via reaches into the neighbouring tracks, in cells.
    let reach = ((g.rules.via / 2.0 + g.rules.clearance + g.rules.track / 2.0) / g.pitch - 0.5).max(0.0);
    let r = reach.ceil() as i32;
    let via_cells: Vec<(i32, i32)> = (-r..=r).flat_map(|y| (-r..=r).map(move |x| (x, y)))
        .filter(|&(x, y)| ((x * x + y * y) as f32).sqrt() <= reach.max(0.1)).collect();

    let mut routes: Vec<Route> = vec![Route::default(); g.net_count];
    let mut press = s.press;
    for round in 0..s.rounds {
        let mut changed = false;
        for &n in &order {
            if round > 0 && !routes[n].cells.iter().any(|&c| k.usage[c as usize] > 1) { continue; }
            for &c in &routes[n].cells { k.usage[c as usize] -= 1; }
            routes[n] = route(g, k, n as i32, &terminals[n], &via_cells, press, s.via_cost);
            for &c in &routes[n].cells { k.usage[c as usize] += 1; }
            changed = true;
        }
        if !changed { break; }
        for c in 0..all { if k.usage[c] > 1 { k.history[c] += 0.4 * (k.usage[c] - 1) as f32; } }
        press *= s.growth;
    }
    let overlaps = k.usage.iter().filter(|&&u| u > 1).count() as u32;
    // Take out the worst net until nothing overlaps.
    let mut missing: u32 = routes.iter().map(|r| r.failed).sum();
    loop {
        let worst = order.iter().map(|&n| (routes[n].cells.iter().filter(|&&c| k.usage[c as usize] > 1).count(), n)).max();
        match worst {
            Some((hits, n)) if hits > 0 => {
                for &c in &routes[n].cells { k.usage[c as usize] -= 1; }
                routes[n].cells.clear();
                missing += 1;
            }
            _ => break,
        }
    }
    let vias: u32 = routes.iter().map(|r| r.vias).sum();
    let mm: f32 = routes.iter().map(|r| r.mm).sum();
    Estimate { score: mm + 5.0 * vias as f32 + s.missing * missing as f32 + s.overlap * overlaps as f32, unrouted: missing, overlaps, vias, track_mm: mm }
}

/// Grow a tree from the first pad, always to the pad that is cheapest to reach.
fn route(g: &Grid, k: &mut Scratch, net: i32, pads: &[Terminal], via_cells: &[(i32, i32)], press: f32, via_cost: f32) -> Route {
    let plane = g.w * g.h;
    let mark = net as u32 + 1;
    let mut out = Route::default();
    let mut waiting: Vec<bool> = pads.iter().map(|_| true).collect();
    let mut tree: Vec<u32> = vec![];
    let at = |t: &Terminal, l: usize| (l * plane + t.cell) as u32;
    let layers_of = |t: &Terminal| if t.both { 0..g.layers } else { t.layer..t.layer + 1 };
    // Nets are routed many times, so the goal marks carry a fresh number each time.
    k.stamp += 1;
    let goal_mark = k.stamp;
    for t in pads { for l in layers_of(t) { k.goal[at(t, l) as usize] = goal_mark; } }
    let join = |k: &mut Scratch, tree: &mut Vec<u32>, waiting: &mut Vec<bool>, cell: usize| {
        for (i, t) in pads.iter().enumerate() {
            if waiting[i] && t.cell == cell % plane && (t.both || t.layer == cell / plane) {
                waiting[i] = false;
                for l in layers_of(t) { k.goal[at(t, l) as usize] = 0; tree.push(at(t, l)); }
            }
        }
    };
    join(k, &mut tree, &mut waiting, at(&pads[0], pads[0].layer) as usize);
    while waiting.iter().any(|&w| w) {
        k.stamp += 1;
        let stamp = k.stamp;
        let (mut bx0, mut by0, mut bx1, mut by1) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
        for (t, _) in pads.iter().zip(&waiting).filter(|(_, w)| **w) {
            let (x, y) = ((t.cell % g.w) as i32, (t.cell / g.w) as i32);
            bx0 = bx0.min(x); bx1 = bx1.max(x); by0 = by0.min(y); by1 = by1.max(y);
        }
        let ahead = |x: i32, y: i32| {
            let (dx, dy) = ((bx0 - x).max(x - bx1).max(0) as f32, (by0 - y).max(y - by1).max(0) as f32);
            (dx.max(dy) + 0.4142 * dx.min(dy)) * g.pitch
        };
        k.heap.clear();
        for &c in &tree {
            let c = c as usize;
            if k.seen[c] == stamp { continue; }
            k.seen[c] = stamp; k.cost[c] = 0.0; k.from[c] = c as u32;
            let p = c % plane;
            k.heap.push(Item { f: ahead((p % g.w) as i32, (p / g.w) as i32), g: 0.0, at: c as u32 });
        }
        let mut found = None;
        while let Some(Item { g: cost, at, .. }) = k.heap.pop() {
            let c = at as usize;
            if cost > k.cost[c] { continue; }
            if k.goal[c] == goal_mark { found = Some(c); break; }
            let (layer, p) = (c / plane, c % plane);
            let (x, y) = ((p % g.w) as i32, (p / g.w) as i32);
            for &(dx, dy, len) in &D {
                let (u, v) = (x + dx, y + dy);
                if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 { continue; }
                let q = layer * plane + v as usize * g.w + u as usize;
                if k.owner[q] != FREE && k.owner[q] != net { continue; }
                let step = len * g.pitch * (1.0 + k.history[q]) * (1.0 + press * k.usage[q] as f32);
                push(k, q, cost + step, c, stamp, ahead(u, v));
            }
            // A via goes through the whole board, so it needs room on every layer.
            let mut room = 0.0;
            let free = via_cells.iter().all(|&(dx, dy)| {
                let (u, v) = (x + dx, y + dy);
                if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 { return false; }
                (0..g.layers).all(|l| {
                    let q = l * plane + v as usize * g.w + u as usize;
                    room += press * k.usage[q] as f32 * (1.0 + k.history[q]);
                    k.owner[q] == FREE || k.owner[q] == net
                })
            });
            if free {
                for l in (0..g.layers).filter(|&l| l != layer) {
                    push(k, l * plane + p, cost + via_cost + room * g.pitch, c, stamp, ahead(x, y));
                }
            }
        }
        let Some(mut c) = found else {
            // Walled in. Count it, drop one pad and go on with the others.
            out.failed += 1;
            let i = waiting.iter().position(|&w| w).unwrap();
            waiting[i] = false;
            for l in layers_of(&pads[i]) { k.goal[at(&pads[i], l) as usize] = 0; }
            continue;
        };
        join(k, &mut tree, &mut waiting, c);
        while k.from[c] as usize != c {
            let before = k.from[c] as usize;
            tree.push(c as u32);
            let (p, q) = (c % plane, before % plane);
            if p == q {
                out.vias += 1;
                for &(dx, dy) in via_cells {
                    let at = (p as i32 + dy * g.w as i32 + dx) as usize;
                    for l in 0..g.layers { out.cells.push((l * plane + at) as u32); }
                }
            } else {
                let diagonal = p % g.w != q % g.w && p / g.w != q / g.w;
                out.mm += g.pitch * if diagonal { 1.4142 } else { 1.0 };
            }
            c = before;
        }
    }
    for t in pads { for l in layers_of(t) { k.goal[at(t, l) as usize] = 0; } }
    out.cells.extend(tree);
    // One net counts once per cell.
    out.cells.retain(|&c| { let fresh = k.tree[c as usize] != mark; k.tree[c as usize] = mark; fresh });
    for &c in &out.cells { k.tree[c as usize] = 0; }
    out
}

fn push(k: &mut Scratch, q: usize, cost: f32, from: usize, stamp: u32, ahead: f32) {
    if k.seen[q] == stamp && k.cost[q] <= cost { return; }
    k.seen[q] = stamp; k.cost[q] = cost; k.from[q] = from as u32;
    k.heap.push(Item { f: cost + ahead, g: cost, at: q as u32 });
}
