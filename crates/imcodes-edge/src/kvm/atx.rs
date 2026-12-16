use super::driver::{KvmDriver, KvmProbeResult};
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_INVALID_REQUEST,
};
use serde_json::Value;
use std::sync::Arc;

pub struct KvmAtxController {
    driver: Arc<dyn KvmDriver>,
}

impl KvmAtxController {
    pub fn new(driver: Arc<dyn KvmDriver>) -> Self {
        Self { driver }
    }

    pub async fn handle_action(
        &self,
        payload: &Value,
        probed: &KvmProbeResult,
    ) -> Result<Value, KvmError> {
        let action = payload
            .get("action")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(KVM_ATX_ACTION_STATUS)
            .to_string();

        if !matches!(
            action.as_str(),
            KVM_ATX_ACTION_STATUS
                | KVM_ATX_ACTION_POWER
                | KVM_ATX_ACTION_POWER_LONG
                | KVM_ATX_ACTION_RESET
        ) {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                format!("Unsupported ATX action: {action}"),
            ));
        }
        if !probed.atx {
            return Err(KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                "ATX hardware control is unavailable",
            ));
        }
        self.driver.atx(action).await
    }
}
