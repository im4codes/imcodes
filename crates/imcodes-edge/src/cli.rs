#[cfg(target_os = "macos")]
use crate::computer_use;
use crate::{
    enrollment, instance_lock, local_panel, local_panel_window, macos_aidesk_refresh,
    macos_privacy, remote_desktop, service, terminal, upgrade,
};

use crate::config::{
    default_credential_path, now_epoch_ms, resolve_default_edge_paths, EdgeConfig, DAEMON_VERSION,
};
use crate::enrollment::{
    anonymous_enroll_in_state_dir, create_qr_auth_session, extract_enrollment_from_executable,
    load_credential, normalize_server_origin, persist_credential_and_identity,
    poll_qr_auth_session, redeem_enrollment_v2_in_state_dir, validate_enrollment_payload,
    ControlledNodeCredential, EnrollmentPayload, DEFAULT_ANONYMOUS_SERVER_URL,
    QR_AUTH_MODE_CLAIM_ONLY,
};
use crate::extension::{EdgeExtension, NoopEdgeExtension, RemoteDesktopBridge};
use crate::install_report::{
    classify_install_failure, clear_stale_health_lease, controlled_node_install_declined,
    controlled_node_install_status, detect_installer_locale, format_install_failure,
    format_install_success, format_port_forward_identity_line, hold_console_for_reader,
    init_installer_console, is_installer_launch, requires_elevation_before_writes,
    wait_for_online_lease, warn_before_install, InstallConsentFacts, InstallFailureCause,
    InstallPlatform, InstallSuccessFacts,
};
use crate::remote_desktop::bridge::EdgeRemoteDesktopBridge;
use crate::port_forward::crypto::{
    compute_port_forward_identity_fingerprint, list_trusted_peer_public_keys,
    load_or_create_port_forward_identity, remove_trusted_peer_public_key,
    upsert_trusted_peer_public_key, PORT_FORWARD_IDENTITY_BASENAME,
    PORT_FORWARD_TRUSTED_PEERS_BASENAME,
};
use crate::service::install_service_definition;
use crate::ws_client::{
    ConnectionExitReason,
};
use std::future::Future;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;

#[derive(Debug, Clone, PartialEq, Eq)]
enum InstallOutcome {
    Declined,
    CompletedInteractive {
        success_block: String,
        port_forward_line: String,
        has_confirmed_credential: bool,
    },
    CompletedJson {
        binary_path: String,
        service_path: String,
        remote_desktop_installed: bool,
        has_confirmed_credential: bool,
    },
}

fn resolve_edge_install_headless(
    explicit_headless: bool,
    is_install_cmd: bool,
    installer_launch: bool,
    health_watchdog: bool,
    open_local_panel: bool,
) -> bool {
    explicit_headless
        || (!is_install_cmd && !installer_launch && !health_watchdog && !open_local_panel)
}

fn resolve_post_install_onboarding_disposition(
    installer_launch: bool,
    has_confirmed_credential: bool,
) -> Option<macos_privacy::InstallDisposition> {
    if !installer_launch {
        return None;
    }
    Some(if has_confirmed_credential {
        macos_privacy::InstallDisposition::HandoffComplete
    } else {
        macos_privacy::InstallDisposition::PendingSetup
    })
}

fn parse_truthy_env_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn env_install_remote_desktop_opt_in() -> bool {
    parse_truthy_env_flag(std::env::var("IMCODES_INSTALL_REMOTE_DESKTOP").ok().as_deref())
}

fn should_install_remote_desktop_on_install(
    os: &str,
    arch: &str,
    feature_enabled: bool,
    with_rd_flag: bool,
    no_rd_flag: bool,
    env_opt_in: bool,
    payload_with_rd: Option<bool>,
) -> bool {
    if !feature_enabled || no_rd_flag {
        return false;
    }
    match (os, arch) {
        ("win" | "windows", "x64") => true,
        ("mac" | "macos" | "darwin", "arm64" | "x64") => true,
        ("linux", "x64") => with_rd_flag || env_opt_in || payload_with_rd == Some(true),
        _ => false,
    }
}

fn emit_install_status_to<FOut, FErr>(
    json_output: bool,
    interactive_console: bool,
    msg: &str,
    on_stdout: &mut FOut,
    on_stderr: &mut FErr,
) where
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    if json_output {
        return;
    }
    if interactive_console {
        on_stdout(msg);
    } else {
        on_stderr(msg);
    }
}

fn emit_install_warning_to<FOut, FErr>(
    json_output: bool,
    interactive_console: bool,
    msg: &str,
    on_stdout: &mut FOut,
    on_stderr: &mut FErr,
) where
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    if interactive_console && !json_output {
        on_stdout(msg);
    } else {
        // In both non-interactive and --json modes, surface warnings on stderr so stdout stays clean.
        on_stderr(msg);
    }
}

fn format_install_linux_desktop_warning(
    reason: remote_desktop::linux_desktop::LinuxDesktopProvisionFailure,
    detail: Option<&str>,
) -> String {
    use remote_desktop::linux_desktop::LinuxDesktopProvisionFailure;

    match (reason, detail) {
        (LinuxDesktopProvisionFailure::SudoRequired, Some(cmd)) if !cmd.is_empty() => format!(
            "IM.codes: warning: headless Linux desktop provisioning unavailable ({}): passwordless sudo required; install manually with: {cmd}",
            reason.as_str()
        ),
        (LinuxDesktopProvisionFailure::UnsupportedDistro, None) => format!(
            "IM.codes: warning: headless Linux desktop provisioning unavailable ({}): unsupported package manager or missing systemd; install a desktop environment (XFCE + Xvfb) manually.",
            reason.as_str()
        ),
        (LinuxDesktopProvisionFailure::NoDesktopUser, None) => format!(
            "IM.codes: warning: headless Linux desktop provisioning failed ({}): no non-root desktop user available; create a desktop user or install manually.",
            reason.as_str()
        ),
        (LinuxDesktopProvisionFailure::TerminationUnconfirmed, Some(d)) if !d.is_empty() => format!(
            "IM.codes: warning: headless Linux desktop provisioning ({}): {d}",
            reason.as_str()
        ),
        (_, Some(d)) if !d.is_empty() => format!(
            "IM.codes: warning: headless Linux desktop provisioning failed ({}): {d}",
            reason.as_str()
        ),
        (_, _) => format!(
            "IM.codes: warning: headless Linux desktop provisioning unavailable ({})",
            reason.as_str()
        ),
    }
}

async fn run_worker_install_attempt<F, Fut>(
    cred: ControlledNodeCredential,
    timeout: std::time::Duration,
    install_fn: &mut F,
) -> Result<remote_desktop::artifact::WorkerInstallOutcome, String>
where
    F: FnMut(
        ControlledNodeCredential,
        std::sync::Arc<std::sync::atomic::AtomicBool>,
        std::time::Instant,
    ) -> Fut,
    Fut: std::future::Future<Output = remote_desktop::artifact::WorkerInstallOutcome>,
{
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let deadline = std::time::Instant::now() + timeout;
    remote_desktop::artifact::run_with_worker_install_timeout(
        timeout,
        remote_desktop::artifact::WINDOWS_COMMIT_ROLLBACK_GRACE,
        cancel_flag.clone(),
        install_fn(cred, cancel_flag, deadline),
    )
    .await
}

fn format_install_json_value(
    binary_path: &str,
    service_path: &str,
    remote_desktop_installed: bool,
) -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "binaryPath": binary_path,
        "servicePath": service_path,
        "remoteDesktopInstalled": remote_desktop_installed,
    })
}

#[allow(clippy::too_many_arguments)]
async fn install_remote_desktop_on_install_with_desktop<
    F,
    Fut,
    FEnsureDesktop,
    FutEnsureDesktop,
    FDiscoverExe,
>(
    cred: Option<ControlledNodeCredential>,
    locale: &str,
    interactive_console: bool,
    json_output: bool,
    os: &str,
    arch: &str,
    feature_enabled: bool,
    with_rd_flag: bool,
    no_rd_flag: bool,
    env_opt_in: bool,
    payload_with_rd: Option<bool>,
    timeout: std::time::Duration,
    install_fn: F,
    ensure_linux_desktop: FEnsureDesktop,
    discover_worker_exe: FDiscoverExe,
) -> Result<bool, String>
where
    F: FnMut(
        ControlledNodeCredential,
        std::sync::Arc<std::sync::atomic::AtomicBool>,
        std::time::Instant,
    ) -> Fut,
    Fut: std::future::Future<Output = remote_desktop::artifact::WorkerInstallOutcome>,
    FEnsureDesktop: FnMut(Option<PathBuf>) -> FutEnsureDesktop,
    FutEnsureDesktop:
        std::future::Future<Output = Option<remote_desktop::linux_desktop::LinuxDesktopProvisionResult>>,
    FDiscoverExe: FnOnce() -> Option<PathBuf>,
{
    install_remote_desktop_on_install_with_desktop_io(
        cred,
        locale,
        interactive_console,
        json_output,
        os,
        arch,
        feature_enabled,
        with_rd_flag,
        no_rd_flag,
        env_opt_in,
        payload_with_rd,
        timeout,
        install_fn,
        ensure_linux_desktop,
        discover_worker_exe,
        &mut |msg| println!("{msg}"),
        &mut |msg| eprintln!("{msg}"),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn install_remote_desktop_on_install_with_desktop_io<
    F,
    Fut,
    FEnsureDesktop,
    FutEnsureDesktop,
    FDiscoverExe,
    FOut,
    FErr,
>(
    cred: Option<ControlledNodeCredential>,
    locale: &str,
    interactive_console: bool,
    json_output: bool,
    os: &str,
    arch: &str,
    feature_enabled: bool,
    with_rd_flag: bool,
    no_rd_flag: bool,
    env_opt_in: bool,
    payload_with_rd: Option<bool>,
    timeout: std::time::Duration,
    mut install_fn: F,
    mut ensure_linux_desktop: FEnsureDesktop,
    discover_worker_exe: FDiscoverExe,
    on_stdout: &mut FOut,
    on_stderr: &mut FErr,
) -> Result<bool, String>
where
    F: FnMut(
        ControlledNodeCredential,
        std::sync::Arc<std::sync::atomic::AtomicBool>,
        std::time::Instant,
    ) -> Fut,
    Fut: std::future::Future<Output = remote_desktop::artifact::WorkerInstallOutcome>,
    FEnsureDesktop: FnMut(Option<PathBuf>) -> FutEnsureDesktop,
    FutEnsureDesktop:
        std::future::Future<Output = Option<remote_desktop::linux_desktop::LinuxDesktopProvisionResult>>,
    FDiscoverExe: FnOnce() -> Option<PathBuf>,
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    use remote_desktop::linux_desktop::LinuxDesktopProvisionResult;

    if !should_install_remote_desktop_on_install(
        os,
        arch,
        feature_enabled,
        with_rd_flag,
        no_rd_flag,
        env_opt_in,
        payload_with_rd,
    ) {
        return Ok(false);
    }
    let Some(cred) = cred else {
        return Ok(false);
    };
    emit_install_status_to(
        json_output,
        interactive_console,
        &crate::install_report::remote_desktop_install_status(locale),
        on_stdout,
        on_stderr,
    );

    let mut outcome = match run_worker_install_attempt(cred.clone(), timeout, &mut install_fn).await
    {
        Ok(o) => o,
        Err(msg) => {
            emit_install_warning_to(
                json_output,
                interactive_console,
                &format!(
                    "IM.codes: warning: {msg}; you can install it from the IM.codes web UI."
                ),
                on_stdout,
                on_stderr,
            );
            return Err(msg);
        }
    };

    let mut desktop_provisioned_on_retry = false;
    if os == "linux" && outcome.reason == "linux_worker_missing_shared_libs" {
        match ensure_linux_desktop(None).await {
            Some(LinuxDesktopProvisionResult::Ok { user }) => {
                emit_install_status_to(
                    json_output,
                    interactive_console,
                    &format!(
                        "IM.codes: configured headless Linux desktop session for user {user}; retrying remote desktop worker installation."
                    ),
                    on_stdout,
                    on_stderr,
                );
                desktop_provisioned_on_retry = true;
                match run_worker_install_attempt(cred, timeout, &mut install_fn).await {
                    Ok(retry_outcome) => outcome = retry_outcome,
                    Err(msg) => {
                        emit_install_warning_to(
                            json_output,
                            interactive_console,
                            &format!(
                                "IM.codes: warning: {msg}; you can install it from the IM.codes web UI."
                            ),
                            on_stdout,
                            on_stderr,
                        );
                        return Err(msg);
                    }
                }
            }
            Some(LinuxDesktopProvisionResult::Err { reason, detail }) => {
                let warn = format_install_linux_desktop_warning(reason, detail.as_deref());
                emit_install_warning_to(json_output, interactive_console, &warn, on_stdout, on_stderr);
            }
            None => {}
        }
    }

    if outcome.install_error_code.is_none() {
        if os == "linux" && !desktop_provisioned_on_retry {
            let worker_exe = discover_worker_exe();
            match ensure_linux_desktop(worker_exe).await {
                Some(LinuxDesktopProvisionResult::Ok { user }) => {
                    emit_install_status_to(
                        json_output,
                        interactive_console,
                        &format!(
                            "IM.codes: configured headless Linux desktop session for user {user}."
                        ),
                        on_stdout,
                        on_stderr,
                    );
                }
                Some(LinuxDesktopProvisionResult::Err { reason, detail }) => {
                    let warn = format_install_linux_desktop_warning(reason, detail.as_deref());
                    emit_install_warning_to(
                        json_output,
                        interactive_console,
                        &warn,
                        on_stdout,
                        on_stderr,
                    );
                }
                None => {}
            }
        }
        return Ok(true);
    }

    let code = outcome.install_error_code.unwrap_or("unknown");
    let msg = if outcome.reason.is_empty() {
        code.to_string()
    } else {
        format!("{code}: {}", outcome.reason)
    };
    emit_install_warning_to(
        json_output,
        interactive_console,
        &format!(
            "IM.codes: warning: remote desktop installation failed ({msg}); you can install it from the IM.codes web UI."
        ),
        on_stdout,
        on_stderr,
    );
    Err(msg)
}

#[allow(clippy::too_many_arguments)]
async fn install_post_credential_artifacts_with<FRd, FutRd, FOcu, FutOcu, FOut, FErr>(
    cred: Option<ControlledNodeCredential>,
    json_output: bool,
    interactive_console: bool,
    mut install_rd: FRd,
    mut install_ocu: FOcu,
    on_stdout: &mut FOut,
    on_stderr: &mut FErr,
) -> Result<bool, String>
where
    FRd: FnMut(Option<ControlledNodeCredential>) -> FutRd,
    FutRd: std::future::Future<Output = Result<bool, String>>,
    FOcu: FnMut(ControlledNodeCredential) -> FutOcu,
    FutOcu: std::future::Future<Output = Result<PathBuf, String>>,
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    let cu_cred = cred.clone();
    let rd_res = install_rd(cred).await;
    if let Some(c) = cu_cred {
        if let Err(err) = install_ocu(c).await {
            emit_install_warning_to(
                json_output,
                interactive_console,
                &format!("imcodes-edge: warning: computer-use helper provisioning failed ({err})"),
                on_stdout,
                on_stderr,
            );
        }
    }
    rd_res
}

#[allow(clippy::too_many_arguments)]
async fn install_remote_desktop_on_install(
    cfg: &EdgeConfig,
    cred: Option<ControlledNodeCredential>,
    locale: &str,
    interactive_console: bool,
    json_output: bool,
    feature_enabled: bool,
    with_rd_flag: bool,
    no_rd_flag: bool,
    env_opt_in: bool,
    payload_with_rd: Option<bool>,
) -> Result<bool, String> {
    let install_state_dir = cfg.state_dir.clone();
    let discover_state_dir = cfg.state_dir.clone();
    let cu_state_dir = cfg.state_dir.clone();
    let os = crate::config::runtime_os();
    let arch = crate::config::runtime_arch();
    install_post_credential_artifacts_with(
        cred,
        json_output,
        interactive_console,
        |c| {
            let install_state_dir = install_state_dir.clone();
            let discover_state_dir = discover_state_dir.clone();
            async move {
                install_remote_desktop_on_install_with_desktop(
                    c,
                    locale,
                    interactive_console,
                    json_output,
                    os,
                    arch,
                    feature_enabled,
                    with_rd_flag,
                    no_rd_flag,
                    env_opt_in,
                    payload_with_rd,
                    std::time::Duration::from_secs(120),
                    move |c, cancel_flag, deadline| {
                        let state_dir = install_state_dir.clone();
                        async move {
                            remote_desktop::artifact::install_or_refresh_platform_worker_with_deadline(
                                &state_dir,
                                &c,
                                None,
                                cancel_flag,
                                deadline,
                            )
                            .await
                        }
                    },
                    move |worker_path| async move {
                        #[cfg(target_os = "linux")]
                        {
                            remote_desktop::linux_desktop::ensure_linux_desktop_if_needed(
                                worker_path.as_deref(),
                            )
                            .await
                        }
                        #[cfg(not(target_os = "linux"))]
                        {
                            let _ = worker_path;
                            None
                        }
                    },
                    move || {
                        remote_desktop::artifact::discover_installed_worker_state(
                            &discover_state_dir,
                            feature_enabled,
                            None,
                        )
                        .executable_path
                    },
                )
                .await
            }
        },
        move |c| {
            let sd = cu_state_dir.clone();
            async move { crate::computer_use::ensure_computer_use_helper_installed(&sd, &c).await }
        },
        &mut |msg| println!("{msg}"),
        &mut |msg| eprintln!("{msg}"),
    )
    .await
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InstallError {
    raw_error: String,
    cause: InstallFailureCause,
}

impl InstallError {
    fn classified(raw_error: impl Into<String>) -> Self {
        let raw_error = raw_error.into();
        let cause = classify_install_failure(&raw_error);
        Self { raw_error, cause }
    }

    fn with_cause(raw_error: impl Into<String>, cause: InstallFailureCause) -> Self {
        Self {
            raw_error: raw_error.into(),
            cause,
        }
    }
}

fn persist_trust_peers(state_dir: &Path, trust_peers: &[(String, String)]) -> Result<(), String> {
    if trust_peers.is_empty() {
        return Ok(());
    }
    let trust_path = state_dir.join(PORT_FORWARD_TRUSTED_PEERS_BASENAME);
    for (id, key) in trust_peers {
        upsert_trusted_peer_public_key(&trust_path, id, key)
            .map_err(|e| format!("failed to store --trust-peer {id}: {e}"))?;
    }
    Ok(())
}

fn is_interactive_console(
    installer_launch: bool,
    no_os_register: bool,
    json_output: bool,
    stdout_is_tty: bool,
) -> bool {
    installer_launch && !no_os_register && !json_output && stdout_is_tty
}

fn should_wait_for_online_lease(interactive_console: bool, platform: InstallPlatform) -> bool {
    interactive_console && matches!(platform, InstallPlatform::Windows | InstallPlatform::Darwin)
}

#[allow(clippy::too_many_arguments)]
async fn execute_install_with<
    FWarn,
    FElev,
    FRedeem,
    FutRedeem,
    FPersistTrust,
    FPersistCred,
    FCopyBin,
    FMigrate,
    FInstallRd,
    FutInstallRd,
    FClearLease,
    FInstallSvc,
    FWaitLease,
    FutWaitLease,
    FLoadCred,
    FLoadPf,
>(
    cfg: &EdgeConfig,
    platform: InstallPlatform,
    locale: &str,
    interactive_console: bool,
    target_bin: &Path,
    trust_peers: &[(String, String)],
    explicit_payload: Option<&EnrollmentPayload>,
    embedded_payload: Option<&EnrollmentPayload>,
    warn: &mut FWarn,
    check_requires_elevation: &FElev,
    redeem: FRedeem,
    persist_trust: &FPersistTrust,
    persist_cred: &FPersistCred,
    copy_bin: &FCopyBin,
    migrate_legacy: &FMigrate,
    install_rd: FInstallRd,
    clear_lease: &FClearLease,
    install_svc: &FInstallSvc,
    wait_lease: FWaitLease,
    load_cred: &FLoadCred,
    load_pf_identity: &FLoadPf,
) -> Result<InstallOutcome, InstallError>
where
    FWarn: FnMut(&InstallConsentFacts<'_>) -> bool,
    FElev: Fn() -> bool,
    FRedeem: FnOnce(EnrollmentPayload) -> FutRedeem,
    FutRedeem: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersistTrust: Fn(&[(String, String)]) -> Result<(), String>,
    FPersistCred: Fn(&ControlledNodeCredential) -> Result<(), String>,
    FCopyBin: Fn() -> Result<(), String>,
    FMigrate: Fn(),
    FInstallRd: FnOnce(Option<ControlledNodeCredential>) -> FutInstallRd,
    FutInstallRd: Future<Output = Result<bool, String>>,
    FClearLease: Fn(),
    FInstallSvc: Fn() -> Result<PathBuf, String>,
    FWaitLease: FnOnce(u64) -> FutWaitLease,
    FutWaitLease: Future<Output = Result<(), String>>,
    FLoadCred: Fn() -> Result<ControlledNodeCredential, String>,
    FLoadPf: Fn(&str) -> (String, Option<String>),
{
    execute_install_with_anonymous(
        cfg,
        platform,
        locale,
        interactive_console,
        target_bin,
        trust_peers,
        explicit_payload,
        embedded_payload,
        None,
        warn,
        check_requires_elevation,
        redeem,
        || async { Err("anonymous_enroll_not_configured".to_string()) },
        persist_trust,
        persist_cred,
        copy_bin,
        migrate_legacy,
        install_rd,
        clear_lease,
        install_svc,
        wait_lease,
        load_cred,
        load_pf_identity,
    )
    .await
}

fn snapshot_optional_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("snapshot_read_failed:{}:{e}", path.display())),
    }
}

fn snapshot_target_bin(
    cfg: &EdgeConfig,
    target_bin: &Path,
    current_exe_path: Option<&Path>,
) -> Result<Option<PathBuf>, String> {
    match std::fs::symlink_metadata(target_bin) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("snapshot_bin_stat_failed:{}:{e}", target_bin.display())),
    }
    if current_exe_path == Some(target_bin) {
        return Ok(None);
    }
    std::fs::create_dir_all(&cfg.state_dir)
        .map_err(|e| format!("snapshot_bin_mkdir_failed:{}:{e}", cfg.state_dir.display()))?;
    let backup = cfg
        .state_dir
        .join(format!(".install-bin-backup.{}", uuid::Uuid::new_v4()));
    if let Err(e) = std::fs::copy(target_bin, &backup) {
        let _ = std::fs::remove_file(&backup);
        return Err(format!("snapshot_bin_copy_failed:{}:{e}", backup.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o700));
    }
    Ok(Some(backup))
}

fn restore_snapshot_file_atomic(
    path: &Path,
    prev_bytes: Option<&[u8]>,
    secret: bool,
) -> Result<(), String> {
    match prev_bytes {
        Some(bytes) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("restore_mkdir_failed:{}:{e}", parent.display()))?;
            }
            let tmp = path.with_extension(format!("rollback.{}", uuid::Uuid::new_v4()));
            let write_res = (|| -> std::io::Result<()> {
                use std::io::Write;
                let mut opts = std::fs::OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                if secret {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let mut f = opts.open(&tmp)?;
                f.write_all(bytes)?;
                f.sync_all()?;
                Ok(())
            })();
            if let Err(e) = write_res {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("restore_write_failed:{}:{e}", path.display()));
            }
            if let Err(e) = std::fs::rename(&tmp, path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("restore_rename_failed:{}:{e}", path.display()));
            }
            Ok(())
        }
        None => match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("restore_remove_failed:{}:{e}", path.display())),
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_install_with_anonymous<
    FWarn,
    FElev,
    FRedeem,
    FutRedeem,
    FAnonEnroll,
    FutAnonEnroll,
    FPersistTrust,
    FPersistCred,
    FCopyBin,
    FMigrate,
    FInstallRd,
    FutInstallRd,
    FClearLease,
    FInstallSvc,
    FWaitLease,
    FutWaitLease,
    FLoadCred,
    FLoadPf,
>(
    cfg: &EdgeConfig,
    platform: InstallPlatform,
    locale: &str,
    interactive_console: bool,
    target_bin: &Path,
    trust_peers: &[(String, String)],
    explicit_payload: Option<&EnrollmentPayload>,
    embedded_payload: Option<&EnrollmentPayload>,
    anonymous_server_url: Option<&str>,
    warn: &mut FWarn,
    check_requires_elevation: &FElev,
    redeem: FRedeem,
    anon_enroll: FAnonEnroll,
    persist_trust: &FPersistTrust,
    persist_cred: &FPersistCred,
    copy_bin: &FCopyBin,
    migrate_legacy: &FMigrate,
    install_rd: FInstallRd,
    clear_lease: &FClearLease,
    install_svc: &FInstallSvc,
    wait_lease: FWaitLease,
    load_cred: &FLoadCred,
    load_pf_identity: &FLoadPf,
) -> Result<InstallOutcome, InstallError>
where
    FWarn: FnMut(&InstallConsentFacts<'_>) -> bool,
    FElev: Fn() -> bool,
    FRedeem: FnOnce(EnrollmentPayload) -> FutRedeem,
    FutRedeem: Future<Output = Result<ControlledNodeCredential, String>>,
    FAnonEnroll: FnOnce() -> FutAnonEnroll,
    FutAnonEnroll: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersistTrust: Fn(&[(String, String)]) -> Result<(), String>,
    FPersistCred: Fn(&ControlledNodeCredential) -> Result<(), String>,
    FCopyBin: Fn() -> Result<(), String>,
    FMigrate: Fn(),
    FInstallRd: FnOnce(Option<ControlledNodeCredential>) -> FutInstallRd,
    FutInstallRd: Future<Output = Result<bool, String>>,
    FClearLease: Fn(),
    FInstallSvc: Fn() -> Result<PathBuf, String>,
    FWaitLease: FnOnce(u64) -> FutWaitLease,
    FutWaitLease: Future<Output = Result<(), String>>,
    FLoadCred: Fn() -> Result<ControlledNodeCredential, String>,
    FLoadPf: Fn(&str) -> (String, Option<String>),
{
    execute_install_with_service_lifecycle(
        cfg,
        platform,
        locale,
        interactive_console,
        target_bin,
        trust_peers,
        explicit_payload,
        embedded_payload,
        anonymous_server_url,
        warn,
        check_requires_elevation,
        redeem,
        anon_enroll,
        persist_trust,
        &|| Ok(false),
        &|_| Ok(()),
        persist_cred,
        copy_bin,
        migrate_legacy,
        install_rd,
        clear_lease,
        install_svc,
        wait_lease,
        load_cred,
        load_pf_identity,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_install_with_service_lifecycle<
    FWarn,
    FElev,
    FRedeem,
    FutRedeem,
    FAnonEnroll,
    FutAnonEnroll,
    FPersistTrust,
    FStopSvc,
    FRestoreSvc,
    FPersistCred,
    FCopyBin,
    FMigrate,
    FInstallRd,
    FutInstallRd,
    FClearLease,
    FInstallSvc,
    FWaitLease,
    FutWaitLease,
    FLoadCred,
    FLoadPf,
>(
    cfg: &EdgeConfig,
    platform: InstallPlatform,
    locale: &str,
    interactive_console: bool,
    target_bin: &Path,
    trust_peers: &[(String, String)],
    explicit_payload: Option<&EnrollmentPayload>,
    embedded_payload: Option<&EnrollmentPayload>,
    anonymous_server_url: Option<&str>,
    warn: &mut FWarn,
    check_requires_elevation: &FElev,
    redeem: FRedeem,
    anon_enroll: FAnonEnroll,
    persist_trust: &FPersistTrust,
    stop_svc: &FStopSvc,
    restore_svc: &FRestoreSvc,
    persist_cred: &FPersistCred,
    copy_bin: &FCopyBin,
    migrate_legacy: &FMigrate,
    install_rd: FInstallRd,
    clear_lease: &FClearLease,
    install_svc: &FInstallSvc,
    wait_lease: FWaitLease,
    load_cred: &FLoadCred,
    load_pf_identity: &FLoadPf,
) -> Result<InstallOutcome, InstallError>
where
    FWarn: FnMut(&InstallConsentFacts<'_>) -> bool,
    FElev: Fn() -> bool,
    FRedeem: FnOnce(EnrollmentPayload) -> FutRedeem,
    FutRedeem: Future<Output = Result<ControlledNodeCredential, String>>,
    FAnonEnroll: FnOnce() -> FutAnonEnroll,
    FutAnonEnroll: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersistTrust: Fn(&[(String, String)]) -> Result<(), String>,
    FStopSvc: Fn() -> Result<bool, String>,
    FRestoreSvc: Fn(bool) -> Result<(), String>,
    FPersistCred: Fn(&ControlledNodeCredential) -> Result<(), String>,
    FCopyBin: Fn() -> Result<(), String>,
    FMigrate: Fn(),
    FInstallRd: FnOnce(Option<ControlledNodeCredential>) -> FutInstallRd,
    FutInstallRd: Future<Output = Result<bool, String>>,
    FClearLease: Fn(),
    FInstallSvc: Fn() -> Result<PathBuf, String>,
    FWaitLease: FnOnce(u64) -> FutWaitLease,
    FutWaitLease: Future<Output = Result<(), String>>,
    FLoadCred: Fn() -> Result<ControlledNodeCredential, String>,
    FLoadPf: Fn(&str) -> (String, Option<String>),
{
    let enrollment_payload = explicit_payload.cloned().or_else(|| embedded_payload.cloned());

    if interactive_console
        && !cfg.credential_path.exists()
        && enrollment_payload.is_none()
        && anonymous_server_url.is_none()
    {
        return Err(InstallError::with_cause(
            "missing enrollment trailer or certificate in executable",
            InstallFailureCause::EnrollmentMissing,
        ));
    }

    // Security warning and cancelable countdown MUST run BEFORE any protected write,
    // --trust-peer persistence, or one-time token redemption.
    if interactive_console {
        if let Some(ref payload) = enrollment_payload {
            let facts = InstallConsentFacts {
                server_url: Some(payload.server_url.as_str()),
                owner_name: payload.owner_name.as_deref(),
            };
            if !warn(&facts) {
                return Ok(InstallOutcome::Declined);
            }
        } else if let Some(anon_url) = anonymous_server_url {
            if !cfg.credential_path.exists() {
                let facts = InstallConsentFacts {
                    server_url: Some(anon_url),
                    owner_name: None,
                };
                if !warn(&facts) {
                    return Ok(InstallOutcome::Declined);
                }
            }
        }
    }

    if check_requires_elevation() {
        let msg = match platform {
            InstallPlatform::Windows => {
                "requires administrator / elevated privileges to install Windows service"
            }
            InstallPlatform::Darwin | InstallPlatform::Linux => {
                "requires elevated privileges (root) for target system install path"
            }
        };
        return Err(InstallError::with_cause(msg, InstallFailureCause::NotElevated));
    }

    if interactive_console {
        println!("{}", controlled_node_install_status(locale));
    }

    // 1. Prepare install materials in memory BEFORE touching existing service, binary, or credentials.
    persist_trust(trust_peers).map_err(InstallError::classified)?;

    let mut redeemed_cred: Option<ControlledNodeCredential> = None;
    let mut pending_cred_write: Option<ControlledNodeCredential> = None;
    let should_redeem = explicit_payload.is_some()
        || (!cfg.credential_path.exists() && embedded_payload.is_some());
    if should_redeem {
        if let Some(payload) = enrollment_payload {
            let cred = redeem(payload)
                .await
                .map_err(InstallError::classified)?;
            pending_cred_write = Some(cred.clone());
            redeemed_cred = Some(cred);
        }
    } else if anonymous_server_url.is_some() && !cfg.credential_path.exists() {
        let cred = anon_enroll()
            .await
            .map_err(InstallError::classified)?;
        pending_cred_write = Some(cred.clone());
        redeemed_cred = Some(cred);
    }

    let _enroll_lock = instance_lock::acquire_credential_enroll_lock(&cfg.credential_path)
        .await
        .map_err(InstallError::classified)?;

    if anonymous_server_url.is_some() && !should_redeem && cfg.credential_path.exists() {
        pending_cred_write = None;
        if let Ok(existing) = load_cred() {
            redeemed_cred = Some(existing);
        }
    }

    // Snapshot previous on-disk identity and executable backup before stopping service or replacing files.
    // Abort immediately if an existing file cannot be read or backed up so rollback never deletes or loses originals.
    let prev_cred_bytes = snapshot_optional_file(&cfg.credential_path).map_err(InstallError::classified)?;
    let prev_public_id_bytes =
        snapshot_optional_file(&cfg.public_identity_path()).map_err(InstallError::classified)?;
    let current_exe_path = std::env::current_exe().ok();
    let bin_backup_path =
        snapshot_target_bin(cfg, target_bin, current_exe_path.as_deref()).map_err(InstallError::classified)?;

    let cleanup_bin_backup = |backup_opt: &Option<PathBuf>| {
        if let Some(ref b) = backup_opt {
            let _ = std::fs::remove_file(b);
        }
    };

    // 2. Confirm existing service is stopped BEFORE replacing executable or credentials.
    let stopped_existing = match stop_svc() {
        Ok(stopped) => stopped,
        Err(err) => {
            cleanup_bin_backup(&bin_backup_path);
            return Err(InstallError::classified(err));
        }
    };

    let rollback_all = |restore_cred: bool| -> Result<(), String> {
        let mut errors = Vec::new();
        if restore_cred {
            if let Err(e) = restore_snapshot_file_atomic(
                &cfg.credential_path,
                prev_cred_bytes.as_deref(),
                true,
            ) {
                errors.push(e);
            }
            if let Err(e) = restore_snapshot_file_atomic(
                &cfg.public_identity_path(),
                prev_public_id_bytes.as_deref(),
                false,
            ) {
                errors.push(e);
            }
        }
        if let Some(ref backup) = bin_backup_path {
            if !backup.is_file() {
                errors.push(format!("restore_bin_backup_missing:{}", backup.display()));
            } else {
                let restore_tmp = target_bin.with_extension(format!("rollback.{}", uuid::Uuid::new_v4()));
                let restore_res = std::fs::copy(backup, &restore_tmp)
                    .map_err(|e| format!("restore_bin_copy_failed:{}:{e}", target_bin.display()))
                    .and_then(|_| {
                        std::fs::rename(&restore_tmp, target_bin).map_err(|e| {
                            format!("restore_bin_rename_failed:{}:{e}", target_bin.display())
                        })
                    });
                match restore_res {
                    Ok(()) => {
                        if errors.is_empty() {
                            let _ = std::fs::remove_file(backup);
                        }
                    }
                    Err(e) => {
                        let _ = std::fs::remove_file(&restore_tmp);
                        errors.push(format!("{e} (backup preserved at {})", backup.display()));
                    }
                }
            }
        }
        if !errors.is_empty() {
            return Err(errors.join("; "));
        }
        if stopped_existing {
            restore_svc(true)?;
        }
        Ok(())
    };

    // 3. Replace executable before overwriting credentials.
    if let Err(e) = copy_bin() {
        let msg = format!("failed to copy clean executable: {e}");
        return match rollback_all(false) {
            Ok(()) => Err(InstallError::classified(msg)),
            Err(rb_err) => Err(InstallError::classified(format!("{msg}; rollback_failed: {rb_err}"))),
        };
    }

    // 4. Persist new credential after binary replacement succeeds.
    if let Some(ref cred) = pending_cred_write {
        if let Err(e) = persist_cred(cred) {
            let msg = format!("failed to persist credential: {e}");
            return match rollback_all(true) {
                Ok(()) => Err(InstallError::classified(msg)),
                Err(rb_err) => Err(InstallError::classified(format!("{msg}; rollback_failed: {rb_err}"))),
            };
        }
    }

    migrate_legacy();

    let rd_cred = if redeemed_cred.is_some() {
        redeemed_cred.clone()
    } else {
        load_cred().ok()
    };
    let has_confirmed_credential = rd_cred.is_some();
    let (remote_desktop_installed, remote_desktop_warning) = match install_rd(rd_cred).await {
        Ok(installed) => (installed, None),
        Err(warn_msg) => (false, Some(warn_msg)),
    };

    let not_before_ms = now_epoch_ms();
    clear_lease();

    let service_path = match install_svc() {
        Ok(p) => p,
        Err(e) => {
            let msg = format!("service installation failed: {e}");
            return match rollback_all(true) {
                Ok(()) => Err(InstallError::classified(msg)),
                Err(rb_err) => Err(InstallError::classified(format!("{msg}; rollback_failed: {rb_err}"))),
            };
        }
    };
    cleanup_bin_backup(&bin_backup_path);

    if should_wait_for_online_lease(interactive_console, platform) {
        wait_lease(not_before_ms)
            .await
            .map_err(|e| InstallError::with_cause(e, InstallFailureCause::ServiceOffline))?;
    }

    if interactive_console {
        let cred = match redeemed_cred {
            Some(c) => c,
            None => load_cred()
                .map_err(|e| InstallError::classified(format!("credential error after install: {e}")))?,
        };
        let success_block = format_install_success(
            locale,
            &InstallSuccessFacts {
                display_name: cred.display_name.as_deref(),
                node_id: cred.node_id.as_deref(),
                ref_name: cred.ref_name.as_deref(),
                server_url: &cred.server_url,
                publisher_trust_error: None,
                remote_desktop_warning: remote_desktop_warning.as_deref(),
            },
        );
        let (pub_key, fp) = load_pf_identity(&cred.server_id);
        let port_forward_line =
            format_port_forward_identity_line(&cred.server_id, &pub_key, fp.as_deref());
        Ok(InstallOutcome::CompletedInteractive {
            success_block,
            port_forward_line,
            has_confirmed_credential: true,
        })
    } else {
        Ok(InstallOutcome::CompletedJson {
            binary_path: target_bin.to_string_lossy().into_owned(),
            service_path: service_path.to_string_lossy().into_owned(),
            remote_desktop_installed,
            has_confirmed_credential,
        })
    }
}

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

fn usage_text() -> String {
    format!(
        "imcodes-edge {DAEMON_VERSION}\n\
USAGE:\n\
  imcodes-edge --version\n\
  imcodes-edge --pty-host [--max-sessions N]\n\
  imcodes-edge --open-local-panel [--state-dir DIR] [--anonymous [--server-url URL]]\n\
  imcodes-edge --health-watchdog [--credential PATH] [--state-dir DIR]\n\
  imcodes-edge --enroll-stdin [--credential PATH] [--state-dir DIR]\n\
  imcodes-edge install [--enroll-stdin | --enroll-file PATH | --anonymous [--server-url URL]] [--credential PATH] [--state-dir DIR] [--bin-dest PATH] [--service-dir DIR] [--trust-peer ID=PUBKEY] [--with-remote-desktop | --no-remote-desktop] [--no-os-register] [--json]\n\
  imcodes-edge setup-qr [--server-url URL] [--credential PATH] [--state-dir DIR] [--timeout-secs N] [--json]\n\
  imcodes-edge port-forward <identity | trust <list|add|remove>> [--state-dir DIR] [--credential PATH] [--json]\n\
  imcodes-edge [--headless] [--anonymous [--server-url URL]] [--credential PATH] [--state-dir DIR]"
    )
}

fn print_usage() {
    println!("{}", usage_text());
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

#[derive(Debug, Clone, PartialEq, Eq)]
enum SetupQrOutcome {
    AlreadyClaimed {
        node_id: Option<String>,
        server_url: String,
    },
    Claimed {
        node_id: Option<String>,
        server_id: String,
        server_url: String,
    },
}

async fn run_setup_qr_with<FOnReady>(
    cfg: &EdgeConfig,
    server_url: &str,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    on_qr_ready: FOnReady,
) -> Result<SetupQrOutcome, String>
where
    FOnReady: FnMut(&ControlledNodeCredential, &crate::enrollment::QrAuthCreateResult),
{
    run_setup_qr_with_shutdown(
        cfg,
        server_url,
        timeout,
        poll_interval,
        on_qr_ready,
        std::future::pending::<()>(),
    )
    .await
}

async fn run_setup_qr_with_shutdown<FOnReady, FStop>(
    cfg: &EdgeConfig,
    server_url: &str,
    timeout: std::time::Duration,
    poll_interval: std::time::Duration,
    mut on_qr_ready: FOnReady,
    stop: FStop,
) -> Result<SetupQrOutcome, String>
where
    FOnReady: FnMut(&ControlledNodeCredential, &crate::enrollment::QrAuthCreateResult),
    FStop: std::future::Future<Output = ()>,
{
    let (cred, _) = ensure_anonymous_or_load_credential_with(
        &cfg.credential_path,
        || anonymous_enroll_in_state_dir(server_url, None, None, None, &cfg.state_dir),
        |enrolled| persist_credential_and_identity(cfg, enrolled),
    )
    .await?;

    if !cred.is_unclaimed() {
        return Ok(SetupQrOutcome::AlreadyClaimed {
            node_id: cred.node_id.clone(),
            server_url: cred.server_url.clone(),
        });
    }

    let created = create_qr_auth_session(&cred, QR_AUTH_MODE_CLAIM_ONLY).await?;
    on_qr_ready(&cred, &created);

    let deadline = tokio::time::Instant::now() + timeout;
    tokio::pin!(stop);
    loop {
        tokio::select! {
            _ = &mut stop => {
                return Err("cancelled".to_string());
            }
            _ = tokio::time::sleep(poll_interval) => {}
        }
        if tokio::time::Instant::now() >= deadline {
            return Err("qr_auth_timeout".to_string());
        }
        let poll = poll_qr_auth_session(&cred.server_url, &created.session_id, &created.poll_secret)
            .await?;
        match poll.status.as_str() {
            "pending" => continue,
            "confirmed" => {
                let updated = enrollment::update_claimed_credential_under_lock(
                    cfg,
                    &cred.server_id,
                    cred.node_id.as_deref(),
                    "claimed",
                    None,
                )
                .await?;
                return Ok(SetupQrOutcome::Claimed {
                    node_id: updated.node_id.clone(),
                    server_id: updated.server_id.clone(),
                    server_url: updated.server_url.clone(),
                });
            }
            other => return Err(format!("qr_auth_{other}")),
        }
    }
}

async fn handle_setup_qr_cli(args: &[String]) -> i32 {
    let mut state_dir: Option<PathBuf> = None;
    let mut cred_path: Option<PathBuf> = None;
    let mut server_url: Option<String> = None;
    let mut timeout_secs: u64 = 300;
    let mut json_output = false;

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
            "--server-url" if i + 1 < args.len() => {
                match normalize_server_origin(&args[i + 1]) {
                    Ok(origin) => server_url = Some(origin),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --server-url: {e}");
                        return 2;
                    }
                }
                i += 2;
            }
            s if s.starts_with("--server-url=") => {
                match normalize_server_origin(&s["--server-url=".len()..]) {
                    Ok(origin) => server_url = Some(origin),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --server-url: {e}");
                        return 2;
                    }
                }
                i += 1;
            }
            "--timeout-secs" if i + 1 < args.len() => match args[i + 1].parse::<u64>() {
                Ok(n) if n > 0 && n <= 3600 => {
                    timeout_secs = n;
                    i += 2;
                }
                _ => {
                    eprintln!("imcodes-edge: invalid --timeout-secs: {}", args[i + 1]);
                    return 2;
                }
            },
            "--json" => {
                json_output = true;
                i += 1;
            }
            other => {
                eprintln!("imcodes-edge: unrecognized setup-qr option: {other}");
                return 2;
            }
        }
    }

    let (resolved_state, resolved_cred) = resolve_default_edge_paths(state_dir, cred_path);
    let cfg = EdgeConfig {
        credential_path: resolved_cred,
        state_dir: resolved_state,
        binary_path: None,
        log_level: "info".to_string(),
        headless: true,
    };
    let effective_server_url = server_url.unwrap_or_else(|| DEFAULT_ANONYMOUS_SERVER_URL.to_string());

    let res = run_setup_qr_with_shutdown(
        &cfg,
        &effective_server_url,
        std::time::Duration::from_secs(timeout_secs),
        std::time::Duration::from_secs(2),
        |cred, created| {
            let node_id = cred.node_id.as_deref().unwrap_or("-");
            if json_output {
                println!(
                    "{}",
                    serde_json::json!({
                        "event": "qr_ready",
                        "nodeId": cred.node_id,
                        "serverUrl": cred.server_url,
                        "qrUrl": created.qr_url,
                        "qrDeepLink": created.qr_deep_link,
                        "expiresAt": created.expires_at,
                    })
                );
            } else {
                println!("IM.codes Device ID: {node_id}");
                if let Ok(matrix) = crate::qr::encode_qr_matrix(&created.qr_url) {
                    println!("{}", crate::qr::render_qr_terminal(&matrix, 2));
                }
                println!("Scan the QR code with IM.codes mobile or open:\n  {}", created.qr_url);
                println!("Waiting for device claim confirmation...");
            }
        },
        async {
            let _ = tokio::signal::ctrl_c().await;
        },
    )
    .await;

    match res {
        Ok(SetupQrOutcome::AlreadyClaimed { node_id, server_url }) => {
            if json_output {
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "status": "already_claimed",
                        "nodeId": node_id,
                        "serverUrl": server_url,
                    })
                );
            } else {
                println!(
                    "Device {} is already claimed on {}.",
                    node_id.as_deref().unwrap_or("-"),
                    server_url
                );
            }
            0
        }
        Ok(SetupQrOutcome::Claimed {
            node_id,
            server_id,
            server_url,
        }) => {
            if json_output {
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "status": "claimed",
                        "nodeId": node_id,
                        "serverId": server_id,
                        "serverUrl": server_url,
                    })
                );
            } else {
                println!(
                    "Device {} claimed successfully on {}!",
                    node_id.as_deref().unwrap_or("-"),
                    server_url
                );
            }
            0
        }
        Err(err) => {
            if json_output {
                println!("{}", serde_json::json!({ "ok": false, "error": err }));
            } else {
                eprintln!("imcodes-edge: setup-qr failed: {err}");
            }
            1
        }
    }
}

pub fn resolve_open_local_panel_cli_state_dir_with<FExists, FWritable>(
    explicit_state: Option<PathBuf>,
    explicit_cred: Option<PathBuf>,
    is_windows: bool,
    is_service: bool,
    local_app_data: Option<&Path>,
    default_resolved_state: PathBuf,
    has_file: FExists,
    can_write_dir: FWritable,
) -> PathBuf
where
    FExists: Fn(&Path) -> bool,
    FWritable: Fn(&Path) -> bool,
{
    if explicit_state.is_some() || explicit_cred.is_some() {
        return resolve_default_edge_paths(explicit_state, explicit_cred).0;
    }
    if is_windows && !is_service {
        if let Some(lad) = local_app_data {
            let desktop_dir = lad.join("IM.codes").join("node");
            let desktop_has_cred = has_file(&default_credential_path(&desktop_dir));
            let service_has_cred = has_file(&default_credential_path(&default_resolved_state));
            // Align with the service default directory whenever the caller can share it,
            // falling back to LOCALAPPDATA only for user-mode installs or unprivileged fallback.
            if (desktop_has_cred && !service_has_cred) || !can_write_dir(&default_resolved_state) {
                return desktop_dir;
            }
        }
    }
    default_resolved_state
}

fn dir_appears_writable_for_lock(dir: &Path) -> bool {
    if !dir.exists() {
        return false;
    }
    let probe = dir.join(format!(".imcodes-write-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeMissingCredentialPlan {
    AnonymousEnroll { server_url: String },
    FailMissingCredential,
}

/// Decides whether a non-`install` runtime startup with no `credential.json` should enroll
/// anonymously or fail fast as a missing credential.
pub fn resolve_runtime_missing_credential_plan(
    cred_exists: bool,
    explicit_anonymous: bool,
    explicit_headless: bool,
    interactive_tty: bool,
    open_local_panel_fallback: bool,
    server_url: Option<&str>,
) -> RuntimeMissingCredentialPlan {
    if cred_exists {
        return RuntimeMissingCredentialPlan::FailMissingCredential;
    }
    if explicit_anonymous || open_local_panel_fallback || (!explicit_headless && interactive_tty) {
        let resolved_url = server_url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_ANONYMOUS_SERVER_URL)
            .to_string();
        return RuntimeMissingCredentialPlan::AnonymousEnroll {
            server_url: resolved_url,
        };
    }
    RuntimeMissingCredentialPlan::FailMissingCredential
}

/// Returns `true` when `--open-local-panel` finds no running local panel and no credential exists
/// yet (unless `--headless` was explicitly requested without `--anonymous`), so it can bootstrap
/// an anonymous local daemon + panel and open the window cleanly.
pub fn should_fallback_open_local_panel_to_runtime(
    reason: local_panel_window::LocalPanelWindowReason,
    cred_exists: bool,
    explicit_anonymous: bool,
    explicit_headless: bool,
) -> bool {
    reason == local_panel_window::LocalPanelWindowReason::NoPanel
        && !cred_exists
        && (!explicit_headless || explicit_anonymous)
}

async fn ensure_anonymous_or_load_credential_with<FAnon, FutAnon, FPersist>(
    cred_path: &Path,
    anon_enroll: FAnon,
    persist_cred: FPersist,
) -> Result<(ControlledNodeCredential, bool), String>
where
    FAnon: FnOnce() -> FutAnon,
    FutAnon: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersist: FnOnce(&ControlledNodeCredential) -> Result<(), String>,
{
    if cred_path.exists() {
        return load_credential(cred_path)
            .map(|c| (c, false))
            .map_err(|e| format!("credential error at {}: {e}", cred_path.display()));
    }
    let _enroll_lock = instance_lock::acquire_credential_enroll_lock(cred_path).await?;
    if cred_path.exists() {
        return load_credential(cred_path)
            .map(|c| (c, false))
            .map_err(|e| format!("credential error at {}: {e}", cred_path.display()));
    }
    let mut cred = anon_enroll()
        .await
        .map_err(|e| format!("anonymous enrollment failed: {e}"))?;
    if cred.bound_user.is_none() {
        cred.bound_user = enrollment::resolve_binding_user_for_enrollment();
    }
    persist_cred(&cred)
        .map_err(|e| format!("failed to persist credential: {e}"))?;
    Ok((cred, true))
}

async fn resolve_runtime_credential_with<FAnon, FutAnon, FPersist>(
    cred_path: &Path,
    explicit_anonymous: bool,
    explicit_headless: bool,
    interactive_tty: bool,
    open_local_panel_fallback: bool,
    server_url: Option<&str>,
    anon_enroll: FAnon,
    persist_cred: FPersist,
) -> Result<(ControlledNodeCredential, bool), String>
where
    FAnon: FnOnce(String) -> FutAnon,
    FutAnon: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersist: FnOnce(&ControlledNodeCredential) -> Result<(), String>,
{
    if cred_path.exists() {
        return load_credential(cred_path)
            .map(|c| (c, false))
            .map_err(|e| format!("credential error at {}: {e}", cred_path.display()));
    }
    match resolve_runtime_missing_credential_plan(
        false,
        explicit_anonymous,
        explicit_headless,
        interactive_tty,
        open_local_panel_fallback,
        server_url,
    ) {
        RuntimeMissingCredentialPlan::AnonymousEnroll {
            server_url: anon_origin,
        } => {
            ensure_anonymous_or_load_credential_with(
                cred_path,
                || anon_enroll(anon_origin),
                persist_cred,
            )
            .await
        }
        RuntimeMissingCredentialPlan::FailMissingCredential => {
            let err = load_credential(cred_path)
                .err()
                .map(|e| e.to_string())
                .unwrap_or_else(|| "missing credential file".to_string());
            Err(format!("credential error at {}: {err}", cred_path.display()))
        }
    }
}

/// Acquires the daemon single-instance lock BEFORE checking/enrolling credentials so concurrent
/// first-time launches on the same `state_dir` cannot register duplicate anonymous identities
/// or leave the running daemon and on-disk credential diverged.
#[allow(clippy::too_many_arguments)]
async fn bootstrap_runtime_lock_and_credential_with<FLock, FAnon, FutAnon, FPersist>(
    cfg: &EdgeConfig,
    is_upgrade_probe: bool,
    is_superseded: bool,
    explicit_anonymous: bool,
    explicit_headless: bool,
    interactive_tty: bool,
    open_local_panel_fallback: bool,
    server_url: Option<&str>,
    acquire_lock: FLock,
    anon_enroll: FAnon,
    persist_cred: FPersist,
) -> Result<
    Option<(
        Option<instance_lock::InstanceLockHandle>,
        ControlledNodeCredential,
        bool,
    )>,
    String,
>
where
    FLock: FnOnce() -> Result<instance_lock::InstanceLockHandle, instance_lock::InstanceLockConflict>,
    FAnon: FnOnce(String) -> FutAnon,
    FutAnon: Future<Output = Result<ControlledNodeCredential, String>>,
    FPersist: FnOnce(&ControlledNodeCredential) -> Result<(), String>,
{
    let instance_lock = if !is_upgrade_probe {
        if is_superseded {
            return Ok(None);
        }
        match acquire_lock() {
            Ok(handle) => Some(handle),
            Err(conflict) => {
                eprintln!(
                    "imcodes-edge: another active daemon holds lock for {} (pid={:?}); exiting",
                    cfg.state_dir.display(),
                    conflict.holder.as_ref().map(|h| h.pid),
                );
                return Ok(None);
            }
        }
    } else {
        None
    };

    let (cred, enrolled_anonymously) = resolve_runtime_credential_with(
        &cfg.credential_path,
        explicit_anonymous,
        explicit_headless,
        interactive_tty,
        open_local_panel_fallback,
        server_url,
        anon_enroll,
        persist_cred,
    )
    .await?;

    Ok(Some((instance_lock, cred, enrolled_anonymously)))
}

pub fn run_default_cli() {
    run_cli_with_extension(Arc::new(NoopEdgeExtension));
}

pub fn run_cli_with_extension(ext: Arc<dyn EdgeExtension>) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(target_os = "macos")]
    if args.first().map(|s| s.as_str()) == Some(computer_use::INTERNAL_SPAWN_DISCLAIMED_FLAG) {
        let code = computer_use::run_disclaimed_macos_spawn_cli(&args[1..]);
        std::process::exit(code);
    }
    #[cfg(target_os = "macos")]
    if args.first().map(|s| s.as_str()) == Some(computer_use::INTERNAL_MACOS_TYPE_TEXT_FLAG) {
        let code = computer_use::run_macos_cgevent_type_text_cli();
        std::process::exit(code);
    }
    #[cfg(target_os = "macos")]
    if args.first().map(|s| s.as_str()) == Some(computer_use::INTERNAL_MACOS_CLICK_FLAG) {
        let code = computer_use::run_macos_cgevent_click_cli();
        std::process::exit(code);
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to build tokio runtime");
    rt.block_on(async_main_with_extension(args, ext));
}

fn dispatch_cli_extension_subcommand(ext: &dyn EdgeExtension, args: &[String]) -> Option<i32> {
    let first = args.first().map(|s| s.as_str())?;
    if first == "install" || first.starts_with('-') {
        return None;
    }
    ext.handle_cli_subcommand(args)
}

pub async fn async_main_with_extension(args: Vec<String>, ext: Arc<dyn EdgeExtension>) {
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{DAEMON_VERSION}");
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("--pty-host") {
        let mut max_sessions: usize = terminal::PTY_HOST_DEFAULT_MAX_TERMINALS;
        let mut i = 1;
        while i < args.len() {
            match args[i].as_str() {
                "--max-sessions" if i + 1 < args.len() => {
                    match args[i + 1].parse::<usize>() {
                        Ok(n) if n > 0 && n <= terminal::PTY_HOST_MAX_TERMINALS_CAP => {
                            max_sessions = n;
                            i += 2;
                        }
                        _ => {
                            eprintln!(
                                "imcodes-edge: invalid --max-sessions value: {}",
                                args[i + 1]
                            );
                            std::process::exit(2);
                        }
                    }
                }
                other => {
                    eprintln!("imcodes-edge: unrecognized --pty-host option: {other}");
                    std::process::exit(2);
                }
            }
        }
        terminal::run_pty_host_stdio(max_sessions).await;
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("port-forward") {
        let code = handle_port_forward_cli(&args[1..]);
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("setup-qr") {
        let code = handle_setup_qr_cli(&args[1..]).await;
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("proximity-unlock-grant") {
        let mut state_dir: Option<std::path::PathBuf> = None;
        let mut i = 1;
        while i < args.len() {
            match args[i].as_str() {
                "--state-dir" if i + 1 < args.len() => {
                    state_dir = Some(std::path::PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--json" => i += 1,
                other => {
                    eprintln!("imcodes-edge: unrecognized proximity-unlock-grant option: {other}");
                    std::process::exit(2);
                }
            }
        }
        let dir = state_dir.unwrap_or_else(crate::config::default_state_dir);
        match crate::local_proximity_unlock::mint_enable_grant(&dir) {
            Ok(res) => {
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "grant": res.grant,
                        "expiresAtMs": res.expires_at_ms
                    })
                );
                return;
            }
            Err(err) => {
                let safe = crate::local_proximity_unlock::sanitize_proximity_unlock_error(&err);
                println!("{}", serde_json::json!({ "ok": false, "error": safe }));
                std::process::exit(1);
            }
        }
    }
    #[cfg(windows)]
    if args.first().map(|s| s.as_str()) == Some(remote_desktop::windows_session::CU_SESSION_PROXY_FLAG)
    {
        let mut pipe: Option<String> = None;
        let mut i = 1;
        while i < args.len() {
            if args[i] == "--pipe" && i + 1 < args.len() {
                pipe = Some(args[i + 1].clone());
                i += 2;
            } else {
                i += 1;
            }
        }
        let code = match pipe {
            Some(p) => remote_desktop::windows_session::run_cu_session_proxy_cli(&p),
            None => 2,
        };
        std::process::exit(code);
    }
    if let Some(code) = dispatch_cli_extension_subcommand(ext.as_ref(), &args) {
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }

    let is_install_cmd = args.first().map(|s| s.as_str()) == Some("install");
    let open_local_panel = args.iter().any(|a| a == "--open-local-panel");
    let enroll_stdin = args.iter().any(|a| a == "--enroll-stdin");
    let anonymous = args.iter().any(|a| a == "--anonymous");
    let no_os_register = args.iter().any(|a| a == "--no-os-register");
    let json_output = args.iter().any(|a| a == "--json");
    let health_watchdog = args.iter().any(|a| a == "--health-watchdog");
    let with_remote_desktop = args.iter().any(|a| a == "--with-remote-desktop");
    let no_remote_desktop = args.iter().any(|a| a == "--no-remote-desktop");
    let explicit_headless = args.iter().any(|a| a == "--headless");
    let headless =
        explicit_headless || (!is_install_cmd && !health_watchdog && !open_local_panel);

    let mut state_dir: Option<PathBuf> = None;
    let mut credential_path: Option<PathBuf> = None;
    let mut enroll_file: Option<PathBuf> = None;
    let mut bin_dest: Option<PathBuf> = None;
    let mut service_dir: Option<PathBuf> = None;
    let mut server_url: Option<String> = None;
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
            "--server-url" if idx + 1 < args.len() => {
                match normalize_server_origin(&args[idx + 1]) {
                    Ok(origin) => server_url = Some(origin),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --server-url: {e}");
                        std::process::exit(2);
                    }
                }
                idx += 2;
            }
            s if s.starts_with("--server-url=") => {
                match normalize_server_origin(&s["--server-url=".len()..]) {
                    Ok(origin) => server_url = Some(origin),
                    Err(e) => {
                        eprintln!("imcodes-edge: invalid --server-url: {e}");
                        std::process::exit(2);
                    }
                }
                idx += 1;
            }
            "--anonymous"
            | "--enroll-stdin"
            | "--open-local-panel"
            | "--headless"
            | "--no-os-register"
            | "--foreground"
            | "--json"
            | "--health-watchdog"
            | "--with-remote-desktop"
            | "--no-remote-desktop" => {
                idx += 1;
            }
            other => {
                eprintln!("imcodes-edge: unrecognized option: {other}");
                std::process::exit(2);
            }
        }
    }

    let mut open_local_panel_fallback = false;
    let (resolved_state, resolved_cred) = if open_local_panel {
        if is_install_cmd {
            eprintln!("imcodes-edge: --open-local-panel cannot be combined with install");
            std::process::exit(2);
        }
        let default_resolved = resolve_default_edge_paths(None, None).0;
        let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        #[cfg(windows)]
        let is_service = crate::remote_desktop::windows_session::is_service_process();
        #[cfg(not(windows))]
        let is_service = false;
        let user_state = resolve_open_local_panel_cli_state_dir_with(
            state_dir,
            credential_path.clone(),
            cfg!(windows),
            is_service,
            local_app_data.as_deref(),
            default_resolved,
            |p| p.is_file(),
            dir_appears_writable_for_lock,
        );
        let user_cred = credential_path
            .clone()
            .unwrap_or_else(|| default_credential_path(&user_state));
        let outcome = local_panel_window::open_local_panel_cli(&user_state).await;
        if should_fallback_open_local_panel_to_runtime(
            outcome.reason,
            user_cred.is_file(),
            anonymous,
            explicit_headless,
        ) {
            open_local_panel_fallback = true;
            (user_state, user_cred)
        } else {
            return;
        }
    } else {
        resolve_default_edge_paths(state_dir, credential_path)
    };
    if health_watchdog {
        if is_install_cmd {
            eprintln!("imcodes-edge: --health-watchdog cannot be combined with install");
            std::process::exit(2);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = resolved_state;
            eprintln!("imcodes-edge: --health-watchdog is macOS-only");
            std::process::exit(1);
        }
        #[cfg(target_os = "macos")]
        {
            match crate::service::run_macos_health_watchdog(&resolved_state) {
                Ok(_res) => return,
                Err(e) => {
                    eprintln!("imcodes-edge: health watchdog failed: {e}");
                    std::process::exit(1);
                }
            }
        }
    }
    let mut cfg = EdgeConfig {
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
    cfg.headless = resolve_edge_install_headless(
        explicit_headless,
        is_install_cmd,
        installer_launch,
        health_watchdog,
        open_local_panel,
    );
    let is_install = is_install_cmd || installer_launch;
    let interactive_console = is_interactive_console(
        installer_launch,
        no_os_register,
        json_output,
        std::io::stdout().is_terminal(),
    );

    let locale = if interactive_console {
        init_installer_console();
        detect_installer_locale()
    } else {
        String::new()
    };

    if anonymous && (enroll_stdin || enroll_file.is_some()) {
        eprintln!("imcodes-edge: --anonymous cannot be combined with --enroll-stdin or --enroll-file");
        std::process::exit(2);
    }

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
        if let Err(e) = persist_trust_peers(&cfg.state_dir, &trust_peers) {
            eprintln!("imcodes-edge: {e}");
            std::process::exit(1);
        }
        if let Some(payload) = explicit_payload {
            let mut cred = match redeem_enrollment_v2_in_state_dir(&payload, &cfg.state_dir).await {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("imcodes-edge: enroll v2 redeem failed: {e}");
                    std::process::exit(1);
                }
            };
            if cred.bound_user.is_none() {
                cred.bound_user = enrollment::resolve_binding_user_for_enrollment();
            }
            if let Err(e) = enrollment::persist_credential_and_identity_under_lock(&cfg, &cred).await {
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
        if anonymous && (enroll_stdin || enroll_file.is_some()) {
            eprintln!("imcodes-edge: --anonymous cannot be combined with --enroll-stdin or --enroll-file");
            std::process::exit(2);
        }
        let resolved_anon_url = if anonymous {
            Some(
                server_url
                    .clone()
                    .unwrap_or_else(|| DEFAULT_ANONYMOUS_SERVER_URL.to_string()),
            )
        } else {
            None
        };
        let target_bin = bin_dest.unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                crate::config::default_macos_install_executable_path(&cfg.state_dir)
            } else {
                cfg.state_dir.join(
                    current_exe
                        .file_name()
                        .unwrap_or_else(|| std::ffi::OsStr::new("imcodes-edge")),
                )
            }
        });
        let target_bin_for_entry = target_bin.clone();
        let target_bin_dir = if target_bin != current_exe {
            target_bin.parent()
        } else {
            None
        };
        let service_dir_ref = service_dir.as_deref();
        let cfg_for_rd = cfg.clone();
        let cfg_for_wait = cfg.clone();
        let state_dir_for_redeem = cfg.state_dir.clone();
        let state_dir_for_anon = cfg.state_dir.clone();
        let locale_for_rd = locale.clone();
        let feature_enabled = remote_desktop::is_remote_desktop_feature_enabled();
        let env_opt_in = env_install_remote_desktop_opt_in();
        let payload_with_rd = explicit_payload
            .as_ref()
            .or(embedded_payload.as_ref())
            .and_then(|p| p.with_remote_desktop);
        let anon_url_for_enroll = resolved_anon_url.clone();
        let outcome = execute_install_with_service_lifecycle(
            &cfg,
            platform,
            &locale,
            interactive_console,
            &target_bin,
            &trust_peers,
            explicit_payload.as_ref(),
            embedded_payload.as_ref(),
            resolved_anon_url.as_deref(),
            &mut |facts| warn_before_install(&locale, facts),
            &|| {
                requires_elevation_before_writes(
                    platform,
                    !no_os_register,
                    &cfg.state_dir,
                    &cfg.credential_path,
                    target_bin_dir,
                    service_dir_ref,
                )
            },
            |payload| {
                let state_dir_for_redeem = state_dir_for_redeem.clone();
                async move {
                    let mut cred =
                        redeem_enrollment_v2_in_state_dir(&payload, &state_dir_for_redeem).await?;
                    if cred.bound_user.is_none() {
                        cred.bound_user = enrollment::resolve_binding_user_for_enrollment();
                    }
                    Ok(cred)
                }
            },
            || {
                let state_dir_for_anon = state_dir_for_anon.clone();
                async move {
                    let url = anon_url_for_enroll
                        .as_deref()
                        .unwrap_or(DEFAULT_ANONYMOUS_SERVER_URL);
                    let mut cred =
                        anonymous_enroll_in_state_dir(url, None, None, None, &state_dir_for_anon)
                            .await?;
                    if cred.bound_user.is_none() {
                        cred.bound_user = enrollment::resolve_binding_user_for_enrollment();
                    }
                    Ok(cred)
                }
            },
            &|peers| persist_trust_peers(&cfg.state_dir, peers),
            &|| {
                if target_bin != current_exe {
                    service::stop_existing_service_before_install(!no_os_register)
                } else {
                    Ok(false)
                }
            },
            &|stopped| {
                service::restore_existing_service_on_rollback(!no_os_register, stopped)
            },
            &|cred| persist_credential_and_identity(&cfg, cred),
            &|| {
                if target_bin != current_exe {
                    if cfg!(target_os = "macos") {
                        crate::service::install_macos_node_app_bundle(
                            &current_exe,
                            &target_bin,
                            crate::config::DAEMON_VERSION,
                        )
                    } else {
                        enrollment::copy_clean_executable(&current_exe, &target_bin)
                    }
                } else {
                    Ok(())
                }
            },
            &|| {
                let _ =
                    remote_desktop::artifact::migrate_legacy_linux_worker_if_present(&cfg.state_dir);
            },
            |cred| async move {
                install_remote_desktop_on_install(
                    &cfg_for_rd,
                    cred,
                    &locale_for_rd,
                    interactive_console,
                    json_output,
                    feature_enabled,
                    with_remote_desktop,
                    no_remote_desktop,
                    env_opt_in,
                    payload_with_rd,
                )
                .await
            },
            &|| {
                if !no_os_register {
                    clear_stale_health_lease(&cfg);
                }
            },
            &|| install_service_definition(&cfg, &target_bin, service_dir_ref, !no_os_register),
            |not_before_ms| async move { wait_for_online_lease(&cfg_for_wait, not_before_ms).await },
            &|| load_credential(&cfg.credential_path),
            &|server_id| {
                let _ = server_id;
                let pf_id = load_or_create_port_forward_identity(
                    &cfg.state_dir.join(PORT_FORWARD_IDENTITY_BASENAME),
                );
                let fp = compute_port_forward_identity_fingerprint(&pf_id.public_key_b64).ok();
                (pf_id.public_key_b64, fp)
            },
        )
        .await;

        match outcome {
            Ok(InstallOutcome::Declined) => {
                println!("{}", controlled_node_install_declined(&locale));
                hold_console_for_reader(true, &locale);
            }
            Ok(InstallOutcome::CompletedInteractive {
                success_block,
                port_forward_line,
                has_confirmed_credential,
            }) => {
                if !no_os_register && !cfg.headless {
                    let _ = local_panel_window::ensure_desktop_entry(&target_bin_for_entry).await;
                }
                println!("{success_block}");
                println!("{port_forward_line}");
                if let Some(disposition) = resolve_post_install_onboarding_disposition(
                    installer_launch,
                    has_confirmed_credential,
                ) {
                    let _ = macos_privacy::trigger_standalone_controlled_node_post_install_onboarding(
                        installer_launch,
                        disposition,
                        explicit_headless,
                    )
                    .await;
                }
                hold_console_for_reader(true, &locale);
            }
            Ok(InstallOutcome::CompletedJson {
                binary_path,
                service_path,
                remote_desktop_installed,
                has_confirmed_credential,
            }) => {
                if !no_os_register && !cfg.headless {
                    let _ = local_panel_window::ensure_desktop_entry(&target_bin_for_entry).await;
                }
                if let Some(disposition) = resolve_post_install_onboarding_disposition(
                    installer_launch,
                    has_confirmed_credential,
                ) {
                    let _ = macos_privacy::trigger_standalone_controlled_node_post_install_onboarding(
                        installer_launch,
                        disposition,
                        explicit_headless,
                    )
                    .await;
                }
                println!(
                    "{}",
                    format_install_json_value(
                        &binary_path,
                        &service_path,
                        remote_desktop_installed,
                    )
                );
            }
            Err(err) => {
                fail_install(
                    &locale,
                    platform,
                    interactive_console,
                    &err.raw_error,
                    Some(err.cause),
                );
            }
        }
        return;
    }

    let is_superseded = instance_lock::is_superseded_exe_path(&current_exe);
    let state_dir_for_runtime_anon = cfg.state_dir.clone();
    let (instance_lock, mut cred, enrolled_anonymously) = match bootstrap_runtime_lock_and_credential_with(
        &cfg,
        service::is_upgrade_probe_process(),
        is_superseded,
        anonymous,
        explicit_headless,
        std::io::stdout().is_terminal(),
        open_local_panel_fallback,
        server_url.as_deref(),
        || instance_lock::acquire_daemon_instance_lock(&cfg, &current_exe),
        |origin| {
            let state_dir_for_runtime_anon = state_dir_for_runtime_anon.clone();
            async move {
                anonymous_enroll_in_state_dir(
                    &origin,
                    None,
                    None,
                    None,
                    &state_dir_for_runtime_anon,
                )
                .await
            }
        },
        |cred| persist_credential_and_identity(&cfg, cred),
    )
    .await
    {
        Ok(Some(res)) => res,
        Ok(None) => {
            if is_superseded {
                eprintln!(
                    "imcodes-edge: refusing to run from superseded executable {}",
                    current_exe.display()
                );
            }
            std::process::exit(0);
        }
        Err(msg) => {
            eprintln!("imcodes-edge: {msg}");
            std::process::exit(1);
        }
    };
    if enrolled_anonymously {
        eprintln!(
            "imcodes-edge: enrolled anonymously (unclaimed); nodeId={} serverUrl={}",
            cred.node_id.as_deref().unwrap_or("-"),
            cred.server_url
        );
    }
    let _ = enrollment::resolve_or_backfill_bound_user(&cfg, &mut cred);
    let _ = upgrade::cleanup_stale_deleted_upgrade_artifacts(
        cfg.binary_path.as_deref().unwrap_or(&current_exe),
    );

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
        service::spawn_self_rss_watchdog(shutdown_rx.clone());
        tokio::task::spawn_blocking(|| {
            let _ = service::systemd_transient_scope_config();
        });
        let keepalive_cfg = cfg.clone();
        let keepalive_exe = current_exe.clone();
        let keepalive_shutdown = shutdown_rx.clone();
        tokio::task::spawn_blocking(move || {
            service::reconcile_service_keepalive_on_startup_after_upgrade(
                &keepalive_cfg,
                &keepalive_exe,
                keepalive_shutdown,
            );
        });
    }

    let cred_shared = Arc::new(tokio::sync::Mutex::new(cred.clone()));
    let (cred_watch_tx, mut cred_watch_rx) = watch::channel(cred.clone());
    let (ws_state_tx, ws_state_rx) = watch::channel("connecting".to_string());
    let (server_conn_tx, server_conn_rx) = watch::channel(None);
    let bridge = Arc::new(EdgeRemoteDesktopBridge::new(
        cfg.clone(),
        Arc::clone(&cred_shared),
    ));
    let dyn_bridge: Arc<dyn RemoteDesktopBridge> = bridge.clone();
    let linux_a11y_coord = Arc::new(
        remote_desktop::linux_desktop::LinuxDesktopA11yCoordination::from_state_dir(&cfg.state_dir),
    );
    let shared_media = crate::ws_client::build_shared_runtime_media(
        &cfg,
        Arc::clone(&cred_shared),
        Arc::clone(&dyn_bridge),
        Some(Arc::clone(&linux_a11y_coord)),
        Arc::clone(&ext),
    );
    let panel_callbacks: Arc<dyn local_panel::LocalPanelCallbacks> = Arc::new(
        local_panel::EdgeLocalPanelCallbacks::new(
            cfg.state_dir.clone(),
            cred_watch_rx.clone(),
            Arc::clone(&shared_media.bridge),
            ws_state_rx,
        )
        .with_server_connection_rx(server_conn_rx)
        .with_computer_use(Arc::clone(&shared_media.computer_use))
        .with_cred_sync(
            cfg.clone(),
            Arc::clone(&cred_shared),
            cred_watch_tx.clone(),
        ),
    );
    let entry_exe = current_exe.clone();
    tokio::spawn(async move {
        let res = local_panel_window::ensure_desktop_entry(&entry_exe).await;
        match res {
            local_panel_window::DesktopEntryResult::Preserved => {
                eprintln!("imcodes-edge: warning: existing user-created aiDesk desktop entry was preserved");
            }
            local_panel_window::DesktopEntryResult::Created
            | local_panel_window::DesktopEntryResult::Repaired => {
                eprintln!("imcodes-edge: aiDesk desktop entry {}", res.as_str());
            }
            _ => {}
        }
        // macOS LaunchDaemon always runs with `--headless`, so startup MUST still consume any
        // pre-queued `macos-permission-onboarding.pending` marker once `aiDesk.to` is installed
        // (respecting `IMCODES_HOME` and `IMCODES_SKIP_POST_INSTALL_ONBOARDING=1` internally).
        let _ = macos_privacy::consume_queued_macos_permission_onboarding().await;
    });
    let sidecar_task = local_panel_window::spawn_aidesk_local_ui_background_tasks(
        cred_watch_rx.clone(),
        current_exe.clone(),
        Some(cfg.state_dir.clone()),
        shutdown_rx.clone(),
    );
    let macos_refresh_task = macos_aidesk_refresh::spawn_macos_aidesk_app_refresh_task(
        cfg.clone(),
        Arc::clone(&dyn_bridge),
        shutdown_rx.clone(),
    );
    let linux_a11y_task = remote_desktop::linux_desktop::spawn_linux_desktop_a11y_repair_task(
        cfg.clone(),
        Arc::clone(&dyn_bridge),
        Arc::clone(&linux_a11y_coord),
        shutdown_rx.clone(),
    );
    let panel_open_state_dir = if open_local_panel_fallback {
        Some(cfg.state_dir.clone())
    } else {
        None
    };
    let mut panel_shutdown_rx = shutdown_rx.clone();
    let panel_task = tokio::spawn(async move {
        // Wait until a validated public nodeId is available (matching Node's startLocalManagement
        // semantics: legacy credentials without nodeId stay unready until WS heartbeat_ack adopts it).
        loop {
            if *panel_shutdown_rx.borrow() {
                return;
            }
            let ready = cred_watch_rx
                .borrow()
                .node_id
                .as_deref()
                .is_some_and(crate::enrollment::is_valid_node_id);
            if ready {
                break;
            }
            tokio::select! {
                changed = panel_shutdown_rx.changed() => {
                    if changed.is_err() || *panel_shutdown_rx.borrow() {
                        return;
                    }
                }
                res = cred_watch_rx.changed() => {
                    if res.is_err() {
                        return;
                    }
                }
            }
        }
        let panel_addr =
            std::net::SocketAddr::from(([127, 0, 0, 1], local_panel::LOCAL_PANEL_PORT));
        let server = match local_panel::start_local_panel(
            panel_addr,
            panel_callbacks,
            panel_shutdown_rx.clone(),
        )
        .await
        {
            Ok(server) => {
                eprintln!("imcodes-edge: local panel listening on {}", server.url());
                if let Some(panel_state_dir) = panel_open_state_dir {
                    tokio::spawn(async move {
                        let _ = local_panel_window::open_local_panel_cli(&panel_state_dir).await;
                    });
                }
                server
            }
            Err(err) => {
                eprintln!("imcodes-edge: warning: local panel unavailable on {panel_addr}: {err}");
                return;
            }
        };
        while !*panel_shutdown_rx.borrow() {
            if panel_shutdown_rx.changed().await.is_err() {
                break;
            }
        }
        server.shutdown().await;
    });
    let shutdown_tx_cleanup = shutdown_tx.clone();
    let bridge_cleanup = Arc::clone(&shared_media.bridge);
    match crate::ws_client::run_ws_loop_with_shared_media(
        cfg,
        cred_shared,
        shared_media,
        shutdown_rx,
        shutdown_tx,
        Some(cred_watch_tx),
        Some(ws_state_tx),
        Some(server_conn_tx),
        instance_lock.clone(),
    )
    .await
    {
        ConnectionExitReason::Shutdown => {
            let _ = shutdown_tx_cleanup.send(true);
            let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), async {
                let rd = bridge_cleanup.shutdown_for_upgrade();
                let panel = async {
                    let _ = panel_task.await;
                };
                let sidecar = async {
                    if let Some(task) = sidecar_task {
                        let _ = task.await;
                    }
                };
                let macos_refresh = async {
                    if let Some(task) = macos_refresh_task {
                        let _ = task.await;
                    }
                };
                let linux_a11y = async {
                    if let Some(task) = linux_a11y_task {
                        let _ = task.await;
                    }
                };
                let (_rd_res, (), (), (), ()) =
                    tokio::join!(rd, panel, sidecar, macos_refresh, linux_a11y);
            })
            .await;
            if let Some(ref lock) = instance_lock {
                lock.release();
            }
            // Exit explicitly instead of falling into tokio Runtime::drop(), which would block
            // indefinitely on any lingering spawn_blocking worker thread.
            std::process::exit(0);
        }
        ConnectionExitReason::PermanentClose { code, reason } => {
            let _ = shutdown_tx_cleanup.send(true);
            let _ = tokio::time::timeout(
                tokio::time::Duration::from_secs(2),
                bridge_cleanup.shutdown_for_upgrade(),
            )
            .await;
            let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), panel_task).await;
            if let Some(task) = sidecar_task {
                let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), task).await;
            }
            if let Some(task) = macos_refresh_task {
                let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), task).await;
            }
            if let Some(task) = linux_a11y_task {
                let _ = tokio::time::timeout(tokio::time::Duration::from_secs(2), task).await;
            }
            if let Some(ref lock) = instance_lock {
                lock.release();
            }
            eprintln!("imcodes-edge: permanent ws close {code}: {reason}");
            std::process::exit(3);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use uuid::Uuid;

    fn sample_payload() -> EnrollmentPayload {
        EnrollmentPayload {
            server_url: "https://im.example.com".to_string(),
            enroll_token: "tok_abc".to_string(),
            abi_profile: Some("edge".to_string()),
            owner_name: Some("Alice".to_string()),
            with_remote_desktop: None,
        }
    }

    fn sample_cred() -> ControlledNodeCredential {
        ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".to_string(),
            server_url: "https://im.example.com".to_string(),
            node_id: Some("1234567890".to_string()),
            token: "node_tok".to_string(),
            install_id: "inst_1".to_string(),
            abi_profile: "edge".to_string(),
            node_role: "controlled".to_string(),
            ref_name: None,
            display_name: Some("edge-host".to_string()),
            enrolled_at: Some(1234),
            bound_user: None,
            claim_state: None,
        }
    }

    #[test]
    fn interactive_console_mode_matches_acceptance_contract() {
        assert!(is_interactive_console(true, false, false, true));
        assert!(!is_interactive_console(false, false, false, true));
        assert!(!is_interactive_console(true, true, false, true));
        assert!(!is_interactive_console(true, false, true, true));
        assert!(!is_interactive_console(true, false, false, false));
    }

    #[tokio::test]
    async fn install_decline_or_unix_elevation_failure_writes_zero_files_even_with_trust_peers() {
        let dir = std::env::temp_dir().join(format!("imcodes_main_nowrite_{}", Uuid::new_v4()));
        let state_dir = dir.join("node");
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = state_dir.join("imcodes-edge");
        let trust_peers = vec![("srv_1".to_string(), "PUBKEY_1".to_string())];
        let payload = sample_payload();

        let redeem_calls = AtomicUsize::new(0);
        let svc_calls = AtomicUsize::new(0);
        let wait_calls = AtomicUsize::new(0);

        // 1. Declined at warning countdown -> zero writes (including --trust-peer), zero redeem calls.
        let declined = execute_install_with(
            &cfg,
            InstallPlatform::Linux,
            "zh-CN",
            true,
            &target_bin,
            &trust_peers,
            Some(&payload),
            None,
            &mut |_| false,
            &|| false,
            |_| {
                redeem_calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(sample_cred()) }
            },
            &|peers| persist_trust_peers(&cfg.state_dir, peers),
            &|cred| persist_credential_and_identity(&cfg, cred),
            &|| Ok(()),
            &|| {},
            &|_| async { Ok(false) },
            &|| {},
            &|| {
                svc_calls.fetch_add(1, Ordering::SeqCst);
                Ok(state_dir.join("edge-ctl.service"))
            },
            |_| {
                wait_calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await;
        assert_eq!(declined, Ok(InstallOutcome::Declined));
        assert_eq!(redeem_calls.load(Ordering::SeqCst), 0);
        assert_eq!(svc_calls.load(Ordering::SeqCst), 0);
        assert!(!state_dir.exists());

        // 2. Non-root Unix system-dir elevation check fails BEFORE redeem or --trust-peer write.
        let sys_state = PathBuf::from("/etc/imcodes/node");
        let sys_cfg = EdgeConfig {
            credential_path: default_credential_path(&sys_state),
            state_dir: sys_state.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let elev_err = execute_install_with(
            &sys_cfg,
            InstallPlatform::Linux,
            "en-US",
            true,
            &target_bin,
            &trust_peers,
            Some(&payload),
            None,
            &mut |_| true,
            &|| {
                crate::install_report::requires_elevation_before_writes_with(
                    InstallPlatform::Linux,
                    true,
                    false,
                    &sys_state,
                    &sys_cfg.credential_path,
                    None,
                    Some(Path::new("/etc/systemd/system")),
                    &|p| !p.starts_with("/etc"),
                )
            },
            |_| {
                redeem_calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(sample_cred()) }
            },
            &|peers| persist_trust_peers(&cfg.state_dir, peers),
            &|cred| persist_credential_and_identity(&cfg, cred),
            &|| Ok(()),
            &|| {},
            &|_| async { Ok(false) },
            &|| {},
            &|| Ok(PathBuf::from("/etc/systemd/system/edge-ctl.service")),
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await
        .unwrap_err();
        assert_eq!(elev_err.cause, InstallFailureCause::NotElevated);
        assert_eq!(redeem_calls.load(Ordering::SeqCst), 0);
        assert!(!state_dir.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn non_interactive_windows_and_macos_skip_online_lease_wait_while_interactive_waits() {
        let dir = std::env::temp_dir().join(format!("imcodes_main_lease_gate_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = dir.join("imcodes-edge.exe");
        let payload = sample_payload();

        for platform in [InstallPlatform::Windows, InstallPlatform::Darwin] {
            let wait_calls = AtomicUsize::new(0);
            let out = execute_install_with(
                &cfg,
                platform,
                "en-US",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                &mut |_| true,
                &|| false,
                |_| async { Ok(sample_cred()) },
                &|_| Ok(()),
                &|_| Ok(()),
                &|| Ok(()),
                &|| {},
                &|_| async { Ok(true) },
                &|| {},
                &|| Ok(dir.join("svc")),
                |_| {
                    wait_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(()) }
                },
                &|| Ok(sample_cred()),
                &|_| ("PUB".into(), Some("fp".into())),
            )
            .await
            .unwrap();
            assert_eq!(wait_calls.load(Ordering::SeqCst), 0);
            assert!(matches!(
                out,
                InstallOutcome::CompletedJson {
                    remote_desktop_installed: true,
                    ..
                }
            ));

            let interactive_wait_calls = AtomicUsize::new(0);
            let interactive_out = execute_install_with(
                &cfg,
                platform,
                "zh-CN",
                true,
                &target_bin,
                &[],
                Some(&payload),
                None,
                &mut |_| true,
                &|| false,
                |_| async { Ok(sample_cred()) },
                &|_| Ok(()),
                &|_| Ok(()),
                &|| Ok(()),
                &|| {},
                &|_| async { Ok(true) },
                &|| {},
                &|| Ok(dir.join("svc")),
                |_| {
                    interactive_wait_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(()) }
                },
                &|| Ok(sample_cred()),
                &|_| ("PUB".into(), Some("fp".into())),
            )
            .await
            .unwrap();
            assert_eq!(interactive_wait_calls.load(Ordering::SeqCst), 1);
            assert!(matches!(interactive_out, InstallOutcome::CompletedInteractive { .. }));
        }
    }

    #[tokio::test]
    async fn install_redeem_errors_preserve_server_unreachable_vs_rejected_vs_unknown() {
        let dir = std::env::temp_dir().join(format!("imcodes_main_errcls_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = dir.join("imcodes-edge");
        let payload = sample_payload();

        let cases = [
            (
                "redeem_request_failed:error sending request for url (https://im.example.com)",
                InstallFailureCause::ServerUnreachable,
            ),
            (
                "redeem_http_401:invalid token",
                InstallFailureCause::EnrollmentRejected,
            ),
            (
                "redeem_http_500:upstream internal error",
                InstallFailureCause::Unknown,
            ),
        ];

        for (raw, expected) in cases {
            let err = execute_install_with(
                &cfg,
                InstallPlatform::Linux,
                "zh-CN",
                true,
                &target_bin,
                &[],
                Some(&payload),
                None,
                &mut |_| true,
                &|| false,
                move |_| async move { Err(raw.to_string()) },
                &|_| Ok(()),
                &|_| Ok(()),
                &|| Ok(()),
                &|| {},
                &|_| async { Ok(false) },
                &|| {},
                &|| Ok(dir.join("svc")),
                |_| async { Ok(()) },
                &|| Ok(sample_cred()),
                &|_| ("PUB".into(), Some("fp".into())),
            )
            .await
            .unwrap_err();
            assert_eq!(err.cause, expected, "raw={}", err.raw_error);
        }
    }

    #[test]
    fn remote_desktop_install_gating_respects_platform_flags_and_env() {
        // Windows (x64) and macOS (arm64, x64) install RD by default.
        for (os, arch) in [
            ("windows", "x64"),
            ("win", "x64"),
            ("macos", "arm64"),
            ("macos", "x64"),
            ("mac", "arm64"),
            ("mac", "x64"),
            ("darwin", "arm64"),
            ("darwin", "x64"),
        ] {
            assert!(
                should_install_remote_desktop_on_install(os, arch, true, false, false, false, None),
                "expected default ON for {os}/{arch}"
            );
            assert!(
                !should_install_remote_desktop_on_install(os, arch, true, false, true, false, Some(true)),
                "expected --no-remote-desktop OFF for {os}/{arch}"
            );
            assert!(
                !should_install_remote_desktop_on_install(os, arch, false, false, false, false, Some(true)),
                "expected feature disabled OFF for {os}/{arch}"
            );
            assert!(
                !should_install_remote_desktop_on_install(os, arch, false, true, false, true, Some(true)),
                "expected feature disabled to beat opt-in for {os}/{arch}"
            );
        }

        // Linux x64 is optional: OFF by default (and when payload has None/Some(false)),
        // ON with --with-remote-desktop, env opt-in, or enrollment payload withRemoteDesktop=true,
        // overridden by --no-remote-desktop / feature_enabled=false.
        assert!(!should_install_remote_desktop_on_install("linux", "x64", true, false, false, false, None));
        assert!(!should_install_remote_desktop_on_install("linux", "x64", true, false, false, false, Some(false)));
        assert!(should_install_remote_desktop_on_install("linux", "x64", true, true, false, false, None));
        assert!(should_install_remote_desktop_on_install("linux", "x64", true, false, false, true, None));
        assert!(should_install_remote_desktop_on_install("linux", "x64", true, false, false, false, Some(true)));
        assert!(!should_install_remote_desktop_on_install("linux", "x64", true, true, true, true, Some(true)));
        assert!(!should_install_remote_desktop_on_install("linux", "x64", false, true, false, true, Some(true)));

        // Unsupported arch (e.g., linux/arm64) always skips cleanly even when payload sets true.
        assert!(!should_install_remote_desktop_on_install("linux", "arm64", true, false, false, false, Some(true)));
        assert!(!should_install_remote_desktop_on_install("linux", "arm64", true, true, false, true, Some(true)));
        assert!(!should_install_remote_desktop_on_install("win", "arm64", true, true, false, true, Some(true)));

        // Env flag parser accepts 1/true/yes/on and rejects 0/false/other.
        for truthy in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(parse_truthy_env_flag(Some(truthy)));
        }
        for falsy in ["", "0", "false", "no", "off", "random"] {
            assert!(!parse_truthy_env_flag(Some(falsy)));
        }
        assert!(!parse_truthy_env_flag(None));
    }

    #[tokio::test]
    async fn fresh_default_linux_install_provisions_ocu_helper_even_when_rd_is_skipped() {
        let cred = sample_cred();
        let ocu_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ocu_called_inner = std::sync::Arc::clone(&ocu_called);
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let res = install_post_credential_artifacts_with(
            Some(cred),
            true,
            false,
            |c| async move {
                install_remote_desktop_on_install_with_desktop_io(
                    c,
                    "en-US",
                    false,
                    true,
                    "linux",
                    "x64",
                    true,
                    false,
                    false,
                    false,
                    None,
                    std::time::Duration::from_secs(5),
                    |_, _, _| async { unreachable!("RD should be skipped on default linux x64") },
                    |_| async { unreachable!("RD desktop should be skipped") },
                    || None,
                    &mut |_| {},
                    &mut |_| {},
                )
                .await
            },
            move |_c| {
                let flag = std::sync::Arc::clone(&ocu_called_inner);
                async move {
                    flag.store(true, std::sync::atomic::Ordering::Release);
                    Err("simulated_network_err".to_string())
                }
            },
            &mut |s| stdout.push(s.to_string()),
            &mut |s| stderr.push(s.to_string()),
        )
        .await;
        assert_eq!(res, Ok(false));
        assert!(ocu_called.load(std::sync::atomic::Ordering::Acquire));
        assert!(stdout.is_empty(), "json mode warnings must stay off stdout");
        assert!(stderr.iter().any(|l| l.contains("simulated_network_err")));
    }

    #[tokio::test]
    async fn execute_install_runs_rd_after_cred_before_service_and_keeps_failure_non_fatal() {
        let dir = std::env::temp_dir().join(format!("imcodes_main_rd_order_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = dir.join("imcodes-edge");
        let payload = sample_payload();
        let events = std::sync::Mutex::new(Vec::<&'static str>::new());

        // 1. Order check & success in JSON mode: redeem -> copy_bin -> persist_cred -> install_rd (receives cred) -> install_svc
        let out_ok = execute_install_with(
            &cfg,
            InstallPlatform::Darwin,
            "en-US",
            false,
            &target_bin,
            &[],
            Some(&payload),
            None,
            &mut |_| true,
            &|| false,
            |_| {
                events.lock().unwrap().push("redeem");
                async { Ok(sample_cred()) }
            },
            &|_| Ok(()),
            &|_| {
                events.lock().unwrap().push("persist_cred");
                Ok(())
            },
            &|| {
                events.lock().unwrap().push("copy_bin");
                Ok(())
            },
            &|| {},
            |cred| {
                events.lock().unwrap().push("install_rd");
                assert_eq!(cred.as_ref().and_then(|c| c.node_id.as_deref()), Some("1234567890"));
                async { Ok(true) }
            },
            &|| {},
            &|| {
                events.lock().unwrap().push("install_svc");
                Ok(dir.join("svc"))
            },
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await
        .unwrap();
        assert_eq!(
            *events.lock().unwrap(),
            vec!["redeem", "copy_bin", "persist_cred", "install_rd", "install_svc"]
        );
        assert_eq!(
            out_ok,
            InstallOutcome::CompletedJson {
                binary_path: target_bin.to_string_lossy().into_owned(),
                service_path: dir.join("svc").to_string_lossy().into_owned(),
                remote_desktop_installed: true,
                has_confirmed_credential: true,
            }
        );

        // 2. Non-fatal RD failure in JSON mode -> enrollment & service still succeed, single-line valid JSON reports remoteDesktopInstalled: false.
        let svc_calls_on_rd_err = AtomicUsize::new(0);
        let out_fail_json = execute_install_with(
            &cfg,
            InstallPlatform::Windows,
            "en-US",
            false,
            &target_bin,
            &[],
            Some(&payload),
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Err("download_failed: network unreachable".to_string()) },
            &|| {},
            &|| {
                svc_calls_on_rd_err.fetch_add(1, Ordering::SeqCst);
                Ok(dir.join("svc"))
            },
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await
        .unwrap();
        assert_eq!(svc_calls_on_rd_err.load(Ordering::SeqCst), 1);
        let InstallOutcome::CompletedJson {
            binary_path,
            service_path,
            remote_desktop_installed,
            ..
        } = out_fail_json
        else {
            panic!("expected CompletedJson");
        };
        assert!(!remote_desktop_installed);
        let line = format_install_json_value(&binary_path, &service_path, remote_desktop_installed).to_string();
        assert!(!line.contains('\n') && !line.contains('\r'));
        let parsed: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["ok"], serde_json::Value::Bool(true));
        assert_eq!(parsed["remoteDesktopInstalled"], serde_json::Value::Bool(false));

        // 3. Non-fatal RD failure in interactive mode -> install succeeds with bilingual warning in success block.
        let out_fail_interactive = execute_install_with(
            &cfg,
            InstallPlatform::Windows,
            "zh-CN",
            true,
            &target_bin,
            &[],
            Some(&payload),
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Err("not_available: rd artifact missing".to_string()) },
            &|| {},
            &|| Ok(dir.join("svc")),
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await
        .unwrap();
        let InstallOutcome::CompletedInteractive { success_block, .. } = out_fail_interactive else {
            panic!("expected CompletedInteractive");
        };
        assert!(success_block.contains("IM.codes 注册成功"));
        assert!(success_block.contains("远程桌面组件安装失败"));
        assert!(success_block.contains("not_available: rd artifact missing"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_help_retains_single_line_install_json_contract_with_rd_flags() {
        let help = usage_text();
        let install_line = help
            .lines()
            .find(|line| line.contains("imcodes-edge install"))
            .expect("install line in usage");
        assert!(install_line.contains("--with-remote-desktop"));
        assert!(install_line.contains("--no-remote-desktop"));
        assert!(install_line.contains("--json"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn install_rd_timeout_fires_on_blocking_subprocess_and_continues_service_creation() {
        let dir = std::env::temp_dir().join(format!("imcodes_edge_rd_timeout_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = dir.join("imcodes-edge");
        let payload = sample_payload();
        let svc_calls = AtomicUsize::new(0);
        let events = std::sync::Mutex::new(Vec::<&'static str>::new());
        let staging_dir = dir.join(".staging-unpack");
        let unpack_done = std::sync::Arc::new(tokio::sync::Notify::new());
        let unpack_done_clone = unpack_done.clone();
        let staging_clone = staging_dir.clone();
        let start = std::time::Instant::now();

        let out = execute_install_with(
            &cfg,
            InstallPlatform::Windows,
            "en-US",
            false,
            &target_bin,
            &[],
            Some(&payload),
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |cred| async move {
                install_remote_desktop_on_install_with_desktop(
                    cred,
                    "en-US",
                    false,
                    true,
                    "win",
                    "x64",
                    true,
                    false,
                    false,
                    false,
                    None,
                    std::time::Duration::from_millis(80),
                    move |_c, cancel_flag, deadline| {
                        let stage_for_blocking = staging_clone.clone();
                        let done_for_blocking = unpack_done_clone.clone();
                        async move {
                            let cancel_ctx =
                                remote_desktop::artifact::WorkerInstallCancelContext::new(
                                    cancel_flag,
                                    Some(deadline),
                                );
                            let entered = std::sync::Arc::new(tokio::sync::Notify::new());
                            let entered_for_blocking = entered.clone();
                            let join_res = tokio::task::spawn_blocking(move || {
                            {
                                std::fs::create_dir_all(&stage_for_blocking).unwrap();
                                let _guard = remote_desktop::artifact::StagingDirGuard::new(
                                    stage_for_blocking.clone(),
                                );
                                std::fs::write(
                                    stage_for_blocking.join("payload.bin"),
                                    b"partial",
                                )
                                .unwrap();
                                entered_for_blocking.notify_one();
                                let cmd_res =
                                    remote_desktop::artifact::run_bounded_command_with_timeout_cancellable(
                                        std::ffi::OsStr::new("sh"),
                                        &[
                                            std::ffi::OsStr::new("-c"),
                                            std::ffi::OsStr::new("exec sleep 30"),
                                        ],
                                        None,
                                        std::time::Duration::from_secs(30),
                                        4096,
                                        Some(&cancel_ctx),
                                    );
                                assert!(cmd_res.is_err());
                            }
                            done_for_blocking.notify_one();
                        });
                        entered.notified().await;
                        let _ = join_res.await;
                        remote_desktop::artifact::WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: None,
                            artifact_sha256: None,
                            reason: "windows_vd_unzip_timeout".to_string(),
                            install_error_code: Some(
                                remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ),
                        }
                        }
                    },
                    |_| async { None },
                    || None,
                )
                .await
            },
            &|| {},
            &|| {
                svc_calls.fetch_add(1, Ordering::SeqCst);
                events.lock().unwrap().push("install_svc");
                Ok(dir.join("svc"))
            },
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), Some("fp".into())),
        )
        .await
        .unwrap();

        assert!(start.elapsed() < std::time::Duration::from_secs(3));
        assert_eq!(svc_calls.load(Ordering::SeqCst), 1);
        assert_eq!(*events.lock().unwrap(), vec!["install_svc"]);
        assert_eq!(
            out,
            InstallOutcome::CompletedJson {
                binary_path: target_bin.to_string_lossy().into_owned(),
                service_path: dir.join("svc").to_string_lossy().into_owned(),
                remote_desktop_installed: false,
                has_confirmed_credential: true,
            }
        );
        unpack_done.notified().await;
        tokio::task::yield_now().await;
        assert!(!staging_dir.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn linux_install_desktop_provisioning_retries_missing_libs_stays_non_fatal_and_skips_headless() {
        use remote_desktop::artifact::WorkerInstallOutcome;
        use remote_desktop::linux_desktop::{
            LinuxDesktopProvisionFailure, LinuxDesktopProvisionResult,
        };
        use std::sync::atomic::AtomicUsize;

        // 1. Linux headless edition (payload None / Some(false), no CLI/env opt-in) installs neither RD worker nor desktop.
        for payload_rd in [None, Some(false)] {
            let install_calls = AtomicUsize::new(0);
            let desktop_calls = AtomicUsize::new(0);
            let res = install_remote_desktop_on_install_with_desktop(
                Some(sample_cred()),
                "en-US",
                false,
                true,
                "linux",
                "x64",
                true,
                false,
                false,
                false,
                payload_rd,
                std::time::Duration::from_secs(5),
                |_, _, _| {
                    install_calls.fetch_add(1, Ordering::SeqCst);
                    async {
                        WorkerInstallOutcome {
                            updated: true,
                            installed_version: Some("1.0.0".to_string()),
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "updated".to_string(),
                            install_error_code: None,
                        }
                    }
                },
                |_| {
                    desktop_calls.fetch_add(1, Ordering::SeqCst);
                    async { None }
                },
                || None,
            )
            .await;
            assert_eq!(res, Ok(false));
            assert_eq!(install_calls.load(Ordering::SeqCst), 0);
            assert_eq!(desktop_calls.load(Ordering::SeqCst), 0);
        }

        // 2. Payload withRemoteDesktop=true + --no-remote-desktop also skips everything.
        let install_calls = AtomicUsize::new(0);
        let desktop_calls = AtomicUsize::new(0);
        let opted_out = install_remote_desktop_on_install_with_desktop(
            Some(sample_cred()),
            "en-US",
            false,
            false,
            "linux",
            "x64",
            true,
            false,
            true,
            false,
            Some(true),
            std::time::Duration::from_secs(5),
            |_, _, _| {
                install_calls.fetch_add(1, Ordering::SeqCst);
                async { unreachable!() }
            },
            |_| {
                desktop_calls.fetch_add(1, Ordering::SeqCst);
                async { None }
            },
            || None,
        )
        .await;
        assert_eq!(opted_out, Ok(false));
        assert_eq!(install_calls.load(Ordering::SeqCst), 0);
        assert_eq!(desktop_calls.load(Ordering::SeqCst), 0);

        // 3. Payload withRemoteDesktop=true on Linux x64 with linux_worker_missing_shared_libs
        //    provisions desktop and retries worker install to Ok(true).
        let install_calls = AtomicUsize::new(0);
        let seen_worker_paths = std::sync::Mutex::new(Vec::<Option<PathBuf>>::new());
        let retry_res = install_remote_desktop_on_install_with_desktop(
            Some(sample_cred()),
            "en-US",
            false,
            true,
            "linux",
            "x64",
            true,
            false,
            false,
            false,
            Some(true),
            std::time::Duration::from_secs(5),
            |_, _, _| {
                let attempt = install_calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "linux_worker_missing_shared_libs".to_string(),
                            install_error_code: Some(
                                remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ),
                        }
                    } else {
                        WorkerInstallOutcome {
                            updated: true,
                            installed_version: Some("1.0.0".to_string()),
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "updated".to_string(),
                            install_error_code: None,
                        }
                    }
                }
            },
            |path| {
                seen_worker_paths.lock().unwrap().push(path);
                async {
                    Some(LinuxDesktopProvisionResult::Ok {
                        user: "imcodes-desktop".to_string(),
                    })
                }
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
        )
        .await;
        assert_eq!(retry_res, Ok(true));
        assert_eq!(install_calls.load(Ordering::SeqCst), 2);
        assert_eq!(*seen_worker_paths.lock().unwrap(), vec![None]);

        // 4. Successful RD worker install triggers ensure_linux_desktop(Some(worker_exe));
        //    failure in desktop provisioning remains non-fatal (returns Ok(true)).
        let install_calls = AtomicUsize::new(0);
        let seen_worker_paths = std::sync::Mutex::new(Vec::<Option<PathBuf>>::new());
        let non_fatal_res = install_remote_desktop_on_install_with_desktop(
            Some(sample_cred()),
            "zh-CN",
            true,
            false,
            "linux",
            "x64",
            true,
            true,
            false,
            false,
            None,
            std::time::Duration::from_secs(5),
            |_, _, _| {
                install_calls.fetch_add(1, Ordering::SeqCst);
                async {
                    WorkerInstallOutcome {
                        updated: true,
                        installed_version: Some("1.0.0".to_string()),
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: None,
                        reason: "updated".to_string(),
                        install_error_code: None,
                    }
                }
            },
            |path| {
                seen_worker_paths.lock().unwrap().push(path);
                async {
                    Some(LinuxDesktopProvisionResult::Err {
                        reason: LinuxDesktopProvisionFailure::SudoRequired,
                        detail: Some("manual install needed".to_string()),
                    })
                }
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
        )
        .await;
        assert_eq!(non_fatal_res, Ok(true));
        assert_eq!(install_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            *seen_worker_paths.lock().unwrap(),
            vec![Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker"))]
        );
    }

    #[tokio::test]
    async fn linux_install_desktop_failures_emit_diagnostics_with_manual_hint_in_both_json_and_non_json_modes() {
        use remote_desktop::artifact::WorkerInstallOutcome;
        use remote_desktop::linux_desktop::{
            get_linux_desktop_manual_install_command, LinuxDesktopProvisionFailure,
            LinuxDesktopProvisionResult, LinuxPackageManager,
        };

        let manual_cmd = get_linux_desktop_manual_install_command(Some(LinuxPackageManager::Apt));

        // 1. --json mode: RD worker succeeds, desktop provisioning fails with SudoRequired ->
        //    returns Ok(true) (non-fatal), emits ZERO stdout prose, and emits exact reason + manual hint on stderr.
        let mut json_stdout = Vec::<String>::new();
        let mut json_stderr = Vec::<String>::new();
        let json_ok = install_remote_desktop_on_install_with_desktop_io(
            Some(sample_cred()),
            "en-US",
            false,
            true,
            "linux",
            "x64",
            true,
            false,
            false,
            false,
            Some(true),
            std::time::Duration::from_secs(5),
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.0".to_string()),
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: None,
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            |_| {
                let cmd = manual_cmd.clone();
                async move {
                    Some(LinuxDesktopProvisionResult::Err {
                        reason: LinuxDesktopProvisionFailure::SudoRequired,
                        detail: Some(cmd),
                    })
                }
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
            &mut |line| json_stdout.push(line.to_string()),
            &mut |line| json_stderr.push(line.to_string()),
        )
        .await;
        assert_eq!(json_ok, Ok(true));
        assert!(
            json_stdout.is_empty(),
            "json mode must never write diagnostics to stdout: {json_stdout:?}"
        );
        let joined_json_err = json_stderr.join("\n");
        assert!(joined_json_err.contains("sudo_required"), "{joined_json_err}");
        assert!(joined_json_err.contains(&manual_cmd), "{joined_json_err}");

        // 2. --json mode: missing shared libs + UnsupportedDistro -> returns Err (remoteDesktopInstalled=false),
        //    keeps stdout empty, and delivers both unsupported_distro hint and worker failure on stderr.
        let mut json_miss_stdout = Vec::<String>::new();
        let mut json_miss_stderr = Vec::<String>::new();
        let json_err = install_remote_desktop_on_install_with_desktop_io(
            Some(sample_cred()),
            "en-US",
            false,
            true,
            "linux",
            "x64",
            true,
            true,
            false,
            false,
            None,
            std::time::Duration::from_secs(5),
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: false,
                    installed_version: None,
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: None,
                    reason: "linux_worker_missing_shared_libs".to_string(),
                    install_error_code: Some(
                        remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                    ),
                }
            },
            |_| async {
                Some(LinuxDesktopProvisionResult::Err {
                    reason: LinuxDesktopProvisionFailure::UnsupportedDistro,
                    detail: None,
                })
            },
            || None,
            &mut |line| json_miss_stdout.push(line.to_string()),
            &mut |line| json_miss_stderr.push(line.to_string()),
        )
        .await;
        assert!(json_err.is_err());
        assert!(json_miss_stdout.is_empty());
        let joined_miss_err = json_miss_stderr.join("\n");
        assert!(joined_miss_err.contains("unsupported_distro"), "{joined_miss_err}");
        assert!(
            joined_miss_err.contains("linux_worker_missing_shared_libs"),
            "{joined_miss_err}"
        );

        // 3. Non-JSON modes (non-interactive stderr & interactive stdout) deliver exact warning + manual hint.
        let mut nonjson_stdout = Vec::<String>::new();
        let mut nonjson_stderr = Vec::<String>::new();
        let nonjson_res = install_remote_desktop_on_install_with_desktop_io(
            Some(sample_cred()),
            "en-US",
            false,
            false,
            "linux",
            "x64",
            true,
            true,
            false,
            false,
            None,
            std::time::Duration::from_secs(5),
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.0".to_string()),
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: None,
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            |_| {
                let cmd = manual_cmd.clone();
                async move {
                    Some(LinuxDesktopProvisionResult::Err {
                        reason: LinuxDesktopProvisionFailure::SudoRequired,
                        detail: Some(cmd),
                    })
                }
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
            &mut |line| nonjson_stdout.push(line.to_string()),
            &mut |line| nonjson_stderr.push(line.to_string()),
        )
        .await;
        assert_eq!(nonjson_res, Ok(true));
        assert!(nonjson_stdout.is_empty());
        let joined_nonjson_err = nonjson_stderr.join("\n");
        assert!(joined_nonjson_err.contains("sudo_required"));
        assert!(joined_nonjson_err.contains(&manual_cmd));

        let mut interactive_stdout = Vec::<String>::new();
        let mut interactive_stderr = Vec::<String>::new();
        let interactive_res = install_remote_desktop_on_install_with_desktop_io(
            Some(sample_cred()),
            "zh-CN",
            true,
            false,
            "linux",
            "x64",
            true,
            false,
            false,
            false,
            Some(true),
            std::time::Duration::from_secs(5),
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.0".to_string()),
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: None,
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            |_| {
                let cmd = manual_cmd.clone();
                async move {
                    Some(LinuxDesktopProvisionResult::Err {
                        reason: LinuxDesktopProvisionFailure::SudoRequired,
                        detail: Some(cmd),
                    })
                }
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
            &mut |line| interactive_stdout.push(line.to_string()),
            &mut |line| interactive_stderr.push(line.to_string()),
        )
        .await;
        assert_eq!(interactive_res, Ok(true));
        assert!(interactive_stderr.is_empty());
        let joined_interactive_out = interactive_stdout.join("\n");
        assert!(joined_interactive_out.contains("sudo_required"));
        assert!(joined_interactive_out.contains(&manual_cmd));

        // 4. --json mode with TerminationUnconfirmed emits explicit non-fatal diagnostic on stderr while keeping stdout empty.
        let mut unconf_stdout = Vec::<String>::new();
        let mut unconf_stderr = Vec::<String>::new();
        let unconf_res = install_remote_desktop_on_install_with_desktop_io(
            Some(sample_cred()),
            "en-US",
            false,
            true,
            "linux",
            "x64",
            true,
            false,
            false,
            false,
            Some(true),
            std::time::Duration::from_secs(5),
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.0".to_string()),
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: None,
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            |_| async {
                Some(LinuxDesktopProvisionResult::Err {
                    reason: LinuxDesktopProvisionFailure::TerminationUnconfirmed,
                    detail: Some(
                        "elevated child EPERM; may still be finishing".to_string(),
                    ),
                })
            },
            || Some(PathBuf::from("/opt/imcodes/imcodes-rd-worker")),
            &mut |line| unconf_stdout.push(line.to_string()),
            &mut |line| unconf_stderr.push(line.to_string()),
        )
        .await;
        assert_eq!(unconf_res, Ok(true));
        assert!(unconf_stdout.is_empty());
        let joined_unconf_err = unconf_stderr.join("\n");
        assert!(joined_unconf_err.contains("termination_unconfirmed"));
        assert!(joined_unconf_err.contains("elevated child EPERM"));
    }

    #[test]
    fn cli_local_panel_state_dir_aligns_with_service_or_desktop_user_mode() {
        let svc_dir = PathBuf::from(r"C:\ProgramData\IM.codes\node");
        let lad = PathBuf::from(r"C:\Users\Alice\AppData\Local");
        let desktop_dir = lad.join("IM.codes").join("node");

        // 1. Explicit --state-dir overrides default selection.
        let explicit = PathBuf::from("/tmp/custom-panel-state");
        assert_eq!(
            resolve_open_local_panel_cli_state_dir_with(
                Some(explicit.clone()),
                None,
                true,
                false,
                Some(&lad),
                svc_dir.clone(),
                |_| false,
                |_| false,
            ),
            explicit
        );

        // 2. Service mode uses service default state dir.
        assert_eq!(
            resolve_open_local_panel_cli_state_dir_with(
                None,
                None,
                true,
                true,
                Some(&lad),
                svc_dir.clone(),
                |_| false,
                |_| true,
            ),
            svc_dir
        );

        // 3. Desktop shortcut with writable service dir & service cred aligns on service dir.
        assert_eq!(
            resolve_open_local_panel_cli_state_dir_with(
                None,
                None,
                true,
                false,
                Some(&lad),
                svc_dir.clone(),
                |p| p == svc_dir.join("credential.json"),
                |_| true,
            ),
            svc_dir
        );

        // 4. Desktop shortcut with unwritable service dir falls back to LOCALAPPDATA/IM.codes/node.
        assert_eq!(
            resolve_open_local_panel_cli_state_dir_with(
                None,
                None,
                true,
                false,
                Some(&lad),
                svc_dir.clone(),
                |p| p == svc_dir.join("credential.json"),
                |_| false,
            ),
            desktop_dir
        );

        // 5. Desktop user-mode install (LOCALAPPDATA credential only) selects LOCALAPPDATA.
        assert_eq!(
            resolve_open_local_panel_cli_state_dir_with(
                None,
                None,
                true,
                false,
                Some(&lad),
                svc_dir,
                |p| p == desktop_dir.join("credential.json"),
                |_| true,
            ),
            desktop_dir
        );
    }

    #[tokio::test]
    async fn install_anonymous_enrolls_without_payload_while_default_install_keeps_enrollment_missing() {
        let dir = std::env::temp_dir().join(format!("imcodes_install_anon_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = dir.join("imcodes-edge");
        let svc_path = dir.join("imcodes-edge.service");
        let persisted = std::sync::Arc::new(std::sync::Mutex::new(Vec::<ControlledNodeCredential>::new()));
        let persisted_c = std::sync::Arc::clone(&persisted);

        // Default install without --anonymous still fails with EnrollmentMissing!
        let missing_err = execute_install_with_anonymous(
            &cfg,
            InstallPlatform::Linux,
            "en",
            true,
            &target_bin,
            &[],
            None,
            None,
            None,
            &mut |_| true,
            &|| false,
            |_| async { Err("unexpected_redeem".into()) },
            || async { Err("unexpected_anon".into()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Ok(false) },
            &|| {},
            &|| Ok(svc_path.clone()),
            |_| async { Ok(()) },
            &|| Err("missing".into()),
            &|_| ("pk".into(), None),
        )
        .await
        .unwrap_err();
        assert_eq!(missing_err.cause, InstallFailureCause::EnrollmentMissing);

        // Install with anonymous server URL enrolls anonymously and persists unclaimed credential.
        let out = execute_install_with_anonymous(
            &cfg,
            InstallPlatform::Linux,
            "en",
            true,
            &target_bin,
            &[],
            None,
            None,
            Some("https://app.im.codes"),
            &mut |facts| {
                assert_eq!(facts.server_url, Some("https://app.im.codes"));
                assert_eq!(facts.owner_name, None);
                true
            },
            &|| false,
            |_| async { Err("unexpected_redeem".into()) },
            || async {
                let mut c = sample_cred();
                c.claim_state = Some("unclaimed".to_string());
                Ok(c)
            },
            &|_| Ok(()),
            &|cred| {
                persisted_c.lock().unwrap().push(cred.clone());
                Ok(())
            },
            &|| Ok(()),
            &|| {},
            |_| async { Ok(true) },
            &|| {},
            &|| Ok(svc_path.clone()),
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("pk".into(), Some("fp".into())),
        )
        .await
        .unwrap();
        assert!(matches!(out, InstallOutcome::CompletedInteractive { .. }));
        assert_eq!(persisted.lock().unwrap().len(), 1);
        assert!(persisted.lock().unwrap()[0].is_unclaimed());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn setup_qr_enrolls_anonymously_renders_terminal_qr_and_claims_credential() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_setup_qr_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let origin_srv = origin.clone();

        let server_task = tokio::spawn(async move {
            for idx in 0..4 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = match idx {
                    0 => {
                        assert!(req.starts_with("POST /api/enroll/anonymous "), "{req}");
                        (
                            "201 Created",
                            serde_json::json!({
                                "serverId": "srv_qr_cli",
                                "token": "tok_qr_cli",
                                "nodeId": "3456789012",
                                "serverUrl": origin_srv,
                                "claimState": "unclaimed",
                                "nodeRole": "controlled",
                                "anonymousExpiresAt": 9999999999999u64,
                            }),
                        )
                    }
                    1 => {
                        assert!(req.starts_with("POST /api/qr-auth/create "), "{req}");
                        (
                            "201 Created",
                            serde_json::json!({
                                "sessionId": "qr_cli_sess_1234567890",
                                "qrSecret": "qr_cli_sec_abcdefghijklmnopqrst",
                                "pollSecret": "poll_cli_sec_abcdefghijklmnopqr",
                                "qrUrl": format!("{origin_srv}/qr-auth?s=qr_cli_sess_1234567890&k=qr_cli_sec_abcdefghijklmnopqrst"),
                                "qrDeepLink": "imcodes://qr-auth?s=qr_cli_sess_1234567890&k=qr_cli_sec_abcdefghijklmnopqrst",
                                "expiresAt": 9999999999999u64,
                                "mode": "claim_only",
                            }),
                        )
                    }
                    2 => {
                        assert!(req.starts_with("POST /api/qr-auth/poll "), "{req}");
                        (
                            "200 OK",
                            serde_json::json!({ "ok": true, "status": "pending", "expiresAt": 9999999999999u64 }),
                        )
                    }
                    _ => {
                        assert!(req.starts_with("POST /api/qr-auth/poll "), "{req}");
                        (
                            "200 OK",
                            serde_json::json!({
                                "ok": true,
                                "status": "confirmed",
                                "claimed": true,
                                "serverId": "srv_qr_cli",
                                "nodeId": "3456789012",
                                "teamId": "team_cli",
                            }),
                        )
                    }
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let mut rendered_qr = String::new();
        let outcome = run_setup_qr_with(
            &cfg,
            &origin,
            std::time::Duration::from_secs(5),
            std::time::Duration::from_millis(10),
            |cred, created| {
                assert_eq!(cred.node_id.as_deref(), Some("3456789012"));
                let matrix = crate::qr::encode_qr_matrix(&created.qr_url).unwrap();
                rendered_qr = crate::qr::render_qr_terminal(&matrix, 2);
            },
        )
        .await
        .unwrap();
        assert_eq!(
            outcome,
            SetupQrOutcome::Claimed {
                node_id: Some("3456789012".into()),
                server_id: "srv_qr_cli".into(),
                server_url: origin.clone(),
            }
        );
        assert!(!rendered_qr.is_empty());
        assert!(rendered_qr.contains('▀') || rendered_qr.contains('▄') || rendered_qr.contains('█'));

        let loaded = load_credential(&cfg.credential_path).unwrap();
        assert!(!loaded.is_unclaimed());

        // Running again on already claimed credential immediately returns AlreadyClaimed.
        let again = run_setup_qr_with(
            &cfg,
            &origin,
            std::time::Duration::from_secs(5),
            std::time::Duration::from_millis(10),
            |_, _| panic!("must not create new QR for already claimed device"),
        )
        .await
        .unwrap();
        assert_eq!(
            again,
            SetupQrOutcome::AlreadyClaimed {
                node_id: Some("3456789012".into()),
                server_url: origin,
            }
        );

        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runtime_missing_credential_plan_covers_anonymous_interactive_open_panel_and_headless() {
        assert_eq!(
            resolve_runtime_missing_credential_plan(false, false, false, true, false, None),
            RuntimeMissingCredentialPlan::AnonymousEnroll {
                server_url: DEFAULT_ANONYMOUS_SERVER_URL.to_string(),
            }
        );
        assert_eq!(
            resolve_runtime_missing_credential_plan(
                false,
                true,
                true,
                false,
                false,
                Some("https://custom.im.codes"),
            ),
            RuntimeMissingCredentialPlan::AnonymousEnroll {
                server_url: "https://custom.im.codes".to_string(),
            }
        );
        assert_eq!(
            resolve_runtime_missing_credential_plan(false, false, false, false, true, None),
            RuntimeMissingCredentialPlan::AnonymousEnroll {
                server_url: DEFAULT_ANONYMOUS_SERVER_URL.to_string(),
            }
        );
        assert_eq!(
            resolve_runtime_missing_credential_plan(false, false, true, false, false, None),
            RuntimeMissingCredentialPlan::FailMissingCredential
        );
        assert_eq!(
            resolve_runtime_missing_credential_plan(false, false, true, true, false, None),
            RuntimeMissingCredentialPlan::FailMissingCredential
        );
        assert_eq!(
            resolve_runtime_missing_credential_plan(true, true, false, true, true, None),
            RuntimeMissingCredentialPlan::FailMissingCredential
        );
    }

    #[test]
    fn open_local_panel_fallback_decides_cleanly_for_no_panel_and_preserves_existing_cred() {
        use local_panel_window::LocalPanelWindowReason;
        assert!(should_fallback_open_local_panel_to_runtime(
            LocalPanelWindowReason::NoPanel,
            false,
            false,
            false,
        ));
        assert!(should_fallback_open_local_panel_to_runtime(
            LocalPanelWindowReason::NoPanel,
            false,
            true,
            true,
        ));
        assert!(!should_fallback_open_local_panel_to_runtime(
            LocalPanelWindowReason::NoPanel,
            true,
            false,
            false,
        ));
        assert!(!should_fallback_open_local_panel_to_runtime(
            LocalPanelWindowReason::NoPanel,
            false,
            false,
            true,
        ));
        assert!(!should_fallback_open_local_panel_to_runtime(
            LocalPanelWindowReason::FocusedExisting,
            false,
            true,
            false,
        ));
    }

    #[tokio::test]
    async fn resolve_runtime_credential_with_enrolls_anonymously_and_preserves_existing_credential() {
        let dir = std::env::temp_dir().join(format!("imcodes_rt_anon_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cred_path = default_credential_path(&dir);

        // 1. Headless without --anonymous fails without triggering anonymous enroll.
        let headless_err = resolve_runtime_credential_with(
            &cred_path,
            false,
            true,
            false,
            false,
            None,
            |_| async { panic!("headless must not call anonymous enroll") },
            |_| Ok(()),
        )
        .await
        .unwrap_err();
        assert!(headless_err.contains("credential error at"));
        assert!(!cred_path.exists());

        // 2. Interactive / --anonymous / --open-local-panel missing credential enrolls anonymously & persists.
        let cfg = EdgeConfig {
            credential_path: cred_path.clone(),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let (enrolled, did_enroll) = resolve_runtime_credential_with(
            &cred_path,
            true,
            false,
            false,
            false,
            Some("https://anon.example.com"),
            |origin| async move {
                assert_eq!(origin, "https://anon.example.com");
                let mut c = sample_cred();
                c.server_url = origin;
                c.claim_state = Some("unclaimed".to_string());
                Ok(c)
            },
            |cred| persist_credential_and_identity(&cfg, cred),
        )
        .await
        .unwrap();
        assert!(did_enroll);
        assert!(enrolled.is_unclaimed());
        assert!(cred_path.is_file());

        // 3. Existing credential is always preserved even if --anonymous or --open-local-panel is passed.
        let mut claimed = sample_cred();
        claimed.server_id = "srv_existing_claimed".to_string();
        claimed.claim_state = Some("claimed".to_string());
        persist_credential_and_identity(&cfg, &claimed).unwrap();
        let (loaded, did_enroll_existing) = resolve_runtime_credential_with(
            &cred_path,
            true,
            false,
            true,
            true,
            Some("https://should-not-use.example.com"),
            |_| async { panic!("existing credential must never be overwritten") },
            |_| panic!("existing credential must not be re-persisted"),
        )
        .await
        .unwrap();
        assert!(!did_enroll_existing);
        assert_eq!(loaded.server_id, "srv_existing_claimed");
        assert!(!loaded.is_unclaimed());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_runtime_first_launch_enrolls_once_and_disk_matches_running_identity() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("imcodes_rt_race_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };

        let enroll_calls = Arc::new(AtomicUsize::new(0));
        let entered_enroll = Arc::new(tokio::sync::Notify::new());

        let cfg1 = cfg.clone();
        let calls1 = Arc::clone(&enroll_calls);
        let entered1 = Arc::clone(&entered_enroll);
        let fut1 = async move {
            bootstrap_runtime_lock_and_credential_with(
                &cfg1,
                false,
                false,
                true,
                false,
                false,
                false,
                Some("https://anon.example.com"),
                || {
                    instance_lock::try_acquire_test_instance_lock_handle(
                        &cfg1.state_dir,
                        Duration::from_millis(50),
                    )
                },
                |_origin| async move {
                    let seq = calls1.fetch_add(1, Ordering::SeqCst) + 1;
                    entered1.notify_one();
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let mut c = sample_cred();
                    c.server_id = format!("srv_race_{seq}");
                    c.node_id = Some(format!("400000000{seq}"));
                    c.claim_state = Some("unclaimed".to_string());
                    Ok(c)
                },
                |cred| persist_credential_and_identity(&cfg1, cred),
            )
            .await
        };

        let cfg2 = cfg.clone();
        let calls2 = Arc::clone(&enroll_calls);
        let entered2 = Arc::clone(&entered_enroll);
        let fut2 = async move {
            // Start caller 2 right as caller 1 enters network anonymous_enroll (credential still absent!).
            entered2.notified().await;
            assert!(!cfg2.credential_path.exists());
            bootstrap_runtime_lock_and_credential_with(
                &cfg2,
                false,
                false,
                true,
                false,
                false,
                false,
                Some("https://anon.example.com"),
                || {
                    instance_lock::try_acquire_test_instance_lock_handle(
                        &cfg2.state_dir,
                        Duration::from_millis(20),
                    )
                },
                |_origin| async move {
                    let seq = calls2.fetch_add(1, Ordering::SeqCst) + 1;
                    let mut c = sample_cred();
                    c.server_id = format!("srv_race_{seq}");
                    c.node_id = Some(format!("400000000{seq}"));
                    c.claim_state = Some("unclaimed".to_string());
                    Ok(c)
                },
                |cred| persist_credential_and_identity(&cfg2, cred),
            )
            .await
        };

        let (res1, res2) = tokio::join!(fut1, fut2);
        let winner = res1.unwrap().expect("winner must hold lock and enroll");
        let loser = res2.unwrap();
        assert!(loser.is_none(), "second concurrent runtime must exit cleanly on lock conflict");
        assert_eq!(enroll_calls.load(Ordering::SeqCst), 1);

        let disk = load_credential(&cfg.credential_path).unwrap();
        assert_eq!(disk.server_id, winner.1.server_id);
        assert_eq!(disk.node_id, winner.1.node_id);
        assert_eq!(disk.server_id, "srv_race_1");
        assert!(disk.is_unclaimed());

        drop(winner.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_anonymous_entry_points_share_credential_lock_and_never_overwrite() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("imcodes_cred_lock_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };

        let enroll_calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));

        let run_entry = |cfg_c: EdgeConfig, calls_c: Arc<AtomicUsize>, bar_c: Arc<tokio::sync::Barrier>| async move {
            bar_c.wait().await;
            ensure_anonymous_or_load_credential_with(
                &cfg_c.credential_path,
                || async move {
                    let seq = calls_c.fetch_add(1, Ordering::SeqCst) + 1;
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    let mut c = sample_cred();
                    c.server_id = format!("srv_shared_{seq}");
                    c.node_id = Some(format!("500000000{seq}"));
                    c.claim_state = Some("unclaimed".to_string());
                    Ok(c)
                },
                |cred| persist_credential_and_identity(&cfg_c, cred),
            )
            .await
        };

        let (a, b) = tokio::join!(
            run_entry(cfg.clone(), Arc::clone(&enroll_calls), Arc::clone(&barrier)),
            run_entry(cfg.clone(), Arc::clone(&enroll_calls), Arc::clone(&barrier)),
        );
        let (cred_a, enrolled_a) = a.unwrap();
        let (cred_b, enrolled_b) = b.unwrap();

        assert_eq!(enroll_calls.load(Ordering::SeqCst), 1);
        assert_ne!(enrolled_a, enrolled_b);
        assert_eq!(cred_a.server_id, "srv_shared_1");
        assert_eq!(cred_b.server_id, "srv_shared_1");
        assert_eq!(cred_a.node_id, cred_b.node_id);

        let disk = load_credential(&cfg.credential_path).unwrap();
        assert_eq!(disk.server_id, "srv_shared_1");
        assert_eq!(disk.node_id.as_deref(), Some("5000000001"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn setup_qr_delayed_confirmation_rejects_replaced_or_deleted_credential_and_preserves_disk() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_qr_rebind_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let origin_srv = origin.clone();
        let replaced_signal = Arc::new(tokio::sync::Notify::new());
        let replaced_waiter = Arc::clone(&replaced_signal);

        let server_task = tokio::spawn(async move {
            for idx in 0..3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = match idx {
                    0 => {
                        assert!(req.starts_with("POST /api/enroll/anonymous "), "{req}");
                        (
                            "201 Created",
                            serde_json::json!({
                                "serverId": "srv_qr_old",
                                "token": "tok_qr_old",
                                "nodeId": "3456789012",
                                "serverUrl": origin_srv,
                                "claimState": "unclaimed",
                                "nodeRole": "controlled",
                                "anonymousExpiresAt": 9999999999999u64,
                            }),
                        )
                    }
                    1 => {
                        assert!(req.starts_with("POST /api/qr-auth/create "), "{req}");
                        (
                            "201 Created",
                            serde_json::json!({
                                "sessionId": "qr_rebind_sess_123456",
                                "qrSecret": "qr_rebind_sec_abcdefghijklmnopqr",
                                "pollSecret": "poll_rebind_sec_abcdefghijklmnop",
                                "qrUrl": format!("{origin_srv}/qr-auth?s=qr_rebind_sess_123456&k=qr_rebind_sec_abcdefghijklmnopqr"),
                                "qrDeepLink": "imcodes://qr-auth?s=qr_rebind_sess_123456&k=qr_rebind_sec_abcdefghijklmnopqr",
                                "expiresAt": 9999999999999u64,
                                "mode": "claim_only",
                            }),
                        )
                    }
                    _ => {
                        assert!(req.starts_with("POST /api/qr-auth/poll "), "{req}");
                        // Wait until concurrent re-enrollment writes a new credential on disk.
                        replaced_waiter.notified().await;
                        (
                            "200 OK",
                            serde_json::json!({
                                "ok": true,
                                "status": "confirmed",
                                "claimed": true,
                                "serverId": "srv_qr_old",
                                "nodeId": "3456789012",
                                "teamId": "team_old",
                            }),
                        )
                    }
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let cfg_rebind = cfg.clone();
        let notify_rebound = Arc::clone(&replaced_signal);
        let ready_signal = Arc::new(tokio::sync::Notify::new());
        let ready_waiter = Arc::clone(&ready_signal);

        let rebind_task = tokio::spawn(async move {
            ready_waiter.notified().await;
            let mut new_cred = sample_cred();
            new_cred.server_id = "srv_rebound_new".to_string();
            new_cred.token = "tok_rebound_new".to_string();
            new_cred.node_id = Some("9988776655".to_string());
            new_cred.claim_state = Some("claimed".to_string());
            enrollment::persist_credential_and_identity_under_lock(&cfg_rebind, &new_cred)
                .await
                .unwrap();
            notify_rebound.notify_one();
        });

        let qr_res = run_setup_qr_with(
            &cfg,
            &origin,
            std::time::Duration::from_secs(5),
            std::time::Duration::from_millis(10),
            |cred, _| {
                assert_eq!(cred.server_id, "srv_qr_old");
                ready_signal.notify_one();
            },
        )
        .await;
        rebind_task.await.unwrap();
        server_task.await.unwrap();

        let err = qr_res.expect_err("stale QR confirmation must fail when disk credential changed");
        assert!(err.contains("qr_auth_credential_changed"), "{err}");

        // Disk MUST retain srv_rebound_new untouched.
        let on_disk = load_credential(&cfg.credential_path).unwrap();
        assert_eq!(on_disk.server_id, "srv_rebound_new");
        assert_eq!(on_disk.token, "tok_rebound_new");
        assert_eq!(on_disk.node_id.as_deref(), Some("9988776655"));
        assert!(!on_disk.is_unclaimed());

        // Missing or unreadable credential on disk also refuses conditional claim write without recreating.
        std::fs::remove_file(&cfg.credential_path).unwrap();
        let missing_err = enrollment::update_claimed_credential_under_lock(
            &cfg,
            "srv_qr_old",
            Some("3456789012"),
            "claimed",
            None,
        )
        .await
        .unwrap_err();
        assert!(missing_err.contains("qr_auth_credential_changed"), "{missing_err}");
        assert!(!cfg.credential_path.exists());

        std::fs::write(&cfg.credential_path, "{not-valid-json").unwrap();
        let corrupt_err = enrollment::update_claimed_credential_under_lock(
            &cfg,
            "srv_qr_old",
            Some("3456789012"),
            "claimed",
            None,
        )
        .await
        .unwrap_err();
        assert!(corrupt_err.contains("qr_auth_credential_changed"), "{corrupt_err}");
        assert_eq!(
            std::fs::read_to_string(&cfg.credential_path).unwrap(),
            "{not-valid-json"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn post_install_onboarding_matches_real_entrypoint_flags_and_credential_state() {
        let dir = std::env::temp_dir().join(format!("imcodes_install_onboard_{}", Uuid::new_v4()));
        let state_dir = dir.join("node");
        std::fs::create_dir_all(&state_dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: false,
        };
        let target_bin = state_dir.join("imcodes-edge");
        let payload = sample_payload();

        // 1. Bare embedded-payload installer (`args = []`, `is_install_cmd = false`, `installer_launch = true`)
        //    must NOT be forced into `headless = true` unless `--headless` was explicitly passed!
        let embedded_exe = dir.join("downloaded-imcodes-edge");
        assert!(is_installer_launch(
            &[],
            &embedded_exe,
            &state_dir,
            true,
            InstallPlatform::Darwin,
        ));
        assert!(!resolve_edge_install_headless(false, false, true, false, false));
        assert!(resolve_edge_install_headless(true, false, true, false, false));

        // 2. `install --json` with NO payload and NO existing credential -> has_confirmed_credential: false -> PendingSetup -> Skipped.
        let out_missing_cred = execute_install_with(
            &cfg,
            InstallPlatform::Darwin,
            "en-US",
            false,
            &target_bin,
            &[],
            None,
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Ok(false) },
            &|| {},
            &|| Ok(state_dir.join("plist")),
            |_| async { Ok(()) },
            &|| Err("no_credential".into()),
            &|_| ("PUB".into(), None),
        )
        .await
        .unwrap();
        let InstallOutcome::CompletedJson {
            has_confirmed_credential: no_cred_confirmed,
            ..
        } = out_missing_cred
        else {
            panic!("expected CompletedJson");
        };
        assert!(!no_cred_confirmed);
        assert_eq!(
            resolve_post_install_onboarding_disposition(true, no_cred_confirmed),
            Some(macos_privacy::InstallDisposition::PendingSetup)
        );
        let skipped = macos_privacy::trigger_standalone_controlled_node_post_install_onboarding_with(
            true,
            resolve_post_install_onboarding_disposition(true, no_cred_confirmed).unwrap(),
            true,
            false,
            None,
            None,
            std::time::Duration::from_secs(1),
            || async { panic!("must skip without confirmed credential") },
        )
        .await;
        assert_eq!(skipped, macos_privacy::OnboardingOutcome::Skipped);

        // 3. Valid enrollment in JSON mode -> has_confirmed_credential: true -> HandoffComplete -> triggers.
        let out_with_cred = execute_install_with(
            &cfg,
            InstallPlatform::Darwin,
            "en-US",
            false,
            &target_bin,
            &[],
            Some(&payload),
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Ok(false) },
            &|| {},
            &|| Ok(state_dir.join("plist")),
            |_| async { Ok(()) },
            &|| Ok(sample_cred()),
            &|_| ("PUB".into(), None),
        )
        .await
        .unwrap();
        let InstallOutcome::CompletedJson {
            has_confirmed_credential: yes_cred_confirmed,
            ..
        } = out_with_cred
        else {
            panic!("expected CompletedJson");
        };
        assert!(yes_cred_confirmed);
        let disp = resolve_post_install_onboarding_disposition(true, yes_cred_confirmed).unwrap();
        assert_eq!(disp, macos_privacy::InstallDisposition::HandoffComplete);
        let triggered = macos_privacy::trigger_standalone_controlled_node_post_install_onboarding_with(
            true,
            disp,
            true,
            false,
            None,
            None,
            std::time::Duration::from_secs(1),
            || async { macos_privacy::OnboardingOutcome::Launched },
        )
        .await;
        assert_eq!(triggered, macos_privacy::OnboardingOutcome::Launched);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn install_with_explicit_payload_overwrites_claimed_and_unclaimed_foreign_credential() {
        for initial_claim_state in ["unclaimed", "claimed"] {
            let dir = std::env::temp_dir().join(format!(
                "imcodes_rebind_overwrite_{}_{}",
                initial_claim_state,
                Uuid::new_v4()
            ));
            let state_dir = dir.join("state");
            std::fs::create_dir_all(&state_dir).unwrap();
            let cfg = EdgeConfig {
                credential_path: crate::config::default_credential_path(&state_dir),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            };
            let target_bin = state_dir.join("imcodes-edge");
            std::fs::write(&target_bin, b"edge-bin").unwrap();

            let old_cred = ControlledNodeCredential {
                version: 2,
                server_id: "srv_old_default".into(),
                server_url: "https://app.im.codes".into(),
                node_id: Some("1111111111".into()),
                token: "old-tok".into(),
                install_id: "inst-old".into(),
                abi_profile: crate::config::ABI_PROFILE_EDGE.into(),
                node_role: "controlled".into(),
                ref_name: None,
                display_name: Some("Old Box".into()),
                enrolled_at: Some(1_700_000_000_000),
                bound_user: Some("alice".into()),
                claim_state: Some(initial_claim_state.into()),
            };
            persist_credential_and_identity(&cfg, &old_cred).unwrap();

            let payload = EnrollmentPayload {
                server_url: "https://custom.imcodes.example".into(),
                enroll_token: "tok_rebind_2".into(),
                owner_name: Some("bob".into()),
                abi_profile: Some(crate::config::ABI_PROFILE_EDGE.into()),
                with_remote_desktop: None,
            };
            let service_restarted = std::sync::atomic::AtomicBool::new(false);
            let outcome = execute_install_with(
                &cfg,
                InstallPlatform::Linux,
                "en",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                &mut |_| true,
                &|| false,
                |p| async move {
                    Ok(ControlledNodeCredential {
                        version: 2,
                        server_id: "srv_new_custom".into(),
                        server_url: p.server_url,
                        node_id: Some("2222222222".into()),
                        token: "new-tok".into(),
                        install_id: "inst-new".into(),
                        abi_profile: crate::config::ABI_PROFILE_EDGE.into(),
                        node_role: "controlled".into(),
                        ref_name: None,
                        display_name: Some("New Box".into()),
                        enrolled_at: Some(1_700_000_100_000),
                        bound_user: Some("bob".into()),
                        claim_state: Some("claimed".into()),
                    })
                },
                &|peers| persist_trust_peers(&cfg.state_dir, peers),
                &|cred| persist_credential_and_identity(&cfg, cred),
                &|| Ok(()),
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| {
                    service_restarted.store(true, std::sync::atomic::Ordering::Release);
                    Ok(state_dir.join("edge-ctl.service"))
                },
                |_| async { Ok(()) },
                &|| load_credential(&cfg.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap();

            assert!(matches!(outcome, InstallOutcome::CompletedJson { has_confirmed_credential: true, .. }));
            assert!(service_restarted.load(std::sync::atomic::Ordering::Acquire));

            let loaded = load_credential(&cfg.credential_path).unwrap();
            assert_eq!(loaded.server_id, "srv_new_custom");
            assert_eq!(loaded.server_url, "https://custom.imcodes.example");
            assert_eq!(loaded.node_id.as_deref(), Some("2222222222"));
            assert_eq!(loaded.claim_state.as_deref(), Some("claimed"));

            let pub_id: serde_json::Value = serde_json::from_slice(
                &std::fs::read(cfg.public_identity_path()).unwrap(),
            )
            .unwrap();
            assert_eq!(pub_id["nodeId"], "2222222222");
            assert_eq!(pub_id["serverUrl"], "https://custom.imcodes.example");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn install_lifecycle_rolls_back_credentials_binary_and_service_on_stop_copy_or_svc_failure_and_allows_retry() {
        for initial_claim_state in ["unclaimed", "claimed"] {
            let dir = std::env::temp_dir().join(format!(
                "imcodes_rebind_rollback_{}_{}",
                initial_claim_state,
                Uuid::new_v4()
            ));
            let state_dir = dir.join("state");
            std::fs::create_dir_all(&state_dir).unwrap();
            let cfg = EdgeConfig {
                credential_path: crate::config::default_credential_path(&state_dir),
                state_dir: state_dir.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            };
            let target_bin = state_dir.join("imcodes-edge");
            std::fs::write(&target_bin, b"old-edge-binary").unwrap();

            let old_cred = ControlledNodeCredential {
                version: 2,
                server_id: "srv_old_rb".into(),
                server_url: "https://app.im.codes".into(),
                node_id: Some("1111111111".into()),
                token: "old-tok".into(),
                install_id: "inst-old".into(),
                abi_profile: crate::config::ABI_PROFILE_EDGE.into(),
                node_role: "controlled".into(),
                ref_name: None,
                display_name: Some("Old Box".into()),
                enrolled_at: Some(1_700_000_000_000),
                bound_user: Some("alice".into()),
                claim_state: Some(initial_claim_state.into()),
            };
            persist_credential_and_identity(&cfg, &old_cred).unwrap();

            let payload = EnrollmentPayload {
                server_url: "https://custom.imcodes.example".into(),
                enroll_token: "tok_rebind_rb".into(),
                owner_name: Some("bob".into()),
                abi_profile: Some(crate::config::ABI_PROFILE_EDGE.into()),
                with_remote_desktop: None,
            };
            let make_new_cred = |p: EnrollmentPayload| ControlledNodeCredential {
                version: 2,
                server_id: "srv_new_rb".into(),
                server_url: p.server_url,
                node_id: Some("2222222222".into()),
                token: "new-tok".into(),
                install_id: "inst-new".into(),
                abi_profile: crate::config::ABI_PROFILE_EDGE.into(),
                node_role: "controlled".into(),
                ref_name: None,
                display_name: Some("New Box".into()),
                enrolled_at: Some(1_700_000_100_000),
                bound_user: Some("bob".into()),
                claim_state: Some("claimed".into()),
            };

            // Case 1: Old service stop times out -> copy_bin and persist_cred must NOT run; identity intact.
            let copied_on_stop_err = std::sync::atomic::AtomicBool::new(false);
            let persisted_on_stop_err = std::sync::atomic::AtomicBool::new(false);
            let stop_err = execute_install_with_service_lifecycle(
                &cfg,
                InstallPlatform::Windows,
                "en",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                None,
                &mut |_| true,
                &|| false,
                |p| async move { Ok(make_new_cred(p)) },
                || async { Err("unused".into()) },
                &|_| Ok(()),
                &|| Err("service_stop_timeout".into()),
                &|_| Ok(()),
                &|_| {
                    persisted_on_stop_err.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                &|| {
                    copied_on_stop_err.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| Ok(state_dir.join("svc")),
                |_| async { Ok(()) },
                &|| load_credential(&cfg.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap_err();
            assert!(stop_err.raw_error.contains("service_stop_timeout"));
            assert!(!copied_on_stop_err.load(std::sync::atomic::Ordering::SeqCst));
            assert!(!persisted_on_stop_err.load(std::sync::atomic::Ordering::SeqCst));
            assert_eq!(load_credential(&cfg.credential_path).unwrap().server_id, "srv_old_rb");
            assert_eq!(std::fs::read(&target_bin).unwrap(), b"old-edge-binary");

            // Case 2: copy_bin fails after old service stopped -> persist_cred skipped, old service restarted, old cred preserved.
            let service_restored_on_copy_err = std::sync::atomic::AtomicBool::new(false);
            let persisted_on_copy_err = std::sync::atomic::AtomicBool::new(false);
            let copy_err = execute_install_with_service_lifecycle(
                &cfg,
                InstallPlatform::Windows,
                "en",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                None,
                &mut |_| true,
                &|| false,
                |p| async move { Ok(make_new_cred(p)) },
                || async { Err("unused".into()) },
                &|_| Ok(()),
                &|| Ok(true),
                &|stopped| {
                    if stopped {
                        service_restored_on_copy_err.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    Ok(())
                },
                &|_| {
                    persisted_on_copy_err.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                &|| Err("access_denied".into()),
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| Ok(state_dir.join("svc")),
                |_| async { Ok(()) },
                &|| load_credential(&cfg.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap_err();
            assert!(copy_err.raw_error.contains("access_denied"));
            assert!(!persisted_on_copy_err.load(std::sync::atomic::Ordering::SeqCst));
            assert!(service_restored_on_copy_err.load(std::sync::atomic::Ordering::SeqCst));
            assert_eq!(load_credential(&cfg.credential_path).unwrap().server_id, "srv_old_rb");
            assert_eq!(std::fs::read(&target_bin).unwrap(), b"old-edge-binary");

            // Case 3: install_svc fails after copy_bin + persist_cred -> rolls back cred, public-identity, binary, and restarts old service.
            let service_restored_on_svc_err = std::sync::atomic::AtomicBool::new(false);
            let svc_err = execute_install_with_service_lifecycle(
                &cfg,
                InstallPlatform::Windows,
                "en",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                None,
                &mut |_| true,
                &|| false,
                |p| async move { Ok(make_new_cred(p)) },
                || async { Err("unused".into()) },
                &|_| Ok(()),
                &|| Ok(true),
                &|stopped| {
                    if stopped {
                        service_restored_on_svc_err.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    Ok(())
                },
                &|cred| persist_credential_and_identity(&cfg, cred),
                &|| {
                    std::fs::write(&target_bin, b"new-edge-binary").unwrap();
                    Ok(())
                },
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| Err("schtasks_failed".into()),
                |_| async { Ok(()) },
                &|| load_credential(&cfg.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap_err();
            assert!(svc_err.raw_error.contains("schtasks_failed"));
            assert!(service_restored_on_svc_err.load(std::sync::atomic::Ordering::SeqCst));
            let rolled_cred = load_credential(&cfg.credential_path).unwrap();
            assert_eq!(rolled_cred.server_id, "srv_old_rb");
            assert_eq!(rolled_cred.claim_state.as_deref(), Some(initial_claim_state));
            let rolled_pub: serde_json::Value = serde_json::from_slice(
                &std::fs::read(cfg.public_identity_path()).unwrap(),
            )
            .unwrap();
            assert_eq!(rolled_pub["serverUrl"], "https://app.im.codes");
            assert_eq!(std::fs::read(&target_bin).unwrap(), b"old-edge-binary");

            // Case 4: Clean retry succeeds completely and writes new server credential + binary.
            let retry_out = execute_install_with_service_lifecycle(
                &cfg,
                InstallPlatform::Windows,
                "en",
                false,
                &target_bin,
                &[],
                Some(&payload),
                None,
                None,
                &mut |_| true,
                &|| false,
                |p| async move { Ok(make_new_cred(p)) },
                || async { Err("unused".into()) },
                &|_| Ok(()),
                &|| Ok(true),
                &|_| Ok(()),
                &|cred| persist_credential_and_identity(&cfg, cred),
                &|| {
                    std::fs::write(&target_bin, b"new-edge-binary").unwrap();
                    Ok(())
                },
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| Ok(state_dir.join("svc")),
                |_| async { Ok(()) },
                &|| load_credential(&cfg.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap();
            assert!(matches!(retry_out, InstallOutcome::CompletedJson { has_confirmed_credential: true, .. }));
            assert_eq!(load_credential(&cfg.credential_path).unwrap().server_id, "srv_new_rb");
            assert_eq!(std::fs::read(&target_bin).unwrap(), b"new-edge-binary");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn install_lifecycle_aborts_on_snapshot_read_error_and_preserves_backup_if_rollback_rename_fails() {
        // 1. Snapshot read failure (non-NotFound, e.g. directory where file is expected) aborts before stop/copy/write.
        let dir_snap = std::env::temp_dir().join(format!("imcodes_snap_err_{}", Uuid::new_v4()));
        let state_snap = dir_snap.join("state");
        std::fs::create_dir_all(&state_snap).unwrap();
        let cfg_snap = EdgeConfig {
            credential_path: crate::config::default_credential_path(&state_snap),
            state_dir: state_snap.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        std::fs::create_dir_all(&cfg_snap.credential_path).unwrap(); // Reading a directory fails with EISDIR (non-NotFound).
        let target_bin_snap = state_snap.join("imcodes-edge");
        let payload = sample_payload();
        let stop_called = std::sync::atomic::AtomicBool::new(false);
        let snap_err = execute_install_with_service_lifecycle(
            &cfg_snap,
            InstallPlatform::Linux,
            "en",
            false,
            &target_bin_snap,
            &[],
            Some(&payload),
            None,
            None,
            &mut |_| true,
            &|| false,
            |_| async { Ok(sample_cred()) },
            || async { Err("unused".into()) },
            &|_| Ok(()),
            &|| {
                stop_called.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(false)
            },
            &|_| Ok(()),
            &|_| Ok(()),
            &|| Ok(()),
            &|| {},
            |_| async { Ok(false) },
            &|| {},
            &|| Ok(state_snap.join("svc")),
            |_| async { Ok(()) },
            &|| load_credential(&cfg_snap.credential_path),
            &|_| ("PUB".into(), None),
        )
        .await
        .unwrap_err();
        assert!(snap_err.raw_error.contains("snapshot_read_failed"));
        assert!(!stop_called.load(std::sync::atomic::Ordering::SeqCst));
        assert!(cfg_snap.credential_path.is_dir());
        let _ = std::fs::remove_dir_all(&dir_snap);

        // 2. Rollback rename failure preserves the unique binary backup on disk and skips restarting service.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_rb = std::env::temp_dir().join(format!("imcodes_rb_rename_err_{}", Uuid::new_v4()));
            let state_rb = dir_rb.join("state");
            let bin_dir = dir_rb.join("bin");
            std::fs::create_dir_all(&state_rb).unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let cfg_rb = EdgeConfig {
                credential_path: crate::config::default_credential_path(&state_rb),
                state_dir: state_rb.clone(),
                binary_path: None,
                log_level: "info".into(),
                headless: true,
            };
            let target_bin_rb = bin_dir.join("imcodes-edge");
            std::fs::write(&target_bin_rb, b"precious-old-bin").unwrap();
            let old_cred = sample_cred();
            persist_credential_and_identity(&cfg_rb, &old_cred).unwrap();

            let restore_svc_called = std::sync::atomic::AtomicBool::new(false);
            let rb_err = execute_install_with_service_lifecycle(
                &cfg_rb,
                InstallPlatform::Windows,
                "en",
                false,
                &target_bin_rb,
                &[],
                Some(&payload),
                None,
                None,
                &mut |_| true,
                &|| false,
                |_| async {
                    Ok(ControlledNodeCredential {
                        server_id: "srv_new_rb_fail".into(),
                        server_url: "https://custom.imcodes.example".into(),
                        ..sample_cred()
                    })
                },
                || async { Err("unused".into()) },
                &|_| Ok(()),
                &|| Ok(true),
                &|_| {
                    restore_svc_called.store(true, std::sync::atomic::Ordering::SeqCst);
                    Ok(())
                },
                &|cred| persist_credential_and_identity(&cfg_rb, cred),
                &|| {
                    std::fs::write(&target_bin_rb, b"bad-new-bin").unwrap();
                    Ok(())
                },
                &|| {},
                |_| async { Ok(false) },
                &|| {},
                &|| {
                    // Make bin_dir read-only so rollback copy/rename onto target_bin fails.
                    std::fs::set_permissions(&bin_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
                    Err("schtasks_run_failed".into())
                },
                |_| async { Ok(()) },
                &|| load_credential(&cfg_rb.credential_path),
                &|_| ("PUB".into(), None),
            )
            .await
            .unwrap_err();
            let _ = std::fs::set_permissions(&bin_dir, std::fs::Permissions::from_mode(0o755));
            assert!(rb_err.raw_error.contains("rollback_failed"));
            assert!(rb_err.raw_error.contains("backup preserved at"));
            assert!(!restore_svc_called.load(std::sync::atomic::Ordering::SeqCst));
            let preserved_backups: Vec<_> = std::fs::read_dir(&state_rb)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().starts_with(".install-bin-backup."))
                .collect();
            assert_eq!(preserved_backups.len(), 1);
            assert_eq!(std::fs::read(preserved_backups[0].path()).unwrap(), b"precious-old-bin");

            let _ = std::fs::remove_dir_all(&dir_rb);
        }

        // 3. Old-service restart failure during rollback reports rollback_failed upstream.
        let dir_svc_rb = std::env::temp_dir().join(format!("imcodes_svc_rb_err_{}", Uuid::new_v4()));
        let state_svc_rb = dir_svc_rb.join("state");
        std::fs::create_dir_all(&state_svc_rb).unwrap();
        let cfg_svc_rb = EdgeConfig {
            credential_path: crate::config::default_credential_path(&state_svc_rb),
            state_dir: state_svc_rb.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let target_bin_svc_rb = state_svc_rb.join("imcodes-edge");
        std::fs::write(&target_bin_svc_rb, b"old-svc-bin").unwrap();
        let old_cred_svc_rb = sample_cred();
        persist_credential_and_identity(&cfg_svc_rb, &old_cred_svc_rb).unwrap();
        let svc_rb_err = execute_install_with_service_lifecycle(
            &cfg_svc_rb,
            InstallPlatform::Windows,
            "en",
            false,
            &target_bin_svc_rb,
            &[],
            Some(&payload),
            None,
            None,
            &mut |_| true,
            &|| false,
            |_| async {
                Ok(ControlledNodeCredential {
                    server_id: "srv_new_svc_rb".into(),
                    server_url: "https://custom.imcodes.example".into(),
                    ..sample_cred()
                })
            },
            || async { Err("unused".into()) },
            &|_| Ok(()),
            &|| Ok(true),
            &|stopped| {
                assert!(stopped);
                Err("schtasks_restore_start_unconfirmed".into())
            },
            &|cred| persist_credential_and_identity(&cfg_svc_rb, cred),
            &|| {
                std::fs::write(&target_bin_svc_rb, b"new-svc-bin").unwrap();
                Ok(())
            },
            &|| {},
            |_| async { Ok(false) },
            &|| {},
            &|| Err("schtasks_start_unconfirmed".into()),
            |_| async { Ok(()) },
            &|| load_credential(&cfg_svc_rb.credential_path),
            &|_| ("PUB".into(), None),
        )
        .await
        .unwrap_err();
        assert!(svc_rb_err.raw_error.contains("schtasks_start_unconfirmed"));
        assert!(svc_rb_err.raw_error.contains("rollback_failed"));
        assert!(svc_rb_err.raw_error.contains("schtasks_restore_start_unconfirmed"));
        assert_eq!(
            load_credential(&cfg_svc_rb.credential_path).unwrap().server_id,
            old_cred_svc_rb.server_id
        );
        assert_eq!(std::fs::read(&target_bin_svc_rb).unwrap(), b"old-svc-bin");
        let _ = std::fs::remove_dir_all(&dir_svc_rb);
    }

    #[test]
    fn cli_extension_subcommand_dispatch_respects_builtins_and_forwards_custom_args() {
        struct SubcmdExt;
        impl EdgeExtension for SubcmdExt {
            fn handle_cli_subcommand(&self, args: &[String]) -> Option<i32> {
                if args.first().map(String::as_str) == Some("ext-tool") {
                    Some(if args.get(1).map(String::as_str) == Some("--fail") {
                        7
                    } else {
                        0
                    })
                } else {
                    None
                }
            }
        }

        let ext = SubcmdExt;
        assert_eq!(dispatch_cli_extension_subcommand(&ext, &[]), None);
        assert_eq!(
            dispatch_cli_extension_subcommand(&ext, &["--headless".into()]),
            None
        );
        assert_eq!(
            dispatch_cli_extension_subcommand(&ext, &["install".into()]),
            None
        );
        assert_eq!(
            dispatch_cli_extension_subcommand(&ext, &["other".into()]),
            None
        );
        assert_eq!(
            dispatch_cli_extension_subcommand(&ext, &["ext-tool".into()]),
            Some(0)
        );
        assert_eq!(
            dispatch_cli_extension_subcommand(&ext, &["ext-tool".into(), "--fail".into()]),
            Some(7)
        );
        assert_eq!(
            dispatch_cli_extension_subcommand(&NoopEdgeExtension, &["ext-tool".into()]),
            None
        );
    }
}
