//! Reads {"board": ..., "layouts": [[pose, ...], ...], "settings": {...}} and prints one estimate per layout.
use rough_router::{estimate, route_with_feedback, Board, Estimate, Grid, Pose, Routing, Scratch, Settings};
use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(serde::Deserialize)]
struct Input { board: Board, layouts: Vec<Vec<Pose>>, #[serde(default)] settings: Settings, threads: Option<usize>, #[serde(default)] feedback: bool }

#[derive(serde::Serialize)]
#[serde(untagged)]
enum Output { Estimate(Estimate), Routing(Routing) }

fn main() {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).expect("no input");
    let input: Input = serde_json::from_str(&text).unwrap_or_else(|e| { eprintln!("error: {e}"); std::process::exit(1) });
    if let Some(bad) = input.layouts.iter().find(|l| l.len() != input.board.parts.len()) {
        eprintln!("error: a layout has {} poses for {} parts", bad.len(), input.board.parts.len());
        std::process::exit(1);
    }
    let grid = Grid::new(&input.board, &input.settings);
    let next = AtomicUsize::new(0);
    let threads = input.threads.unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get())).clamp(1, input.layouts.len().max(1));
    let mut out: Vec<(usize, Output)> = std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..threads).map(|_| scope.spawn(|| {
            let (mut scratch, mut done) = (Scratch::default(), vec![]);
            loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(poses) = input.layouts.get(i) else { return done };
                let result = if input.feedback {
                    Output::Routing(route_with_feedback(&input.board, &grid, poses, &input.settings, &mut scratch))
                } else {
                    Output::Estimate(estimate(&input.board, &grid, poses, &input.settings, &mut scratch))
                };
                done.push((i, result));
            }
        })).collect();
        jobs.into_iter().flat_map(|j| j.join().unwrap()).collect()
    });
    out.sort_by_key(|(i, _)| *i);
    println!("{}", serde_json::to_string(&out.into_iter().map(|(_, e)| e).collect::<Vec<_>>()).unwrap());
}
