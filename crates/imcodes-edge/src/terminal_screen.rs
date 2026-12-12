use std::collections::VecDeque;

const MAX_SCROLLBACK_LINES: usize = 200;
const MAX_CSI_PARAMS: usize = 16;
const MAX_STRING_BYTES: usize = 4096;
pub const DEFAULT_MAX_SNAPSHOT_BYTES: usize = 64 * 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Color {
    #[default]
    Default,
    Indexed(u8),
    Rgb(u8, u8, u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct CellAttrs {
    fg: Color,
    bg: Color,
    bold: bool,
    dim: bool,
    italic: bool,
    underline: bool,
    inverse: bool,
    strikethrough: bool,
}

impl CellAttrs {
    fn has_visible_blank_style(self) -> bool {
        self.bg != Color::Default || self.inverse || self.underline || self.strikethrough
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Cell {
    ch: char,
    width: u8, // 1 = normal, 2 = wide leader, 0 = wide continuation
    attrs: CellAttrs,
}

impl Default for Cell {
    fn default() -> Self {
        Self {
            ch: ' ',
            width: 1,
            attrs: CellAttrs::default(),
        }
    }
}

impl Cell {
    fn blank(attrs: CellAttrs) -> Self {
        Self {
            ch: ' ',
            width: 1,
            attrs,
        }
    }

    fn is_plain_blank(&self) -> bool {
        self.ch == ' ' && self.width == 1 && self.attrs == CellAttrs::default()
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct SavedCursor {
    row: usize,
    col: usize,
    attrs: CellAttrs,
    pending_wrap: bool,
    origin_mode: bool,
    auto_wrap: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParserState {
    Ground,
    Escape,
    EscapeIntermediate(u8),
    CsiEntry,
    CsiParam,
    OscString,
    OscEsc,
    DcsString,
    DcsEsc,
}

#[derive(Debug, Clone)]
pub struct TerminalScreen {
    cols: usize,
    rows: usize,
    primary: Vec<Vec<Cell>>,
    scrollback: VecDeque<Vec<Cell>>,
    alternate: Vec<Vec<Cell>>,
    using_alt: bool,
    row: usize,
    col: usize,
    pending_wrap: bool,
    attrs: CellAttrs,
    saved_primary: SavedCursor,
    saved_alt: SavedCursor,
    scroll_top: usize,
    scroll_bottom: usize,
    cursor_visible: bool,
    auto_wrap: bool,
    origin_mode: bool,
    app_cursor_keys: bool,
    bracketed_paste: bool,
    mouse_x10: bool,
    mouse_btn: bool,
    mouse_any: bool,
    mouse_sgr: bool,
    parser_state: ParserState,
    csi_private: Option<u8>,
    csi_params: Vec<Vec<u16>>,
    csi_cur: Option<u16>,
    csi_sub: Vec<u16>,
    str_len: usize,
    utf8_buf: [u8; 4],
    utf8_len: u8,
    utf8_expected: u8,
}

impl TerminalScreen {
    pub fn new(cols: u16, rows: u16) -> Self {
        let c = (cols as usize).clamp(1, 500);
        let r = (rows as usize).clamp(1, 200);
        Self {
            cols: c,
            rows: r,
            primary: vec![vec![Cell::default(); c]; r],
            scrollback: VecDeque::new(),
            alternate: vec![vec![Cell::default(); c]; r],
            using_alt: false,
            row: 0,
            col: 0,
            pending_wrap: false,
            attrs: CellAttrs::default(),
            saved_primary: SavedCursor {
                auto_wrap: true,
                ..SavedCursor::default()
            },
            saved_alt: SavedCursor {
                auto_wrap: true,
                ..SavedCursor::default()
            },
            scroll_top: 0,
            scroll_bottom: r - 1,
            cursor_visible: true,
            auto_wrap: true,
            origin_mode: false,
            app_cursor_keys: false,
            bracketed_paste: false,
            mouse_x10: false,
            mouse_btn: false,
            mouse_any: false,
            mouse_sgr: false,
            parser_state: ParserState::Ground,
            csi_private: None,
            csi_params: Vec::new(),
            csi_cur: None,
            csi_sub: Vec::new(),
            str_len: 0,
            utf8_buf: [0; 4],
            utf8_len: 0,
            utf8_expected: 0,
        }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        let new_c = (cols as usize).clamp(1, 500);
        let new_r = (rows as usize).clamp(1, 200);
        if new_c == self.cols && new_r == self.rows {
            return;
        }
        resize_grid(&mut self.primary, new_c, new_r);
        resize_grid(&mut self.alternate, new_c, new_r);
        self.cols = new_c;
        self.rows = new_r;
        self.scroll_top = 0;
        self.scroll_bottom = new_r - 1;
        self.row = self.row.min(new_r - 1);
        self.col = self.col.min(new_c - 1);
        self.pending_wrap = false;
        self.saved_primary.row = self.saved_primary.row.min(new_r - 1);
        self.saved_primary.col = self.saved_primary.col.min(new_c - 1);
        self.saved_alt.row = self.saved_alt.row.min(new_r - 1);
        self.saved_alt.col = self.saved_alt.col.min(new_c - 1);
    }

    pub fn process(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.process_byte(b);
        }
    }

    fn active_grid_mut(&mut self) -> &mut Vec<Vec<Cell>> {
        if self.using_alt {
            &mut self.alternate
        } else {
            &mut self.primary
        }
    }

    #[cfg(test)]
    fn active_grid(&self) -> &[Vec<Cell>] {
        if self.using_alt {
            &self.alternate
        } else {
            &self.primary
        }
    }

    fn process_byte(&mut self, b: u8) {
        match self.parser_state {
            ParserState::OscString => {
                if b == 0x07 {
                    self.parser_state = ParserState::Ground;
                } else if b == 0x1b {
                    self.parser_state = ParserState::OscEsc;
                } else {
                    self.str_len = self.str_len.saturating_add(1);
                    if self.str_len > MAX_STRING_BYTES {
                        self.parser_state = ParserState::Ground;
                    }
                }
                return;
            }
            ParserState::OscEsc => {
                if b == b'\\' {
                    self.parser_state = ParserState::Ground;
                } else if b == 0x1b {
                    // stay
                } else {
                    self.parser_state = ParserState::OscString;
                }
                return;
            }
            ParserState::DcsString => {
                if b == 0x1b {
                    self.parser_state = ParserState::DcsEsc;
                } else {
                    self.str_len = self.str_len.saturating_add(1);
                    if self.str_len > MAX_STRING_BYTES {
                        self.parser_state = ParserState::Ground;
                    }
                }
                return;
            }
            ParserState::DcsEsc => {
                if b == b'\\' {
                    self.parser_state = ParserState::Ground;
                } else if b == 0x1b {
                    // stay
                } else {
                    self.parser_state = ParserState::DcsString;
                }
                return;
            }
            _ => {}
        }

        // C0 controls are executed immediately in Ground / Escape / CSI
        if b < 0x20 || b == 0x7f {
            self.reset_utf8();
            match b {
                0x1b => {
                    self.parser_state = ParserState::Escape;
                    return;
                }
                0x18 | 0x1a => {
                    self.parser_state = ParserState::Ground;
                    return;
                }
                0x08 => self.backspace(),
                0x09 => self.tab(),
                0x0a | 0x0b | 0x0c => self.line_feed(),
                0x0d => self.carriage_return(),
                _ => {}
            }
            return;
        }

        match self.parser_state {
            ParserState::Ground => {
                if b < 0x80 {
                    self.reset_utf8();
                    self.put_char(b as char);
                } else {
                    self.feed_utf8(b);
                }
            }
            ParserState::Escape => {
                self.reset_utf8();
                match b {
                    b'[' => {
                        self.csi_private = None;
                        self.csi_params.clear();
                        self.csi_cur = None;
                        self.csi_sub.clear();
                        self.parser_state = ParserState::CsiEntry;
                    }
                    b']' => {
                        self.str_len = 0;
                        self.parser_state = ParserState::OscString;
                    }
                    b'P' | b'X' | b'^' | b'_' => {
                        self.str_len = 0;
                        self.parser_state = ParserState::DcsString;
                    }
                    b'(' | b')' | b'*' | b'+' | b'#' | b' ' => {
                        self.parser_state = ParserState::EscapeIntermediate(b);
                    }
                    b'7' => {
                        self.save_cursor();
                        self.parser_state = ParserState::Ground;
                    }
                    b'8' => {
                        self.restore_cursor();
                        self.parser_state = ParserState::Ground;
                    }
                    b'D' => {
                        self.line_feed();
                        self.parser_state = ParserState::Ground;
                    }
                    b'E' => {
                        self.carriage_return();
                        self.line_feed();
                        self.parser_state = ParserState::Ground;
                    }
                    b'M' => {
                        self.reverse_index();
                        self.parser_state = ParserState::Ground;
                    }
                    b'c' => {
                        let (c, r) = (self.cols as u16, self.rows as u16);
                        *self = Self::new(c, r);
                    }
                    _ => {
                        self.parser_state = ParserState::Ground;
                    }
                }
            }
            ParserState::EscapeIntermediate(_) => {
                if (0x20..=0x2f).contains(&b) {
                    // continue collecting intermediates
                } else {
                    self.parser_state = ParserState::Ground;
                }
            }
            ParserState::CsiEntry | ParserState::CsiParam => {
                if self.parser_state == ParserState::CsiEntry && matches!(b, b'<' | b'=' | b'>' | b'?') {
                    self.csi_private = Some(b);
                    self.parser_state = ParserState::CsiParam;
                } else if b.is_ascii_digit() {
                    self.parser_state = ParserState::CsiParam;
                    let digit = (b - b'0') as u16;
                    let next = self
                        .csi_cur
                        .unwrap_or(0)
                        .saturating_mul(10)
                        .saturating_add(digit);
                    self.csi_cur = Some(next);
                } else if b == b':' {
                    self.parser_state = ParserState::CsiParam;
                    if self.csi_sub.len() < 8 {
                        self.csi_sub.push(self.csi_cur.unwrap_or(0));
                    }
                    self.csi_cur = None;
                } else if b == b';' {
                    self.parser_state = ParserState::CsiParam;
                    self.push_csi_param();
                } else if (0x20..=0x2f).contains(&b) {
                    self.parser_state = ParserState::CsiParam;
                } else if (0x40..=0x7e).contains(&b) {
                    self.push_csi_param();
                    self.dispatch_csi(b);
                    self.parser_state = ParserState::Ground;
                } else {
                    self.parser_state = ParserState::Ground;
                }
            }
            ParserState::OscString
            | ParserState::OscEsc
            | ParserState::DcsString
            | ParserState::DcsEsc => {}
        }
    }

    fn push_csi_param(&mut self) {
        if self.csi_params.len() >= MAX_CSI_PARAMS {
            self.csi_cur = None;
            self.csi_sub.clear();
            return;
        }
        let mut entry = Vec::with_capacity(self.csi_sub.len() + 1);
        entry.extend_from_slice(&self.csi_sub);
        entry.push(self.csi_cur.unwrap_or(0));
        self.csi_params.push(entry);
        self.csi_cur = None;
        self.csi_sub.clear();
    }

    fn param_or(&self, idx: usize, default: usize) -> usize {
        self.csi_params
            .get(idx)
            .and_then(|v| v.first().copied())
            .filter(|&v| v > 0)
            .map(|v| v as usize)
            .unwrap_or(default)
    }

    fn param_raw(&self, idx: usize) -> usize {
        self.csi_params
            .get(idx)
            .and_then(|v| v.first().copied())
            .unwrap_or(0) as usize
    }

    fn reset_utf8(&mut self) {
        self.utf8_len = 0;
        self.utf8_expected = 0;
    }

    fn feed_utf8(&mut self, b: u8) {
        if self.utf8_expected == 0 {
            if (b & 0b1110_0000) == 0b1100_0000 {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 2;
            } else if (b & 0b1111_0000) == 0b1110_0000 {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 3;
            } else if (b & 0b1111_1000) == 0b1111_0000 {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 4;
            } else {
                self.put_char('\u{FFFD}');
            }
            return;
        }

        if (b & 0b1100_0000) != 0b1000_0000 {
            self.reset_utf8();
            self.put_char('\u{FFFD}');
            self.process_byte(b);
            return;
        }

        let idx = self.utf8_len as usize;
        if idx < 4 {
            self.utf8_buf[idx] = b;
            self.utf8_len += 1;
        }
        if self.utf8_len == self.utf8_expected {
            let len = self.utf8_len as usize;
            let s = std::str::from_utf8(&self.utf8_buf[..len]);
            let ch = s.ok().and_then(|v| v.chars().next()).unwrap_or('\u{FFFD}');
            self.reset_utf8();
            self.put_char(ch);
        }
    }

    fn put_char(&mut self, ch: char) {
        let width = char_display_width(ch);
        if width == 0 {
            return;
        }
        let w = width as usize;
        if w == 2 && self.cols == 1 {
            return;
        }
        if self.pending_wrap {
            if self.auto_wrap {
                self.col = 0;
                self.line_feed();
            } else {
                self.col = self.cols.saturating_sub(w);
            }
            self.pending_wrap = false;
        }
        if w == 2 && self.col + 1 >= self.cols {
            if self.auto_wrap {
                let r = self.row;
                let col = self.col;
                let attrs = self.attrs;
                self.clear_wide_at(r, col);
                self.active_grid_mut()[r][col] = Cell::blank(attrs);
                self.col = 0;
                self.line_feed();
            } else {
                return;
            }
        }

        let r = self.row;
        let c = self.col;
        let cols = self.cols;
        let attrs = self.attrs;
        self.clear_wide_at(r, c);
        if w == 2 && c + 1 < cols {
            self.clear_wide_at(r, c + 1);
        }

        let grid = self.active_grid_mut();
        grid[r][c] = Cell {
            ch,
            width: w as u8,
            attrs,
        };
        if w == 2 && c + 1 < cols {
            grid[r][c + 1] = Cell {
                ch: ' ',
                width: 0,
                attrs,
            };
        }

        if c + w >= cols {
            self.col = cols.saturating_sub(w);
            self.pending_wrap = self.auto_wrap;
        } else {
            self.col = c + w;
            self.pending_wrap = false;
        }
    }

    fn clear_wide_at(&mut self, r: usize, c: usize) {
        let cols = self.cols;
        let attrs = self.attrs;
        let grid = self.active_grid_mut();
        if r >= grid.len() || c >= cols {
            return;
        }
        let cell = grid[r][c];
        if cell.width == 2 && c + 1 < cols && grid[r][c + 1].width == 0 {
            grid[r][c + 1] = Cell::blank(attrs);
        } else if cell.width == 0 && c > 0 && grid[r][c - 1].width == 2 {
            grid[r][c - 1] = Cell::blank(attrs);
        }
    }

    fn carriage_return(&mut self) {
        self.col = 0;
        self.pending_wrap = false;
    }

    fn backspace(&mut self) {
        self.pending_wrap = false;
        if self.col > 0 {
            self.col -= 1;
        }
    }

    fn tab(&mut self) {
        self.pending_wrap = false;
        let next = ((self.col / 8) + 1) * 8;
        self.col = next.min(self.cols - 1);
    }

    fn line_feed(&mut self) {
        self.pending_wrap = false;
        if self.row == self.scroll_bottom {
            self.scroll_up(1);
        } else if self.row + 1 < self.rows {
            self.row += 1;
        }
    }

    fn reverse_index(&mut self) {
        self.pending_wrap = false;
        if self.row == self.scroll_top {
            self.scroll_down(1);
        } else if self.row > 0 {
            self.row -= 1;
        }
    }

    fn scroll_up(&mut self, count: usize) {
        let top = self.scroll_top.min(self.rows - 1);
        let bottom = self.scroll_bottom.min(self.rows - 1);
        if top > bottom {
            return;
        }
        let region_len = bottom - top + 1;
        let n = count.min(region_len);
        let blank_row = vec![Cell::blank(self.attrs); self.cols];
        for _ in 0..n {
            if !self.using_alt && top == 0 && bottom == self.rows - 1 {
                let popped = self.primary.remove(top);
                self.scrollback.push_back(popped);
                while self.scrollback.len() > MAX_SCROLLBACK_LINES {
                    self.scrollback.pop_front();
                }
                self.primary.insert(bottom, blank_row.clone());
            } else {
                let grid = self.active_grid_mut();
                grid.remove(top);
                grid.insert(bottom, blank_row.clone());
            }
        }
    }

    fn scroll_down(&mut self, count: usize) {
        let top = self.scroll_top.min(self.rows - 1);
        let bottom = self.scroll_bottom.min(self.rows - 1);
        if top > bottom {
            return;
        }
        let region_len = bottom - top + 1;
        let n = count.min(region_len);
        let blank_row = vec![Cell::blank(self.attrs); self.cols];
        let grid = self.active_grid_mut();
        for _ in 0..n {
            grid.remove(bottom);
            grid.insert(top, blank_row.clone());
        }
    }

    fn save_cursor(&mut self) {
        let saved = SavedCursor {
            row: self.row,
            col: self.col,
            attrs: self.attrs,
            pending_wrap: self.pending_wrap,
            origin_mode: self.origin_mode,
            auto_wrap: self.auto_wrap,
        };
        if self.using_alt {
            self.saved_alt = saved;
        } else {
            self.saved_primary = saved;
        }
    }

    fn restore_cursor(&mut self) {
        let saved = if self.using_alt {
            self.saved_alt
        } else {
            self.saved_primary
        };
        self.row = saved.row.min(self.rows - 1);
        self.col = saved.col.min(self.cols - 1);
        self.attrs = saved.attrs;
        self.pending_wrap = saved.pending_wrap;
        self.origin_mode = saved.origin_mode;
        self.auto_wrap = saved.auto_wrap;
    }

    fn move_cursor_clamped(&mut self, row: usize, col: usize) {
        self.pending_wrap = false;
        let (min_r, max_r) = if self.origin_mode {
            (self.scroll_top, self.scroll_bottom)
        } else {
            (0, self.rows - 1)
        };
        self.row = row.clamp(min_r, max_r);
        self.col = col.min(self.cols - 1);
    }

    fn dispatch_csi(&mut self, final_byte: u8) {
        if self.csi_private == Some(b'?') {
            match final_byte {
                b'h' => self.set_dec_modes(true),
                b'l' => self.set_dec_modes(false),
                _ => {}
            }
            return;
        }
        if self.csi_private.is_some() {
            return;
        }

        match final_byte {
            b'A' => {
                let n = self.param_or(0, 1);
                let top = if self.row >= self.scroll_top {
                    self.scroll_top
                } else {
                    0
                };
                self.row = self.row.saturating_sub(n).max(top);
                self.pending_wrap = false;
            }
            b'B' => {
                let n = self.param_or(0, 1);
                let bottom = if self.row <= self.scroll_bottom {
                    self.scroll_bottom
                } else {
                    self.rows - 1
                };
                self.row = self.row.saturating_add(n).min(bottom);
                self.pending_wrap = false;
            }
            b'C' => {
                let n = self.param_or(0, 1);
                self.col = self.col.saturating_add(n).min(self.cols - 1);
                self.pending_wrap = false;
            }
            b'D' => {
                let n = self.param_or(0, 1);
                self.col = self.col.saturating_sub(n);
                self.pending_wrap = false;
            }
            b'E' => {
                let n = self.param_or(0, 1);
                self.row = self.row.saturating_add(n).min(self.rows - 1);
                self.col = 0;
                self.pending_wrap = false;
            }
            b'F' => {
                let n = self.param_or(0, 1);
                self.row = self.row.saturating_sub(n);
                self.col = 0;
                self.pending_wrap = false;
            }
            b'G' | b'`' => {
                let col = self.param_or(0, 1).saturating_sub(1);
                self.col = col.min(self.cols - 1);
                self.pending_wrap = false;
            }
            b'H' | b'f' => {
                let r_offset = if self.origin_mode {
                    self.scroll_top
                } else {
                    0
                };
                let r = r_offset.saturating_add(self.param_or(0, 1).saturating_sub(1));
                let c = self.param_or(1, 1).saturating_sub(1);
                self.move_cursor_clamped(r, c);
            }
            b'd' => {
                let r_offset = if self.origin_mode {
                    self.scroll_top
                } else {
                    0
                };
                let r = r_offset.saturating_add(self.param_or(0, 1).saturating_sub(1));
                self.move_cursor_clamped(r, self.col);
            }
            b'J' => {
                let mode = self.param_raw(0);
                let blank = Cell::blank(self.attrs);
                let cur_r = self.row;
                let cur_c = self.col;
                let rows = self.rows;
                let cols = self.cols;
                match mode {
                    0 => {
                        let grid = self.active_grid_mut();
                        for c in cur_c..cols {
                            grid[cur_r][c] = blank;
                        }
                        for r in (cur_r + 1)..rows {
                            grid[r].fill(blank);
                        }
                    }
                    1 => {
                        let grid = self.active_grid_mut();
                        for r in 0..cur_r {
                            grid[r].fill(blank);
                        }
                        for c in 0..=cur_c.min(cols - 1) {
                            grid[cur_r][c] = blank;
                        }
                    }
                    2 => {
                        let grid = self.active_grid_mut();
                        for row_cells in grid.iter_mut() {
                            row_cells.fill(blank);
                        }
                    }
                    3 => {
                        if !self.using_alt {
                            self.scrollback.clear();
                        }
                        let grid = self.active_grid_mut();
                        for row_cells in grid.iter_mut() {
                            row_cells.fill(blank);
                        }
                    }
                    _ => {}
                }
            }
            b'K' => {
                let mode = self.param_raw(0);
                let blank = Cell::blank(self.attrs);
                let r = self.row;
                let c = self.col;
                let cols = self.cols;
                match mode {
                    0 => {
                        self.clear_wide_at(r, c);
                        let grid = self.active_grid_mut();
                        for col in c..cols {
                            grid[r][col] = blank;
                        }
                    }
                    1 => {
                        self.clear_wide_at(r, c);
                        let grid = self.active_grid_mut();
                        for col in 0..=c.min(cols - 1) {
                            grid[r][col] = blank;
                        }
                    }
                    2 => {
                        self.active_grid_mut()[r].fill(blank);
                    }
                    _ => {}
                }
            }
            b'X' => {
                let n = self.param_or(0, 1);
                let blank = Cell::blank(self.attrs);
                let r = self.row;
                let start = self.col;
                let end = (start + n).min(self.cols);
                let grid = self.active_grid_mut();
                for col in start..end {
                    grid[r][col] = blank;
                }
            }
            b'L' => {
                if self.row >= self.scroll_top && self.row <= self.scroll_bottom {
                    let n = self.param_or(0, 1).min(self.scroll_bottom - self.row + 1);
                    let blank_row = vec![Cell::blank(self.attrs); self.cols];
                    let row = self.row;
                    let bottom = self.scroll_bottom;
                    let grid = self.active_grid_mut();
                    for _ in 0..n {
                        grid.remove(bottom);
                        grid.insert(row, blank_row.clone());
                    }
                }
            }
            b'M' => {
                if self.row >= self.scroll_top && self.row <= self.scroll_bottom {
                    let n = self.param_or(0, 1).min(self.scroll_bottom - self.row + 1);
                    let blank_row = vec![Cell::blank(self.attrs); self.cols];
                    let row = self.row;
                    let bottom = self.scroll_bottom;
                    let grid = self.active_grid_mut();
                    for _ in 0..n {
                        grid.remove(row);
                        grid.insert(bottom, blank_row.clone());
                    }
                }
            }
            b'@' => {
                let n = self.param_or(0, 1).min(self.cols - self.col);
                let blank = Cell::blank(self.attrs);
                let r = self.row;
                let c = self.col;
                let cols = self.cols;
                let grid = self.active_grid_mut();
                for _ in 0..n {
                    grid[r].pop();
                    grid[r].insert(c, blank);
                }
                grid[r].truncate(cols);
            }
            b'P' => {
                let n = self.param_or(0, 1).min(self.cols - self.col);
                let blank = Cell::blank(self.attrs);
                let r = self.row;
                let c = self.col;
                let grid = self.active_grid_mut();
                for _ in 0..n {
                    if c < grid[r].len() {
                        grid[r].remove(c);
                        grid[r].push(blank);
                    }
                }
            }
            b'S' => {
                let n = self.param_or(0, 1);
                self.scroll_up(n);
            }
            b'T' => {
                let n = self.param_or(0, 1);
                self.scroll_down(n);
            }
            b'r' => {
                let top = self.param_or(0, 1).saturating_sub(1);
                let bottom = self.param_or(1, self.rows).saturating_sub(1);
                if top < bottom && bottom < self.rows {
                    self.scroll_top = top;
                    self.scroll_bottom = bottom;
                } else {
                    self.scroll_top = 0;
                    self.scroll_bottom = self.rows - 1;
                }
                self.move_cursor_clamped(if self.origin_mode { self.scroll_top } else { 0 }, 0);
            }
            b's' => self.save_cursor(),
            b'u' => self.restore_cursor(),
            b'm' => self.apply_sgr(),
            _ => {}
        }
    }

    fn set_dec_modes(&mut self, enable: bool) {
        let params: Vec<u16> = self
            .csi_params
            .iter()
            .filter_map(|v| v.first().copied())
            .collect();
        for p in params {
            match p {
                1 => self.app_cursor_keys = enable,
                6 => {
                    self.origin_mode = enable;
                    self.move_cursor_clamped(if enable { self.scroll_top } else { 0 }, 0);
                }
                7 => self.auto_wrap = enable,
                25 => self.cursor_visible = enable,
                47 | 1047 => {
                    if enable && !self.using_alt {
                        self.using_alt = true;
                        let blank = Cell::default();
                        for row in &mut self.alternate {
                            row.fill(blank);
                        }
                    } else if !enable && self.using_alt {
                        self.using_alt = false;
                    }
                }
                1048 => {
                    if enable {
                        self.save_cursor();
                    } else {
                        self.restore_cursor();
                    }
                }
                1049 => {
                    if enable && !self.using_alt {
                        self.save_cursor();
                        self.using_alt = true;
                        let blank = Cell::default();
                        for row in &mut self.alternate {
                            row.fill(blank);
                        }
                        self.row = 0;
                        self.col = 0;
                        self.pending_wrap = false;
                        self.scroll_top = 0;
                        self.scroll_bottom = self.rows - 1;
                    } else if !enable && self.using_alt {
                        self.using_alt = false;
                        self.scroll_top = 0;
                        self.scroll_bottom = self.rows - 1;
                        self.restore_cursor();
                    }
                }
                1000 => self.mouse_x10 = enable,
                1002 => self.mouse_btn = enable,
                1003 => self.mouse_any = enable,
                1006 => self.mouse_sgr = enable,
                2004 => self.bracketed_paste = enable,
                _ => {}
            }
        }
    }

    fn apply_sgr(&mut self) {
        if self.csi_params.is_empty() {
            self.attrs = CellAttrs::default();
            return;
        }
        let mut i = 0;
        while i < self.csi_params.len() {
            let group = &self.csi_params[i];
            let code = group.first().copied().unwrap_or(0);
            if group.len() >= 3 && (code == 38 || code == 48) {
                if let Some((color, _)) = parse_extended_color_sub(group) {
                    if code == 38 {
                        self.attrs.fg = color;
                    } else {
                        self.attrs.bg = color;
                    }
                }
                i += 1;
                continue;
            }
            match code {
                0 => self.attrs = CellAttrs::default(),
                1 => self.attrs.bold = true,
                2 => self.attrs.dim = true,
                3 => self.attrs.italic = true,
                4 => self.attrs.underline = true,
                7 => self.attrs.inverse = true,
                9 => self.attrs.strikethrough = true,
                22 => {
                    self.attrs.bold = false;
                    self.attrs.dim = false;
                }
                23 => self.attrs.italic = false,
                24 => self.attrs.underline = false,
                27 => self.attrs.inverse = false,
                29 => self.attrs.strikethrough = false,
                30..=37 => self.attrs.fg = Color::Indexed((code - 30) as u8),
                39 => self.attrs.fg = Color::Default,
                40..=47 => self.attrs.bg = Color::Indexed((code - 40) as u8),
                49 => self.attrs.bg = Color::Default,
                90..=97 => self.attrs.fg = Color::Indexed((code - 90 + 8) as u8),
                100..=107 => self.attrs.bg = Color::Indexed((code - 100 + 8) as u8),
                38 | 48 => {
                    if let Some((color, consumed)) = parse_extended_color_params(&self.csi_params[i..]) {
                        if code == 38 {
                            self.attrs.fg = color;
                        } else {
                            self.attrs.bg = color;
                        }
                        i += consumed;
                        continue;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }

    pub fn serialize_restore_ansi(&self) -> Vec<u8> {
        self.serialize_restore_ansi_bounded(DEFAULT_MAX_SNAPSHOT_BYTES)
    }

    pub fn serialize_restore_ansi_bounded(&self, max_bytes: usize) -> Vec<u8> {
        if max_bytes == 0 {
            return Vec::new();
        }
        let suffix = self.build_restore_modes_and_cursor_suffix();
        let tiers: [(bool, bool, bool); 4] = [
            (true, false, true),
            (false, false, true),
            (false, true, true),
            (false, true, false),
        ];

        for (primary_styles, rgb_to_indexed, alt_styles) in tiers {
            let body = self.build_visible_body(primary_styles, rgb_to_indexed, alt_styles);
            if body.len().saturating_add(suffix.len()) <= max_bytes {
                let mut scroll_budget = max_bytes - body.len() - suffix.len();
                let mut sb_lines: Vec<String> = Vec::new();
                for line in self.scrollback.iter().rev() {
                    let mut line_attrs = CellAttrs::default();
                    let mut rendered = String::new();
                    serialize_line_with_mode(
                        line,
                        &mut line_attrs,
                        &mut rendered,
                        primary_styles,
                        rgb_to_indexed,
                    );
                    push_sgr_reset_if_needed(&mut line_attrs, &mut rendered);
                    rendered.push_str("\r\n");
                    if rendered.len() <= scroll_budget {
                        scroll_budget -= rendered.len();
                        sb_lines.push(rendered);
                    } else {
                        break;
                    }
                }
                let mut out = String::with_capacity(
                    sb_lines.iter().map(|s| s.len()).sum::<usize>() + body.len() + suffix.len(),
                );
                for s in sb_lines.into_iter().rev() {
                    out.push_str(&s);
                }
                out.push_str(&body);
                out.push_str(&suffix);
                debug_assert!(out.len() <= max_bytes);
                return out.into_bytes();
            }
        }

        // Last-resort floor: if even plain text exceeds an artificially tiny max_bytes, keep suffix + trailing visible slice.
        let plain_body = self.build_visible_body(false, true, false);
        let mut combined = String::with_capacity(plain_body.len() + suffix.len());
        if suffix.len() >= max_bytes {
            let start = suffix.floor_char_boundary(suffix.len() - max_bytes);
            return suffix[start..].as_bytes().to_vec();
        }
        let keep_body = max_bytes - suffix.len();
        if plain_body.len() > keep_body {
            let skip = plain_body.ceil_char_boundary(plain_body.len() - keep_body);
            combined.push_str(&plain_body[skip..]);
        } else {
            combined.push_str(&plain_body);
        }
        combined.push_str(&suffix);
        combined.into_bytes()
    }

    fn build_visible_body(
        &self,
        primary_styles: bool,
        rgb_to_indexed: bool,
        alt_styles: bool,
    ) -> String {
        let mut out = String::new();
        let mut cur_attrs = CellAttrs::default();

        let primary_limit = if !self.scrollback.is_empty() || self.using_alt {
            self.rows
        } else {
            let last_nonempty = self
                .primary
                .iter()
                .rposition(|row| row.iter().any(|c| !c.is_plain_blank()))
                .unwrap_or(0);
            (last_nonempty + 1).max(self.row + 1).min(self.rows)
        };
        for (idx, line) in self.primary[..primary_limit].iter().enumerate() {
            if idx > 0 {
                push_sgr_reset_if_needed(&mut cur_attrs, &mut out);
                out.push_str("\r\n");
            }
            serialize_line_with_mode(
                line,
                &mut cur_attrs,
                &mut out,
                primary_styles,
                rgb_to_indexed,
            );
        }

        if self.using_alt {
            // Restore saved_primary cursor & SGR/mode state right before ?1049h (DECSC + switch alt),
            // so exiting alternate screen (?1049l) returns to the exact pre-TUI primary cursor & attrs.
            apply_sgr_diff(&mut cur_attrs, self.saved_primary.attrs, &mut out);
            if !self.saved_primary.auto_wrap {
                out.push_str("\x1b[?7l");
            }
            if self.saved_primary.origin_mode {
                out.push_str("\x1b[?6h");
            }
            let sp_row = self.saved_primary.row.min(self.rows.saturating_sub(1)) + 1;
            let sp_col = self.saved_primary.col.min(self.cols.saturating_sub(1)) + 1;
            out.push_str(&format!("\x1b[{sp_row};{sp_col}H"));
            out.push_str("\x1b[?1049h\x1b[2J\x1b[H");
            push_sgr_reset_if_needed(&mut cur_attrs, &mut out);
            if !self.saved_primary.auto_wrap {
                out.push_str("\x1b[?7h");
            }
            if self.saved_primary.origin_mode {
                out.push_str("\x1b[?6l");
            }
            for (idx, line) in self.alternate.iter().enumerate() {
                if idx > 0 {
                    push_sgr_reset_if_needed(&mut cur_attrs, &mut out);
                    out.push_str("\r\n");
                }
                serialize_line_with_mode(
                    line,
                    &mut cur_attrs,
                    &mut out,
                    alt_styles,
                    rgb_to_indexed,
                );
            }
        }

        push_sgr_reset_if_needed(&mut cur_attrs, &mut out);
        out
    }

    fn build_restore_modes_and_cursor_suffix(&self) -> String {
        let mut out = String::new();
        if self.scroll_top != 0 || self.scroll_bottom != self.rows - 1 {
            out.push_str(&format!(
                "\x1b[{};{}r",
                self.scroll_top + 1,
                self.scroll_bottom + 1
            ));
        }

        if self.app_cursor_keys {
            out.push_str("\x1b[?1h");
        }
        if self.origin_mode {
            out.push_str("\x1b[?6h");
        }
        if !self.auto_wrap {
            out.push_str("\x1b[?7l");
        }
        if !self.cursor_visible {
            out.push_str("\x1b[?25l");
        }
        if self.mouse_x10 {
            out.push_str("\x1b[?1000h");
        }
        if self.mouse_btn {
            out.push_str("\x1b[?1002h");
        }
        if self.mouse_any {
            out.push_str("\x1b[?1003h");
        }
        if self.mouse_sgr {
            out.push_str("\x1b[?1006h");
        }
        if self.bracketed_paste {
            out.push_str("\x1b[?2004h");
        }

        let mut cur_attrs = CellAttrs::default();
        apply_sgr_diff(&mut cur_attrs, self.attrs, &mut out);
        let target_row = if self.origin_mode {
            self.row.saturating_sub(self.scroll_top)
        } else {
            self.row
        };
        out.push_str(&format!("\x1b[{};{}H", target_row + 1, self.col + 1));
        out
    }

    #[cfg(test)]
    pub fn visible_line_text(&self, row: usize) -> String {
        let grid = self.active_grid();
        let Some(cells) = grid.get(row) else {
            return String::new();
        };
        let end = cells
            .iter()
            .rposition(|c| c.width != 0 && (c.ch != ' ' || c.attrs.has_visible_blank_style()))
            .map(|i| i + 1)
            .unwrap_or(0);
        cells[..end]
            .iter()
            .filter(|c| c.width != 0)
            .map(|c| c.ch)
            .collect()
    }

    #[cfg(test)]
    pub fn is_alternate_screen(&self) -> bool {
        self.using_alt
    }

    #[cfg(test)]
    pub fn cursor_position(&self) -> (usize, usize) {
        (self.row, self.col)
    }
}

fn resize_grid(grid: &mut Vec<Vec<Cell>>, new_c: usize, new_r: usize) {
    for row in grid.iter_mut() {
        row.resize(new_c, Cell::default());
        if new_c > 0 && row[new_c - 1].width == 2 {
            row[new_c - 1] = Cell::default();
        }
    }
    while grid.len() < new_r {
        grid.push(vec![Cell::default(); new_c]);
    }
    if grid.len() > new_r {
        let excess = grid.len() - new_r;
        grid.drain(..excess);
    }
}

fn parse_extended_color_sub(group: &[u16]) -> Option<(Color, usize)> {
    match group.get(1).copied() {
        Some(5) => group
            .get(2)
            .map(|&n| (Color::Indexed((n.min(255)) as u8), 1)),
        Some(2) => {
            // Supports both 38:2:R:G:B and 38:2:CS:R:G:B
            if group.len() >= 6 {
                Some((
                    Color::Rgb(
                        group[3].min(255) as u8,
                        group[4].min(255) as u8,
                        group[5].min(255) as u8,
                    ),
                    1,
                ))
            } else if group.len() >= 5 {
                Some((
                    Color::Rgb(
                        group[2].min(255) as u8,
                        group[3].min(255) as u8,
                        group[4].min(255) as u8,
                    ),
                    1,
                ))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn parse_extended_color_params(slice: &[Vec<u16>]) -> Option<(Color, usize)> {
    let mode = slice.get(1)?.first().copied()?;
    match mode {
        5 => {
            let idx = slice.get(2)?.first().copied()?.min(255) as u8;
            Some((Color::Indexed(idx), 3))
        }
        2 => {
            let r = slice.get(2)?.first().copied()?.min(255) as u8;
            let g = slice.get(3)?.first().copied()?.min(255) as u8;
            let b = slice.get(4)?.first().copied()?.min(255) as u8;
            Some((Color::Rgb(r, g, b), 5))
        }
        _ => None,
    }
}

fn serialize_line_with_mode(
    line: &[Cell],
    cur_attrs: &mut CellAttrs,
    out: &mut String,
    with_styles: bool,
    rgb_to_indexed: bool,
) {
    let end = line
        .iter()
        .rposition(|c| {
            c.width != 0 && (c.ch != ' ' || (with_styles && c.attrs.has_visible_blank_style()))
        })
        .map(|idx| {
            if line[idx].width == 2 && idx + 1 < line.len() && line[idx + 1].width == 0 {
                idx + 1
            } else {
                idx
            }
        })
        .map(|last| last + 1)
        .unwrap_or(0);
    for cell in &line[..end] {
        if cell.width == 0 {
            continue;
        }
        if with_styles {
            let mut target = cell.attrs;
            if rgb_to_indexed {
                target.fg = degrade_rgb_color(target.fg);
                target.bg = degrade_rgb_color(target.bg);
            }
            apply_sgr_diff(cur_attrs, target, out);
        }
        out.push(cell.ch);
    }
}

fn degrade_rgb_color(c: Color) -> Color {
    match c {
        Color::Rgb(r, g, b) => {
            let idx = 16
                + 36 * ((r as u16 * 5 / 255) as u8)
                + 6 * ((g as u16 * 5 / 255) as u8)
                + ((b as u16 * 5 / 255) as u8);
            Color::Indexed(idx)
        }
        other => other,
    }
}

fn push_sgr_reset_if_needed(cur: &mut CellAttrs, out: &mut String) {
    if *cur != CellAttrs::default() {
        out.push_str("\x1b[0m");
        *cur = CellAttrs::default();
    }
}

fn apply_sgr_diff(cur: &mut CellAttrs, target: CellAttrs, out: &mut String) {
    if *cur == target {
        return;
    }
    if target == CellAttrs::default() {
        out.push_str("\x1b[0m");
        *cur = target;
        return;
    }
    // Reset cleanly when turning off boolean flags so terminal state stays exact.
    if (cur.bold && !target.bold)
        || (cur.dim && !target.dim)
        || (cur.italic && !target.italic)
        || (cur.underline && !target.underline)
        || (cur.inverse && !target.inverse)
        || (cur.strikethrough && !target.strikethrough)
    {
        out.push_str("\x1b[0m");
        *cur = CellAttrs::default();
    }

    let mut codes: Vec<String> = Vec::new();
    if target.bold && !cur.bold {
        codes.push("1".to_string());
    }
    if target.dim && !cur.dim {
        codes.push("2".to_string());
    }
    if target.italic && !cur.italic {
        codes.push("3".to_string());
    }
    if target.underline && !cur.underline {
        codes.push("4".to_string());
    }
    if target.inverse && !cur.inverse {
        codes.push("7".to_string());
    }
    if target.strikethrough && !cur.strikethrough {
        codes.push("9".to_string());
    }
    if cur.fg != target.fg {
        push_color_codes(target.fg, true, &mut codes);
    }
    if cur.bg != target.bg {
        push_color_codes(target.bg, false, &mut codes);
    }
    if !codes.is_empty() {
        out.push_str("\x1b[");
        out.push_str(&codes.join(";"));
        out.push('m');
    }
    *cur = target;
}

fn push_color_codes(color: Color, is_fg: bool, codes: &mut Vec<String>) {
    match color {
        Color::Default => codes.push(if is_fg { "39" } else { "49" }.to_string()),
        Color::Indexed(n) if n < 8 => {
            codes.push(format!("{}", (if is_fg { 30 } else { 40 }) + n as u16))
        }
        Color::Indexed(n) if n < 16 => {
            codes.push(format!("{}", (if is_fg { 90 } else { 100 }) + (n - 8) as u16))
        }
        Color::Indexed(n) => {
            codes.push(if is_fg { "38" } else { "48" }.to_string());
            codes.push("5".to_string());
            codes.push(n.to_string());
        }
        Color::Rgb(r, g, b) => {
            codes.push(if is_fg { "38" } else { "48" }.to_string());
            codes.push("2".to_string());
            codes.push(r.to_string());
            codes.push(g.to_string());
            codes.push(b.to_string());
        }
    }
}

fn char_display_width(c: char) -> u8 {
    let cp = c as u32;
    if cp < 0x20 || cp == 0x7f {
        return 0;
    }
    // Combining marks / zero-width joiners
    if matches!(
        cp,
        0x0300..=0x036F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x200B..=0x200F
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
    ) {
        return 0;
    }
    if matches!(
        cp,
        0x1100..=0x115F
            | 0x2329..=0x232A
            | 0x2E80..=0x303E
            | 0x3040..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1FAFF
            | 0x20000..=0x3FFFD
    ) {
        2
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_handles_high_output_scroll_and_progress_overwrites_bounded() {
        let mut s = TerminalScreen::new(40, 10);
        for i in 0..500 {
            s.process(format!("line-{i}\r\n").as_bytes());
        }
        s.process(b"progress 10%\rprogress 100%\x1b[K");
        assert!(s.scrollback.len() <= MAX_SCROLLBACK_LINES);

        let restored = s.serialize_restore_ansi();
        let mut s2 = TerminalScreen::new(40, 10);
        s2.process(&restored);
        assert_eq!(s2.visible_line_text(9), "progress 100%");
        assert_eq!(s2.visible_line_text(8), "line-499");
        assert_eq!(s2.cursor_position(), s.cursor_position());
    }

    #[test]
    fn screen_restores_alternate_tui_colors_cursor_and_exit() {
        let mut s = TerminalScreen::new(60, 12);
        s.process(b"primary-before\r\n\x1b[33;1m$ \x1b[4;10H");
        // Cursor sits at (3, 9) with bold yellow attrs when entering alt screen (?1049h)
        s.process(b"\x1b[?1049h\x1b[?25l\x1b[2J");
        for i in 0..100 {
            s.process(format!("\x1b[1;1H\x1b[32;1mTOP BAR iter={i}\x1b[K").as_bytes());
            s.process(format!("\x1b[6;10H\x1b[38;2;255;128;0mITEM {i}\x1b[0m").as_bytes());
        }
        s.process(b"\x1b[6;15H");

        let restored = s.serialize_restore_ansi();
        let mut s2 = TerminalScreen::new(60, 12);
        s2.process(&restored);
        assert!(s2.is_alternate_screen());
        assert_eq!(s2.visible_line_text(0), "TOP BAR iter=99");
        assert_eq!(s2.visible_line_text(5), "         ITEM 99");
        assert_eq!(s2.cursor_position(), (5, 14));
        assert!(!s2.cursor_visible);

        // Exiting alternate screen in BOTH original and restored terminals must yield identical primary cursor, attrs & text
        s.process(b"\x1b[?1049l");
        s2.process(b"\x1b[?1049l");
        assert!(!s2.is_alternate_screen());
        assert_eq!(s2.cursor_position(), s.cursor_position());
        assert_eq!(s2.cursor_position(), (3, 9));
        assert_eq!(s2.attrs, s.attrs);
        assert_eq!(s2.visible_line_text(0), "primary-before");
        assert_eq!(s2.visible_line_text(1), "$");

        // Subsequent primary-screen typing writes at exact same saved position on both
        s.process(b"ls");
        s2.process(b"ls");
        assert_eq!(s2.visible_line_text(3), s.visible_line_text(3));
        assert_eq!(s2.cursor_position(), s.cursor_position());
    }

    #[test]
    fn screen_bounds_max_500x200_adversarial_snapshot_within_protocol_cap() {
        let mut s = TerminalScreen::new(500, 200);
        for sb in 0..200 {
            s.process(format!("scrollback-row-{sb}\r\n").as_bytes());
        }
        s.process(b"\x1b[?1049h");
        for row in 0..200 {
            s.process(format!("\x1b[{};1H", row + 1).as_bytes());
            let mut line = String::new();
            for col in 0..500 {
                // Adversarial unique truecolor SGR on every cell (~35 bytes * 100k cells = ~3.5 MiB naive)
                line.push_str(&format!(
                    "\x1b[38;2;{};{};{}mX",
                    (row + col) % 256,
                    (row * 3) % 256,
                    (col * 7) % 256
                ));
            }
            s.process(line.as_bytes());
        }
        s.process(b"\x1b[120;250H");

        let restored = s.serialize_restore_ansi();
        assert!(
            restored.len() <= DEFAULT_MAX_SNAPSHOT_BYTES,
            "snapshot exceeded protocol cap: {} > {}",
            restored.len(),
            DEFAULT_MAX_SNAPSHOT_BYTES
        );
        let mut s2 = TerminalScreen::new(500, 200);
        s2.process(&restored);
        assert!(s2.is_alternate_screen());
        assert_eq!(s2.cursor_position(), (119, 249));
        assert_eq!(s2.visible_line_text(0).len(), 500);
        assert_eq!(s2.visible_line_text(199).len(), 500);
    }

    #[test]
    fn screen_handles_split_utf8_and_cjk_wide_chars() {
        let mut s = TerminalScreen::new(20, 4);
        let bytes = "你好世界!".as_bytes();
        // Split right in the middle of multi-byte UTF-8 sequence
        s.process(&bytes[..4]);
        s.process(&bytes[4..]);
        assert_eq!(s.visible_line_text(0), "你好世界!");
        assert_eq!(s.cursor_position(), (0, 9));

        let restored = s.serialize_restore_ansi();
        let mut s2 = TerminalScreen::new(20, 4);
        s2.process(&restored);
        assert_eq!(s2.visible_line_text(0), "你好世界!");
        assert_eq!(s2.cursor_position(), (0, 9));
    }
}
