//! Standalone pure-Rust local automation engine for paired Bluetooth proximity
//! and phone screen keyword triggers with unified custom actions.

pub mod actions;
pub mod ble_proof_client;
pub mod bluetooth;
pub mod config;
pub mod edge_unlock;
pub mod keyword_watcher;
pub mod ocr;
pub mod phone;
pub mod protocol;
pub mod screen_lock;
pub mod serve;
pub mod startup_probe;
pub mod unlock_proof;
