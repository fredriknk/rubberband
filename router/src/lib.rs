//! Rough two-or-more-layer grid router. It does not make usable tracks: it ranks placements.
//! Nets may share grid cells at a price that rises each round. The estimate also considers
//! ground fill and how much room pads have to escape into open copper.
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

mod ground;
#[cfg(target_arch = "wasm32")]
mod wasm;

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
pub struct Settings {
    pub rounds: usize, pub via_cost: f32, pub missing: f32, pub overlap: f32,
    pub press: f32, pub growth: f32, pub pitch: f32, pub heuristic: f32,
    pub ground: bool, pub rounded: bool, pub phase: f32, pub stitch: bool,
    /// Scoring weights are separate from the costs that guide the path search.
    pub via_weight: f32, pub ground_missing: f32, pub crowding_weight: f32, pub pin_pressure_weight: f32,
}
impl Default for Settings {
    fn default() -> Self {
        Settings { rounds: 10, via_cost: 5.0, missing: 15.0, overlap: 0.0, press: 0.6,
            growth: 1.6, pitch: 1.0, heuristic: 1.05, ground: true, rounded: true, phase: 0.5,
            stitch: true, via_weight: 10.0, ground_missing: 30.0, crowding_weight: 12.0,
            pin_pressure_weight: 35.0 }
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Estimate {
    pub score: f32, pub unrouted: u32, pub overlaps: u32, pub vias: u32, pub track_mm: f32,
    pub ground_open: u32, pub ground_vias: u32, pub crowding: f32, pub pin_pressure: f32,
}

#[derive(Serialize, Debug)]
pub struct Jam {
    pub x: f32, pub y: f32, pub layer: usize,
    /// Extra cell uses summed over all negotiation rounds.
    pub strength: u32,
    /// Peak excess converted to millimetres at the grid pitch.
    pub missing_mm: f32,
}

#[derive(Serialize, Debug)]
pub struct PadSite { pub x: f32, pub y: f32, pub layer: usize, pub part: usize, pub pad: usize }

#[derive(Serialize, Debug, Default)]
pub struct Feedback {
    pub pitch: f32,
    pub jams: Vec<Jam>,
    pub walled_pads: Vec<PadSite>,
    pub ground_islands: Vec<Vec<PadSite>>,
}

#[derive(Serialize, Debug)]
pub struct Routing { pub estimate: Estimate, pub feedback: Feedback }

const FREE: i32 = -1;
const BLOCKED: i32 = -2;
const GROUND: i32 = -3;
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
    ground: Vec<Vec<bool>>,
    plated: Vec<Vec<bool>>,
    keepouts: Vec<Vec<Rect>>,
    via_cells: Vec<(i32, i32)>,
    via_edge: Vec<bool>,
}

fn inside(ring: &[Pt], x: f32, y: f32) -> bool {
    let mut hit = false;
    let mut j = ring.len().saturating_sub(1);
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
        .any(|w| ["gnd", "agnd", "dgnd", "pgnd", "vss", "earth"].iter().any(|g| w.eq_ignore_ascii_case(g)))
}

impl Grid {
    pub fn new(board: &Board, s: &Settings) -> Grid {
        let rules = board.rules.unwrap_or(Rules { track: 0.2, clearance: 0.2, via: 0.6 });
        let pitch = (rules.track + rules.clearance) * s.pitch;
        let xs = || board.outline.iter().map(|p| p.x);
        let ys = || board.outline.iter().map(|p| p.y);
        let (x0, x1) = (xs().fold(f32::MAX, f32::min), xs().fold(f32::MIN, f32::max));
        let (y0, y1) = (ys().fold(f32::MAX, f32::min), ys().fold(f32::MIN, f32::max));
        let (x0, y0) = (x0 - s.phase * pitch, y0 - s.phase * pitch);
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
        let pour = count.iter().filter(|(n, _)| is_ground(n)).min_by_key(|(n, c)| {
            (std::cmp::Reverse(**c), n.to_ascii_lowercase(), **n)
        }).map(|(n, _)| *n);
        let mut ids: HashMap<&str, u32> = HashMap::new();
        let mut nets = vec![];
        for p in &board.parts {
            nets.push(p.pads.iter().map(|q| {
                if q.net.is_empty() || Some(q.net.as_str()) == pour || count[q.net.as_str()] < 2 { return None; }
                let next = ids.len() as u32;
                Some(*ids.entry(&q.net).or_insert(next))
            }).collect());
        }
        let ground = board.parts.iter().map(|p| {
            p.pads.iter().map(|q| Some(q.net.as_str()) == pour).collect()
        }).collect();
        // The exporter records both drilled pads and keepout rectangles in "through".
        // A larger keepout can also cover a pad, so check the rectangle's size and center.
        let drilled = |t: &Rect, p: &Pad| {
            ((t.x0 + t.x1) / 2.0 - p.x).abs() <= 0.05
                && ((t.y0 + t.y1) / 2.0 - p.y).abs() <= 0.05
                && t.x1 - t.x0 <= p.w + 0.05 && t.y1 - t.y0 <= p.h + 0.05
        };
        let plated = board.parts.iter().map(|p| {
            p.pads.iter().map(|q| !q.net.is_empty() && p.through.iter().any(|t| drilled(t, q))).collect()
        }).collect();
        let keepouts = board.parts.iter().map(|p| {
            p.through.iter().copied().filter(|t| !p.pads.iter().any(|q| drilled(t, q) && !q.net.is_empty())).collect()
        }).collect();
        let reach = ((rules.via / 2.0 + rules.clearance + rules.track / 2.0) / pitch - 0.5).max(0.0);
        let r = reach.ceil() as i32;
        let via_cells = (-r..=r).flat_map(|y| (-r..=r).map(move |x| (x, y)))
            .filter(|&(x, y)| (x * x + y * y) as f32 <= reach * reach).collect::<Vec<_>>();
        let via_edge = (0..w*h).map(|p| {
            let (x, y) = ((p % w) as i32, (p / w) as i32);
            via_cells.iter().any(|&(dx, dy)| {
                let (u, v) = (x + dx, y + dy);
                u < 0 || v < 0 || u >= w as i32 || v >= h as i32 || edge[v as usize * w + u as usize]
            })
        }).collect();
        Grid { x0, y0, pitch, w, h, layers: board.layers.unwrap_or(2).clamp(1, 8),
            edge, rules, nets, net_count: ids.len(), ground, plated, keepouts, via_cells, via_edge }
    }

    fn cells(&self, quad: &Turned, grow: f32, rounded: bool, mut f: impl FnMut(usize, bool)) {
        let (hw, hh) = (quad.hw + grow, quad.hh + grow);
        let (ex, ey) = (hw * quad.c.abs() + hh * quad.s.abs(), hw * quad.s.abs() + hh * quad.c.abs());
        let lo = |v: f32, o: f32| (((v - o) / self.pitch).ceil().max(0.0)) as usize;
        let hi = |v: f32, o: f32, n: usize| (((v - o) / self.pitch).floor() + 1.0).clamp(0.0, n as f32) as usize;
        for j in lo(quad.y - ey, self.y0)..hi(quad.y + ey, self.y0, self.h) {
            for i in lo(quad.x - ex, self.x0)..hi(quad.x + ex, self.x0, self.w) {
                let (dx, dy) = (self.x0 + i as f32 * self.pitch - quad.x, self.y0 + j as f32 * self.pitch - quad.y);
                let (u, v) = ((dx * quad.c - dy * quad.s).abs(), (dx * quad.s + dy * quad.c).abs());
                if u > hw || v > hh { continue; }
                if rounded && (u - quad.hw).max(0.0).powi(2) + (v - quad.hh).max(0.0).powi(2) > grow * grow { continue; }
                f(j * self.w + i, u <= quad.hw && v <= quad.hh);
            }
        }
    }

    fn nearest(&self, x: f32, y: f32) -> usize {
        let i = ((x - self.x0) / self.pitch).round().clamp(0.0, self.w as f32 - 1.0) as usize;
        let j = ((y - self.y0) / self.pitch).round().clamp(0.0, self.h as f32 - 1.0) as usize;
        j * self.w + i
    }

    fn position(&self, cell: usize) -> Pt {
        Pt { x: self.x0 + (cell % self.w) as f32 * self.pitch,
            y: self.y0 + (cell % (self.w * self.h) / self.w) as f32 * self.pitch }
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

struct Copper {
    x: f32, y: f32, hw: f32, hh: f32, part: usize, layer: usize,
}

/// Nearby copper from different footprints leaves less room for tracks and vias to escape.
/// Compare the pad bounds in board coordinates, independent of how they snap to this grid.
fn crowding(pads: &mut [Copper]) -> f32 {
    const RANGE: f32 = 0.75;
    pads.sort_by(|a, b| (a.x - a.hw).total_cmp(&(b.x - b.hw)));
    let mut cost = 0.0;
    for (i, a) in pads.iter().enumerate() {
        for b in &pads[i + 1..] {
            let dx = (b.x - b.hw) - (a.x + a.hw);
            if dx >= RANGE { break; }
            if a.part == b.part || a.layer != b.layer { continue; }
            let dy = (b.y - a.y).abs() - (a.hh + b.hh);
            if dy >= RANGE { continue; }
            let gap = dx.max(0.0).hypot(dy.max(0.0));
            cost += (1.0 - gap / RANGE).max(0.0).powi(2);
        }
    }
    cost
}

struct Item { f: f32, g: f32, at: u32 }
impl PartialEq for Item { fn eq(&self, o: &Self) -> bool { self.f == o.f } }
impl Eq for Item {}
impl PartialOrd for Item { fn partial_cmp(&self, o: &Self) -> Option<Ordering> { Some(self.cmp(o)) } }
impl Ord for Item { fn cmp(&self, o: &Self) -> Ordering { o.f.total_cmp(&self.f).then(o.at.cmp(&self.at)) } }

#[derive(Default, Clone)]
struct Route { cells: Vec<u32>, vias: u32, mm: f32, failed: u32 }

struct Terminal { cell: usize, both: bool, layer: usize, source: Option<(usize, usize, Pt)> }

impl Terminal {
    fn layers(&self, layers: usize) -> std::ops::Range<usize> {
        if self.both { 0..layers } else { self.layer..self.layer + 1 }
    }

    fn site(&self) -> Option<PadSite> {
        self.source.map(|(part, pad, Pt { x, y })| PadSite { x, y, part, pad, layer: self.layer })
    }
}

/// Buffers kept between layouts.
#[derive(Default)]
pub struct Scratch {
    owner: Vec<i32>, via_owner: Vec<i32>, usage: Vec<u16>, history: Vec<u32>, via_load: Vec<i32>,
    cost: Vec<f32>, from: Vec<u32>, seen: Vec<u32>, stamp: u32, heap: BinaryHeap<Item>, goal: Vec<u32>, tree: Vec<u32>,
    peak: Vec<u16>,
}

/// Combine pad clearance over the via footprint once, before any net searches.
fn via_owners(g: &Grid, k: &mut Scratch) {
    let plane = g.w * g.h;
    k.via_owner.clear();
    k.via_owner.extend(g.via_edge.iter().map(|&e| if e { BLOCKED } else { FREE }));
    for (q, &owner) in k.owner.iter().enumerate() {
        let p = q % plane;
        if owner == FREE || g.edge[p] { continue; }
        let (x, y) = ((p % g.w) as i32, (p / g.w) as i32);
        for &(dx, dy) in &g.via_cells {
            let (u, v) = (x + dx, y + dy);
            if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 { continue; }
            let at = &mut k.via_owner[v as usize * g.w + u as usize];
            if *at == FREE { *at = owner; }
            else if *at != owner { *at = BLOCKED; }
        }
    }
}

fn update_via_load(g: &Grid, load: &mut [i32], cell: usize, delta: i32) {
    if g.layers == 1 { return; }
    let p = cell % (g.w * g.h);
    let (x, y) = ((p % g.w) as i32, (p / g.w) as i32);
    for &(dx, dy) in &g.via_cells {
        let (u, v) = (x + dx, y + dy);
        if u >= 0 && v >= 0 && u < g.w as i32 && v < g.h as i32 {
            load[v as usize * g.w + u as usize] += delta;
        }
    }
}

fn change_usage(g: &Grid, k: &mut Scratch, cells: &[u32], delta: i32) {
    for &c in cells {
        let c = c as usize;
        k.usage[c] = (k.usage[c] as i32 + delta) as u16;
        // One extra use costs 1 + 0.4 * history, in fifths of a cost unit.
        update_via_load(g, &mut k.via_load, c, delta * (5 + 2 * k.history[c] as i32));
    }
}

/// Nearby obstacles matter most at a pad that has few ways to escape.
fn pin_pressure(g: &Grid, k: &Scratch, terminals: &[Vec<Terminal>]) -> f32 {
    let plane = g.w * g.h;
    let radius = (1.5 / g.pitch).ceil() as i32;
    let mut pressure = 0.0;
    for (net, pads) in terminals.iter().enumerate() {
        for pad in pads {
            let (x, y) = ((pad.cell % g.w) as i32, (pad.cell / g.w) as i32);
            let mut room = 0.0;
            let mut foreign = 0.0;
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    let dist = ((dx * dx + dy * dy) as f32).sqrt() * g.pitch;
                    if dist > 1.5 { continue; }
                    let weight = 1.5 - dist;
                    room += weight;
                    let (u, v) = (x + dx, y + dy);
                    if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 {
                        foreign += weight;
                        continue;
                    }
                    let q = v as usize * g.w + u as usize;
                    let owner = k.owner[pad.layer * plane + q];
                    if owner != FREE && owner != net as i32 { foreign += weight; }
                }
            }
            pressure += (foreign / room).powi(3);
        }
    }
    pressure
}

pub fn estimate(board: &Board, g: &Grid, poses: &[Pose], s: &Settings, k: &mut Scratch) -> Estimate {
    calculate(board, g, poses, s, k, None)
}

pub fn route_with_feedback(board: &Board, g: &Grid, poses: &[Pose], s: &Settings, k: &mut Scratch) -> Routing {
    let mut feedback = Feedback { pitch: g.pitch, ..Feedback::default() };
    let estimate = calculate(board, g, poses, s, k, Some(&mut feedback));
    Routing { estimate, feedback }
}

fn calculate(board: &Board, g: &Grid, poses: &[Pose], s: &Settings, k: &mut Scratch, mut feedback: Option<&mut Feedback>) -> Estimate {
    let (plane, all) = (g.w * g.h, g.w * g.h * g.layers);
    k.owner.clear();
    for _ in 0..g.layers { k.owner.extend(g.edge.iter().map(|&e| if e { BLOCKED } else { FREE })); }
    k.usage.clear(); k.usage.resize(all, 0);
    k.history.clear(); k.history.resize(all, 0);
    k.via_load.clear(); k.via_load.resize(plane, 0);
    k.cost.resize(all, 0.0); k.from.resize(all, 0);
    k.seen.clear(); k.seen.resize(all, 0); k.stamp = 0;
    k.goal.clear(); k.goal.resize(all, 0);
    k.tree.clear(); k.tree.resize(all, 0);
    if feedback.is_some() { k.peak.clear(); k.peak.resize(all, 0); }

    let halo = g.rules.clearance + g.rules.track / 2.0;
    let mut terminals: Vec<Vec<Terminal>> = (0..g.net_count).map(|_| vec![]).collect();
    let mut ground = vec![];
    let mut pads = vec![];
    // First the halos, then the copper itself, so a pad always owns its own cells.
    for copper in [false, true] {
        for (i, part) in board.parts.iter().enumerate() {
            let side = if part.side == "B" { g.layers - 1 } else { 0 };
            for (n, pad) in part.pads.iter().enumerate() {
                let both = g.plated[i][n];
                let quad = Turned::new(&poses[i], pad.x, pad.y, pad.w / 2.0, pad.h / 2.0);
                let net = g.nets[i][n];
                let is_ground = s.ground && g.ground[i][n];
                let mine = if is_ground { GROUND } else { net.map_or(BLOCKED, |v| v as i32) };
                let range = if both { 0..g.layers } else { side..side + 1 };
                for layer in range {
                    let owner = &mut k.owner[layer * plane..(layer + 1) * plane];
                    g.cells(&quad, if copper { 0.0 } else { halo }, s.rounded, |c, own| {
                        if g.edge[c] { return; }
                        if copper { if own { owner[c] = mine; } }
                        else if owner[c] == FREE { owner[c] = mine; }
                        else if owner[c] != mine { owner[c] = BLOCKED; }
                    });
                    let center = g.nearest(quad.x, quad.y);
                    if copper && !g.edge[center] { owner[center] = mine; }
                }
                if copper {
                    pads.push(Copper { x: quad.x, y: quad.y,
                        hw: quad.hw * quad.c.abs() + quad.hh * quad.s.abs(),
                        hh: quad.hw * quad.s.abs() + quad.hh * quad.c.abs(),
                        part: i, layer: side });
                    let terminal = Terminal { cell: g.nearest(quad.x, quad.y), both, layer: side,
                        source: feedback.is_some().then_some((i, n, Pt { x: quad.x, y: quad.y })) };
                    if let Some(net) = net { terminals[net as usize].push(terminal); }
                    else if is_ground { ground.push(terminal); }
                }
            }
            if !copper {
                for t in &g.keepouts[i] {
                    let quad = Turned::new(&poses[i], (t.x0 + t.x1) / 2.0, (t.y0 + t.y1) / 2.0, (t.x1 - t.x0) / 2.0, (t.y1 - t.y0) / 2.0);
                    for layer in 0..g.layers { g.cells(&quad, halo, s.rounded, |c, _| k.owner[layer * plane + c] = BLOCKED); }
                }
            }
        }
    }

    via_owners(g, k);
    let pin_pressure = pin_pressure(g, k, &terminals);
    let crowding = crowding(&mut pads);
    let (stitched, stubs) = if s.stitch {
        let result = crate::ground::fanout(g, k, &mut ground);
        via_owners(g, k);
        result
    } else { (0, 0.0) };
    let span = |t: &[Terminal]| {
        let x = t.iter().map(|t| t.cell % g.w); let y = t.iter().map(|t| t.cell / g.w);
        x.clone().max().unwrap_or(0) - x.min().unwrap_or(0) + y.clone().max().unwrap_or(0) - y.min().unwrap_or(0)
    };
    let mut order: Vec<usize> = (0..g.net_count).filter(|&n| terminals[n].len() > 1).collect();
    order.sort_by_key(|&n| (span(&terminals[n]), n));
    let mut routes: Vec<Route> = vec![Route::default(); g.net_count];
    let mut press = s.press;
    for round in 0..s.rounds {
        let mut changed = false;
        for &n in &order {
            if round > 0 && !routes[n].cells.iter().any(|&c| k.usage[c as usize] > 1) { continue; }
            change_usage(g, k, &routes[n].cells, -1);
            routes[n] = route(g, k, n as i32, &terminals[n], press, s, feedback.as_deref_mut().map(|f| &mut f.walled_pads));
            change_usage(g, k, &routes[n].cells, 1);
            changed = true;
        }
        if !changed { break; }
        for c in 0..all {
            if k.usage[c] <= 1 { continue; }
            let excess = (k.usage[c] - 1) as u32;
            k.history[c] += excess;
            if feedback.is_some() { k.peak[c] = k.peak[c].max(excess as u16); }
            update_via_load(g, &mut k.via_load, c, 2 * excess as i32 * k.usage[c] as i32);
        }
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
    if let Some(f) = feedback.as_deref_mut() {
        for (cell, &strength) in k.history.iter().enumerate().filter(|&(_, &strength)| strength > 0) {
            let Pt { x, y } = g.position(cell);
            f.jams.push(Jam { x, y, layer: cell / plane, strength, missing_mm: g.pitch * k.peak[cell] as f32 });
        }
        f.walled_pads.sort_by_key(|p| (p.part, p.pad));
        f.walled_pads.dedup_by_key(|p| (p.part, p.pad));
    }
    let (ground_open, ground_vias) = crate::ground::connect(g, k, &ground, feedback.map(|f| &mut f.ground_islands));
    let ground_vias = ground_vias + stitched;
    let vias: u32 = routes.iter().map(|r| r.vias).sum::<u32>() + ground_vias;
    let mm: f32 = routes.iter().map(|r| r.mm).sum::<f32>() + stubs;
    // Grid opens are noisy. Use smaller penalties and include the risk from pin access
    // and tight copper spacing, which can still hurt the full router on a clean grid.
    let score = mm + s.via_weight * vias as f32 + s.missing * missing as f32
        + s.ground_missing * ground_open as f32 + s.overlap * overlaps as f32
        + s.crowding_weight * crowding + s.pin_pressure_weight * pin_pressure;
    Estimate { score, unrouted: missing + ground_open, overlaps, vias, track_mm: mm,
        ground_open, ground_vias, crowding, pin_pressure }
}

/// Grow a tree from the first pad, always to the pad that is cheapest to reach.
fn route(g: &Grid, k: &mut Scratch, net: i32, pads: &[Terminal], press: f32, s: &Settings, mut walled: Option<&mut Vec<PadSite>>) -> Route {
    let plane = g.w * g.h;
    let mark = net as u32 + 1;
    let mut out = Route::default();
    let mut waiting: Vec<bool> = pads.iter().map(|_| true).collect();
    let mut tree: Vec<u32> = vec![];
    let at = |t: &Terminal, l: usize| (l * plane + t.cell) as u32;
    let layers_of = |t: &Terminal| t.layers(g.layers);
    // Nets are routed many times, so the goal marks carry a fresh number each time.
    k.stamp += 1;
    let goal_mark = k.stamp;
    for t in pads { for l in layers_of(t) {
        let cell = at(t, l) as usize;
        if k.owner[cell] == net { k.goal[cell] = goal_mark; }
    } }
    let join = |k: &mut Scratch, tree: &mut Vec<u32>, waiting: &mut Vec<bool>, cell: usize| {
        for (i, t) in pads.iter().enumerate() {
            if waiting[i] && t.cell == cell % plane && (t.both || t.layer == cell / plane) {
                waiting[i] = false;
                for l in layers_of(t) {
                    let cell = at(t, l) as usize;
                    k.goal[cell] = 0;
                    if k.owner[cell] == net { tree.push(cell as u32); }
                }
            }
        }
    };
    if let Some(t) = pads.iter().find(|t| k.owner[at(t, t.layer) as usize] == net) {
        join(k, &mut tree, &mut waiting, at(t, t.layer) as usize);
    }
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
            (dx.max(dy) + 0.4142 * dx.min(dy)) * g.pitch * s.heuristic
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
        let mut visited = 0;
        while let Some(Item { g: cost, at, .. }) = k.heap.pop() {
            let c = at as usize;
            if cost > k.cost[c] { continue; }
            visited += 1;
            if k.goal[c] == goal_mark { found = Some(c); break; }
            let (layer, p) = (c / plane, c % plane);
            let (x, y) = ((p % g.w) as i32, (p / g.w) as i32);
            for &(dx, dy, len) in &D {
                let (u, v) = (x + dx, y + dy);
                if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 { continue; }
                let q = layer * plane + v as usize * g.w + u as usize;
                if k.owner[q] != FREE && k.owner[q] != net { continue; }
                let step = len * g.pitch
                    * (1.0 + 0.4 * k.history[q] as f32) * (1.0 + press * k.usage[q] as f32);
                push(k, q, cost + step, c, stamp, ahead(u, v));
            }
            // A via goes through the whole board, so it needs room on every layer.
            if g.layers > 1 && (k.via_owner[p] == FREE || k.via_owner[p] == net) {
                let room = 0.2 * press * k.via_load[p] as f32;
                for l in (0..g.layers).filter(|&l| l != layer) {
                    push(k, l * plane + p, cost + s.via_cost + room * g.pitch, c, stamp, ahead(x, y));
                }
            }
        }
        let Some(mut c) = found else {
            // The search exhausted the tree's component, so none of these pads can join it.
            out.failed += waiting.iter().filter(|&&w| w).count().min(pads.len() - 1) as u32;
            if let Some(sites) = walled.as_deref_mut() {
                // A tiny reached component points to the source pad instead of the pads it cannot reach.
                let small = visited <= 12 && !tree.is_empty();
                sites.extend(pads.iter().zip(&waiting).filter(|&(_, &waiting)| waiting != small).filter_map(|(pad, _)| pad.site()));
            }
            break;
        };
        join(k, &mut tree, &mut waiting, c);
        while k.from[c] as usize != c {
            let before = k.from[c] as usize;
            tree.push(c as u32);
            let (p, q) = (c % plane, before % plane);
            if p == q {
                out.vias += 1;
                // Later branches can leave this plated barrel on any copper layer.
                if g.layers > 2 {
                    for l in 0..g.layers { tree.push((l * plane + p) as u32); }
                }
                for &(dx, dy) in &g.via_cells {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn part(net: &str, x: f32, y: f32, w: f32, h: f32) -> (Part, Pose) {
        (Part { side: "F".into(),
            pads: vec![Pad { net: net.into(), x: 0.0, y: 0.0, w, h }],
            through: vec![] }, Pose { x, y, rot: 0.0 })
    }

    fn layout(parts: Vec<(Part, Pose)>, layers: usize) -> (Board, Vec<Pose>) {
        let (parts, poses) = parts.into_iter().unzip();
        let outline = [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)]
            .map(|(x, y)| Pt { x, y }).into();
        (Board { outline, holes: vec![], edge_clearance: 0.0, layers: Some(layers),
            rules: None, parts }, poses)
    }

    fn run(parts: Vec<(Part, Pose)>, layers: usize) -> Estimate {
        let (board, poses) = layout(parts, layers);
        let s = Settings { ground: true, ..Settings::default() };
        estimate(&board, &Grid::new(&board, &s), &poses, &s, &mut Scratch::default())
    }

    #[test]
    fn two_pads_connect() {
        let est = run(vec![part("signal", 2.0, 5.0, 0.5, 0.5), part("signal", 8.0, 5.0, 0.5, 0.5)], 2);
        assert_eq!(est, Estimate { score: 6.000001, track_mm: 6.000001, ..Estimate::default() });
    }

    #[test]
    fn wall_forces_vias() {
        let est = run(vec![
            part("signal", 2.0, 5.0, 0.5, 0.5), part("signal", 8.0, 5.0, 0.5, 0.5),
            part("", 5.0, 5.0, 0.8, 10.0),
        ], 2);
        assert_eq!((est.unrouted, est.vias), (0, 2));
    }

    #[test]
    fn blocked_pad_is_missing() {
        let (board, poses) = layout(vec![part("signal", 2.0, 5.0, 0.5, 0.5), part("signal", 0.0, 5.0, 0.3, 0.3)], 2);
        let s = Settings::default();
        let result = route_with_feedback(&board, &Grid::new(&board, &s), &poses, &s, &mut Scratch::default());
        assert_eq!(result.estimate.unrouted, 1);
        assert_eq!(result.feedback.walled_pads.len(), 1);
        assert_eq!(result.feedback.walled_pads[0].part, 1);
    }

    #[test]
    fn ground_islands_need_a_connection() {
        let split = || vec![
            part("GND", 2.0, 5.0, 0.5, 0.5), part("GND", 8.0, 5.0, 0.5, 0.5),
            part("", 5.0, 5.0, 0.8, 10.0),
        ];
        let one = run(split(), 1);
        assert_eq!((one.ground_open, one.ground_vias), (1, 0));
        let two = run(split(), 2);
        assert_eq!((two.ground_open, two.ground_vias), (0, 2));
        let (board, poses) = layout(split(), 1);
        let s = Settings::default();
        let result = route_with_feedback(&board, &Grid::new(&board, &s), &poses, &s, &mut Scratch::default());
        assert_eq!(result.estimate, one);
        assert_eq!(result.feedback.ground_islands.len(), 1);
        assert_eq!(result.feedback.ground_islands[0][0].part, 1);
    }

    #[test]
    fn negotiation_reports_accumulated_jams_without_changing_estimate() {
        let (board, poses) = layout(vec![
            part("a", 2.0, 5.0, 0.5, 0.5), part("a", 8.0, 5.0, 0.5, 0.5),
            part("b", 5.0, 2.0, 0.5, 0.5), part("b", 5.0, 8.0, 0.5, 0.5),
        ], 1);
        let s = Settings::default();
        let grid = Grid::new(&board, &s);
        let mut scratch = Scratch::default();
        let result = route_with_feedback(&board, &grid, &poses, &s, &mut scratch);
        assert_eq!(result.estimate, estimate(&board, &grid, &poses, &s, &mut scratch));
        let total: u32 = result.feedback.jams.iter().map(|j| j.strength).sum();
        assert!(total > result.estimate.overlaps);
        assert!(result.feedback.jams.iter().all(|j| j.layer == 0 && j.missing_mm >= grid.pitch));
    }

    #[test]
    fn same_layout_reuses_scratch_deterministically() {
        let (board, mut poses) = layout(vec![
            part("signal", 2.0, 5.0, 0.5, 0.5), part("signal", 8.0, 5.0, 0.5, 0.5),
            part("", 5.0, 5.0, 0.8, 10.0),
        ], 2);
        let s = Settings::default();
        let grid = Grid::new(&board, &s);
        let mut scratch = Scratch::default();
        let first = estimate(&board, &grid, &poses, &s, &mut scratch);
        poses[2].y += 7.0;
        let moved = estimate(&board, &grid, &poses, &s, &mut scratch);
        assert_ne!(first, moved);
        poses[2].y -= 7.0;
        assert_eq!(first, estimate(&board, &grid, &poses, &s, &mut scratch));
    }
}
