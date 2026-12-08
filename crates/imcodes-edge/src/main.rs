mod config;
mod enrollment;
mod exec;
mod extension;
mod file_transfer;
mod install_report;
mod port_forward;
mod remote_desktop;
mod service;
mod upgrade;
mod ws_client;

use crate::config::{now_epoch_ms, resolve_default_edge_paths, EdgeConfig, DAEMON_VERSION};
use crate::enrollment::{
    extract_enrollment_from_executable, load_credential, persist_credential_and_identity,
    redeem_enrollment_v2, validate_enrollment_payload, EnrollmentPayload,
};
use crate::extension::RemoteDesktopBridge;
use crate::install_report::{
    clear_stale_health_lease, controlled_node_install_declined, controlled_node_install_status,
    detect_installer_locale, format_install_failure, format_install_success,
    format_port_forward_identity_line, hold_console_for_reader, init_installer_console,
    is_installer_launch, is_process_elevated, wait_for_online_lease, warn_before_install,
    InstallConsentFacts, InstallFailureCause, InstallPlatform, InstallSuccessFacts,
};
use crate::remote_desktop::bridge::EdgeRemoteDesktopBridge;
use crate::port_forward::crypto::{
    compute_port_forward_identity_fingerprint, list_trusted_peer_public_keys,
    load_or_create_port_forward_identity, remove_trusted_peer_public_key,
    upsert_trusted_peer_public_key, PORT_FORWARD_IDENTITY_BASENAME,
    PORT_FORWARD_TRUSTED_PEERS_BASENAME,
};
use crate::service::install_service_definition;
use crate::ws_client::{run_ws_loop, ConnectionExitReason};
use std::io::{IsTerminal, Read};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::watch;

fn fail_install(
    locale: &str,
    platform: InstallPlatform,
    interactive_console: bool,
    raw_error: &str,
    cause: Option<InstallFailureCause>,
) -> ! {
    if interactive_console {
        println!(
            "{}",
            format_install_failure(locale, platform, raw_error, cause)
        );
        hold_console_for_reader(true, locale);
    } else {
        eprintln!("imcodes-edge: {raw_error}");
    }
    std::process::exit(1);
}

fn read_explicit_enrollment_payload(
    enroll_stdin: bool,
    enroll_file: Option<&PathBuf>,
) -> Result<EnrollmentPayload, String> {
    if enroll_stdin {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("read stdin failed: {e}"))?;
        let parsed: EnrollmentPayload =
            serde_json::from_str(buf.trim()).map_err(|e| format!("invalid enrollment JSON: {e}"))?;
        validate_enrollment_payload(&parsed)
            .map_err(|e| format!("invalid enrollment payload: {e}"))
    } else if let Some(path) = enroll_file {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("read enroll file failed: {e}"))?;
        let parsed: EnrollmentPayload =
            serde_json::from_str(raw.trim()).map_err(|e| format!("parse enroll file failed: {e}"))?;
        validate_enrollment_payload(&parsed)
            .map_err(|e| format!("invalid enrollment payload: {e}"))
    } else {
        Err("missing enrollment input".to_string())
    }
}

fn print_usage() {
    println!(
        "imcodes-edge {DAEMON_VERSION}\n\
USAGE:\n\
  imcodes-edge --version\n\
  imcodes-edge --enroll-stdin [--credential PATH] [--state-dir DIR]\n\
  imcodes-edge install [--enroll-stdin | --enroll-file PATH] [--credential PATH] [--state-dir DIR] [--bin-dest PATH] [--service-dir DIR] [--trust-peer ID=PUBKEY] [--no-os-register] [--json]\n\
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

    let (resolved_state, _) = resolve_default_edge_paths(state_dir, cred_path);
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

    let is_install_cmd = args.first().map(|s| s.as_str()) == Some("install");
    let enroll_stdin = args.iter().any(|a| a == "--enroll-stdin");
    let no_os_register = args.iter().any(|a| a == "--no-os-register");
    let json_output = args.iter().any(|a| a == "--json");
    let headless = args.iter().any(|a| a == "--headless") || !is_install_cmd;

    let mut state_dir: Option<PathBuf> = None;
    let mut credential_path: Option<PathBuf> = None;
    let mut enroll_file: Option<PathBuf> = None;
    let mut bin_dest: Option<PathBuf> = None;
    let mut service_dir: Option<PathBuf> = None;
    let mut trust_peers: Vec<(String, String)> = Vec::new();
    let mut log_level = "info".to_string();

    let mut idx = if is_install_cmd { 1 } else { 0 };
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
            "--enroll-stdin" | "--headless" | "--no-os-register" | "--foreground" | "--json" => {
                idx += 1;
            }
            other => {
                eprintln!("imcodes-edge: unrecognized option: {other}");
                std::process::exit(2);
            }
        }
    }

    let (resolved_state, resolved_cred) = resolve_default_edge_paths(state_dir, credential_path);
    if !trust_peers.is_empty() {
        let trust_path = resolved_state.join(PORT_FORWARD_TRUSTED_PEERS_BASENAME);
        for (id, key) in &trust_peers {
            if let Err(e) = upsert_trusted_peer_public_key(&trust_path, id, key) {
                eprintln!("imcodes-edge: failed to store --trust-peer {id}: {e}");
                std::process::exit(1);
            }
        }
    }
    let cfg = EdgeConfig {
        credential_path: resolved_cred,
        state_dir: resolved_state,
        binary_path: bin_dest.clone(),
        log_level,
        headless,
    };

    let current_exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("imcodes-edge"));
    let embedded_payload = if is_install_cmd || args.is_empty() {
        extract_enrollment_from_executable(&current_exe)
            .ok()
            .flatten()
            .map(|(payload, _, _)| payload)
    } else {
        None
    };

    let platform = InstallPlatform::current();
    let installer_launch = is_installer_launch(
        &args,
        &current_exe,
        &cfg.state_dir,
        embedded_payload.is_some(),
        platform,
    );
    let is_install = is_install_cmd || installer_launch;
    let interactive_console =
        installer_launch && !no_os_register && !json_output && std::io::stdout().is_terminal();

    let locale = if interactive_console {
        init_installer_console();
        detect_installer_locale()
    } else {
        String::new()
    };

    let explicit_payload = if enroll_stdin || enroll_file.is_some() {
        match read_explicit_enrollment_payload(enroll_stdin, enroll_file.as_ref()) {
            Ok(p) => Some(p),
            Err(e) => {
                fail_install(
                    &locale,
                    platform,
                    interactive_console && is_install,
                    &e,
                    Some(InstallFailureCause::EnrollmentMissing),
                );
            }
        }
    } else {
        None
    };

    if !is_install {
        if let Some(payload) = explicit_payload {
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
        let enrollment_payload = explicit_payload.clone().or_else(|| embedded_payload.clone());

        if interactive_console && !cfg.credential_path.exists() && enrollment_payload.is_none() {
            fail_install(
                &locale,
                platform,
                true,
                "missing enrollment trailer or certificate in executable",
                Some(InstallFailureCause::EnrollmentMissing),
            );
        }

        // Security warning and cancelable countdown MUST run BEFORE any protected write or token redemption.
        if interactive_console {
            if let Some(ref payload) = enrollment_payload {
                let facts = InstallConsentFacts {
                    server_url: Some(payload.server_url.as_str()),
                    owner_name: payload.owner_name.as_deref(),
                };
                if !warn_before_install(&locale, &facts) {
                    println!("{}", controlled_node_install_declined(&locale));
                    hold_console_for_reader(true, &locale);
                    return;
                }
            }
            if platform == InstallPlatform::Windows && !is_process_elevated() {
                fail_install(
                    &locale,
                    platform,
                    true,
                    "requires administrator / elevated privileges to install Windows service",
                    Some(InstallFailureCause::NotElevated),
                );
            }
            println!("{}", controlled_node_install_status(&locale));
        }

        let should_redeem = explicit_payload.is_some()
            || (!cfg.credential_path.exists() && embedded_payload.is_some());
        if should_redeem {
            if let Some(payload) = enrollment_payload {
                let cred = match redeem_enrollment_v2(&payload).await {
                    Ok(c) => c,
                    Err(e) => {
                        fail_install(
                            &locale,
                            platform,
                            interactive_console,
                            &format!("enrollment redeem failed: {e}"),
                            None,
                        );
                    }
                };
                if let Err(e) = persist_credential_and_identity(&cfg, &cred) {
                    fail_install(
                        &locale,
                        platform,
                        interactive_console,
                        &format!("failed to persist credential: {e}"),
                        None,
                    );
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
                fail_install(
                    &locale,
                    platform,
                    interactive_console,
                    &format!("failed to copy clean executable: {e}"),
                    None,
                );
            }
        }
        let _ = remote_desktop::artifact::migrate_legacy_linux_worker_if_present(&cfg.state_dir);

        let not_before_ms = now_epoch_ms();
        if !no_os_register {
            clear_stale_health_lease(&cfg);
        }

        match install_service_definition(
            &cfg,
            &target_bin,
            service_dir.as_deref(),
            !no_os_register,
        ) {
            Ok(service_path) => {
                if !no_os_register
                    && !json_output
                    && matches!(platform, InstallPlatform::Windows | InstallPlatform::Darwin)
                {
                    if let Err(e) = wait_for_online_lease(&cfg, not_before_ms).await {
                        fail_install(
                            &locale,
                            platform,
                            interactive_console,
                            &e,
                            Some(InstallFailureCause::ServiceOffline),
                        );
                    }
                }
                if interactive_console {
                    match load_credential(&cfg.credential_path) {
                        Ok(cred) => {
                            println!(
                                "{}",
                                format_install_success(
                                    &locale,
                                    &InstallSuccessFacts {
                                        display_name: cred.display_name.as_deref(),
                                        node_id: cred.node_id.as_deref(),
                                        ref_name: cred.ref_name.as_deref(),
                                        server_url: &cred.server_url,
                                        publisher_trust_error: None,
                                    },
                                )
                            );
                            let pf_id = load_or_create_port_forward_identity(
                                &cfg.state_dir.join(PORT_FORWARD_IDENTITY_BASENAME),
                            );
                            let fp = compute_port_forward_identity_fingerprint(
                                &pf_id.public_key_b64,
                            )
                            .ok();
                            println!(
                                "{}",
                                format_port_forward_identity_line(
                                    &cred.server_id,
                                    &pf_id.public_key_b64,
                                    fp.as_deref(),
                                )
                            );
                        }
                        Err(e) => {
                            fail_install(
                                &locale,
                                platform,
                                true,
                                &format!("credential error after install: {e}"),
                                None,
                            );
                        }
                    }
                    hold_console_for_reader(true, &locale);
                } else {
                    println!(
                        "{}",
                        serde_json::json!({
                            "ok": true,
                            "binaryPath": target_bin.to_string_lossy(),
                            "servicePath": service_path.to_string_lossy(),
                        })
                    );
                }
            }
            Err(e) => {
                fail_install(
                    &locale,
                    platform,
                    interactive_console,
                    &format!("service installation failed: {e}"),
                    None,
                );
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
