use super::*;

pub const COMPUTER_USE_DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const COMPUTER_USE_MIN_TIMEOUT_MS: u64 = 1_000;
pub const COMPUTER_USE_MAX_TIMEOUT_MS: u64 = 120_000;
pub const COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS: u64 = 1_800_000;
pub const COMPUTER_USE_SHELL_MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const COMPUTER_USE_SHELL_CONCURRENCY_LIMIT: usize = 8;
pub const COMPUTER_USE_MAX_ARGUMENT_BYTES: usize = 256 * 1024;
pub const COMPUTER_USE_MAX_TEXT_BYTES: usize = 256 * 1024;
pub(super) const MACOS_TARGET_APP_AX_DISABLED_CODE: &str = "macos_target_app_ax_disabled";
pub(super) const MACOS_SCREENSHOT_UNSUPPORTED_HELPER_CODE: &str = "macos_screenshot_unsupported_by_helper";

pub const COMPUTER_USE_MAX_IMAGE_BASE64_BYTES: usize = 2 * 1024 * 1024;
pub const COMPUTER_USE_MAX_ERROR_BYTES: usize = 8 * 1024;
pub const SHELL_SESSION1_OUTPUT_MAX_BYTES: usize = 96 * 1024;
pub const COMPUTER_USE_DRAG_DURATION_MIN_MS: i64 = 100;
pub const COMPUTER_USE_DRAG_DURATION_MAX_MS: i64 = 20_000;
pub(super) const COMPUTER_USE_STATE_DEFAULT_MAX_NODES: i64 = 200;
pub(super) const COMPUTER_USE_STATE_MAX_NODES: i64 = 1_500;
pub(super) const COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH: i64 = 20;
pub(super) const COMPUTER_USE_STATE_MAX_DEPTH: i64 = 80;
pub(super) const COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES: i64 = 80;
pub(super) const MAX_BROWSER_OWNERS: usize = 8;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_APP_NAME: &str = "aiDesk.to by IM.codes.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_APP_NAME: &str = "Open Computer Use.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_EXECUTABLE: &str = "aidesk-agent";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_EXECUTABLE: &str = "OpenComputerUse";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_LEGACY_EXECUTABLE: &str = "OpenComputerUseLegacy";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_SONOMA_DARWIN_MAJOR: u32 = 23;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) struct TrustedMacosBrowserSpec {
    pub(super) path: String,
    pub(super) bundle_id: String,
    pub(super) team_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BrowserCdpConfig {
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    pub(super) trusted_macos_browsers: Vec<TrustedMacosBrowserSpec>,
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn browser_cdp_config() -> &'static BrowserCdpConfig {
    static CONFIG: OnceLock<BrowserCdpConfig> = OnceLock::new();
    CONFIG.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../shared/browser-cdp-config.json"))
            .expect("valid shared/browser-cdp-config.json")
    })
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn trusted_macos_browser_specs() -> &'static [TrustedMacosBrowserSpec] {
    &browser_cdp_config().trusted_macos_browsers
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn find_trusted_macos_browser_spec(binary: &Path) -> Option<&'static TrustedMacosBrowserSpec> {
    use std::path::Component;
    if !binary.is_absolute() {
        return None;
    }
    let raw = binary.to_str()?;
    if raw.contains('\0')
        || binary
            .components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return None;
    }
    trusted_macos_browser_specs()
        .iter()
        .find(|spec| spec.path == raw)
}

pub(super) fn extract_ua_token_version<'a>(user_agent: &'a str, prefix: &str) -> Option<&'a str> {
    let idx = user_agent.find(prefix)?;
    let rest = &user_agent[idx + prefix.len()..];
    let len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'.')
        .count();
    let ver = &rest[..len];
    let valid = !ver.is_empty()
        && ver.as_bytes()[0].is_ascii_digit()
        && !ver.ends_with('.')
        && !ver.contains("..");
    valid.then_some(ver)
}

pub fn build_browser_user_agent_metadata(user_agent: &str) -> Option<Value> {
    let chrome_full = extract_ua_token_version(user_agent, "Chrome/");
    let edge_full = extract_ua_token_version(user_agent, "Edg/");
    if chrome_full.is_none() && edge_full.is_none() {
        return None;
    }
    let primary_full = edge_full.or(chrome_full).unwrap_or("131.0.0.0");
    let chrome_full_resolved = chrome_full.unwrap_or(primary_full);
    let primary_major = primary_full.split('.').next().filter(|s| !s.is_empty()).unwrap_or("131");
    let chrome_major = chrome_full_resolved
        .split('.')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(primary_major);
    let primary_brand = if edge_full.is_some() {
        "Microsoft Edge"
    } else {
        "Google Chrome"
    };

    let is_android = user_agent.contains("Android");
    let is_windows = user_agent.contains("Windows");
    let is_mac = user_agent.contains("Macintosh") || user_agent.contains("Mac OS X");
    let (platform, platform_version) = if is_android {
        ("Android", "14.0.0")
    } else if is_windows {
        ("Windows", "10.0.0")
    } else if is_mac {
        ("macOS", "15.0.0")
    } else {
        ("Linux", "")
    };

    let architecture = if is_windows {
        let lower = user_agent.to_ascii_lowercase();
        if lower.contains("arm") || lower.contains("aarch64") {
            "arm"
        } else {
            "x86"
        }
    } else if is_android || matches!(std::env::consts::ARCH, "aarch64" | "arm") {
        "arm"
    } else {
        "x86"
    };

    Some(json!({
        "brands": [
            { "brand": "Chromium", "version": chrome_major },
            { "brand": primary_brand, "version": primary_major },
            { "brand": "Not_A Brand", "version": "24" }
        ],
        "fullVersionList": [
            { "brand": "Chromium", "version": chrome_full_resolved },
            { "brand": primary_brand, "version": primary_full },
            { "brand": "Not_A Brand", "version": "24.0.0.0" }
        ],
        "platform": platform,
        "platformVersion": platform_version,
        "architecture": architecture,
        "model": "",
        "mobile": is_android && user_agent.contains("Mobile"),
        "bitness": "64",
        "wow64": false
    }))
}

pub const COMPUTER_USE_TOOLS: &[&str] = &[
    "list_apps",
    "get_app_state",
    "accessibility_tree",
    "screenshot",
    COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
    "click",
    "move",
    "mouse_down",
    "mouse_up",
    "right_click",
    "double_click",
    "triple_click",
    "middle_click",
    "perform_secondary_action",
    "scroll",
    "drag",
    "type",
    "type_text",
    "key",
    "press_key",
    "hold_key",
    "set_value",
    "action_batch",
    "shell_session1",
    "browser_open",
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_fill",
    "browser_press",
    "browser_evaluate",
    "browser_batch",
    "browser_close",
    "unlock_screen",
    KVM_OCU_TOOL_KVM_MSD,
    KVM_OCU_TOOL_KVM_ATX,
];

pub const COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS: u32 = 3;
pub const COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS: u64 = 15 * 60 * 1_000;
pub(super) const COMPUTER_USE_UNLOCK_ATTEMPTS_FILE: &str = "mcp-unlock-attempts.json";
pub(super) const COMPUTER_USE_UNLOCK_POLL_MAX_MS: u64 = 10_000;
pub(super) const COMPUTER_USE_UNLOCK_POLL_INTERVAL_MS: u64 = 250;

pub const COMPUTER_USE_ACTION_BATCH_MAX_STEPS: usize = 200;
pub const COMPUTER_USE_BROWSER_BATCH_MAX_STEPS: usize = 16;
pub const COMPUTER_USE_BATCH_SLEEP_MIN_MS: u64 = 10;
pub const COMPUTER_USE_BATCH_SLEEP_MAX_MS: u64 = 2_000;
pub const COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS: u64 = 0;
pub const COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS: u64 = 10_000;
pub const COMPUTER_USE_BATCH_STEP_RETRIES_MIN: u64 = 0;
pub const COMPUTER_USE_BATCH_STEP_RETRIES_MAX: u64 = 3;
pub const COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES: u64 = 1;
pub const COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS: u64 = 0;
pub const COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS: u64 = 5_000;
pub const COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS: u64 = 500;
pub const COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS: u64 = 100;
pub const COMPUTER_USE_BROWSER_WAIT_MIN_MS: u64 = 100;
pub const COMPUTER_USE_BROWSER_WAIT_MAX_MS: u64 = 10_000;
pub const COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS: u64 = 5_000;

pub const COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL: &str = "wait_for_screen_change";
pub const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS: u64 = 500;
pub const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS: u64 = 30_000;
pub const COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS: u64 = 10_000;
pub const COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS: u64 = 250;
pub const COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS: u64 = 2_000;
pub const COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS: u64 = 500;
pub const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MIN: f64 = 0.0;
pub const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MAX: f64 = 1.0;
pub const COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT: f64 = 0.02;
pub const COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD: u8 = 12;
pub const COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ScreenRegion {
    pub(super) x: u64,
    pub(super) y: u64,
    pub(super) width: u64,
    pub(super) height: u64,
}

pub(super) fn parse_screen_region(raw: &Value) -> Option<ScreenRegion> {
    let obj = raw.as_object()?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "x" | "y" | "width" | "height") {
            return None;
        }
    }
    const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
    let x = obj.get("x")?.as_u64()?;
    let y = obj.get("y")?.as_u64()?;
    let width = obj.get("width")?.as_u64()?;
    let height = obj.get("height")?.as_u64()?;
    if x > MAX_SAFE_INT || y > MAX_SAFE_INT || width == 0 || width > MAX_SAFE_INT || height == 0 || height > MAX_SAFE_INT {
        return None;
    }
    Some(ScreenRegion { x, y, width, height })
}

#[derive(Debug, Clone)]
pub(super) enum ScreenFrameSample {
    Raw { hash: String },
    Grid {
        hash: String,
        sample_width: usize,
        sample_height: usize,
        samples: Vec<u8>,
    },
}

impl ScreenFrameSample {
    pub(super) fn hash(&self) -> &str {
        match self {
            Self::Raw { hash } | Self::Grid { hash, .. } => hash.as_str(),
        }
    }
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub(super) struct BitReader<'a> {
    pub(super) data: &'a [u8],
    pub(super) pos: usize,
    pub(super) bit_buf: u64,
    pub(super) bit_cnt: u32,
}

impl<'a> BitReader<'a> {
    pub(super) fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0, bit_buf: 0, bit_cnt: 0 }
    }

    pub(super) fn ensure(&mut self, n: u32) -> bool {
        while self.bit_cnt < n && self.pos < self.data.len() {
            self.bit_buf |= u64::from(self.data[self.pos]) << self.bit_cnt;
            self.pos += 1;
            self.bit_cnt += 8;
        }
        self.bit_cnt >= n
    }

    pub(super) fn read_bits(&mut self, n: u32) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        if !self.ensure(n) {
            return None;
        }
        let mask = (1u64 << n) - 1;
        let v = (self.bit_buf & mask) as u32;
        self.bit_buf >>= n;
        self.bit_cnt -= n;
        Some(v)
    }

    pub(super) fn align_byte(&mut self) {
        let drop = self.bit_cnt % 8;
        if drop > 0 {
            self.bit_buf >>= drop;
            self.bit_cnt -= drop;
        }
    }

    pub(super) fn read_bytes_exact(&mut self, dst: &mut [u8]) -> bool {
        self.align_byte();
        let mut i = 0usize;
        while i < dst.len() && self.bit_cnt >= 8 {
            dst[i] = (self.bit_buf & 0xFF) as u8;
            self.bit_buf >>= 8;
            self.bit_cnt -= 8;
            i += 1;
        }
        let rem = dst.len() - i;
        if rem > 0 {
            if self.pos + rem > self.data.len() {
                return false;
            }
            dst[i..].copy_from_slice(&self.data[self.pos..self.pos + rem]);
            self.pos += rem;
        }
        true
    }
}

pub(super) struct HuffTable {
    pub(super) max_len: usize,
    pub(super) counts: [usize; 16],
    pub(super) symbols: Vec<u16>,
}

impl HuffTable {
    pub(super) fn from_lengths(lengths: &[u8]) -> Option<Self> {
        let mut counts = [0usize; 16];
        let mut max_len = 0usize;
        for &l in lengths {
            let len = usize::from(l);
            if len > 15 {
                return None;
            }
            if len > 0 {
                counts[len] += 1;
                max_len = max_len.max(len);
            }
        }
        if max_len == 0 {
            return None;
        }
        let mut left = 1i32;
        for len in 1..=15 {
            left = (left << 1) - (counts[len] as i32);
            if left < 0 {
                return None;
            }
        }
        let mut offsets = [0usize; 16];
        let mut total = 0usize;
        for len in 1..=15 {
            offsets[len] = total;
            total += counts[len];
        }
        let mut symbols = vec![0u16; total];
        for (sym, &l) in lengths.iter().enumerate() {
            let len = usize::from(l);
            if len > 0 {
                symbols[offsets[len]] = sym as u16;
                offsets[len] += 1;
            }
        }
        Some(Self { max_len, counts, symbols })
    }

    pub(super) fn decode(&self, br: &mut BitReader<'_>) -> Option<u16> {
        let mut code = 0usize;
        let mut first = 0usize;
        let mut index = 0usize;
        for len in 1..=self.max_len {
            code |= br.read_bits(1)? as usize;
            let count = self.counts[len];
            if code < first + count {
                return self.symbols.get(index + (code - first)).copied();
            }
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        None
    }
}

pub(super) fn inflate_zlib_bounded(zlib: &[u8], max_out: usize) -> Option<Vec<u8>> {
    if zlib.len() < 6 {
        return None;
    }
    let cmf = zlib[0];
    let flg = zlib[1];
    if (cmf & 0x0F) != 8 || (cmf >> 4) > 7 {
        return None;
    }
    if ((u16::from(cmf) << 8) | u16::from(flg)) % 31 != 0 {
        return None;
    }
    if (flg & 0x20) != 0 {
        // Preset dictionary not supported in PNG.
        return None;
    }
    const LEN_BASE: [usize; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LEN_EXTRA: [u32; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [usize; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u32; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];
    const CL_ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];

    let mut br = BitReader::new(&zlib[2..zlib.len() - 4]);
    let mut out = Vec::with_capacity(max_out.min(64 * 1024));
    loop {
        let bfinal = br.read_bits(1)?;
        let btype = br.read_bits(2)?;
        match btype {
            0 => {
                let mut hdr = [0u8; 4];
                if !br.read_bytes_exact(&mut hdr) {
                    return None;
                }
                let len = u16::from_le_bytes([hdr[0], hdr[1]]);
                let nlen = u16::from_le_bytes([hdr[2], hdr[3]]);
                if len != !nlen {
                    return None;
                }
                let len_usize = usize::from(len);
                if out.len().checked_add(len_usize)? > max_out {
                    return None;
                }
                let start = out.len();
                out.resize(start + len_usize, 0);
                if !br.read_bytes_exact(&mut out[start..]) {
                    return None;
                }
            }
            1 | 2 => {
                let (lit_tbl, dist_tbl) = if btype == 1 {
                    let mut ll = [0u8; 288];
                    ll[..=143].fill(8);
                    ll[144..=255].fill(9);
                    ll[256..=279].fill(7);
                    ll[280..=287].fill(8);
                    let dl = [5u8; 32];
                    (HuffTable::from_lengths(&ll)?, HuffTable::from_lengths(&dl)?)
                } else {
                    let hlit = br.read_bits(5)? as usize + 257;
                    let hdist = br.read_bits(5)? as usize + 1;
                    let hclen = br.read_bits(4)? as usize + 4;
                    if hlit > 286 || hdist > 30 {
                        return None;
                    }
                    let mut cl_lens = [0u8; 19];
                    for i in 0..hclen {
                        cl_lens[CL_ORDER[i]] = br.read_bits(3)? as u8;
                    }
                    let cl_tbl = HuffTable::from_lengths(&cl_lens)?;
                    let total = hlit + hdist;
                    let mut lens = Vec::with_capacity(total);
                    while lens.len() < total {
                        let sym = cl_tbl.decode(&mut br)? as usize;
                        match sym {
                            0..=15 => lens.push(sym as u8),
                            16 => {
                                let prev = *lens.last()?;
                                let rep = br.read_bits(2)? as usize + 3;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.extend(std::iter::repeat_n(prev, rep));
                            }
                            17 => {
                                let rep = br.read_bits(3)? as usize + 3;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.extend(std::iter::repeat_n(0u8, rep));
                            }
                            18 => {
                                let rep = br.read_bits(7)? as usize + 11;
                                if lens.len() + rep > total {
                                    return None;
                                }
                                lens.extend(std::iter::repeat_n(0u8, rep));
                            }
                            _ => return None,
                        }
                    }
                    let lit = HuffTable::from_lengths(&lens[..hlit])?;
                    let dist = if lens[hlit..].iter().all(|&l| l == 0) {
                        HuffTable::from_lengths(&[1u8])?
                    } else {
                        HuffTable::from_lengths(&lens[hlit..])?
                    };
                    (lit, dist)
                };
                loop {
                    let sym = lit_tbl.decode(&mut br)? as usize;
                    if sym < 256 {
                        if out.len() >= max_out {
                            return None;
                        }
                        out.push(sym as u8);
                    } else if sym == 256 {
                        break;
                    } else {
                        let lidx = sym.checked_sub(257)?;
                        if lidx >= LEN_BASE.len() {
                            return None;
                        }
                        let length = LEN_BASE[lidx] + br.read_bits(LEN_EXTRA[lidx])? as usize;
                        let didx = dist_tbl.decode(&mut br)? as usize;
                        if didx >= DIST_BASE.len() {
                            return None;
                        }
                        let dist = DIST_BASE[didx] + br.read_bits(DIST_EXTRA[didx])? as usize;
                        if dist == 0 || dist > out.len() || out.len().checked_add(length)? > max_out {
                            return None;
                        }
                        for _ in 0..length {
                            let b = out[out.len() - dist];
                            out.push(b);
                        }
                    }
                }
            }
            _ => return None,
        }
        if bfinal == 1 {
            break;
        }
    }
    Some(out)
}

pub(super) fn paeth_predictor(a: u8, b: u8, c: u8) -> u8 {
    let ai = i32::from(a);
    let bi = i32::from(b);
    let ci = i32::from(c);
    let p = ai + bi - ci;
    let pa = (p - ai).abs();
    let pb = (p - bi).abs();
    let pc = (p - ci).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

pub(super) fn decode_png_8bit(bytes: &[u8]) -> Option<(usize, usize, usize, Vec<u8>)> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 8 || &bytes[..8] != PNG_SIG {
        return None;
    }
    let mut off = 8usize;
    let mut width = 0usize;
    let mut height = 0usize;
    let mut bit_depth = 0u8;
    let mut color_type = 255u8;
    let mut interlace = 0u8;
    let mut saw_ihdr = false;
    let mut idat: Vec<u8> = Vec::new();
    while off + 8 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]) as usize;
        let ctype = &bytes[off + 4..off + 8];
        let dstart = off + 8;
        let dend = dstart.checked_add(len)?;
        if dend.checked_add(4)? > bytes.len() {
            return None;
        }
        match ctype {
            b"IHDR" => {
                if len < 13 {
                    return None;
                }
                width = u32::from_be_bytes([bytes[dstart], bytes[dstart + 1], bytes[dstart + 2], bytes[dstart + 3]]) as usize;
                height = u32::from_be_bytes([bytes[dstart + 4], bytes[dstart + 5], bytes[dstart + 6], bytes[dstart + 7]]) as usize;
                bit_depth = bytes[dstart + 8];
                color_type = bytes[dstart + 9];
                interlace = bytes[dstart + 12];
                saw_ihdr = true;
            }
            b"IDAT" => {
                idat.extend_from_slice(&bytes[dstart..dend]);
            }
            b"IEND" => break,
            _ => {}
        }
        off = dend + 4;
    }
    let max_dim = crate::kvm::KVM_LIMIT_MAX_IMAGE_DIMENSION as usize;
    if !saw_ihdr
        || width == 0
        || height == 0
        || width > max_dim
        || height > max_dim
        || bit_depth != 8
        || interlace != 0
        || idat.is_empty()
    {
        return None;
    }
    let src_channels = match color_type {
        0 => 1usize,
        2 => 3usize,
        4 => 2usize,
        6 => 4usize,
        _ => return None,
    };
    let stride = width.checked_mul(src_channels)?;
    let expected_inflated = height.checked_mul(stride.checked_add(1)?)?;
    let inflated = inflate_zlib_bounded(&idat, expected_inflated)?;
    if inflated.len() < expected_inflated {
        return None;
    }
    let mut raw = vec![0u8; height.checked_mul(stride)?];
    let mut in_off = 0usize;
    for y in 0..height {
        let filter = inflated[in_off];
        in_off += 1;
        let row_start = y * stride;
        let prev_start = row_start.saturating_sub(stride);
        for x in 0..stride {
            let val = inflated[in_off + x];
            let left = if x >= src_channels { raw[row_start + x - src_channels] } else { 0 };
            let up = if y > 0 { raw[prev_start + x] } else { 0 };
            let up_left = if y > 0 && x >= src_channels { raw[prev_start + x - src_channels] } else { 0 };
            raw[row_start + x] = match filter {
                0 => val,
                1 => val.wrapping_add(left),
                2 => val.wrapping_add(up),
                3 => val.wrapping_add(((u16::from(left) + u16::from(up)) >> 1) as u8),
                4 => val.wrapping_add(paeth_predictor(left, up, up_left)),
                _ => return None,
            };
        }
        in_off += stride;
    }
    if src_channels == 3 || src_channels == 4 {
        return Some((width, height, src_channels, raw));
    }
    let mut rgb = Vec::with_capacity(width.checked_mul(height)?.checked_mul(3)?);
    for i in 0..(width * height) {
        let g = raw[i * src_channels];
        rgb.push(g);
        rgb.push(g);
        rgb.push(g);
    }
    Some((width, height, 3, rgb))
}

pub(super) fn sample_screen_frame(
    bytes: &[u8],
    region: Option<ScreenRegion>,
    threshold: f64,
) -> Result<ScreenFrameSample, &'static str> {
    if region.is_none() && threshold == 0.0 {
        return Ok(ScreenFrameSample::Raw {
            hash: sha256_hex(bytes),
        });
    }
    if bytes.is_empty() {
        return Err("unsupported_image_format_for_diff");
    }
    let (width, height, channels, pixels) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        decode_png_8bit(bytes).ok_or("unsupported_image_format_for_diff")?
    } else {
        let base_options = JpegDecoderOptions::default()
            .set_max_width(crate::kvm::KVM_LIMIT_MAX_IMAGE_DIMENSION as usize)
            .set_max_height(crate::kvm::KVM_LIMIT_MAX_IMAGE_DIMENSION as usize);
        let mut dec = JpegDecoder::new_with_options(bytes, base_options);
        dec.decode_headers()
            .map_err(|_| "unsupported_image_format_for_diff")?;
        let info = dec.info().ok_or("unsupported_image_format_for_diff")?;
        let w = usize::from(info.width);
        let h = usize::from(info.height);
        if w == 0 || h == 0 {
            return Err("unsupported_image_format_for_diff");
        }
        let requested_out = match dec.get_input_colorspace() {
            Some(JpegColorSpace::Luma) => JpegColorSpace::Luma,
            _ => JpegColorSpace::RGB,
        };
        dec.set_options(base_options.jpeg_set_out_colorspace(requested_out));
        let px = dec
            .decode()
            .map_err(|_| "unsupported_image_format_for_diff")?;
        let actual_out = dec.get_output_colorspace().unwrap_or(requested_out);
        let ch = match actual_out {
            JpegColorSpace::Luma => 1usize,
            JpegColorSpace::RGB => 3usize,
            JpegColorSpace::RGBA => 4usize,
            _ => return Err("unsupported_image_format_for_diff"),
        };
        let expected_len = w
            .checked_mul(h)
            .and_then(|n| n.checked_mul(ch))
            .ok_or("unsupported_image_format_for_diff")?;
        if px.len() < expected_len {
            return Err("unsupported_image_format_for_diff");
        }
        (w, h, ch, px)
    };

    let (rx, ry, rw, rh) = if let Some(r) = region {
        let w_u64 = width as u64;
        let h_u64 = height as u64;
        if r.x >= w_u64
            || r.y >= h_u64
            || r.x.checked_add(r.width).is_none_or(|e| e > w_u64)
            || r.y.checked_add(r.height).is_none_or(|e| e > h_u64)
        {
            return Err("region_out_of_bounds");
        }
        (r.x as usize, r.y as usize, r.width as usize, r.height as usize)
    } else {
        (0usize, 0usize, width, height)
    };

    let step_x = rw.div_ceil(COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES).max(1);
    let step_y = rh.div_ceil(COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES).max(1);
    let cols = rw.div_ceil(step_x);
    let rows = rh.div_ceil(step_y);
    let mut samples = Vec::with_capacity(cols.saturating_mul(rows).saturating_mul(3));
    let mut y = ry;
    while y < ry + rh {
        let row_off = y * width * channels;
        let mut x = rx;
        while x < rx + rw {
            let px = row_off + x * channels;
            if channels >= 3 {
                samples.push(pixels[px]);
                samples.push(pixels[px + 1]);
                samples.push(pixels[px + 2]);
            } else {
                let g = pixels[px];
                samples.push(g);
                samples.push(g);
                samples.push(g);
            }
            x += step_x;
        }
        y += step_y;
    }
    let hash = sha256_hex(&samples);
    Ok(ScreenFrameSample::Grid {
        hash,
        sample_width: rw,
        sample_height: rh,
        samples,
    })
}

