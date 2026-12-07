mod config;
mod enrollment;
mod exec;
mod extension;
mod file_transfer;
mod port_forward;
mod remote_desktop;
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
use crate::extension::RemoteDesktopBridge;
use crate::remote_desktop::bridge::EdgeRemoteDesktopBridge;
use crate::port_forward::crypto::{
    compute_port_forward_identity_fingerprint, list_trusted_peer_public_keys,
    load_or_create_port_forward_identity, remove_trusted_peer_public_key,
    upsert_trusted_peer_public_key, PORT_FORWARD_IDENTITY_BASENAME,
    PORT_FORWARD_TRUSTED_PEERS_BASENAME,
};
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
  imcodes-edge install [--enroll-stdin | --enroll-file PATH] [--credential PATH] [--state-dir DIR] [--bin-dest PATH] [--service-dir DIR] [--trust-peer ID=PUBKEY] [--no-os-register]\n\
  imcodes-edge port-forward <identity | trust <list|add|remove>> [--state-dir DIR] [--credential PATH] [--json]\n\
  imcodes-edge [--headless] [--credential PATH] [--state-dir DIR]"
    );
}

fn parse_trust_peer_spec(spec: &str) -> Result<(String, String), String> {
    let Some((id, key)) = spec.split_once('=') else {
        return Err("expected <peerServerId>=<publicKey>".to_string());
    };
    let id = id.trim();
    let key = key.trim();
    if id.is_empty() || key.is_empty() {
        return Err("expected <peerServerId>=<publicKey>".to_string());
    }
    Ok((id.to_string(), key.to_string()))
}

fn handle_port_forward_cli(args: &[String]) -> i32 {
    let mut state_dir: Option<PathBuf> = None;
    let mut cred_path: Option<PathBuf> = None;
    let mut json_output = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--state-dir" if i + 1 < args.len() => {
                state_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--credential" if i + 1 < args.len() => {
                cred_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--json" => {
                json_output = true;
                i += 1;
            }
            other => {
                positionals.push(other.to_string());
                i += 1;
            }
        }
    }

    let resolved_state = match (state_dir, cred_path) {
        (Some(sd), _) => sd,
        (None, Some(cp)) => cp
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(default_state_dir),
        (None, None) => default_state_dir(),
    };
    let trust_path = resolved_state.join(PORT_FORWARD_TRUSTED_PEERS_BASENAME);

    match positionals.first().map(|s| s.as_str()) {
        Some("identity") => {
            let id = load_or_create_port_forward_identity(
                &resolved_state.join(PORT_FORWARD_IDENTITY_BASENAME),
            );
            let fp = compute_port_forward_identity_fingerprint(&id.public_key_b64)
                .unwrap_or_default();
            if json_output {
                println!(
                    "{}",
                    serde_json::json!({
                        "publicKeyB64": id.public_key_b64,
                        "fingerprint": fp,
                        "stateDir": resolved_state.to_string_lossy(),
                    })
                );
            } else {
                println!("publicKeyB64: {}", id.public_key_b64);
                println!("fingerprint: {fp}");
            }
            0
        }
        Some("trust") => match positionals.get(1).map(|s| s.as_str()) {
            Some("list") => {
                let items = list_trusted_peer_public_keys(&trust_path);
                if json_output {
                    let arr: Vec<_> = items
                        .into_iter()
                        .map(|(server_id, pub_k, fp)| {
                            serde_json::json!({
                                "serverId": server_id,
                                "publicKeyB64": pub_k,
                                "fingerprint": fp,
                            })
                        })
                        .collect();
                    println!("{}", serde_json::json!({ "peers": arr }));
                } else {
                    for (server_id, _pub_k, fp) in items {
                        println!("{server_id}\t{fp}");
                    }
                }
                0
            }
            Some("add") => {
                let pair = match (positionals.get(2), positionals.get(3)) {
                    (Some(spec), None) => parse_trust_peer_spec(spec),
                    (Some(id), Some(key)) => Ok((id.clone(), key.clone())),
                    _ => Err("usage: port-forward trust add <peerServerId> <publicKeyB64>".to_string()),
                };
                match pair.and_then(|(id, key)| upsert_trusted_peer_public_key(&trust_path, &id, &key))
                {
                    Ok((id, pub_k, fp, created)) => {
                        if json_output {
                            println!(
                                "{}",
                                serde_json::json!({
                                    "ok": true,
                                    "serverId": id,
                                    "publicKeyB64": pub_k,
                                    "fingerprint": fp,
                                    "created": created,
                                })
                            );
                        } else {
                            println!("trusted {id} ({fp})");
                        }
                        0
                    }
                    Err(e) => {
                        eprintln!("imcodes-edge: {e}");
                        1
                    }
                }
            }
            Some("remove") => {
                let Some(id) = positionals.get(2) else {
                    eprintln!("usage: port-forward trust remove <peerServerId>");
                    return 2;
                };
                match remove_trusted_peer_public_key(&trust_path, id) {
                    Ok(removed) => {
                        if json_output {
                            println!(
                                "{}",
                                serde_json::json!({
                                    "ok": true,
                                    "serverId": id,
                                    "removed": removed,
                                })
                            );
                        } else {
                            println!("removed={removed}");
                        }
                        0
                    }
                    Err(e) => {
                        eprintln!("imcodes-edge: {e}");
                        1
                    }
                }
            }
            _ => {
                eprintln!("usage: imcodes-edge port-forward trust <list|add|remove>");
                2
            }
        },
        _ => {
            eprintln!("usage: imcodes-edge port-forward <identity|trust>");
            2
        }
    }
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
    if args.first().map(|s| s.as_str()) == Some("port-forward") {
        let code = handle_port_forward_cli(&args[1..]);
        if code != 0 {
            std::process::exit(code);
        }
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
    let mut trust_peers: Vec<(String, String)> = Vec::new();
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
            "--trust-peer" if idx + 1 < args.len() => {
                match parse_trust_peer_spec(&args[idx + 1]) {
                    Ok(pair) => trust_peers.push(pair),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --trust-peer: {e}");
                        std::process::exit(2);
                    }
                }
                idx += 2;
            }
            s if s.starts_with("--trust-peer=") => {
                match parse_trust_peer_spec(&s["--trust-peer=".len()..]) {
                    Ok(pair) => trust_peers.push(pair),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --trust-peer: {e}");
                        std::process::exit(2);
                    }
                }
                idx += 1;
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
    if !trust_peers.is_empty() {
        let trust_path = resolved_state.join(PORT_FORWARD_TRUSTED_PEERS_BASENAME);
        for (id, key) in &trust_peers {
            if let Err(e) = upsert_trusted_peer_public_key(&trust_path, id, key) {
                eprintln!("imcodes-edge: failed to store --trust-peer {id}: {e}");
                std::process::exit(1);
            }
        }
    }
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
        let _ = remote_desktop::artifact::migrate_legacy_linux_worker_if_present(&cfg.state_dir);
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
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            if let Ok(mut sigterm) = signal(SignalKind::terminate()) {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = sigterm.recv() => {}
                }
            } else {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        let _ = signal_tx.send(true);
    });

    if !service::is_upgrade_probe_process() {
        service::ensure_linux_systemd_kill_mode_process();
        service::notify_systemd_ready();
        service::spawn_linux_systemd_watchdog(shutdown_rx.clone());
    }

    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(EdgeRemoteDesktopBridge::new(
        cfg.clone(),
        Arc::new(tokio::sync::Mutex::new(cred.clone())),
    ));
    match run_ws_loop(cfg, cred, bridge, shutdown_rx, shutdown_tx).await {
        ConnectionExitReason::Shutdown => {}
        ConnectionExitReason::PermanentClose { code, reason } => {
            eprintln!("imcodes-edge: permanent ws close {code}: {reason}");
            std::process::exit(3);
        }
    }
}
