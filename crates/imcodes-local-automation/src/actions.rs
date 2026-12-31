//! Unified custom action executor shared across Bluetooth, PC lock/unlock, and phone keyword triggers.

use crate::config::{
    validate_webhook_url, AutomationAction, PhoneGestureKind, PhonePlatform,
};
use crate::edge_unlock::trigger_edge_proximity_unlock;
use crate::phone::PhoneBackend;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use reqwest::redirect::Policy;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const MAX_COMMAND_OUTPUT_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Default)]
pub struct ActionContext {
    pub trigger: String,
    pub device_name: String,
    pub keyword: String,
    pub matched_text: String,
    pub matched_bbox: Option<[f32; 4]>,
}

impl ActionContext {
    pub fn matched_center(&self) -> Option<(f32, f32)> {
        let [x, y, w, h] = self.matched_bbox?;
        Some(((x + w / 2.0).clamp(0.0, 1.0), (y + h / 2.0).clamp(0.0, 1.0)))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActionExecutionResult {
    pub index: usize,
    pub action_type: String,
    pub ok: bool,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotifySessionEvent {
    #[serde(default)]
    pub session_name: Option<String>,
    #[serde(default)]
    pub server_id: Option<String>,
    pub message: String,
}

pub trait ActionHost: Send + Sync {
    fn lock_pc(&self) -> Result<(), String>;
    /// Invoked immediately after `lock_pc()` succeeds, before any subsequent
    /// action in the same batch runs.
    fn on_pc_locked(&self) {}
    fn unlock_pc(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>>;
    fn emit_notify_session(&self, event: NotifySessionEvent);
    fn phone_backend(&self, platform: PhonePlatform) -> Option<Arc<dyn PhoneBackend>>;
}

pub struct DefaultActionHost {
    pub edge_panel_url: String,
    pub unlock_token: Option<String>,
    pub phones: HashMap<PhonePlatform, Arc<dyn PhoneBackend>>,
    pub on_notify: Arc<dyn Fn(NotifySessionEvent) + Send + Sync>,
    pub on_pc_locked: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl ActionHost for DefaultActionHost {
    fn lock_pc(&self) -> Result<(), String> {
        crate::screen_lock::lock_pc()
    }

    fn on_pc_locked(&self) {
        if let Some(cb) = &self.on_pc_locked {
            cb();
        }
    }

    fn unlock_pc(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
        let url = self.edge_panel_url.clone();
        let token = self.unlock_token.clone();
        Box::pin(async move {
            let Some(tok) = token.filter(|t| !t.trim().is_empty()) else {
                return Err("unlock token not configured".into());
            };
            trigger_edge_proximity_unlock(&url, &tok).await
        })
    }

    fn emit_notify_session(&self, event: NotifySessionEvent) {
        (self.on_notify)(event);
    }

    fn phone_backend(&self, platform: PhonePlatform) -> Option<Arc<dyn PhoneBackend>> {
        self.phones.get(&platform).cloned()
    }
}

/// Interpolate `{{trigger}}`, `{{deviceName}}`, `{{keyword}}`, and `{{matchedText}}`.
pub fn render_template(template: &str, ctx: &ActionContext) -> String {
    template
        .replace("{{trigger}}", &ctx.trigger)
        .replace("{{deviceName}}", &ctx.device_name)
        .replace("{{keyword}}", &ctx.keyword)
        .replace("{{matchedText}}", &ctx.matched_text)
}

fn action_type_name(action: &AutomationAction) -> &'static str {
    match action {
        AutomationAction::LockPc => "lock_pc",
        AutomationAction::UnlockPc => "unlock_pc",
        AutomationAction::LockPhone { .. } => "lock_phone",
        AutomationAction::PhoneGesture { .. } => "phone_gesture",
        AutomationAction::RunCommand { .. } => "run_command",
        AutomationAction::Webhook { .. } => "webhook",
        AutomationAction::NotifySession { .. } => "notify_session",
    }
}

/// Execute actions sequentially, returning per-action structured results.
pub async fn execute_actions(
    actions: &[AutomationAction],
    ctx: &ActionContext,
    host: &dyn ActionHost,
) -> Vec<ActionExecutionResult> {
    let mut results = Vec::with_capacity(actions.len());
    for (index, action) in actions.iter().enumerate() {
        let action_type = action_type_name(action).to_string();
        let outcome = execute_one_action(action, ctx, host).await;
        results.push(match outcome {
            Ok(detail) => ActionExecutionResult {
                index,
                action_type,
                ok: true,
                detail,
            },
            Err(err) => ActionExecutionResult {
                index,
                action_type,
                ok: false,
                detail: err,
            },
        });
    }
    results
}

async fn execute_one_action(
    action: &AutomationAction,
    ctx: &ActionContext,
    host: &dyn ActionHost,
) -> Result<String, String> {
    match action {
        AutomationAction::LockPc => {
            host.lock_pc()?;
            host.on_pc_locked();
            Ok("pc_locked".into())
        }
        AutomationAction::UnlockPc => {
            host.unlock_pc().await?;
            Ok("pc_unlock_requested".into())
        }
        AutomationAction::LockPhone {
            device_platform,
            device_id,
        } => {
            let backend = host
                .phone_backend(*device_platform)
                .ok_or_else(|| format!("phone backend unavailable for {device_platform:?}"))?;
            backend.lock_device(device_id).await?;
            Ok("phone_locked".into())
        }
        AutomationAction::PhoneGesture {
            device_platform,
            device_id,
            gesture,
            x,
            y,
        } => {
            let backend = host
                .phone_backend(*device_platform)
                .ok_or_else(|| format!("phone backend unavailable for {device_platform:?}"))?;
            let coords = match gesture {
                PhoneGestureKind::TapMatched => Some(
                    ctx.matched_center()
                        .ok_or_else(|| "tap_matched requires a matched element bbox".to_string())?,
                ),
                PhoneGestureKind::TapXy => {
                    let (Some(px), Some(py)) = (*x, *y) else {
                        return Err("tap_xy requires x and y coordinates".into());
                    };
                    Some((px, py))
                }
                _ => None,
            };
            backend.perform_gesture(device_id, *gesture, coords).await?;
            Ok(format!("gesture_executed:{gesture:?}"))
        }
        AutomationAction::RunCommand {
            command,
            args,
            timeout_sec,
        } => {
            let rendered_args: Vec<String> = args.iter().map(|a| render_template(a, ctx)).collect();
            run_argv_command(command, &rendered_args, Duration::from_secs((*timeout_sec).clamp(1, 120))).await
        }
        AutomationAction::Webhook {
            url,
            headers,
            body_template,
            timeout_sec,
        } => {
            let parsed = validate_webhook_url(url).map_err(|e| e.to_string())?;
            let body = render_template(body_template, ctx);
            let mut header_map = HeaderMap::new();
            for (k, v) in headers {
                let name = HeaderName::from_bytes(k.trim().as_bytes())
                    .map_err(|e| format!("invalid webhook header name '{k}': {e}"))?;
                let val = HeaderValue::from_str(&render_template(v, ctx))
                    .map_err(|e| format!("invalid webhook header value for '{k}': {e}"))?;
                header_map.insert(name, val);
            }
            if !header_map.contains_key(CONTENT_TYPE) {
                let ct = if body.trim_start().starts_with('{') || body.trim_start().starts_with('[') {
                    "application/json"
                } else {
                    "text/plain; charset=utf-8"
                };
                header_map.insert(CONTENT_TYPE, HeaderValue::from_static(ct));
            }
            let client = Client::builder()
                .timeout(Duration::from_secs((*timeout_sec).clamp(1, 120)))
                .redirect(Policy::none())
                .build()
                .map_err(|e| format!("failed to build webhook client: {e}"))?;
            let resp = client
                .post(parsed)
                .headers(header_map)
                .body(body)
                .send()
                .await
                .map_err(|e| format!("webhook request failed: {e}"))?;
            let status = resp.status();
            if !status.is_success() {
                return Err(format!("webhook returned HTTP {}", status.as_u16()));
            }
            Ok(format!("http_{}", status.as_u16()))
        }
        AutomationAction::NotifySession {
            session_name,
            server_id,
            message_template,
        } => {
            let message = render_template(message_template, ctx);
            host.emit_notify_session(NotifySessionEvent {
                session_name: session_name.clone(),
                server_id: server_id.clone(),
                message,
            });
            Ok("session_notified".into())
        }
    }
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    reader: Option<R>,
    cap: usize,
) -> String {
    let Some(mut r) = reader else {
        return String::new();
    };
    let mut buf = Vec::with_capacity(cap.min(1024));
    let mut limited = (&mut r).take((cap + 1) as u64);
    let _ = limited.read_to_end(&mut buf).await;
    let truncated = buf.len() > cap;
    if truncated {
        buf.truncate(cap);
    }
    let mut out = String::from_utf8_lossy(&buf).into_owned();
    if truncated {
        out.push_str("...[truncated]");
    }
    out
}

/// Execute an external command directly via argv (never `sh -c`) with timeout and bounded output.
pub async fn run_argv_command(
    command: &str,
    args: &[String],
    timeout: Duration,
) -> Result<String, String> {
    if command.trim().is_empty() || command.contains('\0') {
        return Err("invalid command executable".into());
    }
    let mut child = Command::new(command)
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("failed to spawn command '{command}': {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(read_capped(stdout_pipe, MAX_COMMAND_OUTPUT_BYTES));
    let stderr_task = tokio::spawn(read_capped(stderr_pipe, MAX_COMMAND_OUTPUT_BYTES));

    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => return Err(format!("command wait failed: {e}")),
        Err(_) => {
            let _ = child.start_kill();
            return Err(format!("command timed out after {}s", timeout.as_secs()));
        }
    };

    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    if status.success() {
        Ok(stdout.trim().to_string())
    } else {
        let code = status.code().unwrap_or(-1);
        let msg = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        Err(format!("command exited with {code}: {msg}"))
    }
}
