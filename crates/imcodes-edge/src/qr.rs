//! Pure zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1-40).

const ECC_CODEWORDS_PER_BLOCK_M: [i32; 41] = [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
    26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];

const NUM_ECC_BLOCKS_M: [i32; 41] = [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
    17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

const PENALTY_N1: i32 = 3;
const PENALTY_N2: i32 = 3;
const PENALTY_N3: i32 = 40;
const PENALTY_N4: i32 = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QrMatrix {
    pub version: usize,
    pub size: usize,
    pub mask: u8,
    pub modules: Vec<Vec<bool>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QrSvgGeometry {
    pub view_box_size: usize,
    pub path: String,
}

fn num_raw_data_modules(ver: usize) -> usize {
    let v = ver as i32;
    let mut result = (16 * v + 128) * v + 64;
    if ver >= 2 {
        let num_align = (v / 7) + 2;
        result -= (25 * num_align - 10) * num_align - 55;
        if ver >= 7 {
            result -= 36;
        }
    }
    result as usize
}

fn num_data_codewords_m(ver: usize) -> usize {
    (num_raw_data_modules(ver) / 8)
        - (ECC_CODEWORDS_PER_BLOCK_M[ver] as usize * NUM_ECC_BLOCKS_M[ver] as usize)
}

fn byte_char_count_bits(ver: usize) -> usize {
    if ver <= 9 {
        8
    } else {
        16
    }
}

fn rs_multiply(x: u8, y: u8) -> u8 {
    let mut z: u16 = 0;
    let x16 = x as u16;
    let y16 = y as u16;
    for i in (0..8).rev() {
        z = (z << 1) ^ ((z >> 7) * 0x11d);
        z ^= ((y16 >> i) & 1) * x16;
    }
    z as u8
}

fn rs_compute_divisor(degree: usize) -> Vec<u8> {
    let mut result = vec![0u8; degree];
    result[degree - 1] = 1;
    let mut root: u8 = 1;
    for _ in 0..degree {
        for j in 0..degree {
            result[j] = rs_multiply(result[j], root);
            if j + 1 < degree {
                result[j] ^= result[j + 1];
            }
        }
        root = rs_multiply(root, 2);
    }
    result
}

fn rs_compute_remainder(data: &[u8], divisor: &[u8]) -> Vec<u8> {
    let mut result = vec![0u8; divisor.len()];
    for &b in data {
        let factor = b ^ result.remove(0);
        result.push(0);
        for (i, &coef) in divisor.iter().enumerate() {
            result[i] ^= rs_multiply(coef, factor);
        }
    }
    result
}

fn append_bits(val: usize, len: usize, bb: &mut Vec<u8>) {
    for i in (0..len).rev() {
        bb.push(((val >> i) & 1) as u8);
    }
}

fn get_bit(x: u32, i: u32) -> bool {
    ((x >> i) & 1) != 0
}

fn alignment_positions(ver: usize, size: usize) -> Vec<usize> {
    if ver == 1 {
        return Vec::new();
    }
    let num_align = (ver / 7) + 2;
    let step = if ver == 32 {
        26
    } else {
        (((ver * 4 + 4) as f64 / (num_align * 2 - 2) as f64).ceil() as usize) * 2
    };
    let mut result = vec![6usize];
    let mut pos = size - 7;
    while result.len() < num_align {
        result.insert(1, pos);
        pos = pos.saturating_sub(step);
    }
    result
}

pub fn encode_qr_matrix(text: &str) -> Result<QrMatrix, String> {
    let bytes = text.as_bytes();
    let mut selected_version = None;
    for ver in 1..=40 {
        let cap_bits = num_data_codewords_m(ver) * 8;
        let cc_bits = byte_char_count_bits(ver);
        if bytes.len() < (1usize << cc_bits) && 4 + cc_bits + bytes.len() * 8 <= cap_bits {
            selected_version = Some(ver);
            break;
        }
    }
    let version = selected_version.ok_or_else(|| "qr_payload_too_long".to_string())?;

    let mut bb = Vec::new();
    append_bits(4, 4, &mut bb);
    append_bits(bytes.len(), byte_char_count_bits(version), &mut bb);
    for &b in bytes {
        append_bits(b as usize, 8, &mut bb);
    }
    let data_cap_bits = num_data_codewords_m(version) * 8;
    let term_bits = usize::min(4, data_cap_bits - bb.len());
    append_bits(0, term_bits, &mut bb);
    let pad_align = (8 - (bb.len() % 8)) % 8;
    append_bits(0, pad_align, &mut bb);
    let mut pad_byte = 0xecusize;
    while bb.len() < data_cap_bits {
        append_bits(pad_byte, 8, &mut bb);
        pad_byte ^= 0xec ^ 0x11;
    }

    let mut data_codewords = vec![0u8; bb.len() / 8];
    for (i, &bit) in bb.iter().enumerate() {
        data_codewords[i >> 3] |= bit << (7 - (i & 7));
    }

    let num_blocks = NUM_ECC_BLOCKS_M[version] as usize;
    let block_ecc_len = ECC_CODEWORDS_PER_BLOCK_M[version] as usize;
    let raw_codewords = num_raw_data_modules(version) / 8;
    let num_short_blocks = num_blocks - (raw_codewords % num_blocks);
    let short_block_len = raw_codewords / num_blocks;
    let rs_div = rs_compute_divisor(block_ecc_len);
    let mut blocks: Vec<Vec<u8>> = Vec::with_capacity(num_blocks);
    let mut offset = 0usize;
    for i in 0..num_blocks {
        let len = short_block_len - block_ecc_len + usize::from(i >= num_short_blocks);
        let mut dat = data_codewords[offset..offset + len].to_vec();
        offset += len;
        let ecc = rs_compute_remainder(&dat, &rs_div);
        if i < num_short_blocks {
            dat.push(0);
        }
        dat.extend_from_slice(&ecc);
        blocks.push(dat);
    }

    let mut all_codewords = Vec::with_capacity(raw_codewords);
    let max_block_len = blocks[0].len();
    for i in 0..max_block_len {
        for (j, block) in blocks.iter().enumerate() {
            if i != short_block_len - block_ecc_len || j >= num_short_blocks {
                all_codewords.push(block[i]);
            }
        }
    }

    let size = version * 4 + 17;
    let mut modules = vec![vec![false; size]; size];
    let mut is_fn = vec![vec![false; size]; size];
    let set_fn = |x: usize, y: usize, dark: bool, mods: &mut Vec<Vec<bool>>, fns: &mut Vec<Vec<bool>>| {
        mods[y][x] = dark;
        fns[y][x] = true;
    };

    for i in 0..size {
        set_fn(6, i, i % 2 == 0, &mut modules, &mut is_fn);
        set_fn(i, 6, i % 2 == 0, &mut modules, &mut is_fn);
    }

    let draw_finder = |cx: isize, cy: isize, mods: &mut Vec<Vec<bool>>, fns: &mut Vec<Vec<bool>>| {
        for dy in -4..=4 {
            for dx in -4..=4 {
                let xx = cx + dx;
                let yy = cy + dy;
                if xx >= 0 && xx < size as isize && yy >= 0 && yy < size as isize {
                    let dist = isize::max(dx.abs(), dy.abs());
                    set_fn(xx as usize, yy as usize, dist != 2 && dist != 4, mods, fns);
                }
            }
        }
    };
    draw_finder(3, 3, &mut modules, &mut is_fn);
    draw_finder(size as isize - 4, 3, &mut modules, &mut is_fn);
    draw_finder(3, size as isize - 4, &mut modules, &mut is_fn);

    let align_pos = alignment_positions(version, size);
    let num_align = align_pos.len();
    for (i, &ax) in align_pos.iter().enumerate() {
        for (j, &ay) in align_pos.iter().enumerate() {
            if (i == 0 && j == 0)
                || (i == 0 && j + 1 == num_align)
                || (i + 1 == num_align && j == 0)
            {
                continue;
            }
            for dy in -2isize..=2 {
                for dx in -2isize..=2 {
                    set_fn(
                        (ax as isize + dx) as usize,
                        (ay as isize + dy) as usize,
                        isize::max(dx.abs(), dy.abs()) != 1,
                        &mut modules,
                        &mut is_fn,
                    );
                }
            }
        }
    }

    let draw_format = |mask: u32, mods: &mut Vec<Vec<bool>>, fns: &mut Vec<Vec<bool>>| {
        let data = mask;
        let mut rem = data;
        for _ in 0..10 {
            rem = (rem << 1) ^ ((rem >> 9) * 0x537);
        }
        let bits = ((data << 10) | rem) ^ 0x5412;
        for i in 0..=5 {
            set_fn(8, i as usize, get_bit(bits, i), mods, fns);
        }
        set_fn(8, 7, get_bit(bits, 6), mods, fns);
        set_fn(8, 8, get_bit(bits, 7), mods, fns);
        set_fn(7, 8, get_bit(bits, 8), mods, fns);
        for i in 9..15 {
            set_fn((14 - i) as usize, 8, get_bit(bits, i), mods, fns);
        }
        for i in 0..8 {
            set_fn(size - 1 - i as usize, 8, get_bit(bits, i), mods, fns);
        }
        for i in 8..15 {
            set_fn(8, size - 15 + i as usize, get_bit(bits, i), mods, fns);
        }
        set_fn(8, size - 8, true, mods, fns);
    };
    draw_format(0, &mut modules, &mut is_fn);

    if version >= 7 {
        let mut rem = version as u32;
        for _ in 0..12 {
            rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
        }
        let bits = ((version as u32) << 12) | rem;
        for i in 0..18 {
            let dark = get_bit(bits, i);
            let a = size - 11 + (i as usize % 3);
            let b = i as usize / 3;
            set_fn(a, b, dark, &mut modules, &mut is_fn);
            set_fn(b, a, dark, &mut modules, &mut is_fn);
        }
    }

    let mut bit_idx = 0usize;
    let mut right = size as isize - 1;
    while right >= 1 {
        if right == 6 {
            right = 5;
        }
        for vert in 0..size {
            for j in 0..2 {
                let x = (right - j) as usize;
                let upward = ((right + 1) & 2) == 0;
                let y = if upward { size - 1 - vert } else { vert };
                if !is_fn[y][x] && bit_idx < all_codewords.len() * 8 {
                    let byte = all_codewords[bit_idx >> 3] as u32;
                    modules[y][x] = get_bit(byte, 7 - (bit_idx & 7) as u32);
                    bit_idx += 1;
                }
            }
        }
        right -= 2;
    }

    fn apply_mask(mask: u8, size: usize, is_fn: &[Vec<bool>], mods: &mut [Vec<bool>]) {
        for y in 0..size {
            for x in 0..size {
                if is_fn[y][x] {
                    continue;
                }
                let inv = match mask {
                    0 => (x + y) % 2 == 0,
                    1 => y % 2 == 0,
                    2 => x % 3 == 0,
                    3 => (x + y) % 3 == 0,
                    4 => ((x / 3) + (y / 2)) % 2 == 0,
                    5 => (x * y) % 2 + (x * y) % 3 == 0,
                    6 => ((x * y) % 2 + (x * y) % 3) % 2 == 0,
                    7 => ((x + y) % 2 + (x * y) % 3) % 2 == 0,
                    _ => false,
                };
                if inv {
                    mods[y][x] = !mods[y][x];
                }
            }
        }
    }

    let add_history = |mut run_len: i32, hist: &mut [i32; 7]| {
        if hist[0] == 0 {
            run_len += size as i32;
        }
        hist.copy_within(0..6, 1);
        hist[0] = run_len;
    };
    let count_patterns = |hist: &[i32; 7]| -> i32 {
        let n = hist[1];
        let core = n > 0 && hist[2] == n && hist[3] == n * 3 && hist[4] == n && hist[5] == n;
        i32::from(core && hist[0] >= n * 4 && hist[6] >= n)
            + i32::from(core && hist[6] >= n * 4 && hist[0] >= n)
    };
    let terminate_and_count = |color: bool, mut run_len: i32, hist: &mut [i32; 7]| -> i32 {
        if color {
            add_history(run_len, hist);
            run_len = 0;
        }
        run_len += size as i32;
        add_history(run_len, hist);
        count_patterns(hist)
    };

    let penalty_score = |mods: &[Vec<bool>]| -> i32 {
        let mut result = 0i32;
        for y in 0..size {
            let mut run_color = false;
            let mut run_x = 0i32;
            let mut hist = [0i32; 7];
            for x in 0..size {
                if mods[y][x] == run_color {
                    run_x += 1;
                    if run_x == 5 {
                        result += PENALTY_N1;
                    } else if run_x > 5 {
                        result += 1;
                    }
                } else {
                    add_history(run_x, &mut hist);
                    if !run_color {
                        result += count_patterns(&hist) * PENALTY_N3;
                    }
                    run_color = mods[y][x];
                    run_x = 1;
                }
            }
            result += terminate_and_count(run_color, run_x, &mut hist) * PENALTY_N3;
        }
        for x in 0..size {
            let mut run_color = false;
            let mut run_y = 0i32;
            let mut hist = [0i32; 7];
            for y in 0..size {
                if mods[y][x] == run_color {
                    run_y += 1;
                    if run_y == 5 {
                        result += PENALTY_N1;
                    } else if run_y > 5 {
                        result += 1;
                    }
                } else {
                    add_history(run_y, &mut hist);
                    if !run_color {
                        result += count_patterns(&hist) * PENALTY_N3;
                    }
                    run_color = mods[y][x];
                    run_y = 1;
                }
            }
            result += terminate_and_count(run_color, run_y, &mut hist) * PENALTY_N3;
        }
        for y in 0..size - 1 {
            for x in 0..size - 1 {
                let c = mods[y][x];
                if c == mods[y][x + 1] && c == mods[y + 1][x] && c == mods[y + 1][x + 1] {
                    result += PENALTY_N2;
                }
            }
        }
        let mut dark = 0i32;
        for row in mods {
            for &m in row {
                if m {
                    dark += 1;
                }
            }
        }
        let total = (size * size) as i32;
        let k = ((dark * 20 - total * 10).abs() as f64 / total as f64).ceil() as i32 - 1;
        result + k * PENALTY_N4
    };

    let mut best_mask = 0u8;
    let mut min_penalty = i32::MAX;
    for m in 0..8u8 {
        apply_mask(m, size, &is_fn, &mut modules);
        draw_format(m as u32, &mut modules, &mut is_fn);
        let p = penalty_score(&modules);
        if p < min_penalty {
            min_penalty = p;
            best_mask = m;
        }
        apply_mask(m, size, &is_fn, &mut modules);
    }
    apply_mask(best_mask, size, &is_fn, &mut modules);
    draw_format(best_mask as u32, &mut modules, &mut is_fn);

    Ok(QrMatrix {
        version,
        size,
        mask: best_mask,
        modules,
    })
}

pub fn encode_qr_svg_geometry(text: &str, quiet: usize) -> Result<QrSvgGeometry, String> {
    let qr = encode_qr_matrix(text)?;
    let mut path = String::new();
    for (y, row) in qr.modules.iter().enumerate() {
        let mut x = 0usize;
        while x < qr.size {
            if !row[x] {
                x += 1;
                continue;
            }
            let start = x;
            while x < qr.size && row[x] {
                x += 1;
            }
            let width = x - start;
            use std::fmt::Write;
            let _ = write!(
                path,
                "M{} {}h{}v1h-{}z",
                start + quiet,
                y + quiet,
                width,
                width
            );
        }
    }
    Ok(QrSvgGeometry {
        view_box_size: qr.size + quiet * 2,
        path,
    })
}

/// Renders the QR matrix using compact UTF-8 half-block characters (`█`, `▀`, `▄`, ` `)
/// with a light quiet border (`quiet` modules). Uses standard black-on-white module polarity
/// mapped into terminal inverse or dark-bg friendly glyphs (false = light block, true = dark void)
///? Note: standard terminals can have dark OR light backgrounds; UTF-8 half-blocks where light=white (`█`)
/// and dark=space (` `) work reliably on dark terminals, OR even better, let callers display
/// crisp white-background ANSI (`\x1b[47;30m`) when TTY is detected or plain blocks.
pub fn render_qr_terminal(qr: &QrMatrix, quiet: usize) -> String {
    let full = qr.size + quiet * 2;
    let module_at = |x: usize, y: usize| -> bool {
        if x < quiet || y < quiet || x >= quiet + qr.size || y >= quiet + qr.size {
            false
        } else {
            qr.modules[y - quiet][x - quiet]
        }
    };
    let mut out = String::new();
    let mut y = 0usize;
    while y < full {
        // Use white quiet border by encoding light modules as filled white block and dark modules as dark/empty,
        // which renders scannable high-contrast inverted QR cleanly on standard dark terminal themes AND
        // stays clear even without ANSI escape sequences.
        for x in 0..full {
            let top_dark = module_at(x, y);
            let bot_dark = if y + 1 < full {
                module_at(x, y + 1)
            } else {
                false
            };
            let ch = match (!top_dark, !bot_dark) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            };
            out.push(ch);
        }
        out.push('\n');
        y += 2;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_standard_qr_matrix_and_svg_path_and_terminal() {
        let url = "https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx";
        let qr = encode_qr_matrix(url).expect("encode QR matrix");
        assert!(qr.version >= 5 && qr.version <= 8);
        assert_eq!(qr.size, qr.version * 4 + 17);
        assert_eq!(qr.modules.len(), qr.size);
        // Top-left, top-right, bottom-left 7x7 finder corners must be dark.
        assert!(qr.modules[0][0]);
        assert!(qr.modules[0][qr.size - 1]);
        assert!(qr.modules[qr.size - 1][0]);
        // Dark module invariant at (8, size - 8)
        assert!(qr.modules[qr.size - 8][8]);

        let svg = encode_qr_svg_geometry(url, 2).expect("svg geometry");
        assert_eq!(svg.view_box_size, qr.size + 4);
        assert!(svg.path.starts_with('M'));
        assert!(svg.path.contains("v1h-"));

        let term = render_qr_terminal(&qr, 2);
        let lines: Vec<&str> = term.lines().collect();
        assert_eq!(lines.len(), (qr.size + 4).div_ceil(2));
        assert!(lines[0].chars().all(|c| c == '█'));
    }
}
