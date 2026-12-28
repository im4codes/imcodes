use super::*;

pub(super) enum BatchWaitAbort {
    Deadline,
    Cancelled,
}

pub(super) async fn sleep_with_deadline_and_cancel(
    dur: Duration,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), BatchWaitAbort> {
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(BatchWaitAbort::Cancelled);
    }
    let rem = remaining_until(deadline);
    if rem.is_zero() || rem < dur {
        if !rem.is_zero() {
            let deadline_at = tokio::time::Instant::from_std(deadline);
            tokio::select! {
                _ = tokio::time::sleep_until(deadline_at) => {}
                _ = wait_cancel_changed(cancel_rx) => return Err(BatchWaitAbort::Cancelled),
            }
        }
        return if cancel_rx.has_changed().unwrap_or(false) {
            Err(BatchWaitAbort::Cancelled)
        } else {
            Err(BatchWaitAbort::Deadline)
        };
    }
    let wake_at = tokio::time::Instant::now() + dur;
    tokio::select! {
        _ = tokio::time::sleep_until(wake_at) => {}
        _ = wait_cancel_changed(cancel_rx) => return Err(BatchWaitAbort::Cancelled),
    }
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(BatchWaitAbort::Cancelled);
    }
    if remaining_until(deadline).is_zero() {
        return Err(BatchWaitAbort::Deadline);
    }
    Ok(())
}

pub(super) fn remaining_until(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

pub(super) async fn wait_for_cdp(
    http: &reqwest::Client,
    base: &str,
    mut child: Option<&mut SpawnedBrowserHandle>,
    deadline: Instant,
) -> Result<String, String> {
    let url = format!("{base}/json/version");
    while Instant::now() < deadline {
        if let Some(ref mut handle) = child {
            if let Some(code) = handle.try_wait_exit() {
                return Err(match code {
                    Some(c) => format!("browser_process_exited:{c}"),
                    None => "browser_process_exited".to_string(),
                });
            }
        }
        let req_timeout = remaining_until(deadline).min(Duration::from_secs(2));
        if let Ok(resp) = http.get(&url).timeout(req_timeout).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let ua = val
                        .get("User-Agent")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    return Ok(ua);
                }
            }
        }
        if let Some(ref mut handle) = child {
            if let Some(code) = handle.try_wait_exit() {
                return Err(match code {
                    Some(c) => format!("browser_process_exited:{c}"),
                    None => "browser_process_exited".to_string(),
                });
            }
        }
        let sleep_dur = remaining_until(deadline).min(Duration::from_millis(100));
        if sleep_dur.is_zero() {
            break;
        }
        tokio::time::sleep(sleep_dur).await;
    }
    Err("browser_debug_port_unavailable".to_string())
}

pub(super) async fn new_page_target(
    http: &reqwest::Client,
    base: &str,
    page_url: &str,
    deadline: Instant,
) -> Result<(String, Option<String>), String> {
    let encoded: String = url::form_urlencoded::byte_serialize(page_url.as_bytes()).collect();
    let endpoint = format!("{base}/json/new?{encoded}");
    let req_timeout = remaining_until(deadline).min(Duration::from_secs(10));
    if req_timeout.is_zero() {
        return Err("browser_timeout".to_string());
    }
    let mut resp = http
        .put(&endpoint)
        .timeout(req_timeout)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "browser_timeout".to_string()
            } else {
                format!("browser_target_failed:{e}")
            }
        })?;
    if resp.status().as_u16() == 405 {
        let req_timeout2 = remaining_until(deadline).min(Duration::from_secs(10));
        if req_timeout2.is_zero() {
            return Err("browser_timeout".to_string());
        }
        resp = http
            .get(&endpoint)
            .timeout(req_timeout2)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "browser_timeout".to_string()
                } else {
                    format!("browser_target_failed:{e}")
                }
            })?;
    }
    if !resp.status().is_success() {
        return Err(format!("browser_target_failed:{}", resp.status().as_u16()));
    }
    let val = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), resp.json::<Value>())
        .await
        .map_err(|_| "browser_timeout".to_string())?
        .map_err(|_| "browser_target_missing_ws".to_string())?;
    let ws = val
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .ok_or_else(|| "browser_target_missing_ws".to_string())?;
    let id = val
        .get("id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    Ok((ws, id))
}

pub(super) async fn connect_and_configure_page(
    ws_url: &str,
    args: &Map<String, Value>,
    version_ua: &str,
    deadline: Instant,
) -> Result<CdpClient, String> {
    let client = CdpClient::connect(ws_url, remaining_until(deadline).min(Duration::from_secs(30))).await?;
    let _ = client
        .call(
            "Page.enable",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(30)),
        )
        .await;

    let explicit_ua = optional_nonempty_str(args, "userAgent").map(ToString::to_string);
    let source_ua = match explicit_ua {
        Some(u) => u,
        None if !version_ua.is_empty() => version_ua.to_string(),
        None => eval_in_cdp_client(
            &client,
            "navigator.userAgent",
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok()
        .and_then(|v| v.as_str().map(ToString::to_string))
        .unwrap_or_default(),
    };
    let ua = normalize_browser_user_agent(&source_ua);
    if !ua.is_empty() {
        let ua_meta = build_browser_user_agent_metadata(&ua);
        let _ = apply_cdp_user_agent_override(
            &client,
            &ua,
            ua_meta.as_ref(),
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await;
    }
    Ok(client)
}

pub(super) fn browser_cdp_exception_message(ex: &Value) -> String {
    let description = ex
        .get("exception")
        .and_then(|e| e.get("description"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let message = if let Some(desc) = description {
        let mut stripped = desc;
        loop {
            let Some(colon_idx) = stripped.find(':') else {
                break;
            };
            let prefix = &stripped[..colon_idx];
            if prefix.ends_with("Error")
                && !prefix.is_empty()
                && prefix.chars().all(|c| c.is_ascii_alphabetic())
            {
                stripped = stripped[colon_idx + 1..].trim_start();
                continue;
            }
            break;
        }
        if let Some(rest) = stripped.strip_prefix("invalid_selector:") {
            format!("invalid_selector: {}", rest.lines().next().unwrap_or("").trim()).trim_end().to_string()
        } else if let Some(rest) = stripped.strip_prefix("element_not_found:") {
            format!("element_not_found: {}", rest.lines().next().unwrap_or("").trim()).trim_end().to_string()
        } else if desc.contains("SyntaxError") {
            let lower = desc.to_ascii_lowercase();
            if lower.contains("queryselector")
                || lower.contains("invalid selector")
                || lower.contains("valid selector")
            {
                format!("invalid_selector: {}", desc.lines().next().unwrap_or(desc))
            } else {
                format!("page_exception: {desc}")
            }
        } else {
            format!("page_exception: {desc}")
        }
    } else {
        let reason = ex
            .get("exception")
            .and_then(|e| e.get("className"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                ex.get("text")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("browser_evaluate_failed");
        format!("page_exception: {reason}")
    };
    truncate_utf8_bytes(&message, COMPUTER_USE_MAX_ERROR_BYTES).0
}

pub(super) async fn eval_in_cdp_client(
    client: &CdpClient,
    expression: &str,
    timeout_dur: Duration,
) -> Result<Value, String> {
    if timeout_dur.is_zero() {
        return Err("browser_cdp_timeout:Runtime.evaluate".to_string());
    }
    let ms = timeout_dur.as_millis().min(30_000) as u64;
    let res = client
        .call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "awaitPromise": true,
                "returnByValue": true,
                "timeout": ms,
            }),
            timeout_dur.min(Duration::from_secs(30)),
        )
        .await?;
    if let Some(ex) = res.get("exceptionDetails") {
        return Err(browser_cdp_exception_message(ex));
    }
    if let Some(result) = res.get("result") {
        if let Some(val) = result.get("value") {
            return Ok(val.clone());
        }
        if let Some(desc) = result.get("description") {
            return Ok(desc.clone());
        }
    }
    Ok(Value::Null)
}

pub(super) async fn capture_browser_screenshot(
    client: &CdpClient,
    args: &Map<String, Value>,
    deadline: Instant,
) -> Result<(Option<Value>, bool), String> {
    let format = match optional_nonempty_str(args, "imageFormat") {
        Some("png") => "png",
        Some("webp") => "webp",
        _ => "jpeg",
    };
    let quality = clamp_i64(args.get("imageQuality"), 60, 1, 100);
    let max_width = clamp_i64(args.get("imageMaxWidth"), 1280, 320, 3840) as f64;
    let metrics = client
        .call(
            "Page.getLayoutMetrics",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok();
    let clip = metrics
        .as_ref()
        .and_then(|m| m.get("cssVisualViewport"))
        .and_then(|vp| {
            let w = vp.get("clientWidth").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let h = vp.get("clientHeight").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let x = vp.get("pageX").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let y = vp.get("pageY").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let scale = (max_width / w).min(1.0);
            Some(json!({ "x": x, "y": y, "width": w, "height": h, "scale": scale }))
        });
    let attempts: Vec<(&str, Option<i64>)> = if format == "png" {
        vec![("png", None), ("jpeg", Some(45))]
    } else {
        vec![(format, Some(quality)), (format, Some(40)), ("jpeg", Some(25))]
    };

    let mut used_fallback = false;
    for (fmt, q) in attempts {
        let mut params = Map::new();
        params.insert("format".to_string(), json!(fmt));
        params.insert("fromSurface".to_string(), json!(true));
        params.insert("captureBeyondViewport".to_string(), json!(false));
        if let Some(qv) = q {
            params.insert("quality".to_string(), json!(qv));
        }
        if let Some(ref c) = clip {
            params.insert("clip".to_string(), c.clone());
        }
        let raw = client
            .call(
                "Page.captureScreenshot",
                Value::Object(params),
                remaining_until(deadline).min(Duration::from_secs(30)),
            )
            .await?;
        let data = raw
            .get("data")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "browser_screenshot_missing_data".to_string())?;
        if data.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
            return Ok((
                Some(json!({
                    "type": "image",
                    "data": data,
                    "mimeType": format!("image/{fmt}"),
                })),
                used_fallback,
            ));
        }
        used_fallback = true;
    }
    Ok((None, true))
}

pub(super) fn browser_wait_check_script(args: &Map<String, Value>) -> String {
    let selector = serde_json::to_string(&optional_nonempty_str(args, "selector")).unwrap_or_else(|_| "null".into());
    let text = serde_json::to_string(&optional_nonempty_str(args, "text")).unwrap_or_else(|_| "null".into());
    let exact = args.get("exact").and_then(|v| v.as_bool()) == Some(true);
    format!(
        r#"(() => {{
            const selector = {selector};
            const explicitText = {text};
            const exact = {exact};
            function visible(el) {{ const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }}
            function hasVisibleText(wanted) {{
                if (!wanted) return false;
                const all = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex],span,div,p,h1,h2,h3,h4,li,td,th'));
                for (const candidate of all) {{
                    if (!visible(candidate)) continue;
                    const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
                    if (exact ? t === wanted : t.includes(wanted)) return true;
                }}
                return false;
            }}
            if (selector) {{
                if (selector.startsWith('text=')) {{
                    if (hasVisibleText(selector.slice('text='.length).trim())) return true;
                }} else {{
                    let el = null;
                    try {{ el = document.querySelector(selector); }}
                    catch (error) {{ throw new Error('invalid_selector: ' + (error instanceof Error ? error.message : String(error))); }}
                    if (el && visible(el)) return true;
                }}
            }}
            if (explicitText && hasVisibleText(explicitText)) return true;
            return false;
        }})()"#
    )
}

pub(super) fn browser_selector_script(args: &Map<String, Value>, action: &str) -> String {
    let selector = serde_json::to_string(&optional_nonempty_str(args, "selector")).unwrap_or_else(|_| "null".into());
    let text = serde_json::to_string(&optional_nonempty_str(args, "text")).unwrap_or_else(|_| "null".into());
    let value = serde_json::to_string(args.get("value").and_then(|v| v.as_str()).unwrap_or(""))
        .unwrap_or_else(|_| "\"\"".into());
    let exact = args.get("exact").and_then(|v| v.as_bool()) == Some(true);
    let action_json = serde_json::to_string(action).unwrap_or_else(|_| "\"click\"".into());
    format!(
        r#"(() => {{
            const selector = {selector};
            const explicitText = {text};
            const exact = {exact};
            const value = {value};
            function visible(el) {{ const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }}
            function byVisibleText(wanted) {{
                if (!wanted) return null;
                const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex]'));
                const all = interactive.length > 0 ? interactive : Array.from(document.querySelectorAll('*'));
                const matches = all.map((candidate) => {{
                    const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
                    return {{ candidate, t }};
                }}).filter(({{ candidate, t }}) => visible(candidate) && (exact ? t === wanted : t.includes(wanted)));
                const exactMatch = matches.find(({{ t }}) => t === wanted);
                if (exactMatch) return exactMatch.candidate;
                matches.sort((a, b) => a.t.length - b.t.length);
                return matches[0]?.candidate || null;
            }}
            let el = null;
            let selectorError = null;
            let selectorText = selector;
            if (selector) {{
                if (selector.startsWith('text=')) {{
                    selectorText = selector.slice('text='.length).trim();
                }} else {{
                    try {{ el = document.querySelector(selector); }}
                    catch (error) {{ selectorError = error instanceof Error ? error.message : String(error); }}
                }}
                if (!el) el = byVisibleText(selectorText);
            }}
            if (!el) el = byVisibleText(explicitText);
            if (!el && selectorError) throw new Error('invalid_selector: ' + selectorError);
            if (!el) throw new Error('element_not_found: ' + (selector || explicitText || 'selector_or_text_required'));
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            el.focus?.();
            if ({action_json} === 'click') {{ el.click(); return true; }}
            if ({action_json} === 'fill') {{
                el.value = value;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return true;
            }}
            return true;
        }})()"#
    )
}

#[cfg(unix)]
#[allow(dead_code)]
pub(super) fn is_unix_dir_traversable_by(dir: &Path, target_uid: u32, target_gid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;
    if target_uid == 0 {
        return true;
    }
    let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    for ancestor in resolved.ancestors() {
        let Ok(meta) = std::fs::metadata(ancestor) else {
            return false;
        };
        if !meta.is_dir() {
            return false;
        }
        let mode = meta.mode();
        let ok = if meta.uid() == target_uid {
            (mode & 0o100) != 0
        } else if meta.gid() == target_gid {
            (mode & 0o010) != 0
        } else {
            (mode & 0o001) != 0
        };
        if !ok {
            return false;
        }
    }
    true
}

#[cfg(unix)]
#[allow(dead_code)]
pub(super) fn resolve_browser_profile_parent_dir(
    default_temp: &Path,
    aqua_temp_dir: Option<&str>,
    drop_user: Option<(u32, u32)>,
) -> PathBuf {
    if let Some(aqua_temp) = aqua_temp_dir {
        let trimmed = aqua_temp.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
        return PathBuf::from("/tmp");
    }
    if let Some((uid, gid)) = drop_user {
        if uid > 0 && !is_unix_dir_traversable_by(default_temp, uid, gid) {
            return PathBuf::from("/tmp");
        }
    }
    default_temp.to_path_buf()
}

#[cfg(unix)]
pub(super) fn remove_verified_empty_dir(dir: &Path, expected_dev: u64, expected_ino: u64) {
    use std::os::unix::fs::MetadataExt;
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if meta.is_dir() && meta.dev() == expected_dev && meta.ino() == expected_ino {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

#[cfg(unix)]
pub(super) fn create_exclusive_owned_dir_with<FChown>(
    dir: &Path,
    owner: Option<(u32, u32)>,
    mut chown_fd: FChown,
) -> Result<(), String>
where
    FChown: FnMut(std::os::fd::RawFd, u32, u32) -> std::io::Result<()>,
{
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::fs::DirBuilderExt;

    let creator_euid = unsafe { libc::geteuid() };
    std::fs::DirBuilder::new()
        .recursive(false)
        .mode(0o700)
        .create(dir)
        .map_err(|e| format!("browser_profile_dir_failed:{e}"))?;

    let c_path = CString::new(dir.as_os_str().to_string_lossy().as_bytes()).map_err(|e| {
        let _ = std::fs::remove_dir(dir);
        format!("browser_profile_dir_failed:{e}")
    })?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::open(c_path.as_ptr(), flags) };
    if raw_fd < 0 {
        let err = std::io::Error::last_os_error();
        let _ = std::fs::remove_dir(dir);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    // SAFETY: `raw_fd` was returned by `open` above and is owned exclusively here.
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        let err = std::io::Error::last_os_error();
        let _ = std::fs::remove_dir(dir);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR || st.st_uid != creator_euid {
        if st.st_uid == creator_euid {
            remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
        }
        return Err("browser_profile_dir_replaced".to_string());
    }
    if unsafe { libc::fchmod(owned_fd.as_raw_fd(), 0o700) } != 0 {
        let err = std::io::Error::last_os_error();
        drop(owned_fd);
        remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    if let Some((uid, gid)) = owner {
        if let Err(err) = chown_fd(owned_fd.as_raw_fd(), uid, gid) {
            drop(owned_fd);
            remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
            return Err(format!("browser_profile_chown_failed:{err}"));
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn create_browser_user_data_dir_with<FChown>(
    default_temp: &Path,
    aqua_temp: Option<&str>,
    owner: Option<(u32, u32)>,
    mut chown_fd: FChown,
) -> Result<PathBuf, String>
where
    FChown: FnMut(std::os::fd::RawFd, u32, u32) -> std::io::Result<()>,
{
    let dir_name = format!("imcodes-browser-{}", Uuid::new_v4());
    let parent = resolve_browser_profile_parent_dir(default_temp, aqua_temp, owner);
    let candidate = parent.join(&dir_name);
    match create_exclusive_owned_dir_with(&candidate, owner, &mut chown_fd) {
        Ok(())
            if parent == Path::new("/tmp")
                || owner.is_none_or(|(uid, gid)| is_unix_dir_traversable_by(&parent, uid, gid)) =>
        {
            Ok(candidate)
        }
        Ok(()) => {
            let _ = std::fs::remove_dir(&candidate);
            let fallback = PathBuf::from("/tmp").join(&dir_name);
            create_exclusive_owned_dir_with(&fallback, owner, &mut chown_fd)?;
            Ok(fallback)
        }
        Err(e) if parent != Path::new("/tmp") => {
            let fallback = PathBuf::from("/tmp").join(&dir_name);
            create_exclusive_owned_dir_with(&fallback, owner, &mut chown_fd)
                .map_err(|e2| format!("{e} (fallback: {e2})"))?;
            Ok(fallback)
        }
        Err(e) => Err(e),
    }
}

pub(super) fn create_browser_user_data_dir(
    #[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(unused_variables))]
    aqua_temp: Option<&str>,
    #[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(unused_variables))]
    owner: Option<(u32, u32)>,
) -> Result<PathBuf, String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let default_temp = std::env::temp_dir();
        create_browser_user_data_dir_with(&default_temp, aqua_temp, owner, fchown_dir_fd)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let dir_name = format!("imcodes-browser-{}", Uuid::new_v4());
        let temp_dir = std::env::temp_dir().join(&dir_name);
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("browser_profile_dir_failed:{e}"))?;
        Ok(temp_dir)
    }
}

pub(super) async fn spawn_browser_process(
    browser_exe: &Path,
    user_data_dir: &Path,
    args: &Map<String, Value>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] bound_user: Option<&str>,
    port: u16,
    #[cfg(target_os = "linux")] pre_resolved_linux_ctx: Option<
        Result<LinuxDesktopContext, &'static str>,
    >,
    #[cfg(target_os = "macos")] pre_resolved_macos_identity: Option<
        MacosExecutionIdentity<crate::remote_desktop::ipc::MacosAquaUserSession>,
    >,
) -> Result<SpawnedBrowserHandle, String> {
    #[cfg(target_os = "linux")]
    {
        let ctx = match pre_resolved_linux_ctx {
            Some(res) => res.map_err(ToString::to_string)?,
            None => {
                let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
                let require_gui = explicit_headless == Some(false);
                let allow_unprivileged = explicit_headless != Some(false);
                resolve_linux_desktop_context(require_gui, allow_unprivileged, bound_user)
                    .await
                    .map_err(ToString::to_string)?
            }
        };
        let launch_args = build_browser_launch_args_for_display(
            user_data_dir,
            args,
            true,
            ctx.has_graphical_display,
            port,
        );
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (k, v) in &ctx.env {
            cmd.env(k, v);
        }
        apply_unix_pgid_and_drop(&mut cmd, ctx.user.as_ref().map(|u| (u.uid, u.gid)));
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        Ok(SpawnedBrowserHandle::TokioChild { child, pid })
    }

    #[cfg(target_os = "macos")]
    {
        let identity = match pre_resolved_macos_identity {
            Some(id) => id,
            None => resolve_macos_execution_identity()
                .await
                .map_err(ToString::to_string)?,
        };
        let launch_args = build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        let target = match identity {
            MacosExecutionIdentity::RootAqua(aqua) => MacosOcuSpawnTarget::RootAqua {
                uid: aqua.uid,
                name: aqua.name,
                home: aqua.home,
                temp_dir: aqua.temp_dir,
            },
            MacosExecutionIdentity::NonRootCurrentUser => MacosOcuSpawnTarget::NonRootCurrentUser,
        };
        let trampoline = resolve_accessible_disclaimed_trampoline(browser_exe, &target);
        let (prog, prog_args) = build_macos_browser_spawn_command_spec(
            &target,
            browser_exe,
            &launch_args,
            trampoline.as_deref(),
        );
        let mut cmd = tokio::process::Command::new(prog);
        cmd.args(prog_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_unix_pgid_and_drop(&mut cmd, None);
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        return Ok(SpawnedBrowserHandle::TokioChild { child, pid });
    }

    #[cfg(windows)]
    {
        use crate::remote_desktop::windows_session;

        let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
        if windows_session::is_service_process() {
            // Never launch Chrome as LocalSystem / Session 0 service identity when no active
            // interactive user session exists: fail closed cleanly instead.
            let sid = windows_session::active_desktop_user_sid()?;
            let _ = windows_session::grant_path_access_to_user_sid(user_data_dir, &sid);
            let launch_args =
                build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
            let hidden = explicit_headless == Some(true);
            let cmd_line = windows_session::build_windows_command_line(browser_exe, &launch_args);
            let (proc_handle, _) =
                windows_session::spawn_in_active_user_session(browser_exe, &cmd_line, hidden)?;
            return Ok(SpawnedBrowserHandle::ActiveUser(proc_handle));
        }

        let launch_args =
            build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        let hidden = explicit_headless == Some(true);
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .creation_flags(if hidden { CREATE_NO_WINDOW } else { 0 })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        Ok(SpawnedBrowserHandle::TokioChild(child))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (browser_exe, user_data_dir, args, port);
        Err("unsupported_platform".to_string())
    }
}

// ---------------------------------------------------------------------------
// OCU Desktop GUI Helper Resolution + MCP Stdio Execution
// ---------------------------------------------------------------------------

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_darwin_major_version(darwin_release: &str) -> Option<u32> {
    let trimmed = darwin_release.trim();
    let first = trimmed.split('.').next()?;
    if first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    first.parse::<u32>().ok()
}

