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
#[path = "tests/artifact/mod.rs"]
mod tests;
