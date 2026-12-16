//! One board per Wasm instance. JS writes inputs and reads outputs in instance memory.
use std::cell::RefCell;
use super::{Board, Grid, Pose, Scratch, Settings, estimate, route_with_feedback};

#[derive(serde::Deserialize)]
struct Input { board: Board, #[serde(default)] settings: Settings }

struct Router { input: Input, grid: Grid, scratch: Scratch, poses: Vec<Pose> }

#[derive(Default)]
struct State { input: Vec<u8>, poses: Vec<f32>, output: Vec<u8>, router: Option<Router> }

thread_local! { static STATE: RefCell<State> = RefCell::new(State::default()); }

#[no_mangle]
extern "C" fn input_ptr(len: usize) -> *mut u8 {
    STATE.with_borrow_mut(|s| { s.input.resize(len, 0); s.input.as_mut_ptr() })
}

#[no_mangle]
extern "C" fn init() -> i32 {
    STATE.with_borrow_mut(|s| {
        match serde_json::from_slice::<Input>(&s.input) {
            Ok(input) => {
                let grid = Grid::new(&input.board, &input.settings);
                s.poses.resize(input.board.parts.len() * 3, 0.0);
                s.router = Some(Router { input, grid, scratch: Scratch::default(), poses: vec![] });
                0
            }
            Err(error) => { s.output = error.to_string().into_bytes(); 1 }
        }
    })
}

#[no_mangle]
extern "C" fn poses_ptr() -> *mut f32 { STATE.with_borrow_mut(|s| s.poses.as_mut_ptr()) }

#[no_mangle]
extern "C" fn run(feedback: i32) -> i32 {
    STATE.with_borrow_mut(|s| {
        let Some(r) = &mut s.router else { return 1 };
        r.poses.clear();
        r.poses.extend(s.poses.chunks_exact(3).map(|p| Pose { x: p[0], y: p[1], rot: p[2] }));
        let Input { board, settings } = &r.input;
        s.output.clear();
        let result = if feedback == 0 {
            serde_json::to_writer(&mut s.output, &estimate(board, &r.grid, &r.poses, settings, &mut r.scratch))
        } else {
            serde_json::to_writer(&mut s.output, &route_with_feedback(board, &r.grid, &r.poses, settings, &mut r.scratch))
        };
        if let Err(error) = result { s.output = error.to_string().into_bytes(); return 1 }
        0
    })
}

#[no_mangle]
extern "C" fn output_ptr() -> *const u8 { STATE.with_borrow(|s| s.output.as_ptr()) }

#[no_mangle]
extern "C" fn output_len() -> usize { STATE.with_borrow(|s| s.output.len()) }
