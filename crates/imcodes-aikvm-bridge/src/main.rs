#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use imcodes_aikvm_bridge::protocol::{
    BridgeRequest, TreeLimits, BRIDGE_DISPLAY_NAME, BRIDGE_VERSION, DEFAULT_USB_PID,
    DEFAULT_USB_VID, SCOPE_FOREGROUND,
};
use imcodes_aikvm_bridge::reconnect::{handle_bridge_request, process_raw_frame, UiTreeProvider};
#[cfg(not(windows))]
use imcodes_aikvm_bridge::reconnect::{BridgeRuntimeInfo, UiTreeSnapshot};
use std::io::{self, BufRead, Write};
#[cfg(not(windows))]
use std::time::Duration;

#[cfg(windows)]
mod win_bridge;

#[cfg(not(windows))]
struct StubProvider;

#[cfg(not(windows))]
impl UiTreeProvider for StubProvider {
    fn runtime_info(&self) -> BridgeRuntimeInfo {
        BridgeRuntimeInfo {
            os: std::env::consts::OS,
            ui_access: false,
            elevated: false,
        }
    }

    fn capture_ui_tree(
        &self,
        _limits: TreeLimits,
        _scope: &str,
        _deadline: Duration,
    ) -> Result<UiTreeSnapshot, String> {
        Err("Windows UI Automation is only available on Windows".to_string())
    }
}

fn parse_hex_u16(raw: &str) -> Option<u16> {
    let trimmed = raw
        .trim()
        .trim_start_matches("0x")
        .trim_start_matches("0X");
    u16::from_str_radix(trimmed, 16).ok()
}

fn run_stdio_loop(provider: &dyn UiTreeProvider) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(reply) = process_raw_frame(line.as_bytes(), provider) {
            out.write_all(&reply)?;
            out.flush()?;
        }
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut port: Option<String> = None;
    let mut vid: u16 = DEFAULT_USB_VID;
    let mut pid: u16 = DEFAULT_USB_PID;
    let mut stdio_mode = false;
    let mut ping_local = false;
    let mut stop_cmd = false;

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--version" | "-V" => {
                println!("{BRIDGE_DISPLAY_NAME} {BRIDGE_VERSION}");
                return;
            }
            "--help" | "-h" => {
                println!(
                    "{BRIDGE_DISPLAY_NAME} {BRIDGE_VERSION}\n\
Usage: imcodes-aikvm-bridge [--port COMx] [--vid 1d6b] [--pid 0104] [--stdio] [--ping-local] [--stop]"
                );
                return;
            }
            "--stdio" => stdio_mode = true,
            "--ping-local" => ping_local = true,
            "--stop" => stop_cmd = true,
            "--port" => {
                if let Some(v) = args.get(i + 1) {
                    port = Some(v.clone());
                    i += 1;
                }
            }
            "--vid" => {
                if let Some(v) = args.get(i + 1).and_then(|s| parse_hex_u16(s)) {
                    vid = v;
                    i += 1;
                }
            }
            "--pid" => {
                if let Some(v) = args.get(i + 1).and_then(|s| parse_hex_u16(s)) {
                    pid = v;
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    if stop_cmd {
        #[cfg(windows)]
        win_bridge::signal_stop_event();
        return;
    }

    if ping_local {
        #[cfg(windows)]
        let provider = win_bridge::WindowsUiaProvider::new();
        #[cfg(not(windows))]
        let provider = StubProvider;
        let ping = handle_bridge_request(&BridgeRequest::ping("local-ping"), &provider);
        let tree = handle_bridge_request(
            &BridgeRequest::get_ui_tree("local-tree", TreeLimits::default(), SCOPE_FOREGROUND),
            &provider,
        );
        let out = serde_json::json!({ "ping": ping, "tree": tree });
        let _ = writeln!(io::stdout(), "{}", serde_json::to_string_pretty(&out).unwrap_or_default());
        return;
    }

    if stdio_mode {
        #[cfg(windows)]
        let provider = win_bridge::WindowsUiaProvider::new();
        #[cfg(not(windows))]
        let provider = StubProvider;
        let _ = run_stdio_loop(&provider);
        return;
    }

    #[cfg(windows)]
    {
        if let Err(err) = win_bridge::run_serial_loop(port.as_deref(), vid, pid) {
            eprintln!("imcodes-aikvm-bridge error: {err}");
            std::process::exit(1);
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (port, vid, pid);
        let _ = writeln!(
            io::stderr(),
            "imcodes-aikvm-bridge USB serial mode runs on Windows; use --stdio or --ping-local on this OS."
        );
    }
}
