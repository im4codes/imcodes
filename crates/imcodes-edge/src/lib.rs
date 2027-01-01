pub mod cli;
pub mod computer_use;
pub mod config;
pub mod enrollment;
pub mod exec;
pub mod extension;
pub mod external_mcp;
pub mod file_transfer;
pub mod hardware_id;
pub mod install_report;
pub mod instance_lock;
pub mod kvm;
pub mod live_control_p2p;
#[cfg(test)]
mod live_control_p2p_tests;
pub mod local_panel;
pub mod local_panel_window;
pub mod local_proximity_unlock;
#[cfg(test)]
mod local_proximity_unlock_tests;
pub mod macos_aidesk_refresh;
pub mod macos_fs_delegate;
pub mod macos_privacy;
pub mod port_forward;
pub mod qr;
pub mod remote_desktop;
pub mod service;
pub mod terminal;
pub mod terminal_screen;
#[cfg(all(test, unix))]
pub(crate) mod test_exec_script;
pub mod upgrade;
pub mod user_context;
pub mod windows_file_transfer;
pub mod ws_client;

pub use cli::{run_cli_with_extension, run_default_cli};
pub use config::DAEMON_VERSION;
pub use extension::{
    is_valid_extension_capability, EdgeExtension, EdgeExtensionContext, NoopEdgeExtension,
    NoopRemoteDesktopBridge, RemoteDesktopBridge,
};
