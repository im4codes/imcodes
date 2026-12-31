//! Phone screen keyword matcher and detection pipeline.
//!
//! Strictly honors user-selected `detectionMode`:
//! - `ui_text`: calls ONLY `read_ui_text` (never captures screenshot or runs OCR)
//! - `ocr`: calls ONLY `capture_screenshot` + `ocr.recognize` (never reads UI tree)
//! - `ui_text_then_ocr`: tries `read_ui_text` first and falls back to OCR only when
//!   UI text is empty, unsupported, or yields no match.

use crate::config::{compile_bounded_regex, DetectionMode, MatchMode, PhoneKeywordRule};
use crate::ocr::{OcrEngine, TextHit};
use crate::phone::{filter_hits_by_region, ForegroundAppInfo, PhoneBackend};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MAX_LAST_RECOGNIZED_TEXTS: usize = 40;
pub const MAX_RECOGNIZED_TEXT_CHARS: usize = 200;
pub const APP_FILTER_FOREGROUND_UNAVAILABLE: &str = "app_filter_foreground_unavailable";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppFilterDecision {
    Allow,
    SkipBlocked { matched: String },
    SkipNotAllowed,
    SkipForegroundUnavailable,
}

fn app_entry_matches(entry: &str, app: &ForegroundAppInfo) -> bool {
    let needle = entry.trim().to_lowercase();
    if needle.is_empty() {
        return false;
    }
    for candidate in [app.bundle_id.as_deref(), app.name.as_deref()] {
        let Some(raw) = candidate else {
            continue;
        };
        let hay = raw.trim().to_lowercase();
        if hay.is_empty() {
            continue;
        }
        if hay == needle || hay.contains(&needle) {
            return true;
        }
    }
    false
}

/// Evaluate per-rule allowlist/blocklist against the active foreground app.
/// - Both empty -> `Allow` (callers should skip `foreground_app()` entirely).
/// - `blocked_apps` is checked FIRST and overrides `allowed_apps`.
/// - Missing/empty foreground app fails closed for both allowlist and blocklist.
pub fn evaluate_app_filter(
    allowed_apps: &[String],
    blocked_apps: &[String],
    foreground_app: Option<&ForegroundAppInfo>,
) -> AppFilterDecision {
    if allowed_apps.is_empty() && blocked_apps.is_empty() {
        return AppFilterDecision::Allow;
    }
    let Some(app) = foreground_app.filter(|a| {
        a.bundle_id.as_deref().map(str::trim).is_some_and(|s| !s.is_empty())
            || a.name.as_deref().map(str::trim).is_some_and(|s| !s.is_empty())
    }) else {
        return AppFilterDecision::SkipForegroundUnavailable;
    };
    if let Some(matched) = blocked_apps.iter().find(|entry| app_entry_matches(entry, app)) {
        return AppFilterDecision::SkipBlocked {
            matched: matched.clone(),
        };
    }
    if !allowed_apps.is_empty() && !allowed_apps.iter().any(|entry| app_entry_matches(entry, app)) {
        return AppFilterDecision::SkipNotAllowed;
    }
    AppFilterDecision::Allow
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeywordMatch {
    pub keyword: String,
    pub matched_text: String,
    pub bbox: [f32; 4],
    pub source: DetectionSource,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedTextEntry {
    pub text: String,
    pub bbox: [f32; 4],
    pub confidence: f32,
    pub matched: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScanDebugSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DetectionSource>,
    pub total_hits: usize,
    pub hits: Vec<RecognizedTextEntry>,
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let mut chars = raw.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        collected
    } else {
        raw.to_string()
    }
}

fn hit_matches_rule_keyword(rule: &PhoneKeywordRule, text: &str) -> bool {
    if rule.keywords.is_empty() {
        return false;
    }
    match rule.match_mode {
        MatchMode::Any | MatchMode::All => {
            let lower = text.to_lowercase();
            rule.keywords
                .iter()
                .map(|k| k.trim())
                .filter(|k| !k.is_empty())
                .any(|kw| lower.contains(&kw.to_lowercase()))
        }
        MatchMode::Regex => rule.keywords.iter().any(|pattern| {
            compile_bounded_regex(pattern)
                .map(|re| re.is_match(text))
                .unwrap_or(false)
        }),
    }
}

/// Build a strictly bounded debug snapshot (`<= 40` items, `<= 200` chars per text)
/// preserving `total_hits` so callers can display a truncation notice when needed.
pub fn build_scan_debug_snapshot(
    rule: &PhoneKeywordRule,
    hits: &[TextHit],
    source: DetectionSource,
) -> ScanDebugSnapshot {
    let total_hits = hits.len();
    let bounded_hits = hits
        .iter()
        .take(MAX_LAST_RECOGNIZED_TEXTS)
        .map(|h| RecognizedTextEntry {
            text: truncate_chars(&h.text, MAX_RECOGNIZED_TEXT_CHARS),
            bbox: h.bbox,
            confidence: h.confidence,
            matched: hit_matches_rule_keyword(rule, &h.text),
        })
        .collect();
    ScanDebugSnapshot {
        source: Some(source),
        total_hits,
        hits: bounded_hits,
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DetectionSource {
    UiText,
    Ocr,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RuleEvaluation {
    SkippedDisabled,
    SkippedPcLocked,
    SkippedPhoneScreenOff,
    SkippedCooldown,
    SkippedAppBlocked {
        app: Option<ForegroundAppInfo>,
        matched: String,
    },
    SkippedAppNotAllowed {
        app: Option<ForegroundAppInfo>,
    },
    SkippedAppForegroundUnavailable,
    NoMatch,
    Matched(KeywordMatch),
}

/// Match `hits` against a rule's `match_mode`, `keywords`, and `exclude_keywords`.
pub fn match_hits_against_rule(
    rule: &PhoneKeywordRule,
    hits: &[TextHit],
    source: DetectionSource,
) -> Option<KeywordMatch> {
    if hits.is_empty() || rule.keywords.is_empty() {
        return None;
    }

    // Check exclude keywords against all visible text in the region.
    if !rule.exclude_keywords.is_empty() {
        let lower_excludes: Vec<String> = rule
            .exclude_keywords
            .iter()
            .map(|k| k.trim().to_ascii_lowercase())
            .filter(|k| !k.is_empty())
            .collect();
        let combined_lower = hits
            .iter()
            .map(|h| h.text.to_lowercase())
            .collect::<Vec<_>>()
            .join("\n");
        if lower_excludes.iter().any(|ex| combined_lower.contains(ex)) {
            return None;
        }
    }

    match rule.match_mode {
        MatchMode::Any => {
            for kw in &rule.keywords {
                let needle = kw.trim();
                if needle.is_empty() {
                    continue;
                }
                let needle_lower = needle.to_lowercase();
                if let Some(hit) = hits
                    .iter()
                    .find(|h| h.text.to_lowercase().contains(&needle_lower))
                {
                    return Some(KeywordMatch {
                        keyword: needle.to_string(),
                        matched_text: hit.text.clone(),
                        bbox: hit.bbox,
                        source,
                    });
                }
            }
            None
        }
        MatchMode::All => {
            let mut first_match: Option<(String, &TextHit)> = None;
            for kw in &rule.keywords {
                let needle = kw.trim();
                if needle.is_empty() {
                    continue;
                }
                let needle_lower = needle.to_lowercase();
                let found = hits
                    .iter()
                    .find(|h| h.text.to_lowercase().contains(&needle_lower))?;
                if first_match.is_none() {
                    first_match = Some((needle.to_string(), found));
                }
            }
            first_match.map(|(keyword, hit)| KeywordMatch {
                keyword,
                matched_text: hit.text.clone(),
                bbox: hit.bbox,
                source,
            })
        }
        MatchMode::Regex => {
            for pattern in &rule.keywords {
                let Ok(re) = compile_bounded_regex(pattern) else {
                    continue;
                };
                if let Some(hit) = hits.iter().find(|h| re.is_match(&h.text)) {
                    return Some(KeywordMatch {
                        keyword: pattern.clone(),
                        matched_text: hit.text.clone(),
                        bbox: hit.bbox,
                        source,
                    });
                }
            }
            None
        }
    }
}

/// Tracks per-rule cooldown timestamps and evaluates rules against a phone backend + OCR engine.
#[derive(Default)]
pub struct KeywordWatcherState {
    last_triggered: HashMap<String, Instant>,
}

impl KeywordWatcherState {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn evaluate_rule_once(
        &mut self,
        rule: &PhoneKeywordRule,
        device_id: &str,
        backend: &dyn PhoneBackend,
        ocr: &dyn OcrEngine,
        pc_locked: bool,
        now: Instant,
    ) -> Result<RuleEvaluation, String> {
        let (eval, _debug) = self
            .evaluate_rule_once_with_debug(rule, device_id, backend, ocr, pc_locked, now)
            .await?;
        Ok(eval)
    }

    pub async fn evaluate_rule_once_with_debug(
        &mut self,
        rule: &PhoneKeywordRule,
        device_id: &str,
        backend: &dyn PhoneBackend,
        ocr: &dyn OcrEngine,
        pc_locked: bool,
        now: Instant,
    ) -> Result<(RuleEvaluation, Option<ScanDebugSnapshot>), String> {
        let (eval, dbg, _fg) = self
            .evaluate_rule_once_with_app_context(
                rule, device_id, backend, ocr, pc_locked, now, None,
            )
            .await?;
        Ok((eval, dbg))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn evaluate_rule_once_with_app_context(
        &mut self,
        rule: &PhoneKeywordRule,
        device_id: &str,
        backend: &dyn PhoneBackend,
        ocr: &dyn OcrEngine,
        pc_locked: bool,
        now: Instant,
        prefetched_foreground: Option<&Result<Option<ForegroundAppInfo>, String>>,
    ) -> Result<(RuleEvaluation, Option<ScanDebugSnapshot>, Option<ForegroundAppInfo>), String> {
        if !rule.enabled {
            return Ok((RuleEvaluation::SkippedDisabled, None, None));
        }
        if rule.pause_when_pc_locked && pc_locked {
            return Ok((RuleEvaluation::SkippedPcLocked, None, None));
        }
        let cooldown = Duration::from_secs_f64(rule.cooldown_sec.max(0.0));
        if let Some(last) = self.last_triggered.get(&rule.id) {
            if now.saturating_duration_since(*last) < cooldown {
                return Ok((RuleEvaluation::SkippedCooldown, None, None));
            }
        }
        let screen_on = backend.is_screen_on(device_id).await?;
        if !screen_on {
            return Ok((RuleEvaluation::SkippedPhoneScreenOff, None, None));
        }

        let detected_app: Option<ForegroundAppInfo> = if rule.has_app_filter() {
            let fg_res = match prefetched_foreground {
                Some(cached) => cached.clone(),
                None => backend.foreground_app(device_id).await,
            };
            let fg_info = fg_res.ok().flatten();
            match evaluate_app_filter(&rule.allowed_apps, &rule.blocked_apps, fg_info.as_ref()) {
                AppFilterDecision::Allow => fg_info,
                AppFilterDecision::SkipBlocked { matched } => {
                    return Ok((
                        RuleEvaluation::SkippedAppBlocked {
                            app: fg_info.clone(),
                            matched,
                        },
                        None,
                        fg_info,
                    ));
                }
                AppFilterDecision::SkipNotAllowed => {
                    return Ok((
                        RuleEvaluation::SkippedAppNotAllowed {
                            app: fg_info.clone(),
                        },
                        None,
                        fg_info,
                    ));
                }
                AppFilterDecision::SkipForegroundUnavailable => {
                    return Ok((RuleEvaluation::SkippedAppForegroundUnavailable, None, None));
                }
            }
        } else {
            None
        };

        let (matched, debug) = match rule.detection_mode {
            DetectionMode::UiText => {
                let hits = backend.read_ui_text(device_id, &rule.scan_region).await?;
                let filtered = filter_hits_by_region(hits, &rule.scan_region);
                let dbg = build_scan_debug_snapshot(rule, &filtered, DetectionSource::UiText);
                (
                    match_hits_against_rule(rule, &filtered, DetectionSource::UiText),
                    Some(dbg),
                )
            }
            DetectionMode::Ocr => {
                let png = backend.capture_screenshot(device_id).await?;
                let hits = ocr.recognize(&png, &rule.scan_region).await?;
                let filtered = filter_hits_by_region(hits, &rule.scan_region);
                let dbg = build_scan_debug_snapshot(rule, &filtered, DetectionSource::Ocr);
                (
                    match_hits_against_rule(rule, &filtered, DetectionSource::Ocr),
                    Some(dbg),
                )
            }
            DetectionMode::UiTextThenOcr => {
                let (ui_match, ui_dbg) = match backend.read_ui_text(device_id, &rule.scan_region).await {
                    Ok(hits) => {
                        let filtered = filter_hits_by_region(hits, &rule.scan_region);
                        let dbg = build_scan_debug_snapshot(rule, &filtered, DetectionSource::UiText);
                        (
                            match_hits_against_rule(rule, &filtered, DetectionSource::UiText),
                            Some(dbg),
                        )
                    }
                    Err(_) => (None, None),
                };
                if ui_match.is_some() {
                    (ui_match, ui_dbg)
                } else {
                    let png = backend.capture_screenshot(device_id).await?;
                    let hits = ocr.recognize(&png, &rule.scan_region).await?;
                    let filtered = filter_hits_by_region(hits, &rule.scan_region);
                    let dbg = build_scan_debug_snapshot(rule, &filtered, DetectionSource::Ocr);
                    (
                        match_hits_against_rule(rule, &filtered, DetectionSource::Ocr),
                        Some(dbg),
                    )
                }
            }
        };

        if let Some(m) = matched {
            self.last_triggered.insert(rule.id.clone(), now);
            Ok((RuleEvaluation::Matched(m), debug, detected_app))
        } else {
            Ok((RuleEvaluation::NoMatch, debug, detected_app))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
    use crate::ocr::BoxFuture;
    use crate::phone::PhoneDeviceInfo;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct CountingPhoneBackend {
        fg_result: Result<Option<ForegroundAppInfo>, String>,
        fg_calls: Arc<AtomicUsize>,
        ui_calls: Arc<AtomicUsize>,
        shot_calls: Arc<AtomicUsize>,
    }

    impl PhoneBackend for CountingPhoneBackend {
        fn platform(&self) -> PhonePlatform {
            PhonePlatform::Ios
        }
        fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn is_screen_on<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
            Box::pin(async { Ok(true) })
        }
        fn read_ui_text<'a>(&'a self, _id: &'a str, _r: &'a ScanRegion) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
            self.ui_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Ok(vec![TextHit {
                    text: "确认".into(),
                    confidence: 0.99,
                    bbox: [0.1, 0.9, 0.2, 0.05],
                }])
            })
        }
        fn capture_screenshot<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
            self.shot_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(vec![1, 2, 3]) })
        }
        fn perform_gesture<'a>(&'a self, _id: &'a str, _g: PhoneGestureKind, _c: Option<(f32, f32)>) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn lock_device<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn foreground_app<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<Option<ForegroundAppInfo>, String>> {
            self.fg_calls.fetch_add(1, Ordering::SeqCst);
            let res = self.fg_result.clone();
            Box::pin(async move { res })
        }
    }

    struct StubOcr {
        ocr_calls: Arc<AtomicUsize>,
    }

    impl OcrEngine for StubOcr {
        fn recognize<'a>(&'a self, _png: &'a [u8], _region: &'a ScanRegion) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
            self.ocr_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                Ok(vec![TextHit {
                    text: "确认".into(),
                    confidence: 0.99,
                    bbox: [0.1, 0.9, 0.2, 0.05],
                }])
            })
        }
    }

    #[test]
    fn evaluate_app_filter_handles_precedence_unicode_and_fail_closed() {
        let taobao = ForegroundAppInfo {
            bundle_id: Some("com.taobao.taobao".into()),
            name: Some("淘宝".into()),
        };
        let imcodes = ForegroundAppInfo {
            bundle_id: Some("codes.im.ios".into()),
            name: Some("IM.codes".into()),
        };

        assert_eq!(evaluate_app_filter(&[], &[], None), AppFilterDecision::Allow);
        assert_eq!(
            evaluate_app_filter(&["淘宝".into()], &["taobao".into()], Some(&taobao)),
            AppFilterDecision::SkipBlocked { matched: "taobao".into() }
        );
        assert_eq!(
            evaluate_app_filter(&["抖音".into()], &[], Some(&taobao)),
            AppFilterDecision::SkipNotAllowed
        );
        assert_eq!(
            evaluate_app_filter(&["com.taobao.taobao".into()], &[], Some(&taobao)),
            AppFilterDecision::Allow
        );
        assert_eq!(
            evaluate_app_filter(&["im.codes".into()], &[], Some(&imcodes)),
            AppFilterDecision::Allow
        );
        assert_eq!(
            evaluate_app_filter(&[], &["codes.im.ios".into()], Some(&imcodes)),
            AppFilterDecision::SkipBlocked { matched: "codes.im.ios".into() }
        );
        assert_eq!(
            evaluate_app_filter(&["抖音".into()], &[], None),
            AppFilterDecision::SkipForegroundUnavailable
        );
        assert_eq!(
            evaluate_app_filter(&[], &["淘宝".into()], None),
            AppFilterDecision::SkipForegroundUnavailable
        );
    }

    #[tokio::test]
    async fn watcher_skips_foreground_when_empty_and_skips_capture_when_blocked_or_unavailable() {
        let mut state = KeywordWatcherState::new();
        let ocr_calls = Arc::new(AtomicUsize::new(0));
        let ocr = StubOcr { ocr_calls: ocr_calls.clone() };

        // Empty lists: never call foreground_app().
        let fg_calls = Arc::new(AtomicUsize::new(0));
        let ui_calls = Arc::new(AtomicUsize::new(0));
        let shot_calls = Arc::new(AtomicUsize::new(0));
        let backend = CountingPhoneBackend {
            fg_result: Ok(Some(ForegroundAppInfo {
                bundle_id: Some("com.taobao.taobao".into()),
                name: Some("淘宝".into()),
            })),
            fg_calls: fg_calls.clone(),
            ui_calls: ui_calls.clone(),
            shot_calls: shot_calls.clone(),
        };
        let plain_rule = PhoneKeywordRule {
            id: "plain".into(),
            detection_mode: DetectionMode::Ocr,
            keywords: vec!["确认".into()],
            ..Default::default()
        };
        let (eval, _, _) = state
            .evaluate_rule_once_with_app_context(&plain_rule, "dev", &backend, &ocr, false, Instant::now(), None)
            .await
            .unwrap();
        assert!(matches!(eval, RuleEvaluation::Matched(_)));
        assert_eq!(fg_calls.load(Ordering::SeqCst), 0);
        assert_eq!(shot_calls.load(Ordering::SeqCst), 1);

        // Blocked app: skip BEFORE screenshot / UI text / OCR.
        let blocked_rule = PhoneKeywordRule {
            id: "blocked".into(),
            detection_mode: DetectionMode::Ocr,
            keywords: vec!["确认".into()],
            blocked_apps: vec!["淘宝".into()],
            ..Default::default()
        };
        let (eval, _, fg) = state
            .evaluate_rule_once_with_app_context(&blocked_rule, "dev", &backend, &ocr, false, Instant::now(), None)
            .await
            .unwrap();
        assert!(matches!(eval, RuleEvaluation::SkippedAppBlocked { .. }));
        assert_eq!(fg.and_then(|f| f.name), Some("淘宝".into()));
        assert_eq!(fg_calls.load(Ordering::SeqCst), 1);
        assert_eq!(shot_calls.load(Ordering::SeqCst), 1);
        assert_eq!(ui_calls.load(Ordering::SeqCst), 0);
        assert_eq!(ocr_calls.load(Ordering::SeqCst), 1);

        // Unavailable foreground app with blocklist: fail closed BEFORE capture.
        let unavail_backend = CountingPhoneBackend {
            fg_result: Ok(None),
            fg_calls: fg_calls.clone(),
            ui_calls: ui_calls.clone(),
            shot_calls: shot_calls.clone(),
        };
        let (eval, _, _) = state
            .evaluate_rule_once_with_app_context(&blocked_rule, "dev", &unavail_backend, &ocr, false, Instant::now(), None)
            .await
            .unwrap();
        assert_eq!(eval, RuleEvaluation::SkippedAppForegroundUnavailable);
        assert_eq!(shot_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn debug_snapshot_bounds_items_and_utf8_text_and_highlights_matches() {
        let rule = PhoneKeywordRule {
            id: "r1".into(),
            keywords: vec!["确认".into()],
            match_mode: MatchMode::Any,
            ..Default::default()
        };
        let long_cjk: String = "字".repeat(250);
        let mut hits: Vec<TextHit> = Vec::new();
        for i in 0..55 {
            hits.push(TextHit {
                text: if i == 0 {
                    "请确认操作".into()
                } else if i == 1 {
                    long_cjk.clone()
                } else {
                    format!("line-{i}")
                },
                confidence: 0.9,
                bbox: [0.1, 0.2, 0.3, 0.05],
            });
        }
        let snap = build_scan_debug_snapshot(&rule, &hits, DetectionSource::Ocr);
        assert_eq!(snap.source, Some(DetectionSource::Ocr));
        assert_eq!(snap.total_hits, 55);
        assert_eq!(snap.hits.len(), MAX_LAST_RECOGNIZED_TEXTS);
        assert!(snap.hits[0].matched);
        assert!(!snap.hits[1].matched);
        assert_eq!(snap.hits[1].text.chars().count(), MAX_RECOGNIZED_TEXT_CHARS);
    }

    #[test]
    fn app_entry_matches_single_line_bundle_name_and_multiword_names() {
        let sample = ForegroundAppInfo {
            bundle_id: Some("com.example.app".into()),
            name: Some("Example App".into()),
        };
        let app_store = ForegroundAppInfo {
            bundle_id: Some("com.apple.AppStore".into()),
            name: Some("App Store".into()),
        };
        let other = ForegroundAppInfo {
            bundle_id: Some("com.example.other".into()),
            name: Some("My App".into()),
        };

        assert!(app_entry_matches("com.example.app", &sample));
        assert!(app_entry_matches("COM.EXAMPLE.APP", &sample));
        assert!(app_entry_matches("Example App", &sample));
        assert!(app_entry_matches("example app", &sample));
        assert!(!app_entry_matches("com.example.app", &other));

        assert!(app_entry_matches("App Store", &app_store));
        assert!(app_entry_matches("com.apple.AppStore", &app_store));
        assert!(!app_entry_matches("App Store", &other));

        // Fail-closed when foreground app is absent.
        assert_eq!(
            evaluate_app_filter(&["com.example.app".into()], &[], None),
            AppFilterDecision::SkipForegroundUnavailable
        );
    }
}
