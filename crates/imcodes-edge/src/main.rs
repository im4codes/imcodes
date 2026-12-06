mod config;
mod enrollment;
mod exec;
mod extension;
mod file_transfer;
mod service;
mod upgrade;
mod ws_client;

use crate::config::{
    default_credential_path, default_state_dir, EdgeConfig, DAEMON_VERSION,
};
use crate::enrollment::{
    extract_enrollment_from_executable, load_credential, persist_credential_and_identity,
    redeem_enrollment_v2, validate_enrollment_payload, EnrollmentPayload,
};
use crate::extension::NoopRemoteDesktopBridge;
use crate::service::install_service_definition;
use crate::ws_client::{run_ws_loop, ConnectionExitReason};
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::watch;

fn print_usage() {
    println!(
        "imcodes-edge {DAEMON_VERSION}\n\
USAGE:\n\
  imcodes-edge --version\n\
  imcodes-edge --enroll-stdin [--credential PATH] [--state-dir DIR]\n\
  imcodes-edge install [--enroll-stdin | --enroll-file PATH] [--credential PATH] [--state-dir DIR] [--bin-dest PATH] [--service-dir DIR] [--no-os-register]\n\
  imcodes-edge [--headless] [--credential PATH] [--state-dir DIR]"
    );
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{DAEMON_VERSION}");
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return;
    }

    let is_install = args.first().map(|s| s.as_str()) == Some("install");
    let enroll_stdin = args.iter().any(|a| a == "--enroll-stdin");
    let no_os_register = args.iter().any(|a| a == "--no-os-register");
    let headless = args.iter().any(|a| a == "--headless") || !is_install;

    let mut state_dir: Option<PathBuf> = None;
    let mut credential_path: Option<PathBuf> = None;
    let mut enroll_file: Option<PathBuf> = None;
    let mut bin_dest: Option<PathBuf> = None;
    let mut service_dir: Option<PathBuf> = None;
    let mut log_level = "info".to_string();

    let mut idx = if is_install { 1 } else { 0 };
    while idx < args.len() {
        match args[idx].as_str() {
            "--state-dir" if idx + 1 < args.len() => {
                state_dir = Some(PathBuf::from(&args[idx + 1]));
                idx += 2;
            }
            "--credential" if idx + 1 < args.len() => {
                credential_path = Some(PathBuf::from(&args[idx + 1]));
                idx += 2;
            }
            "--enroll-file" if idx + 1 < args.len() => {
                enroll_file = Some(PathBuf::from(&args[idx + 1]));
                idx += 2;
            }
            "--bin-dest" if idx + 1 < args.len() => {
                bin_dest = Some(PathBuf::from(&args[idx + 1]));
                idx += 2;
            }
            "--service-dir" if idx + 1 < args.len() => {
                service_dir = Some(PathBuf::from(&args[idx + 1]));
                idx += 2;
            }
            "--log-level" if idx + 1 < args.len() => {
                log_level = args[idx + 1].clone();
                idx += 2;
            }
            "--enroll-stdin" | "--headless" | "--no-os-register" | "--foreground" => {
                idx += 1;
            }
            other => {
                eprintln!("imcodes-edge: unrecognized option: {other}");
                std::process::exit(2);
            }
        }
    }

    let resolved_state = state_dir.unwrap_or_else(default_state_dir);
    let resolved_cred = credential_path.unwrap_or_else(|| default_credential_path(&resolved_state));
    let cfg = EdgeConfig {
        credential_path: resolved_cred,
        state_dir: resolved_state,
        binary_path: bin_dest.clone(),
        log_level,
        headless,
    };

    if enroll_stdin || enroll_file.is_some() {
        let payload = if enroll_stdin {
            let mut buf = String::new();
            if let Err(e) = std::io::stdin().read_to_string(&mut buf) {
                eprintln!("imcodes-edge: read stdin failed: {e}");
                std::process::exit(1);
            }
            match serde_json::from_str::<EnrollmentPayload>(buf.trim()) {
                Ok(p) => match validate_enrollment_payload(&p) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid enrollment payload: {e}");
                        std::process::exit(1);
                    }
                },
                Err(e) => {
                    eprintln!("imcodes-edge: invalid enrollment JSON: {e}");
                    std::process::exit(1);
                }
            }
        } else {
            let path = enroll_file.as_ref().unwrap();
            let raw = std::fs::read_to_string(path).unwrap_or_else(|e| {
                eprintln!("imcodes-edge: read enroll file failed: {e}");
                std::process::exit(1);
            });
            let p: EnrollmentPayload = serde_json::from_str(raw.trim()).unwrap_or_else(|e| {
                eprintln!("imcodes-edge: parse enroll file failed: {e}");
                std::process::exit(1);
            });
            validate_enrollment_payload(&p).unwrap_or_else(|e| {
                eprintln!("imcodes-edge: invalid enrollment payload: {e}");
                std::process::exit(1);
            })
        };

        let cred = match redeem_enrollment_v2(&payload).await {
            Ok(c) => c,
            Err(e) => {
                eprintln!("imcodes-edge: enroll v2 redeem failed: {e}");
                std::process::exit(1);
            }
        };
        if let Err(e) = persist_credential_and_identity(&cfg, &cred) {
            eprintln!("imcodes-edge: failed to persist credential: {e}");
            std::process::exit(1);
        }
        if !is_install {
            println!(
                "{}",
                serde_json::json!({
                    "ok": true,
                    "serverId": cred.server_id,
                    "nodeId": cred.node_id,
                    "abiProfile": cred.abi_profile,
                })
            );
            return;
        }
    }

    if is_install {
        let current_exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("imcodes-edge"));
        // If embedded enrollment exists in executable and credential isn't written yet, redeem it.
        if !cfg.credential_path.exists() {
            if let Ok(Some((payload, _, _))) = extract_enrollment_from_executable(&current_exe) {
                match redeem_enrollment_v2(&payload).await {
                    Ok(cred) => {
                        if let Err(e) = persist_credential_and_identity(&cfg, &cred) {
                            eprintln!("imcodes-edge: failed to persist embedded credential: {e}");
                            std::process::exit(1);
                        }
                    }
                    Err(e) => {
                        eprintln!("imcodes-edge: embedded enrollment redeem failed: {e}");
                        std::process::exit(1);
                    }
                }
            }
        }
        let target_bin = bin_dest.unwrap_or_else(|| {
            cfg.state_dir.join(
                current_exe
                    .file_name()
                    .unwrap_or_else(|| std::ffi::OsStr::new("imcodes-edge")),
            )
        });
        if target_bin != current_exe {
            if let Err(e) = enrollment::copy_clean_executable(&current_exe, &target_bin) {
                eprintln!("imcodes-edge: failed to copy clean executable: {e}");
                std::process::exit(1);
            }
        }
        match install_service_definition(
            &cfg,
            &target_bin,
            service_dir.as_deref(),
            !no_os_register,
        ) {
            Ok(service_path) => {
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "binaryPath": target_bin.to_string_lossy(),
                        "servicePath": service_path.to_string_lossy(),
                    })
                );
            }
            Err(e) => {
                eprintln!("imcodes-edge: service installation failed: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let cred = match load_credential(&cfg.credential_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!(
                "imcodes-edge: credential error at {}: {e}",
                cfg.credential_path.display()
            );
            std::process::exit(1);
        }
    };

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let signal_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = signal_tx.send(true);
    });

    let bridge = Arc::new(NoopRemoteDesktopBridge);
    match run_ws_loop(cfg, cred, bridge, shutdown_rx, shutdown_tx).await {
        ConnectionExitReason::Shutdown => {}
        ConnectionExitReason::PermanentClose { code, reason } => {
            eprintln!("imcodes-edge: permanent ws close {code}: {reason}");
            std::process::exit(3);
        }
    }
}
