use super::driver::{KvmDriver, KvmMsdRequest, KvmProbeResult};
use super::{
    KvmError, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL, KVM_ERROR_INVALID_URL_SCHEME,
    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, KVM_ERROR_PATH_TRAVERSAL, KVM_LIMIT_MSD_MAX_IMAGE_NAME_CHARS,
    KVM_LIMIT_MSD_MAX_URL_BYTES, KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT,
    KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT,
    KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM, KVM_MSD_MODE_FLASH,
};
use serde_json::Value;
use std::sync::Arc;
use url::Url;

pub struct KvmMsdController {
    driver: Arc<dyn KvmDriver>,
}

impl KvmMsdController {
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
            .unwrap_or(KVM_MSD_ACTION_STATUS)
            .to_string();

        if !matches!(
            action.as_str(),
            KVM_MSD_ACTION_STATUS
                | KVM_MSD_ACTION_LIST
                | KVM_MSD_ACTION_UPLOAD_URL
                | KVM_MSD_ACTION_BIND
                | KVM_MSD_ACTION_MOUNT
                | KVM_MSD_ACTION_UNMOUNT
                | KVM_MSD_ACTION_REMOVE
        ) {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                format!("Unsupported MSD action: {action}"),
            ));
        }

        if probed.msd_non_otg {
            return Err(KvmError::new(
                KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                "MSD is unavailable on non-OTG hardware",
            ));
        }

        let image = match payload.get("image") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                validate_msd_image_name(s)?;
                Some(s.clone())
            }
            Some(_) => {
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "Invalid MSD image field",
                ))
            }
        };

        let url = match payload.get("url") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                validate_msd_image_url(s)?;
                Some(s.clone())
            }
            Some(_) => {
                return Err(KvmError::new(KVM_ERROR_INVALID_URL, "Invalid MSD url field"))
            }
        };

        let mode = match payload.get("mode") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let m = s.trim().to_ascii_lowercase();
                if m != KVM_MSD_MODE_CDROM && m != KVM_MSD_MODE_FLASH {
                    return Err(KvmError::new(
                        KVM_ERROR_INVALID_REQUEST,
                        "MSD mode must be cdrom or flash",
                    ));
                }
                Some(m)
            }
            Some(_) => {
                return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid MSD mode"))
            }
        };

        if matches!(action.as_str(), KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND)
            && url.is_none()
        {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_URL,
                "MSD url is required for upload_url/bind",
            ));
        }
        if action == KVM_MSD_ACTION_REMOVE && image.is_none() {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                "MSD image name is required for remove",
            ));
        }

        self.driver
            .msd(KvmMsdRequest {
                action,
                image,
                url,
                mode,
            })
            .await
    }
}

pub fn validate_msd_image_name(raw: &str) -> Result<(), KvmError> {
    if !super::is_non_empty_bounded_utf16(raw, KVM_LIMIT_MSD_MAX_IMAGE_NAME_CHARS) {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            "Invalid MSD image name length",
        ));
    }
    if raw.contains('\0')
        || raw.contains('/')
        || raw.contains('\\')
        || raw == "."
        || raw == ".."
        || raw.contains("..")
        || raw.contains('\r')
        || raw.contains('\n')
    {
        return Err(KvmError::new(
            KVM_ERROR_PATH_TRAVERSAL,
            "Unsafe MSD image name rejected",
        ));
    }
    Ok(())
}

pub fn validate_msd_image_url(raw: &str) -> Result<(), KvmError> {
    if raw.trim().is_empty() || raw.len() > KVM_LIMIT_MSD_MAX_URL_BYTES {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "Invalid MSD image URL length",
        ));
    }
    if raw.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "MSD image URL contains invalid whitespace or control bytes",
        ));
    }
    let parsed = Url::parse(raw)
        .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Malformed MSD image URL"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if !matches!(
        scheme.as_str(),
        "http" | "https" | "smb" | "nfs" | "sftp" | "nbd"
    ) {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL_SCHEME,
            "Unsupported MSD image URL scheme",
        ));
    }
    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "MSD image URL missing host",
        ));
    }
    Ok(())
}
