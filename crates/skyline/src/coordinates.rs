use crate::types::{CursorSpeedMode, DisplayBounds};

pub const NORMALIZED_MAX: i32 = 1000;

pub fn normalize_point(pixel_x: i32, pixel_y: i32, display: &DisplayBounds) -> (i32, i32) {
    let rel_x = (pixel_x - display.x) as f64;
    let rel_y = (pixel_y - display.y) as f64;
    let nx = ((rel_x / display.width.max(1) as f64) * NORMALIZED_MAX as f64)
        .round()
        .clamp(0.0, NORMALIZED_MAX as f64) as i32;
    let ny = ((rel_y / display.height.max(1) as f64) * NORMALIZED_MAX as f64)
        .round()
        .clamp(0.0, NORMALIZED_MAX as f64) as i32;
    (nx, ny)
}

pub fn denormalize_point(norm_x: i32, norm_y: i32, display: &DisplayBounds) -> (i32, i32) {
    let cx = norm_x.clamp(0, NORMALIZED_MAX) as f64;
    let cy = norm_y.clamp(0, NORMALIZED_MAX) as f64;
    let px = display.x + ((cx / NORMALIZED_MAX as f64) * display.width as f64).round() as i32;
    let py = display.y + ((cy / NORMALIZED_MAX as f64) * display.height as f64).round() as i32;
    (px, py)
}

pub fn distance(ax: i32, ay: i32, bx: i32, by: i32) -> f64 {
    let dx = (bx - ax) as f64;
    let dy = (by - ay) as f64;
    (dx * dx + dy * dy).sqrt()
}

#[derive(Debug, Clone, Copy)]
pub struct CursorStep {
    pub x: i32,
    pub y: i32,
    pub delay_ms: u64,
}

pub fn build_cursor_path(
    from_x: i32,
    from_y: i32,
    to_x: i32,
    to_y: i32,
    mode: CursorSpeedMode,
) -> Vec<CursorStep> {
    let dist = distance(from_x, from_y, to_x, to_y);
    let (steps, duration_ms, arc) = match mode {
        CursorSpeedMode::Fastest => {
            if dist > 140.0 {
                (3usize, 24u64, 0.04)
            } else {
                (1usize, 0u64, 0.0)
            }
        }
        CursorSpeedMode::Slow => {
            let dur = (dist * 0.55).round().clamp(180.0, 620.0) as u64;
            let st = ((dur / 16) as usize).clamp(10, 36);
            (st, dur, 0.14)
        }
        CursorSpeedMode::Normal => {
            let dur = (dist * 0.20).round().clamp(60.0, 210.0) as u64;
            let st = ((dur / 16) as usize).clamp(4, 14);
            (st, dur, 0.08)
        }
    };

    if steps <= 1 || dist < 2.0 {
        return vec![CursorStep {
            x: to_x,
            y: to_y,
            delay_ms: 0,
        }];
    }

    let fx = from_x as f64;
    let fy = from_y as f64;
    let tx = to_x as f64;
    let ty = to_y as f64;
    let mid_x = (fx + tx) * 0.5;
    let mid_y = (fy + ty) * 0.5;
    let ctrl_x = mid_x - (ty - fy) * arc;
    let ctrl_y = mid_y + (tx - fx) * arc;
    let step_delay = (duration_ms / steps as u64).max(4);

    let mut out = Vec::with_capacity(steps);
    for i in 1..=steps {
        let raw_t = i as f64 / steps as f64;
        let t = 1.0 - (1.0 - raw_t).powi(3);
        let inv = 1.0 - t;
        let x = (inv * inv * fx + 2.0 * inv * t * ctrl_x + t * t * tx).round() as i32;
        let y = (inv * inv * fy + 2.0 * inv * t * ctrl_y + t * t * ty).round() as i32;
        out.push(CursorStep {
            x,
            y,
            delay_ms: step_delay,
        });
    }
    out
}
