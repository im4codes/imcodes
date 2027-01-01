use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

mod ui_tree_and_basics;
mod linux_session_and_browser;
mod browser_cdp_and_cleanup;
mod protocol_and_validation;
mod windows_scripts_and_unlock;
mod windows_priority_and_batch;
mod kvm_and_safe_retries;
mod screen_change_and_keyboard_1;
mod screen_change_and_keyboard_2;
mod snapshots_and_aidesk_1;
mod snapshots_and_aidesk_2;
mod fast_input_parity;
mod macos_ax_and_blocklist_1;
mod macos_ax_and_blocklist_2;
mod screen_coords_without_app;
mod macos_transparent_overlay_occlusion;

#[allow(unused_imports)]
use self::ui_tree_and_basics::*;
#[allow(unused_imports)]
use self::linux_session_and_browser::*;
#[allow(unused_imports)]
use self::browser_cdp_and_cleanup::*;
#[allow(unused_imports)]
use self::protocol_and_validation::*;
#[allow(unused_imports)]
use self::windows_scripts_and_unlock::*;
#[allow(unused_imports)]
use self::windows_priority_and_batch::*;
#[allow(unused_imports)]
use self::kvm_and_safe_retries::*;
#[allow(unused_imports)]
use self::screen_change_and_keyboard_1::*;
#[allow(unused_imports)]
use self::screen_change_and_keyboard_2::*;
#[allow(unused_imports)]
use self::snapshots_and_aidesk_1::*;
#[allow(unused_imports)]
use self::snapshots_and_aidesk_2::*;
#[allow(unused_imports)]
use self::fast_input_parity::*;
#[allow(unused_imports)]
use self::macos_ax_and_blocklist_1::*;
#[allow(unused_imports)]
use self::macos_ax_and_blocklist_2::*;
#[allow(unused_imports)]
use self::screen_coords_without_app::*;
#[allow(unused_imports)]
use self::macos_transparent_overlay_occlusion::*;


pub(crate) static TEST_OCU_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(windows)]
pub(super) const WIN_TIMEOUT_HELPER_PID_ENV: &str = "IMCODES_CU_WIN_TIMEOUT_HELPER_PID_FILE";

#[cfg(windows)]
#[test]
pub(super) fn windows_timeout_descendant_helper() {
    let Ok(pid_file) = std::env::var(WIN_TIMEOUT_HELPER_PID_ENV) else {
        return;
    };
    use std::io::Write as _;
    std::env::remove_var(WIN_TIMEOUT_HELPER_PID_ENV);
    let child = std::process::Command::new(crate::user_context::trusted_windows_cmd_path())
        .args(["/d", "/c", "ping -n 20 127.0.0.1 >nul"])
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn descendant ping helper");
    let self_pid = std::process::id();
    let child_pid = child.id();
    std::fs::write(&pid_file, format!("{self_pid} {child_pid}"))
        .expect("write helper pids");
    let mut out = std::io::stdout().lock();
    writeln!(out, "started").unwrap();
    out.flush().unwrap();
    std::thread::sleep(Duration::from_secs(20));
}

