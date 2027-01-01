#[cfg_attr(not(any(target_os = "macos", test)), allow(unused_imports))]
use super::*;

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct MacosHitTestResult {
    pub(super) window_id: u32,
    pub(super) pid: Option<i64>,
}

#[cfg(target_os = "macos")]
mod skylight_api {
    use super::MacosHitTestResult;
    use std::ffi::c_void;
    use std::sync::OnceLock;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    type SLSMainConnectionIDFn = unsafe extern "C" fn() -> i32;
    type SLSFindWindowAndOwnerFn = unsafe extern "C" fn(
        cid: i32,
        zero1: i32,
        one_filter: i32,
        zero2: i32,
        point: *const CGPoint,
        out_local_point: *mut CGPoint,
        out_window_id: *mut u32,
        out_owner_cid: *mut i32,
    ) -> i32;
    type SLSConnectionGetPIDFn = unsafe extern "C" fn(cid: i32, out_pid: *mut libc::pid_t) -> i32;

    struct SkyLightSymbols {
        main_connection_id: Option<SLSMainConnectionIDFn>,
        find_window_and_owner: Option<SLSFindWindowAndOwnerFn>,
        connection_get_pid: Option<SLSConnectionGetPIDFn>,
    }

    // Function pointers loaded once from the system SkyLight framework are safe to share.
    unsafe impl Send for SkyLightSymbols {}
    unsafe impl Sync for SkyLightSymbols {}

    const SKYLIGHT_PATH: &[u8] =
        b"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight\0";

    fn load_symbols() -> &'static SkyLightSymbols {
        static SYMS: OnceLock<SkyLightSymbols> = OnceLock::new();
        SYMS.get_or_init(|| unsafe {
            let handle = libc::dlopen(SKYLIGHT_PATH.as_ptr().cast(), libc::RTLD_LAZY);
            if handle.is_null() {
                return SkyLightSymbols {
                    main_connection_id: None,
                    find_window_and_owner: None,
                    connection_get_pid: None,
                };
            }
            let sym = |name: &[u8]| -> *mut c_void { libc::dlsym(handle, name.as_ptr().cast()) };
            let main_ptr = sym(b"SLSMainConnectionID\0");
            let find_ptr = sym(b"SLSFindWindowAndOwner\0");
            let pid_ptr = sym(b"SLSConnectionGetPID\0");
            SkyLightSymbols {
                main_connection_id: if main_ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, SLSMainConnectionIDFn>(
                        main_ptr,
                    ))
                },
                find_window_and_owner: if find_ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, SLSFindWindowAndOwnerFn>(
                        find_ptr,
                    ))
                },
                connection_get_pid: if pid_ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, SLSConnectionGetPIDFn>(
                        pid_ptr,
                    ))
                },
            }
        })
    }

    pub(super) fn query(x: f64, y: f64) -> Option<MacosHitTestResult> {
        let syms = load_symbols();
        let main_fn = syms.main_connection_id?;
        let find_fn = syms.find_window_and_owner?;
        let cid = unsafe { main_fn() };
        if cid == 0 {
            return None;
        }
        let pt = CGPoint { x, y };
        let mut local_pt = CGPoint { x: 0.0, y: 0.0 };
        let mut wid: u32 = 0;
        let mut owner_cid: i32 = 0;
        let rc = unsafe { find_fn(cid, 0, 0, 0, &pt, &mut local_pt, &mut wid, &mut owner_cid) };
        if rc != 0 || wid == 0 {
            return None;
        }
        let pid = if owner_cid != 0 {
            syms.connection_get_pid.and_then(|get_pid| {
                let mut raw_pid: libc::pid_t = 0;
                if unsafe { get_pid(owner_cid, &mut raw_pid) } == 0 && raw_pid > 0 {
                    Some(raw_pid as i64)
                } else {
                    None
                }
            })
        } else {
            None
        };
        Some(MacosHitTestResult { window_id: wid, pid })
    }
}

#[cfg(target_os = "macos")]
pub(super) fn query_macos_hit_test_window(x: f64, y: f64) -> Option<MacosHitTestResult> {
    skylight_api::query(x, y)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn resolve_macos_target_window_screen_point_with_hit_test<F>(
    details: &[MacosWindowDetail],
    app: &str,
    coord_x: f64,
    coord_y: f64,
    coords_are_screen: bool,
    bundle_pid: Option<i64>,
    hit_test: F,
) -> Result<(f64, f64), &'static str>
where
    F: FnOnce(f64, f64) -> Option<MacosHitTestResult>,
{
    if !coord_x.is_finite() || !coord_y.is_finite() {
        return Err("invalid_click_coordinates");
    }
    let matched_idx = details
        .iter()
        .position(|d| {
            d.bounds.layer == 0
                && d.bounds.width > 0.0
                && d.bounds.height > 0.0
                && app_name_matches_owner(&d.bounds.owner_name, app)
        })
        .or_else(|| {
            bundle_pid.and_then(|pid| {
                details.iter().position(|d| {
                    d.bounds.layer == 0
                        && d.bounds.width > 0.0
                        && d.bounds.height > 0.0
                        && d.bounds.pid == pid
                })
            })
        })
        .ok_or("window_not_found")?;
    let matched = &details[matched_idx];
    let (screen_x, screen_y) = if coords_are_screen {
        if coord_x < matched.bounds.x
            || coord_y < matched.bounds.y
            || coord_x > matched.bounds.x + matched.bounds.width
            || coord_y > matched.bounds.y + matched.bounds.height
        {
            return Err("coords_out_of_window");
        }
        (coord_x, coord_y)
    } else {
        if coord_x < 0.0
            || coord_y < 0.0
            || coord_x > matched.bounds.width
            || coord_y > matched.bounds.height
        {
            return Err("coords_out_of_window");
        }
        (matched.bounds.x + coord_x, matched.bounds.y + coord_y)
    };
    if matched.window_id > 0 {
        if let Some(hit) = hit_test(screen_x, screen_y) {
            if hit.window_id > 0 {
                return if hit.window_id == matched.window_id {
                    Ok((screen_x, screen_y))
                } else {
                    Err("window_occluded")
                };
            }
        }
    }
    // Fail closed via the legacy CGWindowList bounding-box scan when hit-testing is unavailable
    // or the target window snapshot lacks a window ID.
    for front in &details[..matched_idx] {
        let b = &front.bounds;
        if b.layer < 0 || b.alpha <= 0.01 || b.width <= 0.0 || b.height <= 0.0 {
            continue;
        }
        if screen_x >= b.x
            && screen_x <= b.x + b.width
            && screen_y >= b.y
            && screen_y <= b.y + b.height
        {
            return Err("window_occluded");
        }
    }
    Ok((screen_x, screen_y))
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn macos_point_hits_expected_pid_with_hit_test(
    details: &[MacosWindowDetail],
    cx: f64,
    cy: f64,
    expected_pid: i64,
    hit_test: Option<MacosHitTestResult>,
) -> bool {
    if expected_pid <= 0 {
        return false;
    }
    if let Some(hit) = hit_test {
        if hit.window_id > 0 {
            if let Some(entry) = details.iter().find(|d| d.window_id == hit.window_id) {
                return entry.bounds.pid == expected_pid;
            }
            return hit.pid.is_some_and(|pid| pid > 0 && pid == expected_pid);
        }
    }
    for d in details {
        if d.bounds.layer < 0
            || d.bounds.alpha <= 0.01
            || d.bounds.width <= 0.0
            || d.bounds.height <= 0.0
        {
            continue;
        }
        let in_bounds = cx >= d.bounds.x
            && cx <= d.bounds.x + d.bounds.width
            && cy >= d.bounds.y
            && cy <= d.bounds.y + d.bounds.height;
        if in_bounds {
            return d.bounds.pid == expected_pid;
        }
    }
    false
}
