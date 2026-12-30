//! Phone screen keyword matcher and detection pipeline.
//!
//! Strictly honors user-selected `detectionMode`:
//! - `ui_text`: calls ONLY `read_ui_text` (never captures screenshot or runs OCR)
//! - `ocr`: calls ONLY `capture_screenshot` + `ocr.recognize` (never reads UI tree)
//! - `ui_text_then_ocr`: tries `read_ui_text` first and falls back to OCR only when
//!   UI text is empty, unsupported, or yields no match.

use crate::config::{compile_bounded_regex, DetectionMode, MatchMode, PhoneKeywordRule};
use crate::ocr::{OcrEngine, TextHit};
use crate::phone::{filter_hits_by_region, PhoneBackend};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const MAX_LAST_RECOGNIZED_TEXTS: usize = 40;
pub const MAX_RECOGNIZED_TEXT_CHARS: usize = 200;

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
        if !rule.enabled {
            return Ok((RuleEvaluation::SkippedDisabled, None));
        }
        if rule.pause_when_pc_locked && pc_locked {
            return Ok((RuleEvaluation::SkippedPcLocked, None));
        }
        let cooldown = Duration::from_secs_f64(rule.cooldown_sec.max(0.0));
        if let Some(last) = self.last_triggered.get(&rule.id) {
            if now.saturating_duration_since(*last) < cooldown {
                return Ok((RuleEvaluation::SkippedCooldown, None));
            }
        }
        let screen_on = backend.is_screen_on(device_id).await?;
        if !screen_on {
            return Ok((RuleEvaluation::SkippedPhoneScreenOff, None));
        }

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
            Ok((RuleEvaluation::Matched(m), debug))
        } else {
            Ok((RuleEvaluation::NoMatch, debug))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
