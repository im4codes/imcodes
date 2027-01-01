use crate::enrollment::ControlledNodeCredential;
use crate::extension::{RemoteDesktopBridge, TryRunIdleError};
use crate::kvm::{KvmPlugin, KVM_ERROR_KVM_UNAVAILABLE, KVM_OCU_TOOL_KVM_ATX, KVM_OCU_TOOL_KVM_MSD, KVM_OCU_TOOL_SCREENSHOT};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest as _, Sha256};
use zune_jpeg::zune_core::colorspace::ColorSpace as JpegColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions as JpegDecoderOptions;
use zune_jpeg::JpegDecoder;
#[cfg(target_os = "linux")]
use crate::remote_desktop::linux_desktop::should_enable_linux_desktop_a11y_self_heal_env;
use crate::remote_desktop::linux_desktop::{
    CachedLinuxDesktopA11yStatus, LinuxDesktopA11yCoordination,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::sync::OwnedRwLockReadGuard;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
use tokio::sync::{mpsc, oneshot, watch, Mutex, Semaphore};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

mod ui_tree_blocklist;
mod protocol_constants;
mod validation;
mod manager_core;
mod manager_dispatch_1;
mod manager_dispatch_2;
mod manager_execute;
mod linux_a11y;
mod browser_process;
mod browser_trust_cdp;
mod browser_controller;
mod browser_wait_batch;
mod macos_helper_install;
mod ocu_binary_process;
mod macos_cg_core;
mod macos_window_hit_test;
mod macos_native_ax_1;
mod macos_native_ax_2;
mod macos_aidesk_cgevent;
mod macos_direct_input;
mod windows_fast_input;
mod windows_direct_input;
mod linux_x11_input;
mod linux_direct_input;
mod test_hooks_and_fg;
mod ocu_mcp_client;
mod batch_helpers;
mod foreground_and_batch_1;
mod foreground_and_batch_2;
mod unlock_screen;
mod manager_unlock;

#[allow(unused_imports)]
use self::ui_tree_blocklist::*;
#[allow(unused_imports)]
use self::protocol_constants::*;
#[allow(unused_imports)]
use self::validation::*;
#[allow(unused_imports)]
use self::manager_core::*;
#[allow(unused_imports)]
use self::manager_dispatch_1::*;
#[allow(unused_imports)]
use self::manager_dispatch_2::*;
#[allow(unused_imports)]
use self::manager_execute::*;
#[allow(unused_imports)]
use self::linux_a11y::*;
#[allow(unused_imports)]
use self::browser_process::*;
#[allow(unused_imports)]
use self::browser_trust_cdp::*;
#[allow(unused_imports)]
use self::browser_controller::*;
#[allow(unused_imports)]
use self::browser_wait_batch::*;
#[allow(unused_imports)]
use self::macos_helper_install::*;
#[allow(unused_imports)]
use self::ocu_binary_process::*;
#[allow(unused_imports)]
use self::macos_cg_core::*;
#[allow(unused_imports)]
use self::macos_window_hit_test::*;
#[allow(unused_imports)]
use self::macos_native_ax_1::*;
#[allow(unused_imports)]
use self::macos_native_ax_2::*;
#[allow(unused_imports)]
use self::macos_aidesk_cgevent::*;
#[allow(unused_imports)]
use self::macos_direct_input::*;
#[allow(unused_imports)]
use self::windows_fast_input::*;
#[allow(unused_imports)]
use self::windows_direct_input::*;
#[allow(unused_imports)]
use self::linux_x11_input::*;
#[allow(unused_imports)]
use self::linux_direct_input::*;
#[allow(unused_imports)]
use self::test_hooks_and_fg::*;
#[allow(unused_imports)]
use self::ocu_mcp_client::*;
#[allow(unused_imports)]
use self::batch_helpers::*;
#[allow(unused_imports)]
use self::foreground_and_batch_1::*;
#[allow(unused_imports)]
use self::foreground_and_batch_2::*;
#[allow(unused_imports)]
use self::unlock_screen::*;
#[allow(unused_imports)]
use self::manager_unlock::*;

pub use self::ui_tree_blocklist::COMPUTER_USE_MSG;
pub use self::ui_tree_blocklist::COMPUTER_USE_RESULT_MSG;
pub use self::ui_tree_blocklist::COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY;
pub use self::ui_tree_blocklist::DEFAULT_UI_TREE_BLOCKLIST_APPS;
pub use self::ui_tree_blocklist::UI_TREE_BLOCKLIST_MAX_APPS;
pub use self::ui_tree_blocklist::UI_TREE_BLOCKLIST_MAX_APP_LENGTH;
pub use self::ui_tree_blocklist::UI_TREE_APP_BLOCKED_ERROR_PREFIX;
pub use self::ui_tree_blocklist::UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX;
pub use self::ui_tree_blocklist::normalize_ui_tree_app_identifier;
pub use self::ui_tree_blocklist::default_ui_tree_blocklist;
pub use self::ui_tree_blocklist::effective_ui_tree_blocklist;
pub use self::ui_tree_blocklist::expand_ui_tree_blocklist_for_platform;
pub use self::ui_tree_blocklist::match_blocked_ui_tree_app;
pub use self::ui_tree_blocklist::format_ui_tree_app_blocked_error;
pub use self::protocol_constants::COMPUTER_USE_DEFAULT_TIMEOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_MIN_TIMEOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_MAX_TIMEOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_SHELL_MAX_TIMEOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_SHELL_CONCURRENCY_LIMIT;
pub use self::protocol_constants::COMPUTER_USE_MAX_ARGUMENT_BYTES;
pub use self::protocol_constants::COMPUTER_USE_MAX_TEXT_BYTES;
pub use self::protocol_constants::COMPUTER_USE_MAX_IMAGE_BASE64_BYTES;
pub use self::protocol_constants::COMPUTER_USE_MAX_ERROR_BYTES;
pub use self::protocol_constants::SHELL_SESSION1_OUTPUT_MAX_BYTES;
pub use self::protocol_constants::COMPUTER_USE_DRAG_DURATION_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_DRAG_DURATION_MAX_MS;
pub use self::protocol_constants::MACOS_AIDESK_APP_NAME;
pub use self::protocol_constants::MACOS_COMPUTER_USE_APP_NAME;
pub use self::protocol_constants::MACOS_AIDESK_EXECUTABLE;
pub use self::protocol_constants::MACOS_COMPUTER_USE_EXECUTABLE;
pub use self::protocol_constants::MACOS_COMPUTER_USE_LEGACY_EXECUTABLE;
pub use self::protocol_constants::MACOS_SONOMA_DARWIN_MAJOR;
pub use self::protocol_constants::build_browser_user_agent_metadata;
pub use self::protocol_constants::COMPUTER_USE_TOOLS;
pub use self::protocol_constants::COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS;
pub use self::protocol_constants::COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS;
pub use self::protocol_constants::COMPUTER_USE_ACTION_BATCH_MAX_STEPS;
pub use self::protocol_constants::COMPUTER_USE_BROWSER_BATCH_MAX_STEPS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_SLEEP_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_SLEEP_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_STEP_RETRIES_MIN;
pub use self::protocol_constants::COMPUTER_USE_BATCH_STEP_RETRIES_MAX;
pub use self::protocol_constants::COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES;
pub use self::protocol_constants::COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS;
pub use self::protocol_constants::COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS;
pub use self::protocol_constants::COMPUTER_USE_BROWSER_WAIT_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_BROWSER_WAIT_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MIN;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MAX;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD;
pub use self::protocol_constants::COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES;
pub use self::validation::ValidatedComputerUseRequest;
pub use self::validation::ComputerUseResultPayload;
pub use self::validation::validate_computer_use_frame;
pub use self::manager_core::ComputerUseManager;
pub use self::browser_process::normalize_browser_user_agent;
pub use self::browser_process::build_browser_launch_args_for_display;
pub use self::browser_wait_batch::parse_darwin_major_version;
pub use self::macos_helper_install::macos_required_helper_name;
pub use self::macos_helper_install::macos_aidesk_bundle_has_required_helper;
pub use self::macos_helper_install::macos_open_computer_use_candidates;
pub use self::macos_helper_install::OCU_SOURCE_DIGEST_FILENAME;
pub use self::macos_helper_install::WINDOWS_DEFAULT_OCU_DIR;
pub use self::macos_helper_install::LINUX_SYSTEM_OCU_DIR;
pub use self::macos_helper_install::validate_macos_archive_entries;
pub use self::macos_helper_install::read_sha256_marker;
pub use self::macos_helper_install::write_sha256_marker;
pub use self::macos_helper_install::ensure_computer_use_helper_installed;
pub use self::macos_helper_install::select_open_computer_use_binary_with;
#[cfg(any(target_os = "macos", test))]
pub use self::ocu_binary_process::INTERNAL_SPAWN_DISCLAIMED_FLAG;
#[cfg(any(target_os = "macos", test))]
pub use self::ocu_binary_process::INTERNAL_MACOS_TYPE_TEXT_FLAG;
#[cfg(any(target_os = "macos", test))]
pub use self::ocu_binary_process::INTERNAL_MACOS_CLICK_FLAG;
#[cfg(target_os = "macos")]
pub use self::macos_aidesk_cgevent::run_macos_cgevent_click_cli;
#[cfg(target_os = "macos")]
pub use self::macos_aidesk_cgevent::run_macos_cgevent_type_text_cli;
#[cfg(any(target_os = "macos", test))]
pub use self::test_hooks_and_fg::validate_disclaimed_macos_spawn_args_with;
#[cfg(target_os = "macos")]
pub use self::test_hooks_and_fg::run_disclaimed_macos_spawn_cli;
pub(crate) use self::manager_execute::is_linux_at_spi_accessibility_failure;
#[cfg_attr(not(any(target_os = "linux", test)), allow(unused_imports))]
pub(crate) use self::linux_a11y::trigger_linux_desktop_a11y_self_heal_with;
#[cfg_attr(not(test), allow(unused_imports))]
pub(crate) use self::macos_helper_install::publish_extracted_app_when_idle;
#[cfg(target_os = "macos")]
#[allow(unused_imports)]
pub(crate) use self::macos_helper_install::install_macos_aidesk_app_from_archive;
#[cfg(target_os = "macos")]
pub(crate) use self::macos_helper_install::install_macos_aidesk_app_from_archive_when_idle;
#[cfg(target_os = "macos")]
pub(crate) use self::macos_helper_install::stage_macos_computer_use_helper_archive;
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(unused_imports))]
pub(crate) use self::test_hooks_and_fg::is_macos_aidesk_ocu_binary;

pub(crate) use self::unlock_screen::UnlockPrePerformHook;

#[cfg(test)]
pub(crate) use self::unlock_screen::{
    TestUnlockBackend, UnlockPerformOutcome, UnlockPlatformState,
};

#[cfg(test)]
pub(crate) mod tests;
