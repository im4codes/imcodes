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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeywordMatch {
    pub keyword: String,
    pub matched_text: String,
    pub bbox: [f32; 4],
    pub source: DetectionSource,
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
        if !rule.enabled {
            return Ok(RuleEvaluation::SkippedDisabled);
        }
        if rule.pause_when_pc_locked && pc_locked {
            return Ok(RuleEvaluation::SkippedPcLocked);
        }
        let cooldown = Duration::from_secs_f64(rule.cooldown_sec.max(0.0));
        if let Some(last) = self.last_triggered.get(&rule.id) {
            if now.saturating_duration_since(*last) < cooldown {
                return Ok(RuleEvaluation::SkippedCooldown);
            }
        }
        let screen_on = backend.is_screen_on(device_id).await?;
        if !screen_on {
            return Ok(RuleEvaluation::SkippedPhoneScreenOff);
        }

        let matched = match rule.detection_mode {
            DetectionMode::UiText => {
                let hits = backend.read_ui_text(device_id, &rule.scan_region).await?;
                let filtered = filter_hits_by_region(hits, &rule.scan_region);
                match_hits_against_rule(rule, &filtered, DetectionSource::UiText)
            }
            DetectionMode::Ocr => {
                let png = backend.capture_screenshot(device_id).await?;
                let hits = ocr.recognize(&png, &rule.scan_region).await?;
                let filtered = filter_hits_by_region(hits, &rule.scan_region);
                match_hits_against_rule(rule, &filtered, DetectionSource::Ocr)
            }
            DetectionMode::UiTextThenOcr => {
                let ui_match = match backend.read_ui_text(device_id, &rule.scan_region).await {
                    Ok(hits) => {
                        let filtered = filter_hits_by_region(hits, &rule.scan_region);
                        match_hits_against_rule(rule, &filtered, DetectionSource::UiText)
                    }
                    Err(_) => None,
                };
                if ui_match.is_some() {
                    ui_match
                } else {
                    let png = backend.capture_screenshot(device_id).await?;
                    let hits = ocr.recognize(&png, &rule.scan_region).await?;
                    let filtered = filter_hits_by_region(hits, &rule.scan_region);
                    match_hits_against_rule(rule, &filtered, DetectionSource::Ocr)
                }
            }
        };

        if let Some(m) = matched {
            self.last_triggered.insert(rule.id.clone(), now);
            Ok(RuleEvaluation::Matched(m))
        } else {
            Ok(RuleEvaluation::NoMatch)
        }
    }
}
