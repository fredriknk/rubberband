use super::{Grid, PadSite, Scratch, Terminal, FREE, GROUND};

const NO_ISLAND: usize = usize::MAX;

fn root(parent: &mut [usize], mut i: usize) -> usize {
    while parent[i] != i {
        parent[i] = parent[parent[i]];
        i = parent[i];
    }
    i
}

fn join(parent: &mut [usize], a: usize, b: usize) {
    let a = root(parent, a);
    let b = root(parent, b);
    parent[b.max(a)] = a.min(b);
}

/// Reserve short ground escapes where an SMD pad has room for a via.
pub(super) fn fanout(g: &Grid, k: &mut Scratch, pads: &mut Vec<Terminal>) -> (u32, f32) {
    if g.layers < 2 { return (0, 0.0); }
    let plane = g.w * g.h;
    let radius = (1.2 / g.pitch).floor() as i32;
    let mut steps: Vec<_> = (-radius..=radius).flat_map(|y| (-radius..=radius).map(move |x| (x, y)))
        .filter(|&(x, y)| x * x + y * y <= radius * radius).collect();
    steps.sort_by_key(|&(x, y)| x * x + y * y);
    let count = pads.len();
    let mut length = 0.0;
    for i in 0..count {
        let pad = &pads[i];
        if pad.both { continue; }
        let x = (pad.cell % g.w) as i32;
        let y = (pad.cell / g.w) as i32;
        if pads[count..].iter().any(|p| {
            let (u, v) = ((p.cell % g.w) as i32 - x, (p.cell / g.w) as i32 - y);
            u * u + v * v <= (2 * radius) * (2 * radius)
        }) { continue; }
        for &(dx, dy) in &steps {
            let (u, v) = (x + dx, y + dy);
            if u < 0 || v < 0 || u >= g.w as i32 || v >= g.h as i32 { continue; }
            let site = v as usize * g.w + u as usize;
            if ![FREE, GROUND].contains(&k.via_owner[site]) { continue; }
            let span = dx.abs().max(dy.abs()).max(1);
            let stub = |j: i32| {
                let x = x + (j as f32 * dx as f32 / span as f32).round() as i32;
                let y = y + (j as f32 * dy as f32 / span as f32).round() as i32;
                pad.layer * plane + y as usize * g.w + x as usize
            };
            if (0..=span).any(|j| ![FREE, GROUND].contains(&k.owner[stub(j)])) { continue; }
            for j in 0..=span { k.owner[stub(j)] = GROUND; }
            for &(ox, oy) in &g.via_cells {
                let p = ((v + oy) * g.w as i32 + u + ox) as usize;
                for layer in 0..g.layers { k.owner[layer * plane + p] = GROUND; }
            }
            pads.push(Terminal { cell: site, layer: pad.layer, both: true, source: None });
            length += (dx as f32).hypot(dy as f32) * g.pitch;
            break;
        }
    }
    ((pads.len() - count) as u32, length)
}

/// Label the copper left by the signal routes, then bridge islands through plated pads
/// or through a free via site. Count only islands that have ground terminals.
pub(super) fn connect(g: &Grid, k: &Scratch, pads: &[Terminal], feedback: Option<&mut Vec<Vec<PadSite>>>) -> (u32, u32) {
    if pads.is_empty() { return (0, 0); }
    let plane = g.w * g.h;
    let all = plane * g.layers;
    let mut islands = vec![NO_ISLAND; all];
    let mut blocked: Vec<bool> = k.owner.iter().zip(&k.usage).map(|(&o, &u)| {
        (o != FREE && o != GROUND) || u != 0
    }).collect();
    let reach = (g.rules.track / 2.0 + g.rules.clearance) / g.pitch - 0.5;
    let r = reach.ceil().max(0.0) as i32;
    let halo: Vec<_> = (-r..=r).flat_map(|y| (-r..=r).map(move |x| (x, y)))
        .filter(|&(x, y)| (x != 0 || y != 0) && (x * x + y * y) as f32 <= reach * reach)
        .collect();
    if !halo.is_empty() {
        for (cell, _) in k.usage[..all].iter().enumerate().filter(|&(_, &u)| u != 0) {
            let (layer, p) = (cell / plane, cell % plane);
            for &(dx, dy) in &halo {
                let (x, y) = ((p % g.w) as i32 + dx, (p / g.w) as i32 + dy);
                if x >= 0 && y >= 0 && x < g.w as i32 && y < g.h as i32 {
                    blocked[layer * plane + y as usize * g.w + x as usize] = true;
                }
            }
        }
    }

    let mut parent = vec![];
    let mut pending = vec![];
    for start in 0..all {
        if blocked[start] || islands[start] != NO_ISLAND { continue; }
        let island = parent.len();
        parent.push(island);
        islands[start] = island;
        pending.push(start);
        while let Some(cell) = pending.pop() {
            let p = cell % plane;
            let x = p % g.w;
            let mut visit = |next: usize| {
                if !blocked[next] && islands[next] == NO_ISLAND {
                    islands[next] = island;
                    pending.push(next);
                }
            };
            if x > 0 { visit(cell - 1); }
            if x + 1 < g.w { visit(cell + 1); }
            if p >= g.w { visit(cell - g.w); }
            if p + g.w < plane { visit(cell + g.w); }
        }
    }

    let mut contacts = vec![];
    let mut open = 0;
    for pad in pads {
        let mut contact = NO_ISLAND;
        for l in pad.layers(g.layers) {
            let island = islands[l * plane + pad.cell];
            if island == NO_ISLAND { continue; }
            if contact != NO_ISLAND { join(&mut parent, contact, island); }
            contact = island;
        }
        if contact == NO_ISLAND { open += 1; }
        else { contacts.push(contact); }
    }
    let base: Vec<_> = (0..parent.len()).map(|i| root(&mut parent, i)).collect();
    let mut has_pad = vec![false; parent.len()];
    for &island in &contacts { has_pad[base[island]] = true; }
    let before = has_pad.iter().filter(|&&p| p).count() as u32;
    let mut bridges = vec![];
    if before > 1 && g.layers > 1 {
        for p in 0..plane {
            let mut at = (0..g.layers).map(|l| islands[l * plane + p])
                .filter(|&island| island != NO_ISLAND);
            let Some(first) = at.next() else { continue };
            let first_root = root(&mut parent, first);
            if !at.any(|island| root(&mut parent, island) != first_root) { continue; }
            let x = (p % g.w) as i32;
            let y = (p / g.w) as i32;
            let room = g.via_cells.iter().all(|&(dx, dy)| {
                let (u, v) = (x + dx, y + dy);
                u >= 0 && v >= 0 && u < g.w as i32 && v < g.h as i32 && (0..g.layers).all(|l| {
                    let cell = l * plane + v as usize * g.w + u as usize;
                    !blocked[cell]
                })
            });
            if room {
                let first = base[first];
                for l in 1..g.layers {
                    let other = base[islands[l * plane + p]];
                    if root(&mut parent, first) != root(&mut parent, other) {
                        join(&mut parent, first, other);
                        bridges.push((first, other, p));
                    }
                }
            }
        }
    }
    let mut used = vec![false; parent.len()];
    for island in contacts { used[root(&mut parent, island)] = true; }
    let after = used.iter().filter(|&&u| u).count() as u32;
    let missing = (open + after.saturating_sub(1)).min(pads.len() as u32 - 1);
    if let Some(out) = feedback.filter(|_| missing > 0) {
        let mut groups = std::collections::BTreeMap::<_, Vec<_>>::new();
        for pad in pads {
            let Some(site) = pad.site() else { continue };
            let contact = pad.layers(g.layers).map(|l| islands[l * plane + pad.cell]).find(|&i| i != NO_ISLAND);
            if let Some(i) = contact { groups.entry(root(&mut parent, i)).or_default().push(site); }
            else { out.push(vec![site]); }
        }
        let main = groups.iter().max_by_key(|&(&i, pads)| (pads.len(), std::cmp::Reverse(i))).map(|(&i, _)| i);
        out.extend(groups.into_iter().filter(|(i, _)| Some(*i) != main).map(|(_, pads)| pads));
    }

    // Discard stubs into copper with no pads. Distinct sites count once even on a
    // multilayer board where one via can join more than two islands.
    let mut adjacent = vec![vec![]; parent.len()];
    for (i, &(a, b, _)) in bridges.iter().enumerate() {
        adjacent[a].push(i);
        adjacent[b].push(i);
    }
    let mut degree: Vec<_> = adjacent.iter().map(Vec::len).collect();
    let mut leaves: Vec<_> = (0..parent.len()).filter(|&i| degree[i] == 1 && !has_pad[i]).collect();
    let mut keep = vec![true; bridges.len()];
    while let Some(i) = leaves.pop() {
        for &edge in &adjacent[i] {
            if !keep[edge] { continue; }
            keep[edge] = false;
            let (a, b, _) = bridges[edge];
            let next = if a == i { b } else { a };
            degree[next] -= 1;
            if degree[next] == 1 && !has_pad[next] { leaves.push(next); }
        }
    }
    let mut last = NO_ISLAND;
    let mut vias = 0;
    for ((_, _, site), keep) in bridges.into_iter().zip(keep) {
        if keep && site != last {
            last = site;
            vias += 1;
        }
    }
    (missing, vias)
}
