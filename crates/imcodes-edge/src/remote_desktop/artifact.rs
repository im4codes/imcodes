use crate::config::{now_epoch_ms, runtime_arch, runtime_os, ABI_PROFILE_EDGE};
use crate::enrollment::{
    atomic_write_bytes, atomic_write_bytes_with_mode, normalize_server_origin, sha256_hex,
    ControlledNodeCredential,
};
use crate::remote_desktop::{
    has_symlink_component_from, is_symlink_path, is_valid_sha256_lower,
    CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY, REMOTE_DESKTOP_ADAPTER_CANONICAL_BRANDING,
    REMOTE_DESKTOP_ADAPTER_CAPTURE_PRIVACY, REMOTE_DESKTOP_ADAPTER_INPUT,
    REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT, REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE,
    REMOTE_DESKTOP_ADAPTER_LOCK_SCREEN, REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY,
    REMOTE_DESKTOP_CAPABILITY,
    REMOTE_DESKTOP_CAPTURE_LINUX_X11, REMOTE_DESKTOP_CAPTURE_MAC_SCK,
    REMOTE_DESKTOP_ENCODER_H264, REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY,
    REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_LINUX_PLATFORM_DIR,
    REMOTE_DESKTOP_LINUX_WORKER_FILENAME, REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
    REMOTE_DESKTOP_PLATFORM_LINUX, REMOTE_DESKTOP_PLATFORM_MAC,
    REMOTE_DESKTOP_PROTOCOL_VERSION, REMOTE_DESKTOP_RELAY_CAP_CAPABILITY,
    REMOTE_DESKTOP_SESSION_CAPABILITY,
    REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
    REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME, REMOTE_DESKTOP_WIN_WORKER_FILENAME,
    REMOTE_DESKTOP_WORKER_IPC_VERSION, REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
    REMOTE_DESKTOP_WORKER_SIDECAR_DIR,
};
use crate::upgrade::{
    verify_windows_authenticode_trust, verify_windows_pe_has_pkcs_signature,
    EXTERNAL_REDIRECT_HEADER, EXTERNAL_REDIRECT_OPT_IN, MAX_EXTERNAL_REDIRECTS,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::time::Duration;
use uuid::Uuid;

pub const REMOTE_DESKTOP_MACOS_TEAM_ID: &str = "M675E26Q67";
pub const LIBWEBRTC_REVISION: &str = "f20ebb8adbf4fa781830e4384c61f732bd28a217";
pub const DEPOT_TOOLS_REVISION: &str = "a1bda5b6167435ad0666191f0353f242104f5845";

pub const REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME: &str = "imcodes-remote-desktop.manifest.json";
pub const REMOTE_DESKTOP_MACOS_WORKER_FILENAME: &str = "imcodes-remote-desktop-worker";
pub const REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME: &str =
    "imcodes-remote-desktop-launch-agent";
pub const REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME: &str = "imcodes-remote-desktop-disclosure";
pub const REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME: &str =
    "imcodes-virtual-display-helper";

pub const REMOTE_DESKTOP_MACOS_COMPONENT_SET_ARCHIVE_MAGIC: &[u8; 24] =
    b"IMCODES-MACOS-RD-SET-V1\n";
pub const REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES: usize = 28;
pub const REMOTE_DESKTOP_MACOS_COMPONENT_SET_MANIFEST_MAX_BYTES: usize = 64 * 1024;
pub const MACOS_LIMIT_WORKER: usize = 512 * 1024 * 1024;
pub const MACOS_LIMIT_AUX: usize = 128 * 1024 * 1024;
pub const REMOTE_DESKTOP_MACOS_COMPONENT_SET_MAX_BYTES: usize =
    REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES
        + REMOTE_DESKTOP_MACOS_COMPONENT_SET_MANIFEST_MAX_BYTES
        + MACOS_LIMIT_WORKER
        + MACOS_LIMIT_AUX * 3;

pub const ASSET_REMOTE_DESKTOP_WORKER: &str = "remote-desktop-worker";
pub const ASSET_REMOTE_DESKTOP_WORKER_MANIFEST: &str = "remote-desktop-worker-manifest";
pub const ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY: &str = "remote-desktop-virtual-display";
pub const ASSET_REMOTE_DESKTOP_MACOS_COMPONENT_SET: &str =
    "remote-desktop-macos-component-set";

pub const REMOTE_DESKTOP_VIRTUAL_DISPLAY_FILES: &[&str] = &[
    "imcodes-virtual-display.dll",
    "imcodes-virtual-display.inf",
    "imcodes-virtual-display.cat",
    "LICENSE.microsoft.txt",
    "THIRD_PARTY_NOTICES.webrtc.md",
];

pub fn compiled_windows_signer_pin() -> Option<&'static str> {
    option_env!("IMCODES_WINDOWS_RELEASE_SIGNER_SHA256").filter(|s| !s.trim().is_empty())
}

pub fn code_requirement_literal(value: &str) -> String {
    let mut chars = value.chars();
    let is_bare = match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => chars.all(|ch| ch.is_ascii_alphanumeric()),
        _ => false,
    };
    if is_bare {
        value.to_string()
    } else {
        format!("\"{value}\"")
    }
}

pub fn apple_designated_requirement(bundle_id: &str, team_id: &str) -> String {
    format!(
        "identifier {} and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = {}",
        code_requirement_literal(bundle_id),
        code_requirement_literal(team_id),
    )
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosComponentDescriptor {
    pub file_name: String,
    pub size: usize,
    pub sha256: String,
    pub notarization: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosComponentsMap {
    pub worker: MacosComponentDescriptor,
    pub launch_agent: MacosComponentDescriptor,
    pub disclosure: MacosComponentDescriptor,
    pub virtual_display_helper: MacosComponentDescriptor,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosBundleIdentity {
    pub bundle_identifier: String,
    pub designated_requirement: String,
    pub hardened_runtime: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosBundlesMap {
    pub worker: MacosBundleIdentity,
    pub launch_agent: MacosBundleIdentity,
    pub disclosure: MacosBundleIdentity,
    pub virtual_display_helper: MacosBundleIdentity,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosCodeSignature {
    pub team_id: String,
    pub bundles: MacosBundlesMap,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosWorkerManifest {
    pub manifest_version: u64,
    pub artifact_kind: String,
    pub worker_version: String,
    pub protocol_version: u64,
    pub ipc_version: u64,
    pub os: String,
    pub arch: String,
    pub components: MacosComponentsMap,
    pub libwebrtc_revision: String,
    pub minimum_os_version: String,
    pub code_signature: MacosCodeSignature,
    pub toolchain: Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsVirtualDisplayRef {
    pub archive_file_name: String,
    pub package_manifest_file_name: String,
    pub size: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsToolchainRef {
    pub msvc: String,
    pub windows_sdk: String,
    pub cmake: String,
    pub ninja: String,
    pub depot_tools: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsWorkerManifest {
    pub manifest_version: u64,
    pub worker_version: String,
    pub protocol_version: u64,
    pub ipc_version: u64,
    pub os: String,
    pub arch: String,
    pub file_name: String,
    pub size: usize,
    pub sha256: String,
    pub authenticode_signer_sha256: String,
    pub libwebrtc_revision: String,
    pub virtual_display: WindowsVirtualDisplayRef,
    pub toolchain: WindowsToolchainRef,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsVirtualDisplayFileEntry {
    pub name: String,
    pub size: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsVirtualDisplayPackageManifest {
    pub manifest_version: u64,
    pub hardware_id: String,
    pub dll_signer_sha256: String,
    pub catalog_signer_sha256: String,
    pub files: Vec<WindowsVirtualDisplayFileEntry>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxWorkerArtifactEntry {
    pub file_name: String,
    pub os: String,
    pub arch: String,
    pub size: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxWorkerBuildInfo {
    pub source: String,
    pub version: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxWorkerManifest {
    pub schema_version: u64,
    pub artifact: LinuxWorkerArtifactEntry,
    pub build: LinuxWorkerBuildInfo,
}

fn validate_notarization(v: &Value) -> bool {
    let Some(obj) = v.as_object() else {
        return false;
    };
    if obj.get("status").and_then(|s| s.as_str()) != Some("accepted") {
        return false;
    }
    if obj
        .get("submissionId")
        .and_then(|s| s.as_str())
        .is_none_or(|id| uuid::Uuid::parse_str(id).is_err())
    {
        return false;
    }
    if obj
        .get("ticketSha256")
        .and_then(|s| s.as_str())
        .is_none_or(|h| !is_valid_sha256_lower(h))
    {
        return false;
    }
    match (
        obj.get("stapled").and_then(|b| b.as_bool()),
        obj.get("stapleValidated").and_then(|b| b.as_bool()),
    ) {
        (Some(true), Some(true)) => obj.len() == 5,
        (Some(false), Some(false)) => {
            obj.len() == 6
                && obj.get("unstapledReason").and_then(|r| r.as_str())
                    == Some("artifact_format_cannot_carry_a_ticket")
        }
        _ => false,
    }
}

fn validate_version_token(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.as_bytes()[0].is_ascii_alphanumeric()
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
}

pub fn parse_and_validate_macos_manifest(
    json_bytes: &[u8],
    expected_arch: Option<&str>,
) -> Result<MacosWorkerManifest, String> {
    let manifest: MacosWorkerManifest = serde_json::from_slice(json_bytes)
        .map_err(|e| format!("macos_manifest_parse:{e}"))?;
    if manifest.manifest_version != 4 {
        return Err("macos_manifest_bad_version".to_string());
    }
    if manifest.artifact_kind != "macos-component-set" {
        return Err("macos_manifest_bad_kind".to_string());
    }
    if !validate_version_token(&manifest.worker_version) {
        return Err("macos_manifest_bad_worker_version".to_string());
    }
    if manifest.protocol_version != REMOTE_DESKTOP_PROTOCOL_VERSION {
        return Err("macos_manifest_bad_protocol_version".to_string());
    }
    if manifest.ipc_version != REMOTE_DESKTOP_WORKER_IPC_VERSION {
        return Err("macos_manifest_bad_ipc_version".to_string());
    }
    if manifest.os != "darwin" {
        return Err("macos_manifest_bad_os".to_string());
    }
    if manifest.arch != "arm64" && manifest.arch != "x64" {
        return Err("macos_manifest_bad_arch".to_string());
    }
    if let Some(exp) = expected_arch {
        if manifest.arch != exp {
            return Err("macos_manifest_arch_mismatch".to_string());
        }
    }
    if manifest.libwebrtc_revision != LIBWEBRTC_REVISION {
        return Err("macos_manifest_libwebrtc_mismatch".to_string());
    }
    if manifest.code_signature.team_id != REMOTE_DESKTOP_MACOS_TEAM_ID {
        return Err("macos_manifest_team_id_mismatch".to_string());
    }

    let checks = [
        (
            &manifest.components.worker,
            &manifest.code_signature.bundles.worker,
            REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
            MACOS_LIMIT_WORKER,
        ),
        (
            &manifest.components.launch_agent,
            &manifest.code_signature.bundles.launch_agent,
            REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
            MACOS_LIMIT_AUX,
        ),
        (
            &manifest.components.disclosure,
            &manifest.code_signature.bundles.disclosure,
            REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
            MACOS_LIMIT_AUX,
        ),
        (
            &manifest.components.virtual_display_helper,
            &manifest.code_signature.bundles.virtual_display_helper,
            REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME,
            MACOS_LIMIT_AUX,
        ),
    ];

    let mut seen_bundles = HashSet::new();
    for (comp, ident, expected_file, max_sz) in checks {
        if comp.file_name != expected_file
            || comp.size == 0
            || comp.size > max_sz
            || !is_valid_sha256_lower(&comp.sha256)
            || !validate_notarization(&comp.notarization)
        {
            return Err(format!("macos_manifest_bad_component:{expected_file}"));
        }
        if !ident.hardened_runtime
            || ident.bundle_identifier.is_empty()
            || !seen_bundles.insert(ident.bundle_identifier.clone())
        {
            return Err(format!("macos_manifest_bad_bundle:{expected_file}"));
        }
        let expected_req =
            apple_designated_requirement(&ident.bundle_identifier, &manifest.code_signature.team_id);
        if ident.designated_requirement != expected_req {
            return Err(format!("macos_manifest_designated_req_mismatch:{expected_file}"));
        }
    }

    Ok(manifest)
}

pub trait MacosCodeSignVerifier: Send + Sync {
    fn verify_component(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String>;

    fn verify_component_with_resource(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
        _resource: Option<StagingDirGuard>,
    ) -> Result<(), String> {
        self.verify_component(path, expected_team_id, expected_designated_requirement)
    }
}

#[cfg(any(target_os = "macos", test))]
const MACOS_CODESIGN_CMD_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(test)]
const MACOS_CODESIGN_MAX_OUTPUT_BYTES: usize = 512 * 1024;
#[cfg(target_os = "windows")]
const WINDOWS_VD_UNZIP_TIMEOUT: Duration = Duration::from_secs(45);
#[cfg(target_os = "windows")]
const WINDOWS_VD_UNZIP_MAX_OUTPUT_BYTES: usize = 512 * 1024;
#[cfg(any(target_os = "macos", target_os = "windows", test))]
const MAX_CONCURRENT_NATIVE_VERIFICATIONS: usize = 8;

struct StagingDirInner {
    path: std::sync::Mutex<Option<PathBuf>>,
}

impl Drop for StagingDirInner {
    fn drop(&mut self) {
        if let Some(path) = self.path.lock().unwrap().take() {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

#[derive(Clone)]
pub(crate) struct StagingDirGuard(std::sync::Arc<StagingDirInner>);

impl StagingDirGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self(std::sync::Arc::new(StagingDirInner {
            path: std::sync::Mutex::new(Some(path)),
        }))
    }

    pub(crate) fn disarm(&mut self) {
        *self.0.path.lock().unwrap() = None;
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
struct NativeVerifyLimiter {
    limit: usize,
    active: std::sync::Mutex<usize>,
    cv: std::sync::Condvar,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
impl NativeVerifyLimiter {
    fn global() -> &'static std::sync::Arc<Self> {
        static LIMITER: std::sync::OnceLock<std::sync::Arc<NativeVerifyLimiter>> =
            std::sync::OnceLock::new();
        LIMITER.get_or_init(|| Self::with_limit(MAX_CONCURRENT_NATIVE_VERIFICATIONS))
    }

    fn with_limit(limit: usize) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            limit,
            active: std::sync::Mutex::new(0),
            cv: std::sync::Condvar::new(),
        })
    }

    fn acquire(
        self: &std::sync::Arc<Self>,
        bounded_cancel: &WorkerInstallCancelContext,
        timeout_err: &'static str,
    ) -> Result<NativeVerifyPermitGuard, String> {
        let mut active = self.active.lock().unwrap();
        while *active >= self.limit {
            if bounded_cancel.is_cancelled() {
                return Err(timeout_err.to_string());
            }
            let Some(rem) = bounded_cancel.remaining_timeout(Duration::MAX) else {
                return Err(timeout_err.to_string());
            };
            let wait_dur = rem.min(Duration::from_millis(20));
            let (guard, _) = self.cv.wait_timeout(active, wait_dur).unwrap();
            active = guard;
        }
        // Re-check after exiting wait loop so an expired deadline or late cancellation
        // never acquires a slot or launches the blocking probe.
        if bounded_cancel.is_cancelled() {
            return Err(timeout_err.to_string());
        }
        *active += 1;
        Ok(NativeVerifyPermitGuard {
            limiter: std::sync::Arc::clone(self),
        })
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
struct NativeVerifyPermitGuard {
    limiter: std::sync::Arc<NativeVerifyLimiter>,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
impl Drop for NativeVerifyPermitGuard {
    fn drop(&mut self) {
        let mut active = self.limiter.active.lock().unwrap();
        *active = active.saturating_sub(1);
        self.limiter.cv.notify_all();
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn run_bounded_native_verify_with_limiter_and_ctx<T, F>(
    limiter: &std::sync::Arc<NativeVerifyLimiter>,
    bounded_cancel: &WorkerInstallCancelContext,
    timeout_err: &'static str,
    stage_resource: Option<StagingDirGuard>,
    op: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    if bounded_cancel.is_cancelled() {
        return Err(timeout_err.to_string());
    }
    let permit = limiter.acquire(bounded_cancel, timeout_err)?;
    if bounded_cancel.is_cancelled() {
        drop(permit);
        return Err(timeout_err.to_string());
    }
    let state: std::sync::Arc<(std::sync::Mutex<Option<Result<T, String>>>, std::sync::Condvar)> =
        std::sync::Arc::new((std::sync::Mutex::new(None), std::sync::Condvar::new()));
    let worker_state = std::sync::Arc::clone(&state);
    let spawned = std::thread::Builder::new()
        .name("imcodes-native-verify".to_string())
        .spawn(move || {
            let _permit = permit;
            let _resource = stage_resource;
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(op)).unwrap_or_else(
                |_| Err("native_verify_task_panicked".to_string()),
            );
            let (lock, cv) = &*worker_state;
            *lock.lock().unwrap() = Some(res);
            cv.notify_all();
        });
    if let Err(e) = spawned {
        return Err(format!("native_verify_spawn:{e}"));
    }

    let (lock, cv) = &*state;
    let mut guard = lock.lock().unwrap();
    loop {
        if bounded_cancel.is_cancelled() {
            return Err(timeout_err.to_string());
        }
        if let Some(res) = guard.take() {
            return res;
        }
        let Some(rem) = bounded_cancel.remaining_timeout(Duration::MAX) else {
            return Err(timeout_err.to_string());
        };
        let step = rem.min(Duration::from_millis(15));
        let (next_guard, _) = cv.wait_timeout(guard, step).unwrap();
        guard = next_guard;
    }
}

#[derive(Clone)]
pub(crate) struct WorkerInstallCancelContext {
    pub(crate) cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    parent_cancelled: Vec<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    pub(crate) deadline: Option<std::time::Instant>,
}

impl WorkerInstallCancelContext {
    pub(crate) fn new(
        cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
        deadline: Option<std::time::Instant>,
    ) -> Self {
        Self {
            cancelled,
            parent_cancelled: Vec::new(),
            deadline,
        }
    }

    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    pub(crate) fn never() -> Self {
        Self::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        )
    }

    /// Creates a per-command child context with its own disarmable drop guard.
    /// Dropping the child command early flips only the child flag (never mutating any parent
    /// flag), while still observing every parent cancellation and the shared deadline.
    pub(crate) fn child_scope(&self) -> (Self, ScopedCancelGuard) {
        let local = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut parents = self.parent_cancelled.clone();
        parents.push(std::sync::Arc::clone(&self.cancelled));
        let child = Self {
            cancelled: std::sync::Arc::clone(&local),
            parent_cancelled: parents,
            deadline: self.deadline,
        };
        (child, ScopedCancelGuard::new(local))
    }

    #[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
    pub(crate) fn with_capped_deadline(&self, cap: Duration) -> Self {
        let local_deadline = std::time::Instant::now() + cap;
        let effective_deadline = match self.deadline {
            Some(d) if d < local_deadline => d,
            _ => local_deadline,
        };
        Self {
            cancelled: std::sync::Arc::clone(&self.cancelled),
            parent_cancelled: self.parent_cancelled.clone(),
            deadline: Some(effective_deadline),
        }
    }

    fn flag_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Acquire)
            || self
                .parent_cancelled
                .iter()
                .any(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        if self.flag_cancelled() {
            return true;
        }
        self.deadline
            .map(|d| std::time::Instant::now() >= d)
            .unwrap_or(false)
    }

    pub(crate) fn remaining_timeout(&self, cap: Duration) -> Option<Duration> {
        if self.flag_cancelled() {
            return None;
        }
        match self.deadline {
            Some(d) => {
                let rem = d.saturating_duration_since(std::time::Instant::now());
                if rem.is_zero() {
                    None
                } else {
                    Some(rem.min(cap))
                }
            }
            None => Some(cap),
        }
    }
}

pub(crate) struct ScopedCancelGuard(Option<std::sync::Arc<std::sync::atomic::AtomicBool>>);

impl ScopedCancelGuard {
    fn new(flag: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Self {
        Self(Some(flag))
    }

    pub(crate) fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for ScopedCancelGuard {
    fn drop(&mut self) {
        if let Some(flag) = self.0.take() {
            flag.store(true, std::sync::atomic::Ordering::Release);
        }
    }
}

pub(crate) struct CancelOnDrop(pub(crate) std::sync::Arc<std::sync::atomic::AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Release);
    }
}

/// Bounded grace period allowing a Windows promotion that has already moved `dest_dir`
/// aside into `backup_dir` to finish bounded async commit/rollback retries cleanly when
/// an outer install timeout fires.
pub(crate) const WINDOWS_COMMIT_ROLLBACK_GRACE: Duration = Duration::from_secs(26);

#[derive(Default)]
struct WindowsCommitPhaseState {
    in_commit: std::sync::atomic::AtomicBool,
}

tokio::task_local! {
    static WINDOWS_COMMIT_PHASE: std::sync::Arc<WindowsCommitPhaseState>;
}

struct WindowsCommitPhaseGuard(Option<std::sync::Arc<WindowsCommitPhaseState>>);

impl WindowsCommitPhaseGuard {
    fn enter(&mut self) {
        if self.0.is_none() {
            if let Ok(state) = WINDOWS_COMMIT_PHASE.try_with(|s| std::sync::Arc::clone(s)) {
                state
                    .in_commit
                    .store(true, std::sync::atomic::Ordering::Release);
                self.0 = Some(state);
            }
        }
    }

    fn leave(&mut self) {
        if let Some(state) = self.0.take() {
            state
                .in_commit
                .store(false, std::sync::atomic::Ordering::Release);
        }
    }
}

impl Drop for WindowsCommitPhaseGuard {
    fn drop(&mut self) {
        self.leave();
    }
}

/// Runs a worker install attempt under `timeout`, signalling `cancel_flag` on timeout and
/// preserving a bounded async `commit_grace` window only when the installer has already moved
/// an existing installation into a backup slot and must finish commit or bounded rollback.
pub(crate) async fn run_with_worker_install_timeout<Fut>(
    timeout: Duration,
    commit_grace: Duration,
    cancel_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
    fut: Fut,
) -> Result<WorkerInstallOutcome, String>
where
    Fut: std::future::Future<Output = WorkerInstallOutcome>,
{
    let commit_state = std::sync::Arc::new(WindowsCommitPhaseState::default());
    let _cancel_on_drop = CancelOnDrop(cancel_flag.clone());
    let timeout_msg = format!(
        "remote desktop installation timed out after {}s",
        timeout.as_secs()
    );
    WINDOWS_COMMIT_PHASE
        .scope(commit_state.clone(), async move {
            let mut pinned = std::pin::pin!(fut);
            tokio::select! {
                res = &mut pinned => Ok(res),
                _ = tokio::time::sleep(timeout) => {
                    cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                    if commit_state.in_commit.load(std::sync::atomic::Ordering::Acquire) {
                        if let Ok(outcome) = tokio::time::timeout(commit_grace, &mut pinned).await {
                            if outcome.updated {
                                return Ok(outcome);
                            }
                        }
                    }
                    Err(timeout_msg)
                }
            }
        })
        .await
}

#[cfg(test)]
fn run_codesign_step(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    timeout: Duration,
    step_name: &str,
    cancel: &WorkerInstallCancelContext,
) -> Result<String, String> {
    let out = run_bounded_command_with_timeout_cancellable(
        program,
        args,
        None,
        timeout,
        MACOS_CODESIGN_MAX_OUTPUT_BYTES,
        Some(cancel),
    )
    .map_err(|e| match e {
        BoundedCommandError::Timeout
        | BoundedCommandError::Cancelled
        | BoundedCommandError::TerminationUnconfirmed => format!("codesign_{step_name}_timeout"),
        BoundedCommandError::OutputExceeded => format!("codesign_{step_name}_output_exceeded"),
        BoundedCommandError::Spawn(err) | BoundedCommandError::Wait(err) => {
            format!("codesign_{step_name}_exec:{err}")
        }
    })?;
    if !out.status.success() {
        return Err(format!("codesign_{step_name}_failed"));
    }
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

#[cfg(target_os = "macos")]
mod macos_security_native {
    use std::ffi::{c_char, c_void};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const K_SEC_CS_DEFAULT_FLAGS: u32 = 0x0;
    const K_SEC_CS_CHECK_ALL_ARCHITECTURES: u32 = 0x1;
    const K_SEC_CS_CHECK_NESTED_CODE: u32 = 0x8;
    const K_SEC_CS_STRICT_VALIDATE: u32 = 0x10;
    const K_SEC_CS_SIGNING_INFORMATION: u32 = 0x2;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const ERR_SEC_CS_REQ_FAILED: i32 = -67050;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFAllocatorDefault: *const c_void;
        fn CFRelease(cf: *const c_void);
        fn CFGetTypeID(cf: *const c_void) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFURLCreateFromFileSystemRepresentation(
            allocator: *const c_void,
            buffer: *const u8,
            buf_len: isize,
            is_directory: u8,
        ) -> *const c_void;
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFStringGetLength(the_string: *const c_void) -> isize;
        fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            the_string: *const c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFDictionaryGetValue(the_dict: *const c_void, key: *const c_void) -> *const c_void;
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecCodeInfoTeamIdentifier: *const c_void;
        fn SecStaticCodeCreateWithPath(
            path: *const c_void,
            flags: u32,
            static_code: *mut *const c_void,
        ) -> i32;
        fn SecRequirementCreateWithString(
            text: *const c_void,
            flags: u32,
            requirement: *mut *const c_void,
        ) -> i32;
        fn SecStaticCodeCheckValidityWithErrors(
            static_code: *const c_void,
            flags: u32,
            requirement: *const c_void,
            errors: *mut *const c_void,
        ) -> i32;
        fn SecCodeCopySigningInformation(
            code: *const c_void,
            flags: u32,
            information: *mut *const c_void,
        ) -> i32;
    }

    struct CfRef(*const c_void);

    impl CfRef {
        unsafe fn from_create(ptr: *const c_void) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }

        fn as_ptr(&self) -> *const c_void {
            self.0
        }
    }

    impl Drop for CfRef {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    unsafe fn cf_string_to_string(cf_str: *const c_void) -> Option<String> {
        if cf_str.is_null() || CFGetTypeID(cf_str) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(cf_str);
        if !(0..=64 * 1024).contains(&len) {
            return None;
        }
        let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
        if max_size <= 0 || max_size > 256 * 1024 {
            return None;
        }
        let mut buf = vec![0u8; max_size as usize];
        let ok = CFStringGetCString(
            cf_str,
            buf.as_mut_ptr() as *mut c_char,
            max_size,
            K_CF_STRING_ENCODING_UTF8,
        );
        if ok == 0 {
            return None;
        }
        let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8(buf[..nul_pos].to_vec()).ok()
    }

    pub(crate) fn verify_component(
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        if expected_team_id.trim().is_empty() {
            return Err("codesign_team_id_mismatch".to_string());
        }
        verify_component_with_team_policy(
            path,
            Some(expected_team_id),
            expected_designated_requirement,
        )
    }

    pub(crate) fn verify_component_with_team_policy(
        path: &Path,
        expected_team_id: Option<&str>,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        verify_component_with_team_policy_and_flags(
            path,
            expected_team_id,
            expected_designated_requirement,
            K_SEC_CS_CHECK_ALL_ARCHITECTURES
                | K_SEC_CS_STRICT_VALIDATE
                | K_SEC_CS_CHECK_NESTED_CODE,
        )
    }

    /// Verify a macOS Mach-O executable without `--strict` / nested bundle scanning.
    ///
    /// System browsers installed under `/Applications/*.app` legitimately carry Finder/macl/provenance
    /// xattrs that cause `kSecCSStrictValidate` (`codesign --strict`) to fail with detritus errors,
    /// and deep nested scans of ~500 MB browser bundles can exceed launch budgets.
    pub(crate) fn verify_macos_executable_signature(
        path: &Path,
        expected_team_id: Option<&str>,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        verify_component_with_team_policy_and_flags(
            path,
            expected_team_id,
            expected_designated_requirement,
            K_SEC_CS_CHECK_ALL_ARCHITECTURES,
        )
    }

    fn verify_component_with_team_policy_and_flags(
        path: &Path,
        expected_team_id: Option<&str>,
        expected_designated_requirement: &str,
        validity_flags: u32,
    ) -> Result<(), String> {
        if expected_team_id.is_some_and(|t| t.trim().is_empty()) {
            return Err("codesign_team_id_mismatch".to_string());
        }
        if expected_designated_requirement.trim().is_empty() {
            return Err("codesign_designated_requirement_mismatch".to_string());
        }
        let path_bytes = path.as_os_str().as_bytes();
        if path_bytes.is_empty() || path_bytes.contains(&0) {
            return Err("codesign_invalid_path".to_string());
        }

        let is_dir = u8::from(path.is_dir());
        let url = unsafe {
            CfRef::from_create(CFURLCreateFromFileSystemRepresentation(
                kCFAllocatorDefault,
                path_bytes.as_ptr(),
                path_bytes.len() as isize,
                is_dir,
            ))
        }
        .ok_or_else(|| "codesign_url_create_failed".to_string())?;

        let mut raw_code: *const c_void = std::ptr::null();
        let create_st =
            unsafe { SecStaticCodeCreateWithPath(url.as_ptr(), K_SEC_CS_DEFAULT_FLAGS, &mut raw_code) };
        let static_code = unsafe { CfRef::from_create(raw_code) };
        if create_st != 0 {
            return Err(format!("codesign_verify_failed:{create_st}"));
        }
        let static_code = static_code.ok_or_else(|| "codesign_verify_null".to_string())?;

        let req_bytes = expected_designated_requirement.as_bytes();
        let req_cfstr = unsafe {
            CfRef::from_create(CFStringCreateWithBytes(
                kCFAllocatorDefault,
                req_bytes.as_ptr(),
                req_bytes.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
                0,
            ))
        }
        .ok_or_else(|| "codesign_req_string_failed".to_string())?;

        let mut raw_req: *const c_void = std::ptr::null();
        let req_st = unsafe {
            SecRequirementCreateWithString(
                req_cfstr.as_ptr(),
                K_SEC_CS_DEFAULT_FLAGS,
                &mut raw_req,
            )
        };
        let req = unsafe { CfRef::from_create(raw_req) };
        if req_st != 0 {
            return Err("codesign_designated_requirement_mismatch".to_string());
        }
        let req = req.ok_or_else(|| "codesign_designated_requirement_mismatch".to_string())?;

        let mut raw_err: *const c_void = std::ptr::null();
        let validity_st = unsafe {
            SecStaticCodeCheckValidityWithErrors(
                static_code.as_ptr(),
                validity_flags,
                req.as_ptr(),
                &mut raw_err,
            )
        };
        let _cf_err = unsafe { CfRef::from_create(raw_err) };
        if validity_st != 0 {
            if validity_st == ERR_SEC_CS_REQ_FAILED {
                return Err("codesign_designated_requirement_mismatch".to_string());
            }
            return Err(format!("codesign_verify_failed:{validity_st}"));
        }

        if let Some(expected_tid) = expected_team_id {
            let mut raw_info: *const c_void = std::ptr::null();
            let info_st = unsafe {
                SecCodeCopySigningInformation(
                    static_code.as_ptr(),
                    K_SEC_CS_SIGNING_INFORMATION,
                    &mut raw_info,
                )
            };
            let info = unsafe { CfRef::from_create(raw_info) };
            if info_st != 0 {
                return Err("codesign_team_id_mismatch".to_string());
            }
            let info = info.ok_or_else(|| "codesign_team_id_mismatch".to_string())?;

            let team_val =
                unsafe { CFDictionaryGetValue(info.as_ptr(), kSecCodeInfoTeamIdentifier) };
            let actual_team = unsafe { cf_string_to_string(team_val) }
                .ok_or_else(|| "codesign_team_id_mismatch".to_string())?;
            if actual_team != expected_tid {
                return Err("codesign_team_id_mismatch".to_string());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
fn verify_macos_component_with_program(
    program: &std::ffi::OsStr,
    path: &Path,
    expected_team_id: &str,
    expected_designated_requirement: &str,
    timeout: Duration,
    cancel: &WorkerInstallCancelContext,
) -> Result<(), String> {
    let _ = run_codesign_step(
        program,
        &[
            std::ffi::OsStr::new("--verify"),
            std::ffi::OsStr::new("--strict"),
            path.as_os_str(),
        ],
        timeout,
        "verify",
        cancel,
    )?;
    let req_text = run_codesign_step(
        program,
        &[
            std::ffi::OsStr::new("-d"),
            std::ffi::OsStr::new("-r-"),
            path.as_os_str(),
        ],
        timeout,
        "req",
        cancel,
    )?;
    if !req_text.contains(expected_designated_requirement) {
        return Err("codesign_designated_requirement_mismatch".to_string());
    }
    let dv_text = run_codesign_step(
        program,
        &[std::ffi::OsStr::new("-dvv"), path.as_os_str()],
        timeout,
        "dv",
        cancel,
    )?;
    let expected_team_line = format!("TeamIdentifier={expected_team_id}");
    if !dv_text.lines().any(|l| l.trim() == expected_team_line) {
        return Err("codesign_team_id_mismatch".to_string());
    }
    Ok(())
}

struct BoundedMacosCodeSignVerifier {
    cancel: WorkerInstallCancelContext,
}

impl BoundedMacosCodeSignVerifier {
    #[cfg(any(target_os = "macos", test))]
    fn verify_component_bounded_with<F>(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
        resource: Option<StagingDirGuard>,
        probe: F,
    ) -> Result<(), String>
    where
        F: FnOnce(&Path, &str, &str) -> Result<(), String> + Send + 'static,
    {
        self.verify_component_bounded_with_cap_and_limiter(
            path,
            expected_team_id,
            expected_designated_requirement,
            MACOS_CODESIGN_CMD_TIMEOUT,
            NativeVerifyLimiter::global(),
            resource,
            probe,
        )
    }

    #[cfg(any(target_os = "macos", test))]
    #[allow(clippy::too_many_arguments)]
    fn verify_component_bounded_with_cap_and_limiter<F>(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
        cap: Duration,
        limiter: &std::sync::Arc<NativeVerifyLimiter>,
        resource: Option<StagingDirGuard>,
        probe: F,
    ) -> Result<(), String>
    where
        F: FnOnce(&Path, &str, &str) -> Result<(), String> + Send + 'static,
    {
        let bounded_cancel = self.cancel.with_capped_deadline(cap);
        if bounded_cancel.is_cancelled() {
            return Err("codesign_verify_timeout".to_string());
        }
        let p = path.to_path_buf();
        let tid = expected_team_id.to_string();
        let req = expected_designated_requirement.to_string();
        let res = run_bounded_native_verify_with_limiter_and_ctx(
            limiter,
            &bounded_cancel,
            "codesign_verify_timeout",
            resource,
            move || probe(&p, &tid, &req),
        )?;
        if bounded_cancel.is_cancelled() {
            return Err("codesign_verify_timeout".to_string());
        }
        Ok(res)
    }
}

impl MacosCodeSignVerifier for BoundedMacosCodeSignVerifier {
    fn verify_component(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        self.verify_component_with_resource(
            path,
            expected_team_id,
            expected_designated_requirement,
            None,
        )
    }

    fn verify_component_with_resource(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
        resource: Option<StagingDirGuard>,
    ) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            self.verify_component_bounded_with(
                path,
                expected_team_id,
                expected_designated_requirement,
                resource,
                |p, tid, req| macos_security_native::verify_component(p, tid, req),
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (&self.cancel, path, expected_team_id, expected_designated_requirement, resource);
            Err("macos_codesign_requires_macos".to_string())
        }
    }
}

pub struct RealMacosCodeSignVerifier;

impl MacosCodeSignVerifier for RealMacosCodeSignVerifier {
    fn verify_component(
        &self,
        path: &Path,
        expected_team_id: &str,
        expected_designated_requirement: &str,
    ) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            macos_security_native::verify_component(
                path,
                expected_team_id,
                expected_designated_requirement,
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (path, expected_team_id, expected_designated_requirement);
            Err("macos_codesign_requires_macos".to_string())
        }
    }
}

#[allow(dead_code)]
pub(crate) fn verify_macos_executable_signature(
    path: &Path,
    expected_team_id: Option<&str>,
    expected_designated_requirement: &str,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos_security_native::verify_macos_executable_signature(
            path,
            expected_team_id,
            expected_designated_requirement,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, expected_team_id, expected_designated_requirement);
        Err("macos_codesign_requires_macos".to_string())
    }
}

fn parse_and_extract_macos_component_set_staged(
    archive_bytes: &[u8],
    expected_arch: Option<&str>,
    dest_dir: &Path,
    verifier: &dyn MacosCodeSignVerifier,
    cancel: &WorkerInstallCancelContext,
) -> Result<(MacosWorkerManifest, String, StagingDirGuard), String> {
    if cancel.is_cancelled() {
        return Err("macos_install_cancelled_or_timed_out".to_string());
    }
    if archive_bytes.len() < REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES
        || archive_bytes.len() > REMOTE_DESKTOP_MACOS_COMPONENT_SET_MAX_BYTES
    {
        return Err("macos_component_set_bad_size".to_string());
    }
    if &archive_bytes[..24] != REMOTE_DESKTOP_MACOS_COMPONENT_SET_ARCHIVE_MAGIC {
        return Err("macos_component_set_bad_magic".to_string());
    }
    let manifest_size = u32::from_be_bytes(archive_bytes[24..28].try_into().unwrap()) as usize;
    if manifest_size == 0 || manifest_size > REMOTE_DESKTOP_MACOS_COMPONENT_SET_MANIFEST_MAX_BYTES {
        return Err("macos_component_set_bad_manifest_size".to_string());
    }
    let manifest_end = 28usize
        .checked_add(manifest_size)
        .ok_or("macos_component_set_overflow")?;
    if archive_bytes.len() < manifest_end {
        return Err("macos_component_set_truncated_manifest".to_string());
    }
    let manifest_bytes = &archive_bytes[28..manifest_end];
    let manifest = parse_and_validate_macos_manifest(manifest_bytes, expected_arch)?;

    let ordered = [
        (
            &manifest.components.worker,
            &manifest.code_signature.bundles.worker,
        ),
        (
            &manifest.components.launch_agent,
            &manifest.code_signature.bundles.launch_agent,
        ),
        (
            &manifest.components.disclosure,
            &manifest.code_signature.bundles.disclosure,
        ),
        (
            &manifest.components.virtual_display_helper,
            &manifest.code_signature.bundles.virtual_display_helper,
        ),
    ];

    let total_components: usize = ordered.iter().map(|(c, _)| c.size).sum();
    let expected_total = manifest_end
        .checked_add(total_components)
        .ok_or("macos_component_set_total_overflow")?;
    if expected_total != archive_bytes.len() {
        return Err("macos_component_set_length_mismatch".to_string());
    }

    if is_symlink_path(dest_dir) {
        return Err("macos_dest_dir_symlink_refused".to_string());
    }
    if let Some(parent) = dest_dir.parent() {
        if has_symlink_component_from(parent, dest_dir) {
            return Err("macos_dest_parent_symlink_refused".to_string());
        }
    }
    if cancel.is_cancelled() {
        return Err("macos_install_cancelled_or_timed_out".to_string());
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("macos_mkdir:{e}"))?;
    if is_symlink_path(dest_dir) {
        return Err("macos_dest_dir_symlink_refused".to_string());
    }
    let stage_guard = StagingDirGuard::new(dest_dir.to_path_buf());
    set_unix_dir_mode_if_non_symlink(dest_dir, 0o755);

    let mut offset = manifest_end;
    for (comp, ident) in ordered {
        if cancel.is_cancelled() {
            return Err("macos_install_cancelled_or_timed_out".to_string());
        }
        let end = offset + comp.size;
        let slice = &archive_bytes[offset..end];
        let digest = sha256_hex(slice);
        if digest != comp.sha256 {
            return Err(format!("macos_component_sha256_mismatch:{}", comp.file_name));
        }
        let target_path = dest_dir.join(&comp.file_name);
        if is_symlink_path(&target_path) {
            return Err(format!("macos_component_symlink_refused:{}", comp.file_name));
        }
        atomic_write_bytes(&target_path, slice, true)?;
        verifier.verify_component_with_resource(
            &target_path,
            &manifest.code_signature.team_id,
            &ident.designated_requirement,
            Some(stage_guard.clone()),
        )?;
        if cancel.is_cancelled() {
            return Err("macos_install_cancelled_or_timed_out".to_string());
        }
        offset = end;
    }

    let manifest_path = dest_dir.join(REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME);
    if is_symlink_path(&manifest_path) {
        return Err("macos_manifest_symlink_refused".to_string());
    }
    atomic_write_bytes_with_mode(&manifest_path, manifest_bytes, 0o644)?;
    if cancel.is_cancelled() {
        return Err("macos_install_cancelled_or_timed_out".to_string());
    }
    let set_sha = sha256_hex(archive_bytes);
    Ok((manifest, set_sha, stage_guard))
}

pub fn parse_and_extract_macos_component_set(
    archive_bytes: &[u8],
    expected_arch: Option<&str>,
    dest_dir: &Path,
    verifier: &dyn MacosCodeSignVerifier,
) -> Result<(MacosWorkerManifest, String), String> {
    let (manifest, set_sha, mut stage_guard) = parse_and_extract_macos_component_set_staged(
        archive_bytes,
        expected_arch,
        dest_dir,
        verifier,
        &WorkerInstallCancelContext::never(),
    )?;
    stage_guard.disarm();
    Ok((manifest, set_sha))
}

fn set_unix_mode_with_kind(path: &Path, mode: u32, require_dir: bool) {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return;
        };
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        if require_dir {
            flags |= libc::O_DIRECTORY;
        }
        let raw_fd = unsafe { libc::open(c_path.as_ptr(), flags) };
        if raw_fd < 0 {
            return;
        }
        let fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
            return;
        }
        let expected_kind = if require_dir {
            libc::S_IFDIR as u32
        } else {
            libc::S_IFREG as u32
        };
        if (st.st_mode as u32 & libc::S_IFMT as u32) != expected_kind {
            return;
        }
        if (st.st_mode as u32 & 0o7777) != mode {
            let _ = unsafe { libc::fchmod(fd.as_raw_fd(), mode as libc::mode_t) };
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode, require_dir);
    }
}

fn set_unix_dir_mode_if_non_symlink(path: &Path, mode: u32) {
    set_unix_mode_with_kind(path, mode, true);
}

fn set_unix_file_mode_if_non_symlink(path: &Path, mode: u32) {
    set_unix_mode_with_kind(path, mode, false);
}

#[cfg(unix)]
const FORBIDDEN_MACOS_SYSTEM_DIRS: &[&str] = &[
    "/",
    "/etc",
    "/private",
    "/private/etc",
    "/var",
    "/private/var",
    "/tmp",
    "/private/tmp",
    "/Library",
    "/Library/Application Support",
    "/Users",
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/opt",
    "/root",
    "/home",
    "/Volumes",
    "/Applications",
];

#[cfg(unix)]
fn is_forbidden_system_dir(path: &Path) -> bool {
    FORBIDDEN_MACOS_SYSTEM_DIRS
        .iter()
        .any(|p| path == Path::new(p))
}

#[cfg(unix)]
fn is_forbidden_system_dir_inode(dev: libc::dev_t, ino: libc::ino_t) -> bool {
    use std::ffi::CString;
    FORBIDDEN_MACOS_SYSTEM_DIRS.iter().any(|sys_path| {
        let Ok(c_path) = CString::new(*sys_path) else {
            return false;
        };
        let mut sys_st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::stat(c_path.as_ptr(), &mut sys_st) } == 0
            && sys_st.st_dev == dev
            && sys_st.st_ino == ino
        {
            return true;
        }
        let mut sys_lst: libc::stat = unsafe { std::mem::zeroed() };
        let lstat_ok = unsafe { libc::lstat(c_path.as_ptr(), &mut sys_lst) } == 0;
        lstat_ok && sys_lst.st_dev == dev && sys_lst.st_ino == ino
    })
}

#[cfg(unix)]
fn is_safe_macos_state_parent_candidate(parent: &Path) -> bool {
    if !parent.is_absolute() || is_forbidden_system_dir(parent) {
        return false;
    }
    let Some(name) = parent.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    matches!(name, "imcodes" | ".imcodes" | "IM.codes")
}

#[cfg(unix)]
fn open_dir_fd_at(
    parent_fd: Option<std::os::fd::RawFd>,
    rel: &std::ffi::OsStr,
    nofollow: bool,
) -> Result<std::os::fd::OwnedFd, std::io::Error> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    let c_rel = CString::new(rel.as_bytes()).map_err(|_| {
        std::io::Error::from_raw_os_error(libc::EINVAL)
    })?;
    let mut flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NONBLOCK | libc::O_CLOEXEC;
    if nofollow {
        flags |= libc::O_NOFOLLOW;
    }
    let raw = unsafe {
        match parent_fd {
            Some(pfd) => libc::openat(pfd, c_rel.as_ptr(), flags),
            None => libc::open(c_rel.as_ptr(), flags),
        }
    };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) })
}

#[cfg(unix)]
fn open_trusted_owned_dir_nofollow_from<F>(
    mut cur_fd: std::os::fd::OwnedFd,
    segments: &[&std::ffi::OsStr],
    euid: u32,
    top_symlink_uid: u32,
    check_forbidden_system_inode: bool,
    mut open_dir_at: F,
) -> Option<std::os::fd::OwnedFd>
where
    F: FnMut(
        Option<std::os::fd::RawFd>,
        &std::ffi::OsStr,
        bool,
    ) -> Result<std::os::fd::OwnedFd, std::io::Error>,
{
    use std::ffi::CString;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    if segments.is_empty() {
        return None;
    }

    for (idx, seg) in segments.iter().enumerate() {
        let is_last = idx + 1 == segments.len();
        let child_fd = match open_dir_at(Some(cur_fd.as_raw_fd()), seg, true) {
            Ok(fd) => fd,
            Err(err)
                if !is_last
                    && idx == 0
                    && matches!(err.raw_os_error(), Some(libc::ELOOP) | Some(libc::ENOTDIR)) =>
            {
                // Allow root-owned top-level OS symlinks such as macOS /etc -> private/etc
                // and /var -> private/var. XNU openat(O_DIRECTORY | O_NOFOLLOW) returns ENOTDIR
                // on symlinks while Linux returns ELOOP; non-symlinks (e.g. regular files)
                // fail the fstatat(AT_SYMLINK_NOFOLLOW) S_IFLNK + st_uid check below.
                let c_seg = CString::new(seg.as_bytes()).ok()?;
                let mut sym_st: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe {
                    libc::fstatat(
                        cur_fd.as_raw_fd(),
                        c_seg.as_ptr(),
                        &mut sym_st,
                        libc::AT_SYMLINK_NOFOLLOW,
                    )
                } != 0
                {
                    return None;
                }
                if (sym_st.st_mode as u32 & libc::S_IFMT as u32) != libc::S_IFLNK as u32
                    || sym_st.st_uid != top_symlink_uid
                {
                    return None;
                }
                open_dir_at(Some(cur_fd.as_raw_fd()), seg, false).ok()?
            }
            Err(_) => return None,
        };

        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(child_fd.as_raw_fd(), &mut st) } != 0 {
            return None;
        }
        if (st.st_mode as u32 & libc::S_IFMT as u32) != libc::S_IFDIR as u32 {
            return None;
        }
        if is_last {
            if st.st_uid != euid || (st.st_mode as u32 & 0o022) != 0 {
                return None;
            }
            if check_forbidden_system_inode
                && is_forbidden_system_dir_inode(st.st_dev, st.st_ino)
            {
                return None;
            }
        } else {
            if st.st_uid != euid && st.st_uid != 0 {
                return None;
            }
            if (st.st_mode as u32 & 0o022) != 0
                && !(st.st_uid == 0 && (st.st_mode as u32 & libc::S_ISVTX as u32) != 0)
            {
                return None;
            }
        }
        cur_fd = child_fd;
    }

    Some(cur_fd)
}

#[cfg(unix)]
fn open_trusted_owned_dir_nofollow(
    dir: &Path,
    euid: u32,
    check_forbidden_system_inode: bool,
) -> Option<std::os::fd::OwnedFd> {
    use std::path::Component;

    if !dir.is_absolute() {
        return None;
    }
    let mut segments = Vec::new();
    for comp in dir.components() {
        match comp {
            Component::RootDir => {}
            Component::Normal(seg) if !seg.is_empty() => segments.push(seg),
            _ => return None,
        }
    }
    if segments.is_empty() {
        return None;
    }

    let root_fd = open_dir_fd_at(None, std::ffi::OsStr::new("/"), true).ok()?;
    open_trusted_owned_dir_nofollow_from(
        root_fd,
        &segments,
        euid,
        0,
        check_forbidden_system_inode,
        open_dir_fd_at,
    )
}

#[cfg(unix)]
fn apply_trusted_owned_dir_0755_fd(
    fd: &std::os::fd::OwnedFd,
    euid: u32,
    check_forbidden_system_inode: bool,
) -> bool {
    use std::os::fd::AsRawFd;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return false;
    }
    if (st.st_mode as u32 & libc::S_IFMT as u32) != libc::S_IFDIR as u32
        || st.st_uid != euid
        || (st.st_mode as u32 & 0o022) != 0
    {
        return false;
    }
    if check_forbidden_system_inode && is_forbidden_system_dir_inode(st.st_dev, st.st_ino) {
        return false;
    }
    if (st.st_mode as u32 & 0o777) != 0o755
        && unsafe { libc::fchmod(fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0
    {
        return false;
    }
    true
}

#[cfg(unix)]
fn ensure_trusted_owned_dir_0755_with_hook<F>(
    dir: &Path,
    euid: u32,
    check_forbidden_system_inode: bool,
    after_open: F,
) -> bool
where
    F: FnOnce(),
{
    let Some(fd) = open_trusted_owned_dir_nofollow(dir, euid, check_forbidden_system_inode) else {
        return false;
    };
    after_open();
    apply_trusted_owned_dir_0755_fd(&fd, euid, check_forbidden_system_inode)
}

#[cfg(unix)]
fn ensure_trusted_owned_dir_0755(
    dir: &Path,
    euid: u32,
    check_forbidden_system_inode: bool,
) -> bool {
    ensure_trusted_owned_dir_0755_with_hook(dir, euid, check_forbidden_system_inode, || {})
}

fn ensure_macos_store_permissions(
    state_dir: &Path,
    store_root: &Path,
    releases_dir: &Path,
    release_dir: Option<&Path>,
) {
    #[cfg(unix)]
    {
        let euid = unsafe { libc::geteuid() };
        if let Some(state_parent) = state_dir.parent() {
            if is_safe_macos_state_parent_candidate(state_parent) {
                let _ = ensure_trusted_owned_dir_0755(state_parent, euid, true);
            }
        }
        let _ = ensure_trusted_owned_dir_0755(state_dir, euid, true);
    }
    #[cfg(not(unix))]
    let _ = state_dir;

    if let Some(sidecar_root) = store_root.parent() {
        set_unix_dir_mode_if_non_symlink(sidecar_root, 0o755);
    }
    set_unix_dir_mode_if_non_symlink(store_root, 0o755);
    set_unix_dir_mode_if_non_symlink(releases_dir, 0o755);
    if let Some(rel_dir) = release_dir {
        set_unix_dir_mode_if_non_symlink(rel_dir, 0o755);
        let manifest = rel_dir.join(REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME);
        set_unix_file_mode_if_non_symlink(&manifest, 0o644);
    }
    for selector_name in ["current", "last-known-good"] {
        let sel_path = store_root.join(selector_name);
        set_unix_file_mode_if_non_symlink(&sel_path, 0o644);
    }
}

pub fn parse_and_validate_windows_manifest(json_bytes: &[u8]) -> Result<WindowsWorkerManifest, String> {
    let manifest: WindowsWorkerManifest = serde_json::from_slice(json_bytes)
        .map_err(|e| format!("windows_manifest_parse:{e}"))?;
    if manifest.manifest_version != 2 {
        return Err("windows_manifest_bad_version".to_string());
    }
    if !validate_version_token(&manifest.worker_version) {
        return Err("windows_manifest_bad_worker_version".to_string());
    }
    if manifest.protocol_version != REMOTE_DESKTOP_PROTOCOL_VERSION
        || manifest.ipc_version != REMOTE_DESKTOP_WORKER_IPC_VERSION
        || manifest.os != "win32"
        || manifest.arch != "x64"
        || manifest.file_name != REMOTE_DESKTOP_WIN_WORKER_FILENAME
        || manifest.size == 0
        || !is_valid_sha256_lower(&manifest.sha256)
        || !is_valid_sha256_lower(&manifest.authenticode_signer_sha256)
        || manifest.libwebrtc_revision != LIBWEBRTC_REVISION
        || manifest.toolchain.depot_tools != DEPOT_TOOLS_REVISION
        || manifest.virtual_display.archive_file_name != REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME
        || manifest.virtual_display.package_manifest_file_name
            != REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME
        || manifest.virtual_display.size == 0
        || !is_valid_sha256_lower(&manifest.virtual_display.sha256)
    {
        return Err("windows_manifest_field_mismatch".to_string());
    }
    if let Some(pin) = compiled_windows_signer_pin() {
        if !manifest.authenticode_signer_sha256.eq_ignore_ascii_case(pin) {
            return Err("windows_manifest_signer_pin_mismatch".to_string());
        }
    }
    Ok(manifest)
}

pub fn parse_and_validate_linux_manifest(json_bytes: &[u8]) -> Result<LinuxWorkerManifest, String> {
    let manifest: LinuxWorkerManifest = serde_json::from_slice(json_bytes)
        .map_err(|e| format!("linux_manifest_parse:{e}"))?;
    if manifest.schema_version != 1
        || manifest.artifact.file_name != REMOTE_DESKTOP_LINUX_WORKER_FILENAME
        || manifest.artifact.os != "linux"
        || manifest.artifact.arch != "x64"
        || manifest.artifact.size == 0
        || !is_valid_sha256_lower(&manifest.artifact.sha256)
        || !validate_version_token(&manifest.build.version)
        || manifest.build.source.is_empty()
    {
        return Err("linux_manifest_invalid".to_string());
    }
    Ok(manifest)
}

pub trait WindowsAuthenticodeVerifier: Send + Sync {
    fn verify(&self, path: &Path, expected_signer_sha256: &str) -> Result<(), String>;

    fn verify_with_resource(
        &self,
        path: &Path,
        expected_signer_sha256: &str,
        resource: Option<StagingDirGuard>,
    ) -> Result<(), String> {
        let _resource = resource;
        self.verify(path, expected_signer_sha256)
    }
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_AUTHENTICODE_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(any(target_os = "windows", test))]
const WINDOWS_AUTHENTICODE_MAX_OUTPUT_BYTES: usize = 64 * 1024;

#[cfg(any(target_os = "windows", test))]
fn run_windows_authenticode_ps_with_program(
    program: &std::ffi::OsStr,
    path: &Path,
    expected_signer_sha256: &str,
    timeout: Duration,
    cancel: &WorkerInstallCancelContext,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("authenticode_cancelled_or_timed_out".to_string());
    }
    let ps_cmd = crate::upgrade::windows_authenticode_trust_ps_script(path, expected_signer_sha256);
    let out = run_bounded_command_with_timeout_cancellable(
        program,
        &[
            std::ffi::OsStr::new("-NoProfile"),
            std::ffi::OsStr::new("-NonInteractive"),
            std::ffi::OsStr::new("-Command"),
            std::ffi::OsStr::new(&ps_cmd),
        ],
        None,
        timeout,
        WINDOWS_AUTHENTICODE_MAX_OUTPUT_BYTES,
        Some(cancel),
    )
    .map_err(|e| match e {
        BoundedCommandError::Timeout
        | BoundedCommandError::Cancelled
        | BoundedCommandError::TerminationUnconfirmed => "authenticode_timeout".to_string(),
        BoundedCommandError::OutputExceeded => "authenticode_output_exceeded".to_string(),
        BoundedCommandError::Spawn(err) | BoundedCommandError::Wait(err) => {
            format!("authenticode_exec:{err}")
        }
    })?;
    if !out.status.success() {
        return Err("authenticode_signature_invalid".to_string());
    }
    crate::upgrade::validate_windows_authenticode_output(&out.stdout, expected_signer_sha256)
}

#[cfg(test)]
fn verify_windows_authenticode_with_program(
    program: &std::ffi::OsStr,
    path: &Path,
    expected_signer_sha256: &str,
    timeout: Duration,
    cancel: &WorkerInstallCancelContext,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("authenticode_cancelled_or_timed_out".to_string());
    }
    let bytes = fs::read(path).map_err(|e| format!("win_read:{e}"))?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "exe" || ext == "dll" {
        verify_windows_pe_has_pkcs_signature(&bytes)?;
    }
    run_windows_authenticode_ps_with_program(
        program,
        path,
        expected_signer_sha256,
        timeout,
        cancel,
    )
}

struct BoundedWindowsAuthenticodeVerifier {
    cancel: WorkerInstallCancelContext,
}

impl BoundedWindowsAuthenticodeVerifier {
    #[cfg(any(target_os = "windows", test))]
    fn verify_bounded_with<N, F>(
        &self,
        path: &Path,
        expected_signer_sha256: &str,
        compiled_pin: Option<&str>,
        resource: Option<StagingDirGuard>,
        native_probe: N,
        ps_anchor_fallback: F,
    ) -> Result<(), String>
    where
        N: FnOnce(&Path, &str) -> crate::upgrade::NativeWvtOutcome + Send + 'static,
        F: FnOnce(&WorkerInstallCancelContext) -> Result<(), String>,
    {
        self.verify_bounded_with_cap_and_limiter(
            path,
            expected_signer_sha256,
            compiled_pin,
            WINDOWS_AUTHENTICODE_TIMEOUT,
            NativeVerifyLimiter::global(),
            resource,
            native_probe,
            ps_anchor_fallback,
        )
    }

    #[cfg(any(target_os = "windows", test))]
    #[allow(clippy::too_many_arguments)]
    fn verify_bounded_with_cap_and_limiter<N, F>(
        &self,
        path: &Path,
        expected_signer_sha256: &str,
        compiled_pin: Option<&str>,
        cap: Duration,
        limiter: &std::sync::Arc<NativeVerifyLimiter>,
        resource: Option<StagingDirGuard>,
        native_probe: N,
        ps_anchor_fallback: F,
    ) -> Result<(), String>
    where
        N: FnOnce(&Path, &str) -> crate::upgrade::NativeWvtOutcome + Send + 'static,
        F: FnOnce(&WorkerInstallCancelContext) -> Result<(), String>,
    {
        let bounded_cancel = self.cancel.with_capped_deadline(cap);
        if bounded_cancel.is_cancelled() {
            return Err("authenticode_timeout".to_string());
        }
        let bytes = fs::read(path).map_err(|e| format!("win_read:{e}"))?;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext == "exe" || ext == "dll" {
            verify_windows_pe_has_pkcs_signature(&bytes)?;
        }
        if bounded_cancel.is_cancelled() {
            return Err("authenticode_timeout".to_string());
        }
        let p = path.to_path_buf();
        let sha = expected_signer_sha256.to_string();
        let native_outcome = run_bounded_native_verify_with_limiter_and_ctx(
            limiter,
            &bounded_cancel,
            "authenticode_timeout",
            resource,
            move || Ok(native_probe(&p, &sha)),
        )?;
        // Re-check local capped deadline/cancellation AFTER native probe returns so a late
        // UntrustedRoot or Verified never triggers PowerShell fallback or commit.
        if bounded_cancel.is_cancelled() {
            return Err("authenticode_timeout".to_string());
        }
        let res = crate::upgrade::verify_windows_authenticode_with_native_and_fallback(
            expected_signer_sha256,
            compiled_pin,
            move || native_outcome,
            || ps_anchor_fallback(&bounded_cancel),
        );
        if bounded_cancel.is_cancelled() {
            return Err("authenticode_timeout".to_string());
        }
        res
    }
}

impl WindowsAuthenticodeVerifier for BoundedWindowsAuthenticodeVerifier {
    fn verify(&self, path: &Path, expected_signer_sha256: &str) -> Result<(), String> {
        self.verify_with_resource(path, expected_signer_sha256, None)
    }

    fn verify_with_resource(
        &self,
        path: &Path,
        expected_signer_sha256: &str,
        resource: Option<StagingDirGuard>,
    ) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            let p = path.to_path_buf();
            let sha = expected_signer_sha256.to_string();
            self.verify_bounded_with(
                path,
                expected_signer_sha256,
                compiled_windows_signer_pin(),
                resource,
                |probe_path, probe_sha| {
                    crate::upgrade::verify_windows_authenticode_native(probe_path, probe_sha)
                },
                move |cancel| {
                    run_windows_authenticode_ps_with_program(
                        std::ffi::OsStr::new("powershell.exe"),
                        &p,
                        &sha,
                        WINDOWS_AUTHENTICODE_TIMEOUT,
                        cancel,
                    )
                },
            )
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (&self.cancel, path, expected_signer_sha256, resource);
            Err("windows_authenticode_verification_requires_windows_host".to_string())
        }
    }
}

pub struct RealWindowsAuthenticodeVerifier;

impl WindowsAuthenticodeVerifier for RealWindowsAuthenticodeVerifier {
    fn verify(&self, path: &Path, expected_signer_sha256: &str) -> Result<(), String> {
        let bytes = fs::read(path).map_err(|e| format!("win_read:{e}"))?;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext == "exe" || ext == "dll" {
            verify_windows_pe_has_pkcs_signature(&bytes)?;
        }
        verify_windows_authenticode_trust(path, expected_signer_sha256)
    }
}

pub fn validate_windows_worker_dir(
    worker_dir: &Path,
    verifier: &dyn WindowsAuthenticodeVerifier,
) -> Result<WindowsWorkerManifest, String> {
    validate_windows_worker_dir_with_resource(worker_dir, verifier, None)
}

fn validate_windows_worker_dir_with_resource(
    worker_dir: &Path,
    verifier: &dyn WindowsAuthenticodeVerifier,
    resource: Option<&StagingDirGuard>,
) -> Result<WindowsWorkerManifest, String> {
    if is_symlink_path(worker_dir) {
        return Err("windows_worker_dir_symlink_refused".to_string());
    }
    let exe_path = worker_dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME);
    let manifest_path = worker_dir.join(format!(
        "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    ));
    let vd_zip_path = worker_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME);
    let vd_dir = worker_dir.join("virtual-display");
    let vd_manifest_path = vd_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME);

    for p in [&exe_path, &manifest_path, &vd_zip_path, &vd_dir, &vd_manifest_path] {
        if is_symlink_path(p) {
            return Err("windows_worker_symlink_refused".to_string());
        }
    }

    let manifest_entry_name =
        format!("{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}");
    let expected_platform_entries: HashSet<&str> = [
        REMOTE_DESKTOP_WIN_WORKER_FILENAME,
        manifest_entry_name.as_str(),
        REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
        "virtual-display",
    ]
    .into_iter()
    .collect();
    let entries = fs::read_dir(worker_dir).map_err(|e| format!("win_readdir:{e}"))?;
    let mut seen_platform = HashSet::new();
    for entry in entries {
        let entry = entry.map_err(|e| format!("win_readdir_entry:{e}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !expected_platform_entries.contains(name.as_str()) {
            return Err(format!("windows_worker_unexpected_entry:{name}"));
        }
        seen_platform.insert(name);
    }
    if seen_platform.len() != expected_platform_entries.len() {
        return Err("windows_worker_missing_entries".to_string());
    }

    let manifest_bytes = fs::read(&manifest_path).map_err(|e| format!("win_manifest_read:{e}"))?;
    let manifest = parse_and_validate_windows_manifest(&manifest_bytes)?;
    let exe_bytes = fs::read(&exe_path).map_err(|e| format!("win_exe_read:{e}"))?;
    if exe_bytes.len() != manifest.size || sha256_hex(&exe_bytes) != manifest.sha256 {
        return Err("windows_worker_sha256_mismatch".to_string());
    }
    verifier.verify_with_resource(
        &exe_path,
        &manifest.authenticode_signer_sha256,
        resource.cloned(),
    )?;

    let vd_zip_bytes = fs::read(&vd_zip_path).map_err(|e| format!("win_vd_zip_read:{e}"))?;
    if vd_zip_bytes.len() != manifest.virtual_display.size
        || sha256_hex(&vd_zip_bytes) != manifest.virtual_display.sha256
    {
        return Err("windows_vd_zip_mismatch".to_string());
    }

    let vd_manifest_bytes =
        fs::read(&vd_manifest_path).map_err(|e| format!("win_vd_manifest_read:{e}"))?;
    let vd_manifest: WindowsVirtualDisplayPackageManifest = serde_json::from_slice(&vd_manifest_bytes)
        .map_err(|e| format!("win_vd_manifest_parse:{e}"))?;
    if vd_manifest.manifest_version != 1
        || vd_manifest.hardware_id != "ImcodesVirtualDisplay"
        || vd_manifest.dll_signer_sha256 != manifest.authenticode_signer_sha256
        || vd_manifest.catalog_signer_sha256 != manifest.authenticode_signer_sha256
        || vd_manifest.files.len() != REMOTE_DESKTOP_VIRTUAL_DISPLAY_FILES.len()
    {
        return Err("windows_vd_manifest_mismatch".to_string());
    }
    let expected_names: HashSet<&str> = REMOTE_DESKTOP_VIRTUAL_DISPLAY_FILES.iter().copied().collect();
    let mut seen_names = HashSet::new();
    for entry in &vd_manifest.files {
        if !expected_names.contains(entry.name.as_str()) || !seen_names.insert(entry.name.as_str())
        {
            return Err("windows_vd_unexpected_file".to_string());
        }
        let fp = vd_dir.join(&entry.name);
        if is_symlink_path(&fp) {
            return Err("windows_vd_file_symlink_refused".to_string());
        }
        let fbytes = fs::read(&fp).map_err(|e| format!("win_vd_file_read:{e}"))?;
        if fbytes.len() != entry.size || sha256_hex(&fbytes) != entry.sha256 {
            return Err(format!("windows_vd_file_sha256_mismatch:{}", entry.name));
        }
    }
    verifier.verify_with_resource(
        &vd_dir.join("imcodes-virtual-display.dll"),
        &manifest.authenticode_signer_sha256,
        resource.cloned(),
    )?;
    verifier.verify_with_resource(
        &vd_dir.join("imcodes-virtual-display.cat"),
        &manifest.authenticode_signer_sha256,
        resource.cloned(),
    )?;
    Ok(manifest)
}

pub fn build_rd_artifact_url(
    server_url: &str,
    server_id: &str,
    os: &str,
    arch: &str,
    asset: &str,
) -> Result<String, String> {
    let origin = normalize_server_origin(server_url)?;
    let mut parsed = url::Url::parse(&origin).map_err(|e| format!("invalid_url:{e}"))?;
    parsed.set_path("/api/enroll/v2/node-artifact");
    parsed
        .query_pairs_mut()
        .clear()
        .append_pair("serverId", server_id)
        .append_pair("os", os)
        .append_pair("arch", arch)
        .append_pair("abiProfile", ABI_PROFILE_EDGE)
        .append_pair("asset", asset);
    Ok(parsed.to_string())
}

#[derive(Debug, Clone)]
pub struct DownloadedRdArtifact {
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub version: Option<String>,
}

enum RdRedirectFetchOutcome {
    Success(Vec<u8>),
    ExternalFallback(String),
    Fatal(String),
}

enum RdArtifactAttemptOutcome {
    Success(DownloadedRdArtifact),
    ExternalFallback(String),
    Fatal(String),
}

fn verify_rd_artifact_bytes(
    bytes: &[u8],
    expected_size: Option<usize>,
    expected_sha: &str,
) -> Result<String, String> {
    if let Some(sz) = expected_size {
        if sz != bytes.len() {
            return Err("verification_failed:size_mismatch".to_string());
        }
    }
    let actual_sha = sha256_hex(bytes);
    if actual_sha != expected_sha {
        return Err("verification_failed:sha256_mismatch".to_string());
    }
    Ok(actual_sha)
}

enum RdRedirectLocationError {
    Missing(String),
    Fatal(String),
}

fn resolve_rd_redirect_location(
    hdrs: &reqwest::header::HeaderMap,
    base_url: &url::Url,
    allow_insecure_http_for_test: bool,
) -> Result<url::Url, RdRedirectLocationError> {
    let mut all = hdrs.get_all(reqwest::header::LOCATION).iter();
    let Some(first) = all.next() else {
        return Err(RdRedirectLocationError::Missing(
            "download_failed:missing_redirect_location".to_string(),
        ));
    };
    if all.next().is_some() {
        return Err(RdRedirectLocationError::Fatal(
            "download_failed:invalid_redirect".to_string(),
        ));
    }
    let Ok(raw) = first.to_str() else {
        return Err(RdRedirectLocationError::Fatal(
            "download_failed:invalid_redirect".to_string(),
        ));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(RdRedirectLocationError::Fatal(
            "download_failed:invalid_redirect".to_string(),
        ));
    }
    let Ok(parsed) = base_url.join(trimmed) else {
        return Err(RdRedirectLocationError::Fatal(
            "download_failed:invalid_redirect".to_string(),
        ));
    };
    let scheme_ok = parsed.scheme() == "https"
        || (allow_insecure_http_for_test && parsed.scheme() == "http");
    if !scheme_ok {
        return Err(RdRedirectLocationError::Fatal(
            "verification_failed:insecure_redirect".to_string(),
        ));
    }
    Ok(parsed)
}

async fn fetch_rd_external_redirect_target(
    client: &reqwest::Client,
    mut current_url: url::Url,
    expected_size: Option<usize>,
    expected_sha: &str,
    allow_insecure_http_for_test: bool,
) -> RdRedirectFetchOutcome {
    for hop in 0..MAX_EXTERNAL_REDIRECTS {
        // Send redirected CDN requests strictly without origin auth or server headers.
        let redir_resp = match client.get(current_url.as_str()).send().await {
            Ok(resp) => resp,
            Err(e) => {
                return RdRedirectFetchOutcome::ExternalFallback(format!(
                    "download_failed:redirect:{e}"
                ));
            }
        };

        let status = redir_resp.status();
        if status.is_redirection() {
            // Always validate Location security/syntax before hop-limit fallback so an
            // invalid/insecure target on the final hop still fails closed immediately.
            let next_url = match resolve_rd_redirect_location(
                redir_resp.headers(),
                &current_url,
                allow_insecure_http_for_test,
            ) {
                Ok(u) => u,
                Err(RdRedirectLocationError::Fatal(err)) => {
                    return RdRedirectFetchOutcome::Fatal(err);
                }
                Err(RdRedirectLocationError::Missing(err)) => {
                    return RdRedirectFetchOutcome::ExternalFallback(err);
                }
            };
            if hop + 1 >= MAX_EXTERNAL_REDIRECTS {
                return RdRedirectFetchOutcome::ExternalFallback(
                    "download_failed:too_many_redirects".to_string(),
                );
            }
            current_url = next_url;
            continue;
        }

        if !status.is_success() {
            return RdRedirectFetchOutcome::ExternalFallback(format!(
                "download_failed:redirect_http_{}",
                status.as_u16()
            ));
        }

        let bytes = match redir_resp.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                return RdRedirectFetchOutcome::ExternalFallback(format!(
                    "download_failed:redirect_read:{e}"
                ));
            }
        };
        if let Err(err) = verify_rd_artifact_bytes(&bytes, expected_size, expected_sha) {
            return RdRedirectFetchOutcome::ExternalFallback(err);
        }
        return RdRedirectFetchOutcome::Success(bytes);
    }

    RdRedirectFetchOutcome::ExternalFallback("download_failed:too_many_redirects".to_string())
}

async fn download_rd_artifact_attempt(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    url: &str,
    expected_file_name: Option<&str>,
    allow_external_redirect: bool,
    allow_insecure_http_for_test: bool,
) -> RdArtifactAttemptOutcome {
    let mut req = client
        .get(url)
        .bearer_auth(&cred.token)
        .header(
            "x-imcodes-remote-desktop-protocol-version",
            REMOTE_DESKTOP_PROTOCOL_VERSION.to_string(),
        )
        .header("x-imcodes-node-runtime-arch", runtime_arch());
    if allow_external_redirect {
        req = req.header(EXTERNAL_REDIRECT_HEADER, EXTERNAL_REDIRECT_OPT_IN);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => return RdArtifactAttemptOutcome::Fatal(format!("download_failed:{e}")),
    };

    let status = resp.status();
    if status.as_u16() == 404 || status.as_u16() == 503 {
        return RdArtifactAttemptOutcome::Fatal(format!("not_available:http_{}", status.as_u16()));
    }
    if !status.is_success() && !status.is_redirection() {
        return RdArtifactAttemptOutcome::Fatal(format!("download_failed:http_{}", status.as_u16()));
    }

    let hdrs = resp.headers().clone();
    if let Some(abi) = hdrs
        .get("x-imcodes-node-artifact-abi-profile")
        .and_then(|v| v.to_str().ok())
    {
        if abi.trim() != ABI_PROFILE_EDGE {
            return RdArtifactAttemptOutcome::Fatal(format!(
                "verification_failed:abi_profile:{abi}"
            ));
        }
    }
    let Some(expected_sha) = hdrs
        .get("x-imcodes-node-artifact-sha256")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| is_valid_sha256_lower(s))
    else {
        return RdArtifactAttemptOutcome::Fatal(
            "verification_failed:missing_sha256_header".to_string(),
        );
    };
    let expected_size = hdrs
        .get("x-imcodes-node-artifact-size-bytes")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok());
    if let Some(exp_name) = expected_file_name {
        if let Some(hdr_name) = hdrs
            .get("x-imcodes-node-artifact-filename")
            .and_then(|v| v.to_str().ok())
        {
            let base = Path::new(hdr_name.trim())
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if base != exp_name {
                return RdArtifactAttemptOutcome::Fatal(format!(
                    "verification_failed:filename_mismatch:{base}"
                ));
            }
        }
    }
    let version = hdrs
        .get("x-imcodes-node-artifact-version")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if status.is_redirection() {
        let Ok(base_url) = url::Url::parse(url) else {
            return RdArtifactAttemptOutcome::Fatal("download_failed:invalid_redirect".to_string());
        };
        let initial_url =
            match resolve_rd_redirect_location(&hdrs, &base_url, allow_insecure_http_for_test) {
                Ok(u) => u,
                Err(RdRedirectLocationError::Fatal(err)) => {
                    return RdArtifactAttemptOutcome::Fatal(err);
                }
                Err(RdRedirectLocationError::Missing(err)) => {
                    return RdArtifactAttemptOutcome::ExternalFallback(err);
                }
            };
        match fetch_rd_external_redirect_target(
            client,
            initial_url,
            expected_size,
            &expected_sha,
            allow_insecure_http_for_test,
        )
        .await
        {
            RdRedirectFetchOutcome::Success(bytes) => {
                return RdArtifactAttemptOutcome::Success(DownloadedRdArtifact {
                    bytes,
                    sha256: expected_sha,
                    version,
                });
            }
            RdRedirectFetchOutcome::ExternalFallback(err) => {
                return RdArtifactAttemptOutcome::ExternalFallback(err);
            }
            RdRedirectFetchOutcome::Fatal(err) => return RdArtifactAttemptOutcome::Fatal(err),
        }
    }

    let bytes = match resp.bytes().await {
        Ok(b) => b.to_vec(),
        Err(e) => return RdArtifactAttemptOutcome::Fatal(format!("download_failed:read:{e}")),
    };
    let actual_sha = match verify_rd_artifact_bytes(&bytes, expected_size, &expected_sha) {
        Ok(sha) => sha,
        Err(err) => return RdArtifactAttemptOutcome::Fatal(err),
    };

    RdArtifactAttemptOutcome::Success(DownloadedRdArtifact {
        bytes,
        sha256: actual_sha,
        version,
    })
}

pub(crate) async fn download_rd_artifact_with_options(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    os: &str,
    arch: &str,
    asset: &str,
    expected_file_name: Option<&str>,
    allow_insecure_http_for_test: bool,
) -> Result<DownloadedRdArtifact, String> {
    let url = build_rd_artifact_url(&cred.server_url, &cred.server_id, os, arch, asset)?;
    match download_rd_artifact_attempt(
        client,
        cred,
        &url,
        expected_file_name,
        true,
        allow_insecure_http_for_test,
    )
    .await
    {
        RdArtifactAttemptOutcome::Success(ok) => Ok(ok),
        RdArtifactAttemptOutcome::Fatal(err) => Err(err),
        RdArtifactAttemptOutcome::ExternalFallback(ext_err) => {
            eprintln!(
                "imcodes-edge: external remote desktop artifact fetch failed ({ext_err}); falling back to direct origin stream"
            );
            match download_rd_artifact_attempt(
                client,
                cred,
                &url,
                expected_file_name,
                false,
                allow_insecure_http_for_test,
            )
            .await
            {
                RdArtifactAttemptOutcome::Success(ok) => Ok(ok),
                RdArtifactAttemptOutcome::ExternalFallback(err)
                | RdArtifactAttemptOutcome::Fatal(err) => Err(err),
            }
        }
    }
}

pub async fn download_rd_artifact(
    client: &reqwest::Client,
    cred: &ControlledNodeCredential,
    os: &str,
    arch: &str,
    asset: &str,
    expected_file_name: Option<&str>,
) -> Result<DownloadedRdArtifact, String> {
    download_rd_artifact_with_options(client, cred, os, arch, asset, expected_file_name, false).await
}

pub struct InstalledWorkerState {
    pub executable_path: Option<PathBuf>,
    pub installed_version: Option<String>,
    #[allow(dead_code)]
    pub artifact_sha256: Option<String>,
    pub capabilities: Vec<String>,
    pub installable: bool,
}

pub fn is_valid_macos_release_name(name: &str) -> bool {
    name.strip_prefix("sha256-")
        .is_some_and(is_valid_sha256_lower)
}

pub fn verify_installed_macos_release_dir(
    release_dir: &Path,
    expected_arch: &str,
    verifier: &dyn MacosCodeSignVerifier,
) -> Result<MacosWorkerManifest, String> {
    if is_symlink_path(release_dir) || !release_dir.is_dir() {
        return Err("macos_release_dir_invalid".to_string());
    }
    let m_path = release_dir.join(REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME);
    if is_symlink_path(&m_path) {
        return Err("macos_manifest_symlink_refused".to_string());
    }
    let m_bytes = fs::read(&m_path).map_err(|e| format!("macos_manifest_read:{e}"))?;
    let manifest = parse_and_validate_macos_manifest(&m_bytes, Some(expected_arch))?;

    let checks = [
        (
            &manifest.components.worker,
            &manifest.code_signature.bundles.worker,
        ),
        (
            &manifest.components.launch_agent,
            &manifest.code_signature.bundles.launch_agent,
        ),
        (
            &manifest.components.disclosure,
            &manifest.code_signature.bundles.disclosure,
        ),
        (
            &manifest.components.virtual_display_helper,
            &manifest.code_signature.bundles.virtual_display_helper,
        ),
    ];

    for (comp, ident) in checks {
        let comp_path = release_dir.join(&comp.file_name);
        if is_symlink_path(&comp_path) {
            return Err(format!("macos_component_symlink_refused:{}", comp.file_name));
        }
        let meta = fs::symlink_metadata(&comp_path)
            .map_err(|e| format!("macos_component_stat:{}:{e}", comp.file_name))?;
        if !meta.is_file() {
            return Err(format!("macos_component_not_file:{}", comp.file_name));
        }
        let bytes = fs::read(&comp_path)
            .map_err(|e| format!("macos_component_read:{}:{e}", comp.file_name))?;
        if bytes.len() != comp.size || sha256_hex(&bytes) != comp.sha256 {
            return Err(format!("macos_component_sha256_mismatch:{}", comp.file_name));
        }
        verifier.verify_component(
            &comp_path,
            &manifest.code_signature.team_id,
            &ident.designated_requirement,
        )?;
    }

    Ok(manifest)
}

pub const LEGACY_LINUX_WORKER_DIR: &str = "/var/lib/imcodes-node/remote-desktop-worker/linux-x64";
#[cfg(any(target_os = "linux", all(unix, test)))]
const LINUX_LIB_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(any(target_os = "linux", all(unix, test)))]
const LINUX_LIB_PROBE_MAX_OUTPUT_BYTES: usize = 256 * 1024;

pub trait LinuxSharedLibVerifier: Send + Sync {
    fn verify(&self, bin_path: &Path) -> Result<(), String>;
}

pub struct RealLinuxSharedLibVerifier;

#[derive(Clone, Copy)]
enum PipeCaptureLimit {
    StrictMax(usize),
    RollingTail(usize),
}

fn read_bounded_pipe<R: std::io::Read>(mut reader: R, max_bytes: usize) -> (Vec<u8>, bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    while buf.len() < max_bytes {
        let to_read = (max_bytes - buf.len()).min(chunk.len());
        match reader.read(&mut chunk[..to_read]) {
            Ok(0) => return (buf, false),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return (buf, false),
        }
    }
    let mut extra = [0u8; 64];
    let truncated = matches!(reader.read(&mut extra), Ok(n) if n > 0);
    (buf, truncated)
}

fn read_rolling_tail_pipe<R: std::io::Read>(mut reader: R, max_tail_bytes: usize) -> Vec<u8> {
    if max_tail_bytes == 0 {
        let mut sink = [0u8; 4096];
        while matches!(reader.read(&mut sink), Ok(n) if n > 0) {}
        return Vec::new();
    }
    let compact_threshold = max_tail_bytes.saturating_mul(2).max(4096);
    let mut buf = Vec::with_capacity(compact_threshold.min(64 * 1024));
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if n >= max_tail_bytes {
                    buf.clear();
                    buf.extend_from_slice(&chunk[n - max_tail_bytes..n]);
                } else {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() > compact_threshold {
                        let keep_from = buf.len() - max_tail_bytes;
                        buf.drain(..keep_from);
                    }
                }
            }
        }
    }
    if buf.len() > max_tail_bytes {
        let keep_from = buf.len() - max_tail_bytes;
        buf.drain(..keep_from);
    }
    buf
}

fn read_pipe_with_limit<R: std::io::Read>(reader: R, limit: PipeCaptureLimit) -> (Vec<u8>, bool) {
    match limit {
        PipeCaptureLimit::StrictMax(max_bytes) => read_bounded_pipe(reader, max_bytes),
        PipeCaptureLimit::RollingTail(max_tail_bytes) => {
            (read_rolling_tail_pipe(reader, max_tail_bytes), false)
        }
    }
}

#[cfg(unix)]
fn kill_probe_process_group_result(pid: u32) -> Result<(), i32> {
    let rc = unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
    if rc == 0 {
        return Ok(());
    }
    let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(1);
    if errno == libc::ESRCH {
        Ok(())
    } else {
        Err(errno)
    }
}

#[cfg(unix)]
fn is_process_group_alive(pid: u32) -> bool {
    let rc = unsafe { libc::kill(-(pid as libc::pid_t), 0) };
    if rc == 0 {
        return true;
    }
    let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(1);
    errno != libc::ESRCH
}

const KILL_CONFIRM_GRACE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminateDisposition {
    Confirmed,
    Unconfirmed,
}

fn terminate_bounded_child_with<C, FKillPgid, FKillChild, FTryWait, FPgidAlive>(
    child: &mut C,
    poll_grace: Duration,
    mut kill_pgid: FKillPgid,
    mut kill_child: FKillChild,
    mut try_wait_child: FTryWait,
    mut pgid_alive: FPgidAlive,
) -> std::io::Result<TerminateDisposition>
where
    FKillPgid: FnMut() -> Result<(), i32>,
    FKillChild: FnMut(&mut C) -> std::io::Result<()>,
    FTryWait: FnMut(&mut C) -> std::io::Result<bool>,
    FPgidAlive: FnMut() -> bool,
{
    let pgid_res = kill_pgid();
    let child_kill_res = kill_child(child);

    if pgid_res.is_ok() || child_kill_res.is_ok() {
        let grace_deadline = std::time::Instant::now() + poll_grace;
        loop {
            if try_wait_child(child)? && !pgid_alive() {
                return Ok(TerminateDisposition::Confirmed);
            }
            if std::time::Instant::now() >= grace_deadline {
                return Ok(TerminateDisposition::Unconfirmed);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    // Privilege boundary (e.g., EPERM against an elevated sudo child from non-root):
    // confirm whether it already exited, otherwise return Unconfirmed boundedly without
    // hanging synchronously or pretending a killed child exited cleanly.
    if try_wait_child(child)? && !pgid_alive() {
        Ok(TerminateDisposition::Confirmed)
    } else {
        Ok(TerminateDisposition::Unconfirmed)
    }
}

fn terminate_bounded_child(
    child: &mut std::process::Child,
    pid: u32,
) -> std::io::Result<TerminateDisposition> {
    terminate_bounded_child_with(
        child,
        KILL_CONFIRM_GRACE,
        || {
            #[cfg(unix)]
            {
                kill_probe_process_group_result(pid)
            }
            #[cfg(not(unix))]
            {
                let _ = pid;
                Ok(())
            }
        },
        |c| c.kill(),
        |c| c.try_wait().map(|opt| opt.is_some()),
        || {
            #[cfg(unix)]
            {
                is_process_group_alive(pid)
            }
            #[cfg(not(unix))]
            {
                false
            }
        },
    )
}

#[cfg(unix)]
fn confirm_reaped_process_group_exit_with<FKillPgid, FPgidAlive>(
    poll_grace: Duration,
    kill_pgid: FKillPgid,
    pgid_alive: FPgidAlive,
) -> std::io::Result<TerminateDisposition>
where
    FKillPgid: FnMut() -> Result<(), i32>,
    FPgidAlive: FnMut() -> bool,
{
    let mut dummy = ();
    terminate_bounded_child_with(
        &mut dummy,
        poll_grace,
        kill_pgid,
        |_| Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)),
        |_| Ok(true),
        pgid_alive,
    )
}

#[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
pub(crate) struct BoundedCommandOutput {
    pub(crate) status: std::process::ExitStatus,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
}

#[cfg_attr(target_os = "windows", allow(dead_code))]
pub(crate) enum BoundedCommandError {
    Spawn(std::io::Error),
    Timeout,
    Cancelled,
    OutputExceeded,
    Wait(std::io::Error),
    TerminationUnconfirmed,
}

fn recv_bounded_pipe_until(
    rx: std::sync::mpsc::Receiver<(Vec<u8>, bool)>,
    deadline: std::time::Instant,
    cancel: Option<&WorkerInstallCancelContext>,
) -> Result<(Vec<u8>, bool), BoundedCommandError> {
    loop {
        if cancel.is_some_and(WorkerInstallCancelContext::is_cancelled) {
            return Err(BoundedCommandError::Cancelled);
        }
        let now = std::time::Instant::now();
        if now >= deadline {
            return Err(BoundedCommandError::Timeout);
        }
        let step = (deadline - now).min(std::time::Duration::from_millis(20));
        match rx.recv_timeout(step) {
            Ok(res) => return Ok(res),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(BoundedCommandError::Timeout);
            }
        }
    }
}

/// Runs a subprocess with a wall-clock deadline, bounded pipes, and optional external cancel/deadline context.
pub(crate) fn run_bounded_command_with_timeout_cancellable(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
    cancel: Option<&WorkerInstallCancelContext>,
) -> Result<BoundedCommandOutput, BoundedCommandError> {
    run_supervised_command_inner(
        program,
        args,
        env_pair,
        timeout,
        PipeCaptureLimit::StrictMax(max_output_bytes),
        cancel,
    )
}

/// Runs a subprocess with a wall-clock deadline, process-group cleanup, rolling-tail pipe capture,
/// and optional external cancel/deadline context.
pub(crate) fn run_tail_bounded_command_with_timeout_cancellable(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    max_tail_bytes: usize,
    cancel: Option<&WorkerInstallCancelContext>,
) -> Result<BoundedCommandOutput, BoundedCommandError> {
    run_supervised_command_inner(
        program,
        args,
        env_pair,
        timeout,
        PipeCaptureLimit::RollingTail(max_tail_bytes),
        cancel,
    )
}

fn map_terminate_result(
    child: &mut std::process::Child,
    pid: u32,
    confirmed_err: BoundedCommandError,
) -> BoundedCommandError {
    match terminate_bounded_child(child, pid) {
        Ok(TerminateDisposition::Confirmed) => confirmed_err,
        Ok(TerminateDisposition::Unconfirmed) => BoundedCommandError::TerminationUnconfirmed,
        Err(e) => BoundedCommandError::Wait(e),
    }
}

fn run_supervised_command_inner(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    capture_limit: PipeCaptureLimit,
    cancel: Option<&WorkerInstallCancelContext>,
) -> Result<BoundedCommandOutput, BoundedCommandError> {
    use std::process::{Command, Stdio};

    let effective_timeout = match cancel {
        Some(ctx) => match ctx.remaining_timeout(timeout) {
            Some(rem) => rem,
            None => return Err(BoundedCommandError::Cancelled),
        },
        None => timeout,
    };

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((k, v)) = env_pair {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                let _ = libc::setsid();
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(BoundedCommandError::Spawn)?;
    let pid = child.id();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (stdout_tx, stdout_rx) = std::sync::mpsc::sync_channel(1);
    let (stderr_tx, stderr_rx) = std::sync::mpsc::sync_channel(1);

    std::thread::spawn(move || {
        let res = match stdout_pipe {
            Some(r) => read_pipe_with_limit(r, capture_limit),
            None => (Vec::new(), false),
        };
        let _ = stdout_tx.send(res);
    });
    std::thread::spawn(move || {
        let res = match stderr_pipe {
            Some(r) => read_pipe_with_limit(r, capture_limit),
            None => (Vec::new(), false),
        };
        let _ = stderr_tx.send(res);
    });

    let deadline = std::time::Instant::now() + effective_timeout;
    let status = loop {
        if cancel.is_some_and(WorkerInstallCancelContext::is_cancelled) {
            return Err(map_terminate_result(
                &mut child,
                pid,
                BoundedCommandError::Cancelled,
            ));
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    return Err(map_terminate_result(
                        &mut child,
                        pid,
                        BoundedCommandError::Timeout,
                    ));
                }
                std::thread::sleep((deadline - now).min(std::time::Duration::from_millis(10)));
            }
            Err(e) => {
                let _ = terminate_bounded_child(&mut child, pid);
                return Err(BoundedCommandError::Wait(e));
            }
        }
    };

    let (stdout, stdout_truncated) = match recv_bounded_pipe_until(stdout_rx, deadline, cancel) {
        Ok(res) => res,
        Err(err) => {
            return Err(map_terminate_result(&mut child, pid, err));
        }
    };
    let (stderr, stderr_truncated) = match recv_bounded_pipe_until(stderr_rx, deadline, cancel) {
        Ok(res) => res,
        Err(err) => {
            return Err(map_terminate_result(&mut child, pid, err));
        }
    };
    #[cfg(unix)]
    match confirm_reaped_process_group_exit_with(
        KILL_CONFIRM_GRACE,
        || kill_probe_process_group_result(pid),
        || is_process_group_alive(pid),
    ) {
        Ok(TerminateDisposition::Confirmed) => {}
        Ok(TerminateDisposition::Unconfirmed) => {
            return Err(BoundedCommandError::TerminationUnconfirmed);
        }
        Err(e) => {
            return Err(BoundedCommandError::Wait(e));
        }
    }

    if stdout_truncated || stderr_truncated {
        return Err(BoundedCommandError::OutputExceeded);
    }
    Ok(BoundedCommandOutput {
        status,
        stdout,
        stderr,
    })
}

/// Runs a subprocess with a wall-clock deadline and bounded stdout/stderr pipes.
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub(crate) fn run_bounded_command_with_timeout(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
) -> Result<BoundedCommandOutput, BoundedCommandError> {
    run_bounded_command_with_timeout_cancellable(
        program,
        args,
        env_pair,
        timeout,
        max_output_bytes,
        None,
    )
}

#[cfg(unix)]
fn run_bounded_lib_probe_with_timeout_cancellable(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
    cancel: Option<&WorkerInstallCancelContext>,
) -> Result<bool, String> {
    let out = run_bounded_command_with_timeout_cancellable(
        program,
        args,
        env_pair,
        timeout,
        max_output_bytes,
        cancel,
    )
    .map_err(|e| match e {
        BoundedCommandError::Spawn(err) => format!("lib_probe_spawn:{}:{err}", err.kind() as i32),
        BoundedCommandError::Timeout
        | BoundedCommandError::Cancelled
        | BoundedCommandError::TerminationUnconfirmed => "lib_probe_timeout".to_string(),
        BoundedCommandError::OutputExceeded => "lib_probe_output_exceeded".to_string(),
        BoundedCommandError::Wait(err) => format!("lib_probe_wait:{err}"),
    })?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stdout.contains("not found")
        || stderr.contains("not found")
        || stdout.contains("No such file")
        || stderr.contains("No such file")
    {
        return Ok(false);
    }
    if !out.status.success() {
        return Err(format!("lib_probe_exit:{}", out.status.code().unwrap_or(-1)));
    }
    Ok(true)
}

#[cfg(unix)]
fn run_bounded_lib_probe_with_timeout(
    program: &std::ffi::OsStr,
    args: &[&std::ffi::OsStr],
    env_pair: Option<(&str, &str)>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
) -> Result<bool, String> {
    run_bounded_lib_probe_with_timeout_cancellable(
        program,
        args,
        env_pair,
        timeout,
        max_output_bytes,
        None,
    )
}

#[cfg(any(target_os = "linux", all(unix, test)))]
fn verify_linux_shared_libs_with_program(
    ldd_program: &std::ffi::OsStr,
    bin_path: &Path,
    timeout: std::time::Duration,
    cancel: &WorkerInstallCancelContext,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("linux_worker_ldd_failed:lib_probe_timeout".to_string());
    }
    // Prefer `ldd` (never executes worker main()); only fall back to
    // LD_TRACE_LOADED_OBJECTS=1 when `ldd` itself is unavailable.
    match run_bounded_lib_probe_with_timeout_cancellable(
        ldd_program,
        &[bin_path.as_os_str()],
        None,
        timeout,
        LINUX_LIB_PROBE_MAX_OUTPUT_BYTES,
        Some(cancel),
    ) {
        Ok(true) => Ok(()),
        Ok(false) => Err("linux_worker_missing_shared_libs".to_string()),
        Err(e) if e.starts_with("lib_probe_spawn:") => {
            if cancel.is_cancelled() {
                return Err("linux_worker_ldd_failed:lib_probe_timeout".to_string());
            }
            match run_bounded_lib_probe_with_timeout_cancellable(
                bin_path.as_os_str(),
                &[],
                Some(("LD_TRACE_LOADED_OBJECTS", "1")),
                timeout,
                LINUX_LIB_PROBE_MAX_OUTPUT_BYTES,
                Some(cancel),
            ) {
                Ok(true) => Ok(()),
                Ok(false) => Err("linux_worker_missing_shared_libs".to_string()),
                Err(fallback_err) => Err(format!("linux_worker_ldd_failed:{fallback_err}")),
            }
        }
        Err(e) => Err(format!("linux_worker_ldd_failed:{e}")),
    }
}

struct BoundedLinuxSharedLibVerifier {
    cancel: WorkerInstallCancelContext,
}

impl LinuxSharedLibVerifier for BoundedLinuxSharedLibVerifier {
    fn verify(&self, bin_path: &Path) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            verify_linux_shared_libs_with_program(
                std::ffi::OsStr::new("ldd"),
                bin_path,
                LINUX_LIB_PROBE_TIMEOUT,
                &self.cancel,
            )
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (&self.cancel, bin_path);
            Err("linux_ldd_unsupported_os".to_string())
        }
    }
}

impl LinuxSharedLibVerifier for RealLinuxSharedLibVerifier {
    fn verify(&self, bin_path: &Path) -> Result<(), String> {
        BoundedLinuxSharedLibVerifier {
            cancel: WorkerInstallCancelContext::never(),
        }
        .verify(bin_path)
    }
}

pub fn verify_linux_worker_dir_with(
    worker_dir: &Path,
    expected_arch: &str,
    lib_verifier: &dyn LinuxSharedLibVerifier,
) -> Result<LinuxWorkerManifest, String> {
    if is_symlink_path(worker_dir) || !worker_dir.is_dir() {
        return Err("linux_worker_dir_invalid".to_string());
    }
    let bin = worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
    let m_path = worker_dir.join(format!(
        "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    ));
    if is_symlink_path(&bin) || is_symlink_path(&m_path) {
        return Err("linux_worker_symlink_refused".to_string());
    }
    let m_bytes = fs::read(&m_path).map_err(|e| format!("linux_manifest_read:{e}"))?;
    let manifest = parse_and_validate_linux_manifest(&m_bytes)?;
    if manifest.artifact.arch != expected_arch {
        return Err("linux_manifest_arch_mismatch".to_string());
    }
    let meta = fs::symlink_metadata(&bin).map_err(|e| format!("linux_bin_stat:{e}"))?;
    if !meta.is_file() {
        return Err("linux_bin_not_file".to_string());
    }
    let bytes = fs::read(&bin).map_err(|e| format!("linux_bin_read:{e}"))?;
    if bytes.len() != manifest.artifact.size || sha256_hex(&bytes) != manifest.artifact.sha256 {
        return Err("linux_worker_sha256_mismatch".to_string());
    }
    lib_verifier.verify(&bin)?;
    Ok(manifest)
}

#[allow(dead_code)]
pub fn verify_linux_worker_dir(
    worker_dir: &Path,
    expected_arch: &str,
) -> Result<LinuxWorkerManifest, String> {
    verify_linux_worker_dir_with(worker_dir, expected_arch, &RealLinuxSharedLibVerifier)
}

/// Safely migrates a verified, non-symlink legacy Node.js Linux worker
/// (`/var/lib/imcodes-node/remote-desktop-worker/linux-x64`) into `state_dir` ONLY when
/// the destination worker directory does not exist at all. Stages into a same-parent
/// directory, re-verifies before publishing atomically, and preserves existing destination
/// and legacy files untouched.
pub fn migrate_legacy_linux_worker_dir_with(
    state_dir: &Path,
    legacy_dir: &Path,
    expected_arch: &str,
    lib_verifier: &dyn LinuxSharedLibVerifier,
) -> Result<bool, String> {
    static MIGRATE_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    if expected_arch != "x64" {
        return Ok(false);
    }
    let sidecar_root = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
    if has_symlink_component_from(state_dir, &dest_dir) {
        return Err("linux_worker_symlink_refused".to_string());
    }
    // Only migrate when the destination path does not exist at all (never overwrite
    // existing verified OR unverified/pending directories).
    match fs::symlink_metadata(&dest_dir) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("linux_dest_stat:{e}")),
    }
    if is_symlink_path(legacy_dir)
        || legacy_dir.parent().is_some_and(is_symlink_path)
        || legacy_dir
            .parent()
            .and_then(|p| p.parent())
            .is_some_and(is_symlink_path)
    {
        return Err("linux_legacy_worker_symlink_refused".to_string());
    }
    let manifest = verify_linux_worker_dir_with(legacy_dir, expected_arch, lib_verifier)?;
    let manifest_name = format!(
        "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    );
    let src_bin = legacy_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
    let src_manifest = legacy_dir.join(&manifest_name);
    if is_symlink_path(&src_bin) || is_symlink_path(&src_manifest) {
        return Err("linux_legacy_worker_symlink_refused".to_string());
    }
    let m_bytes = fs::read(&src_manifest).map_err(|e| format!("linux_legacy_manifest_read:{e}"))?;
    let bin_bytes = fs::read(&src_bin).map_err(|e| format!("linux_legacy_bin_read:{e}"))?;
    if bin_bytes.len() != manifest.artifact.size || sha256_hex(&bin_bytes) != manifest.artifact.sha256 {
        return Err("linux_legacy_worker_sha256_mismatch".to_string());
    }

    let _guard = MIGRATE_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap();
    if has_symlink_component_from(state_dir, &dest_dir) {
        return Err("linux_worker_symlink_refused".to_string());
    }
    match fs::symlink_metadata(&dest_dir) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("linux_dest_stat:{e}")),
    }

    fs::create_dir_all(&sidecar_root).map_err(|e| format!("linux_migrate_mkdir:{e}"))?;
    if has_symlink_component_from(state_dir, &sidecar_root) {
        return Err("linux_worker_symlink_refused".to_string());
    }
    let staging_dir = sidecar_root.join(format!(".staging-migrate-{}", Uuid::new_v4()));
    fs::create_dir(&staging_dir).map_err(|e| format!("linux_migrate_stage_mkdir:{e}"))?;
    let stage_result = (|| -> Result<(), String> {
        let stage_bin = staging_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
        let stage_manifest = staging_dir.join(&manifest_name);
        atomic_write_bytes(&stage_bin, &bin_bytes, true)?;
        atomic_write_bytes(&stage_manifest, &m_bytes, false)?;
        verify_linux_worker_dir_with(&staging_dir, expected_arch, lib_verifier)?;
        // Re-check absence immediately before publishing directory atomically.
        match fs::symlink_metadata(&dest_dir) {
            Ok(_) => Err("linux_dest_already_exists".to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::rename(&staging_dir, &dest_dir).map_err(|re| format!("linux_migrate_rename:{re}"))
            }
            Err(e) => Err(format!("linux_dest_stat:{e}")),
        }
    })();
    match stage_result {
        Ok(()) => Ok(true),
        Err(err) => {
            let _ = fs::remove_dir_all(&staging_dir);
            if err == "linux_dest_already_exists" || fs::symlink_metadata(&dest_dir).is_ok() {
                Ok(false)
            } else {
                Err(err)
            }
        }
    }
}

#[allow(dead_code)]
pub fn migrate_legacy_linux_worker_if_present(state_dir: &Path) -> Result<bool, String> {
    if runtime_os() != "linux" {
        return Ok(false);
    }
    migrate_legacy_linux_worker_dir_with(
        state_dir,
        Path::new(LEGACY_LINUX_WORKER_DIR),
        runtime_arch(),
        &RealLinuxSharedLibVerifier,
    )
}

pub fn discover_installed_worker_state(
    state_dir: &Path,
    feature_enabled: bool,
    override_exe: Option<&Path>,
) -> InstalledWorkerState {
    let legacy_dir = {
        #[cfg(target_os = "linux")]
        {
            Some(Path::new(LEGACY_LINUX_WORKER_DIR))
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
    };
    discover_installed_worker_state_for_target_with_legacy(
        state_dir,
        feature_enabled,
        override_exe,
        runtime_os(),
        runtime_arch(),
        &RealMacosCodeSignVerifier,
        &RealWindowsAuthenticodeVerifier,
        &RealLinuxSharedLibVerifier,
        legacy_dir,
    )
}

#[allow(clippy::too_many_arguments, dead_code)]
pub fn discover_installed_worker_state_for_target(
    state_dir: &Path,
    feature_enabled: bool,
    override_exe: Option<&Path>,
    os: &str,
    arch: &str,
    macos_verifier: &dyn MacosCodeSignVerifier,
    win_verifier: &dyn WindowsAuthenticodeVerifier,
    linux_verifier: &dyn LinuxSharedLibVerifier,
) -> InstalledWorkerState {
    discover_installed_worker_state_for_target_with_legacy(
        state_dir,
        feature_enabled,
        override_exe,
        os,
        arch,
        macos_verifier,
        win_verifier,
        linux_verifier,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn discover_installed_worker_state_for_target_with_legacy(
    state_dir: &Path,
    feature_enabled: bool,
    override_exe: Option<&Path>,
    os: &str,
    arch: &str,
    macos_verifier: &dyn MacosCodeSignVerifier,
    win_verifier: &dyn WindowsAuthenticodeVerifier,
    linux_verifier: &dyn LinuxSharedLibVerifier,
    legacy_linux_dir: Option<&Path>,
) -> InstalledWorkerState {
    if !feature_enabled {
        return InstalledWorkerState {
            executable_path: None,
            installed_version: None,
            artifact_sha256: None,
            capabilities: Vec::new(),
            installable: false,
        };
    }

    match os {
        "win" if arch == "x64" => {
            if let Some(ov) = override_exe {
                if !is_symlink_path(ov)
                    && ov.file_name().and_then(|s| s.to_str())
                        == Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME)
                {
                    if let Some(dir) = ov.parent() {
                        if let Ok(m) = validate_windows_worker_dir(dir, win_verifier) {
                            return InstalledWorkerState {
                                executable_path: Some(dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME)),
                                installed_version: Some(m.worker_version),
                                artifact_sha256: Some(m.sha256),
                                capabilities: windows_verified_capabilities(),
                                installable: false,
                            };
                        }
                    }
                }
                return InstalledWorkerState {
                    executable_path: None,
                    installed_version: None,
                    artifact_sha256: None,
                    capabilities: Vec::new(),
                    installable: false,
                };
            }
            let dir = state_dir
                .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
                .join("win32-x64");
            if !has_symlink_component_from(state_dir, &dir) {
                if let Ok(m) = validate_windows_worker_dir(&dir, win_verifier) {
                    return InstalledWorkerState {
                        executable_path: Some(dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME)),
                        installed_version: Some(m.worker_version),
                        artifact_sha256: Some(m.sha256),
                        capabilities: windows_verified_capabilities(),
                        installable: false,
                    };
                }
            }
            InstalledWorkerState {
                executable_path: None,
                installed_version: None,
                artifact_sha256: None,
                capabilities: vec![REMOTE_DESKTOP_INSTALLABLE_CAPABILITY.to_string()],
                installable: true,
            }
        }
        "mac" if arch == "arm64" || arch == "x64" => {
            if let Some(ov) = override_exe {
                if !is_symlink_path(ov)
                    && ov.file_name().and_then(|s| s.to_str())
                        == Some(REMOTE_DESKTOP_MACOS_WORKER_FILENAME)
                {
                    if let Some(dir) = ov.parent() {
                        if let Ok(m) = verify_installed_macos_release_dir(dir, arch, macos_verifier)
                        {
                            return InstalledWorkerState {
                                executable_path: Some(
                                    dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME),
                                ),
                                installed_version: Some(m.worker_version),
                                artifact_sha256: Some(m.components.worker.sha256),
                                capabilities: macos_verified_capabilities(),
                                installable: false,
                            };
                        }
                    }
                }
                return InstalledWorkerState {
                    executable_path: None,
                    installed_version: None,
                    artifact_sha256: None,
                    capabilities: Vec::new(),
                    installable: false,
                };
            }
            let store_root = state_dir
                .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
                .join(format!("darwin-{arch}"));
            let current_sel = store_root.join("current");
            if !has_symlink_component_from(state_dir, &current_sel) {
                if let Ok(rel_name) = fs::read_to_string(&current_sel) {
                    let rel_name = rel_name.trim();
                    if is_valid_macos_release_name(rel_name) {
                        let rel_dir = store_root.join("releases").join(rel_name);
                        if !has_symlink_component_from(&store_root, &rel_dir) {
                            if let Ok(m) =
                                verify_installed_macos_release_dir(&rel_dir, arch, macos_verifier)
                            {
                                ensure_macos_store_permissions(
                                    state_dir,
                                    &store_root,
                                    &store_root.join("releases"),
                                    Some(&rel_dir),
                                );
                                return InstalledWorkerState {
                                    executable_path: Some(
                                        rel_dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME),
                                    ),
                                    installed_version: Some(m.worker_version),
                                    artifact_sha256: Some(m.components.worker.sha256),
                                    capabilities: macos_verified_capabilities(),
                                    installable: false,
                                };
                            }
                        }
                    }
                }
            }
            InstalledWorkerState {
                executable_path: None,
                installed_version: None,
                artifact_sha256: None,
                capabilities: vec![REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY.to_string()],
                installable: true,
            }
        }
        "linux" if arch == "x64" => {
            if let Some(ov) = override_exe {
                if !is_symlink_path(ov)
                    && ov.file_name().and_then(|s| s.to_str())
                        == Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)
                {
                    if let Some(dir) = ov.parent() {
                        if let Ok(m) = verify_linux_worker_dir_with(dir, arch, linux_verifier) {
                            return InstalledWorkerState {
                                executable_path: Some(
                                    dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
                                ),
                                installed_version: Some(m.build.version),
                                artifact_sha256: Some(m.artifact.sha256),
                                capabilities: linux_verified_capabilities(),
                                installable: false,
                            };
                        }
                    }
                }
                return InstalledWorkerState {
                    executable_path: None,
                    installed_version: None,
                    artifact_sha256: None,
                    capabilities: Vec::new(),
                    installable: false,
                };
            }
            let dir = state_dir
                .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
                .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
            if !has_symlink_component_from(state_dir, &dir) {
                if let Ok(m) = verify_linux_worker_dir_with(&dir, arch, linux_verifier) {
                    return InstalledWorkerState {
                        executable_path: Some(dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)),
                        installed_version: Some(m.build.version),
                        artifact_sha256: Some(m.artifact.sha256),
                        capabilities: linux_verified_capabilities(),
                        installable: false,
                    };
                }
                let dir_missing = matches!(
                    fs::symlink_metadata(&dir),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound
                );
                if dir_missing {
                    if let Some(legacy) = legacy_linux_dir {
                        if matches!(
                            migrate_legacy_linux_worker_dir_with(
                                state_dir,
                                legacy,
                                arch,
                                linux_verifier,
                            ),
                            Ok(true)
                        ) {
                            if let Ok(m) = verify_linux_worker_dir_with(&dir, arch, linux_verifier)
                            {
                                return InstalledWorkerState {
                                    executable_path: Some(
                                        dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
                                    ),
                                    installed_version: Some(m.build.version),
                                    artifact_sha256: Some(m.artifact.sha256),
                                    capabilities: linux_verified_capabilities(),
                                    installable: false,
                                };
                            }
                        }
                    }
                }
            }
            InstalledWorkerState {
                executable_path: None,
                installed_version: None,
                artifact_sha256: None,
                capabilities: vec![
                    REMOTE_DESKTOP_INSTALLABLE_CAPABILITY.to_string(),
                    CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY.to_string(),
                ],
                installable: true,
            }
        }
        _ => InstalledWorkerState {
            executable_path: None,
            installed_version: None,
            artifact_sha256: None,
            capabilities: Vec::new(),
            installable: false,
        },
    }
}

pub fn verify_worker_executable_for_launch(
    state_dir: &Path,
    feature_enabled: bool,
    override_exe: Option<&Path>,
) -> Result<PathBuf, String> {
    let state = discover_installed_worker_state(state_dir, feature_enabled, override_exe);
    state
        .executable_path
        .ok_or_else(|| "remote_desktop_worker_trust_verification_failed".to_string())
}

pub fn windows_verified_capabilities() -> Vec<String> {
    vec![
        REMOTE_DESKTOP_CAPABILITY.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT.to_string(),
        REMOTE_DESKTOP_ADAPTER_CAPTURE_PRIVACY.to_string(),
        REMOTE_DESKTOP_ADAPTER_INPUT.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCK_SCREEN.to_string(),
        REMOTE_DESKTOP_ADAPTER_CANONICAL_BRANDING.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string(),
        REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string(),
        CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY.to_string(),
        REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string(),
    ]
}

pub fn macos_verified_capabilities() -> Vec<String> {
    vec![
        REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
        REMOTE_DESKTOP_PLATFORM_MAC.to_string(),
        REMOTE_DESKTOP_CAPTURE_MAC_SCK.to_string(),
        REMOTE_DESKTOP_ENCODER_H264.to_string(),
        REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT.to_string(),
        REMOTE_DESKTOP_ADAPTER_CANONICAL_BRANDING.to_string(),
        REMOTE_DESKTOP_ADAPTER_CAPTURE_PRIVACY.to_string(),
        REMOTE_DESKTOP_ADAPTER_INPUT.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCK_SCREEN.to_string(),
        REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string(),
        CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY.to_string(),
        REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string(),
    ]
}

pub fn linux_verified_capabilities() -> Vec<String> {
    vec![
        REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
        REMOTE_DESKTOP_PLATFORM_LINUX.to_string(),
        REMOTE_DESKTOP_CAPTURE_LINUX_X11.to_string(),
        REMOTE_DESKTOP_ENCODER_H264.to_string(),
        REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT.to_string(),
        REMOTE_DESKTOP_ADAPTER_INPUT.to_string(),
        REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string(),
        CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY.to_string(),
        REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string(),
    ]
}

#[derive(Debug, Clone)]
pub struct WorkerInstallOutcome {
    pub updated: bool,
    pub installed_version: Option<String>,
    pub target_version: Option<String>,
    pub artifact_sha256: Option<String>,
    pub reason: String,
    pub install_error_code: Option<&'static str>,
}

fn session_revoked_outcome(
    current_version: Option<&str>,
    target_version: Option<String>,
    artifact_sha256: Option<String>,
) -> WorkerInstallOutcome {
    WorkerInstallOutcome {
        updated: false,
        installed_version: current_version.map(str::to_string),
        target_version,
        artifact_sha256,
        reason: "session_revoked".to_string(),
        install_error_code: Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
    }
}

pub async fn install_or_refresh_platform_worker_cancellable(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_cancellable_with_sha256(
        state_dir,
        cred,
        current_version,
        None,
        is_cancelled,
    )
    .await
}

pub async fn install_or_refresh_platform_worker_cancellable_with_sha256(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    current_sha256: Option<&str>,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
        state_dir,
        cred,
        current_version,
        current_sha256,
        runtime_os(),
        runtime_arch(),
        is_cancelled,
    )
    .await
}

pub async fn install_or_refresh_platform_worker_cancellable_for_target(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    os: &str,
    arch: &str,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
        state_dir,
        cred,
        current_version,
        None,
        os,
        arch,
        is_cancelled,
    )
    .await
}

pub async fn install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    current_sha256: Option<&str>,
    os: &str,
    arch: &str,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_core(
        state_dir,
        cred,
        current_version,
        current_sha256,
        os,
        arch,
        is_cancelled,
        None,
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await
}

pub async fn install_or_refresh_platform_worker_with_deadline(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    external_cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    deadline: std::time::Instant,
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_core(
        state_dir,
        cred,
        current_version,
        None,
        runtime_os(),
        runtime_arch(),
        &|| false,
        None,
        external_cancel,
        Some(deadline),
    )
    .await
}

pub async fn install_or_refresh_platform_worker_cancellable_for_target_with(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    os: &str,
    arch: &str,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    linux_verifier: &dyn LinuxSharedLibVerifier,
) -> WorkerInstallOutcome {
    install_or_refresh_platform_worker_core(
        state_dir,
        cred,
        current_version,
        None,
        os,
        arch,
        is_cancelled,
        Some(linux_verifier),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await
}

fn windows_sidecar_stage_dir(sidecar_root: &Path) -> PathBuf {
    sidecar_root.join(format!(".staging-win32-x64-{}", Uuid::new_v4()))
}

#[allow(clippy::too_many_arguments)]
async fn run_cancellable_stage<T, Fut>(
    cancel_ctx: &WorkerInstallCancelContext,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    fut: Fut,
) -> Option<T>
where
    Fut: std::future::Future<Output = T>,
{
    tokio::pin!(fut);
    let mut poll_interval = tokio::time::interval(Duration::from_millis(25));
    poll_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        if is_cancelled() || cancel_ctx.is_cancelled() {
            cancel_ctx
                .cancelled
                .store(true, std::sync::atomic::Ordering::Release);
            return None;
        }
        tokio::select! {
            biased;
            res = &mut fut => {
                if is_cancelled() || cancel_ctx.is_cancelled() {
                    cancel_ctx
                        .cancelled
                        .store(true, std::sync::atomic::Ordering::Release);
                    return None;
                }
                return Some(res);
            }
            _ = poll_interval.tick() => {}
        }
    }
}

async fn stage_and_promote_windows_worker(
    state_dir: &Path,
    current_version: Option<&str>,
    target_version: &str,
    exe_sha256: &str,
    exe_bytes: Vec<u8>,
    manifest_bytes: Vec<u8>,
    manifest_file: &str,
    vd_bytes: Vec<u8>,
    cancel_ctx: &WorkerInstallCancelContext,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    win_verifier: Option<std::sync::Arc<dyn WindowsAuthenticodeVerifier>>,
) -> WorkerInstallOutcome {
    let sidecar_root = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    if has_symlink_component_from(state_dir, &dest_dir) {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_version.map(str::to_string),
            target_version: Some(target_version.to_string()),
            artifact_sha256: Some(exe_sha256.to_string()),
            reason: "windows_worker_symlink_refused".to_string(),
            install_error_code: Some(
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
            ),
        };
    }
    if let Err(e) = fs::create_dir_all(&sidecar_root) {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_version.map(str::to_string),
            target_version: Some(target_version.to_string()),
            artifact_sha256: Some(exe_sha256.to_string()),
            reason: format!("win_mkdir:{e}"),
            install_error_code: Some(
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
            ),
        };
    }
    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    if has_symlink_component_from(state_dir, &stage_dir) {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_version.map(str::to_string),
            target_version: Some(target_version.to_string()),
            artifact_sha256: Some(exe_sha256.to_string()),
            reason: "windows_worker_symlink_refused".to_string(),
            install_error_code: Some(
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
            ),
        };
    }
    let stage_dir_for_blocking = stage_dir.clone();
    let manifest_file_owned = manifest_file.to_string();
    let cancel_for_blocking = cancel_ctx.clone();
    let win_stage_handle = tokio::task::spawn_blocking(
        move || -> Result<StagingDirGuard, (String, &'static str)> {
            if cancel_for_blocking.is_cancelled() {
                return Err((
                    "windows_install_cancelled_or_timed_out".to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                ));
            }
            if let Err(e) = fs::create_dir_all(stage_dir_for_blocking.join("virtual-display")) {
                return Err((
                    format!("win_stage_mkdir:{e}"),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                ));
            }
            let stage_guard = StagingDirGuard::new(stage_dir_for_blocking.clone());
            let stage_exe = stage_dir_for_blocking.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME);
            let stage_manifest = stage_dir_for_blocking.join(&manifest_file_owned);
            let stage_zip =
                stage_dir_for_blocking.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME);
            if let Err(e) = atomic_write_bytes(&stage_exe, &exe_bytes, true)
                .and_then(|_| atomic_write_bytes(&stage_manifest, &manifest_bytes, false))
                .and_then(|_| atomic_write_bytes(&stage_zip, &vd_bytes, false))
            {
                return Err((
                    format!("win_stage_write:{e}"),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                ));
            }
            if cancel_for_blocking.is_cancelled() {
                return Err((
                    "windows_install_cancelled_or_timed_out".to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                ));
            }
            #[cfg(target_os = "windows")]
            {
                let zip_s = stage_zip.to_string_lossy().replace('\'', "''");
                let vd_s = stage_dir_for_blocking
                    .join("virtual-display")
                    .to_string_lossy()
                    .replace('\'', "''");
                let ps = format!(
                    "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('{zip_s}', '{vd_s}')"
                );
                let unzip_res = run_bounded_command_with_timeout_cancellable(
                    std::ffi::OsStr::new("powershell.exe"),
                    &[
                        std::ffi::OsStr::new("-NoProfile"),
                        std::ffi::OsStr::new("-NonInteractive"),
                        std::ffi::OsStr::new("-Command"),
                        std::ffi::OsStr::new(&ps),
                    ],
                    None,
                    WINDOWS_VD_UNZIP_TIMEOUT,
                    WINDOWS_VD_UNZIP_MAX_OUTPUT_BYTES,
                    Some(&cancel_for_blocking),
                );
                match unzip_res {
                    Ok(out) if out.status.success() => {}
                    Err(BoundedCommandError::Timeout | BoundedCommandError::Cancelled) => {
                        return Err((
                            "windows_vd_unzip_timeout".to_string(),
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ));
                    }
                    Err(BoundedCommandError::OutputExceeded) => {
                        return Err((
                            "windows_vd_unzip_output_exceeded".to_string(),
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ));
                    }
                    _ => {
                        return Err((
                            "windows_vd_unzip_failed".to_string(),
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ));
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            let _ = &stage_zip;
            if cancel_for_blocking.is_cancelled() {
                return Err((
                    "windows_install_cancelled_or_timed_out".to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                ));
            }
            let default_verifier;
            let verifier: &dyn WindowsAuthenticodeVerifier = match win_verifier.as_deref() {
                Some(v) => v,
                None => {
                    default_verifier = BoundedWindowsAuthenticodeVerifier {
                        cancel: cancel_for_blocking.clone(),
                    };
                    &default_verifier
                }
            };
            validate_windows_worker_dir_with_resource(
                &stage_dir_for_blocking,
                verifier,
                Some(&stage_guard),
            )
            .map_err(|e| {
                (
                    e,
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                )
            })?;
            if cancel_for_blocking.is_cancelled() {
                return Err((
                    "windows_install_cancelled_or_timed_out".to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                ));
            }
            Ok(stage_guard)
        },
    );
    let Some(win_stage_join) = run_cancellable_stage(cancel_ctx, is_cancelled, win_stage_handle).await
    else {
        return session_revoked_outcome(
            current_version,
            Some(target_version.to_string()),
            Some(exe_sha256.to_string()),
        );
    };
    let win_stage_res = win_stage_join
        .map_err(|e| {
            (
                format!("windows_stage_task:{e}"),
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
            )
        })
        .and_then(|r| r);
    let mut stage_guard = match win_stage_res {
        Ok(guard) => guard,
        Err((reason, code)) => {
            return WorkerInstallOutcome {
                updated: false,
                installed_version: current_version.map(str::to_string),
                target_version: Some(target_version.to_string()),
                artifact_sha256: Some(exe_sha256.to_string()),
                reason,
                install_error_code: Some(code),
            };
        }
    };
    if has_symlink_component_from(state_dir, &dest_dir)
        || has_symlink_component_from(state_dir, &stage_dir)
    {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_version.map(str::to_string),
            target_version: Some(target_version.to_string()),
            artifact_sha256: Some(exe_sha256.to_string()),
            reason: "windows_worker_symlink_refused".to_string(),
            install_error_code: Some(
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
            ),
        };
    }
    if is_cancelled() || cancel_ctx.is_cancelled() {
        return session_revoked_outcome(
            current_version,
            Some(target_version.to_string()),
            Some(exe_sha256.to_string()),
        );
    }
    promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut stage_guard,
        current_version,
        target_version,
        exe_sha256,
        &WINDOWS_RENAME_RETRY_DELAYS,
        Some(&|| is_cancelled() || cancel_ctx.is_cancelled()),
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await
}

pub(crate) const WINDOWS_RENAME_RETRY_DELAYS: [Duration; 13] = [
    Duration::from_millis(100),
    Duration::from_millis(200),
    Duration::from_millis(300),
    Duration::from_millis(500),
    Duration::from_millis(500),
    Duration::from_millis(750),
    Duration::from_millis(750),
    Duration::from_millis(1000),
    Duration::from_millis(1000),
    Duration::from_millis(1000),
    Duration::from_millis(1000),
    Duration::from_millis(1500),
    Duration::from_millis(1500),
];

pub(crate) fn is_retryable_windows_rename_error(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

pub(crate) async fn rename_dir_with_retry_delays<FRename>(
    src: &Path,
    dst: &Path,
    retry_delays: &[Duration],
    should_cancel: Option<&(dyn Fn() -> bool + Send + Sync)>,
    mut rename_fn: FRename,
) -> std::io::Result<()>
where
    FRename: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let mut attempt = 0usize;
    let mut last_err: Option<std::io::Error> = None;
    loop {
        if should_cancel.is_some_and(|check| check()) {
            return Err(last_err.unwrap_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled")
            }));
        }
        match rename_fn(src, dst) {
            Ok(()) => return Ok(()),
            Err(err)
                if is_retryable_windows_rename_error(&err) && attempt < retry_delays.len() =>
            {
                if should_cancel.is_some_and(|check| check()) {
                    return Err(err);
                }
                let delay = retry_delays[attempt];
                attempt += 1;
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                last_err = Some(err);
            }
            Err(err) => return Err(err),
        }
    }
}

struct BackupRestoreGuard<'a, FRestore>
where
    FRestore: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    backup_dir: &'a Path,
    dest_dir: &'a Path,
    armed: bool,
    restore_fn: FRestore,
}

impl<FRestore> Drop for BackupRestoreGuard<'_, FRestore>
where
    FRestore: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    fn drop(&mut self) {
        if self.armed && !self.dest_dir.exists() && self.backup_dir.exists() {
            let _ = (self.restore_fn)(self.backup_dir, self.dest_dir);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn promote_windows_stage_dir_with(
    sidecar_root: &Path,
    dest_dir: &Path,
    stage_dir: &Path,
    stage_guard: &mut StagingDirGuard,
    current_version: Option<&str>,
    target_version: &str,
    exe_sha256: &str,
    retry_delays: &[Duration],
    should_cancel: Option<&(dyn Fn() -> bool + Send + Sync)>,
    backup_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    swap_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    restore_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> WorkerInstallOutcome {
    let backup_dir = sidecar_root.join(format!("win32-x64.bak-{}", Uuid::new_v4()));
    if let Some(parent) = dest_dir.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut restore_guard = BackupRestoreGuard {
        backup_dir: &backup_dir,
        dest_dir,
        armed: false,
        restore_fn,
    };
    let mut commit_guard = WindowsCommitPhaseGuard(None);
    if dest_dir.exists() {
        if let Err(e) = rename_dir_with_retry_delays(
            dest_dir,
            &backup_dir,
            retry_delays,
            should_cancel,
            backup_fn,
        )
        .await
        {
            if should_cancel.is_some_and(|check| check()) {
                let _ = fs::remove_dir_all(stage_dir);
                return session_revoked_outcome(
                    current_version,
                    Some(target_version.to_string()),
                    Some(exe_sha256.to_string()),
                );
            }
            return WorkerInstallOutcome {
                updated: false,
                installed_version: current_version.map(str::to_string),
                target_version: Some(target_version.to_string()),
                artifact_sha256: Some(exe_sha256.to_string()),
                reason: format!("win_backup:{e}"),
                install_error_code: Some(
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                ),
            };
        }
        restore_guard.armed = true;
        commit_guard.enter();
    }
    let swap_cancel = if restore_guard.armed {
        None
    } else {
        should_cancel
    };
    match rename_dir_with_retry_delays(stage_dir, dest_dir, retry_delays, swap_cancel, swap_fn).await {
        Ok(_) => {
            restore_guard.armed = false;
            commit_guard.leave();
            stage_guard.disarm();
            let _ = fs::remove_dir_all(&backup_dir);
            #[cfg(target_os = "windows")]
            {
                let promoted_exe = dest_dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME);
                super::windows_session::ensure_windows_rd_firewall_allowed(&promoted_exe).await;
            }
            WorkerInstallOutcome {
                updated: true,
                installed_version: Some(target_version.to_string()),
                target_version: Some(target_version.to_string()),
                artifact_sha256: Some(exe_sha256.to_string()),
                reason: "updated".to_string(),
                install_error_code: None,
            }
        }
        Err(e) => {
            if !restore_guard.armed && swap_cancel.is_some_and(|check| check()) {
                let _ = fs::remove_dir_all(stage_dir);
                return session_revoked_outcome(
                    current_version,
                    Some(target_version.to_string()),
                    Some(exe_sha256.to_string()),
                );
            }
            let mut reason = format!("win_swap:{e}");
            if backup_dir.exists() {
                if let Err(restore_err) = rename_dir_with_retry_delays(
                    &backup_dir,
                    dest_dir,
                    retry_delays,
                    None,
                    &mut restore_guard.restore_fn,
                )
                .await
                {
                    reason = format!("win_swap:{e};win_restore:{restore_err}");
                }
            }
            restore_guard.armed = false;
            commit_guard.leave();
            let _ = fs::remove_dir_all(stage_dir);
            WorkerInstallOutcome {
                updated: false,
                installed_version: current_version.map(str::to_string),
                target_version: Some(target_version.to_string()),
                artifact_sha256: Some(exe_sha256.to_string()),
                reason,
                install_error_code: Some(
                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                ),
            }
        }
    }
}

fn verify_windows_installed_matches_target(
    state_dir: &Path,
    manifest_file: &str,
    expected: &WindowsWorkerManifest,
) -> bool {
    let worker_dir = state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("win32-x64");
    if has_symlink_component_from(state_dir, &worker_dir) || !worker_dir.is_dir() {
        return false;
    }
    let manifest_path = worker_dir.join(manifest_file);
    let exe_path = worker_dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME);
    let vd_zip_path = worker_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME);
    if is_symlink_path(&manifest_path) || is_symlink_path(&exe_path) || is_symlink_path(&vd_zip_path) {
        return false;
    }
    let Ok(local_m_bytes) = fs::read(&manifest_path) else {
        return false;
    };
    let Ok(local_m) = parse_and_validate_windows_manifest(&local_m_bytes) else {
        return false;
    };
    if local_m.worker_version != expected.worker_version
        || local_m.sha256 != expected.sha256
        || local_m.size != expected.size
        || local_m.virtual_display.sha256 != expected.virtual_display.sha256
        || local_m.virtual_display.size != expected.virtual_display.size
    {
        return false;
    }
    let Ok(exe_bytes) = fs::read(&exe_path) else {
        return false;
    };
    if exe_bytes.len() != expected.size || sha256_hex(&exe_bytes) != expected.sha256 {
        return false;
    }
    let Ok(vd_bytes) = fs::read(&vd_zip_path) else {
        return false;
    };
    vd_bytes.len() == expected.virtual_display.size
        && sha256_hex(&vd_bytes) == expected.virtual_display.sha256
}

#[allow(clippy::too_many_arguments)]
async fn install_or_refresh_platform_worker_core(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
    current_version: Option<&str>,
    current_sha256: Option<&str>,
    os: &str,
    arch: &str,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    linux_verifier: Option<&dyn LinuxSharedLibVerifier>,
    external_cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    deadline: Option<std::time::Instant>,
) -> WorkerInstallOutcome {
    let cancel_ctx = WorkerInstallCancelContext::new(external_cancel.clone(), deadline);
    let _cancel_on_drop = CancelOnDrop(external_cancel);
    if is_cancelled() || cancel_ctx.is_cancelled() {
        return session_revoked_outcome(current_version, None, None);
    }
    let http_timeout = cancel_ctx
        .remaining_timeout(Duration::from_secs(120))
        .unwrap_or(Duration::from_millis(1));
    let client = match reqwest::Client::builder()
        .timeout(http_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return WorkerInstallOutcome {
                updated: false,
                installed_version: current_version.map(str::to_string),
                target_version: None,
                artifact_sha256: None,
                reason: format!("http_client_init:{e}"),
                install_error_code: Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
            };
        }
    };

    match (os, arch) {
        ("mac", "arm64" | "x64") => {
            let expected_name = format!("imcodes-remote-desktop-darwin-{arch}.set");
            let dl = match download_rd_artifact(
                &client,
                cred,
                "mac",
                arch,
                ASSET_REMOTE_DESKTOP_MACOS_COMPONENT_SET,
                Some(&expected_name),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => {
                    let code = if err.starts_with("not_available:") {
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_NOT_AVAILABLE
                    } else if err.starts_with("verification_failed:") {
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED
                    } else {
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED
                    };
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: None,
                        artifact_sha256: None,
                        reason: err,
                        install_error_code: Some(code),
                    };
                }
            };

            let store_root = state_dir
                .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
                .join(format!("darwin-{arch}"));
            if is_cancelled() || cancel_ctx.is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    dl.version,
                    Some(dl.sha256),
                );
            }
            let releases_dir = store_root.join("releases");
            let staging_dir = releases_dir.join(format!(".staging-{}", Uuid::new_v4()));
            if let Err(e) = fs::create_dir_all(&releases_dir) {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: dl.version,
                    artifact_sha256: Some(dl.sha256),
                    reason: format!("mkdir_releases:{e}"),
                    install_error_code: Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
                };
            }
            let bytes = dl.bytes;
            let arch_owned = arch.to_string();
            let staging_for_blocking = staging_dir.clone();
            let cancel_for_blocking = cancel_ctx.clone();
            let extract_handle = tokio::task::spawn_blocking(move || {
                let verifier = BoundedMacosCodeSignVerifier {
                    cancel: cancel_for_blocking.clone(),
                };
                parse_and_extract_macos_component_set_staged(
                    &bytes,
                    Some(&arch_owned),
                    &staging_for_blocking,
                    &verifier,
                    &cancel_for_blocking,
                )
            });
            let Some(extract_join) =
                run_cancellable_stage(&cancel_ctx, is_cancelled, extract_handle).await
            else {
                return session_revoked_outcome(current_version, dl.version, Some(dl.sha256));
            };
            let extract_res = extract_join
                .map_err(|e| format!("macos_extract_task:{e}"))
                .and_then(|r| r);
            let (manifest, set_sha, mut staging_guard) = match extract_res {
                Ok(res) => res,
                Err(err) => {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: dl.version,
                        artifact_sha256: Some(dl.sha256),
                        reason: err,
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    };
                }
            };
            let release_name = format!("sha256-{set_sha}");
            if is_cancelled() || cancel_ctx.is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.worker_version),
                    Some(set_sha),
                );
            }
            let release_dir = releases_dir.join(&release_name);
            let current_sel = store_root.join("current");
            let current_sel_matches = !has_symlink_component_from(state_dir, &current_sel)
                && fs::read_to_string(&current_sel).is_ok_and(|s| s.trim() == release_name);
            let current_sha_matches = current_sha256
                .is_none_or(|s| s == manifest.components.worker.sha256 || s == set_sha);
            if current_version == Some(manifest.worker_version.as_str())
                && current_sha_matches
                && current_sel_matches
                && release_dir.is_dir()
            {
                ensure_macos_store_permissions(
                    state_dir,
                    &store_root,
                    &releases_dir,
                    Some(&release_dir),
                );
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: Some(manifest.worker_version.clone()),
                    target_version: Some(manifest.worker_version),
                    artifact_sha256: Some(set_sha),
                    reason: "worker_current".to_string(),
                    install_error_code: None,
                };
            }
            if !release_dir.exists() {
                if let Err(e) = fs::rename(&staging_dir, &release_dir) {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.worker_version),
                        artifact_sha256: Some(set_sha),
                        reason: format!("promote_release:{e}"),
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                        ),
                    };
                }
                staging_guard.disarm();
            }
            if is_cancelled() || cancel_ctx.is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.worker_version),
                    Some(set_sha),
                );
            }
            let current_sel = store_root.join("current");
            let lkg_sel = store_root.join("last-known-good");
            if let Ok(prev) = fs::read_to_string(&current_sel) {
                let prev = prev.trim();
                if !prev.is_empty() && prev != release_name {
                    let _ = atomic_write_bytes_with_mode(
                        &lkg_sel,
                        format!("{prev}\n").as_bytes(),
                        0o644,
                    );
                }
            }
            if let Err(e) = atomic_write_bytes_with_mode(
                &current_sel,
                format!("{release_name}\n").as_bytes(),
                0o644,
            ) {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.worker_version),
                    artifact_sha256: Some(set_sha),
                    reason: format!("write_selector:{e}"),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                    ),
                };
            }
            ensure_macos_store_permissions(
                state_dir,
                &store_root,
                &releases_dir,
                Some(&release_dir),
            );
            WorkerInstallOutcome {
                updated: true,
                installed_version: Some(manifest.worker_version.clone()),
                target_version: Some(manifest.worker_version),
                artifact_sha256: Some(set_sha),
                reason: "updated".to_string(),
                install_error_code: None,
            }
        }
        ("linux", "x64") => {
            let manifest_file = format!(
                "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            );
            let m_dl = match download_rd_artifact(
                &client,
                cred,
                "linux",
                "x64",
                ASSET_REMOTE_DESKTOP_WORKER_MANIFEST,
                Some(&manifest_file),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => {
                    return map_download_err(err, current_version);
                }
            };
            if is_cancelled() || cancel_ctx.is_cancelled() {
                return session_revoked_outcome(current_version, m_dl.version, Some(m_dl.sha256));
            }
            let manifest = match parse_and_validate_linux_manifest(&m_dl.bytes) {
                Ok(m) => m,
                Err(err) => {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: m_dl.version,
                        artifact_sha256: None,
                        reason: err,
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    };
                }
            };
            let sidecar_root = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
            let worker_dir = sidecar_root.join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
            let fallback_lv = BoundedLinuxSharedLibVerifier {
                cancel: cancel_ctx.clone(),
            };
            let current_lv: &dyn LinuxSharedLibVerifier = linux_verifier.unwrap_or(&fallback_lv);
            if current_version == Some(manifest.build.version.as_str())
                && current_sha256.is_none_or(|s| s == manifest.artifact.sha256)
                && !has_symlink_component_from(state_dir, &worker_dir)
                && verify_linux_worker_dir_with(&worker_dir, "x64", current_lv).is_ok_and(
                    |local_manifest| {
                        local_manifest.build.version == manifest.build.version
                            && local_manifest.artifact.sha256 == manifest.artifact.sha256
                    },
                )
            {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: Some(manifest.build.version.clone()),
                    target_version: Some(manifest.build.version),
                    artifact_sha256: Some(manifest.artifact.sha256),
                    reason: "worker_current".to_string(),
                    install_error_code: None,
                };
            }
            let bin_dl = match download_rd_artifact(
                &client,
                cred,
                "linux",
                "x64",
                ASSET_REMOTE_DESKTOP_WORKER,
                Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => return map_download_err(err, current_version),
            };
            if is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.build.version),
                    Some(bin_dl.sha256),
                );
            }
            if bin_dl.bytes.len() != manifest.artifact.size
                || bin_dl.sha256 != manifest.artifact.sha256
            {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.build.version),
                    artifact_sha256: Some(bin_dl.sha256),
                    reason: "linux_worker_manifest_mismatch".to_string(),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                    ),
                };
            }
            if has_symlink_component_from(state_dir, &worker_dir) {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.build.version),
                    artifact_sha256: Some(bin_dl.sha256),
                    reason: "linux_worker_symlink_refused".to_string(),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                    ),
                };
            }
            if let Err(e) = fs::create_dir_all(&sidecar_root) {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.build.version),
                    artifact_sha256: Some(bin_dl.sha256),
                    reason: format!("linux_mkdir:{e}"),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                    ),
                };
            }
            let stage_dir = sidecar_root.join(format!(".staging-linux-{}", Uuid::new_v4()));
            let mut stage_guard = if let Some(custom_verifier) = linux_verifier {
                if is_cancelled() || cancel_ctx.is_cancelled() {
                    return session_revoked_outcome(
                        current_version,
                        Some(manifest.build.version),
                        Some(bin_dl.sha256),
                    );
                }
                if let Err(e) = fs::create_dir(&stage_dir) {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: format!("linux_stage_mkdir:{e}"),
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                        ),
                    };
                }
                let guard = StagingDirGuard::new(stage_dir.clone());
                let stage_bin = stage_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
                let stage_manifest = stage_dir.join(&manifest_file);
                if let Err(e) = atomic_write_bytes(&stage_bin, &bin_dl.bytes, true)
                    .and_then(|_| atomic_write_bytes(&stage_manifest, &m_dl.bytes, false))
                {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: format!("linux_write:{e}"),
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                        ),
                    };
                }
                if let Err(err) = verify_linux_worker_dir_with(&stage_dir, "x64", custom_verifier) {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: err,
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    };
                }
                guard
            } else {
                let stage_dir_for_blocking = stage_dir.clone();
                let bin_bytes = bin_dl.bytes;
                let manifest_bytes = m_dl.bytes;
                let manifest_file_owned = manifest_file.clone();
                let cancel_for_blocking = cancel_ctx.clone();
                let linux_stage_handle = tokio::task::spawn_blocking(
                    move || -> Result<StagingDirGuard, (String, &'static str)> {
                        if cancel_for_blocking.is_cancelled() {
                            return Err((
                                "linux_install_cancelled_or_timed_out".to_string(),
                                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ));
                        }
                        if let Err(e) = fs::create_dir(&stage_dir_for_blocking) {
                            return Err((
                                format!("linux_stage_mkdir:{e}"),
                                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                            ));
                        }
                        let guard = StagingDirGuard::new(stage_dir_for_blocking.clone());
                        let stage_bin =
                            stage_dir_for_blocking.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
                        let stage_manifest = stage_dir_for_blocking.join(&manifest_file_owned);
                        if let Err(e) = atomic_write_bytes(&stage_bin, &bin_bytes, true)
                            .and_then(|_| atomic_write_bytes(&stage_manifest, &manifest_bytes, false))
                        {
                            return Err((
                                format!("linux_write:{e}"),
                                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                            ));
                        }
                        if cancel_for_blocking.is_cancelled() {
                            return Err((
                                "linux_install_cancelled_or_timed_out".to_string(),
                                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ));
                        }
                        let verifier = BoundedLinuxSharedLibVerifier {
                            cancel: cancel_for_blocking.clone(),
                        };
                        // Verify the staged artifact (manifest, sha256, symlinks, AND shared libraries)
                        // before publishing so missing system libraries never claim success or overwrite
                        // a previously working installation.
                        verify_linux_worker_dir_with(&stage_dir_for_blocking, "x64", &verifier)
                            .map_err(|err| {
                                (
                                    err,
                                    crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                                )
                            })?;
                        if cancel_for_blocking.is_cancelled() {
                            return Err((
                                "linux_install_cancelled_or_timed_out".to_string(),
                                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ));
                        }
                        Ok(guard)
                    },
                );
                let Some(linux_stage_join) =
                    run_cancellable_stage(&cancel_ctx, is_cancelled, linux_stage_handle).await
                else {
                    return session_revoked_outcome(
                        current_version,
                        Some(manifest.build.version),
                        Some(bin_dl.sha256),
                    );
                };
                let linux_stage_res = linux_stage_join
                    .map_err(|e| {
                        (
                            format!("linux_stage_task:{e}"),
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        )
                    })
                    .and_then(|r| r);
                match linux_stage_res {
                    Ok(guard) => guard,
                    Err((reason, code)) => {
                        return WorkerInstallOutcome {
                            updated: false,
                            installed_version: current_version.map(str::to_string),
                            target_version: Some(manifest.build.version),
                            artifact_sha256: Some(bin_dl.sha256),
                            reason,
                            install_error_code: Some(code),
                        };
                    }
                }
            };
            if is_cancelled() || cancel_ctx.is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.build.version),
                    Some(bin_dl.sha256),
                );
            }
            let backup_dir = sidecar_root.join(format!("linux-x64.bak-{}", now_epoch_ms()));
            if worker_dir.exists() {
                if let Err(e) = fs::rename(&worker_dir, &backup_dir) {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: format!("linux_backup_rename:{e}"),
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                        ),
                    };
                }
            }
            match fs::rename(&stage_dir, &worker_dir) {
                Ok(_) => {
                    stage_guard.disarm();
                    let _ = fs::remove_dir_all(&backup_dir);
                    WorkerInstallOutcome {
                        updated: true,
                        installed_version: Some(manifest.build.version.clone()),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: "updated".to_string(),
                        install_error_code: None,
                    }
                }
                Err(e) => {
                    if backup_dir.exists() {
                        let _ = fs::rename(&backup_dir, &worker_dir);
                    }
                    let _ = fs::remove_dir_all(&stage_dir);
                    WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: Some(manifest.build.version),
                        artifact_sha256: Some(bin_dl.sha256),
                        reason: format!("linux_swap:{e}"),
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
                        ),
                    }
                }
            }
        }
        ("win", "x64") => {
            let manifest_file = format!(
                "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            );
            let m_dl = match download_rd_artifact(
                &client,
                cred,
                "win",
                "x64",
                ASSET_REMOTE_DESKTOP_WORKER_MANIFEST,
                Some(&manifest_file),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => return map_download_err(err, current_version),
            };
            if is_cancelled() {
                return session_revoked_outcome(current_version, m_dl.version, Some(m_dl.sha256));
            }
            let manifest = match parse_and_validate_windows_manifest(&m_dl.bytes) {
                Ok(m) => m,
                Err(err) => {
                    return WorkerInstallOutcome {
                        updated: false,
                        installed_version: current_version.map(str::to_string),
                        target_version: m_dl.version,
                        artifact_sha256: None,
                        reason: err,
                        install_error_code: Some(
                            crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    };
                }
            };
            if current_version == Some(manifest.worker_version.as_str())
                && current_sha256.is_none_or(|s| s == manifest.sha256)
                && verify_windows_installed_matches_target(state_dir, &manifest_file, &manifest)
            {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: Some(manifest.worker_version.clone()),
                    target_version: Some(manifest.worker_version),
                    artifact_sha256: Some(manifest.sha256),
                    reason: "worker_current".to_string(),
                    install_error_code: None,
                };
            }
            let exe_dl = match download_rd_artifact(
                &client,
                cred,
                "win",
                "x64",
                ASSET_REMOTE_DESKTOP_WORKER,
                Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => return map_download_err(err, current_version),
            };
            if is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.worker_version),
                    Some(exe_dl.sha256),
                );
            }
            if exe_dl.bytes.len() != manifest.size || exe_dl.sha256 != manifest.sha256 {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.worker_version),
                    artifact_sha256: Some(exe_dl.sha256),
                    reason: "windows_exe_manifest_mismatch".to_string(),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                    ),
                };
            }
            let vd_dl = match download_rd_artifact(
                &client,
                cred,
                "win",
                "x64",
                ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY,
                Some(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME),
            )
            .await
            {
                Ok(d) => d,
                Err(err) => return map_download_err(err, current_version),
            };
            if is_cancelled() {
                return session_revoked_outcome(
                    current_version,
                    Some(manifest.worker_version),
                    Some(exe_dl.sha256),
                );
            }
            if vd_dl.bytes.len() != manifest.virtual_display.size
                || vd_dl.sha256 != manifest.virtual_display.sha256
            {
                return WorkerInstallOutcome {
                    updated: false,
                    installed_version: current_version.map(str::to_string),
                    target_version: Some(manifest.worker_version),
                    artifact_sha256: Some(exe_dl.sha256),
                    reason: "windows_vd_zip_manifest_mismatch".to_string(),
                    install_error_code: Some(
                        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                    ),
                };
            }
            stage_and_promote_windows_worker(
                state_dir,
                current_version,
                &manifest.worker_version,
                &exe_dl.sha256,
                exe_dl.bytes,
                m_dl.bytes,
                &manifest_file,
                vd_dl.bytes,
                &cancel_ctx,
                is_cancelled,
                None,
            )
            .await
        }
        _ => WorkerInstallOutcome {
            updated: false,
            installed_version: current_version.map(str::to_string),
            target_version: None,
            artifact_sha256: None,
            reason: "unsupported_platform".to_string(),
            install_error_code: Some(
                crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM,
            ),
        },
    }
}

fn map_download_err(err: String, current_version: Option<&str>) -> WorkerInstallOutcome {
    let code = if err.starts_with("not_available:") {
        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_NOT_AVAILABLE
    } else if err.starts_with("verification_failed:") {
        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED
    } else {
        crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED
    };
    WorkerInstallOutcome {
        updated: false,
        installed_version: current_version.map(str::to_string),
        target_version: None,
        artifact_sha256: None,
        reason: err,
        install_error_code: Some(code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MockMacosVerifier {
        allow: bool,
    }
    impl MacosCodeSignVerifier for MockMacosVerifier {
        fn verify_component(
            &self,
            _path: &Path,
            _team: &str,
            _req: &str,
        ) -> Result<(), String> {
            if self.allow {
                Ok(())
            } else {
                Err("mock_codesign_rejected".to_string())
            }
        }
    }

    struct MockWinVerifier {
        allow: bool,
    }
    impl WindowsAuthenticodeVerifier for MockWinVerifier {
        fn verify(&self, _path: &Path, _expected_signer_sha256: &str) -> Result<(), String> {
            if self.allow {
                Ok(())
            } else {
                Err("mock_win_signer_rejected".to_string())
            }
        }
    }

    struct MockLinuxSharedLibVerifier {
        allow: bool,
    }
    impl LinuxSharedLibVerifier for MockLinuxSharedLibVerifier {
        fn verify(&self, _bin_path: &Path) -> Result<(), String> {
            if self.allow {
                Ok(())
            } else {
                Err("linux_worker_missing_shared_libs".to_string())
            }
        }
    }

    fn build_macos_component_set(team_id: &str) -> Vec<u8> {
        let w = b"worker-bin-bytes".to_vec();
        let la = b"agent-bin-bytes".to_vec();
        let d = b"disclosure-bin-bytes".to_vec();
        let vd = b"vdisplay-helper-bytes".to_vec();
        let notarize = serde_json::json!({
            "status": "accepted",
            "submissionId": "11111111-1111-4111-8111-111111111111",
            "ticketSha256": sha256_hex(b"ticket"),
            "stapled": false,
            "stapleValidated": false,
            "unstapledReason": "artifact_format_cannot_carry_a_ticket"
        });
        let b_w = "cc.imcodes.node.remote-desktop-worker";
        let b_la = "cc.imcodes.node.remote-desktop-agent";
        let b_d = "cc.imcodes.node.remote-desktop-disclosure";
        let b_vd = "cc.imcodes.node.virtual-display-helper";
        let manifest = serde_json::json!({
            "manifestVersion": 4,
            "artifactKind": "macos-component-set",
            "workerVersion": "0.1.200",
            "protocolVersion": 2,
            "ipcVersion": 1,
            "os": "darwin",
            "arch": "arm64",
            "components": {
                "worker": { "fileName": REMOTE_DESKTOP_MACOS_WORKER_FILENAME, "size": w.len(), "sha256": sha256_hex(&w), "notarization": notarize },
                "launchAgent": { "fileName": REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME, "size": la.len(), "sha256": sha256_hex(&la), "notarization": notarize },
                "disclosure": { "fileName": REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME, "size": d.len(), "sha256": sha256_hex(&d), "notarization": notarize },
                "virtualDisplayHelper": { "fileName": REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME, "size": vd.len(), "sha256": sha256_hex(&vd), "notarization": notarize }
            },
            "libwebrtcRevision": LIBWEBRTC_REVISION,
            "minimumOsVersion": "14.0",
            "codeSignature": {
                "teamId": team_id,
                "bundles": {
                    "worker": { "bundleIdentifier": b_w, "designatedRequirement": apple_designated_requirement(b_w, team_id), "hardenedRuntime": true },
                    "launchAgent": { "bundleIdentifier": b_la, "designatedRequirement": apple_designated_requirement(b_la, team_id), "hardenedRuntime": true },
                    "disclosure": { "bundleIdentifier": b_d, "designatedRequirement": apple_designated_requirement(b_d, team_id), "hardenedRuntime": true },
                    "virtualDisplayHelper": { "bundleIdentifier": b_vd, "designatedRequirement": apple_designated_requirement(b_vd, team_id), "hardenedRuntime": true }
                }
            },
            "toolchain": { "xcode": "16.0", "macosSdk": "15.0", "clang": "16.0.0" }
        });
        let m_bytes = serde_json::to_vec(&manifest).unwrap();
        let mut out = Vec::new();
        out.extend_from_slice(REMOTE_DESKTOP_MACOS_COMPONENT_SET_ARCHIVE_MAGIC);
        out.extend_from_slice(&(m_bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(&m_bytes);
        out.extend_from_slice(&w);
        out.extend_from_slice(&la);
        out.extend_from_slice(&d);
        out.extend_from_slice(&vd);
        out
    }

    #[test]
    fn apple_designated_requirement_matches_shared_contract() {
        assert_eq!(code_requirement_literal("M675E26Q67"), "M675E26Q67");
        assert_eq!(code_requirement_literal("_helper"), "\"_helper\"");
        assert_eq!(
            code_requirement_literal("cc.imcodes.node.remote-desktop-worker"),
            "\"cc.imcodes.node.remote-desktop-worker\""
        );
        let req = apple_designated_requirement("cc.imcodes.node.remote-desktop-worker", "M675E26Q67");
        assert!(req.starts_with("identifier \"cc.imcodes.node.remote-desktop-worker\" and anchor apple generic"));
        assert!(req.ends_with("certificate leaf[subject.OU] = M675E26Q67"));
    }

    #[test]
    fn macos_component_set_verifies_valid_and_rejects_foreign_team_truncation_and_symlinks() {
        let dir = std::env::temp_dir().join(format!("rd_mac_art_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
        let extract_dir = dir.join("rel-ok");
        let (manifest, set_sha) = parse_and_extract_macos_component_set(
            &good_archive,
            Some("arm64"),
            &extract_dir,
            &MockMacosVerifier { allow: true },
        )
        .unwrap();
        assert_eq!(manifest.worker_version, "0.1.200");
        assert_eq!(set_sha, sha256_hex(&good_archive));
        assert!(extract_dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME).is_file());
        assert!(extract_dir.join(REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME).is_file());

        // Rejects foreign team ID
        let bad_team = build_macos_component_set("FOREIGN123");
        assert_eq!(
            parse_and_extract_macos_component_set(
                &bad_team,
                Some("arm64"),
                &dir.join("rel-bad-team"),
                &MockMacosVerifier { allow: true }
            )
            .unwrap_err(),
            "macos_manifest_team_id_mismatch"
        );

        // Rejects truncated archive
        let truncated = &good_archive[..good_archive.len() - 3];
        assert_eq!(
            parse_and_extract_macos_component_set(
                truncated,
                Some("arm64"),
                &dir.join("rel-trunc"),
                &MockMacosVerifier { allow: true }
            )
            .unwrap_err(),
            "macos_component_set_length_mismatch"
        );

        // Rejects bad codesign
        assert_eq!(
            parse_and_extract_macos_component_set(
                &good_archive,
                Some("arm64"),
                &dir.join("rel-codesign-fail"),
                &MockMacosVerifier { allow: false }
            )
            .unwrap_err(),
            "mock_codesign_rejected"
        );

        #[cfg(unix)]
        {
            let link_dest = dir.join("rel-symlink");
            std::os::unix::fs::symlink(&extract_dir, &link_dest).unwrap();
            assert_eq!(
                parse_and_extract_macos_component_set(
                    &good_archive,
                    Some("arm64"),
                    &link_dest,
                    &MockMacosVerifier { allow: true }
                )
                .unwrap_err(),
                "macos_dest_dir_symlink_refused"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_and_linux_manifests_validate_and_reject_tampering() {
        let dir = std::env::temp_dir().join(format!("rd_win_art_{}", Uuid::new_v4()));
        let vd_dir = dir.join("virtual-display");
        fs::create_dir_all(&vd_dir).unwrap();

        let signer = compiled_windows_signer_pin()
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_else(|| "a".repeat(64));

        let exe_bytes = b"fake-signed-exe".to_vec();
        let zip_bytes = b"fake-vd-zip".to_vec();
        fs::write(dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME), &exe_bytes).unwrap();
        fs::write(dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), &zip_bytes).unwrap();

        let mut vd_files = Vec::new();
        for name in REMOTE_DESKTOP_VIRTUAL_DISPLAY_FILES {
            let content = format!("content-{name}").into_bytes();
            fs::write(vd_dir.join(name), &content).unwrap();
            vd_files.push(serde_json::json!({
                "name": name,
                "size": content.len(),
                "sha256": sha256_hex(&content)
            }));
        }
        let vd_manifest = serde_json::json!({
            "manifestVersion": 1,
            "hardwareId": "ImcodesVirtualDisplay",
            "dllSignerSha256": signer,
            "catalogSignerSha256": signer,
            "files": vd_files
        });
        fs::write(
            vd_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME),
            serde_json::to_vec(&vd_manifest).unwrap(),
        )
        .unwrap();

        let win_manifest = serde_json::json!({
            "manifestVersion": 2,
            "workerVersion": "0.1.200",
            "protocolVersion": 2,
            "ipcVersion": 1,
            "os": "win32",
            "arch": "x64",
            "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
            "size": exe_bytes.len(),
            "sha256": sha256_hex(&exe_bytes),
            "authenticodeSignerSha256": signer,
            "libwebrtcRevision": LIBWEBRTC_REVISION,
            "virtualDisplay": {
                "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
                "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
                "size": zip_bytes.len(),
                "sha256": sha256_hex(&zip_bytes)
            },
            "toolchain": {
                "msvc": "14.42",
                "windowsSdk": "10.0.22621.0",
                "cmake": "3.30.0",
                "ninja": "1.12.1",
                "depotTools": DEPOT_TOOLS_REVISION
            }
        });
        fs::write(
            dir.join(format!(
                "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            )),
            serde_json::to_vec(&win_manifest).unwrap(),
        )
        .unwrap();

        let ok = validate_windows_worker_dir(&dir, &MockWinVerifier { allow: true }).unwrap();
        assert_eq!(ok.worker_version, "0.1.200");
        assert_eq!(
            validate_windows_worker_dir(&dir, &MockWinVerifier { allow: false }).unwrap_err(),
            "mock_win_signer_rejected"
        );

        let linux_m = serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": 1024,
                "sha256": sha256_hex(b"linux-bin")
            },
            "build": { "source": "ci", "version": "0.1.200" }
        });
        assert!(parse_and_validate_linux_manifest(&serde_json::to_vec(&linux_m).unwrap()).is_ok());
        assert_eq!(
            build_rd_artifact_url("https://im.example.com", "srv_1", "mac", "arm64", ASSET_REMOTE_DESKTOP_MACOS_COMPONENT_SET).unwrap(),
            "https://im.example.com/api/enroll/v2/node-artifact?serverId=srv_1&os=mac&arch=arm64&abiProfile=edge&asset=remote-desktop-macos-component-set"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn download_rd_artifact_handles_real_server_headers_without_abi_header_and_blocks_insecure_redirect() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = b"artifact-payload-bytes".to_vec();
        let sha = sha256_hex(&body);
        let sha_srv = sha.clone();
        let req_count = Arc::new(AtomicUsize::new(0));
        let req_count_srv = req_count.clone();
        let saw_opt_in_all = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let saw_opt_in_srv = saw_opt_in_all.clone();

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let idx = req_count_srv.fetch_add(1, Ordering::AcqRel);
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req_txt = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if !req_txt.contains("x-imcodes-external-artifact-redirect: 1") {
                    saw_opt_in_srv.store(false, Ordering::Release);
                }
                if idx == 0 {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: imcodes-linux-remote-desktop-worker\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                        body.len(),
                        sha_srv,
                        body.len(),
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.write_all(&body).await.unwrap();
                } else {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nConnection: close\r\n\r\n",
                        sha_srv
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok_test".into(),
            install_id: "inst_1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let dl = download_rd_artifact(
            &client,
            &cred,
            "linux",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
        )
        .await
        .unwrap();
        assert_eq!(dl.sha256, sha);
        assert_eq!(dl.version.as_deref(), Some("0.1.200"));

        let redir_err = download_rd_artifact(
            &client,
            &cred,
            "linux",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
        )
        .await
        .unwrap_err();
        assert_eq!(redir_err, "verification_failed:insecure_redirect");
        assert!(saw_opt_in_all.load(Ordering::Acquire));
        assert_eq!(
            req_count.load(Ordering::Acquire),
            2,
            "insecure redirect MUST fail closed without falling back to origin"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn download_rd_artifact_follows_multi_hop_redirect_without_auth_and_falls_back_to_origin_on_cdn_failure() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        async fn read_http_req(sock: &mut tokio::net::TcpStream) -> String {
            let mut acc = Vec::new();
            let mut buf = [0u8; 2048];
            loop {
                let n = sock.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                acc.extend_from_slice(&buf[..n]);
                if acc.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            String::from_utf8_lossy(&acc).to_ascii_lowercase()
        }

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let body = b"rd-worker-r2-bytes".to_vec();
        let sha = sha256_hex(&body);

        // 1. Multi-hop redirect (origin -> hop1 -> hop2 CDN) with auth stripped on redirected hops.
        let cdn2_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn2_addr = cdn2_listener.local_addr().unwrap();
        let cdn_saw_auth = Arc::new(AtomicBool::new(false));
        let cdn_saw_auth_2 = cdn_saw_auth.clone();
        let body_cdn2 = body.clone();
        let cdn2_srv = tokio::spawn(async move {
            let (mut sock, _) = cdn2_listener.accept().await.unwrap();
            let req = read_http_req(&mut sock).await;
            if req.contains("authorization:") || req.contains("x-server-id:") {
                cdn_saw_auth_2.store(true, Ordering::Release);
            }
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body_cdn2.len()
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            sock.write_all(&body_cdn2).await.unwrap();
        });

        let hop1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop1_addr = hop1_listener.local_addr().unwrap();
        let cdn_saw_auth_1 = cdn_saw_auth.clone();
        let hop1_srv = tokio::spawn(async move {
            let (mut sock, _) = hop1_listener.accept().await.unwrap();
            let req = read_http_req(&mut sock).await;
            if req.contains("authorization:") || req.contains("x-server-id:") {
                cdn_saw_auth_1.store(true, Ordering::Release);
            }
            let resp = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{cdn2_addr}/r2-object\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let origin1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin1_addr = origin1_listener.local_addr().unwrap();
        let origin1_saw_opt_in = Arc::new(AtomicBool::new(false));
        let origin1_saw_opt_in_srv = origin1_saw_opt_in.clone();
        let sha_1 = sha.clone();
        let len_1 = body.len();
        let origin1_srv = tokio::spawn(async move {
            let (mut sock, _) = origin1_listener.accept().await.unwrap();
            let req = read_http_req(&mut sock).await;
            if req.contains("x-imcodes-external-artifact-redirect: 1")
                && req.contains("authorization: bearer tok_test")
            {
                origin1_saw_opt_in_srv.store(true, Ordering::Release);
            }
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{hop1_addr}/edge-redirect\r\nX-IMCodes-Node-Artifact-Sha256: {sha_1}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {len_1}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let cred1 = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{origin1_addr}"),
            node_id: Some("1234567890".into()),
            token: "tok_test".into(),
            install_id: "inst_1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let dl1 = download_rd_artifact_with_options(
            &client,
            &cred1,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap();
        assert_eq!(dl1.bytes, body);
        assert_eq!(dl1.sha256, sha);
        assert_eq!(dl1.version.as_deref(), Some("0.1.300"));
        assert!(origin1_saw_opt_in.load(Ordering::Acquire));
        assert!(!cdn_saw_auth.load(Ordering::Acquire));
        cdn2_srv.abort();
        hop1_srv.abort();
        origin1_srv.abort();

        // 2. CDN failure (HTTP 502 and corrupted CDN bytes) -> falls back once to origin WITHOUT opt-in header.
        let bad_cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bad_cdn_addr = bad_cdn_listener.local_addr().unwrap();
        let bad_cdn_calls = Arc::new(AtomicUsize::new(0));
        let bad_cdn_calls_srv = bad_cdn_calls.clone();
        let bad_cdn_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = bad_cdn_listener.accept().await else {
                    break;
                };
                let c = bad_cdn_calls_srv.fetch_add(1, Ordering::AcqRel);
                let _ = read_http_req(&mut sock).await;
                if c == 0 {
                    sock.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await
                        .unwrap();
                } else {
                    sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ncorrupted")
                        .await
                        .unwrap();
                }
            }
        });

        let fb_origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fb_origin_addr = fb_origin_listener.local_addr().unwrap();
        let fb_calls = Arc::new(AtomicUsize::new(0));
        let fb_calls_srv = fb_calls.clone();
        let fb_second_had_opt_in = Arc::new(AtomicBool::new(false));
        let fb_second_opt_srv = fb_second_had_opt_in.clone();
        let sha_2 = sha.clone();
        let body_2 = body.clone();
        let fb_origin_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = fb_origin_listener.accept().await else {
                    break;
                };
                let n = fb_calls_srv.fetch_add(1, Ordering::AcqRel);
                let req = read_http_req(&mut sock).await;
                let has_opt_in = req.contains("x-imcodes-external-artifact-redirect: 1");
                if n % 2 == 0 && has_opt_in {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{bad_cdn_addr}/bad\r\nX-IMCodes-Node-Artifact-Sha256: {sha_2}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        body_2.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    if has_opt_in {
                        fb_second_opt_srv.store(true, Ordering::Release);
                    }
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha_2}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nConnection: close\r\n\r\n",
                        body_2.len(),
                        body_2.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.write_all(&body_2).await.unwrap();
                }
            }
        });

        let cred2 = ControlledNodeCredential {
            server_url: format!("http://{fb_origin_addr}"),
            ..cred1.clone()
        };
        let dl2 = download_rd_artifact_with_options(
            &client,
            &cred2,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap();
        assert_eq!(dl2.bytes, body);
        assert_eq!(dl2.sha256, sha);
        assert_eq!(fb_calls.load(Ordering::Acquire), 2);
        assert!(!fb_second_had_opt_in.load(Ordering::Acquire));

        let dl3 = download_rd_artifact_with_options(
            &client,
            &cred2,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap();
        assert_eq!(dl3.bytes, body);
        assert_eq!(dl3.sha256, sha);
        assert_eq!(fb_calls.load(Ordering::Acquire), 4);
        assert!(!fb_second_had_opt_in.load(Ordering::Acquire));
        bad_cdn_srv.abort();
        fb_origin_srv.abort();

        // 3. Present-but-invalid Location (file://, invalid URL, empty, non-UTF8) and origin 404 fail closed without fallback.
        let sec_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sec_addr = sec_listener.local_addr().unwrap();
        let sec_calls = Arc::new(AtomicUsize::new(0));
        let sec_calls_srv = sec_calls.clone();
        let sha_3 = sha.clone();
        let sec_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = sec_listener.accept().await else {
                    break;
                };
                let idx = sec_calls_srv.fetch_add(1, Ordering::AcqRel);
                let _ = read_http_req(&mut sock).await;
                if idx == 0 {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: file:///etc/passwd\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if idx == 1 {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: https://[invalid-redirect\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if idx == 2 {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation:    \r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if idx == 3 {
                    let mut raw = format!(
                        "HTTP/1.1 302 Found\r\nLocation: "
                    )
                    .into_bytes();
                    raw.extend_from_slice(&[0xff, 0xfe]);
                    raw.extend_from_slice(
                        format!(
                            "\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    );
                    sock.write_all(&raw).await.unwrap();
                } else {
                    sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await
                        .unwrap();
                }
            }
        });
        let cred3 = ControlledNodeCredential {
            server_url: format!("http://{sec_addr}"),
            ..cred1.clone()
        };
        let file_err = download_rd_artifact_with_options(
            &client,
            &cred3,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(file_err, "verification_failed:insecure_redirect");
        assert_eq!(sec_calls.load(Ordering::Acquire), 1);

        let bad_url_err = download_rd_artifact(
            &client,
            &cred3,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_url_err, "download_failed:invalid_redirect");
        assert_eq!(sec_calls.load(Ordering::Acquire), 2);

        let empty_loc_err = download_rd_artifact(
            &client,
            &cred3,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        )
        .await
        .unwrap_err();
        assert_eq!(empty_loc_err, "download_failed:invalid_redirect");
        assert_eq!(sec_calls.load(Ordering::Acquire), 3);

        let non_utf8_loc_err = download_rd_artifact(
            &client,
            &cred3,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        )
        .await
        .unwrap_err();
        assert_eq!(non_utf8_loc_err, "download_failed:invalid_redirect");
        assert_eq!(sec_calls.load(Ordering::Acquire), 4);

        let err_404 = download_rd_artifact(
            &client,
            &cred3,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        )
        .await
        .unwrap_err();
        assert_eq!(err_404, "not_available:http_404");
        assert_eq!(sec_calls.load(Ordering::Acquire), 5);
        sec_srv.abort();

        // 4. Hop-limit boundary: invalid/insecure Location on the MAX_EXTERNAL_REDIRECTS-th hop
        // MUST fail closed WITHOUT falling back to origin, while valid hop-limit overflow falls back.
        let loop_cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let loop_cdn_addr = loop_cdn_listener.local_addr().unwrap();
        let loop_cdn_mode = Arc::new(AtomicUsize::new(0));
        let loop_cdn_mode_srv = loop_cdn_mode.clone();
        let loop_hop = Arc::new(AtomicUsize::new(0));
        let loop_hop_srv = loop_hop.clone();
        let loop_cdn_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = loop_cdn_listener.accept().await else {
                    break;
                };
                let _ = read_http_req(&mut sock).await;
                let hop_idx = loop_hop_srv.fetch_add(1, Ordering::AcqRel);
                let mode = loop_cdn_mode_srv.load(Ordering::Acquire);
                let next_loc = if hop_idx + 1 < MAX_EXTERNAL_REDIRECTS {
                    format!("http://{loop_cdn_addr}/hop/{}", hop_idx + 1)
                } else if mode == 0 {
                    "file:///etc/passwd".to_string()
                } else if mode == 1 {
                    "   ".to_string()
                } else {
                    format!("http://{loop_cdn_addr}/hop/overflow")
                };
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {next_loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let loop_origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let loop_origin_addr = loop_origin_listener.local_addr().unwrap();
        let loop_origin_calls = Arc::new(AtomicUsize::new(0));
        let loop_origin_calls_srv = loop_origin_calls.clone();
        let sha_4 = sha.clone();
        let body_4 = body.clone();
        let loop_origin_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = loop_origin_listener.accept().await else {
                    break;
                };
                loop_origin_calls_srv.fetch_add(1, Ordering::AcqRel);
                let req = read_http_req(&mut sock).await;
                if req.contains("x-imcodes-external-artifact-redirect: 1") {
                    let resp = format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{loop_cdn_addr}/hop/0\r\nX-IMCodes-Node-Artifact-Sha256: {sha_4}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        body_4.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha_4}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nConnection: close\r\n\r\n",
                        body_4.len(),
                        body_4.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                    sock.write_all(&body_4).await.unwrap();
                }
            }
        });

        let cred4 = ControlledNodeCredential {
            server_url: format!("http://{loop_origin_addr}"),
            ..cred1
        };

        // 5th hop insecure `file://` -> fail closed without origin fallback
        loop_cdn_mode.store(0, Ordering::Release);
        loop_hop.store(0, Ordering::Release);
        loop_origin_calls.store(0, Ordering::Release);
        let hop5_insecure = download_rd_artifact_with_options(
            &client,
            &cred4,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(hop5_insecure, "verification_failed:insecure_redirect");
        assert_eq!(loop_origin_calls.load(Ordering::Acquire), 1);

        // 5th hop empty Location -> fail closed without origin fallback
        loop_cdn_mode.store(1, Ordering::Release);
        loop_hop.store(0, Ordering::Release);
        loop_origin_calls.store(0, Ordering::Release);
        let hop5_empty = download_rd_artifact_with_options(
            &client,
            &cred4,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(hop5_empty, "download_failed:invalid_redirect");
        assert_eq!(loop_origin_calls.load(Ordering::Acquire), 1);

        // 5th hop valid overflow -> falls back to direct origin once and succeeds
        loop_cdn_mode.store(2, Ordering::Release);
        loop_hop.store(0, Ordering::Release);
        loop_origin_calls.store(0, Ordering::Release);
        let hop5_overflow_ok = download_rd_artifact_with_options(
            &client,
            &cred4,
            "win",
            "x64",
            ASSET_REMOTE_DESKTOP_WORKER,
            Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
            true,
        )
        .await
        .unwrap();
        assert_eq!(hop5_overflow_ok.bytes, body);
        assert_eq!(hop5_overflow_ok.sha256, sha);
        assert_eq!(loop_origin_calls.load(Ordering::Acquire), 2);

        loop_cdn_srv.abort();
        loop_origin_srv.abort();
    }

    #[test]
    fn uniform_discovery_verifies_installed_components_and_overrides_fail_closed() {
        let dir = std::env::temp_dir().join(format!("rd_disc_trust_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
        let mac_store = dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let rel_sha = sha256_hex(&good_archive);
        let rel_name = format!("sha256-{rel_sha}");
        let rel_dir = mac_store.join("releases").join(&rel_name);
        parse_and_extract_macos_component_set(
            &good_archive,
            Some("arm64"),
            &rel_dir,
            &MockMacosVerifier { allow: true },
        )
        .unwrap();
        fs::write(mac_store.join("current"), format!("{rel_name}\n")).unwrap();

        // 1. Valid macOS release passes uniform discovery with codesign + sha256 verification
        let mac_ok = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "mac",
            "arm64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert_eq!(
            mac_ok.executable_path,
            Some(rel_dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME))
        );
        assert!(mac_ok
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

        // 2. Codesign rejection withdraws runnable state cleanly
        let mac_bad_sig = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "mac",
            "arm64",
            &MockMacosVerifier { allow: false },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert!(mac_bad_sig.executable_path.is_none());
        assert!(!mac_bad_sig
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

        // 3. Tampering an extracted macOS component fails discovery (even if manifest untouched)
        fs::write(rel_dir.join(REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME), b"tampered").unwrap();
        let mac_tampered = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "mac",
            "arm64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert!(mac_tampered.executable_path.is_none());
        assert!(!mac_tampered
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

        // 4. Unverified override binaries on macOS, Linux, and Windows MUST fail closed (no runnable caps)
        let bogus_bin = dir.join("rogue-worker");
        fs::write(&bogus_bin, b"rogue").unwrap();
        for (os, arch, bogus_name) in [
            ("mac", "arm64", REMOTE_DESKTOP_MACOS_WORKER_FILENAME),
            ("linux", "x64", REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
            ("win", "x64", REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        ] {
            let ov_dir = dir.join(format!("ov-{os}"));
            fs::create_dir_all(&ov_dir).unwrap();
            let ov_path = ov_dir.join(bogus_name);
            fs::write(&ov_path, b"unverified-override").unwrap();
            let st = discover_installed_worker_state_for_target(
                &dir,
                true,
                Some(&ov_path),
                os,
                arch,
                &MockMacosVerifier { allow: true },
                &MockWinVerifier { allow: true },
                &MockLinuxSharedLibVerifier { allow: true },
            );
            assert!(st.executable_path.is_none(), "unverified {os} override must fail closed");
            assert!(st.capabilities.is_empty(), "unverified {os} override must advertise nothing");
        }

        // 5. Verified Linux directory passes, tampered Linux binary fails
        let linux_dir = dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
        fs::create_dir_all(&linux_dir).unwrap();
        let lbytes = b"verified-linux-worker".to_vec();
        fs::write(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), &lbytes).unwrap();
        let lman = serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": lbytes.len(),
                "sha256": sha256_hex(&lbytes)
            },
            "build": { "source": "ci", "version": "0.1.200" }
        });
        fs::write(
            linux_dir.join(format!(
                "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            )),
            serde_json::to_vec(&lman).unwrap(),
        )
        .unwrap();
        let lin_ok = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert_eq!(
            lin_ok.executable_path,
            Some(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME))
        );
        assert!(lin_ok
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

        let lin_missing_libs = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: false },
        );
        assert!(lin_missing_libs.executable_path.is_none());
        assert!(lin_missing_libs.installable);
        assert!(lin_missing_libs
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_INSTALLABLE_CAPABILITY));

        fs::write(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), b"tampered").unwrap();
        let lin_bad = discover_installed_worker_state_for_target(
            &dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert!(lin_bad.executable_path.is_none());
        assert!(lin_bad.installable);
        assert!(lin_bad
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_INSTALLABLE_CAPABILITY));
        assert!(!lin_bad
            .capabilities
            .iter()
            .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verified_capability_sets_match_shared_wire_protocol_and_relay_cap() {
        for (platform, caps) in [
            ("win", windows_verified_capabilities()),
            ("mac", macos_verified_capabilities()),
            ("linux", linux_verified_capabilities()),
        ] {
            assert!(
                caps.contains(&REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string()),
                "{platform} must advertise relay.bitrate-cap.v1"
            );
            assert!(
                caps.contains(&REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string()),
                "{platform} must advertise canonical local disclosure capability"
            );
            assert!(
                caps.contains(&REMOTE_DESKTOP_ADAPTER_INPUT.to_string()),
                "{platform} must advertise canonical input capability"
            );
            assert!(
                !caps.iter().any(|c| matches!(
                    c.as_str(),
                    "local_consent"
                        | "capture_privacy"
                        | "input"
                        | "lock_screen"
                        | "canonical_branding"
                        | "local_disclosure"
                        | "signed_account_shell"
                )),
                "{platform} must never emit legacy short adapter names"
            );
            if platform != "win" {
                assert!(
                    !caps.contains(&REMOTE_DESKTOP_CAPABILITY.to_string()),
                    "{platform} must never emit legacy windows capability"
                );
            }
            assert!(caps.len() <= 24, "{platform} caps exceed bridge cap");
        }
    }

    #[test]
    fn legacy_linux_worker_migration_verifies_copies_and_refuses_symlinks_or_overwrite() {
        let dir = std::env::temp_dir().join(format!("rd_lin_mig_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        let legacy_dir = dir
            .join("legacy-root")
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&legacy_dir).unwrap();

        let legacy_bytes = b"legacy-verified-linux-worker".to_vec();
        let legacy_man = serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": legacy_bytes.len(),
                "sha256": sha256_hex(&legacy_bytes),
            },
            "build": { "source": "ci", "version": "0.1.150" },
        });
        fs::write(
            legacy_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
            &legacy_bytes,
        )
        .unwrap();
        fs::write(
            legacy_dir.join(format!(
                "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            )),
            serde_json::to_vec(&legacy_man).unwrap(),
        )
        .unwrap();

        // Missing shared libs must fail closed and migrate nothing
        let discovered_missing_libs = discover_installed_worker_state_for_target_with_legacy(
            &state_dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: false },
            Some(&legacy_dir),
        );
        assert!(discovered_missing_libs.executable_path.is_none());
        assert!(discovered_missing_libs.installable);

        // Verified legacy worker migrates cleanly into state_dir and preserves legacy files
        let discovered = discover_installed_worker_state_for_target_with_legacy(
            &state_dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
            Some(&legacy_dir),
        );
        let dest_bin = state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
            .join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
        assert_eq!(discovered.executable_path, Some(dest_bin.clone()));
        assert_eq!(discovered.installed_version.as_deref(), Some("0.1.150"));
        assert!(!discovered.installable);
        assert!(legacy_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME).exists());

        // Existing verified worker in state_dir is never overwritten by a newer/older legacy copy
        let newer_bytes = b"existing-newer-worker".to_vec();
        let newer_man = serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": newer_bytes.len(),
                "sha256": sha256_hex(&newer_bytes),
            },
            "build": { "source": "ci", "version": "0.1.250" },
        });
        fs::write(&dest_bin, &newer_bytes).unwrap();
        fs::write(
            dest_bin.parent().unwrap().join(format!(
                "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            )),
            serde_json::to_vec(&newer_man).unwrap(),
        )
        .unwrap();
        let migrated_again = migrate_legacy_linux_worker_dir_with(
            &state_dir,
            &legacy_dir,
            "x64",
            &MockLinuxSharedLibVerifier { allow: true },
        )
        .unwrap();
        assert!(!migrated_again, "existing verified worker must not be overwritten");
        assert_eq!(fs::read(&dest_bin).unwrap(), newer_bytes);

        // Even an existing unverified/partial worker directory in state_dir MUST NOT be overwritten
        fs::write(&dest_bin, b"existing-unverified-bytes").unwrap();
        let migrated_over_unverified = migrate_legacy_linux_worker_dir_with(
            &state_dir,
            &legacy_dir,
            "x64",
            &MockLinuxSharedLibVerifier { allow: true },
        )
        .unwrap();
        assert!(
            !migrated_over_unverified,
            "existing worker directory (even unverified) must never be overwritten by auto-migration"
        );
        assert_eq!(fs::read(&dest_bin).unwrap(), b"existing-unverified-bytes");

        // Discovery also must not auto-migrate over an existing broken dir
        let disc_over_existing = discover_installed_worker_state_for_target_with_legacy(
            &state_dir,
            true,
            None,
            "linux",
            "x64",
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
            Some(&legacy_dir),
        );
        assert!(disc_over_existing.executable_path.is_none());
        assert_eq!(fs::read(&dest_bin).unwrap(), b"existing-unverified-bytes");

        // Ensure no staging leftovers remain in sidecar root
        let sidecar_entries: Vec<String> = fs::read_dir(state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!sidecar_entries.iter().any(|n| n.starts_with(".staging-")));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_state = dir.join("sym-state");
            let sym_legacy = dir.join("sym-legacy");
            fs::create_dir_all(&sym_state).unwrap();
            symlink(&legacy_dir, &sym_legacy).unwrap();
            assert!(migrate_legacy_linux_worker_dir_with(
                &sym_state,
                &sym_legacy,
                "x64",
                &MockLinuxSharedLibVerifier { allow: true },
            )
            .is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn bounded_lib_probe_enforces_deadline_on_leaked_pipes_and_caps_output() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("rd_lib_probe_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1. Clean output -> Ok(true); "not found" -> Ok(false); non-zero exit -> Err
        let ok_sh = dir.join("ok.sh");
        fs::write(&ok_sh, "#!/bin/sh\necho 'libX11.so.6 => /usr/lib/libX11.so.6'\n").unwrap();
        fs::set_permissions(&ok_sh, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            run_bounded_lib_probe_with_timeout(
                ok_sh.as_os_str(),
                &[],
                None,
                std::time::Duration::from_secs(2),
                4096,
            ),
            Ok(true)
        );

        let missing_sh = dir.join("missing.sh");
        fs::write(&missing_sh, "#!/bin/sh\necho 'libXtst.so.6 => not found'\n").unwrap();
        fs::set_permissions(&missing_sh, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            run_bounded_lib_probe_with_timeout(
                missing_sh.as_os_str(),
                &[],
                None,
                std::time::Duration::from_secs(2),
                4096,
            ),
            Ok(false)
        );

        let fail_sh = dir.join("fail.sh");
        fs::write(&fail_sh, "#!/bin/sh\nexit 2\n").unwrap();
        fs::set_permissions(&fail_sh, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            run_bounded_lib_probe_with_timeout(
                fail_sh.as_os_str(),
                &[],
                None,
                std::time::Duration::from_secs(2),
                4096,
            ),
            Err("lib_probe_exit:2".to_string())
        );

        // 2. Child exits immediately while grandchild keeps stdout pipe open -> bounded by deadline
        let leak_sh = dir.join("leak.sh");
        fs::write(&leak_sh, "#!/bin/sh\n(sleep 10) &\nexit 0\n").unwrap();
        fs::set_permissions(&leak_sh, fs::Permissions::from_mode(0o755)).unwrap();
        let started = std::time::Instant::now();
        let leak_res = run_bounded_lib_probe_with_timeout(
            leak_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_millis(150),
            4096,
        );
        assert_eq!(leak_res, Err("lib_probe_timeout".to_string()));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "leaked pipe must return promptly within unified deadline, took {:?}",
            started.elapsed()
        );

        // 3. Hanging child -> bounded timeout
        let hang_sh = dir.join("hang.sh");
        fs::write(&hang_sh, "#!/bin/sh\nsleep 10\n").unwrap();
        fs::set_permissions(&hang_sh, fs::Permissions::from_mode(0o755)).unwrap();
        let started_hang = std::time::Instant::now();
        let hang_res = run_bounded_lib_probe_with_timeout(
            hang_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_millis(150),
            4096,
        );
        assert_eq!(hang_res, Err("lib_probe_timeout".to_string()));
        assert!(started_hang.elapsed() < std::time::Duration::from_secs(2));

        // 4. Oversized output -> capped and rejected cleanly without unbounded allocation
        let flood_sh = dir.join("flood.sh");
        fs::write(&flood_sh, "#!/bin/sh\ndd if=/dev/zero bs=1024 count=32 2>/dev/null | tr '\\0' 'A'\n").unwrap();
        fs::set_permissions(&flood_sh, fs::Permissions::from_mode(0o755)).unwrap();
        let flood_res = run_bounded_lib_probe_with_timeout(
            flood_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_secs(2),
            1024,
        );
        assert_eq!(flood_res, Err("lib_probe_output_exceeded".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn linux_install_validates_shared_libs_before_commit_and_preserves_existing_worker() {
        let dir = std::env::temp_dir().join(format!("rd_lin_inst_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let new_bytes = b"new-linux-worker-v2".to_vec();
        let new_sha = sha256_hex(&new_bytes);
        let new_manifest = serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": new_bytes.len(),
                "sha256": new_sha,
            },
            "build": { "source": "ci", "version": "0.1.300" },
        }))
        .unwrap();

        let serve_once = |manifest_bytes: Vec<u8>, bin_bytes: Vec<u8>| async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                for _ in 0..2 {
                    if let Ok((mut sock, _)) = listener.accept().await {
                        let mut buf = [0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let body = if req.contains("asset=remote-desktop-worker-manifest") {
                            &manifest_bytes
                        } else {
                            &bin_bytes
                        };
                        let sha = sha256_hex(body);
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nConnection: close\r\n\r\n",
                            body.len(),
                            sha,
                            body.len(),
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(body).await;
                    }
                }
            });
            addr
        };

        // Pre-seed an existing working v0.1.100 installation
        let sidecar_root = dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let worker_dir = sidecar_root.join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
        fs::create_dir_all(&worker_dir).unwrap();
        let old_bytes = b"existing-linux-worker-v1".to_vec();
        let old_manifest = serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": old_bytes.len(),
                "sha256": sha256_hex(&old_bytes),
            },
            "build": { "source": "ci", "version": "0.1.100" },
        }))
        .unwrap();
        fs::write(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), &old_bytes).unwrap();
        fs::write(
            worker_dir.join(format!(
                "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
            )),
            &old_manifest,
        )
        .unwrap();

        let cred_for = |addr: std::net::SocketAddr| ControlledNodeCredential {
            version: 2,
            server_id: "srv_lin".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };

        // 1. Failing shared-lib check on staged artifact must fail closed, return VERIFICATION_FAILED,
        // preserve existing v0.1.100 bytes, and leave zero staging residue.
        let addr_fail = serve_once(new_manifest.clone(), new_bytes.clone()).await;
        let fail_outcome = install_or_refresh_platform_worker_cancellable_for_target_with(
            &dir,
            &cred_for(addr_fail),
            Some("0.1.100"),
            "linux",
            "x64",
            &|| false,
            &MockLinuxSharedLibVerifier { allow: false },
        )
        .await;
        assert!(!fail_outcome.updated);
        assert_eq!(
            fail_outcome.install_error_code,
            Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED)
        );
        assert_eq!(
            fs::read(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)).unwrap(),
            old_bytes,
            "existing worker must be preserved when staged shared-lib verification fails"
        );
        let leftovers_fail: Vec<String> = fs::read_dir(&sidecar_root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers_fail, vec![REMOTE_DESKTOP_LINUX_PLATFORM_DIR.to_string()]);

        // 2. Passing shared-lib check atomically publishes v0.1.300 with zero staging/backup residue.
        let addr_ok = serve_once(new_manifest, new_bytes.clone()).await;
        let ok_outcome = install_or_refresh_platform_worker_cancellable_for_target_with(
            &dir,
            &cred_for(addr_ok),
            Some("0.1.100"),
            "linux",
            "x64",
            &|| false,
            &MockLinuxSharedLibVerifier { allow: true },
        )
        .await;
        assert!(ok_outcome.updated);
        assert_eq!(ok_outcome.installed_version.as_deref(), Some("0.1.300"));
        assert!(ok_outcome.install_error_code.is_none());
        assert_eq!(
            fs::read(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)).unwrap(),
            new_bytes
        );
        let leftovers_ok: Vec<String> = fs::read_dir(&sidecar_root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers_ok, vec![REMOTE_DESKTOP_LINUX_PLATFORM_DIR.to_string()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancellable_install_aborts_before_writing_state_dir() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!("rd_cancel_inst_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
        let sha = sha256_hex(&good_archive);
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_srv = Arc::clone(&cancelled);

        let first_archive = good_archive.clone();
        let first_sha = sha.clone();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                // Flip cancellation before completing response so download/write aborts cleanly
                cancelled_srv.store(true, Ordering::Release);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                    first_archive.len(),
                    first_sha,
                    first_archive.len(),
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&first_archive).await;
            }
        });

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let is_cancelled = || cancelled.load(Ordering::Acquire);
        let outcome =
            install_or_refresh_platform_worker_cancellable(&dir, &cred, None, &is_cancelled).await;
        assert!(!outcome.updated);
        assert_eq!(outcome.reason, "session_revoked");
        assert!(!dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).exists());

        for (os, arch) in [("mac", "arm64"), ("linux", "x64"), ("win", "x64")] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let payload = good_archive.clone();
            let payload_sha = sha.clone();
            let target_cancelled = Arc::new(AtomicBool::new(false));
            let target_cancelled_srv = Arc::clone(&target_cancelled);

            tokio::spawn(async move {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    target_cancelled_srv.store(true, Ordering::Release);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                        payload.len(),
                        payload_sha,
                        payload.len(),
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.write_all(&payload).await;
                }
            });

            let mut target_cred = cred.clone();
            target_cred.server_url = format!("http://{addr}");
            let is_target_cancelled = || target_cancelled.load(Ordering::Acquire);
            let target_outcome = install_or_refresh_platform_worker_cancellable_for_target(
                &dir,
                &target_cred,
                None,
                os,
                arch,
                &is_target_cancelled,
            )
            .await;
            assert!(!target_outcome.updated, "{os}/{arch} should not update");
            assert_eq!(target_outcome.reason, "session_revoked", "{os}/{arch} failed");
            assert!(!dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).exists());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verified_capability_sets_include_auto_unlock_across_all_platforms() {
        assert!(windows_verified_capabilities()
            .iter()
            .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
        assert!(macos_verified_capabilities()
            .iter()
            .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
        assert!(linux_verified_capabilities()
            .iter()
            .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
    }

    #[test]
    fn verified_capability_sets_include_local_consent_across_all_platforms() {
        for (name, caps) in [
            ("windows", windows_verified_capabilities()),
            ("macos", macos_verified_capabilities()),
            ("linux", linux_verified_capabilities()),
        ] {
            assert!(
                caps.iter().any(|c| c == REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT),
                "{name} must advertise {REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT}"
            );
            assert!(
                caps.len() <= 24,
                "{name} capability count {} exceeds 24",
                caps.len()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_selectors_are_0644_while_secrets_stay_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rd_perms_{}", Uuid::new_v4()));
        let store_root = dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).join("darwin-arm64");
        let releases_dir = store_root.join("releases");
        let rel_dir = releases_dir.join("sha256-test");
        fs::create_dir_all(&rel_dir).unwrap();
        fs::set_permissions(&store_root, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&releases_dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&rel_dir, fs::Permissions::from_mode(0o700)).unwrap();

        let cred_file = dir.join("credential.json");
        let pf_file = dir.join("port-forward-identity.json");
        let unlock_dir = dir.join("remote-desktop-unlock");
        let unlock_file = unlock_dir.join("sign-in-secret");
        atomic_write_bytes(&cred_file, b"{}", false).unwrap();
        atomic_write_bytes(&pf_file, b"{}", false).unwrap();
        fs::create_dir_all(&unlock_dir).unwrap();
        fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o700)).unwrap();
        atomic_write_bytes(&unlock_file, b"secret", false).unwrap();

        let current_sel = store_root.join("current");
        let lkg_sel = store_root.join("last-known-good");
        let manifest = rel_dir.join(REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME);
        atomic_write_bytes_with_mode(&current_sel, b"sha256-test\n", 0o644).unwrap();
        atomic_write_bytes_with_mode(&lkg_sel, b"sha256-prev\n", 0o644).unwrap();
        atomic_write_bytes(&manifest, b"{}", false).unwrap();

        ensure_macos_store_permissions(&dir, &store_root, &releases_dir, Some(&rel_dir));

        assert_eq!(
            fs::metadata(&current_sel).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(
            fs::metadata(&lkg_sel).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(
            fs::metadata(&manifest).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(
            fs::metadata(&store_root).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&releases_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&rel_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&cred_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&pf_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&unlock_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&unlock_file).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn macos_store_permissions_upgrade_0700_imcodes_parent_and_reject_unsafe_parents() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = std::env::temp_dir().join(format!("rd_parent_perms_{}", Uuid::new_v4()));
        let imcodes_parent = root.join("imcodes");
        let state_dir = imcodes_parent.join("node");
        let store_root = state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let releases_dir = store_root.join("releases");
        let rel_dir = releases_dir.join("sha256-test");
        fs::create_dir_all(&rel_dir).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&imcodes_parent, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();

        let cred_file = state_dir.join("credential.json");
        atomic_write_bytes(&cred_file, b"{}", false).unwrap();

        ensure_macos_store_permissions(&state_dir, &store_root, &releases_dir, Some(&rel_dir));

        assert_eq!(
            fs::metadata(&imcodes_parent).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(
            fs::metadata(&cred_file).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // System-named parent dir (e.g. "etc") and explicit system paths must never be modified.
        let etc_parent = root.join("etc");
        let etc_state_dir = etc_parent.join("node");
        let etc_store = etc_state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let etc_releases = etc_store.join("releases");
        fs::create_dir_all(&etc_releases).unwrap();
        fs::set_permissions(&etc_parent, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&etc_state_dir, fs::Permissions::from_mode(0o700)).unwrap();

        ensure_macos_store_permissions(&etc_state_dir, &etc_store, &etc_releases, None);

        assert_eq!(
            fs::metadata(&etc_parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&etc_state_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert!(!is_safe_macos_state_parent_candidate(Path::new("/")));
        assert!(!is_safe_macos_state_parent_candidate(Path::new("/etc")));
        assert!(!is_safe_macos_state_parent_candidate(Path::new("/private/etc")));
        assert!(!is_safe_macos_state_parent_candidate(Path::new("/tmp")));
        assert!(!is_safe_macos_state_parent_candidate(Path::new("/Users")));

        // Group/world-writable parent must not be modified.
        fs::set_permissions(&imcodes_parent, fs::Permissions::from_mode(0o775)).unwrap();
        ensure_macos_store_permissions(&state_dir, &store_root, &releases_dir, Some(&rel_dir));
        assert_eq!(
            fs::metadata(&imcodes_parent).unwrap().permissions().mode() & 0o777,
            0o775
        );

        // Symlink parent named "imcodes" must be rejected and target left untouched.
        let real_target = root.join("target_0700");
        let sym_root = root.join("sym_case");
        fs::create_dir_all(real_target.join("node")).unwrap();
        fs::create_dir_all(&sym_root).unwrap();
        fs::set_permissions(&sym_root, fs::Permissions::from_mode(0o755)).unwrap();
        let sym_imcodes = sym_root.join("imcodes");
        symlink(&real_target, &sym_imcodes).unwrap();
        fs::set_permissions(&real_target, fs::Permissions::from_mode(0o700)).unwrap();
        let sym_state = sym_imcodes.join("node");
        let sym_store = sym_state
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let sym_releases = sym_store.join("releases");
        fs::create_dir_all(&sym_releases).unwrap();

        ensure_macos_store_permissions(&sym_state, &sym_store, &sym_releases, None);

        assert_eq!(
            fs::metadata(&real_target).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Untrusted group/world-writable non-sticky upper dir must reject parent chmod even if imcodes is 0700 owned by euid.
        let writable_upper = root.join("untrusted_writable_upper");
        let writable_imcodes = writable_upper.join("imcodes");
        let writable_state = writable_imcodes.join("node");
        let writable_store = writable_state
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let writable_releases = writable_store.join("releases");
        fs::create_dir_all(&writable_releases).unwrap();
        fs::set_permissions(&writable_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&writable_state, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&writable_upper, fs::Permissions::from_mode(0o775)).unwrap();

        ensure_macos_store_permissions(&writable_state, &writable_store, &writable_releases, None);

        assert_eq!(
            fs::metadata(&writable_imcodes).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Symlink ancestor above "imcodes" must be rejected and real target left untouched.
        let real_upper = root.join("real_upper");
        let real_upper_imcodes = real_upper.join("imcodes");
        let real_upper_state = real_upper_imcodes.join("node");
        let real_upper_store = real_upper_state
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let real_upper_releases = real_upper_store.join("releases");
        fs::create_dir_all(&real_upper_releases).unwrap();
        fs::set_permissions(&real_upper, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&real_upper_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
        let sym_upper = root.join("sym_upper");
        symlink(&real_upper, &sym_upper).unwrap();
        let sym_upper_state = sym_upper.join("imcodes").join("node");
        let sym_upper_store = sym_upper_state
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("darwin-arm64");
        let sym_upper_releases = sym_upper_store.join("releases");

        ensure_macos_store_permissions(&sym_upper_state, &sym_upper_store, &sym_upper_releases, None);

        assert_eq!(
            fs::metadata(&real_upper_imcodes).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Post-open replacement race: after opening the directory descriptor, swapping the path
        // to a symlink pointing to victim_0700 must never fchmod victim_0700.
        let race_root = root.join("race_case");
        let race_imcodes = race_root.join("imcodes");
        let race_moved = race_root.join("imcodes_original");
        let race_victim = race_root.join("victim_0700");
        fs::create_dir_all(&race_imcodes).unwrap();
        fs::create_dir_all(&race_victim).unwrap();
        fs::set_permissions(&race_root, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&race_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&race_victim, fs::Permissions::from_mode(0o700)).unwrap();
        let euid = unsafe { libc::geteuid() };
        let ok = ensure_trusted_owned_dir_0755_with_hook(&race_imcodes, euid, true, || {
            fs::rename(&race_imcodes, &race_moved).unwrap();
            symlink(&race_victim, &race_imcodes).unwrap();
        });
        assert!(ok);
        assert_eq!(
            fs::metadata(&race_victim).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&race_moved).unwrap().permissions().mode() & 0o777,
            0o755
        );

        // System-directory inode rejection bound to stat/fstat inode check, and trailing file symlink refusal.
        let mut etc_st: libc::stat = unsafe { std::mem::zeroed() };
        let c_etc = std::ffi::CString::new("/etc").unwrap();
        if unsafe { libc::stat(c_etc.as_ptr(), &mut etc_st) } == 0 {
            assert!(is_forbidden_system_dir_inode(etc_st.st_dev, etc_st.st_ino));
        }
        let secret_target = root.join("secret_0600");
        let symlink_selector = root.join("selector_link");
        atomic_write_bytes(&secret_target, b"secret", false).unwrap();
        symlink(&secret_target, &symlink_selector).unwrap();
        set_unix_file_mode_if_non_symlink(&symlink_selector, 0o644);
        assert_eq!(
            fs::metadata(&secret_target).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // FIFOs passed as directory or regular-file targets must return immediately without blocking and keep their mode.
        let fifo_root = root.join("fifo_case");
        fs::create_dir_all(&fifo_root).unwrap();
        fs::set_permissions(&fifo_root, fs::Permissions::from_mode(0o755)).unwrap();
        let fifo_dir = fifo_root.join("fifo_dir");
        let fifo_file = fifo_root.join("fifo_file");
        let c_fifo_dir = std::ffi::CString::new(fifo_dir.as_os_str().as_encoded_bytes()).unwrap();
        let c_fifo_file = std::ffi::CString::new(fifo_file.as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_fifo_dir.as_ptr(), 0o600) }, 0);
        assert_eq!(unsafe { libc::mkfifo(c_fifo_file.as_ptr(), 0o600) }, 0);
        fs::set_permissions(&fifo_dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&fifo_file, fs::Permissions::from_mode(0o600)).unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let fifo_root_bg = fifo_root.clone();
        let fifo_dir_bg = fifo_dir.clone();
        let fifo_file_bg = fifo_file.clone();
        let bg = std::thread::spawn(move || {
            set_unix_dir_mode_if_non_symlink(&fifo_dir_bg, 0o755);
            set_unix_file_mode_if_non_symlink(&fifo_file_bg, 0o644);
            ensure_macos_store_permissions(&fifo_root_bg, &fifo_dir_bg, &fifo_dir_bg, Some(&fifo_dir_bg));
            let _ = tx.send(());
        });
        assert!(
            rx.recv_timeout(Duration::from_secs(2)).is_ok(),
            "FIFO permission check blocked past timeout"
        );
        bg.join().unwrap();
        assert_eq!(
            fs::metadata(&fifo_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&fifo_file).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn open_trusted_owned_dir_nofollow_accepts_top_level_symlink_enotdir_and_eloop_but_rejects_regular_files_and_nested_symlinks() {
        use std::ffi::OsStr;
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = std::env::temp_dir().join(format!("rd_top_sym_{}", Uuid::new_v4()));
        let private_dir = root.join("private");
        let target_parent = private_dir.join("etc");
        let imcodes_dir = target_parent.join("imcodes");
        fs::create_dir_all(&imcodes_dir).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&target_parent, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&imcodes_dir, fs::Permissions::from_mode(0o700)).unwrap();

        let top_symlink = root.join("etc");
        symlink("private/etc", &top_symlink).unwrap();

        let regular_file = root.join("regular_top");
        atomic_write_bytes(&regular_file, b"not_a_dir", false).unwrap();

        let nested_parent = root.join("nested_parent");
        fs::create_dir_all(&nested_parent).unwrap();
        fs::set_permissions(&nested_parent, fs::Permissions::from_mode(0o755)).unwrap();
        let nested_symlink = nested_parent.join("sym");
        symlink(&target_parent, &nested_symlink).unwrap();

        let euid = unsafe { libc::geteuid() };

        // 1. Top-level symlink when openat(O_DIRECTORY | O_NOFOLLOW) returns ELOOP (Linux) succeeds.
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let segs_top = [OsStr::new("etc"), OsStr::new("imcodes")];
        let opened_eloop = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_top,
            euid,
            euid,
            false,
            open_dir_fd_at,
        );
        assert!(opened_eloop.is_some(), "top-level symlink must succeed on ELOOP");

        // 2. Top-level symlink when openat(O_DIRECTORY | O_NOFOLLOW) returns ENOTDIR (macOS XNU) succeeds.
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let opened_enotdir = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_top,
            euid,
            euid,
            false,
            |pfd, rel, nofollow| {
                if nofollow && rel == OsStr::new("etc") {
                    return Err(std::io::Error::from_raw_os_error(libc::ENOTDIR));
                }
                open_dir_fd_at(pfd, rel, nofollow)
            },
        );
        assert!(opened_enotdir.is_some(), "top-level symlink must succeed when kernel returns ENOTDIR");

        // 3. Regular file at idx == 0 returns ENOTDIR from kernel and MUST be rejected by fstatat S_IFLNK check.
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let segs_reg = [OsStr::new("regular_top"), OsStr::new("imcodes")];
        let opened_reg = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_reg,
            euid,
            euid,
            false,
            open_dir_fd_at,
        );
        assert!(opened_reg.is_none(), "regular file at idx == 0 must be rejected");

        // 4. Top-level symlink whose uid != top_symlink_uid (e.g. non-root symlink when root=0 expected) is rejected.
        if euid != 0 {
            let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
            let opened_wrong_uid = open_trusted_owned_dir_nofollow_from(
                r_fd,
                &segs_top,
                euid,
                0,
                false,
                open_dir_fd_at,
            );
            assert!(opened_wrong_uid.is_none(), "non-root top-level symlink must be rejected when top_symlink_uid == 0");
        }

        // 5. Top-level symlink as the trailing (is_last == true) segment must be rejected.
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let segs_last_sym = [OsStr::new("etc")];
        let opened_last_sym = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_last_sym,
            euid,
            euid,
            false,
            open_dir_fd_at,
        );
        assert!(opened_last_sym.is_none(), "trailing symlink at idx == 0 must be rejected");

        // 6. Non-top-level (idx > 0) symlink must be rejected regardless of ELOOP or ENOTDIR.
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let segs_nested = [OsStr::new("nested_parent"), OsStr::new("sym"), OsStr::new("imcodes")];
        let opened_nested_eloop = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_nested,
            euid,
            euid,
            false,
            open_dir_fd_at,
        );
        assert!(opened_nested_eloop.is_none(), "idx > 0 symlink must be rejected on ELOOP");

        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let opened_nested_enotdir = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_nested,
            euid,
            euid,
            false,
            |pfd, rel, nofollow| {
                if nofollow && rel == OsStr::new("sym") {
                    return Err(std::io::Error::from_raw_os_error(libc::ENOTDIR));
                }
                open_dir_fd_at(pfd, rel, nofollow)
            },
        );
        assert!(opened_nested_enotdir.is_none(), "idx > 0 symlink must be rejected on ENOTDIR");

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    fn wait_for_pid_file(pid_file: &Path, timeout: Duration) -> i32 {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if let Ok(raw) = fs::read_to_string(pid_file) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    return pid;
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("timed out waiting for pid_file at {}", pid_file.display());
    }

    #[cfg(unix)]
    fn assert_pid_file_not_alive_if_present(pid_file: &Path) {
        if let Ok(raw) = fs::read_to_string(pid_file) {
            if let Ok(pid) = raw.trim().parse::<i32>() {
                assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn bounded_command_kills_hanging_subprocess_and_staging_guard_cleans_up() {
        let dir = std::env::temp_dir().join(format!("rd_bounded_cmd_{}", Uuid::new_v4()));
        let stage_dir = dir.join(".staging-test");
        fs::create_dir_all(&stage_dir).unwrap();
        let pid_tmp = dir.join("child.pid.tmp");
        let pid_file = dir.join("child.pid");
        let start = std::time::Instant::now();
        {
            let _guard = StagingDirGuard::new(stage_dir.clone());
            let script = format!(
                "printf '%s\\n' \"$$\" > '{}' && mv '{}' '{}' && exec sleep 30",
                pid_tmp.display(),
                pid_tmp.display(),
                pid_file.display()
            );
            let res = run_bounded_command_with_timeout(
                std::ffi::OsStr::new("sh"),
                &[std::ffi::OsStr::new("-c"), std::ffi::OsStr::new(&script)],
                None,
                Duration::from_millis(500),
                4096,
            );
            assert!(matches!(res, Err(BoundedCommandError::Timeout)));
            assert!(start.elapsed() < Duration::from_secs(3));
        }
        assert!(!stage_dir.exists());
        assert_pid_file_not_alive_if_present(&pid_file);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn macos_codesign_verifier_times_out_on_hanging_codesign_subprocess() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("rd_codesign_timeout_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_codesign = dir.join("fake-codesign.sh");
        fs::write(&fake_codesign, "#!/bin/sh\nsleep 30\n").unwrap();
        fs::set_permissions(&fake_codesign, fs::Permissions::from_mode(0o755)).unwrap();
        let dummy = dir.join("worker");
        fs::write(&dummy, b"stub").unwrap();

        let start = std::time::Instant::now();
        let err = verify_macos_component_with_program(
            fake_codesign.as_os_str(),
            &dummy,
            "TEAM123",
            "identifier \"dev.imcodes\"",
            Duration::from_millis(150),
            &WorkerInstallCancelContext::never(),
        )
        .unwrap_err();
        assert_eq!(err, "codesign_verify_timeout");
        assert!(start.elapsed() < Duration::from_secs(3));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_extract_blocking_timeout_transfers_no_ownership_and_cleans_after_safe_exit() {
        struct BlockingFakeVerifier {
            staging_dir: PathBuf,
            entered: std::sync::Arc<tokio::sync::Notify>,
            cancel: WorkerInstallCancelContext,
        }

        impl MacosCodeSignVerifier for BlockingFakeVerifier {
            fn verify_component(
                &self,
                path: &Path,
                _expected_team_id: &str,
                _expected_designated_requirement: &str,
            ) -> Result<(), String> {
                assert!(self.staging_dir.is_dir());
                assert!(path.is_file());
                self.entered.notify_one();
                let res = run_bounded_command_with_timeout_cancellable(
                    std::ffi::OsStr::new("sh"),
                    &[
                        std::ffi::OsStr::new("-c"),
                        std::ffi::OsStr::new("exec sleep 30"),
                    ],
                    None,
                    Duration::from_secs(30),
                    4096,
                    Some(&self.cancel),
                );
                match res {
                    Err(BoundedCommandError::Cancelled | BoundedCommandError::Timeout) => {
                        Err("fake_codesign_cancelled_or_timed_out".to_string())
                    }
                    other => panic!("expected cancel/timeout, got {}", other.is_ok()),
                }
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_mac_blk_timeout_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let staging_dir = dir.join("releases").join(".staging-timeout");
        let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let entered = std::sync::Arc::new(tokio::sync::Notify::new());
        let done = std::sync::Arc::new(tokio::sync::Notify::new());

        let staging_for_blocking = staging_dir.clone();
        let entered_for_blocking = entered.clone();
        let done_for_blocking = done.clone();
        let cancel_ctx = WorkerInstallCancelContext::new(
            cancel_flag.clone(),
            Some(std::time::Instant::now() + Duration::from_secs(30)),
        );
        let handle = tokio::task::spawn_blocking(move || {
            let verifier = BlockingFakeVerifier {
                staging_dir: staging_for_blocking.clone(),
                entered: entered_for_blocking,
                cancel: cancel_ctx.clone(),
            };
            let res = parse_and_extract_macos_component_set_staged(
                &good_archive,
                Some("arm64"),
                &staging_for_blocking,
                &verifier,
                &cancel_ctx,
            );
            done_for_blocking.notify_one();
            res.map(|(m, sha, _guard)| (m, sha))
        });

        let start = std::time::Instant::now();
        let timed_out = tokio::time::timeout(Duration::from_millis(120), async {
            let _cancel_on_drop = CancelOnDrop(cancel_flag.clone());
            entered.notified().await;
            let _ = handle.await;
        })
        .await;
        assert!(timed_out.is_err());
        assert!(start.elapsed() < Duration::from_secs(3));
        assert!(cancel_flag.load(std::sync::atomic::Ordering::Acquire));

        // Wait for the blocking unpack task to unwind safely; it retains StagingDirGuard
        // until exit so no premature deletion or post-exit recreation occurs.
        done.notified().await;
        tokio::task::yield_now().await;
        assert!(!staging_dir.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn windows_authenticode_verifier_respects_install_deadline_and_cancel() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("rd_win_auth_deadline_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // Build minimal PE with an embedded PKCS#7 certificate directory entry (wCertificateType = 0x0002)
        // so verify_windows_pe_has_pkcs_signature passes and verification enters the external PowerShell probe.
        let mut pe = vec![0u8; 512];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        pe[0x80 + 20..0x80 + 22].copy_from_slice(&240u16.to_le_bytes());
        pe[0x80 + 24..0x80 + 26].copy_from_slice(&0x020bu16.to_le_bytes());
        let cert_dd = 0x80 + 24 + 112 + 32;
        pe[cert_dd..cert_dd + 4].copy_from_slice(&0x180u32.to_le_bytes());
        pe[cert_dd + 4..cert_dd + 8].copy_from_slice(&16u32.to_le_bytes());
        pe[0x180 + 6..0x180 + 8].copy_from_slice(&0x0002u16.to_le_bytes());
        let fake_exe = dir.join("imcodes-remote-desktop.exe");
        fs::write(&fake_exe, &pe).unwrap();

        // Also verify artifact.rs shares the upgrade.rs pin-gated Authenticode script helper.
        let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";
        let ps_unpinned = crate::upgrade::windows_authenticode_trust_ps_script_with_pin(
            &fake_exe,
            &"a".repeat(64),
            Some(pin),
        );
        assert!(!ps_unpinned.contains("TrustedPeople"));
        let ps_pinned =
            crate::upgrade::windows_authenticode_trust_ps_script_with_pin(&fake_exe, pin, Some(pin));
        assert!(ps_pinned.contains("TrustedPeople"));
        assert!(ps_pinned.contains("TrustedPublisher"));

        let fake_ps = dir.join("fake-powershell.sh");
        let pid_tmp = dir.join("ps.pid.tmp");
        let pid_file = dir.join("ps.pid");
        fs::write(
            &fake_ps,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$$\" > '{}' && mv '{}' '{}'\nexec sleep 30\n",
                pid_tmp.display(),
                pid_tmp.display(),
                pid_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_ps, fs::Permissions::from_mode(0o755)).unwrap();

        // Deterministic cancel-after-startup check: wait for atomic pid_file, cancel, verify child killed.
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel_ctx_sync = WorkerInstallCancelContext::new(
            std::sync::Arc::clone(&cancel_flag),
            Some(std::time::Instant::now() + Duration::from_secs(5)),
        );
        let fake_ps_clone = fake_ps.clone();
        let fake_exe_clone = fake_exe.clone();
        let expected_sha = "a".repeat(64);
        let cancel_start = std::time::Instant::now();
        let handle = std::thread::spawn(move || {
            verify_windows_authenticode_with_program(
                fake_ps_clone.as_os_str(),
                &fake_exe_clone,
                &expected_sha,
                Duration::from_secs(30),
                &cancel_ctx_sync,
            )
        });
        let spawned_pid = wait_for_pid_file(&pid_file, Duration::from_secs(3));
        cancel_flag.store(true, std::sync::atomic::Ordering::SeqCst);
        let cancel_err = handle.join().unwrap().unwrap_err();
        assert_eq!(cancel_err, "authenticode_timeout");
        assert!(cancel_start.elapsed() < Duration::from_secs(3));
        assert_ne!(unsafe { libc::kill(spawned_pid, 0) }, 0);
        let _ = fs::remove_file(&pid_file);

        // Short 120ms deadline check: must time out cleanly without panicking if sh has not written pid_file yet.
        let cancel_ctx = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(std::time::Instant::now() + Duration::from_millis(120)),
        );
        let start = std::time::Instant::now();
        let err = verify_windows_authenticode_with_program(
            fake_ps.as_os_str(),
            &fake_exe,
            &"a".repeat(64),
            Duration::from_secs(30),
            &cancel_ctx,
        )
        .unwrap_err();
        assert_eq!(err, "authenticode_timeout");
        assert!(start.elapsed() < Duration::from_secs(3));
        assert_pid_file_not_alive_if_present(&pid_file);

        // Positive and negative subprocess verification paths through verify_windows_authenticode_with_program:
        let active_ctx = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(std::time::Instant::now() + Duration::from_secs(5)),
        );
        let ok_ps = dir.join("ok-ps.sh");
        fs::write(&ok_ps, format!("#!/bin/sh\necho '{}'\n", pin)).unwrap();
        fs::set_permissions(&ok_ps, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            verify_windows_authenticode_with_program(
                ok_ps.as_os_str(),
                &fake_exe,
                pin,
                Duration::from_secs(5),
                &active_ctx,
            ),
            Ok(())
        );
        let mismatch_err = verify_windows_authenticode_with_program(
            ok_ps.as_os_str(),
            &fake_exe,
            &"b".repeat(64),
            Duration::from_secs(5),
            &active_ctx,
        )
        .unwrap_err();
        assert!(mismatch_err.starts_with("authenticode_signer_mismatch:"));

        let fail_ps = dir.join("fail-ps.sh");
        fs::write(&fail_ps, "#!/bin/sh\nexit 11\n").unwrap();
        fs::set_permissions(&fail_ps, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            verify_windows_authenticode_with_program(
                fail_ps.as_os_str(),
                &fake_exe,
                pin,
                Duration::from_secs(5),
                &active_ctx,
            )
            .unwrap_err(),
            "authenticode_signature_invalid"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_shared_lib_verifier_and_final_commit_respect_install_deadline() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("rd_linux_deadline_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1. Subprocess dependency probe obeys outer WorkerInstallCancelContext cancel & deadline (< 1s vs 2s fixed cap)
        let fake_ldd = dir.join("fake-ldd.sh");
        let pid_tmp = dir.join("ldd.pid.tmp");
        let pid_file = dir.join("ldd.pid");
        fs::write(
            &fake_ldd,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$$\" > '{}' && mv '{}' '{}'\nexec sleep 30\n",
                pid_tmp.display(),
                pid_tmp.display(),
                pid_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_ldd, fs::Permissions::from_mode(0o755)).unwrap();
        let dummy_bin = dir.join("worker");
        fs::write(&dummy_bin, b"elf-stub").unwrap();

        // Deterministic cancel-after-startup check: wait for atomic pid_file, cancel, verify child killed.
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel_ctx_sync = WorkerInstallCancelContext::new(
            std::sync::Arc::clone(&cancel_flag),
            Some(std::time::Instant::now() + Duration::from_secs(5)),
        );
        let fake_ldd_clone = fake_ldd.clone();
        let dummy_bin_clone = dummy_bin.clone();
        let cancel_start = std::time::Instant::now();
        let handle = std::thread::spawn(move || {
            verify_linux_shared_libs_with_program(
                fake_ldd_clone.as_os_str(),
                &dummy_bin_clone,
                LINUX_LIB_PROBE_TIMEOUT,
                &cancel_ctx_sync,
            )
        });
        let spawned_pid = wait_for_pid_file(&pid_file, Duration::from_secs(3));
        cancel_flag.store(true, std::sync::atomic::Ordering::SeqCst);
        let cancel_err = handle.join().unwrap().unwrap_err();
        assert_eq!(cancel_err, "linux_worker_ldd_failed:lib_probe_timeout");
        assert!(cancel_start.elapsed() < Duration::from_secs(3));
        assert_ne!(unsafe { libc::kill(spawned_pid, 0) }, 0);
        let _ = fs::remove_file(&pid_file);

        // Short 120ms deadline check: must time out cleanly without panicking if sh has not written pid_file yet.
        let cancel_ctx = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(std::time::Instant::now() + Duration::from_millis(120)),
        );
        let start = std::time::Instant::now();
        let err = verify_linux_shared_libs_with_program(
            fake_ldd.as_os_str(),
            &dummy_bin,
            LINUX_LIB_PROBE_TIMEOUT,
            &cancel_ctx,
        )
        .unwrap_err();
        assert_eq!(err, "linux_worker_ldd_failed:lib_probe_timeout");
        assert!(start.elapsed() < Duration::from_millis(1200));
        assert_pid_file_not_alive_if_present(&pid_file);

        // 2. Final commit check rejects expired deadline even when verifier succeeds, and cleans staging
        let worker_bytes = b"valid-linux-worker-binary";
        let manifest_json = serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": worker_bytes.len(),
                "sha256": sha256_hex(worker_bytes),
            },
            "build": { "source": "ci", "version": "0.1.999" },
        }))
        .unwrap();
        let manifest_name = format!(
            "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let wb = worker_bytes.to_vec();
                let mb = manifest_json.clone();
                let mname = manifest_name.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("");
                    let (status, filename, body) =
                        if path.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                            ("200 OK", mname, mb)
                        } else if path.contains(ASSET_REMOTE_DESKTOP_WORKER) {
                            ("200 OK", REMOTE_DESKTOP_LINUX_WORKER_FILENAME.to_string(), wb)
                        } else {
                            ("404 Not Found", String::new(), Vec::new())
                        };
                    let sha = sha256_hex(&body);
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {filename}\r\nX-IMCodes-Node-Artifact-Version: 0.1.999\r\nConnection: close\r\n\r\n",
                        body.len(),
                        body.len(),
                    );
                    let _ = sock.write_all(header.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        struct DeadlineBlockingVerifier {
            delay: Duration,
        }
        impl LinuxSharedLibVerifier for DeadlineBlockingVerifier {
            fn verify(&self, _bin_path: &Path) -> Result<(), String> {
                std::thread::sleep(self.delay);
                Ok(())
            }
        }

        let state_dir = dir.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_test".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok_test".into(),
            install_id: "inst_test".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let deadline = std::time::Instant::now() + Duration::from_millis(80);
        let outcome = install_or_refresh_platform_worker_core(
            &state_dir,
            &cred,
            None,
            None,
            "linux",
            "x64",
            &|| false,
            Some(&DeadlineBlockingVerifier {
                delay: Duration::from_millis(120),
            }),
            cancel_flag,
            Some(deadline),
        )
        .await;
        assert!(!outcome.updated);
        assert_eq!(outcome.reason, "session_revoked");
        assert!(
            !state_dir
                .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
                .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
                .exists()
        );
        let entries: Vec<String> = fs::read_dir(state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!entries.iter().any(|n| n.starts_with(".staging-linux-")));

        server_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn worker_install_cancel_context_child_scope_isolates_drop_from_parent_and_propagates_parent_cancel() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let parent_flag = std::sync::Arc::new(AtomicBool::new(false));
        let parent = WorkerInstallCancelContext::new(std::sync::Arc::clone(&parent_flag), None);

        // 1. Disarming child scope keeps both child and parent uncancelled.
        let (child1, mut guard1) = parent.child_scope();
        assert!(!child1.is_cancelled());
        guard1.disarm();
        drop(guard1);
        assert!(!parent.is_cancelled());

        // 2. Dropping child2 WITHOUT disarming cancels only child2; parent stays false and child3 works.
        let (child2, guard2) = parent.child_scope();
        drop(guard2);
        assert!(child2.is_cancelled());
        assert!(!parent.is_cancelled());
        assert!(!parent_flag.load(Ordering::Acquire));

        let (child3, mut guard3) = parent.child_scope();
        assert!(!child3.is_cancelled());

        // 3. Flipping parent cancels child3 immediately.
        parent_flag.store(true, Ordering::Release);
        assert!(parent.is_cancelled());
        assert!(child3.is_cancelled());
        guard3.disarm();
    }

    #[cfg(unix)]
    #[test]
    fn terminate_bounded_child_respects_privilege_boundary_grace_and_wait_errors() {
        let mut dummy = ();

        // 1. EPERM with child still running returns Unconfirmed promptly (bounded, no hang).
        let start = std::time::Instant::now();
        let unconf_running = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(250),
            || Err(libc::EPERM),
            |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            |_| Ok(false),
            || true,
        )
        .unwrap();
        assert_eq!(unconf_running, TerminateDisposition::Unconfirmed);
        assert!(start.elapsed() < Duration::from_millis(100));

        // 2. EPERM where outer child exited while elevated PGID is still alive stays Unconfirmed.
        let unconf_pgid = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(250),
            || Err(libc::EPERM),
            |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            |_| Ok(true),
            || true,
        )
        .unwrap();
        assert_eq!(unconf_pgid, TerminateDisposition::Unconfirmed);

        // 3. EPERM where both child and PGID are already dead -> Confirmed.
        let conf_dead = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(250),
            || Err(libc::EPERM),
            |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            |_| Ok(true),
            || false,
        )
        .unwrap();
        assert_eq!(conf_dead, TerminateDisposition::Confirmed);

        // 4. Same-UID kill succeeding while child remains alive past poll grace -> Unconfirmed boundedly.
        let unconf_grace = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(25),
            || Ok(()),
            |_| Ok(()),
            |_| Ok(false),
            || true,
        )
        .unwrap();
        assert_eq!(unconf_grace, TerminateDisposition::Unconfirmed);

        // 5. Same-UID kill + exited child + dead PGID -> Confirmed.
        let conf_ok = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(250),
            || Ok(()),
            |_| Ok(()),
            |_| Ok(true),
            || false,
        )
        .unwrap();
        assert_eq!(conf_ok, TerminateDisposition::Confirmed);

        // 6. try_wait error propagates explicitly instead of pretending termination succeeded.
        let wait_err = terminate_bounded_child_with(
            &mut dummy,
            Duration::from_millis(250),
            || Err(libc::EPERM),
            |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            |_| Err(std::io::Error::from(std::io::ErrorKind::InvalidInput)),
            || false,
        );
        assert!(wait_err.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn confirm_reaped_process_group_exit_respects_signal_success_grace_and_eperm() {
        // 1. Signal succeeds (Ok(())) yet PGID stays alive past grace -> Unconfirmed (must NOT silently succeed).
        let unconf_after_signal = confirm_reaped_process_group_exit_with(
            Duration::from_millis(20),
            || Ok(()),
            || true,
        )
        .unwrap();
        assert_eq!(unconf_after_signal, TerminateDisposition::Unconfirmed);

        // 2. Signal succeeds and PGID exits within grace on a subsequent poll -> Confirmed.
        let mut polls = 0u8;
        let conf_after_poll = confirm_reaped_process_group_exit_with(
            Duration::from_millis(100),
            || Ok(()),
            || {
                polls += 1;
                polls < 2
            },
        )
        .unwrap();
        assert_eq!(conf_after_poll, TerminateDisposition::Confirmed);
        assert_eq!(polls, 2);

        // 3. EPERM with lingering elevated PGID -> Unconfirmed promptly without grace sleep.
        let start = std::time::Instant::now();
        let unconf_eperm = confirm_reaped_process_group_exit_with(
            Duration::from_millis(250),
            || Err(libc::EPERM),
            || true,
        )
        .unwrap();
        assert_eq!(unconf_eperm, TerminateDisposition::Unconfirmed);
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test]
    async fn windows_sidecar_stage_dir_lives_under_state_dir_and_cleans_up_on_error() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_stage_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let sidecar_root = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);

        // 1. Stage dir lives directly inside state_dir/sidecar (same volume as dest_dir = sidecar_root/win32-x64).
        let stage_a = windows_sidecar_stage_dir(&sidecar_root);
        let stage_b = windows_sidecar_stage_dir(&sidecar_root);
        assert_ne!(stage_a, stage_b);
        assert_eq!(stage_a.parent(), Some(sidecar_root.as_path()));
        assert!(stage_a.starts_with(&state_dir));
        let stage_name = stage_a.file_name().unwrap().to_str().unwrap();
        assert!(stage_name.starts_with(".staging-win32-x64-"));

        // 2. Existing dest_dir is preserved and stage_dir inside sidecar_root is cleaned up when verification fails.
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("sentinel.txt"), b"keep-existing").unwrap();

        let exe_bytes = b"MZ-fake-worker".to_vec();
        let exe_sha = sha256_hex(&exe_bytes);
        let vd_bytes = b"PK-fake-zip".to_vec();
        let manifest_bytes = serde_json::to_vec(&serde_json::json!({
            "manifestVersion": 2,
            "workerVersion": "0.2.0",
            "protocolVersion": 2,
            "ipcVersion": 1,
            "os": "win32",
            "arch": "x64",
            "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
            "size": exe_bytes.len(),
            "sha256": exe_sha,
            "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "libwebrtcRevision": LIBWEBRTC_REVISION,
            "virtualDisplay": {
                "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
                "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
                "size": vd_bytes.len(),
                "sha256": sha256_hex(&vd_bytes),
            }
        }))
        .unwrap();
        let manifest_file = format!(
            "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        );
        let cancel_ctx = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        );

        let outcome = stage_and_promote_windows_worker(
            &state_dir,
            Some("0.1.0"),
            "0.2.0",
            &exe_sha,
            exe_bytes.clone(),
            manifest_bytes.clone(),
            &manifest_file,
            vd_bytes.clone(),
            &cancel_ctx,
            &|| false,
            Some(std::sync::Arc::new(MockWinVerifier { allow: false })),
        )
        .await;
        assert!(!outcome.updated);
        assert_eq!(outcome.installed_version.as_deref(), Some("0.1.0"));
        assert_eq!(
            fs::read(dest_dir.join("sentinel.txt")).unwrap(),
            b"keep-existing",
            "failed staging must leave existing win32-x64 intact"
        );
        let leftover_staging: Vec<_> = fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .collect();
        assert!(
            leftover_staging.is_empty(),
            "stage_dir inside sidecar_root must be removed on failure: {leftover_staging:?}"
        );

        // 3. Symlinked dest_dir inside state_dir/sidecar is refused before staging/rename.
        #[cfg(unix)]
        {
            fs::remove_dir_all(&dest_dir).unwrap();
            let outside = dir.join("outside_target");
            fs::create_dir_all(&outside).unwrap();
            std::os::unix::fs::symlink(&outside, &dest_dir).unwrap();
            let sym_outcome = stage_and_promote_windows_worker(
                &state_dir,
                None,
                "0.2.0",
                &exe_sha,
                exe_bytes,
                manifest_bytes,
                &manifest_file,
                vd_bytes,
                &cancel_ctx,
                &|| false,
                Some(std::sync::Arc::new(MockWinVerifier { allow: true })),
            )
            .await;
            assert!(!sym_outcome.updated);
            assert_eq!(sym_outcome.reason, "windows_worker_symlink_refused");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_handles_backup_swap_and_restore_failures() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        // 1. Destination-to-backup failure preserves existing dest_dir, cleans up stage_dir, and reports updated=false.
        let stage_1 = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_1).unwrap();
        fs::write(stage_1.join("version.txt"), b"0.2.0").unwrap();
        let mut guard_1 = StagingDirGuard::new(stage_1.clone());
        let out_backup_err = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_1,
            &mut guard_1,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 3],
            None,
            |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "backup_denied")),
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard_1);
        assert!(!out_backup_err.updated);
        assert_eq!(out_backup_err.installed_version.as_deref(), Some("0.1.0"));
        assert!(out_backup_err.reason.starts_with("win_backup:"));
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_1.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        // 2. Stage-to-destination swap failure with successful restore restores previous dest_dir and cleans up stage_dir + backup.
        let stage_2 = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_2).unwrap();
        fs::write(stage_2.join("version.txt"), b"0.2.0").unwrap();
        let mut guard_2 = StagingDirGuard::new(stage_2.clone());
        let out_swap_restore = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_2,
            &mut guard_2,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 3],
            None,
            |src, dst| fs::rename(src, dst),
            |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "swap_denied")),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard_2);
        assert!(!out_swap_restore.updated);
        assert_eq!(out_swap_restore.installed_version.as_deref(), Some("0.1.0"));
        assert!(out_swap_restore.reason.starts_with("win_swap:"));
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_2.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        // 3. Stage-to-destination swap failure where restore ALSO fails retains explicit backup_dir on disk.
        let stage_3 = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_3).unwrap();
        fs::write(stage_3.join("version.txt"), b"0.2.0").unwrap();
        let mut guard_3 = StagingDirGuard::new(stage_3.clone());
        let out_restore_fail = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_3,
            &mut guard_3,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 3],
            None,
            |src, dst| fs::rename(src, dst),
            |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "swap_denied")),
            |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "restore_denied")),
        )
        .await;
        drop(guard_3);
        assert!(!out_restore_fail.updated);
        assert_eq!(out_restore_fail.installed_version.as_deref(), Some("0.1.0"));
        assert!(out_restore_fail.reason.contains("win_swap:"));
        assert!(out_restore_fail.reason.contains("win_restore:"));
        assert!(!stage_3.exists());
        let retained_backups: Vec<_> = fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("win32-x64.bak-"))
            .collect();
        assert_eq!(retained_backups.len(), 1, "failed restore must explicitly retain backup");
        assert_eq!(
            fs::read(retained_backups[0].path().join("version.txt")).unwrap(),
            b"0.1.0"
        );
        // Restore dest_dir from backup before checking successful promotion below.
        fs::rename(retained_backups[0].path(), &dest_dir).unwrap();

        // 4. Successful promotion atomically swaps stage_dir -> dest_dir and deletes backup_dir.
        let stage_4 = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_4).unwrap();
        fs::write(stage_4.join("version.txt"), b"0.2.0").unwrap();
        let mut guard_4 = StagingDirGuard::new(stage_4.clone());
        let out_ok = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_4,
            &mut guard_4,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 3],
            None,
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        assert!(out_ok.updated);
        assert_eq!(out_ok.installed_version.as_deref(), Some("0.2.0"));
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
        assert!(!stage_4.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_rename_retry_predicate_matches_transient_locks_only() {
        assert!(is_retryable_windows_rename_error(&std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "access denied",
        )));
        assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(5)));
        assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(32)));
        assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(33)));

        assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "missing",
        )));
        assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "exists",
        )));
        assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid",
        )));
        assert!(!is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(18)));
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_retries_transient_swap_lock_and_succeeds() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_swap_retry_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let mut swap_attempts = 0usize;

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 5],
            None,
            |src, dst| fs::rename(src, dst),
            |src, dst| {
                swap_attempts += 1;
                if swap_attempts <= 5 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "os error 5",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(outcome.updated);
        assert_eq!(outcome.reason, "updated");
        assert_eq!(outcome.installed_version.as_deref(), Some("0.2.0"));
        assert_eq!(swap_attempts, 6);
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
        assert!(!stage_dir.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_retries_transient_backup_lock_and_succeeds() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_bak_retry_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let mut backup_attempts = 0usize;

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 4],
            None,
            |src, dst| {
                backup_attempts += 1;
                if backup_attempts <= 2 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "os error 5",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(outcome.updated);
        assert_eq!(outcome.reason, "updated");
        assert_eq!(backup_attempts, 3);
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_retries_restore_on_swap_exhaustion_even_when_cancelled() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_restore_retry_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled_for_swap = cancelled.clone();
        let mut swap_attempts = 0usize;
        let mut restore_attempts = 0usize;

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 3],
            Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
            |src, dst| fs::rename(src, dst),
            |_src, _dst| {
                swap_attempts += 1;
                cancelled_for_swap.store(true, std::sync::atomic::Ordering::SeqCst);
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "swap_locked",
                ))
            },
            |src, dst| {
                restore_attempts += 1;
                if restore_attempts == 1 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "restore_transient_lock",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
        )
        .await;
        drop(guard);

        assert!(!outcome.updated);
        assert!(outcome.reason.starts_with("win_swap:"));
        assert!(!outcome.reason.contains("win_restore:"));
        assert_eq!(swap_attempts, 4);
        assert_eq!(restore_attempts, 2);
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_does_not_retry_non_transient_rename_error() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_non_transient_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let mut swap_attempts = 0usize;

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::ZERO; 4],
            None,
            |src, dst| fs::rename(src, dst),
            |_src, _dst| {
                swap_attempts += 1;
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "missing_stage_dir",
                ))
            },
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(!outcome.updated);
        assert!(outcome.reason.starts_with("win_swap:"));
        assert_eq!(swap_attempts, 1, "non-transient error must fail immediately without retrying");
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_restores_backup_when_future_dropped_mid_swap_sleep() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_timeout_drop_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());

        let timed_out = tokio::time::timeout(
            Duration::from_millis(25),
            promote_windows_stage_dir_with(
                &sidecar_root,
                &dest_dir,
                &stage_dir,
                &mut guard,
                Some("0.1.0"),
                "0.2.0",
                "sha-new",
                &[Duration::from_millis(500); 2],
                None,
                |src, dst| fs::rename(src, dst),
                |_src, _dst| {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "locked_during_timeout",
                    ))
                },
                |src, dst| fs::rename(src, dst),
            ),
        )
        .await;
        drop(guard);

        assert!(timed_out.is_err(), "outer timeout must fire mid-retry sleep");
        assert_eq!(
            fs::read(dest_dir.join("version.txt")).unwrap(),
            b"0.1.0",
            "BackupRestoreGuard drop must restore dest_dir even when outer timeout drops the future"
        );
        assert!(!stage_dir.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_stops_backup_retry_when_cancelled() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_promote_cancel_backup_{}", Uuid::new_v4()));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled_for_backup = cancelled.clone();
        let mut backup_attempts = 0usize;

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(500); 3],
            Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
            |_src, _dst| {
                backup_attempts += 1;
                cancelled_for_backup.store(true, std::sync::atomic::Ordering::SeqCst);
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "backup_locked",
                ))
            },
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(!outcome.updated);
        assert_eq!(outcome.reason, "session_revoked");
        assert_eq!(backup_attempts, 1, "cancelled backup retry must abort before sleeping");
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_cancels_during_backup_sleep_without_retrying() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_win_promote_cancel_sleep_bak_{}",
            Uuid::new_v4()
        ));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled_bg = cancelled.clone();
        let mut backup_attempts = 0usize;

        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            cancelled_bg.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(40); 2],
            Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
            |src, dst| {
                backup_attempts += 1;
                if backup_attempts == 1 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "backup_locked",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
            |src, dst| fs::rename(src, dst),
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(!outcome.updated);
        assert_eq!(outcome.reason, "session_revoked");
        assert_eq!(
            backup_attempts, 1,
            "cancel arriving during backup backoff sleep must prevent second backup attempt"
        );
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_sidecar_promotion_cancels_fresh_install_swap_during_sleep_without_retrying() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_win_promote_cancel_sleep_fresh_{}",
            Uuid::new_v4()
        ));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&sidecar_root).unwrap();
        assert!(!dest_dir.exists(), "fresh install must have no existing dest_dir");

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancelled_bg = cancelled.clone();
        let mut swap_attempts = 0usize;

        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            cancelled_bg.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let outcome = promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            None,
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(40); 2],
            Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
            |src, dst| fs::rename(src, dst),
            |src, dst| {
                swap_attempts += 1;
                if swap_attempts == 1 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "swap_locked",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
            |src, dst| fs::rename(src, dst),
        )
        .await;
        drop(guard);

        assert!(!outcome.updated);
        assert_eq!(outcome.reason, "session_revoked");
        assert_eq!(
            swap_attempts, 1,
            "cancel arriving during fresh-install swap sleep must prevent second swap attempt"
        );
        assert!(!dest_dir.exists());
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_install_timeout_exits_promptly_before_commit_critical_section() {
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let started = std::time::Instant::now();
        let res = run_with_worker_install_timeout(
            Duration::from_millis(10),
            Duration::from_secs(5),
            cancel_flag.clone(),
            async {
                tokio::time::sleep(Duration::from_secs(5)).await;
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("0.2.0".to_string()),
                    target_version: Some("0.2.0".to_string()),
                    artifact_sha256: None,
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
        )
        .await;
        assert!(res.is_err());
        assert!(cancel_flag.load(std::sync::atomic::Ordering::Acquire));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "pre-commit timeout must exit promptly without waiting for commit grace"
        );
    }

    #[tokio::test]
    async fn windows_install_timeout_completes_async_restore_retries_when_fired_mid_swap_sleep() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_win_timeout_mid_swap_{}",
            Uuid::new_v4()
        ));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut backup_attempts = 0usize;
        let mut swap_attempts = 0usize;
        let mut restore_attempts = 0usize;

        let res = run_with_worker_install_timeout(
            Duration::from_millis(5),
            Duration::from_secs(2),
            cancel_flag.clone(),
            promote_windows_stage_dir_with(
                &sidecar_root,
                &dest_dir,
                &stage_dir,
                &mut guard,
                Some("0.1.0"),
                "0.2.0",
                "sha-new",
                &[Duration::from_millis(30)],
                Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
                |src, dst| {
                    backup_attempts += 1;
                    fs::rename(src, dst)
                },
                |_src, _dst| {
                    swap_attempts += 1;
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "swap_locked",
                    ))
                },
                |src, dst| {
                    restore_attempts += 1;
                    if restore_attempts == 1 {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "restore_locked_once",
                        ))
                    } else {
                        fs::rename(src, dst)
                    }
                },
            ),
        )
        .await;
        drop(guard);

        assert!(res.is_err());
        assert_eq!(backup_attempts, 1);
        assert_eq!(swap_attempts, 2);
        assert_eq!(restore_attempts, 2);
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_install_timeout_completes_async_restore_retries_when_fired_mid_restore_sleep() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_win_timeout_mid_restore_{}",
            Uuid::new_v4()
        ));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut backup_attempts = 0usize;
        let mut swap_attempts = 0usize;
        let mut restore_attempts = 0usize;

        let res = run_with_worker_install_timeout(
            Duration::from_millis(35),
            Duration::from_secs(2),
            cancel_flag.clone(),
            promote_windows_stage_dir_with(
                &sidecar_root,
                &dest_dir,
                &stage_dir,
                &mut guard,
                Some("0.1.0"),
                "0.2.0",
                "sha-new",
                &[Duration::from_millis(25), Duration::from_millis(25)],
                Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
                |src, dst| {
                    backup_attempts += 1;
                    fs::rename(src, dst)
                },
                |_src, _dst| {
                    swap_attempts += 1;
                    Err(std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "swap_non_transient",
                    ))
                },
                |src, dst| {
                    restore_attempts += 1;
                    if restore_attempts <= 2 {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "restore_locked_twice",
                        ))
                    } else {
                        fs::rename(src, dst)
                    }
                },
            ),
        )
        .await;
        drop(guard);

        assert!(res.is_err());
        assert_eq!(backup_attempts, 1);
        assert_eq!(swap_attempts, 1);
        assert_eq!(restore_attempts, 3);
        assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
        assert!(!stage_dir.exists());
        assert!(fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_install_timeout_retains_backup_on_permanent_restore_failure() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_win_timeout_perm_restore_{}",
            Uuid::new_v4()
        ));
        let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let dest_dir = sidecar_root.join("win32-x64");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

        let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
        fs::create_dir_all(&stage_dir).unwrap();
        fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
        let mut guard = StagingDirGuard::new(stage_dir.clone());
        let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut restore_attempts = 0usize;

        let res = run_with_worker_install_timeout(
            Duration::from_millis(5),
            Duration::from_secs(2),
            cancel_flag.clone(),
            promote_windows_stage_dir_with(
                &sidecar_root,
                &dest_dir,
                &stage_dir,
                &mut guard,
                Some("0.1.0"),
                "0.2.0",
                "sha-new",
                &[Duration::from_millis(30)],
                Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
                |src, dst| fs::rename(src, dst),
                |_src, _dst| {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "swap_locked",
                    ))
                },
                |_src, _dst| {
                    restore_attempts += 1;
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "restore_permanently_denied",
                    ))
                },
            ),
        )
        .await;
        drop(guard);

        assert!(res.is_err());
        assert_eq!(restore_attempts, 2);
        assert!(!dest_dir.exists());
        assert!(!stage_dir.exists());
        let retained_backups: Vec<_> = fs::read_dir(&sidecar_root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("win32-x64.bak-"))
            .collect();
        assert_eq!(retained_backups.len(), 1);
        assert_eq!(
            fs::read(retained_backups[0].path().join("version.txt")).unwrap(),
            b"0.1.0"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn windows_worker_install_refuses_symlinked_dest_before_staging() {
        let dir = std::env::temp_dir().join(format!("imcodes_win_e2e_sym_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        let sidecar = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
        let outside = dir.join("outside");
        fs::create_dir_all(&sidecar).unwrap();
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, sidecar.join("win32-x64")).unwrap();

        let exe_bytes = b"MZ-fake".to_vec();
        let vd_bytes = b"PK-fake".to_vec();
        let manifest_bytes = serde_json::to_vec(&serde_json::json!({
            "manifestVersion": 2,
            "workerVersion": "0.2.0",
            "protocolVersion": 2,
            "ipcVersion": 1,
            "os": "win32",
            "arch": "x64",
            "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
            "size": exe_bytes.len(),
            "sha256": sha256_hex(&exe_bytes),
            "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "libwebrtcRevision": LIBWEBRTC_REVISION,
            "toolchain": {
                "msvc": "14.42",
                "windowsSdk": "10.0.22621.0",
                "cmake": "3.30.0",
                "ninja": "1.12.1",
                "depotTools": DEPOT_TOOLS_REVISION
            },
            "virtualDisplay": {
                "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
                "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
                "size": vd_bytes.len(),
                "sha256": sha256_hex(&vd_bytes),
            }
        }))
        .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let (m, e, v) = (manifest_bytes.clone(), exe_bytes.clone(), vd_bytes.clone());
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first = req.lines().next().unwrap_or("");
                    let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                        m
                    } else if first.contains(ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY) {
                        v
                    } else {
                        e
                    };
                    let sha = sha256_hex(&body);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 0.2.0\r\nConnection: close\r\n\r\n",
                        body.len(),
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv-1".into(),
            server_url: format!("http://127.0.0.1:{port}"),
            node_id: Some("node-1".into()),
            token: "tok-1".into(),
            install_id: "inst-1".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let out = install_or_refresh_platform_worker_cancellable_for_target(
            &state_dir, &cred, None, "win", "x64", &|| false,
        )
        .await;
        srv.abort();
        assert!(!out.updated);
        assert_eq!(out.reason, "windows_worker_symlink_refused");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_native_security_verifier_rejects_tampered_wrong_team_and_wrong_requirement() {
        let dir = std::env::temp_dir().join(format!("rd_mac_sec_native_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1. Copy /usr/bin/true and tamper a byte -> Security.framework must fail closed.
        let tampered = dir.join("true_tampered");
        fs::copy("/usr/bin/true", &tampered).unwrap();
        let mut bytes = fs::read(&tampered).unwrap();
        let len = bytes.len();
        bytes[len - 1] ^= 0xff;
        fs::write(&tampered, &bytes).unwrap();
        let verifier = RealMacosCodeSignVerifier;
        assert!(verifier
            .verify_component(&tampered, REMOTE_DESKTOP_MACOS_TEAM_ID, "identifier \"com.apple.true\"")
            .is_err());

        // 2. Wrong designated requirement against real signed Apple binary -> rejected.
        let wrong_req_err = verifier
            .verify_component(
                Path::new("/usr/bin/true"),
                REMOTE_DESKTOP_MACOS_TEAM_ID,
                "identifier \"com.imcodes.nonexistent\"",
            )
            .unwrap_err();
        assert_eq!(wrong_req_err, "codesign_designated_requirement_mismatch");

        // 3. Valid Apple binary & matching identifier requirement, but missing/wrong TeamIdentifier -> rejected.
        let wrong_team_err = verifier
            .verify_component(
                Path::new("/usr/bin/true"),
                REMOTE_DESKTOP_MACOS_TEAM_ID,
                "identifier \"com.apple.true\"",
            )
            .unwrap_err();
        assert_eq!(wrong_team_err, "codesign_team_id_mismatch");

        // 4. Empty TeamIdentifier / requirement -> rejected immediately.
        assert_eq!(
            verifier
                .verify_component(Path::new("/usr/bin/true"), "", "identifier \"com.apple.true\"")
                .unwrap_err(),
            "codesign_team_id_mismatch"
        );
        assert_eq!(
            verifier
                .verify_component(Path::new("/usr/bin/true"), REMOTE_DESKTOP_MACOS_TEAM_ID, "  ")
                .unwrap_err(),
            "codesign_designated_requirement_mismatch"
        );

        // 5. Cancelled BoundedMacosCodeSignVerifier fails closed immediately.
        let cancelled = BoundedMacosCodeSignVerifier {
            cancel: WorkerInstallCancelContext::new(
                std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
                None,
            ),
        };
        assert_eq!(
            cancelled
                .verify_component(
                    Path::new("/usr/bin/true"),
                    REMOTE_DESKTOP_MACOS_TEAM_ID,
                    "identifier \"com.apple.true\"",
                )
                .unwrap_err(),
            "codesign_verify_timeout"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_native_security_verifier_verifies_all_universal_slices_and_rejects_single_slice_tampering()
    {
        fn parse_fat_slices(bytes: &[u8]) -> Vec<(u32, usize, usize)> {
            assert!(bytes.len() >= 8);
            let magic = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
            let nfat = u32::from_be_bytes(bytes[4..8].try_into().unwrap()) as usize;
            let mut slices = Vec::new();
            if magic == 0xcafebabe {
                for i in 0..nfat {
                    let base = 8 + i * 20;
                    let cputype = u32::from_be_bytes(bytes[base..base + 4].try_into().unwrap());
                    let offset =
                        u32::from_be_bytes(bytes[base + 8..base + 12].try_into().unwrap()) as usize;
                    let size =
                        u32::from_be_bytes(bytes[base + 12..base + 16].try_into().unwrap()) as usize;
                    slices.push((cputype, offset, size));
                }
            } else if magic == 0xcafebabf {
                for i in 0..nfat {
                    let base = 8 + i * 32;
                    let cputype = u32::from_be_bytes(bytes[base..base + 4].try_into().unwrap());
                    let offset =
                        u64::from_be_bytes(bytes[base + 8..base + 16].try_into().unwrap()) as usize;
                    let size =
                        u64::from_be_bytes(bytes[base + 16..base + 24].try_into().unwrap()) as usize;
                    slices.push((cputype, offset, size));
                }
            } else {
                panic!("expected universal Mach-O fat binary, got magic {magic:#x}");
            }
            slices
        }

        let dir = std::env::temp_dir().join(format!("rd_mac_uni_sec_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let original_bytes = fs::read("/usr/bin/true").unwrap();
        let slices = parse_fat_slices(&original_bytes);
        assert!(
            slices.len() >= 2,
            "expected multi-arch universal /usr/bin/true, found {} slices",
            slices.len()
        );
        assert!(
            slices.iter().any(|(cpu, _, _)| *cpu == 0x01000007),
            "expected x86_64 slice in /usr/bin/true"
        );
        assert!(
            slices.iter().any(|(cpu, _, _)| *cpu == 0x0100000c),
            "expected arm64 slice in /usr/bin/true"
        );

        // 1. Untampered copied universal binary must PASS signature + designated requirement first.
        let clean_copy = dir.join("true_clean");
        fs::write(&clean_copy, &original_bytes).unwrap();
        assert_eq!(
            macos_security_native::verify_component_with_team_policy(
                &clean_copy,
                None,
                "identifier \"com.apple.true\"",
            ),
            Ok(()),
            "untampered universal binary must verify cleanly before single-slice tamper tests"
        );

        // 2. Tampering a hashed code-directory byte (offset + 0x200 inside page 0 __TEXT)
        // of EACH architecture slice individually (including non-host slices) must fail.
        for (idx, (cputype, offset, size)) in slices.iter().enumerate() {
            assert!(*size > 0x200 && offset + size <= original_bytes.len());
            let mut tampered = original_bytes.clone();
            let tamper_pos = offset + 0x200;
            tampered[tamper_pos] ^= 0xff;
            let tampered_path = dir.join(format!("true_tampered_slice_{idx}_{cputype:#x}"));
            fs::write(&tampered_path, &tampered).unwrap();
            let err = macos_security_native::verify_component_with_team_policy(
                &tampered_path,
                None,
                "identifier \"com.apple.true\"",
            )
            .expect_err("single-slice tampering must be rejected by kSecCSCheckAllArchitectures");
            assert!(
                err.starts_with("codesign_verify_failed:"),
                "slice {idx} ({cputype:#x}) tamper should fail signature check, got {err}"
            );
        }

        // 3. Real wrong TeamIdentifier + wrong designated requirement checks against untampered universal copy.
        let wrong_team = RealMacosCodeSignVerifier
            .verify_component(&clean_copy, "WRONGTEAM9", "identifier \"com.apple.true\"")
            .unwrap_err();
        assert_eq!(wrong_team, "codesign_team_id_mismatch");

        let wrong_req = RealMacosCodeSignVerifier
            .verify_component(&clean_copy, REMOTE_DESKTOP_MACOS_TEAM_ID, "identifier \"com.imcodes.wrong\"")
            .unwrap_err();
        assert_eq!(wrong_req, "codesign_designated_requirement_mismatch");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_native_verify_keeps_staging_dir_until_late_probe_exits_and_never_runs_ps_fallback() {
        let dir = std::env::temp_dir().join(format!("rd_bounded_native_{}", Uuid::new_v4()));
        let mac_stage = dir.join("mac_stage");
        fs::create_dir_all(&mac_stage).unwrap();
        fs::write(mac_stage.join("dummy"), b"hello").unwrap();

        let mac_guard = StagingDirGuard::new(mac_stage.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        let started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let started_c = std::sync::Arc::clone(&started);
        let cancel_ctx = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(std::time::Instant::now() + Duration::from_millis(60)),
        );
        let verifier = BoundedMacosCodeSignVerifier { cancel: cancel_ctx };

        let start = std::time::Instant::now();
        let err = verifier
            .verify_component_bounded_with(
                &mac_stage.join("dummy"),
                "TEAMID1234",
                "identifier \"test\"",
                Some(mac_guard.clone()),
                move |_, _, _| {
                    started_c.store(true, std::sync::atomic::Ordering::Release);
                    let _ = rx.recv_timeout(Duration::from_secs(2));
                    Ok(())
                },
            )
            .unwrap_err();
        assert_eq!(err, "codesign_verify_timeout");
        assert!(start.elapsed() < Duration::from_millis(500));
        assert!(started.load(std::sync::atomic::Ordering::Acquire));
        assert!(
            mac_stage.exists(),
            "staging dir must remain while detached native probe is still running"
        );
        drop(mac_guard);
        assert!(
            mac_stage.exists(),
            "staging dir must still exist after caller drops its guard clone"
        );
        let _ = tx.send(());
        let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while mac_stage.exists() && std::time::Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !mac_stage.exists(),
            "staging dir must be deleted once late native probe releases its StagingDirGuard"
        );

        // Windows native verifier: timeout + mid-flight UntrustedRoot MUST NOT trigger PowerShell fallback.
        let win_stage = dir.join("win_stage");
        fs::create_dir_all(&win_stage).unwrap();
        let fake_exe = win_stage.join("imcodes-remote-desktop.exe");
        write_test_pe_with_pkcs_stub(&fake_exe);

        let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";
        let ps_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ps_called_c = std::sync::Arc::clone(&ps_called);
        let win_guard = StagingDirGuard::new(win_stage.clone());
        let (wtx, wrx) = std::sync::mpsc::channel();
        let win_cancel = WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Some(std::time::Instant::now() + Duration::from_millis(60)),
        );
        let win_verifier = BoundedWindowsAuthenticodeVerifier { cancel: win_cancel };
        let werr = win_verifier
            .verify_bounded_with(
                &fake_exe,
                pin,
                Some(pin),
                Some(win_guard.clone()),
                move |_, _| {
                    let _ = wrx.recv_timeout(Duration::from_secs(2));
                    crate::upgrade::NativeWvtOutcome::UntrustedRoot
                },
                |_| {
                    ps_called_c.store(true, std::sync::atomic::Ordering::Release);
                    Ok(())
                },
            )
            .unwrap_err();
        assert_eq!(werr, "authenticode_timeout");
        assert!(win_stage.exists());
        drop(win_guard);
        let _ = wtx.send(());
        let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while win_stage.exists() && std::time::Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!win_stage.exists());
        assert!(
            !ps_called.load(std::sync::atomic::Ordering::Acquire),
            "late UntrustedRoot after timeout must never fall back to PowerShell"
        );

        // Even if native_probe completes with UntrustedRoot on the exact tick cancel flips true,
        // the post-wait cancel re-check must abort before invoking PowerShell anchor fallback.
        let fake_exe_race = dir.join("imcodes-remote-desktop-race.exe");
        write_test_pe_with_pkcs_stub(&fake_exe_race);
        let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag_in_probe = std::sync::Arc::clone(&flag);
        let ps_called_race = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ps_called_race_c = std::sync::Arc::clone(&ps_called_race);
        let race_verifier = BoundedWindowsAuthenticodeVerifier {
            cancel: WorkerInstallCancelContext::new(flag, None),
        };
        let race_err = race_verifier
            .verify_bounded_with(
                &fake_exe_race,
                pin,
                Some(pin),
                None,
                move |_, _| {
                    flag_in_probe.store(true, std::sync::atomic::Ordering::Release);
                    crate::upgrade::NativeWvtOutcome::UntrustedRoot
                },
                |_| {
                    ps_called_race_c.store(true, std::sync::atomic::Ordering::Release);
                    Ok(())
                },
            )
            .unwrap_err();
        assert_eq!(race_err, "authenticode_timeout");
        assert!(!ps_called_race.load(std::sync::atomic::Ordering::Acquire));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn run_cancellable_stage_aborts_promptly_on_origin_revoke_while_probe_unblocks() {
        let external = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel_ctx = WorkerInstallCancelContext::new(std::sync::Arc::clone(&external), None);
        let revoked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let revoked_check = std::sync::Arc::clone(&revoked);

        let dir = std::env::temp_dir().join(format!("rd_cancellable_stage_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let guard = StagingDirGuard::new(dir.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();

        let guard_in_task = guard.clone();
        let handle = tokio::task::spawn_blocking(move || {
            {
                let _g = guard_in_task;
                let _ = rx.recv_timeout(Duration::from_secs(10));
            }
            let _ = done_tx.send(());
            Ok::<_, ()>(())
        });
        drop(guard);

        let trigger = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            revoked.store(true, std::sync::atomic::Ordering::Release);
        });

        let start = std::time::Instant::now();
        let out = run_cancellable_stage(
            &cancel_ctx,
            &|| revoked_check.load(std::sync::atomic::Ordering::Acquire),
            handle,
        )
        .await;
        trigger.await.unwrap();
        assert!(out.is_none());
        assert!(
            start.elapsed() < Duration::from_millis(1000),
            "origin revoke must exit staging wait promptly, took {:?}",
            start.elapsed()
        );
        assert!(external.load(std::sync::atomic::Ordering::Acquire));
        assert!(dir.exists(), "detached task must keep dir until unblock");

        let _ = tx.send(());
        tokio::time::timeout(Duration::from_secs(10), done_rx)
            .await
            .expect("detached blocking task must finish cleanup within timeout")
            .expect("detached blocking task must send done signal");
        let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while dir.exists() && std::time::Instant::now() < wait_deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!dir.exists());
    }

    fn write_test_pe_with_pkcs_stub(path: &Path) {
        let mut pe = vec![0u8; 512];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        pe[0x80 + 20..0x80 + 22].copy_from_slice(&240u16.to_le_bytes());
        pe[0x80 + 24..0x80 + 26].copy_from_slice(&0x020bu16.to_le_bytes());
        let cert_dd = 0x80 + 24 + 112 + 32;
        pe[cert_dd..cert_dd + 4].copy_from_slice(&0x180u32.to_le_bytes());
        pe[cert_dd + 4..cert_dd + 8].copy_from_slice(&16u32.to_le_bytes());
        pe[0x180 + 6..0x180 + 8].copy_from_slice(&0x0002u16.to_le_bytes());
        fs::write(path, &pe).unwrap();
    }

    #[test]
    fn bounded_native_verify_caps_saturated_limiter_wait_rejects_expired_results_and_inherits_ps_budget()
    {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let dir = std::env::temp_dir().join(format!("rd_bounded_limiter_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("imcodes-remote-desktop.exe");
        write_test_pe_with_pkcs_stub(&fake_exe);
        let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";

        // 1. Saturated limiter + cancel.deadline == None (`never()`): waits for permit at most `cap`,
        // times out before late permit release (220ms), and never launches probe or PS fallback.
        let limiter = NativeVerifyLimiter::with_limit(2);
        let p1 = limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let p2 = limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(350));
            drop(p1);
            drop(p2);
        });

        let win_probe_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let win_ps_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let win_verifier = BoundedWindowsAuthenticodeVerifier {
            cancel: WorkerInstallCancelContext::never(),
        };
        let win_probe_c = std::sync::Arc::clone(&win_probe_calls);
        let win_ps_c = std::sync::Arc::clone(&win_ps_calls);
        let start = std::time::Instant::now();
        let win_err = win_verifier
            .verify_bounded_with_cap_and_limiter(
                &fake_exe,
                pin,
                Some(pin),
                Duration::from_millis(40),
                &limiter,
                None,
                move |_, _| {
                    win_probe_c.fetch_add(1, Ordering::AcqRel);
                    crate::upgrade::NativeWvtOutcome::Verified
                },
                move |_| {
                    win_ps_c.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                },
            )
            .unwrap_err();
        let win_elapsed = start.elapsed();
        assert_eq!(win_err, "authenticode_timeout");
        assert!(
            win_elapsed < Duration::from_millis(280),
            "saturated wait must time out near 40ms cap (before 350ms release), took {win_elapsed:?}"
        );
        assert_eq!(win_probe_calls.load(Ordering::Acquire), 0);
        assert_eq!(win_ps_calls.load(Ordering::Acquire), 0);
        releaser.join().unwrap();

        // macOS saturated limiter case under `never()`:
        let mac_limiter = NativeVerifyLimiter::with_limit(2);
        let mp1 = mac_limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let mp2 = mac_limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let mac_releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(350));
            drop(mp1);
            drop(mp2);
        });
        let mac_probe_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let mac_probe_c = std::sync::Arc::clone(&mac_probe_calls);
        let mac_verifier = BoundedMacosCodeSignVerifier {
            cancel: WorkerInstallCancelContext::never(),
        };
        let mac_start = std::time::Instant::now();
        let mac_err = mac_verifier
            .verify_component_bounded_with_cap_and_limiter(
                &dir,
                "TEAMID1234",
                "identifier \"test\"",
                Duration::from_millis(40),
                &mac_limiter,
                None,
                move |_, _, _| {
                    mac_probe_c.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                },
            )
            .unwrap_err();
        let mac_elapsed = mac_start.elapsed();
        assert_eq!(mac_err, "codesign_verify_timeout");
        assert!(
            mac_elapsed < Duration::from_millis(280),
            "macOS saturated wait must time out near 40ms cap (before 350ms release), took {mac_elapsed:?}"
        );
        assert_eq!(mac_probe_calls.load(Ordering::Acquire), 0);
        mac_releaser.join().unwrap();

        // 2. Early-release success control for both Windows and macOS limiters:
        let ep1 = limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let ep2 = limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let early_rel = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            drop(ep1);
            drop(ep2);
        });
        let early_win_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let early_win_c = std::sync::Arc::clone(&early_win_calls);
        win_verifier
            .verify_bounded_with_cap_and_limiter(
                &fake_exe,
                pin,
                Some(pin),
                Duration::from_millis(600),
                &limiter,
                None,
                move |_, _| {
                    early_win_c.fetch_add(1, Ordering::AcqRel);
                    crate::upgrade::NativeWvtOutcome::Verified
                },
                |_| Ok(()),
            )
            .unwrap();
        assert_eq!(early_win_calls.load(Ordering::Acquire), 1);
        early_rel.join().unwrap();

        let mep1 = mac_limiter
            .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
            .unwrap();
        let mac_early_rel = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            drop(mep1);
        });
        let early_mac_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let early_mac_c = std::sync::Arc::clone(&early_mac_calls);
        mac_verifier
            .verify_component_bounded_with_cap_and_limiter(
                &dir,
                "TEAMID1234",
                "identifier \"test\"",
                Duration::from_millis(600),
                &mac_limiter,
                None,
                move |_, _, _| {
                    early_mac_c.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(early_mac_calls.load(Ordering::Acquire), 1);
        mac_early_rel.join().unwrap();

        // 3. Expired result is never accepted even if probe finishes after `cap`:
        let expired_ctx = WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_millis(25));
        let expired_err = run_bounded_native_verify_with_limiter_and_ctx(
            &limiter,
            &expired_ctx,
            "codesign_verify_timeout",
            None,
            || {
                std::thread::sleep(Duration::from_millis(80));
                Ok(42usize)
            },
        )
        .unwrap_err();
        assert_eq!(expired_err, "codesign_verify_timeout");

        // 4. Windows PS anchor fallback inherits remaining local capped budget AND parent cancel flags:
        let parent_flag = std::sync::Arc::new(AtomicBool::new(false));
        let parent_ctx = WorkerInstallCancelContext::new(std::sync::Arc::clone(&parent_flag), None);
        let (child_ctx, _scope_guard) = parent_ctx.child_scope();
        let child_verifier = BoundedWindowsAuthenticodeVerifier {
            cancel: child_ctx.clone(),
        };
        let ps_saw_bounded = std::sync::Arc::new(AtomicBool::new(false));
        let ps_saw_c = std::sync::Arc::clone(&ps_saw_bounded);
        let entry = std::time::Instant::now();
        child_verifier
            .verify_bounded_with_cap_and_limiter(
                &fake_exe,
                pin,
                Some(pin),
                Duration::from_millis(400),
                &limiter,
                None,
                move |_, _| {
                    std::thread::sleep(Duration::from_millis(45));
                    crate::upgrade::NativeWvtOutcome::UntrustedRoot
                },
                move |ps_cancel| {
                    let has_tight_deadline = ps_cancel
                        .deadline
                        .map(|d| d <= entry + Duration::from_millis(420))
                        .unwrap_or(false);
                    let rem = ps_cancel
                        .remaining_timeout(Duration::from_secs(30))
                        .unwrap_or(Duration::ZERO);
                    let not_cancelled_yet = !ps_cancel.is_cancelled();
                    ps_saw_c.store(
                        has_tight_deadline
                            && rem > Duration::ZERO
                            && rem <= Duration::from_millis(365)
                            && not_cancelled_yet,
                        Ordering::Release,
                    );
                    Ok(())
                },
            )
            .unwrap();
        assert!(
            ps_saw_bounded.load(Ordering::Acquire),
            "PowerShell anchor fallback must inherit shrunk local capped deadline from verify start"
        );

        // Parent cancel flag must propagate into ps_cancel passed to PowerShell anchor fallback:
        let pflag2 = std::sync::Arc::new(AtomicBool::new(false));
        let (child2, _sg2) = WorkerInstallCancelContext::new(std::sync::Arc::clone(&pflag2), None)
            .child_scope();
        let v2 = BoundedWindowsAuthenticodeVerifier { cancel: child2 };
        let parent_propagated = std::sync::Arc::new(AtomicBool::new(false));
        let pp_c = std::sync::Arc::clone(&parent_propagated);
        let err_parent = v2
            .verify_bounded_with_cap_and_limiter(
                &fake_exe,
                pin,
                Some(pin),
                Duration::from_millis(300),
                &limiter,
                None,
                |_, _| crate::upgrade::NativeWvtOutcome::UntrustedRoot,
                move |ps_cancel| {
                    pflag2.store(true, Ordering::Release);
                    pp_c.store(ps_cancel.is_cancelled(), Ordering::Release);
                    Ok(())
                },
            )
            .unwrap_err();
        assert_eq!(err_parent, "authenticode_timeout");
        assert!(parent_propagated.load(Ordering::Acquire));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[ignore]
    #[test]
    fn macos_native_security_vs_codesign_benchmark() {
        let dir = std::env::temp_dir().join(format!("rd_mac_bench_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cancel = WorkerInstallCancelContext::never();
        let timeout = Duration::from_secs(30);
        let prog = std::ffi::OsStr::new("/usr/bin/codesign");

        let bench_target = |label: &str, path_native: &Path, path_cli: &Path, team_id: Option<&str>, req: &str| {
            let run_native = || -> Result<(), String> {
                if let Some(tid) = team_id {
                    RealMacosCodeSignVerifier.verify_component(path_native, tid, req)
                } else {
                    macos_security_native::verify_component_with_team_policy(path_native, None, req)
                }
            };
            let run_cli = || -> Result<(), String> {
                let _ = run_codesign_step(
                    prog,
                    &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), path_cli.as_os_str()],
                    timeout,
                    "verify",
                    &cancel,
                )?;
                let req_text = run_codesign_step(
                    prog,
                    &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), path_cli.as_os_str()],
                    timeout,
                    "req",
                    &cancel,
                )?;
                if !req_text.contains(req) {
                    return Err("codesign_designated_requirement_mismatch".to_string());
                }
                let dv_text = run_codesign_step(
                    prog,
                    &[std::ffi::OsStr::new("-dvv"), path_cli.as_os_str()],
                    timeout,
                    "dv",
                    &cancel,
                )?;
                if let Some(tid) = team_id {
                    let expected_team_line = format!("TeamIdentifier={tid}");
                    if !dv_text.lines().any(|l| l.trim() == expected_team_line) {
                        return Err("codesign_team_id_mismatch".to_string());
                    }
                }
                Ok(())
            };

            let t0 = std::time::Instant::now();
            run_native().unwrap_or_else(|e| panic!("native bench failed on {label}: {e}"));
            let native_cold_ms = t0.elapsed().as_secs_f64() * 1000.0;

            let mut native_warm = Vec::new();
            for _ in 0..3 {
                let t = std::time::Instant::now();
                run_native().unwrap();
                native_warm.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            let native_warm_avg = native_warm.iter().sum::<f64>() / native_warm.len() as f64;

            let tc0 = std::time::Instant::now();
            run_cli().unwrap_or_else(|e| panic!("cli bench failed on {label}: {e}"));
            let cli_cold_ms = tc0.elapsed().as_secs_f64() * 1000.0;

            let mut cli_warm = Vec::new();
            for _ in 0..3 {
                let t = std::time::Instant::now();
                run_cli().unwrap();
                cli_warm.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            let cli_warm_avg = cli_warm.iter().sum::<f64>() / cli_warm.len() as f64;

            eprintln!(
                "MAC_BENCH_RUST_VS_CLI: target={label} rust_cold_ms={native_cold_ms:.3} rust_warm_avg_ms={native_warm_avg:.3} cli_cold_ms={cli_cold_ms:.3} cli_warm_avg_ms={cli_warm_avg:.3} speedup_cold={:.2}x speedup_warm={:.2}x",
                cli_cold_ms / native_cold_ms.max(0.001),
                cli_warm_avg / native_warm_avg.max(0.001)
            );
        };

        // 1. Universal single binary (/usr/bin/true copied cleanly for independent cold runs)
        let bin_n = dir.join("true_native");
        let bin_c = dir.join("true_cli");
        fs::copy("/usr/bin/true", &bin_n).unwrap();
        fs::copy("/usr/bin/true", &bin_c).unwrap();
        bench_target("universal_bin_true", &bin_n, &bin_c, None, "identifier \"com.apple.true\"");

        // 2. 4-component cold & warm comparison (mirrors macos-component-set 4 artifacts)
        let mut comp_native = Vec::new();
        let mut comp_cli = Vec::new();
        for i in 0..4 {
            let np = dir.join(format!("comp_n_{i}"));
            let cp = dir.join(format!("comp_c_{i}"));
            fs::copy("/usr/bin/true", &np).unwrap();
            fs::copy("/usr/bin/true", &cp).unwrap();
            comp_native.push(np);
            comp_cli.push(cp);
        }
        let t_set_n0 = std::time::Instant::now();
        for p in &comp_native {
            macos_security_native::verify_component_with_team_policy(p, None, "identifier \"com.apple.true\"").unwrap();
        }
        let set_native_cold_ms = t_set_n0.elapsed().as_secs_f64() * 1000.0;
        let t_set_n1 = std::time::Instant::now();
        for p in &comp_native {
            macos_security_native::verify_component_with_team_policy(p, None, "identifier \"com.apple.true\"").unwrap();
        }
        let set_native_warm_ms = t_set_n1.elapsed().as_secs_f64() * 1000.0;
        let t_set_c0 = std::time::Instant::now();
        for p in &comp_cli {
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), p.as_os_str()], timeout, "verify", &cancel).unwrap();
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), p.as_os_str()], timeout, "req", &cancel).unwrap();
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-dvv"), p.as_os_str()], timeout, "dv", &cancel).unwrap();
        }
        let set_cli_cold_ms = t_set_c0.elapsed().as_secs_f64() * 1000.0;
        let t_set_c1 = std::time::Instant::now();
        for p in &comp_cli {
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), p.as_os_str()], timeout, "verify", &cancel).unwrap();
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), p.as_os_str()], timeout, "req", &cancel).unwrap();
            let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-dvv"), p.as_os_str()], timeout, "dv", &cancel).unwrap();
        }
        let set_cli_warm_ms = t_set_c1.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "MAC_BENCH_RUST_VS_CLI: target=4_universal_components rust_cold_ms={set_native_cold_ms:.3} rust_warm_avg_ms={set_native_warm_ms:.3} cli_cold_ms={set_cli_cold_ms:.3} cli_warm_avg_ms={set_cli_warm_ms:.3} speedup_cold={:.2}x speedup_warm={:.2}x",
            set_cli_cold_ms / set_native_cold_ms.max(0.001),
            set_cli_warm_ms / set_native_warm_ms.max(0.001)
        );

        // 3. Real signed .app bundle read-only check (avoids SIP xattr failure on copied /System bundles)
        let calc = Path::new("/System/Applications/Calculator.app");
        if calc.is_dir() {
            bench_target("apple_app_calculator_ro", calc, calc, None, "identifier \"com.apple.calculator\"");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn linux_same_version_changed_sha_reinstalls_and_then_converges_on_worker_current() {
        struct AllowAllLinuxLibs;
        impl LinuxSharedLibVerifier for AllowAllLinuxLibs {
            fn verify(&self, _bin_path: &Path) -> Result<(), String> {
                Ok(())
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_lin_same_ver_sha_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        fs::create_dir_all(&state_dir).unwrap();

        let make_manifest = |version: &str, bytes: &[u8]| -> Vec<u8> {
            let sha = sha256_hex(bytes);
            serde_json::to_vec(&serde_json::json!({
                "schemaVersion": 1,
                "artifact": {
                    "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                    "os": "linux",
                    "arch": "x64",
                    "size": bytes.len(),
                    "sha256": sha,
                },
                "build": { "source": "test", "version": version }
            }))
            .unwrap()
        };

        let bin_a = b"linux-worker-1.0.0-build-a".to_vec();
        let sha_a = sha256_hex(&bin_a);
        let man_a = make_manifest("1.0.0", &bin_a);

        let bin_b = b"linux-worker-1.0.0-build-b-rebuilt".to_vec();
        let sha_b = sha256_hex(&bin_b);
        let man_b = make_manifest("1.0.0", &bin_b);

        let current_bin = std::sync::Arc::new(std::sync::Mutex::new((bin_a.clone(), man_a.clone())));
        let bin_downloads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let bin_downloads_srv = std::sync::Arc::clone(&bin_downloads);
        let cur_srv = std::sync::Arc::clone(&current_bin);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cur = std::sync::Arc::clone(&cur_srv);
                let dl_cnt = std::sync::Arc::clone(&bin_downloads_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first = req.lines().next().unwrap_or("");
                    let (b, m) = {
                        let g = cur.lock().unwrap();
                        g.clone()
                    };
                    let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                        m
                    } else {
                        dl_cnt.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                        b
                    };
                    let sha = sha256_hex(&body);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 1.0.0\r\nConnection: close\r\n\r\n",
                        body.len(),
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv-lin-sha".into(),
            server_url: format!("http://127.0.0.1:{port}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let verifier = AllowAllLinuxLibs;

        // 1. Fresh install of 1.0.0 (SHA A)
        let o1 = install_or_refresh_platform_worker_core(
            &state_dir,
            &cred,
            None,
            None,
            "linux",
            "x64",
            &|| false,
            Some(&verifier),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        )
        .await;
        assert!(o1.updated);
        assert_eq!(o1.artifact_sha256.as_deref(), Some(sha_a.as_str()));
        assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

        // 2. Same version AND same SHA -> worker_current without downloading binary
        let o2 = install_or_refresh_platform_worker_core(
            &state_dir,
            &cred,
            Some("1.0.0"),
            Some(&sha_a),
            "linux",
            "x64",
            &|| false,
            Some(&verifier),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        )
        .await;
        assert!(!o2.updated);
        assert_eq!(o2.reason, "worker_current");
        assert_eq!(o2.artifact_sha256.as_deref(), Some(sha_a.as_str()));
        assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

        // 3. Republish 1.0.0 with SHA B != SHA A (same version string!) -> MUST download & install B!
        *current_bin.lock().unwrap() = (bin_b.clone(), man_b);
        let o3 = install_or_refresh_platform_worker_core(
            &state_dir,
            &cred,
            Some("1.0.0"),
            Some(&sha_a),
            "linux",
            "x64",
            &|| false,
            Some(&verifier),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        )
        .await;
        assert!(o3.updated, "same-version rebuild must update binary: {o3:?}");
        assert_eq!(o3.reason, "updated");
        assert_eq!(o3.artifact_sha256.as_deref(), Some(sha_b.as_str()));
        assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 2);
        let installed_bin = state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
            .join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
        assert_eq!(fs::read(&installed_bin).unwrap(), bin_b);

        // 4. Subsequent check with SHA B -> worker_current
        let o4 = install_or_refresh_platform_worker_core(
            &state_dir,
            &cred,
            Some("1.0.0"),
            Some(&sha_b),
            "linux",
            "x64",
            &|| false,
            Some(&verifier),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            None,
        )
        .await;
        assert!(!o4.updated);
        assert_eq!(o4.reason, "worker_current");
        assert_eq!(o4.artifact_sha256.as_deref(), Some(sha_b.as_str()));
        assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 2);

        srv.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_same_version_changed_sha_refuses_worker_current_and_requests_download() {
        let dir = std::env::temp_dir().join(format!("rd_win_same_ver_sha_{}", Uuid::new_v4()));
        let state_dir = dir.join("state");
        let win_dir = state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join("win32-x64");
        fs::create_dir_all(&win_dir).unwrap();

        let make_win_manifest = |version: &str, exe: &[u8], vd: &[u8]| -> Vec<u8> {
            serde_json::to_vec(&serde_json::json!({
                "manifestVersion": 2,
                "workerVersion": version,
                "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
                "ipcVersion": REMOTE_DESKTOP_WORKER_IPC_VERSION,
                "os": "win32",
                "arch": "x64",
                "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
                "size": exe.len(),
                "sha256": sha256_hex(exe),
                "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "libwebrtcRevision": LIBWEBRTC_REVISION,
                "virtualDisplay": {
                    "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
                    "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
                    "size": vd.len(),
                    "sha256": sha256_hex(vd),
                },
                "toolchain": {
                    "msvc": "14.42",
                    "windowsSdk": "10.0.22621.0",
                    "cmake": "3.30.0",
                    "ninja": "1.12.1",
                    "depotTools": DEPOT_TOOLS_REVISION,
                }
            }))
            .unwrap()
        };

        let exe_a = b"win-exe-1.0.0-a".to_vec();
        let vd_a = b"win-vd-1.0.0-a".to_vec();
        let sha_a = sha256_hex(&exe_a);
        let man_a = make_win_manifest("1.0.0", &exe_a, &vd_a);
        let manifest_name = format!(
            "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        );
        fs::write(win_dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME), &exe_a).unwrap();
        fs::write(win_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), &vd_a).unwrap();
        fs::write(win_dir.join(&manifest_name), &man_a).unwrap();

        let exe_b = b"win-exe-1.0.0-b-rebuilt".to_vec();
        let man_b = make_win_manifest("1.0.0", &exe_b, &vd_a);

        let current_remote = std::sync::Arc::new(std::sync::Mutex::new((exe_a.clone(), man_a.clone())));
        let exe_downloads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let exe_downloads_srv = std::sync::Arc::clone(&exe_downloads);
        let cur_srv = std::sync::Arc::clone(&current_remote);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cur = std::sync::Arc::clone(&cur_srv);
                let dl_cnt = std::sync::Arc::clone(&exe_downloads_srv);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first = req.lines().next().unwrap_or("");
                    let (exe, man) = {
                        let g = cur.lock().unwrap();
                        g.clone()
                    };
                    let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                        man
                    } else if first.contains(ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY) {
                        b"win-vd-1.0.0-a".to_vec()
                    } else {
                        dl_cnt.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                        exe
                    };
                    let sha = sha256_hex(&body);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 1.0.0\r\nConnection: close\r\n\r\n",
                        body.len(),
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv-win-sha".into(),
            server_url: format!("http://127.0.0.1:{port}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };

        // 1. Matching local SHA A and remote SHA A -> worker_current with zero exe download
        let same = install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
            &state_dir,
            &cred,
            Some("1.0.0"),
            Some(&sha_a),
            "win",
            "x64",
            &|| false,
        )
        .await;
        assert_eq!(same.reason, "worker_current");
        assert_eq!(same.artifact_sha256.as_deref(), Some(sha_a.as_str()));
        assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 0);

        // 2. Remote updates to 1.0.0 with SHA B -> MUST NOT return worker_current, and MUST request exe download
        // (tested both with current_sha256=Some(sha_a) and even when current_sha256=None via disk verification).
        *current_remote.lock().unwrap() = (exe_b, man_b);
        let diff_with_sha = install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
            &state_dir,
            &cred,
            Some("1.0.0"),
            Some(&sha_a),
            "win",
            "x64",
            &|| false,
        )
        .await;
        assert_ne!(diff_with_sha.reason, "worker_current");
        assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

        let diff_disk_only = install_or_refresh_platform_worker_cancellable_for_target(
            &state_dir,
            &cred,
            Some("1.0.0"),
            "win",
            "x64",
            &|| false,
        )
        .await;
        assert_ne!(diff_disk_only.reason, "worker_current");
        assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 2);

        srv.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
