use super::*;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn append_ocu_diagnostic_note(payload: &mut ComputerUseResultPayload, note: &str) {
    if let Some(ref mut err) = payload.error {
        if !err.is_empty() {
            err.push('\n');
        }
        err.push_str(note);
        let (cut, _) = truncate_utf8_bytes(err, COMPUTER_USE_MAX_ERROR_BYTES);
        *err = cut;
    }
    payload.content.push(json!({ "type": "text", "text": note }));
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn trigger_linux_desktop_a11y_self_heal_with<FSpawn>(
    tool: &str,
    payload: &mut ComputerUseResultPayload,
    coord: &Arc<LinuxDesktopA11yCoordination>,
    enabled: bool,
    spawn_repair: FSpawn,
) -> bool
where
    FSpawn: FnOnce(Arc<LinuxDesktopA11yCoordination>),
{
    if !enabled {
        return false;
    }
    if tool != "accessibility_tree" && tool != "get_app_state" {
        return false;
    }
    if !is_linux_at_spi_accessibility_failure(payload) {
        return false;
    }
    match coord.peek_cached_status() {
        CachedLinuxDesktopA11yStatus::NotApplicable
        | CachedLinuxDesktopA11yStatus::AlreadyRepaired {
            version: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION,
        } => false,
        CachedLinuxDesktopA11yStatus::CapReached {
            last_reason,
            manual_hint,
        } => {
            let reason_suffix = last_reason
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            append_ocu_diagnostic_note(
                payload,
                &format!(
                    "[imcodes] Managed Linux desktop AT-SPI2 auto-repair reached max retry limit{reason_suffix}. Run manually: {manual_hint}"
                ),
            );
            false
        }
        CachedLinuxDesktopA11yStatus::Unknown
        | CachedLinuxDesktopA11yStatus::AlreadyRepaired { .. } => {
            if coord
                .repair_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                eprintln!(
                    "imcodes-edge: triggering background linux_desktop_a11y_repair after {tool} failure"
                );
                spawn_repair(Arc::clone(coord));
                append_ocu_diagnostic_note(
                    payload,
                    "[imcodes] Legacy managed Linux desktop missing AT-SPI2/D-Bus; background self-heal check triggered (applies once idle — retry shortly).",
                );
                true
            } else {
                append_ocu_diagnostic_note(
                    payload,
                    "[imcodes] Managed Linux desktop AT-SPI2 background self-heal is already running — retry shortly.",
                );
                false
            }
        }
    }
}

pub(super) async fn wait_cancel_changed(rx: &mut watch::Receiver<u64>) {
    if rx.has_changed().unwrap_or(false) {
        return;
    }
    if rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

// ---------------------------------------------------------------------------
// Active Desktop User & Graphical Session Context (Linux / macOS / Windows)
// ---------------------------------------------------------------------------

#[cfg(all(unix, any(target_os = "linux", test)))]
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(super) struct LinuxDesktopContext {
    pub(super) user: Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    pub(super) env: HashMap<String, String>,
    pub(super) has_graphical_display: bool,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub(super) enum LinuxX11ProbeStatus {
    Dead,
    AliveAuthRequired,
    AnonymousOk,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(super) struct LinuxX11SocketInfo {
    pub(super) display_num: u32,
    pub(super) uid: u32,
    pub(super) status: LinuxX11ProbeStatus,
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
impl LinuxX11SocketInfo {
    pub(super) fn is_alive(&self) -> bool {
        matches!(
            self.status,
            LinuxX11ProbeStatus::AliveAuthRequired | LinuxX11ProbeStatus::AnonymousOk
        )
    }

    pub(super) fn is_anonymous_ok(&self) -> bool {
        self.status == LinuxX11ProbeStatus::AnonymousOk
    }
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
pub(super) fn is_usable_x11_socket(s: &LinuxX11SocketInfo, managed_display: Option<u32>) -> bool {
    if !s.is_alive() {
        return false;
    }
    if s.uid > 0 && s.uid < 65534 {
        return true;
    }
    s.uid == 0 && managed_display == Some(s.display_num)
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(super) struct LinuxRunUserSessionInfo {
    pub(super) uid: u32,
    pub(super) has_bus: bool,
    pub(super) wayland_sockets: Vec<String>,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(super) struct LinuxDesktopSessionPlan {
    pub(super) user: Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    pub(super) display: Option<String>,
    pub(super) wayland_display: Option<String>,
    pub(super) xdg_runtime_dir: Option<String>,
    pub(super) clear_inherited_display_env: bool,
    pub(super) managed_display_selected: bool,
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
pub(super) fn parse_x11_display_number(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let after_colon = trimmed.rsplit(':').next()?;
    let num_part = after_colon.split('.').next()?;
    if num_part.is_empty() {
        return None;
    }
    num_part.parse::<u32>().ok()
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
pub(super) fn parse_local_x11_display_number(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(':') {
        let num_part = rest.split('.').next()?;
        return (!num_part.is_empty())
            .then(|| num_part.parse::<u32>().ok())
            .flatten();
    }
    if let Some(rest) = trimmed.strip_prefix("unix:") {
        if let Some(sock_rest) = rest.strip_prefix("/tmp/.X11-unix/X") {
            return (!sock_rest.is_empty())
                .then(|| sock_rest.parse::<u32>().ok())
                .flatten();
        }
        let num_part = rest.split('.').next()?;
        return (!num_part.is_empty())
            .then(|| num_part.parse::<u32>().ok())
            .flatten();
    }
    if let Some(sock_rest) = trimmed.strip_prefix("/tmp/.X11-unix/X") {
        return (!sock_rest.is_empty())
            .then(|| sock_rest.parse::<u32>().ok())
            .flatten();
    }
    None
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
pub(super) fn parse_run_user_runtime_dir_uid(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed.strip_prefix("/run/user/")?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    rest.parse::<u32>().ok()
}

#[cfg(any(target_os = "linux", test))]
#[allow(clippy::too_many_arguments, dead_code)]
pub(super) fn resolve_linux_desktop_session_with<FLookupUid, FLookupName, FHostUser>(
    is_root: bool,
    current_uid: u32,
    require_graphical_user: bool,
    allow_headless_unprivileged: bool,
    env_display: Option<&str>,
    env_wayland: Option<&str>,
    env_xdg_runtime_dir: Option<&str>,
    managed_display: Option<u32>,
    managed_user: Option<&str>,
    x11_sockets: &[LinuxX11SocketInfo],
    run_user_sessions: &[LinuxRunUserSessionInfo],
    bound_user: Option<&str>,
    lookup_uid: FLookupUid,
    lookup_name: FLookupName,
    host_unambiguous_user: FHostUser,
) -> Result<LinuxDesktopSessionPlan, &'static str>
where
    FLookupUid: Fn(u32) -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    FLookupName: Fn(&str) -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    FHostUser: Fn() -> Option<String>,
{
    let env_display_clean = env_display.map(str::trim).filter(|s| !s.is_empty());
    let env_wayland_clean = env_wayland.map(str::trim).filter(|s| !s.is_empty());

    if !is_root {
        let user = lookup_uid(current_uid);
        let managed_user_matches_current = managed_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .is_some_and(|m_name| {
                user.as_ref()
                    .is_some_and(|u| u.name == m_name)
                    || lookup_name(m_name).is_some_and(|p| p.uid == current_uid)
            });
        let is_accessible_by_current_non_root = |s: &LinuxX11SocketInfo| -> bool {
            is_usable_x11_socket(s, managed_display)
                && (s.uid == current_uid
                    || s.is_anonymous_ok()
                    || (s.uid == 0
                        && managed_display == Some(s.display_num)
                        && managed_user_matches_current))
        };
        let display = if let Some(raw_disp) = env_display_clean {
            if parse_x11_display_number(raw_disp).is_none() {
                return Err("linux_no_active_desktop_user");
            }
            if let Some(num) = parse_local_x11_display_number(raw_disp) {
                let Some(_sock) = x11_sockets
                    .iter()
                    .find(|s| s.display_num == num && is_accessible_by_current_non_root(s))
                else {
                    return Err("linux_no_active_desktop_user");
                };
                Some(raw_disp.to_string())
            } else {
                Some(raw_disp.to_string())
            }
        } else {
            managed_display
                .and_then(|m| {
                    x11_sockets.iter().find(|s| {
                        s.display_num == m
                            && s.uid == current_uid
                            && is_usable_x11_socket(s, managed_display)
                    })
                })
                .or_else(|| {
                    x11_sockets
                        .iter()
                        .find(|s| s.uid == current_uid && is_usable_x11_socket(s, managed_display))
                })
                .or_else(|| {
                    managed_display.and_then(|m| {
                        x11_sockets
                            .iter()
                            .find(|s| s.display_num == m && is_accessible_by_current_non_root(s))
                    })
                })
                .or_else(|| {
                    x11_sockets
                        .iter()
                        .find(|s| is_usable_x11_socket(s, managed_display) && s.is_anonymous_ok())
                })
                .map(|s| format!(":{}", s.display_num))
        };
        let managed_display_selected = managed_display.is_some_and(|m| {
            display
                .as_deref()
                .and_then(parse_local_x11_display_number)
                == Some(m)
        });
        let sess = run_user_sessions.iter().find(|s| s.uid == current_uid);
        let wayland_display = if managed_display_selected {
            None
        } else {
            env_wayland_clean
                .map(ToString::to_string)
                .or_else(|| sess.and_then(|s| s.wayland_sockets.first().cloned()))
        };
        let xdg_runtime_dir = sess.map(|s| format!("/run/user/{}", s.uid));
        let has_graphical = display.is_some() || wayland_display.is_some();
        if require_graphical_user && !has_graphical {
            return Err("linux_no_active_desktop_user");
        }
        return Ok(LinuxDesktopSessionPlan {
            user,
            display,
            wayland_display,
            xdg_runtime_dir,
            clear_inherited_display_env: false,
            managed_display_selected,
        });
    }

    // Helper: pick an X11 socket + matching Wayland/XDG info belonging strictly to the SAME UID.
    // When a managed X11 display is selected (whose XDG_RUNTIME_DIR may switch away from `/run/user/<uid>`),
    // omit relative Wayland names from `/run/user/<uid>` so clients do not look up the wrong runtime dir.
    let session_for_uid_and_x11 = |prof: crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile,
                                   disp: Option<String>,
                                   managed_display_selected: bool|
     -> LinuxDesktopSessionPlan {
        let sess = run_user_sessions.iter().find(|s| s.uid == prof.uid);
        let wayland = if managed_display_selected {
            None
        } else {
            env_wayland_clean
                .and_then(|w| {
                    sess.and_then(|s| s.wayland_sockets.iter().find(|ws| ws.as_str() == w).cloned())
                })
                .or_else(|| sess.and_then(|s| s.wayland_sockets.first().cloned()))
        };
        let xdg = sess.map(|s| format!("/run/user/{}", s.uid));
        LinuxDesktopSessionPlan {
            user: Some(prof),
            display: disp,
            wayland_display: wayland,
            xdg_runtime_dir: xdg,
            clear_inherited_display_env: true,
            managed_display_selected,
        }
    };

    // Resolve the target non-root user for an accessible root-owned managed X11 display (:99).
    let resolve_managed_root_display_user =
        || -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile> {
            if let Some(m_user) = managed_user
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "root")
            {
                if let Some(prof) = lookup_name(m_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            if let Some(b_user) = bound_user
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "root")
            {
                if let Some(prof) = lookup_name(b_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            let human_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
                .iter()
                .filter(|s| (1000..65534).contains(&s.uid))
                .collect();
            if human_sessions.len() == 1 {
                if let Some(prof) =
                    lookup_uid(human_sessions[0].uid).filter(|p| p.uid > 0 && p.uid < 65534)
                {
                    return Some(prof);
                }
            }
            if let Some(h_user) = host_unambiguous_user() {
                if let Some(prof) = lookup_name(&h_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            for fallback in [
                crate::remote_desktop::linux_desktop::LINUX_FALLBACK_DESKTOP_USER,
                "nobody",
            ] {
                if let Some(prof) = lookup_name(fallback).filter(|p| p.uid > 0) {
                    return Some(prof);
                }
            }
            None
        };

    // 1. Explicit DISPLAY in environment: MUST resolve an ALIVE X socket matching THAT exact local display AND
    // bind to THAT display's non-root owner (never fall back to another user's X socket or UID, and never pick dead sockets).
    // A root-owned socket is only permitted when it explicitly matches an alive managed display.
    if let Some(raw_disp) = env_display_clean {
        let Some(num) = parse_local_x11_display_number(raw_disp) else {
            return Err("linux_no_active_desktop_user");
        };
        let is_managed = managed_display == Some(num);
        let Some(sock) = x11_sockets
            .iter()
            .find(|s| s.display_num == num && is_usable_x11_socket(s, managed_display))
        else {
            return Err("linux_no_active_desktop_user");
        };
        if sock.uid > 0 && sock.uid < 65534 {
            let Some(prof) = lookup_uid(sock.uid).filter(|p| p.uid > 0 && p.uid < 65534) else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(
                prof,
                Some(format!(":{num}")),
                is_managed,
            ));
        }
        if is_managed && sock.uid == 0 {
            let Some(prof) = resolve_managed_root_display_user() else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(prof, Some(format!(":{num}")), true));
        }
        return Err("linux_no_active_desktop_user");
    }

    // 2. Explicit WAYLAND_DISPLAY in environment: disambiguate identically named sockets via
    // XDG_RUNTIME_DIR (or absolute path) first, then unique match, then explicit bound_user;
    // fail closed whenever multiple non-root sessions match or an explicit path is invalid.
    if let Some(raw_wl) = env_wayland_clean {
        let path_wl = Path::new(raw_wl);
        let (wl_socket_name, wl_path_uid) = if path_wl.is_absolute() {
            let Some(parent_uid) = path_wl
                .parent()
                .and_then(|p| p.to_str())
                .and_then(parse_run_user_runtime_dir_uid)
                .filter(|&uid| uid > 0 && uid < 65534)
            else {
                return Err("linux_no_active_desktop_user");
            };
            let Some(name) = path_wl
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| s.starts_with("wayland-") && !s.ends_with(".lock"))
            else {
                return Err("linux_no_active_desktop_user");
            };
            (name, Some(parent_uid))
        } else {
            (raw_wl, None)
        };
        let env_xdg_uid = env_xdg_runtime_dir
            .and_then(parse_run_user_runtime_dir_uid)
            .filter(|&uid| uid > 0 && uid < 65534);
        if let Some(raw_xdg) = env_xdg_runtime_dir.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(u) = parse_run_user_runtime_dir_uid(raw_xdg) {
                if u > 0 && env_xdg_uid.is_none() {
                    return Err("linux_no_active_desktop_user");
                }
            } else if wl_path_uid.is_none() {
                return Err("linux_no_active_desktop_user");
            }
        }
        let target_uid_hint = match (wl_path_uid, env_xdg_uid) {
            (Some(a), Some(b)) if a != b => return Err("linux_no_active_desktop_user"),
            (Some(a), _) => Some(a),
            (None, b) => b,
        };

        let matches: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
            .iter()
            .filter(|s| {
                s.uid > 0
                    && s.uid < 65534
                    && s.wayland_sockets.iter().any(|ws| ws == wl_socket_name)
            })
            .collect();
        let chosen_sess = if let Some(hint_uid) = target_uid_hint {
            matches.into_iter().find(|s| s.uid == hint_uid)
        } else if matches.len() == 1 {
            Some(matches[0])
        } else if let Some(b_name) = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
        {
            lookup_name(b_name)
                .filter(|p| p.uid > 0 && p.uid < 65534)
                .and_then(|b| matches.into_iter().find(|s| s.uid == b.uid))
        } else {
            None
        };
        let Some(sess) = chosen_sess else {
            return Err("linux_no_active_desktop_user");
        };
        let Some(prof) = lookup_uid(sess.uid).filter(|p| p.uid > 0 && p.uid < 65534) else {
            return Err("linux_no_active_desktop_user");
        };
        let own_disp = x11_sockets
            .iter()
            .find(|s| s.uid == prof.uid && is_usable_x11_socket(s, managed_display))
            .map(|s| format!(":{}", s.display_num));
        return Ok(LinuxDesktopSessionPlan {
            user: Some(prof),
            display: own_disp,
            wayland_display: Some(wl_socket_name.to_string()),
            xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
            clear_inherited_display_env: true,
            managed_display_selected: false,
        });
    }

    // 3. No DISPLAY/WAYLAND preset: resolve coherent active X11 socket + user together.
    // 3a. Alive managed desktop display (:99 etc.) first — including root-owned Xvfb sockets.
    if let Some(m_num) = managed_display {
        if let Some(sock) = x11_sockets
            .iter()
            .find(|s| s.display_num == m_num && is_usable_x11_socket(s, managed_display))
        {
            let prof = if sock.uid > 0 && sock.uid < 65534 {
                lookup_uid(sock.uid).filter(|p| p.uid > 0 && p.uid < 65534)
            } else if sock.uid == 0 {
                resolve_managed_root_display_user()
            } else {
                None
            };
            let Some(prof) = prof else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(
                prof,
                Some(format!(":{}", sock.display_num)),
                true,
            ));
        }
    }

    // 3b. Alive non-root X11 sockets (includes auth-required user Xorg sockets and anonymous sockets; never dead sockets).
    let pool: Vec<&LinuxX11SocketInfo> = x11_sockets
        .iter()
        .filter(|s| s.uid > 0 && s.uid < 65534 && is_usable_x11_socket(s, managed_display))
        .collect();
    if !pool.is_empty() {
        // Explicit bound_user owning an active X socket.
        let bound_prof = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .and_then(&lookup_name)
            .filter(|p| p.uid > 0 && p.uid < 65534);
        if let Some(ref b) = bound_prof {
            if let Some(sock) = pool.iter().find(|s| s.uid == b.uid) {
                return Ok(session_for_uid_and_x11(
                    b.clone(),
                    Some(format!(":{}", sock.display_num)),
                    false,
                ));
            }
        }

        // Prefer real human UIDs (1000..65534) over system greeter UIDs (<1000).
        let human_socks: Vec<&LinuxX11SocketInfo> = pool
            .iter()
            .copied()
            .filter(|s| (1000..65534).contains(&s.uid))
            .collect();
        let target_socks = if !human_socks.is_empty() {
            human_socks
        } else {
            pool
        };
        let mut distinct_uids: Vec<u32> = target_socks.iter().map(|s| s.uid).collect();
        distinct_uids.sort_unstable();
        distinct_uids.dedup();
        if distinct_uids.len() == 1 {
            let uid = distinct_uids[0];
            if let Some(prof) = lookup_uid(uid) {
                let sock = target_socks.iter().find(|s| s.uid == uid).unwrap();
                return Ok(session_for_uid_and_x11(
                    prof,
                    Some(format!(":{}", sock.display_num)),
                    false,
                ));
            }
        }

        // Multiple human desktop sessions active simultaneously without DISPLAY or matching bound_user: fail closed.
        return Err("linux_no_active_desktop_user");
    }

    // 4. Wayland-only sessions (no active X11 sockets).
    let wl_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
        .iter()
        .filter(|s| (1000..65534).contains(&s.uid) && !s.wayland_sockets.is_empty())
        .collect();
    if !wl_sessions.is_empty() {
        let bound_prof = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .and_then(&lookup_name)
            .filter(|p| p.uid > 0 && p.uid < 65534);
        if let Some(ref b) = bound_prof {
            if let Some(sess) = wl_sessions.iter().find(|s| s.uid == b.uid) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(b.clone()),
                    display: None,
                    wayland_display: sess.wayland_sockets.first().cloned(),
                    xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        if wl_sessions.len() == 1 {
            let sess = wl_sessions[0];
            if let Some(prof) = lookup_uid(sess.uid) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(prof),
                    display: None,
                    wayland_display: sess.wayland_sockets.first().cloned(),
                    xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        return Err("linux_no_active_desktop_user");
    }

    // If graphical X11 sockets exist (e.g. owned by root display manager) and graphical user is required,
    // fail closed rather than picking an unrelated user.
    if require_graphical_user {
        return Err("linux_no_active_desktop_user");
    }

    // 5. Truly headless host (no active X11 or Wayland desktop sessions).
    if allow_headless_unprivileged {
        for fallback in [
            crate::remote_desktop::linux_desktop::LINUX_FALLBACK_DESKTOP_USER,
            "nobody",
        ] {
            if let Some(prof) = lookup_name(fallback).filter(|p| p.uid > 0) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(prof),
                    display: None,
                    wayland_display: None,
                    xdg_runtime_dir: None,
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        return Err("linux_no_active_desktop_user");
    }

    // Headless shell_session1: single human session, explicit bound_user, or unambiguous host user,
    // strictly WITHOUT any X11/Wayland display vars.
    let human_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
        .iter()
        .filter(|s| (1000..65534).contains(&s.uid) && s.has_bus)
        .collect();
    if human_sessions.len() == 1 {
        if let Some(prof) = lookup_uid(human_sessions[0].uid) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: Some(format!("/run/user/{}", prof.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }
    if let Some(name) = bound_user.map(str::trim).filter(|s| !s.is_empty() && *s != "root") {
        if let Some(prof) = lookup_name(name).filter(|p| p.uid > 0) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: run_user_sessions
                    .iter()
                    .find(|s| s.uid == prof.uid)
                    .map(|s| format!("/run/user/{}", s.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }
    if let Some(name) = host_unambiguous_user() {
        if let Some(prof) = lookup_name(&name).filter(|p| p.uid > 0) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: run_user_sessions
                    .iter()
                    .find(|s| s.uid == prof.uid)
                    .map(|s| format!("/run/user/{}", s.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }

    Err("linux_no_active_desktop_user")
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
pub(super) fn is_owned_unix_socket(path: &Path, expected_uid: u32) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        !meta.file_type().is_symlink()
            && meta.file_type().is_socket()
            && meta.uid() == expected_uid
    })
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
pub(super) fn assemble_linux_desktop_env_with(
    base_env: &HashMap<String, String>,
    plan: &LinuxDesktopSessionPlan,
    is_root: bool,
    require_graphical_user: bool,
    managed_runtime_dir: Option<&Path>,
    run_user_root: &Path,
) -> Result<LinuxDesktopContext, &'static str> {
    use std::os::unix::fs::MetadataExt;

    let mut env = base_env.clone();
    if plan.clear_inherited_display_env {
        env.remove("DISPLAY");
        env.remove("WAYLAND_DISPLAY");
        env.remove("XAUTHORITY");
        env.remove("XDG_RUNTIME_DIR");
        env.remove("DBUS_SESSION_BUS_ADDRESS");
    } else if plan.managed_display_selected {
        env.remove("WAYLAND_DISPLAY");
    }

    if let Some(ref u) = plan.user {
        if is_root {
            env.insert("USER".to_string(), u.name.clone());
            env.insert("LOGNAME".to_string(), u.name.clone());
            env.insert("HOME".to_string(), u.home.clone());
        }
        let user_runtime_dir = run_user_root.join(u.uid.to_string());
        let managed_xdg = if plan.managed_display_selected {
            managed_runtime_dir.and_then(|candidate| {
                let link_meta = std::fs::symlink_metadata(candidate).ok()?;
                if !link_meta.file_type().is_symlink()
                    && link_meta.is_dir()
                    && link_meta.uid() == u.uid
                    && (link_meta.mode() & 0o077) == 0
                {
                    Some(candidate.to_string_lossy().into_owned())
                } else {
                    None
                }
            })
        } else {
            None
        };
        let effective_xdg = managed_xdg.clone().or_else(|| {
            plan.xdg_runtime_dir.as_ref().map(|p| {
                if run_user_root == Path::new("/run/user") {
                    p.clone()
                } else {
                    user_runtime_dir.to_string_lossy().into_owned()
                }
            })
        });
        if let Some(ref xdg) = effective_xdg {
            if Path::new(xdg).is_dir() {
                env.insert("XDG_RUNTIME_DIR".to_string(), xdg.clone());
            }
        }
        // When launching against the managed headless desktop, prefer the managed bus socket
        // (`<managed_xdg>/bus`) where `imcodes-desktop-session.sh` hosts XFCE + `org.a11y.Bus`,
        // falling back to `/run/user/<uid>/bus` only when a verified managed socket is absent.
        // Non-managed host desktops keep preferring `/run/user/<uid>/bus`. Never let a plain
        // non-socket file shadow a live user bus.
        let user_bus = user_runtime_dir.join("bus");
        let managed_bus = managed_xdg
            .as_deref()
            .map(|xdg| Path::new(xdg).join("bus"))
            .filter(|p| is_owned_unix_socket(p, u.uid));
        let xdg_bus = effective_xdg
            .as_deref()
            .map(|xdg| Path::new(xdg).join("bus"))
            .filter(|p| is_owned_unix_socket(p, u.uid));
        let selected_bus = if plan.managed_display_selected {
            managed_bus
                .or_else(|| is_owned_unix_socket(&user_bus, u.uid).then_some(user_bus))
                .or(xdg_bus)
        } else {
            is_owned_unix_socket(&user_bus, u.uid)
                .then_some(user_bus)
                .or(xdg_bus)
        };
        if let Some(bus) = selected_bus {
            env.insert(
                "DBUS_SESSION_BUS_ADDRESS".to_string(),
                format!("unix:path={}", bus.display()),
            );
        }
        if plan.display.is_some()
            && (plan.clear_inherited_display_env
                || env.get("XAUTHORITY").is_none_or(|s| s.trim().is_empty()))
        {
            let home_xauth = Path::new(&u.home).join(".Xauthority");
            let xdg_xauth = env
                .get("XDG_RUNTIME_DIR")
                .map(|xdg| Path::new(xdg).join("Xauthority"))
                .filter(|p| p.is_file());
            let run_user_xauth = user_runtime_dir.join("Xauthority");
            if home_xauth.is_file() {
                env.insert(
                    "XAUTHORITY".to_string(),
                    home_xauth.to_string_lossy().into_owned(),
                );
            } else if let Some(rt_xauth) = xdg_xauth {
                env.insert(
                    "XAUTHORITY".to_string(),
                    rt_xauth.to_string_lossy().into_owned(),
                );
            } else if run_user_xauth.is_file() {
                env.insert(
                    "XAUTHORITY".to_string(),
                    run_user_xauth.to_string_lossy().into_owned(),
                );
            }
        }
    }

    if let Some(ref disp) = plan.display {
        env.insert("DISPLAY".to_string(), disp.clone());
    }
    if !plan.managed_display_selected {
        if let Some(ref wl) = plan.wayland_display {
            env.insert("WAYLAND_DISPLAY".to_string(), wl.clone());
        }
    }

    if env.get("PATH").is_none_or(|s| s.trim().is_empty()) {
        env.insert(
            "PATH".to_string(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string(),
        );
    }

    let has_graphical_display = env.get("DISPLAY").is_some_and(|s| !s.trim().is_empty())
        || env
            .get("WAYLAND_DISPLAY")
            .is_some_and(|s| !s.trim().is_empty());

    if require_graphical_user && !has_graphical_display {
        return Err("linux_no_active_desktop_user");
    }

    Ok(LinuxDesktopContext {
        user: plan.user.clone(),
        env,
        has_graphical_display,
    })
}

#[cfg(target_os = "linux")]
pub(super) async fn resolve_linux_desktop_context(
    require_graphical_user: bool,
    allow_headless_unprivileged: bool,
    bound_user: Option<&str>,
) -> Result<LinuxDesktopContext, &'static str> {
    use crate::local_panel_window::detect_wayland_sockets_in_dir;
    use crate::remote_desktop::ipc::{
        list_x11_display_numbers, probe_x11_display_statuses,
        read_managed_linux_desktop_display_number, read_managed_linux_desktop_unit,
        X11DisplayProbeStatus, LINUX_DESKTOP_DISPLAY_MARKER_PATH,
        LINUX_DESKTOP_SESSION_SCRIPT_PATH, LINUX_DESKTOP_SESSION_SERVICE_PATH,
        LINUX_RUNTIME_ROOT_DIR, X11_SOCKET_DIR,
    };
    use crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile;
    use std::os::unix::fs::MetadataExt;

    let is_root = crate::config::is_effective_root();
    let current_uid = unsafe { libc::geteuid() };
    let x11_dir = Path::new(X11_SOCKET_DIR);
    let existing_x11 = list_x11_display_numbers(x11_dir);
    let statuses = if existing_x11.is_empty() {
        std::collections::BTreeMap::new()
    } else {
        probe_x11_display_statuses(x11_dir).await
    };
    let x11_sockets: Vec<LinuxX11SocketInfo> = existing_x11
        .iter()
        .filter_map(|&display_num| {
            let meta = std::fs::metadata(x11_dir.join(format!("X{display_num}"))).ok()?;
            let status = match statuses
                .get(&display_num)
                .copied()
                .unwrap_or(X11DisplayProbeStatus::Dead)
            {
                X11DisplayProbeStatus::Dead => LinuxX11ProbeStatus::Dead,
                X11DisplayProbeStatus::AliveAuthRequired => LinuxX11ProbeStatus::AliveAuthRequired,
                X11DisplayProbeStatus::AnonymousOk => LinuxX11ProbeStatus::AnonymousOk,
            };
            Some(LinuxX11SocketInfo {
                display_num,
                uid: meta.uid(),
                status,
            })
        })
        .collect();

    let mut run_user_sessions: Vec<LinuxRunUserSessionInfo> = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/run/user") {
        for entry in entries.flatten() {
            let Some(uid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            if !(1..65534).contains(&uid) {
                continue;
            }
            let rt = entry.path();
            let has_bus = is_owned_unix_socket(&rt.join("bus"), uid);
            let wayland_sockets = detect_wayland_sockets_in_dir(&rt);
            if has_bus || !wayland_sockets.is_empty() {
                run_user_sessions.push(LinuxRunUserSessionInfo {
                    uid,
                    has_bus,
                    wayland_sockets,
                });
            }
        }
        run_user_sessions.sort_by_key(|s| s.uid);
    }

    let lookup_uid = |uid: u32| -> Option<LinuxDesktopUserProfile> {
        if let Some(info) = crate::user_context::lookup_unix_user_by_uid(uid) {
            return Some(LinuxDesktopUserProfile {
                name: info.username,
                uid: info.uid,
                gid: info.gid,
                home: info.home_dir,
            });
        }
        if !is_root && uid == current_uid {
            let username = std::env::var("USER")
                .or_else(|_| std::env::var("LOGNAME"))
                .unwrap_or_else(|_| "user".to_string());
            let home = std::env::var("HOME").unwrap_or_else(|_| format!("/home/{username}"));
            return Some(LinuxDesktopUserProfile {
                name: username,
                uid,
                gid: unsafe { libc::getegid() },
                home,
            });
        }
        None
    };

    let lookup_name = |name: &str| -> Option<LinuxDesktopUserProfile> {
        crate::user_context::lookup_unix_user(name).ok().map(|u| LinuxDesktopUserProfile {
            name: u.username,
            uid: u.uid,
            gid: u.gid,
            home: u.home_dir,
        })
    };

    let env: HashMap<String, String> = std::env::vars().collect();
    let env_display = env.get("DISPLAY").cloned();
    let env_wayland = env.get("WAYLAND_DISPLAY").cloned();
    let env_xdg_runtime_dir = env.get("XDG_RUNTIME_DIR").cloned();
    let managed_display = read_managed_linux_desktop_display_number(
        Some(Path::new(LINUX_DESKTOP_DISPLAY_MARKER_PATH)),
        Some(Path::new(LINUX_DESKTOP_SESSION_SCRIPT_PATH)),
    );
    let managed_unit = read_managed_linux_desktop_unit(Some(Path::new(
        LINUX_DESKTOP_SESSION_SERVICE_PATH,
    )));

    let plan = resolve_linux_desktop_session_with(
        is_root,
        current_uid,
        require_graphical_user,
        allow_headless_unprivileged,
        env_display.as_deref(),
        env_wayland.as_deref(),
        env_xdg_runtime_dir.as_deref(),
        managed_display,
        managed_unit.as_ref().map(|u| u.user.as_str()),
        &x11_sockets,
        &run_user_sessions,
        bound_user,
        lookup_uid,
        lookup_name,
        crate::user_context::detect_unambiguous_host_binding_user,
    )?;

    let managed_runtime_dir = managed_unit
        .as_ref()
        .map(|unit| Path::new(LINUX_RUNTIME_ROOT_DIR).join(&unit.runtime_dir_name));

    assemble_linux_desktop_env_with(
        &env,
        &plan,
        is_root,
        require_graphical_user,
        managed_runtime_dir.as_deref(),
        Path::new("/run/user"),
    )
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(super) enum MacosExecutionIdentity<T> {
    NonRootCurrentUser,
    RootAqua(T),
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(super) fn resolve_macos_execution_identity_with<T>(
    is_root: bool,
    aqua_res: Result<T, ()>,
) -> Result<MacosExecutionIdentity<T>, &'static str> {
    if !is_root {
        return Ok(MacosExecutionIdentity::NonRootCurrentUser);
    }
    aqua_res
        .map(MacosExecutionIdentity::RootAqua)
        .map_err(|()| "macos_no_active_aqua_user")
}

#[cfg(target_os = "macos")]
pub(super) async fn resolve_macos_execution_identity(
) -> Result<MacosExecutionIdentity<crate::remote_desktop::ipc::MacosAquaUserSession>, &'static str>
{
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    if !crate::config::is_effective_root() {
        return Ok(MacosExecutionIdentity::NonRootCurrentUser);
    }
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    let runner = RealMacosSystemCommandRunner;
    let res = resolve_macos_aqua_user_session_with(console_uid, &runner).await.map_err(|_| ());
    resolve_macos_execution_identity_with(true, res)
}

#[cfg(unix)]
pub(super) fn apply_unix_pgid_and_drop(
    cmd: &mut tokio::process::Command,
    drop_user: Option<(u32, u32)>,
) {
    unsafe {
        cmd.pre_exec(move || {
            let _ = libc::setsid();
            if let Some((uid, gid)) = drop_user {
                let cur_uid = libc::geteuid();
                if cur_uid == 0 && uid != 0 {
                    let gids = [gid as libc::gid_t];
                    if libc::setgroups(gids.len() as _, gids.as_ptr()) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setgid(gid as libc::gid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setuid(uid as libc::uid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
            }
            Ok(())
        });
    }
}

#[cfg(unix)]
pub(super) fn kill_unix_process_group(pid: u32) {
    if pid > 0 {
        unsafe {
            let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
pub(super) fn fchown_dir_fd(fd: std::os::fd::RawFd, uid: u32, gid: u32) -> std::io::Result<()> {
    let rc = unsafe { libc::fchown(fd, uid as libc::uid_t, gid as libc::gid_t) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn fchown_dir_nofollow(path: &Path, uid: u32, gid: u32) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_path = CString::new(path.as_os_str().to_string_lossy().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::open(c_path.as_ptr(), flags) };
    if raw_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `raw_fd` was returned by `open` above and is owned exclusively here.
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        ));
    }
    fchown_dir_fd(owned_fd.as_raw_fd(), uid, gid)
}

