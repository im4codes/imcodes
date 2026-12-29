//! Loopback-only client for local `imcodes-edge` proximity unlock (`127.0.0.1:43751`).
//!
//! Performs the exact two-step local panel handshake:
//! 1. `GET /` -> extract `aidesk-local-session` cookie and embedded CSRF token
//! 2. `POST /api/action` with cookie, `Origin`, `x-aidesk-csrf`, and JSON
//!    `{ "action": "proximity_unlock", "token": "<bearer>" }`
//!
//! The bearer token is never logged or echoed in error messages.

use reqwest::header::{CONTENT_TYPE, COOKIE, ORIGIN, SET_COOKIE};
use reqwest::Client;
use serde_json::json;
use std::time::Duration;
use url::Url;

pub const DEFAULT_EDGE_PANEL_BASE_URL: &str = "http://127.0.0.1:43751";
pub const LOCAL_PANEL_COOKIE_NAME: &str = "aidesk-local-session";
pub const LOCAL_PANEL_CSRF_HEADER: &str = "x-aidesk-csrf";
pub const PROXIMITY_UNLOCK_ACTION: &str = "proximity_unlock";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

fn validate_loopback_base_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("invalid edge panel url: {e}"))?;
    if parsed.scheme() != "http" {
        return Err("edge panel url must use http on loopback".into());
    }
    let host = parsed.host_str().unwrap_or("");
    let is_loopback = host == "127.0.0.1"
        || host.eq_ignore_ascii_case("localhost")
        || host == "::1"
        || host == "[::1]";
    if !is_loopback {
        return Err("edge panel url must target loopback only".into());
    }
    Ok(parsed)
}

fn redact_secret(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        return text.to_string();
    }
    text.replace(secret, "[REDACTED]")
}

/// Extract the `aidesk-local-session=<value>` pair from `Set-Cookie` headers.
pub fn extract_session_cookie(set_cookie_values: &[String]) -> Option<String> {
    let prefix = format!("{LOCAL_PANEL_COOKIE_NAME}=");
    for raw in set_cookie_values {
        let first_part = raw.split(';').next()?.trim();
        if first_part.starts_with(&prefix) && first_part.len() > prefix.len() {
            return Some(first_part.to_string());
        }
    }
    None
}

/// Extract the CSRF token embedded in `GET /` HTML (`"csrf":"..."`).
pub fn extract_csrf_token(html: &str) -> Option<String> {
    for marker in ["\"csrf\":\"", "\"csrf\": \""] {
        if let Some(start) = html.find(marker) {
            let rest = &html[start + marker.len()..];
            if let Some(end) = rest.find('"') {
                let token = rest[..end].trim();
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
        }
    }
    None
}

/// Call the local `imcodes-edge` panel to trigger `proximity_unlock`.
pub async fn trigger_edge_proximity_unlock(
    base_url: &str,
    bearer_token: &str,
) -> Result<(), String> {
    let token = bearer_token.trim();
    if token.is_empty() {
        return Err("proximity unlock token is missing".into());
    }
    let base = validate_loopback_base_url(base_url)?;
    let origin = format!(
        "{}://{}{}",
        base.scheme(),
        base.host_str().unwrap_or("127.0.0.1"),
        base.port().map(|p| format!(":{p}")).unwrap_or_default()
    );
    let root_url = base
        .join("/")
        .map_err(|e| format!("failed to build edge panel root url: {e}"))?;
    let action_url = base
        .join("/api/action")
        .map_err(|e| format!("failed to build edge panel action url: {e}"))?;

    let client = Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|e| format!("failed to build loopback HTTP client: {e}"))?;

    let get_resp = client
        .get(root_url)
        .send()
        .await
        .map_err(|e| redact_secret(&format!("edge panel handshake failed: {e}"), token))?;
    if !get_resp.status().is_success() {
        return Err(format!(
            "edge panel handshake returned HTTP {}",
            get_resp.status().as_u16()
        ));
    }

    let set_cookies: Vec<String> = get_resp
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_string))
        .collect();
    let cookie = extract_session_cookie(&set_cookies)
        .ok_or_else(|| "edge panel handshake missing session cookie".to_string())?;
    let html = get_resp
        .text()
        .await
        .map_err(|e| format!("failed to read edge panel handshake body: {e}"))?;
    let csrf = extract_csrf_token(&html)
        .ok_or_else(|| "edge panel handshake missing csrf token".to_string())?;

    let body = json!({
        "action": PROXIMITY_UNLOCK_ACTION,
        "token": token,
    });

    let post_resp = client
        .post(action_url)
        .header(COOKIE, cookie)
        .header(ORIGIN, origin)
        .header(LOCAL_PANEL_CSRF_HEADER, csrf)
        .header(CONTENT_TYPE, "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| redact_secret(&format!("edge proximity_unlock request failed: {e}"), token))?;

    let status = post_resp.status();
    let resp_text = post_resp.text().await.unwrap_or_default();
    let safe_body = redact_secret(resp_text.trim(), token);
    if !status.is_success() {
        return Err(format!(
            "edge proximity_unlock returned HTTP {}: {}",
            status.as_u16(),
            safe_body.chars().take(240).collect::<String>()
        ));
    }
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&resp_text) {
        if parsed.get("ok").and_then(serde_json::Value::as_bool) == Some(false) {
            let reason = parsed
                .get("error")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("request rejected");
            let safe_reason = redact_secret(reason.trim(), token);
            return Err(format!("edge proximity_unlock failed: {safe_reason}"));
        }
    }
    Ok(())
}
