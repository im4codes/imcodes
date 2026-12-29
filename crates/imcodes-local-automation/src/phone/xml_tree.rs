//! Lightweight XML UI-tree parser shared by Android `uiautomator` and iOS WDA source trees.
//!
//! Zero external XML dependencies; extracts visible text labels and normalized
//! `[x, y, w, h]` bounding boxes so `tap_matched` can click the exact element center.

use crate::ocr::TextHit;
use std::collections::HashMap;

/// Parse Android `uiautomator dump` XML into normalized `TextHit` entries.
pub fn parse_android_uiautomator_xml(xml: &str) -> Vec<TextHit> {
    let mut max_x = 0.0_f32;
    let mut max_y = 0.0_f32;
    let mut raw_nodes: Vec<(String, [f32; 4])> = Vec::new();

    for attrs in iter_element_attrs(xml, "node") {
        let Some(bounds_raw) = attrs.get("bounds") else {
            continue;
        };
        let Some([x1, y1, x2, y2]) = parse_android_bounds(bounds_raw) else {
            continue;
        };
        if x2 > max_x {
            max_x = x2;
        }
        if y2 > max_y {
            max_y = y2;
        }
        let text = attrs
            .get("text")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                attrs
                    .get("content-desc")
                    .map(String::as_str)
                    .filter(|s| !s.trim().is_empty())
            });
        if let Some(label) = text {
            let w = (x2 - x1).max(0.0);
            let h = (y2 - y1).max(0.0);
            if w > 0.0 && h > 0.0 {
                raw_nodes.push((unescape_xml(label.trim()), [x1, y1, w, h]));
            }
        }
    }

    if max_x <= 0.0 || max_y <= 0.0 {
        return Vec::new();
    }
    raw_nodes
        .into_iter()
        .map(|(text, [x, y, w, h])| TextHit {
            text,
            confidence: 1.0,
            bbox: [x / max_x, y / max_y, w / max_x, h / max_y],
        })
        .collect()
}

/// Parse iOS WDA `/source` XML into normalized `TextHit` entries.
pub fn parse_ios_wda_source_xml(xml: &str, screen_w: f32, screen_h: f32) -> Vec<TextHit> {
    let mut hits = Vec::new();
    let mut max_w = screen_w;
    let mut max_h = screen_h;
    let mut pending: Vec<(String, [f32; 4])> = Vec::new();

    for attrs in iter_all_element_attrs(xml) {
        if attrs
            .get("visible")
            .map(|v| v.eq_ignore_ascii_case("false"))
            .unwrap_or(false)
        {
            continue;
        }
        let (Some(x), Some(y), Some(w), Some(h)) = (
            attrs.get("x").and_then(|v| v.parse::<f32>().ok()),
            attrs.get("y").and_then(|v| v.parse::<f32>().ok()),
            attrs.get("width").and_then(|v| v.parse::<f32>().ok()),
            attrs.get("height").and_then(|v| v.parse::<f32>().ok()),
        ) else {
            continue;
        };
        if x + w > max_w {
            max_w = x + w;
        }
        if y + h > max_h {
            max_h = y + h;
        }
        let label = attrs
            .get("label")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                attrs
                    .get("value")
                    .map(String::as_str)
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| {
                attrs
                    .get("name")
                    .map(String::as_str)
                    .filter(|s| !s.trim().is_empty())
            });
        if let Some(text) = label {
            if w > 0.0 && h > 0.0 {
                pending.push((unescape_xml(text.trim()), [x, y, w, h]));
            }
        }
    }

    if max_w <= 0.0 || max_h <= 0.0 {
        return hits;
    }
    for (text, [x, y, w, h]) in pending {
        hits.push(TextHit {
            text,
            confidence: 1.0,
            bbox: [
                (x / max_w).clamp(0.0, 1.0),
                (y / max_h).clamp(0.0, 1.0),
                (w / max_w).clamp(0.0, 1.0),
                (h / max_h).clamp(0.0, 1.0),
            ],
        });
    }
    hits
}

/// Parse Android bounds attribute formatted as `"[x1,y1][x2,y2]"`.
pub fn parse_android_bounds(raw: &str) -> Option<[f32; 4]> {
    let inner = raw.trim().strip_prefix('[')?.strip_suffix(']')?;
    let (first, second) = inner.split_once("][")?;
    let (x1s, y1s) = first.split_once(',')?;
    let (x2s, y2s) = second.split_once(',')?;
    let x1 = x1s.trim().parse::<f32>().ok()?;
    let y1 = y1s.trim().parse::<f32>().ok()?;
    let x2 = x2s.trim().parse::<f32>().ok()?;
    let y2 = y2s.trim().parse::<f32>().ok()?;
    Some([x1, y1, x2, y2])
}

fn iter_element_attrs(xml: &str, tag_name: &str) -> Vec<HashMap<String, String>> {
    let mut results = Vec::new();
    let needle = format!("<{tag_name}");
    let mut cursor = 0usize;
    while let Some(pos) = xml[cursor..].find(&needle) {
        let start = cursor + pos + needle.len();
        if let Some(ch) = xml[start..].chars().next() {
            if !ch.is_whitespace() && ch != '>' && ch != '/' {
                cursor = start;
                continue;
            }
        }
        let Some(end_rel) = xml[start..].find('>') else {
            break;
        };
        let tag_body = &xml[start..start + end_rel];
        results.push(parse_xml_attrs(tag_body));
        cursor = start + end_rel + 1;
    }
    results
}

fn iter_all_element_attrs(xml: &str) -> Vec<HashMap<String, String>> {
    let mut results = Vec::new();
    let mut cursor = 0usize;
    while let Some(pos) = xml[cursor..].find('<') {
        let start = cursor + pos + 1;
        let rest = &xml[start..];
        if rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('!') {
            let Some(end_rel) = rest.find('>') else {
                break;
            };
            cursor = start + end_rel + 1;
            continue;
        }
        let Some(end_rel) = rest.find('>') else {
            break;
        };
        let tag_body = &rest[..end_rel];
        if let Some(ws_pos) = tag_body.find(char::is_whitespace) {
            results.push(parse_xml_attrs(&tag_body[ws_pos..]));
        }
        cursor = start + end_rel + 1;
    }
    results
}

fn parse_xml_attrs(input: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_' || bytes[i] == b':')
        {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        let name = &input[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = &input[val_start..i];
        map.insert(name.to_string(), val.to_string());
        if i < bytes.len() {
            i += 1;
        }
    }
    map
}

fn unescape_xml(raw: &str) -> String {
    raw.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
