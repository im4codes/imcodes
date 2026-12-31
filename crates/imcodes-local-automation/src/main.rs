//! CLI and JSON-RPC stdio server entrypoint for `imcodes-local-automation`.

use imcodes_local_automation::bluetooth::list_paired_bluetooth_devices;
use imcodes_local_automation::config::{load_config, save_config_atomic, PhoneKeywordRule};
use imcodes_local_automation::edge_unlock::DEFAULT_EDGE_PANEL_BASE_URL;
use imcodes_local_automation::phone::android::AndroidBackend;
use imcodes_local_automation::phone::ios::IosBackend;
use imcodes_local_automation::phone::ios_remote_pairing::{
    default_pairing_data_dir, probe_remotepairing_handshake, IosWifiPairMode, DEFAULT_HOST_NAME,
    DEFAULT_PAIRING_TIMEOUT,
};
use imcodes_local_automation::phone::PhoneBackend;
use imcodes_local_automation::screen_lock;
use imcodes_local_automation::serve::{list_all_phones, run_serve_loop, ServeOptions};
use imcodes_local_automation::unlock_proof::parse_secret_base64url;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn print_usage() {
    eprintln!(
        "Usage:\n  \
         imcodes-local-automation devices bluetooth --json\n  \
         imcodes-local-automation devices phones [--data-dir <path>] --json\n  \
         imcodes-local-automation pair ios-wifi [--device <udid>] [--mode auto|usb|wireless] [--timeout-sec 60] [--data-dir <path>] [--host-name <name>] [--probe-addr <ip:port>] [--json]\n  \
         imcodes-local-automation config get --config <path>\n  \
         imcodes-local-automation config set --config <path> --stdin\n  \
         imcodes-local-automation rule upsert --config <path> --stdin\n  \
         imcodes-local-automation rule delete --config <path> --id <ruleId>\n  \
         imcodes-local-automation lock-pc\n  \
         imcodes-local-automation serve --config <path> [--data-dir <path>] [--ocr-bin <path>] [--unlock-token-env <ENV>] [--unlock-proof-secret-env <ENV>] [--edge-url <url>]"
    );
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    let mut i = 0usize;
    while i < args.len() {
        if args[i] == name {
            return args.get(i + 1).cloned();
        }
        i += 1;
    }
    None
}

fn read_stdin_all() -> Result<String, String> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("failed to read stdin: {e}"))?;
    Ok(buf)
}

#[tokio::main]
async fn main() {
    // Pure-Rust ring provider keeps TLS free of OpenSSL / C-toolchain dependencies.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        print_usage();
        std::process::exit(if args.is_empty() { 2 } else { 0 });
    }

    let result = match args[0].as_str() {
        "devices" => handle_devices(&args[1..]).await,
        "pair" => handle_pair(&args[1..]).await,
        "config" => handle_config(&args[1..]),
        "rule" => handle_rule(&args[1..]),
        "lock-pc" => screen_lock::lock_pc(),
        "serve" => handle_serve(&args[1..]).await,
        other => {
            print_usage();
            Err(format!("unknown subcommand '{other}'"))
        }
    };

    if let Err(err) = result {
        eprintln!(
            "{{\"ok\":false,\"error\":{}}}",
            serde_json::to_string(&err).unwrap_or_else(|_| "\"error\"".into())
        );
        std::process::exit(1);
    }
}

async fn handle_devices(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "bluetooth" => {
            let devices = list_paired_bluetooth_devices().await?;
            println!(
                "{}",
                serde_json::to_string_pretty(&devices).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        "phones" => {
            let data_dir = flag_value(args, "--data-dir")
                .map(PathBuf::from)
                .unwrap_or_else(default_pairing_data_dir);
            let android: Arc<dyn PhoneBackend> = Arc::new(AndroidBackend::default());
            let ios: Arc<dyn PhoneBackend> = Arc::new(IosBackend::with_data_dir(data_dir));
            let devices = list_all_phones(&android, &ios).await;
            println!(
                "{}",
                serde_json::to_string_pretty(&devices).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        other => Err(format!("unknown devices target '{other}'")),
    }
}

fn parse_ios_wifi_pair_mode(raw: &str) -> Result<IosWifiPairMode, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Ok(IosWifiPairMode::Auto),
        "usb" => Ok(IosWifiPairMode::Usb),
        "wireless" => Ok(IosWifiPairMode::Wireless),
        other => Err(format!(
            "invalid --mode '{other}' (expected auto|usb|wireless)"
        )),
    }
}

async fn handle_pair(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    if sub != "ios-wifi" {
        return Err(format!("unknown pair target '{sub}' (expected ios-wifi)"));
    }
    let json_mode = args.iter().any(|a| a == "--json");
    let host_name = flag_value(args, "--host-name");
    if let Some(raw_addr) = flag_value(args, "--probe-addr") {
        let addr: std::net::SocketAddr = raw_addr
            .parse()
            .map_err(|e| format!("invalid --probe-addr '{raw_addr}': {e}"))?;
        let host = host_name.as_deref().unwrap_or(DEFAULT_HOST_NAME);
        let info = probe_remotepairing_handshake(addr, host).await?;
        println!(
            "{}",
            serde_json::to_string_pretty(&info).map_err(|e| e.to_string())?
        );
        return Ok(());
    }
    let device_id = flag_value(args, "--device");
    let mode = match flag_value(args, "--mode") {
        Some(raw) => parse_ios_wifi_pair_mode(&raw)?,
        None => IosWifiPairMode::Auto,
    };
    let timeout_sec = flag_value(args, "--timeout-sec")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or_else(|| DEFAULT_PAIRING_TIMEOUT.as_secs())
        .clamp(5, 300);
    let data_dir = flag_value(args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_pairing_data_dir);
    let ios = IosBackend::with_data_dir(data_dir);
    let res = ios
        .pair_ios_wifi(
            device_id.as_deref(),
            mode,
            Duration::from_secs(timeout_sec),
            host_name.as_deref(),
            move |pin| {
                if json_mode {
                    println!(
                        "{}",
                        serde_json::json!({ "event": "pin_ready", "pin": pin })
                    );
                } else {
                    eprintln!("Enter pairing PIN on iPhone if prompted: {pin}");
                }
            },
        )
        .await?;
    if json_mode {
        println!(
            "{}",
            serde_json::to_string(&res).map_err(|e| e.to_string())?
        );
    } else {
        println!(
            "Paired iPhone {} via {} ({})",
            res.udid, res.mode, res.pairing_file
        );
    }
    Ok(())
}

fn handle_config(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    match sub {
        "get" => {
            let cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            println!(
                "{}",
                serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        "set" => {
            let raw = read_stdin_all()?;
            let mut cfg: imcodes_local_automation::config::LocalAutomationConfig =
                serde_json::from_str(&raw).map_err(|e| format!("invalid config JSON: {e}"))?;
            cfg.validate_and_normalize().map_err(|e| e.to_string())?;
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!(
                "{}",
                serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        other => Err(format!("unknown config subcommand '{other}'")),
    }
}

fn handle_rule(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    match sub {
        "upsert" => {
            let raw = read_stdin_all()?;
            let mut rule: PhoneKeywordRule =
                serde_json::from_str(&raw).map_err(|e| format!("invalid rule JSON: {e}"))?;
            rule.validate_and_normalize().map_err(|e| e.to_string())?;
            let mut cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            if let Some(existing) = cfg.phone_keyword_rules.iter_mut().find(|r| r.id == rule.id) {
                *existing = rule.clone();
            } else {
                cfg.phone_keyword_rules.push(rule.clone());
            }
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!(
                "{}",
                serde_json::to_string_pretty(&rule).map_err(|e| e.to_string())?
            );
            Ok(())
        }
        "delete" => {
            let rule_id =
                flag_value(args, "--id").ok_or_else(|| "missing --id <ruleId>".to_string())?;
            let mut cfg = load_config(&cfg_path).map_err(|e| e.to_string())?;
            let before = cfg.phone_keyword_rules.len();
            cfg.phone_keyword_rules.retain(|r| r.id != rule_id);
            if cfg.phone_keyword_rules.len() == before {
                return Err(format!("rule '{rule_id}' not found"));
            }
            save_config_atomic(&cfg_path, &cfg).map_err(|e| e.to_string())?;
            println!(
                "{{\"ok\":true,\"deletedRuleId\":{}}}",
                serde_json::to_string(&rule_id).unwrap_or_default()
            );
            Ok(())
        }
        other => Err(format!("unknown rule subcommand '{other}'")),
    }
}

async fn handle_serve(args: &[String]) -> Result<(), String> {
    let cfg_path = PathBuf::from(
        flag_value(args, "--config").ok_or_else(|| "missing --config <path>".to_string())?,
    );
    let data_dir = flag_value(args, "--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_pairing_data_dir);
    let ocr_bin = flag_value(args, "--ocr-bin").map(PathBuf::from);
    let edge_panel_url =
        flag_value(args, "--edge-url").unwrap_or_else(|| DEFAULT_EDGE_PANEL_BASE_URL.to_string());
    let unlock_token = flag_value(args, "--unlock-token-env")
        .and_then(|env_name| std::env::var(env_name).ok())
        .filter(|v| !v.trim().is_empty());
    let unlock_proof_secret = flag_value(args, "--unlock-proof-secret-env")
        .and_then(|env_name| std::env::var(env_name).ok())
        .and_then(|raw| parse_secret_base64url(&raw).ok());

    run_serve_loop(
        ServeOptions {
            cfg_path,
            data_dir,
            ocr_bin,
            edge_panel_url,
            unlock_token,
            unlock_proof_secret,
            android_backend_override: None,
            ios_backend_override: None,
            bt_lister_override: None,
            ocr_override: None,
            phone_refresh_interval: None,
        },
        tokio::io::stdin(),
        tokio::io::stdout(),
    )
    .await?;
    // Exit immediately after flushing stdout because tokio::io::stdin() reads on a
    // blocking pool thread that would otherwise keep process shutdown waiting.
    std::process::exit(0);
}
