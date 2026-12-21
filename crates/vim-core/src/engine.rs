//! Pure Rust port of jsbarevi's `src/engine/engine.js`.
//!
//! The engine owns a line-terminated buffer and a character cursor (byte offsets,
//! stepped on char boundaries). It returns a new host text + cursor; the composer
//! adapter syncs the difference into Rune's `TextEdit`.

use std::collections::HashMap;

use super::buffer as b;
use super::ex::{self, ExResult};
use super::registers::{Clipboard, RegisterEntry, Registers, is_clipboard, is_named};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Insert,
    Visual,
    VisualLine,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Mode::Normal => "NORMAL",
            Mode::Insert => "INSERT",
            Mode::Visual => "VISUAL",
            Mode::VisualLine => "VISUAL LINE",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Options {
    pub autoindent: bool,
    pub expandtab: bool,
    pub ignorecase: bool,
    pub smartcase: bool,
    pub showmatch: bool,
    pub flash: bool,
    pub tabstop: usize,
    pub shiftwidth: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            autoindent: false,
            expandtab: true,
            ignorecase: false,
            smartcase: false,
            showmatch: true,
            flash: true,
            tabstop: 4,
            shiftwidth: 4,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Point {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Viewport {
    pub top: usize,
    pub height: usize,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Hscroll {
    pub from: usize,
    pub to: usize,
}

pub type MetricsFn = Box<dyn Fn(usize) -> Option<Point>>;
pub type ViewportFn = Box<dyn Fn() -> Option<Viewport>>;
pub type HscrollFn = Box<dyn Fn() -> Option<Hscroll>>;
pub type ScrollFn = Box<dyn Fn(usize)>;
pub type StatusFn = Box<dyn Fn(&str, &str)>;
pub type HostExFn = Box<dyn Fn(&str, &str, bool) -> Option<ExResult>>;
pub type TextFn = Box<dyn Fn(&str)>;

#[derive(Clone, Debug, Default)]
struct Pending {
    count: String,
    op: Option<String>,
    reg: Option<String>,
    awaiting: Option<String>,
    g_pending: bool,
    text_obj: Option<String>,
    op_count: String,
}

#[derive(Clone, Debug)]
struct Visual {
    anchor: usize,
}

#[derive(Clone, Debug)]
struct InsertEntry {
    kind: String,
    start: usize,
    text_before: String,
    cursor_before: usize,
    count: usize,
    ins_start: usize,
}

#[derive(Clone, Debug)]
struct ReplaceSession {
    at: usize,
    snap: String,
    typed: String,
}

#[derive(Clone, Debug)]
struct LineSnapshot {
    line: usize,
    text: String,
    col: usize,
}

#[derive(Clone, Debug)]
struct UndoEntry {
    text: String,
    cursor: usize,
}

#[derive(Clone, Debug)]
struct LastFind {
    kind: char,
    ch: char,
    forward: bool,
}

#[derive(Clone, Debug)]
enum Change {
    Op { op: String, from: usize, to: usize, linewise: bool },
    Del { count: usize, backwards: bool },
    Insert { entry: String, inserted: String },
    Tilde { count: usize },
    Join { count: usize },
    Replace { count: usize, ch: String },
    Shift { count: usize, right: bool },
    Adjust { delta: isize },
    Put { count: usize, before: bool },
}

#[derive(Clone, Debug, Default)]
pub struct FeedResult {
    pub handled: bool,
    pub edit: bool,
    pub insert_text: Option<String>,
    pub prompt: Option<PromptInfo>,
    pub enter_insert: bool,
}

impl FeedResult {
    fn handled() -> Self {
        Self { handled: true, ..Default::default() }
    }
    fn unhandled() -> Self {
        Self::default()
    }
    fn with_edit(mut self, edit: bool) -> Self {
        self.edit = edit;
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptInfo {
    pub kind: &'static str,
    pub initial: String,
}

#[derive(Clone, Debug, Default)]
pub struct SubmitResult {
    pub handled: bool,
    pub ex: Option<ExResult>,
    pub quit: bool,
}

struct Motion {
    to: usize,
    charwise: bool,
    linewise: bool,
    inclusive: bool,
    exclusive: bool,
    end: Option<usize>,
    failed: bool,
}

impl Motion {
    fn charwise(to: usize) -> Self {
        Self { to, charwise: true, linewise: false, inclusive: false, exclusive: false, end: None, failed: false }
    }
    fn linewise(to: usize) -> Self {
        Self { to, charwise: false, linewise: true, inclusive: false, exclusive: false, end: None, failed: false }
    }
}

struct TextObjRange {
    from: usize,
    to: usize,
    inclusive: bool,
    linewise: bool,
}

pub struct Engine {
    pub(super) options: Options,
    pub(super) marks: HashMap<String, usize>,
    pub(super) last_search: Option<String>,
    last_search_forward: bool,
    last_find: Option<LastFind>,
    registers: Registers,
    undo_stack: Vec<UndoEntry>,
    redo_stack: Vec<UndoEntry>,
    undo_block: Option<UndoEntry>,
    last_change: Option<Change>,
    line_snapshot: Option<LineSnapshot>,
    text: String,
    cursor: usize,
    mode: Mode,
    pending: Pending,
    visual: Option<Visual>,
    visual_replace_origin: bool,
    insert_entry: Option<InsertEntry>,
    replace_session: Option<ReplaceSession>,
    prompt: Option<&'static str>,
    prompt_direction: char,
    insert_reg_pending: bool,
    swallow_next: bool,
    desired_col: Option<usize>,
    desired_x: Option<f32>,
    desire_row_end: bool,
    status: Vec<String>,
    metrics: Option<MetricsFn>,
    viewport: Option<ViewportFn>,
    hscroll: Option<HscrollFn>,
    on_scroll: Option<ScrollFn>,
    on_status_cb: Option<StatusFn>,
    host_ex: Option<HostExFn>,
    on_text_cb: Option<TextFn>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Self {
            options: Options::default(),
            marks: HashMap::new(),
            last_search: None,
            last_search_forward: true,
            last_find: None,
            registers: Registers::default(),
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            undo_block: None,
            last_change: None,
            line_snapshot: None,
            text: "\n".into(),
            cursor: 0,
            mode: Mode::Normal,
            pending: Pending::default(),
            visual: None,
            visual_replace_origin: false,
            insert_entry: None,
            replace_session: None,
            prompt: None,
            prompt_direction: '/',
            insert_reg_pending: false,
            swallow_next: false,
            desired_col: None,
            desired_x: None,
            desire_row_end: false,
            status: Vec::new(),
            metrics: None,
            viewport: None,
            hscroll: None,
            on_scroll: None,
            on_status_cb: None,
            host_ex: None,
            on_text_cb: None,
        }
    }

    pub fn with_options(options: Options) -> Self {
        Self { options, ..Self::new() }
    }

    pub fn set_clipboard(&mut self, clipboard: Option<Box<dyn Clipboard>>) {
        self.registers = Registers::with_clipboard(clipboard);
    }

    pub fn set_metrics(&mut self, metrics: MetricsFn) {
        self.metrics = Some(metrics);
    }

    pub fn set_viewport(&mut self, viewport: ViewportFn) {
        self.viewport = Some(viewport);
    }

    pub fn set_hscroll(&mut self, hscroll: HscrollFn) {
        self.hscroll = Some(hscroll);
    }

    pub fn set_on_scroll(&mut self, on_scroll: ScrollFn) {
        self.on_scroll = Some(on_scroll);
    }

    pub fn set_on_status(&mut self, on_status: StatusFn) {
        self.on_status_cb = Some(on_status);
    }

    pub fn set_host_ex(&mut self, host_ex: HostExFn) {
        self.host_ex = Some(host_ex);
    }

    pub fn set_on_text(&mut self, on_text: TextFn) {
        self.on_text_cb = Some(on_text);
    }

    pub fn options(&self) -> &Options {
        &self.options
    }

    pub fn options_mut(&mut self) -> &mut Options {
        &mut self.options
    }

    pub fn status(&self) -> &[String] {
        &self.status
    }

    pub fn take_status(&mut self) -> Vec<String> {
        std::mem::take(&mut self.status)
    }

    pub fn clear_status(&mut self) {
        self.status.clear();
    }

    fn on_status(&mut self, msg: impl Into<String>, kind: &str) {
        let msg = msg.into();
        if let Some(cb) = self.on_status_cb.as_ref() {
            cb(&msg, kind);
        }
        if !msg.is_empty() {
            self.status.push(msg);
        }
    }

    fn note_status(&mut self, msg: impl Into<String>) {
        self.on_status(msg, "info");
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn host_text(&self) -> String {
        b::host_text(&self.text)
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    pub fn replace_active(&self) -> bool {
        self.replace_session.is_some()
    }

    pub fn prompt(&self) -> Option<&'static str> {
        self.prompt
    }

    pub fn prompt_sigil(&self) -> Option<char> {
        match self.prompt? {
            "ex" => Some(':'),
            "search" => Some(self.prompt_direction),
            _ => Some(':'),
        }
    }

    pub fn registers(&self) -> &Registers {
        &self.registers
    }

    pub fn undo_len(&self) -> usize {
        self.undo_stack.len()
    }

    pub fn redo_len(&self) -> usize {
        self.redo_stack.len()
    }

    pub fn set_mode(&mut self, mode: Mode) {
        self.mode = mode;
    }

    pub fn set_prompt(&mut self, prompt: Option<&'static str>) {
        self.prompt = prompt;
    }

    pub fn set_visual_anchor(&mut self, anchor: Option<usize>) {
        self.visual = anchor.map(|anchor| Visual { anchor });
    }

    pub fn clear_insert_entry(&mut self) {
        self.insert_entry = None;
    }

    pub fn pending_count(&self) -> String {
        self.pending.count.clone()
    }

    pub fn insert_entry_kind(&self) -> Option<String> {
        self.insert_entry.as_ref().map(|e| e.kind.clone())
    }

    pub fn desired_x(&self) -> Option<f32> {
        self.desired_x
    }

    pub fn insert_reg_pending(&self) -> bool {
        self.insert_reg_pending
    }


    pub fn visual_selection(&self) -> Option<(usize, usize, bool)> {
        if !matches!(self.mode, Mode::Visual | Mode::VisualLine) || self.visual.is_none() {
            return None;
        }
        let r = self.visual_range();
        Some((r.0, r.1, r.2))
    }

    pub fn visual_anchor(&self) -> Option<usize> {
        self.visual.as_ref().map(|v| v.anchor)
    }

    pub fn visual_text(&self) -> String {
        self.visual_selection().map(|(from, to, _)| self.text[from..to].to_owned()).unwrap_or_default()
    }

    pub fn set_text(&mut self, text: &str, cursor: usize) {
        self.set_text_raw(text, cursor);
        let max = self.text.len().saturating_sub(1);
        let at = cursor.min(max);
        let inserting = self.mode == Mode::Insert || self.replace_session.is_some();
        self.cursor = if inserting { at } else { b::clamp_to_line_end(&self.text, at, at) };
    }

    /// `_setText`: single writer maintaining the line-terminated invariant.
    pub(super) fn set_text_raw(&mut self, text: &str, cursor: usize) {
        self.text = b::ensure_eol(text);
        let max = self.text.len().saturating_sub(1);
        self.cursor = cursor.min(max);
        if let Some(cb) = self.on_text_cb.as_ref() {
            cb(&self.text);
        }
    }

    /// Set text only, keeping the cursor if it fits (ex substitute path).
    fn set_text_from_ex(&mut self, text: &str, cursor: usize) {
        self.set_text_raw(text, cursor);
    }

    pub fn set_cursor_raw(&mut self, cursor: usize) {
        self.cursor = cursor.min(self.text.len().saturating_sub(1));
    }

    pub fn set_cursor_from_host(&mut self, host_offset: usize) {
        let at = host_offset.min(self.text.len().saturating_sub(1));
        self.cursor = b::clamp_to_line_end(&self.text, at, at);
        self.stay_off_newline();
        self.reset_wishes();
    }

    pub fn apply_host_edit(&mut self, host_text: &str, host_cursor: usize) {
        self.reset_wishes();
        let Some(mut session) = self.replace_session.clone() else {
            self.set_text(host_text, host_cursor);
            return;
        };
        // Adapters pass line-terminated buffer text (fromField): a value ending in a
        // newline carries one extra newline over its host view. Compare host views so an
        // Enter at EOL is one inserted newline, not a foreign rewrite.
        let edited = host_text.strip_suffix('\n').unwrap_or(host_text);
        let prev = self.host_text();
        let grown = edited.len() as isize - prev.len() as isize;
        if grown == 0 {
            if edited == prev {
                self.set_text(host_text, host_cursor);
                return;
            }
            // something replaced text in place (a framework rewriting the value, an IME
            // commit, a paste). Adopt it and REBASE rather than dropping the session:
            // silently becoming insert mode is exactly what the user cannot see.
            self.set_text(host_text, host_cursor);
            let hlen = self.host_text().len();
            self.replace_session = Some(ReplaceSession {
                at: host_cursor.min(hlen),
                snap: self.host_text(),
                typed: String::new(),
            });
            return;
        }
        let cursor = host_cursor.min(edited.len());
        let typed_end = session.at + session.typed.len();
        // Use the host caret, not a common-prefix length, to locate the edit: a typed
        // character equal to the one it overwrites (space over space, 't' over 'T' after)
        // makes a prefix diff pick the wrong insertion point.
        let continues = if grown > 0 {
            let inserted = grown as usize;
            let ok = cursor.checked_sub(inserted).is_some_and(|start| {
                start == typed_end
                    && edited.is_char_boundary(start)
                    && edited.is_char_boundary(cursor)
                    && edited.get(..start) == prev.get(..start)
                    && edited.get(cursor..) == prev.get(start..)
            });
            if ok {
                let start = cursor - inserted;
                if let Some(text) = edited.get(start..cursor) {
                    session.typed.push_str(text);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            let removed = (-grown) as usize;
            let end = cursor.checked_add(removed);
            let ok = end.is_some_and(|end| {
                end == typed_end
                    && cursor >= session.at
                    && session.typed.is_char_boundary(cursor - session.at)
                    && edited.get(..cursor) == prev.get(..cursor)
                    && edited.get(cursor..) == prev.get(end..)
            });
            if ok && end.is_some() {
                session.typed.truncate(cursor - session.at);
                true
            } else {
                false
            }
        };
        if !continues {
            // an edit that did not extend the typed run (a click elsewhere, IME, paste):
            // adopt it, then continue replacing from where the cursor now is
            self.set_text(host_text, host_cursor);
            let hlen = self.host_text().len();
            self.replace_session = Some(ReplaceSession {
                at: host_cursor.min(hlen),
                snap: self.host_text(),
                typed: String::new(),
            });
            return;
        }
        let consumed = self.replace_consumed_with(&session);
        let snap = session.snap.clone();
        let at = session.at.min(snap.len());
        let consumed_end = (at + consumed).min(snap.len());
        let rebuilt = format!("{}{}{}", &snap[..at], session.typed, &snap[consumed_end..]);
        self.replace_session = Some(session);
        self.set_text(&b::from_field(&rebuilt), host_cursor);
        self.reset_wishes();
    }

    fn replace_consumed_with(&self, session: &ReplaceSession) -> usize {
        // One typed character overwrites one snapshot character (UTF-8 byte lengths differ
        // per character, so advance over the snapshot's own chars, stopping at a newline).
        let snap = &session.snap;
        let mut consumed = 0usize;
        let mut typed = &session.typed[..];
        while let Some(ch) = typed.chars().next() {
            let at = session.at + consumed;
            if at >= snap.len() {
                break;
            }
            match snap[at..].chars().next() {
                Some('\n') | None => break,
                Some(snap_ch) => {
                    consumed += snap_ch.len_utf8();
                    typed = &typed[ch.len_utf8()..];
                }
            }
        }
        consumed
    }

    pub fn enter_visual_from_host(&mut self, anchor: usize, head: usize, linewise: bool) {
        let max = self.text.len().saturating_sub(1);
        let entering = !matches!(self.mode, Mode::Visual | Mode::VisualLine);
        if entering {
            if self.replace_session.take().is_some() {
                self.close_undo();
                self.insert_entry = None;
                self.visual_replace_origin = true;
            } else {
                self.visual_replace_origin = false;
            }
        }
        self.pending = Pending::default();
        self.mode = if linewise { Mode::VisualLine } else { Mode::Visual };
        self.visual = Some(Visual { anchor: anchor.min(max) });
        self.cursor = head.min(max);
        self.stay_off_newline();
        self.reset_wishes();
    }

    pub fn visual_replace_origin(&self) -> bool {
        self.visual_replace_origin
    }

    /// Return from visual mode to a fresh replace run at `cursor` (visual entered from replace).
    pub fn restore_replace_from_visual(&mut self, cursor: usize) {
        self.exit_visual_to_replace(cursor);
    }

    fn exit_visual_to_replace(&mut self, cursor: usize) {
        let max = self.text.len().saturating_sub(1);
        let at = cursor.min(max);
        self.close_undo();
        self.mode = Mode::Insert;
        self.visual = None;
        self.visual_replace_origin = false;
        self.pending = Pending::default();
        self.insert_reg_pending = false;
        self.cursor = at;
        let host = self.host_text();
        self.push_undo(UndoEntry { text: self.text.clone(), cursor: at });
        self.line_snapshot = Some(LineSnapshot {
            line: b::line_number(&self.text, at),
            text: b::line_text(&self.text, at),
            col: at - b::line_start(&self.text, at),
        });
        self.replace_session = Some(ReplaceSession {
            at: at.min(host.len()),
            snap: host,
            typed: String::new(),
        });
        self.insert_entry = Some(InsertEntry {
            kind: "R".into(),
            start: at,
            text_before: self.text.clone(),
            cursor_before: at,
            count: 1,
            ins_start: at,
        });
        self.reset_wishes();
    }

    /// Sync the host caret in insert mode. A real caret move (or text change) while a replace
    /// run is active finalizes that run and starts a fresh one at the new caret; an echo or a
    /// no-op update leaves the run alone.
    pub fn host_caret_moved(&mut self, text: &str, cursor: usize) {
        let old_cursor = self.cursor;
        let old_text = self.text.clone();
        self.set_text(text, cursor);
        let moved = self.cursor != old_cursor || self.text != old_text;
        if self.mode == Mode::Insert && self.replace_session.is_some() && moved {
            self.finalize_replace_run();
        }
    }

    fn finalize_replace_run(&mut self) {
        self.close_undo();
        let host = self.host_text();
        let at = self.cursor.min(host.len());
        self.push_undo(UndoEntry { text: self.text.clone(), cursor: at });
        self.replace_session = Some(ReplaceSession { at, snap: host, typed: String::new() });
        self.insert_entry = Some(InsertEntry {
            kind: "R".into(),
            start: at,
            text_before: self.text.clone(),
            cursor_before: at,
            count: 1,
            ins_start: at,
        });
    }

    pub fn extend_visual_to_click(&mut self, click: usize, anchor: usize, head: usize) {
        let max = self.text.len().saturating_sub(1);
        let raw = click.min(max);
        let at = b::clamp_to_line_end(&self.text, raw, raw);
        let from = anchor.min(max).min(head.min(max));
        let to = anchor.min(max).max(head.min(max));
        let next;
        if at < from {
            next = to;
        } else if at > to {
            next = from;
        } else {
            let l_from = b::line_number(&self.text, from);
            let l_to = b::line_number(&self.text, to);
            let l_at = b::line_number(&self.text, at);
            if l_from == l_to {
                next = if at - from > to - at { from } else { to };
            } else {
                let diff = (l_at as isize - l_from as isize) - (l_to as isize - l_at as isize);
                if diff > 0 {
                    next = from;
                } else if diff < 0 {
                    next = to;
                } else {
                    let c_from = from - b::line_start(&self.text, from);
                    let c_to = to - b::line_start(&self.text, to);
                    let c_at = at - b::line_start(&self.text, at);
                    next = if (c_at as f32) < (c_from + c_to) as f32 / 2.0 { to } else { from };
                }
            }
        }
        self.visual = Some(Visual { anchor: next });
        self.cursor = at;
        self.stay_off_newline();
    }

    pub fn reset(&mut self) {
        self.mode = Mode::Normal;
        self.pending = Pending::default();
        self.visual = None;
        self.visual_replace_origin = false;
        self.replace_session = None;
        self.insert_entry = None;
        self.prompt = None;
    }

    /// Enters insert mode from the host when the composer starts with Vim enabled.
    pub fn begin_host_insert(&mut self) {
        self.mode = Mode::Insert;
        self.pending = Pending::default();
        self.visual = None;
        self.visual_replace_origin = false;
        self.replace_session = None;
        self.insert_reg_pending = false;
        let text = self.text.clone();
        let cur = self.cursor;
        self.push_undo(UndoEntry { text: text.clone(), cursor: cur });
        self.line_snapshot = Some(LineSnapshot {
            line: b::line_number(&text, cur),
            text: b::line_text(&text, cur),
            col: cur - b::line_start(&text, cur),
        });
        self.insert_entry = Some(InsertEntry {
            kind: "i".into(),
            start: cur,
            text_before: text,
            cursor_before: cur,
            count: 1,
            ins_start: cur,
        });
    }

    pub fn cancel_prompt(&mut self) {
        self.prompt = None;
    }

    pub fn cursor_host_offset(&self) -> usize {
        self.cursor.min(self.host_text().len())
    }

    fn take_count(&mut self, def: usize) -> usize {
        let n = self.pending.count.parse::<usize>().ok();
        self.pending.count.clear();
        n.filter(|n| *n > 0).unwrap_or(def)
    }

    pub fn feed(&mut self, key: &str) -> FeedResult {
        if self.prompt.is_some() {
            return FeedResult::unhandled();
        }
        if self.swallow_next {
            self.swallow_next = false;
            self.pending = Pending::default();
            return FeedResult::handled();
        }
        let before = self.text.clone();
        let pre_cursor = self.cursor;
        let res = if self.mode == Mode::Insert {
            self.insert_key(key)
        } else {
            let res = if matches!(self.mode, Mode::Visual | Mode::VisualLine) {
                self.visual_key(key)
            } else {
                self.normal_key(key)
            };
            self.stay_off_newline();
            res
        };
        if self.mode == Mode::Normal {
            self.close_undo();
        }
        if self.text != before {
            let line = b::line_number(&before, pre_cursor.min(before.len().saturating_sub(1)));
            if self.line_snapshot.as_ref().is_none_or(|s| s.line != line) {
                let text_before = b::line_text(&before, b::line_offset(&before, line));
                let col = self.cursor.saturating_sub(b::line_start(&self.text, self.cursor));
                self.line_snapshot = Some(LineSnapshot { line, text: text_before, col });
            }
            if b::line_count(&self.text) != b::line_count(&before) {
                self.line_snapshot = None;
            }
        }
        res
    }

    pub fn feed_keys(&mut self, seq: &str) -> FeedResult {
        let mut last = FeedResult::handled();
        for tok in tokenize(seq) {
            let key = normalize_token(&tok);
            if let Some(key) = key {
                last = self.feed(&key);
            }
        }
        last
    }

    fn stay_off_newline(&mut self) {
        if self.mode != Mode::Normal {
            return;
        }
        let c = self.cursor;
        if c >= self.text.len() {
            return;
        }
        if self.text.as_bytes()[c] != b'\n' {
            return;
        }
        if c == b::line_start(&self.text, c) {
            return;
        }
        self.cursor = b::prev_char(&self.text, c);
    }

    pub fn submit_prompt(&mut self, value: &str) -> SubmitResult {
        let Some(kind) = self.prompt.take() else {
            return SubmitResult { handled: true, ..Default::default() };
        };
        if kind == "search" {
            if !value.is_empty() {
                self.last_search = Some(value.to_owned());
                self.last_search_forward = self.prompt_direction == '/';
            }
            let motion = if self.prompt_direction == '/' {
                if self.last_search_forward { "n" } else { "N" }
            } else if self.last_search_forward {
                "N"
            } else {
                "n"
            };
            if let Some(r) = self.motion(motion, 1, false)
                && !r.failed
            {
                self.cursor = r.to.min(self.text.len().saturating_sub(1));
            }
            return SubmitResult { handled: true, ..Default::default() };
        }
        if kind == "ex" {
            let host_result = self.host_ex.as_ref().and_then(|cb| {
                let parsed = ex::parse_ex(value);
                cb(&parsed.cmd, &parsed.args, parsed.bang)
            });
            let result = match host_result {
                Some(result) => result,
                None => ex::run_ex(self, value),
            };
            self.close_undo();
            if !result.message.is_empty() {
                self.on_status(result.message.clone(), if result.ok { "info" } else { "error" });
            } else if result.ok {
                self.on_status("", "info");
            }
            let quit = result.quit;
            return SubmitResult { handled: true, ex: Some(result), quit };
        }
        SubmitResult { handled: true, ..Default::default() }
    }

    // --- normal mode ---------------------------------------------------------
    fn normal_key(&mut self, key: &str) -> FeedResult {
        if key == "Esc" {
            self.pending = Pending::default();
            return FeedResult::handled();
        }
        if self.pending.op.is_some() && self.pending.text_obj.is_some() {
            let prefix = self.pending.text_obj.clone().unwrap();
            let range = self.text_object(&prefix, key);
            let op = self.pending.op.clone().unwrap();
            let reg = self.pending.reg.clone();
            self.pending = Pending::default();
            let Some(range) = range else {
                self.on_status("no text object", "error");
                return FeedResult::handled();
            };
            let result = self.apply_operator_range(
                &op,
                range.from,
                range.to,
                range.linewise,
                true,
                false,
                reg.as_deref(),
                range.inclusive,
                None,
            );
            return result.with_edit(op != "y");
        }
        if let Some(awaiting) = self.pending.awaiting.clone() {
            return self.consume_argument(&awaiting, key);
        }
        if key == "\"" {
            self.pending.awaiting = Some("register".into());
            return FeedResult::handled();
        }
        if key == "r" {
            self.pending.awaiting = Some("replaceChar".into());
            return FeedResult::handled();
        }
        if matches!(key, "f" | "F" | "t" | "T") {
            self.pending.awaiting = Some(key.to_owned());
            return FeedResult::handled();
        }
        if key == "m" {
            self.pending.awaiting = Some("mark".into());
            return FeedResult::handled();
        }
        if key == "'" || key == "`" {
            self.pending.awaiting = Some(key.to_owned());
            return FeedResult::handled();
        }
        if self.pending.g_pending {
            self.pending.g_pending = false;
            if let Some(op) = self.pending.op.clone()
                && op.len() == 2
                && op.starts_with('g')
                && op[1..] == *key
            {
                let count = self
                    .pending
                    .count
                    .parse::<usize>()
                    .ok()
                    .or_else(|| self.pending.op_count.parse::<usize>().ok())
                    .unwrap_or(1);
                self.pending = Pending::default();
                return self.apply_case_linewise(&op, count).with_edit(true);
            }
            if matches!(key, "u" | "U" | "~" | "?") {
                let op = format!("g{key}");
                self.pending.op = Some(op);
                self.pending.op_count = std::mem::take(&mut self.pending.count);
                return FeedResult::handled();
            }
            let gmotion = match key {
                "j" => Some("gj"),
                "k" => Some("gk"),
                "0" => Some("g0"),
                "$" => Some("g$"),
                "^" => Some("g^"),
                "g" => Some("gg"),
                _ => None,
            };
            let Some(gmotion) = gmotion else { return FeedResult::handled() };
            if let Some(op) = self.pending.op.clone() {
                let reg = self.pending.reg.clone();
                let count = self
                    .pending
                    .op_count
                    .parse::<usize>()
                    .ok()
                    .or_else(|| self.pending.count.parse::<usize>().ok())
                    .unwrap_or(1);
                self.pending = Pending::default();
                self.operator_with_motion(&op, gmotion, count, reg.as_deref());
                return FeedResult::handled().with_edit(op != "y");
            }
            return self.do_motion(gmotion);
        }
        if key == "g" {
            self.pending.g_pending = true;
            return FeedResult::handled();
        }
        let is_count = key.len() == 1
            && key.as_bytes()[0].is_ascii_digit()
            && (key != "0" || !self.pending.count.is_empty());
        if is_count {
            self.pending.count.push_str(key);
            return FeedResult::handled();
        }
        if matches!(key, "d" | "c" | "y" | ">" | "<") {
            if self.pending.op.as_deref() == Some(key) {
                let count = self
                    .pending
                    .count
                    .parse::<usize>()
                    .ok()
                    .or_else(|| self.pending.op_count.parse::<usize>().ok())
                    .unwrap_or(1);
                self.pending.op = None;
                if key == ">" || key == "<" {
                    let line = b::line_number(&self.text, self.cursor);
                    let last = b::line_number(&self.text, self.cursor)
                        .saturating_add(count.saturating_sub(1))
                        .min(b::line_count(&self.text).saturating_sub(1));
                    let from = b::line_offset(&self.text, line);
                    let to = b::line_end(&self.text, b::line_offset(&self.text, last));
                    return self.shift_lines(from, to, key == ">").with_edit(true);
                }
                self.apply_linewise_operator(key, count, false);
                return FeedResult::handled().with_edit(key != "y");
            }
            if self.pending.op.is_some() {
                self.pending = Pending::default();
                return FeedResult::handled();
            }
            self.pending.op = Some(key.to_owned());
            self.pending.op_count = std::mem::take(&mut self.pending.count);
            return FeedResult::handled();
        }
        if let Some(op) = self.pending.op.clone()
            && op.len() == 2
            && op.ends_with(key)
            && key.len() == 1
        {
            let count = self
                .pending
                .count
                .parse::<usize>()
                .ok()
                .or_else(|| self.pending.op_count.parse::<usize>().ok())
                .unwrap_or(1);
            self.pending = Pending::default();
            return self.apply_case_linewise(&op, count).with_edit(true);
        }
        if key == "Insert" {
            return self.enter_insert("i", 1, None);
        }
        if matches!(key, "i" | "a" | "I" | "A" | "o" | "O" | "R") {
            if self.pending.op.is_some() {
                self.pending.text_obj = Some(key.to_owned());
                return FeedResult::handled();
            }
            let count = self.take_count(1);
            return self.enter_insert(key, count, None);
        }
        if self.pending.op.is_some() {
            let Some(motion) = resolve_motion_key(key) else {
                self.pending = Pending::default();
                self.on_status("not a motion", "error");
                return FeedResult::handled();
            };
            let count = if !self.pending.count.is_empty() {
                self.take_count(1)
            } else if !self.pending.op_count.is_empty() {
                self.pending.op_count.parse().unwrap_or(1)
            } else {
                1
            };
            let op = self.pending.op.clone().unwrap();
            let reg = self.pending.reg.clone();
            self.pending = Pending::default();
            if op == ">" || op == "<" {
                return self.shift_by_motion(motion, count, op == ">").with_edit(true);
            }
            self.operator_with_motion(&op, motion, count, reg.as_deref());
            return FeedResult::handled().with_edit(op != "y");
        }
        if let Some(res) = self.simple_command(key) {
            return res;
        }
        if let Some(motion) = resolve_motion_key(key) {
            return self.do_motion(motion);
        }
        if key.chars().count() > 1 {
            return FeedResult::unhandled();
        }
        self.on_status(format!("unmapped: {key}"), "error");
        FeedResult::handled()
    }

    fn simple_command(&mut self, key: &str) -> Option<FeedResult> {
        match key {
            "C-v" | "C-q" => {
                self.on_status("block visual: not implemented", "error");
                Some(FeedResult::handled())
            }
            "q" | "@" | "Q" => {
                self.on_status("macros: not implemented", "error");
                Some(FeedResult::handled())
            }
            "x" => {
                let c = self.take_count(1);
                Some(self.delete_chars(c, false))
            }
            "X" => {
                let c = self.take_count(1);
                Some(self.delete_chars(c, true))
            }
            "D" => {
                let c = self.take_count(1);
                Some(self.apply_operator_to_eol("d", c))
            }
            "C" => {
                let c = self.take_count(1);
                Some(self.apply_operator_to_eol("c", c))
            }
            "Y" => {
                let c = self.take_count(1);
                let res = self.apply_linewise_operator("y", c, true);
                Some(res.with_edit(false))
            }
            "s" => {
                let c = self.take_count(1);
                let at = self.cursor;
                let del = self.delete_chars(c, false);
                self.enter_insert("s", 1, Some(at));
                Some(FeedResult { edit: del.edit || true, ..FeedResult::handled() })
            }
            "S" => {
                let c = self.take_count(1);
                let res = self.apply_linewise_operator("c", c, false);
                Some(FeedResult { enter_insert: true, ..res.with_edit(true) })
            }
            "~" => {
                let c = self.take_count(1);
                Some(self.toggle_case(c))
            }
            "J" => {
                let c = self.take_count(1);
                Some(self.join_lines(c))
            }
            "p" => {
                let c = self.take_count(1);
                Some(self.put(c, false))
            }
            "P" => {
                let c = self.take_count(1);
                Some(self.put(c, true))
            }
            "u" => Some(self.undo()),
            "U" => Some(self.restore_line()),
            "C-r" => Some(self.redo()),
            "." => Some(self.repeat_change()),
            "v" => {
                self.mode = Mode::Visual;
                self.visual_replace_origin = false;
                self.visual = Some(Visual { anchor: self.cursor });
                Some(FeedResult::handled())
            }
            "V" => {
                self.mode = Mode::VisualLine;
                self.visual_replace_origin = false;
                self.visual = Some(Visual { anchor: self.cursor });
                Some(FeedResult::handled())
            }
            ":" => {
                self.prompt = Some("ex");
                Some(FeedResult { prompt: Some(PromptInfo { kind: "ex", initial: ":".into() }), ..FeedResult::handled() })
            }
            "/" => {
                self.prompt = Some("search");
                self.prompt_direction = '/';
                Some(FeedResult { prompt: Some(PromptInfo { kind: "search", initial: "/".into() }), ..FeedResult::handled() })
            }
            "?" => {
                self.prompt = Some("search");
                self.prompt_direction = '?';
                Some(FeedResult { prompt: Some(PromptInfo { kind: "search", initial: "?".into() }), ..FeedResult::handled() })
            }
            "C-d" => Some(self.half_page(1)),
            "C-u" => Some(self.half_page(-1)),
            "C-e" => Some(self.scroll_lines(1)),
            "C-y" => Some(self.scroll_lines(-1)),
            "C-a" => {
                let c = self.take_count(1);
                Some(self.adjust_number(c as isize))
            }
            "C-x" => {
                let c = self.take_count(1);
                Some(self.adjust_number(-(c as isize)))
            }
            "C-f" => Some(self.page(1)),
            "C-b" => Some(self.page(-1)),
            ";" => Some(self.repeat_find(true)),
            "," => Some(self.repeat_find(false)),
            "C-g" => Some(self.status_report()),
            "z" => {
                self.pending.awaiting = Some("z".into());
                Some(FeedResult::handled())
            }
            _ => None,
        }
    }

    fn mark_motion(&self, kind: &str, key: &str) -> Option<Motion> {
        let off = *self.marks.get(key)?;
        if kind == "'" {
            Some(Motion { to: b::first_non_blank(&self.text, off), linewise: true, ..Motion { to: 0, charwise: false, linewise: true, inclusive: false, exclusive: false, end: None, failed: false } })
        } else {
            Some(Motion { to: off, charwise: true, ..Motion { to: 0, charwise: true, linewise: false, inclusive: false, exclusive: false, end: None, failed: false } })
        }
    }

    fn consume_argument(&mut self, kind: &str, key: &str) -> FeedResult {
        self.pending.awaiting = None;
        let count = self.take_count(1);
        match kind {
            "register" => {
                if !is_clipboard(Some(key)) && key != "\"" && key != "_" && !is_named(key) {
                    self.on_status(format!("unsupported register: {key}"), "error");
                    self.pending = Pending::default();
                    self.swallow_next = true;
                    return FeedResult::handled();
                }
                self.pending.reg = if key == "\"" { None } else { Some(key.to_owned()) };
                FeedResult::handled()
            }
            "replaceChar" => self.replace_chars(count, key),
            "f" | "F" | "t" | "T" => {
                let ch = key.chars().next().unwrap_or('\0');
                let kind_c = kind.chars().next().unwrap_or('f');
                self.last_find = Some(LastFind { kind: kind_c, ch, forward: kind == "f" || kind == "t" });
                let motion = self.char_motion(kind_c, ch, count);
                if let Some(op) = self.pending.op.clone() {
                    let reg = self.pending.reg.clone();
                    self.pending = Pending::default();
                    self.operator_with_motion_result(&op, motion, count, reg.as_deref(), "");
                    return FeedResult::handled().with_edit(op != "y");
                }
                self.cursor = motion.to.min(self.text.len().saturating_sub(1));
                self.set_desired_col();
                FeedResult::handled()
            }
            "mark" => {
                if key.len() == 1 && key.as_bytes()[0].is_ascii_lowercase() {
                    self.marks.insert(key.to_owned(), self.cursor);
                    self.note_status(format!("mark {key} set"));
                }
                self.pending = Pending::default();
                FeedResult::handled()
            }
            "'" | "`" => {
                let op = self.pending.op.clone();
                let reg = self.pending.reg.clone();
                self.pending = Pending::default();
                let Some(motion) = self.mark_motion(kind, key) else {
                    self.on_status(format!("mark {key} not set"), "error");
                    return FeedResult::handled();
                };
                if let Some(op) = op {
                    self.operator_with_motion_result(&op, motion, 1, reg.as_deref(), "");
                    return FeedResult::handled().with_edit(op != "y");
                }
                self.cursor = motion.to.min(self.text.len().saturating_sub(1));
                self.set_desired_col();
                FeedResult::handled()
            }
            "z" => {
                let vp = self.viewport();
                self.pending = Pending::default();
                let Some(vp) = vp else {
                    self.on_status("no viewport on this host", "error");
                    return FeedResult::handled();
                };
                let row = self.row_index(self.cursor).unwrap_or_else(|| b::line_number(&self.text, self.cursor));
                let target = if key == "t" {
                    row
                } else if key == "b" {
                    row.saturating_sub(vp.height.saturating_sub(1))
                } else {
                    row.saturating_sub(vp.height / 2)
                };
                if let Some(cb) = &self.on_scroll {
                    cb(target);
                }
                FeedResult::handled()
            }
            _ => {
                self.pending = Pending::default();
                FeedResult::handled()
            }
        }
    }
}

fn tokenize(seq: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = seq.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '>' {
                j += 1;
            }
            if j < chars.len() {
                let inner: String = chars[i + 1..j].iter().collect();
                if inner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !inner.is_empty() {
                    out.push(format!("<{inner}>"));
                    i = j + 1;
                    continue;
                }
            }
        }
        out.push(chars[i].to_string());
        i += 1;
    }
    out
}

fn normalize_token(tok: &str) -> Option<String> {
    let mapped = match tok {
        "<Esc>" => "Esc",
        "<CR>" => "CR",
        "<Tab>" => "Tab",
        "<BS>" => "BS",
        "<C-r>" => "C-r",
        "<C-w>" => "C-w",
        "<C-u>" => "C-u",
        "<C-d>" => "C-d",
        "<C-f>" => "C-f",
        "<C-b>" => "C-b",
        "<C-e>" => "C-e",
        "<C-y>" => "C-y",
        "<C-g>" => "C-g",
        "<Space>" => " ",
        "<C-a>" => "C-a",
        "<C-x>" => "C-x",
        "<Left>" => "CaretLeft",
        "<Right>" => "CaretRight",
        "<Insert>" => "Insert",
        _ => tok,
    };
    Some(mapped.to_owned())
}

fn wrap_left_pos(text: &str, cur: usize) -> Option<usize> {
    if cur == 0 {
        return None;
    }
    let prev = b::prev_char(text, cur);
    if b::char_at(text, prev) == Some('\n') {
        let target = b::last_char_offset(text, prev);
        if target < cur { Some(target) } else { None }
    } else {
        Some(prev)
    }
}

fn wrap_right_pos(text: &str, cur: usize) -> Option<usize> {
    let last = text.len().saturating_sub(1);
    if b::char_at(text, cur) == Some('\n') {
        // Cursor on an empty line: move to the next line's start (which may itself be empty).
        let n = b::next_char(text, cur);
        if n >= text.len() { None } else { Some(n) }
    } else {
        let n = b::next_char(text, cur);
        if n > last {
            return None;
        }
        if b::char_at(text, n) == Some('\n') {
            if n == last {
                None
            } else {
                let target = b::next_char(text, n);
                if target >= text.len() { None } else { Some(target) }
            }
        } else {
            Some(n)
        }
    }
}

fn resolve_motion_key(key: &str) -> Option<&'static str> {
    if key == "BS" {
        return Some("BS");
    }
    match key {
        "h" => Some("h"),
        "l" => Some("l"),
        "CaretLeft" => Some("CaretLeft"),
        "CaretRight" => Some("CaretRight"),
        "j" => Some("j"),
        "k" => Some("k"),
        "w" => Some("w"),
        "b" => Some("b"),
        "e" => Some("e"),
        "W" => Some("W"),
        "B" => Some("B"),
        "E" => Some("E"),
        "0" => Some("0"),
        "^" => Some("^"),
        "$" => Some("$"),
        "g0" => Some("g0"),
        "g$" => Some("g$"),
        "g^" => Some("g^"),
        "gj" => Some("gj"),
        "gk" => Some("gk"),
        "{" => Some("{"),
        "}" => Some("}"),
        "(" => Some("("),
        ")" => Some(")"),
        "%" => Some("%"),
        "n" => Some("n"),
        "N" => Some("N"),
        "*" => Some("*"),
        "#" => Some("#"),
        "|" => Some("|"),
        "+" => Some("+"),
        "-" => Some("-"),
        "_" => Some("_"),
        "CR" => Some("CR"),
        " " => Some(" "),
        "H" => Some("H"),
        "M" => Some("M"),
        "L" => Some("L"),
        "G" => Some("G"),
        "gg" => Some("gg"),
        "/" => Some("/"),
        "?" => Some("?"),
        _ => None,
    }
}

fn floor_boundary(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_boundary(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

impl Engine {
    // --- screen lines --------------------------------------------------------
    fn point(&self, offset: usize) -> Option<Point> {
        let metrics = self.metrics.as_ref()?;
        let at = offset.min(self.text.len().saturating_sub(1));
        metrics(at)
    }

    fn same_row(&self, a: Option<Point>, b: Option<Point>) -> bool {
        let (Some(a), Some(b)) = (a, b) else { return false };
        let h = (a.height.max(1.0)) * 0.5;
        (a.y - b.y).abs() < h
    }

    fn screen_row(&self, offset: usize) -> Option<(usize, usize)> {
        let here = self.point(offset)?;
        let line_start = b::line_start(&self.text, offset);
        let line_end = b::last_char_offset(&self.text, offset);
        if line_end <= line_start {
            return Some((line_start, line_start));
        }
        let mut start = None;
        let mut end = None;
        let mut k = line_start;
        loop {
            if self.same_row(self.point(k), Some(here)) {
                if start.is_none() {
                    start = Some(k);
                }
                end = Some(k);
            }
            if k >= line_end {
                break;
            }
            let n = b::next_char(&self.text, k);
            if n <= k || n > line_end {
                break;
            }
            k = n;
        }
        let start = start.unwrap_or(line_start);
        Some((start, end.unwrap_or(start).max(start)))
    }

    fn next_screen_row(&self, row_end: usize) -> Option<usize> {
        let mut next = row_end + 1;
        if next >= self.text.len() {
            return None;
        }
        if self.text.as_bytes()[next] == b'\n' {
            next += 1;
        }
        (next < self.text.len()).then_some(next)
    }

    fn prev_screen_row(&self, row_start: usize) -> Option<usize> {
        if row_start == 0 {
            return None;
        }
        let mut prev = b::prev_char(&self.text, row_start);
        if self.text.as_bytes().get(prev) == Some(&b'\n') && prev > 0 {
            prev = b::prev_char(&self.text, prev);
        }
        self.screen_row(prev).map(|(_, end)| end)
    }

    fn offset_near_x(&self, start: usize, end: usize, x: f32) -> usize {
        let mut best = start;
        let mut best_d = f32::INFINITY;
        let mut k = start;
        loop {
            if let Some(p) = self.point(k) {
                let d = (p.x - x).abs();
                if d < best_d || (d == best_d && k < best) {
                    best_d = d;
                    best = k;
                }
            }
            if k >= end {
                break;
            }
            let n = b::next_char(&self.text, k);
            if n <= k || n > end {
                break;
            }
            k = n;
        }
        best
    }

    fn hscroll_window(&self) -> Option<Hscroll> {
        let f = self.hscroll.as_ref()?;
        let w = f()?;
        (w.to >= w.from).then_some(w)
    }

    fn row_index(&self, offset: usize) -> Option<usize> {
        let p = self.point(offset)?;
        Some((p.y / p.height.max(1.0)).round().max(0.0) as usize)
    }

    fn offset_at_row(&self, row: isize, x: f32) -> Option<usize> {
        if row < 0 {
            return None;
        }
        let last = self.text.len().saturating_sub(1);
        let p0 = self.point(0)?;
        let h = p0.height.max(1.0);
        let row_of = |i: usize| -> Option<isize> { Some((self.point(i)?.y / h).round() as isize) };
        let last_row = row_of(last)?;
        let row = row.min(last_row);
        let mut start = None;
        let mut end = None;
        let mut k = 0usize;
        loop {
            if row_of(k) == Some(row) {
                if start.is_none() {
                    start = Some(k);
                }
                end = Some(k);
            }
            if k >= last {
                break;
            }
            let n = b::next_char(&self.text, k);
            if n <= k || n > last {
                break;
            }
            k = n;
        }
        let start = start?;
        let end = end.unwrap_or(start);
        Some(self.offset_near_x(start, end, x))
    }

    fn row_landing(&self, row: isize, x: f32) -> Option<usize> {
        let at = self.offset_at_row(row, x)?;
        if at == b::line_start(&self.text, at) {
            Some(b::first_non_blank(&self.text, at))
        } else {
            Some(at)
        }
    }

    fn screen_vertical(&self, dir: isize, count: usize) -> Option<usize> {
        let cur = self.cursor;
        let here = self.point(cur)?;
        let want_x = self.desired_x.unwrap_or(here.x);
        let mut at = cur;
        for _ in 0..count {
            let (start, end) = self.screen_row(at)?;
            let next = if dir > 0 { self.next_screen_row(end) } else { self.prev_screen_row(start) };
            let Some(next) = next else { break };
            at = next;
        }
        let (start, end) = self.screen_row(at)?;
        if self.desire_row_end {
            Some(end)
        } else {
            Some(self.offset_near_x(start, end, want_x))
        }
    }

    fn viewport(&self) -> Option<Viewport> {
        let f = self.viewport.as_ref()?;
        let vp = f()?;
        (vp.height > 0).then_some(vp)
    }

    fn set_desired_col(&mut self) {
        let s = b::line_start(&self.text, self.cursor);
        self.desired_col = Some(self.cursor.saturating_sub(s));
    }

    fn reset_wishes(&mut self) {
        self.desired_x = None;
        self.desire_row_end = false;
        self.set_desired_col();
    }

    fn vertical(&mut self, count: usize, dir: isize) -> Motion {
        let line = b::line_number(&self.text, self.cursor);
        if self.desired_col.is_none() {
            self.set_desired_col();
        }
        let lines = b::line_count(&self.text);
        let target = (line as isize + dir * count as isize).clamp(0, lines.saturating_sub(1) as isize) as usize;
        let start = b::line_offset(&self.text, target);
        let last = b::last_char_offset(&self.text, start);
        let max_col = last.saturating_sub(start);
        let col = self.desired_col.unwrap_or(0).min(max_col);
        let mut to = floor_boundary(&self.text, start + col);
        if to < start {
            to = start;
        }
        Motion { to, linewise: true, ..Motion::charwise(to) }
    }

    fn motion(&mut self, name: &str, count: usize, _for_operator: bool) -> Option<Motion> {
        let cur = self.cursor;
        match name {
            "h" => {
                let mut to = cur;
                for _ in 0..count {
                    if to > 0 && self.text.as_bytes()[to - 1] != b'\n' {
                        to = b::prev_char(&self.text, to);
                    } else {
                        break;
                    }
                }
                Some(Motion::charwise(to))
            }
            "l" => {
                let mut to = cur;
                for _ in 0..count {
                    if to < self.text.len().saturating_sub(1) && self.text.as_bytes().get(to) != Some(&b'\n') {
                        to = b::next_char(&self.text, to);
                    } else {
                        break;
                    }
                }
                Some(Motion::charwise(to))
            }
            "CaretLeft" | "BS" => {
                let mut to = cur;
                for _ in 0..count {
                    let Some(next) = wrap_left_pos(&self.text, to) else { break };
                    to = next;
                }
                Some(Motion::charwise(to))
            }
            "CaretRight" => {
                let mut to = cur;
                for _ in 0..count {
                    let Some(next) = wrap_right_pos(&self.text, to) else { break };
                    to = next;
                }
                Some(Motion::charwise(to))
            }
            "j" | "k" => {
                let dir = if name == "j" { 1 } else { -1 };
                Some(self.vertical(count, dir))
            }
            "0" => Some(Motion::charwise(b::line_start(&self.text, cur))),
            "^" => Some(Motion::charwise(b::first_non_blank(&self.text, cur))),
            "$" => {
                let mut line = b::line_number(&self.text, cur);
                line = (line + count.saturating_sub(1)).min(b::line_count(&self.text).saturating_sub(1));
                let to = b::last_char_offset(&self.text, b::line_offset(&self.text, line));
                Some(Motion { inclusive: true, ..Motion::charwise(to) })
            }
            "g0" => {
                if let Some(win) = self.hscroll_window() {
                    return Some(Motion::charwise(win.from));
                }
                let to = self.screen_row(cur).map(|(s, _)| s).unwrap_or_else(|| b::line_start(&self.text, cur));
                Some(Motion::charwise(to))
            }
            "g$" => {
                if let Some(win) = self.hscroll_window() {
                    return Some(Motion { inclusive: true, ..Motion::charwise(win.to) });
                }
                let to = self
                    .screen_row(cur)
                    .map(|(_, e)| e)
                    .unwrap_or_else(|| b::last_char_offset(&self.text, cur));
                Some(Motion { inclusive: true, ..Motion::charwise(to) })
            }
            "g^" => {
                let (from, to) = if let Some(win) = self.hscroll_window() {
                    (win.from, win.to)
                } else {
                    self.screen_row(cur)
                        .unwrap_or_else(|| (b::line_start(&self.text, cur), b::last_char_offset(&self.text, cur)))
                };
                let mut k = from;
                while k < to && b::is_blank(b::char_at(&self.text, k)) {
                    k = b::next_char(&self.text, k);
                }
                Some(Motion::charwise(k))
            }
            "gj" | "gk" => {
                let dir = if name == "gj" { 1 } else { -1 };
                if let Some(to) = self.screen_vertical(dir, count) {
                    return Some(Motion::charwise(to));
                }
                Some(self.vertical(count, dir))
            }
            "|" => {
                let s = b::line_start(&self.text, cur);
                let last = b::last_char_offset(&self.text, cur);
                let to = floor_boundary(&self.text, (s + count.saturating_sub(1)).min(last));
                Some(Motion::charwise(to))
            }
            "w" | "W" => {
                let mut to = cur;
                for _ in 0..count {
                    to = b::word_forward(&self.text, to, name == "W");
                }
                let to = to.min(self.text.len().saturating_sub(1));
                Some(Motion::charwise(floor_boundary(&self.text, to)))
            }
            "b" | "B" => {
                let mut to = cur;
                for _ in 0..count {
                    to = b::word_back(&self.text, to, name == "B");
                }
                Some(Motion::charwise(to))
            }
            "e" | "E" => {
                let mut to = cur;
                for _ in 0..count {
                    to = b::word_end(&self.text, to, name == "E");
                }
                Some(Motion { inclusive: true, ..Motion::charwise(to) })
            }
            "}" => {
                let raw = b::paragraph_forward(&self.text, cur, count);
                let to = raw.min(self.text.len().saturating_sub(1));
                Some(Motion {
                    to: floor_boundary(&self.text, to),
                    exclusive: true,
                    end: Some(raw),
                    ..Motion::linewise(to)
                })
            }
            "{" => {
                let to = b::paragraph_back(&self.text, cur, count);
                Some(Motion { exclusive: true, ..Motion::linewise(to) })
            }
            ")" => Some(Motion::charwise(b::sentence_forward(&self.text, cur, count))),
            "(" => Some(Motion::charwise(b::sentence_back(&self.text, cur, count))),
            "%" => {
                let mut k = cur;
                let mut hit = b::match_bracket(&self.text, k);
                if hit.is_none() {
                    let e = b::line_end(&self.text, k);
                    let mut p = k;
                    while p < e {
                        if matches!(b::char_at(&self.text, p), Some('(' | ')' | '[' | ']' | '{' | '}')) {
                            hit = b::match_bracket(&self.text, p);
                            if hit.is_some() {
                                k = p;
                                break;
                            }
                        }
                        p = b::next_char(&self.text, p);
                    }
                }
                let hit = hit?;
                let _ = k;
                Some(Motion { inclusive: true, ..Motion::charwise(hit) })
            }
            "G" => {
                let line = if !self.pending.count.is_empty() && self.pending.count.chars().all(|c| c.is_ascii_digit()) {
                    self.pending.count.parse::<usize>().unwrap_or(1).saturating_sub(1)
                } else {
                    b::line_count(&self.text).saturating_sub(1)
                };
                let line = line.min(b::line_count(&self.text).saturating_sub(1));
                let to = b::first_non_blank(&self.text, b::line_offset(&self.text, line));
                Some(Motion::linewise(to))
            }
            "gg" => {
                let line = if count > 1 { count - 1 } else { 0 };
                let to = b::first_non_blank(&self.text, b::line_offset(&self.text, line));
                Some(Motion::linewise(to))
            }
            "+" | "CR" | "_" => {
                let r = self.vertical(count, 1);
                let to = b::first_non_blank(&self.text, r.to);
                Some(Motion::linewise(to))
            }
            "-" => {
                let r = self.vertical(count, -1);
                let to = b::first_non_blank(&self.text, r.to);
                Some(Motion::linewise(to))
            }
            " " => {
                let mut to = cur;
                for _ in 0..count {
                    let Some(next) = wrap_right_pos(&self.text, to) else { break };
                    to = next;
                }
                Some(Motion::charwise(to))
            }
            "n" | "N" => {
                let Some(pat) = self.last_search.clone() else {
                    self.on_status("no previous pattern", "error");
                    return None;
                };
                let forward = (name == "n") == self.last_search_forward;
                self.search_motion(&pat, forward, count)
            }
            "*" | "#" => {
                let word = self.word_under_cursor()?;
                let escaped = escape_regex(&word);
                self.last_search = Some(format!("\\b{escaped}\\b"));
                self.last_search_forward = name == "*";
                let pat = self.last_search.clone().unwrap();
                self.search_motion(&pat, name == "*", count)
            }
            "H" | "M" | "L" => {
                let Some(vp) = self.viewport() else {
                    self.on_status("no viewport on this host", "error");
                    return None;
                };
                let here = self.point(cur);
                let row = match name {
                    "H" => vp.top as isize + count as isize - 1,
                    "L" => vp.top as isize + vp.height as isize - count as isize,
                    _ => vp.top as isize + (vp.height / 2) as isize,
                };
                if let Some(landing) = self.row_landing(row, here.map_or(0.0, |p| p.x)) {
                    return Some(Motion::linewise(landing));
                }
                let last_line = b::line_count(&self.text).saturating_sub(1);
                let line = row.clamp(0, last_line as isize) as usize;
                let to = b::first_non_blank(&self.text, b::line_offset(&self.text, line));
                Some(Motion::linewise(to))
            }
            "/" | "?" => {
                self.prompt = Some("search");
                self.prompt_direction = name.chars().next().unwrap_or('/');
                None
            }
            _ => None,
        }
    }

    fn search_motion(&mut self, pattern: &str, forward: bool, count: usize) -> Option<Motion> {
        let re = match ex::compile_pattern(pattern, self.options.ignorecase) {
            Ok(r) => r,
            Err(err) => {
                self.on_status(format!("bad pattern: {err}"), "error");
                return None;
            }
        };
        let text = self.text.clone();
        let mut pos = self.cursor;
        for _ in 0..count {
            let mut found: Option<usize> = None;
            if forward {
                for m in re.find_iter(&text) {
                    if m.start() > pos {
                        found = Some(m.start());
                        break;
                    }
                }
            } else {
                let mut best = None;
                for m in re.find_iter(&text) {
                    if m.start() < pos {
                        best = Some(m.start());
                    } else {
                        break;
                    }
                }
                found = best;
            }
            if found.is_none() {
                // wrapscan
                if forward {
                    found = re.find_iter(&text).next().map(|m| m.start());
                } else {
                    found = re.find_iter(&text).last().map(|m| m.start());
                }
                if found.is_none() {
                    self.on_status(format!("{pattern}: not found"), "error");
                    break;
                }
            }
            pos = found.unwrap();
        }
        Some(Motion::charwise(pos.min(text.len().saturating_sub(1))))
    }

    fn word_under_cursor(&self) -> Option<String> {
        let s = b::line_start(&self.text, self.cursor);
        let e = b::line_end(&self.text, self.cursor);
        let mut a = self.cursor;
        let mut z = self.cursor;
        if !b::is_word_char(b::char_at(&self.text, a)) {
            return None;
        }
        while a > s && b::is_word_char(b::char_at(&self.text, b::prev_char(&self.text, a))) {
            a = b::prev_char(&self.text, a);
        }
        while z < e && b::is_word_char(b::char_at(&self.text, z)) {
            z = b::next_char(&self.text, z);
        }
        Some(self.text[a..z].to_owned())
    }

    fn repeat_find(&mut self, same: bool) -> FeedResult {
        let Some(last) = self.last_find.clone() else {
            self.on_status("no previous f/t", "error");
            return FeedResult::handled();
        };
        let count = self.take_count(1);
        let kind = if same {
            last.kind
        } else {
            match last.kind {
                'f' => 'F',
                'F' => 'f',
                't' => 'T',
                'T' => 't',
                other => other,
            }
        };
        let motion = self.char_motion(kind, last.ch, count);
        if motion.failed {
            self.on_status(format!("character not found: {}", last.ch), "error");
            return FeedResult::handled();
        }
        self.cursor = motion.to.min(self.text.len().saturating_sub(1));
        self.set_desired_col();
        self.last_find = Some(LastFind { kind, ch: last.ch, forward: kind == 'f' || kind == 't' });
        FeedResult::handled()
    }

    fn char_motion(&self, kind: char, ch: char, count: usize) -> Motion {
        let mut pos = self.cursor;
        let forward = kind == 'f' || kind == 't';
        for _ in 0..count {
            let s = b::line_start(&self.text, pos);
            let e = b::line_end(&self.text, pos);
            let mut hit = None;
            if forward {
                let mut p = b::next_char(&self.text, pos);
                while p < e {
                    if b::char_at(&self.text, p) == Some(ch) {
                        hit = Some(p);
                        break;
                    }
                    p = b::next_char(&self.text, p);
                }
            } else {
                let mut p = b::prev_char(&self.text, pos);
                loop {
                    if p < s {
                        break;
                    }
                    if b::char_at(&self.text, p) == Some(ch) {
                        hit = Some(p);
                        break;
                    }
                    if p == 0 {
                        break;
                    }
                    p = b::prev_char(&self.text, p);
                }
            }
            let Some(hit) = hit else {
                return Motion { to: pos, failed: true, ..Motion::charwise(pos) };
            };
            pos = if kind == 't' {
                if forward { b::prev_char(&self.text, hit) } else { b::next_char(&self.text, hit) }
            } else {
                hit
            };
        }
        Motion { inclusive: true, ..Motion::charwise(pos) }
    }

    fn do_motion(&mut self, name: &str) -> FeedResult {
        let count = self.take_count(1);
        let screen_motion = name == "gj" || name == "gk";
        if screen_motion && self.desired_x.is_none() && !self.desire_row_end
            && let Some(p) = self.point(self.cursor)
        {
            self.desired_x = Some(p.x);
        }
        let motion = self.motion(name, count, false);
        self.pending = Pending::default();
        let Some(motion) = motion else { return FeedResult::handled() };
        self.cursor = motion.to.min(self.text.len().saturating_sub(1));
        if name == "$" {
            self.desired_col = Some(usize::MAX);
        } else if line_motion(name) {
            // keep desiredCol
        } else {
            self.set_desired_col();
        }
        if name == "g$" {
            self.desire_row_end = true;
        } else if !screen_motion {
            self.desired_x = None;
            self.desire_row_end = false;
        }
        FeedResult::handled()
    }
}

fn line_motion(name: &str) -> bool {
    matches!(name, "j" | "k" | "+" | "-" | "_" | "CR" | "G" | "gg" | "H" | "M" | "L")
}

fn escape_regex(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if matches!(c, '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

impl Engine {
    // --- operators -----------------------------------------------------------
    fn apply_linewise_operator(&mut self, op: &str, count: usize, keep_cursor: bool) -> FeedResult {
        let text = self.text.clone();
        let start_line = b::line_number(&text, self.cursor);
        let end_line = (start_line + count.saturating_sub(1)).min(b::line_count(&text).saturating_sub(1));
        let from = b::line_offset(&text, start_line);
        let mut to = b::line_end(&text, b::line_offset(&text, end_line));
        if op != "c" && to < text.len() {
            to += 1;
        }
        let reg = self.take_reg();
        self.apply_operator_range(op, from, to, true, true, keep_cursor, reg.as_deref(), false, None)
    }

    fn shift_by_motion(&mut self, motion_name: &str, count: usize, right: bool) -> FeedResult {
        let Some(m) = self.motion(motion_name, count, true) else {
            self.on_status("motion failed", "error");
            return FeedResult::handled();
        };
        if (motion_name == "j" || motion_name == "k") && m.to == self.cursor {
            self.on_status("motion failed", "error");
            return FeedResult::handled();
        }
        let text = self.text.clone();
        let a = self.cursor.min(m.to);
        let z = self.cursor.max(m.to);
        let from = b::line_offset(&text, b::line_number(&text, a));
        let to = b::line_end(&text, b::line_offset(&text, b::line_number(&text, z)));
        self.shift_lines(from, to, right)
    }

    fn apply_operator_to_eol(&mut self, op: &str, count: usize) -> FeedResult {
        let text = self.text.clone();
        let line = b::line_number(&text, self.cursor);
        let last_line = (line + count.saturating_sub(1)).min(b::line_count(&text).saturating_sub(1));
        let from = self.cursor;
        let to = b::line_end(&text, b::line_offset(&text, last_line));
        let reg = self.take_reg();
        self.apply_operator_range(op, from, to, false, true, false, reg.as_deref(), false, None)
    }

    fn operator_with_motion(&mut self, op: &str, name: &str, count: usize, reg: Option<&str>) {
        let mut effective = name.to_owned();
        if op == "c" && (name == "w" || name == "W") {
            let text = self.text.clone();
            let cur = self.cursor;
            let big = name == "W";
            let kind = |ch: Option<char>| -> u8 {
                match ch {
                    None => 0,
                    Some(c) if c.is_whitespace() => 0,
                    Some(c) if big || b::is_word_char(Some(c)) => 1,
                    Some(_) => 2,
                }
            };
            let here = kind(b::char_at(&text, cur));
            let next = kind(b::char_at(&text, b::next_char(&text, cur)));
            if b::is_line_empty(&text, cur) && count == 1 {
                self.enter_insert("c", 1, None);
                return;
            }
            if here != 0 && next == here {
                effective = if big { "E" } else { "e" }.to_owned();
            } else if here != 0 {
                effective = "l".to_owned();
            }
        }
        let mut motion = self.motion(&effective, count, true);
        if motion.is_none() || motion.as_ref().is_some_and(|m| m.failed) {
            self.on_status("motion failed", "error");
            return;
        }
        let mut motion = motion.take().unwrap();
        if (name == "w" || name == "W") && matches!(op, "d" | "y" | "c") {
            let text = self.text.clone();
            let from = b::line_number(&text, self.cursor);
            if let Some(to_line) = motion.to.checked_sub(0).map(|_| b::line_number(&text, motion.to))
                && to_line > from
                && !b::is_line_empty(&text, self.cursor)
            {
                let last = b::last_char_offset(&text, self.cursor);
                motion = Motion { inclusive: true, ..Motion::charwise(last) };
            }
        }
        let _ = reg;
        self.operator_with_motion_result(op, motion, count, reg, &effective);
    }

    fn operator_with_motion_result(&mut self, op: &str, motion: Motion, _count: usize, reg: Option<&str>, name: &str) {
        let text = self.text.clone();
        let cur = self.cursor;
        let linewise = motion.linewise || line_motion(name);
        if linewise {
            let a = cur.min(motion.to);
            let z = cur.max(motion.to);
            let mut from = b::line_offset(&text, b::line_number(&text, a));
            if motion.exclusive {
                let end = motion.end.unwrap_or(z);
                if end >= text.len() {
                    let last_line = b::line_count(&text).saturating_sub(1);
                    if b::line_number(&text, a) == last_line {
                        let _ = self.apply_operator_range(
                            op,
                            from,
                            from.max(text.len().saturating_sub(1)),
                            false,
                            true,
                            false,
                            reg,
                            false,
                            None,
                        );
                        return;
                    }
                    let _ = self.apply_operator_range(op, from, text.len(), true, true, false, reg, false, None);
                    return;
                }
                let to = b::line_offset(&text, b::line_number(&text, end));
                let _ = self.apply_operator_range(op, from, to, true, true, false, reg, false, None);
                return;
            }
            let mut to = b::line_end(&text, b::line_offset(&text, b::line_number(&text, z)));
            if to < text.len() {
                to += 1;
            } else if from > 0 {
                from -= 1;
            }
            let _ = self.apply_operator_range(op, from, to, true, true, false, reg, false, None);
            return;
        }
        let from = cur.min(motion.to);
        let mut to = cur.max(motion.to);
        let crossed = b::line_number(&text, from) != b::line_number(&text, to);
        if motion.inclusive {
            let extended = if to < text.len() && text.as_bytes()[to] != b'\n' {
                b::next_char(&text, to)
            } else {
                to
            };
            if crossed
                && from == b::first_non_blank(&text, from)
                && extended < text.len()
                && text.as_bytes()[extended] == b'\n'
            {
                let last_line = b::line_number(&text, to);
                let _ = self.apply_operator_range(
                    op,
                    b::line_offset(&text, b::line_number(&text, from)),
                    b::line_end(&text, b::line_offset(&text, last_line)) + 1,
                    true,
                    true,
                    false,
                    reg,
                    false,
                    None,
                );
                return;
            }
            to = extended;
            let _ = self.apply_operator_range(op, from, to, false, true, false, reg, false, None);
            return;
        }
        if crossed && to == b::line_start(&text, to) {
            if from == b::first_non_blank(&text, from) {
                let last_line = b::line_number(&text, to).saturating_sub(1);
                let _ = self.apply_operator_range(
                    op,
                    b::line_offset(&text, b::line_number(&text, from)),
                    b::line_end(&text, b::line_offset(&text, last_line)) + 1,
                    true,
                    true,
                    false,
                    reg,
                    false,
                    None,
                );
                return;
            }
            to = b::prev_char(&text, to);
        }
        let _ = self.apply_operator_range(op, from, to, false, true, false, reg, false, None);
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_operator_range(
        &mut self,
        op: &str,
        from: usize,
        to: usize,
        linewise: bool,
        _record: bool,
        _keep_cursor: bool,
        reg: Option<&str>,
        inclusive: bool,
        undoCursor: Option<usize>,
    ) -> FeedResult {
        let text = self.text.clone();
        let mut from = from.min(text.len());
        let mut to = to.max(0).min(text.len());
        if inclusive {
            to = b::next_char(&text, to).min(text.len());
        }
        if op.len() == 2 && op.starts_with('g') {
            return self.apply_case_range(op, from, to);
        }
        let slice = text[from..to].to_owned();
        let before = UndoEntry { text: text.clone(), cursor: undoCursor.unwrap_or(self.cursor) };
        if op == "y" {
            self.store_register(&slice, linewise, reg);
            self.note_change(Change::Op { op: op.to_owned(), from, to, linewise });
            if !linewise {
                self.cursor = from.min(self.text.len().saturating_sub(1));
            }
            return FeedResult { edit: false, ..FeedResult::handled() };
        }
        self.push_undo(before);
        self.store_register(&slice, linewise, reg);
        let mut new_text = String::with_capacity(text.len().saturating_sub(to - from));
        new_text.push_str(&text[..from]);
        new_text.push_str(&text[to..]);
        self.set_text_raw(&new_text, from);
        self.cursor = from.min(self.text.len().saturating_sub(1));
        if linewise {
            let cur = self.cursor.min(self.text.len().saturating_sub(1));
            let ln = b::line_number(&self.text, cur);
            if b::line_number(&self.text, self.cursor) == ln {
                self.cursor = b::first_non_blank(&self.text, b::line_offset(&self.text, ln));
            }
        }
        self.note_change(Change::Op { op: op.to_owned(), from, to, linewise });
        if op == "c" {
            self.enter_insert("c", 1, None);
            return FeedResult { edit: true, enter_insert: true, ..FeedResult::handled() };
        }
        self.set_desired_col();
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    pub fn yank_range(&mut self, from: usize, to: usize, linewise: bool, reg: Option<&str>) {
        let text = self.text.clone();
        let from = from.min(text.len());
        let to = to.min(text.len());
        if from <= to {
            self.store_register(&text[from..to], linewise, reg);
        }
    }

    pub fn delete_range(
        &mut self,
        from: usize,
        to: usize,
        record: bool,
        linewise: bool,
        reg: Option<&str>,
    ) {
        let text = self.text.clone();
        let from = from.min(text.len());
        let to = to.min(text.len());
        if from <= to {
            self.store_register(&text[from..to], linewise, reg);
        }
        self.push_undo(UndoEntry { text: text.clone(), cursor: self.cursor });
        let mut out = String::with_capacity(text.len().saturating_sub(to.saturating_sub(from)));
        out.push_str(&text[..from]);
        out.push_str(&text[to..]);
        self.set_text_raw(&out, from);
        self.cursor = from.min(self.text.len().saturating_sub(1));
        if record {
            self.note_change(Change::Del { count: 1, backwards: false });
        }
    }

    pub fn note_line_change(&mut self, _a: usize, _b: usize, _before: &str) {}

    pub fn bad_register(&self, name: &str) -> Option<String> {
        if name.is_empty() || name == "_" || is_clipboard(Some(name)) || is_named(name) {
            return None;
        }
        Some(format!("E354: Invalid register name: '{name}'"))
    }

    fn store_register(&mut self, slice: &str, linewise: bool, reg: Option<&str>) -> bool {
        match self.registers.write(slice, linewise, reg) {
            Ok(()) => true,
            Err(err) => {
                self.on_status(err, "error");
                false
            }
        }
    }

    fn take_reg(&mut self) -> Option<String> {
        self.pending.reg.take()
    }

    fn text_object(&self, prefix: &str, target: &str) -> Option<TextObjRange> {
        let text = &self.text;
        let cur = self.cursor;
        let inner = prefix == "i";
        let line_s = b::line_start(text, cur);
        let line_e = b::line_end(text, cur);
        if target == "w" || target == "W" {
            let big = target == "W";
            let cls = |ch: Option<char>| -> u8 {
                match ch {
                    None => 0,
                    Some(c) if c.is_whitespace() => 0,
                    Some(c) if big || b::is_word_char(Some(c)) => 1,
                    Some(_) => 2,
                }
            };
            let kind = cls(b::char_at(text, cur));
            let mut a = cur;
            let mut z = cur;
            if kind == 0 {
                while a > line_s && cls(b::char_at(text, b::prev_char(text, a))) == 0 {
                    a = b::prev_char(text, a);
                }
                while z < line_e && cls(b::char_at(text, z)) == 0 {
                    z = b::next_char(text, z);
                }
                return Some(TextObjRange { from: a, to: z, inclusive: false, linewise: false });
            }
            while a > line_s && cls(b::char_at(text, b::prev_char(text, a))) == kind {
                a = b::prev_char(text, a);
            }
            while z < line_e && cls(b::char_at(text, z)) == kind {
                z = b::next_char(text, z);
            }
            if inner {
                return Some(TextObjRange { from: a, to: z, inclusive: false, linewise: false });
            }
            while z < line_e && cls(b::char_at(text, z)) == 0 {
                z = b::next_char(text, z);
            }
            return Some(TextObjRange { from: a, to: z, inclusive: false, linewise: false });
        }
        if matches!(target, "\"" | "'" | "`") {
            let quote = target.chars().next().unwrap();
            let mut a = None;
            let mut z = None;
            let mut p = line_s;
            while p < line_e {
                if b::char_at(text, p) == Some(quote) {
                    if a.is_none() {
                        a = Some(p);
                    } else {
                        z = Some(p);
                        break;
                    }
                }
                p = b::next_char(text, p);
            }
            let (Some(a), Some(z)) = (a, z) else { return None };
            if cur < a || cur > z + 1 {
                return None;
            }
            if inner {
                return Some(TextObjRange { from: b::next_char(text, a), to: z, inclusive: false, linewise: false });
            }
            let mut to = b::next_char(text, z);
            while to < line_e && matches!(b::char_at(text, to), Some(' ' | '\t')) {
                to = b::next_char(text, to);
            }
            return Some(TextObjRange { from: a, to, inclusive: false, linewise: false });
        }
        let open_close = match target {
            "(" | ")" => Some(('(', ')')),
            "[" | "]" => Some(('[', ']')),
            "{" | "}" => Some(('{', '}')),
            "<" | ">" => Some(('<', '>')),
            _ => None,
        };
        if let Some((open, close)) = open_close {
            let mut start: Option<usize> = None;
            if b::char_at(text, cur) == Some(open) {
                start = Some(cur);
            }
            if start.is_none() {
                let mut depth = 0usize;
                let mut p = b::prev_char(text, cur);
                loop {
                    if let Some(c) = b::char_at(text, p) {
                        if c == close {
                            depth += 1;
                        } else if c == open {
                            if depth > 0 {
                                depth -= 1;
                            } else {
                                start = Some(p);
                                break;
                            }
                        }
                    }
                    if p == 0 {
                        break;
                    }
                    p = b::prev_char(text, p);
                }
            }
            if start.is_none() {
                let mut p = cur;
                while p < text.len() {
                    if b::char_at(text, p) == Some(open) {
                        start = Some(p);
                        break;
                    }
                    p = b::next_char(text, p);
                }
            }
            let start = start?;
            let end = b::match_bracket(text, start)?;
            if end < cur {
                return None;
            }
            if !inner {
                return Some(TextObjRange {
                    from: start,
                    to: b::next_char(text, end),
                    inclusive: false,
                    linewise: false,
                });
            }
            let mut from = b::next_char(text, start);
            let to = end;
            if b::char_at(text, from) == Some('\n') {
                from = b::next_char(text, from);
            }
            if from > to {
                return None;
            }
            return Some(TextObjRange { from, to, inclusive: false, linewise: false });
        }
        if target == "p" {
            let start_line = b::line_number(text, cur);
            let mut a = start_line;
            let mut z = start_line;
            while a > 0 && !b::is_line_empty(text, b::line_offset(text, a - 1)) {
                a -= 1;
            }
            while z < b::line_count(text).saturating_sub(1) && !b::is_line_empty(text, b::line_offset(text, z + 1)) {
                z += 1;
            }
            let from = b::line_offset(text, a);
            let mut to = b::line_end(text, b::line_offset(text, z));
            if to < text.len() {
                to += 1;
            }
            return Some(TextObjRange { from, to, inclusive: false, linewise: true });
        }
        if target == "e" {
            return Some(TextObjRange { from: 0, to: text.len(), inclusive: false, linewise: false });
        }
        None
    }

    // --- undo ----------------------------------------------------------------
    fn push_undo(&mut self, snapshot: UndoEntry) {
        if self.undo_block.is_none() {
            self.undo_block = Some(snapshot);
        }
    }

    fn close_undo(&mut self) {
        let Some(block) = self.undo_block.take() else { return };
        if block.text == self.text {
            return;
        }
        self.undo_stack.push(block);
        if self.undo_stack.len() > 500 {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
    }

    fn delete_chars(&mut self, count: usize, backwards: bool) -> FeedResult {
        let text = self.text.clone();
        let before = UndoEntry { text: text.clone(), cursor: self.cursor };
        let cur = self.cursor;
        let mut from = cur;
        let mut to = cur;
        if backwards {
            let ls = b::line_start(&text, cur);
            for _ in 0..count {
                if from <= ls {
                    break;
                }
                from = b::prev_char(&text, from);
            }
        } else {
            let last = b::last_char_offset(&text, cur);
            for _ in 0..count {
                if to > last {
                    break;
                }
                to = b::next_char(&text, to);
            }
            if to > last {
                to = b::line_end(&text, cur).min(text.len());
            }
        }
        if from == to {
            return FeedResult::handled();
        }
        let slice = text[from..to].to_owned();
        self.push_undo(before);
        let reg = self.take_reg();
        self.store_register(&slice, false, reg.as_deref());
        let mut out = String::new();
        out.push_str(&text[..from]);
        out.push_str(&text[to..]);
        self.set_text_raw(&out, from);
        let at = from.min(self.text.len().saturating_sub(1));
        self.cursor = b::clamp_to_line_end(&self.text, at, at);
        self.set_desired_col();
        self.note_change(Change::Del { count, backwards });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn typed_char(key: &str) -> String {
        match key {
            "CR" => "\n".into(),
            "Tab" => "\t".into(),
            other => other.to_owned(),
        }
    }

    fn replace_chars(&mut self, count: usize, ch: &str) -> FeedResult {
        let text = self.text.clone();
        let cur = self.cursor;
        let ch = Self::typed_char(ch);
        if text.is_empty() || b::is_line_empty(&text, cur) {
            return FeedResult::handled();
        }
        let last = b::last_char_offset(&text, cur);
        let mut to = cur;
        for _ in 0..count {
            if to > last {
                break;
            }
            to = b::next_char(&text, to);
        }
        let n = text[cur..to.min(text.len())].chars().count();
        let repl = if ch == "\n" { "\n".to_owned() } else { ch.repeat(n.max(1)) };
        self.push_undo(UndoEntry { text: text.clone(), cursor: cur });
        let mut out = String::new();
        out.push_str(&text[..cur]);
        out.push_str(&repl);
        out.push_str(&text[to.min(text.len())..]);
        self.set_text_raw(&out, cur);
        let extra = if repl == "\n" { repl.len() } else { repl.len().saturating_sub(1) };
        self.cursor = cur.max((cur + extra).min(self.text.len().saturating_sub(1)));
        self.note_change(Change::Replace { count, ch });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn toggle_case(&mut self, count: usize) -> FeedResult {
        let text = self.text.clone();
        let cur = self.cursor;
        let last = b::last_char_offset(&text, cur);
        let mut out = text.clone();
        let mut at = cur;
        let mut flipped = 0usize;
        for _ in 0..count {
            if let Some(ch) = b::char_at(&out, at) {
                let upper: String = ch.to_uppercase().collect();
                let next = if ch.to_string() == upper { ch.to_lowercase().collect::<String>() } else { upper };
                if next != ch.to_string() {
                    out.replace_range(at..at + ch.len_utf8(), &next);
                    if next.len() == ch.len_utf8() {
                        // offsets stay stable for single-char mappings
                    }
                    flipped += 1;
                }
            }
            if at >= last {
                break;
            }
            at = b::next_char(&out, at);
        }
        self.cursor = at.min(out.len().saturating_sub(1));
        if flipped == 0 {
            return FeedResult::handled();
        }
        self.push_undo(UndoEntry { text, cursor: cur });
        self.set_text_from_ex(&out, self.cursor);
        self.note_change(Change::Tilde { count });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn join_pair(&self, out: &str, ln: usize) -> Option<(String, usize)> {
        let target = b::line_offset(out, ln);
        let e = b::line_end(out, target);
        let next_start = e + 1;
        if next_start > out.len() {
            return None;
        }
        let next_end = b::line_end(out, next_start);
        let raw = &out[next_start..next_end];
        if raw.trim().is_empty() {
            let mut new_out = String::new();
            new_out.push_str(&out[..e]);
            new_out.push_str(&out[next_end..]);
            return Some((new_out, e));
        }
        let next = raw.trim_start_matches([' ', '\t']);
        let first = &out[target..e];
        let sep = if first.is_empty() || first.ends_with([' ', '\t']) { "" } else { " " };
        let mut new_out = String::new();
        new_out.push_str(&out[..e]);
        new_out.push_str(sep);
        new_out.push_str(next);
        new_out.push_str(&out[next_end..]);
        Some((new_out, e))
    }

    fn join_lines(&mut self, count: usize) -> FeedResult {
        let text = self.text.clone();
        let cur = self.cursor;
        let line = b::line_number(&text, cur);
        if line >= b::line_count(&text).saturating_sub(1) {
            return FeedResult::handled();
        }
        self.push_undo(UndoEntry { text: text.clone(), cursor: cur });
        let mut out = text.clone();
        let mut join_at = None;
        let joins = count.saturating_sub(1).max(1);
        for _ in 0..joins {
            if line >= b::line_count(&out).saturating_sub(1) {
                break;
            }
            let Some((next, at)) = self.join_pair(&out, line) else { break };
            out = next;
            join_at = Some(at);
        }
        let Some(join_at) = join_at else { return FeedResult::handled() };
        self.set_text_raw(&out, join_at);
        self.cursor = join_at.min(self.text.len().saturating_sub(1));
        self.note_change(Change::Join { count });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn adjust_number(&mut self, delta: isize) -> FeedResult {
        let text = self.text.clone();
        let ls = b::line_start(&text, self.cursor);
        let le = b::line_end(&text, self.cursor);
        let line = &text[ls..le];
        let Some(spot) = self.number_at(line, self.cursor - ls) else {
            self.on_status("no number under or after the cursor", "error");
            return FeedResult::handled();
        };
        let Some(next) = Self::increment(&spot, delta) else {
            self.on_status("cannot change this number", "error");
            return FeedResult::handled();
        };
        self.push_undo(UndoEntry { text: text.clone(), cursor: self.cursor });
        let mut out = String::new();
        out.push_str(&text[..ls]);
        out.push_str(&line[..spot.from]);
        out.push_str(&next);
        out.push_str(&line[spot.to..]);
        out.push_str(&text[le..]);
        self.set_text_raw(&out, self.cursor);
        self.cursor = ls + spot.from + next.len().saturating_sub(1);
        self.note_change(Change::Adjust { delta });
        self.set_desired_col();
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn number_at(&self, line: &str, cur: usize) -> Option<NumberSpot> {
        let bytes = line.as_bytes();
        let mut next: Option<NumberSpot> = None;
        let mut i = 0usize;
        while i < bytes.len() {
            let sign_start = i;
            let mut j = i;
            if matches!(bytes.get(j), Some(b'+' | b'-')) {
                j += 1;
            }
            let body_start = j;
            if j < bytes.len() && bytes[j] == b'0' {
                if j + 1 < bytes.len() && matches!(bytes[j + 1], b'x' | b'X') {
                    let mut k = j + 2;
                    while k < bytes.len() && (bytes[k] as char).is_ascii_hexdigit() {
                        k += 1;
                    }
                    if k > j + 2 {
                        let spot = NumberSpot {
                            from: sign_start,
                            to: k,
                            sign: line[sign_start..body_start].to_owned(),
                            body: line[body_start..k].to_owned(),
                        };
                        if cur >= spot.from && cur < spot.to {
                            return Some(spot);
                        }
                        if next.is_none() && spot.from >= cur {
                            next = Some(spot);
                        }
                        i = k;
                        continue;
                    }
                }
                if j + 1 < bytes.len() && matches!(bytes[j + 1], b'b' | b'B') {
                    let mut k = j + 2;
                    while k < bytes.len() && matches!(bytes[k], b'0' | b'1') {
                        k += 1;
                    }
                    if k > j + 2 {
                        let spot = NumberSpot {
                            from: sign_start,
                            to: k,
                            sign: line[sign_start..body_start].to_owned(),
                            body: line[body_start..k].to_owned(),
                        };
                        if cur >= spot.from && cur < spot.to {
                            return Some(spot);
                        }
                        if next.is_none() && spot.from >= cur {
                            next = Some(spot);
                        }
                        i = k;
                        continue;
                    }
                }
                let mut k = j;
                while k < bytes.len() && matches!(bytes[k], b'0'..=b'7') {
                    k += 1;
                }
                if k > j + 1 && (k >= bytes.len() || !bytes[k].is_ascii_digit()) {
                    let spot = NumberSpot {
                        from: sign_start,
                        to: k,
                        sign: line[sign_start..body_start].to_owned(),
                        body: line[body_start..k].to_owned(),
                    };
                    if cur >= spot.from && cur < spot.to {
                        return Some(spot);
                    }
                    if next.is_none() && spot.from >= cur {
                        next = Some(spot);
                    }
                    i = k;
                    continue;
                }
            }
            if j < bytes.len() && bytes[j].is_ascii_digit() {
                let mut k = j;
                while k < bytes.len() && bytes[k].is_ascii_digit() {
                    k += 1;
                }
                let spot = NumberSpot {
                    from: sign_start,
                    to: k,
                    sign: line[sign_start..body_start].to_owned(),
                    body: line[body_start..k].to_owned(),
                };
                if cur >= spot.from && cur < spot.to {
                    return Some(spot);
                }
                if next.is_none() && spot.from >= cur {
                    next = Some(spot);
                }
                i = k;
                continue;
            }
            i += 1;
        }
        next
    }

    fn increment(spot: &NumberSpot, delta: isize) -> Option<String> {
        let body = &spot.body;
        let hex = body.starts_with("0x") || body.starts_with("0X");
        let bin = body.starts_with("0b") || body.starts_with("0B");
        let oct = !hex && !bin && body.len() > 1 && body.starts_with('0') && body[1..].bytes().all(|b| matches!(b, b'0'..=b'7'));
        if hex || bin || oct {
            let (prefix, digits, radix) = if hex {
                (&body[..2], &body[2..], 16u32)
            } else if bin {
                (&body[..2], &body[2..], 2u32)
            } else {
                ("0", &body[1..], 8u32)
            };
            let mut value = u64::from_str_radix(digits, radix).ok()?;
            value = value.wrapping_add(delta as i64 as u64);
            let rendered = match radix {
                16 => format!("{value:x}"),
                2 => format!("{value:b}"),
                _ => format!("{value:o}"),
            };
            let padded = if rendered.len() < digits.len() {
                format!("{}{}", "0".repeat(digits.len() - rendered.len()), rendered)
            } else {
                rendered
            };
            return Some(format!("{prefix}{padded}"));
        }
        if !body.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let parsed = body.parse::<i128>().ok()?;
        let signed = if spot.sign == "-" { -parsed } else { parsed };
        let value = signed + delta as i128;
        let abs = value.unsigned_abs().to_string();
        if value < 0 {
            Some(format!("-{abs}"))
        } else if spot.sign == "+" {
            Some(format!("+{abs}"))
        } else {
            Some(abs)
        }
    }

    fn shift(&mut self, count: usize, right: bool) -> FeedResult {
        let start_line = b::line_number(&self.text, self.cursor);
        let last = start_line
            .saturating_add(count.saturating_sub(1))
            .min(b::line_count(&self.text).saturating_sub(1));
        let from = b::line_offset(&self.text, start_line);
        let to = b::line_end(&self.text, b::line_offset(&self.text, last));
        self.shift_lines(from, to, right)
    }

    fn shift_lines(&mut self, from: usize, to: usize, right: bool) -> FeedResult {
        let text = self.text.clone();
        let start_line = b::line_number(&text, from);
        let end_line = b::line_number(&text, to.min(text.len().saturating_sub(1)));
        let unit = if self.options.expandtab { " ".repeat(self.options.shiftwidth) } else { "\t".to_owned() };
        let mut lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
        self.push_undo(UndoEntry { text: text.clone(), cursor: self.cursor });
        for n in start_line..=end_line {
            if let Some(line) = lines.get_mut(n) {
                if line.is_empty() {
                    continue;
                }
                if right {
                    *line = format!("{unit}{line}");
                } else if line.starts_with('\t') {
                    line.remove(0);
                } else {
                    let spaces = line.bytes().take_while(|b| *b == b' ').take(self.options.shiftwidth).count();
                    line.drain(..spaces);
                }
            }
        }
        let out = lines.join("\n");
        self.set_text_raw(&out, self.cursor);
        self.cursor = b::first_non_blank(&self.text, b::line_offset(&self.text, start_line));
        self.note_change(Change::Shift { count: 1, right });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn case_char(c: char, op: &str) -> String {
        let one = |s: String| -> String {
            if s.chars().count() == 1 { s } else { c.to_string() }
        };
        match op {
            "gU" => one(c.to_uppercase().collect()),
            "gu" => one(c.to_lowercase().collect()),
            "g?" => {
                let code = c as u32;
                if (0x61..=0x7a).contains(&code) {
                    char::from_u32(((code - 0x61 + 13) % 26) + 0x61).unwrap_or(c).to_string()
                } else if (0x41..=0x5a).contains(&code) {
                    char::from_u32(((code - 0x41 + 13) % 26) + 0x41).unwrap_or(c).to_string()
                } else {
                    c.to_string()
                }
            }
            _ => {
                let lower: String = c.to_lowercase().collect();
                if lower != c.to_string() {
                    return if lower.chars().count() == 1 { lower } else { c.to_string() };
                }
                let upper: String = c.to_uppercase().collect();
                if upper != c.to_string() && upper.chars().count() == 1 { upper } else { c.to_string() }
            }
        }
    }

    fn apply_case_range(&mut self, op: &str, from: usize, to: usize) -> FeedResult {
        let text = self.text.clone();
        let from = from.min(text.len());
        let to = to.max(from).min(text.len());
        let slice = &text[from..to];
        let out: String = slice.chars().map(|c| Self::case_char(c, op)).collect();
        if out == slice {
            return FeedResult { edit: false, ..FeedResult::handled() };
        }
        self.push_undo(UndoEntry { text: text.clone(), cursor: from });
        let mut new_text = String::new();
        new_text.push_str(&text[..from]);
        new_text.push_str(&out);
        new_text.push_str(&text[to..]);
        self.set_text_raw(&new_text, from);
        self.cursor = from.min(self.text.len().saturating_sub(1));
        self.set_desired_col();
        self.note_change(Change::Op { op: op.to_owned(), from, to, linewise: false });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn apply_case_linewise(&mut self, op: &str, count: usize) -> FeedResult {
        let text = self.text.clone();
        let line = b::line_number(&text, self.cursor);
        let last = (line + count.saturating_sub(1)).min(b::line_count(&text).saturating_sub(1));
        let from = b::line_offset(&text, line);
        let to = b::line_end(&text, b::line_offset(&text, last));
        self.apply_case_range(op, from, to)
    }

    fn put(&mut self, count: usize, before: bool) -> FeedResult {
        let asked = self.take_reg();
        let reg = self.registers.read(asked.as_deref());
        let Some(reg) = reg.filter(|r| !r.text.is_empty()) else {
            let msg = if is_clipboard(asked.as_deref()) {
                "system clipboard unavailable in this host"
            } else {
                "register empty"
            };
            self.on_status(msg, "error");
            return FeedResult::handled();
        };
        let text = self.text.clone();
        let cur = self.cursor;
        self.push_undo(UndoEntry { text: text.clone(), cursor: cur });
        let payload = reg.text.repeat(count.max(1));
        if reg.linewise {
            let line = b::line_number(&text, cur);
            let start = if before {
                b::line_offset(&text, line)
            } else {
                let s = b::line_offset(&text, line);
                s + (b::line_end(&text, s) - s) + 1
            };
            let insert_at = if before { start } else { start.min(text.len()) }.min(text.len());
            let payload = if payload.ends_with('\n') { payload } else { format!("{payload}\n") };
            let needs_newline = insert_at > 0 && text.as_bytes().get(insert_at - 1) != Some(&b'\n');
            let stripped = payload.strip_suffix('\n').unwrap_or(&payload);
            let mut out = String::new();
            out.push_str(&text[..insert_at]);
            if needs_newline {
                out.push('\n');
            }
            out.push_str(stripped);
            out.push('\n');
            out.push_str(&text[insert_at..]);
            self.set_text_raw(&out, insert_at);
            self.cursor = b::first_non_blank(&self.text, (insert_at + usize::from(needs_newline)).min(self.text.len().saturating_sub(1)));
        } else {
            let insert_at = if before || b::is_line_empty(&text, cur) {
                cur
            } else {
                b::next_char(&text, cur).min(text.len())
            };
            let mut out = String::new();
            out.push_str(&text[..insert_at]);
            out.push_str(&payload);
            out.push_str(&text[insert_at..]);
            self.set_text_raw(&out, insert_at);
            self.cursor = if payload.contains('\n') {
                insert_at
            } else {
                insert_at.saturating_add(payload.len()).saturating_sub(1).min(self.text.len().saturating_sub(1))
            };
        }
        self.note_change(Change::Put { count, before });
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn undo(&mut self) -> FeedResult {
        let Some(prev) = self.undo_stack.pop() else {
            self.on_status("already at oldest change", "error");
            return FeedResult::handled();
        };
        self.redo_stack.push(UndoEntry { text: self.text.clone(), cursor: self.cursor });
        self.set_text_raw(&prev.text, prev.cursor);
        self.cursor = prev.cursor.min(prev.text.len().saturating_sub(1));
        self.note_status("");
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn redo(&mut self) -> FeedResult {
        let Some(next) = self.redo_stack.pop() else {
            self.on_status("already at newest change", "error");
            return FeedResult::handled();
        };
        self.undo_stack.push(UndoEntry { text: self.text.clone(), cursor: self.cursor });
        self.set_text_raw(&next.text, next.cursor);
        self.cursor = next.cursor.min(next.text.len().saturating_sub(1));
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn restore_line(&mut self) -> FeedResult {
        let Some(snap) = self.line_snapshot.clone() else {
            self.on_status("no line change to restore", "error");
            return FeedResult::handled();
        };
        let text = self.text.clone();
        if snap.line >= b::line_count(&text) {
            self.on_status("no line change to restore", "error");
            return FeedResult::handled();
        }
        let col = snap.col;
        self.push_undo(UndoEntry { text: text.clone(), cursor: self.cursor });
        let mut lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
        if let Some(line) = lines.get_mut(snap.line) {
            *line = snap.text;
        }
        let out = lines.join("\n");
        self.set_text_raw(&out, self.cursor);
        let at = b::line_offset(&self.text, snap.line);
        self.cursor = b::clamp_to_line_end(&self.text, at, at + col.max(0));
        self.line_snapshot = None;
        self.close_undo();
        FeedResult { edit: true, ..FeedResult::handled() }
    }
}

#[derive(Clone, Debug)]
struct NumberSpot {
    from: usize,
    to: usize,
    sign: String,
    body: String,
}

impl Engine {
    // --- insert mode ---------------------------------------------------------
    fn enter_insert(&mut self, kind: &str, count: usize, at: Option<usize>) -> FeedResult {
        let text = self.text.clone();
        let cur = self.cursor;
        let max = text.len().saturating_sub(1);
        let entry = if let Some(at) = at {
            at.min(max)
        } else {
            match kind {
                "a" => {
                    if cur < max && text.as_bytes().get(cur) != Some(&b'\n') { b::next_char(&text, cur) } else { cur }
                }
                "I" => b::first_non_blank(&text, cur),
                "A" => b::line_end(&text, cur),
                _ => cur,
            }
        };
        self.push_undo(UndoEntry { text: text.clone(), cursor: entry });
        self.line_snapshot = Some(LineSnapshot {
            line: b::line_number(&text, entry),
            text: b::line_text(&text, entry),
            col: entry - b::line_start(&text, entry),
        });
        self.mode = Mode::Insert;
        self.visual_replace_origin = false;
        self.replace_session = None;
        self.pending = Pending::default();
        match kind {
            "o" => {
                let e = b::line_end(&text, cur);
                let mut out = String::new();
                out.push_str(&text[..e]);
                out.push('\n');
                out.push_str(&text[e..]);
                self.set_text_raw(&out, e + 1);
                self.cursor = e + 1;
            }
            "O" => {
                let s = b::line_start(&text, cur);
                let mut out = String::new();
                out.push_str(&text[..s]);
                out.push('\n');
                out.push_str(&text[s..]);
                self.set_text_raw(&out, s);
                self.cursor = s;
            }
            "R" => {
                let host = self.host_text();
                self.replace_session = Some(ReplaceSession {
                    at: entry.min(host.len()),
                    snap: host,
                    typed: String::new(),
                });
            }
            _ => self.cursor = entry,
        }
        self.insert_entry = Some(InsertEntry {
            kind: kind.to_owned(),
            start: cur,
            text_before: self.text.clone(),
            cursor_before: cur,
            count,
            ins_start: self.cursor,
        });
        FeedResult { edit: true, enter_insert: true, ..FeedResult::handled() }
    }

    fn insert_key(&mut self, key: &str) -> FeedResult {
        if self.insert_reg_pending {
            self.insert_reg_pending = false;
            return self.insert_register(key);
        }
        if key == "Insert" {
            if self.replace_session.is_some() {
                self.replace_session = None;
            } else {
                let host = self.host_text();
                self.replace_session = Some(ReplaceSession {
                    at: self.cursor.min(host.len()),
                    snap: host,
                    typed: String::new(),
                });
            }
            return FeedResult::handled();
        }
        if key == "C-r" {
            self.insert_reg_pending = true;
            return FeedResult::handled();
        }
        if key == "Esc" {
            let entry = self.insert_entry.take();
            self.insert_reg_pending = false;
            self.replace_session = None;
            self.mode = Mode::Normal;
            let mut repeated = false;
            if let Some(entry) = &entry {
                let inserted = self.contiguous_insert(entry);
                let repeats_even_when_empty = entry.kind == "o" || entry.kind == "O";
                if entry.count > 1 && (!inserted.is_empty() || repeats_even_when_empty) {
                    repeated = self.repeat_insert(entry, &inserted);
                }
                self.note_change(Change::Insert { entry: entry.kind.clone(), inserted });
            }
            if !repeated && self.cursor > 0 {
                let p = b::prev_char(&self.text, self.cursor);
                if b::char_at(&self.text, p) != Some('\n') {
                    self.cursor = p;
                }
            }
            return FeedResult::handled();
        }
        if key == "BS" && self.replace_session.is_some() {
            return self.replace_backspace();
        }
        if key == "C-w" {
            return self.insert_backspace_word();
        }
        if key == "C-u" {
            return self.insert_backspace_line();
        }
        FeedResult::unhandled()
    }

    fn replace_backspace(&mut self) -> FeedResult {
        let Some(session) = self.replace_session.clone() else {
            return FeedResult::unhandled();
        };
        if !session.typed.is_empty() {
            let text = self.text.clone();
            let cur = self.cursor;
            self.push_undo(UndoEntry { text, cursor: cur });
            let mut typed = session.typed;
            let keep = typed.char_indices().next_back().map_or(0, |(i, _)| i);
            typed.truncate(keep);
            self.replace_session = Some(ReplaceSession { typed, ..session });
            self.rebuild_replace();
            self.set_desired_col();
            return FeedResult { edit: true, ..FeedResult::handled() };
        }
        if self.cursor == 0 {
            return FeedResult::handled();
        }
        let target = b::prev_char(&self.text, self.cursor);
        self.replace_move_cursor(target)
    }

    fn replace_move_cursor(&mut self, target: usize) -> FeedResult {
        let max = self.text.len().saturating_sub(1);
        let at = target.min(max);
        if at == self.cursor {
            return FeedResult::handled();
        }
        self.cursor = at;
        self.finalize_replace_run();
        self.set_desired_col();
        FeedResult::handled()
    }

    fn replace_word_back_target(&self) -> Option<usize> {
        let t = &self.text;
        let cur = self.cursor;
        if cur == 0 {
            return None;
        }
        let ls = b::line_start(t, cur);
        let target = if cur == ls {
            b::prev_char(t, cur)
        } else {
            b::word_back_floor(t, cur, false, ls)
        };
        if target < cur { Some(target) } else { None }
    }

    fn replace_line_back_target(&self) -> Option<usize> {
        let t = &self.text;
        let cur = self.cursor;
        if cur == 0 {
            return None;
        }
        let ls = b::line_start(t, cur);
        let target = if cur == ls { b::prev_char(t, cur) } else { ls };
        if target < cur { Some(target) } else { None }
    }

    fn insert_start(&self) -> usize {
        self.insert_entry.as_ref().map_or(self.cursor, |e| e.ins_start)
    }

    fn insert_backspace_word(&mut self) -> FeedResult {
        if let Some(session) = self.replace_session.clone()
            && session.typed.is_empty()
        {
            let Some(target) = self.replace_word_back_target() else {
                return FeedResult::handled();
            };
            return self.replace_move_cursor(target);
        }
        let t = self.text.clone();
        let cur = self.cursor;
        let ins = self.insert_start();
        if cur == 0 {
            return FeedResult::handled();
        }
        let ls = b::line_start(&t, cur);
        let mut from = if cur == ls {
            b::prev_char(&t, cur)
        } else {
            b::word_back_floor(&t, cur, false, ls)
        };
        if from < ins && cur > ins {
            from = ins.max(ls);
        }
        if from >= cur {
            return FeedResult::handled();
        }
        self.insert_delete(from, cur)
    }

    fn insert_backspace_line(&mut self) -> FeedResult {
        if let Some(session) = self.replace_session.clone()
            && session.typed.is_empty()
        {
            let Some(target) = self.replace_line_back_target() else {
                return FeedResult::handled();
            };
            return self.replace_move_cursor(target);
        }
        let cur = self.cursor;
        let ins = self.insert_start();
        if cur == 0 {
            return FeedResult::handled();
        }
        let ls = b::line_start(&self.text, cur);
        let mut stop = if cur == ls {
            b::prev_char(&self.text, cur)
        } else if cur > ins {
            ins.max(ls)
        } else {
            ls
        };
        if stop < ins && cur > ins {
            stop = ins.max(ls);
        }
        if stop >= cur {
            return FeedResult::handled();
        }
        self.insert_delete(stop, cur)
    }

    fn insert_delete(&mut self, mut from: usize, to: usize) -> FeedResult {
        let text = self.text.clone();
        let cur = self.cursor;
        self.push_undo(UndoEntry { text: text.clone(), cursor: cur });
        if let Some(mut session) = self.replace_session.clone() {
            if from < session.at {
                from = session.at;
            }
            if from >= to {
                return FeedResult::handled();
            }
            let remove = to - from;
            let take = session.typed.len().saturating_sub(remove);
            let take = floor_boundary(&session.typed, take);
            session.typed.truncate(take);
            self.replace_session = Some(session);
            self.rebuild_replace();
        } else {
            let mut out = String::new();
            out.push_str(&text[..from.min(text.len())]);
            out.push_str(&text[to.min(text.len())..]);
            self.set_text_raw(&out, from);
            self.cursor = from.min(self.text.len().saturating_sub(1));
        }
        self.set_desired_col();
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn replace_consumed(&self) -> usize {
        match &self.replace_session {
            Some(session) => self.replace_consumed_with(session),
            None => 0,
        }
    }

    fn rebuild_replace(&mut self) {
        let Some(session) = self.replace_session.clone() else { return };
        let consumed = self.replace_consumed();
        let at = session.at.min(session.snap.len());
        let end = (at + consumed).min(session.snap.len());
        let rebuilt = format!("{}{}{}", &session.snap[..at], session.typed, &session.snap[end..]);
        let cursor = at + session.typed.len();
        self.set_text(&b::from_field(&rebuilt), cursor);
    }

    fn insert_register(&mut self, name: &str) -> FeedResult {
        let asked = if name == "\"" { None } else { Some(name) };
        if let Some(asked) = asked
            && !is_clipboard(Some(asked))
            && asked != "_"
            && !is_named(asked)
        {
            self.on_status(format!("unsupported register: {name}"), "error");
            return FeedResult::handled();
        }
        let reg = self.registers.read(asked);
        let Some(reg) = reg.filter(|r| !r.text.is_empty()) else {
            let msg = if is_clipboard(asked) {
                "system clipboard unavailable in this host"
            } else {
                "register empty"
            };
            self.on_status(msg, "error");
            return FeedResult::handled();
        };
        FeedResult { insert_text: Some(reg.text), ..FeedResult::handled() }
    }

    fn repeat_insert(&mut self, entry: &InsertEntry, inserted: &str) -> bool {
        let count = entry.count;
        if entry.kind == "o" || entry.kind == "O" {
            for _ in 1..count {
                let t = self.text.clone();
                if entry.kind == "o" {
                    let at = (b::line_end(&t, self.cursor) + 1).min(t.len());
                    let mut out = String::new();
                    out.push_str(&t[..at]);
                    out.push_str(inserted);
                    out.push('\n');
                    out.push_str(&t[at..]);
                    self.set_text_raw(&out, at);
                    self.cursor = at.min(self.text.len().saturating_sub(1));
                } else {
                    let at = b::line_start(&t, self.cursor);
                    let mut out = String::new();
                    out.push_str(&t[..at]);
                    out.push_str(inserted);
                    out.push('\n');
                    out.push_str(&t[at..]);
                    self.set_text_raw(&out, at + inserted.len() + 1);
                    self.cursor = (at + inserted.len() + 1).min(self.text.len().saturating_sub(1));
                }
            }
            return true;
        }
        let t = self.text.clone();
        let end = self.cursor.min(t.len());
        let payload = inserted.repeat(count.saturating_sub(1));
        let mut out = String::new();
        out.push_str(&t[..end]);
        out.push_str(&payload);
        out.push_str(&t[end..]);
        self.set_text_raw(&out, end + payload.len());
        self.cursor = end.saturating_add(payload.len()).saturating_sub(1).min(self.text.len().saturating_sub(1));
        true
    }

    fn contiguous_insert(&self, entry: &InsertEntry) -> String {
        let before = &entry.text_before;
        let after = &self.text;
        let mut a = 0usize;
        while a < before.len() && a < after.len() {
            let cb = b::char_at(before, a);
            let ca = b::char_at(after, a);
            if cb.is_none() || cb != ca {
                break;
            }
            a = b::next_char(before, a);
        }
        let mut bs = 0usize;
        while bs < before.len().saturating_sub(a) && bs < after.len().saturating_sub(a) {
            let pb = b::prev_char(before, before.len() - bs);
            let pa = b::prev_char(after, after.len() - bs);
            if b::char_at(before, pb) != b::char_at(after, pa) {
                break;
            }
            bs = before.len() - pb;
            if bs == 0 {
                break;
            }
        }
        let end_b = before.len().saturating_sub(bs).max(a);
        let end_a = after.len().saturating_sub(bs).max(a);
        if a <= end_a && a <= after.len() && end_a <= after.len() {
            after[a..end_a].to_owned()
        } else {
            let _ = end_b;
            String::new()
        }
    }

    // --- visual mode ---------------------------------------------------------
    fn visual_range(&self) -> (usize, usize, bool) {
        let a = self.visual.as_ref().map_or(0, |v| v.anchor);
        let z = self.cursor;
        if self.mode == Mode::VisualLine {
            let l1 = b::line_number(&self.text, a.min(z));
            let l2 = b::line_number(&self.text, a.max(z));
            let from = b::line_offset(&self.text, l1);
            let mut to = b::line_end(&self.text, b::line_offset(&self.text, l2));
            if to < self.text.len() {
                to += 1;
            }
            return (from, to, true);
        }
        let from = a.min(z);
        let last = a.max(z).min(self.text.len().saturating_sub(1));
        let to = if self.text.as_bytes().get(last) == Some(&b'\n') {
            if last < self.text.len().saturating_sub(1) { b::next_char(&self.text, last) } else { last }
        } else {
            b::line_end(&self.text, last).min(b::next_char(&self.text, last))
        };
        (from, to, false)
    }

    fn visual_replace_chars(&mut self, key: &str) -> FeedResult {
        let ch = Self::typed_char(key);
        let text = self.text.clone();
        let (from, to, _) = self.visual_range();
        let slice = &text[from.min(text.len())..to.min(text.len())];
        let mut out = String::new();
        for c in slice.chars() {
            if c == '\n' {
                out.push(c);
            } else {
                out.push_str(&ch);
            }
        }
        let mut new_text = String::new();
        new_text.push_str(&text[..from.min(text.len())]);
        new_text.push_str(&out);
        new_text.push_str(&text[to.min(text.len())..]);
        self.push_undo(UndoEntry { text: text.clone(), cursor: from });
        self.set_text_raw(&new_text, from);
        self.cursor = from.min(self.text.len().saturating_sub(1));
        self.mode = Mode::Normal;
        self.visual = None;
        self.visual_replace_origin = false;
        self.pending = Pending::default();
        self.set_desired_col();
        FeedResult { edit: true, ..FeedResult::handled() }
    }

    fn visual_key(&mut self, key: &str) -> FeedResult {
        if key == "Esc" {
            if self.visual_replace_origin {
                let cur = self.cursor;
                self.exit_visual_to_replace(cur);
                return FeedResult::handled();
            }
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            self.pending = Pending::default();
            return FeedResult::handled();
        }
        if key == "v" && self.mode == Mode::Visual {
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            return FeedResult::handled();
        }
        if self.pending.text_obj.is_none() && self.pending.awaiting.as_deref() == Some("register") {
            return self.consume_argument("register", key);
        }
        if self.pending.text_obj.is_none() && key == "\"" {
            self.pending.awaiting = Some("register".into());
            return FeedResult::handled();
        }
        if key == "V" && self.mode == Mode::VisualLine {
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            return FeedResult::handled();
        }
        if key == "v" {
            self.mode = Mode::Visual;
            return FeedResult::handled();
        }
        if key == "V" {
            self.mode = Mode::VisualLine;
            return FeedResult::handled();
        }
        if key == "o" {
            if let (Some(v), cursor) = (self.visual.as_mut(), self.cursor) {
                let a = v.anchor;
                v.anchor = cursor;
                self.cursor = a;
            }
            return FeedResult::handled();
        }
        if matches!(key, "C-a" | "C-x" | "C-v" | "C-q" | "C-c") {
            if self.mode != Mode::VisualLine {
                return FeedResult::unhandled();
            }
            return self.visual_native_key(key);
        }
        let is_count = key.len() == 1
            && key.as_bytes()[0].is_ascii_digit()
            && (key != "0" || !self.pending.count.is_empty());
        if is_count {
            self.pending.count.push_str(key);
            return FeedResult::handled();
        }
        if self.pending.awaiting.as_deref() == Some("visualReplaceChar") {
            self.pending.awaiting = None;
            return self.visual_replace_chars(key);
        }
        if let Some(awaiting) = self.pending.awaiting.clone() {
            return self.consume_argument(&awaiting, key);
        }
        if key == "'" || key == "`" {
            self.pending.awaiting = Some(key.to_owned());
            return FeedResult::handled();
        }
        if key == "m" {
            self.pending.awaiting = Some("mark".into());
            return FeedResult::handled();
        }
        if self.pending.g_pending {
            self.pending.g_pending = false;
            if key == "?" {
                let (from, to, _) = self.visual_range();
                self.mode = Mode::Normal;
                self.visual = None;
                self.visual_replace_origin = false;
                self.pending = Pending::default();
                return self.apply_case_range("g?", from, to);
            }
            let gmotion = match key {
                "j" => Some("gj"),
                "k" => Some("gk"),
                "0" => Some("g0"),
                "$" => Some("g$"),
                "^" => Some("g^"),
                "g" => Some("gg"),
                _ => None,
            };
            if let Some(gmotion) = gmotion {
                let count = self.take_count(1);
                if let Some(m) = self.motion(gmotion, count, false) {
                    self.cursor = m.to.min(self.text.len().saturating_sub(1));
                }
            }
            return FeedResult::handled();
        }
        if key == "g" {
            self.pending.g_pending = true;
            return FeedResult::handled();
        }
        if let Some(prefix) = self.pending.text_obj.take() {
            self.pending = Pending::default();
            let Some(range) = self.text_object(&prefix, key) else {
                return FeedResult::handled();
            };
            if let Some(v) = self.visual.as_mut() {
                v.anchor = range.from;
            }
            let last = b::prev_char(&self.text, range.to);
            self.cursor = range.from.max(last);
            return FeedResult::handled();
        }
        if key == "i" || key == "a" {
            self.pending.text_obj = Some(key.to_owned());
            return FeedResult::handled();
        }
        if key == ">" || key == "<" {
            let (from, to, _) = self.visual_range();
            self.cursor = from;
            let res = self.shift_lines(from, to, key == ">");
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            return res;
        }
        if let Some(op) = match key {
            "d" | "x" => Some("d"),
            "y" => Some("y"),
            "c" | "s" => Some("c"),
            _ => None,
        } {
            let (from, to, linewise) = self.visual_range();
            let reg = self.pending.reg.clone();
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            self.pending = Pending::default();
            let res = self.apply_operator_range(op, from, to, linewise, true, false, reg.as_deref(), false, Some(from));
            if op == "y" {
                self.cursor = from.min(self.text.len().saturating_sub(1));
            }
            return res;
        }
        if key == "r" {
            self.pending.awaiting = Some("visualReplaceChar".into());
            return FeedResult::handled();
        }
        if matches!(key, "~" | "u" | "U") {
            let op = match key {
                "~" => "g~",
                "U" => "gU",
                _ => "gu",
            };
            let (from, to, _) = self.visual_range();
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            self.pending = Pending::default();
            return self.apply_case_range(op, from, to);
        }
        if key == "J" {
            let (from, to, _) = self.visual_range();
            let text = self.text.clone();
            let first = b::line_number(&text, from);
            let last_offset = from.max(to.saturating_sub(1).min(text.len().saturating_sub(1)));
            let last = b::line_number(&text, last_offset);
            let joins = last.saturating_sub(first);
            self.push_undo(UndoEntry { text: text.clone(), cursor: self.cursor });
            let mut out = text.clone();
            let mut join_at = None;
            for _ in 0..joins {
                let Some((next, at)) = self.join_pair(&out, first) else { break };
                out = next;
                join_at = Some(at);
            }
            self.mode = Mode::Normal;
            self.visual = None;
            self.visual_replace_origin = false;
            let Some(join_at) = join_at else {
                self.cursor = from.min(self.text.len().saturating_sub(1));
                return FeedResult::handled();
            };
            self.set_text_raw(&out, join_at);
            self.cursor = join_at.min(self.text.len().saturating_sub(1));
            self.note_change(Change::Join { count: 1 });
            return FeedResult { edit: true, ..FeedResult::handled() };
        }
        if key == "p" || key == "P" {
            let (from, to, linewise) = self.visual_range();
            self.visual_replace_origin = false;
            let _ = self.apply_operator_range("d", from, to, linewise, true, false, None, false, None);
            return self.put(1, false);
        }
        if let Some(motion) = resolve_motion_key(key) {
            let count = self.take_count(1);
            let m = self.motion(motion, count, false);
            self.pending = Pending::default();
            if let Some(m) = m {
                self.cursor = m.to.min(self.text.len().saturating_sub(1));
            }
            return FeedResult::handled();
        }
        FeedResult::handled()
    }

    fn visual_native_key(&mut self, key: &str) -> FeedResult {
        let (from, to, linewise) = self.visual_range();
        match key {
            "C-a" => {
                self.visual = Some(Visual { anchor: 0 });
                let t = &self.text;
                self.cursor = if t.ends_with('\n') {
                    t.len().saturating_sub(2).max(0)
                } else {
                    t.len().saturating_sub(1).max(0)
                };
                FeedResult::handled()
            }
            "C-c" => {
                let text = self.text[from..to].to_owned();
                if !text.is_empty() {
                    match self.registers.write(&text, true, Some("+")) {
                        Ok(()) => self.note_status(format!("copied {} chars", text.len())),
                        Err(err) => self.on_status(err, "error"),
                    }
                }
                FeedResult::handled()
            }
            "C-x" => {
                let text = self.text[from..to].to_owned();
                if !text.is_empty() {
                    if let Err(err) = self.registers.write(&text, true, Some("+")) {
                        self.on_status(err, "error");
                    }
                }
                self.mode = Mode::Normal;
                self.visual = None;
                self.visual_replace_origin = false;
                self.pending = Pending::default();
                self.apply_operator_range("d", from, to, linewise, true, false, None, false, Some(from))
            }
            "C-v" | "C-q" => {
                let reg = self.registers.read(Some("+"));
                let Some(reg) = reg.filter(|r| !r.text.is_empty()) else {
                    self.on_status("system clipboard unavailable in this host", "error");
                    return FeedResult::handled();
                };
                let t = self.text.clone();
                let keep_from = if reg.linewise { to } else { from.max(to.saturating_sub(1)) };
                let insert = if reg.linewise { format!("{}\n", reg.text) } else { reg.text };
                self.push_undo(UndoEntry { text: t.clone(), cursor: self.cursor });
                let mut out = String::new();
                out.push_str(&t[..from.min(t.len())]);
                out.push_str(&insert);
                out.push_str(&t[keep_from.min(t.len())..]);
                self.set_text_raw(&out, from);
                self.mode = Mode::Normal;
                self.visual = None;
                self.visual_replace_origin = false;
                self.pending = Pending::default();
                self.cursor = from.saturating_add(insert.len()).saturating_sub(1).min(self.text.len().saturating_sub(1));
                self.note_change(Change::Put { count: 1, before: false });
                FeedResult { edit: true, ..FeedResult::handled() }
            }
            _ => FeedResult::handled(),
        }
    }

    pub fn record_host_edit(&mut self, previous_text: &str, previous_cursor: usize) -> bool {
        if previous_text.is_empty() || previous_text == self.text {
            return false;
        }
        let cur = previous_cursor.min(previous_text.len().saturating_sub(1));
        self.push_undo(UndoEntry { text: previous_text.to_owned(), cursor: cur });
        self.close_undo();
        true
    }

    // --- viewport & status ---------------------------------------------------
    fn page(&mut self, dir: isize) -> FeedResult {
        let Some(vp) = self.viewport() else {
            self.on_status("no viewport on this host", "error");
            return FeedResult::handled();
        };
        let step = vp.height.saturating_sub(2).max(1);
        let row = (vp.top as isize + dir * step as isize).max(0);
        if let Some(landing) = self.row_landing(row, 0.0) {
            self.cursor = landing.min(self.text.len().saturating_sub(1));
            if let Some(cb) = &self.on_scroll {
                cb(row as usize);
            }
            return FeedResult::handled();
        }
        let r = self.vertical(step, dir);
        let line = b::line_number(&self.text, r.to);
        self.cursor = b::first_non_blank(&self.text, b::line_offset(&self.text, line)).min(self.text.len().saturating_sub(1));
        if let Some(cb) = &self.on_scroll {
            cb((vp.top as isize + dir * step as isize).max(0) as usize);
        }
        FeedResult::handled()
    }

    fn half_page(&mut self, dir: isize) -> FeedResult {
        let vp = self.viewport();
        let step = match vp {
            Some(vp) => (vp.height / 2).max(1),
            None => self.take_count(20),
        };
        let here = self.point(self.cursor);
        let cur_row = self.row_index(self.cursor);
        if let (Some(vp), Some(here), Some(cur_row)) = (vp, here, cur_row) {
            let row = (cur_row as isize + dir * step as isize).max(0);
            if let Some(at) = self.offset_at_row(row, here.x) {
                self.cursor = at.min(self.text.len().saturating_sub(1));
            }
            if let Some(cb) = &self.on_scroll {
                cb((vp.top as isize + dir * step as isize).max(0) as usize);
            }
            return FeedResult::handled();
        }
        let r = self.vertical(step, dir);
        self.cursor = r.to.min(self.text.len().saturating_sub(1));
        FeedResult::handled()
    }

    fn scroll_lines(&mut self, dir: isize) -> FeedResult {
        let Some(vp) = self.viewport() else {
            self.on_status("no viewport on this host", "error");
            return FeedResult::handled();
        };
        let top = (vp.top as isize + dir).max(0);
        if let Some(cb) = &self.on_scroll {
            cb(top as usize);
        }
        let current = self.row_index(self.cursor).unwrap_or_else(|| b::line_number(&self.text, self.cursor)) as isize;
        if current >= top && current <= top + vp.height as isize - 1 {
            return FeedResult::handled();
        }
        let target = if current < top { top } else { top + vp.height as isize - 1 };
        if let Some(landing) = self.row_landing(target, 0.0) {
            self.cursor = landing.min(self.text.len().saturating_sub(1));
        } else {
            let lines = b::line_count(&self.text);
            let line = target.clamp(0, lines.saturating_sub(1) as isize) as usize;
            self.cursor = b::first_non_blank(&self.text, b::line_offset(&self.text, line)).min(self.text.len().saturating_sub(1));
        }
        self.set_desired_col();
        FeedResult::handled()
    }

    fn status_report(&mut self) -> FeedResult {
        let text = self.text.clone();
        let line = b::line_number(&text, self.cursor) + 1;
        let total = b::line_count(&text);
        let col = self.cursor - b::line_start(&text, self.cursor) + 1;
        let chars = text.chars().count();
        let modified = self.line_snapshot.is_some();
        self.note_status(format!(
            "[{}] line {line} of {total} · col {col} · {chars} chars",
            if modified { "Modified" } else { "" }
        ));
        FeedResult::handled()
    }

    // --- repeat --------------------------------------------------------------
    fn note_change(&mut self, change: Change) {
        self.last_change = Some(change);
    }

    fn repeat_change(&mut self) -> FeedResult {
        let Some(lc) = self.last_change.clone() else {
            self.on_status("no previous change", "error");
            return FeedResult::handled();
        };
        let def_count = match &lc {
            Change::Op { .. } => 1,
            Change::Del { count, .. }
            | Change::Tilde { count }
            | Change::Join { count }
            | Change::Replace { count, .. }
            | Change::Shift { count, .. }
            | Change::Put { count, .. } => *count,
            Change::Insert { .. } | Change::Adjust { .. } => 1,
        };
        let count = self.take_count(def_count.max(1));
        match lc {
            Change::Insert { entry, inserted } if !inserted.is_empty() => {
                let moved = self.enter_insert(&entry, 1, None);
                let at = self.cursor.min(self.text.len());
                let payload = inserted.repeat(count);
                let t = self.text.clone();
                let mut out = String::new();
                out.push_str(&t[..at]);
                out.push_str(&payload);
                out.push_str(&t[at..]);
                self.set_text_raw(&out, at + payload.len());
                self.cursor = at + payload.len();
                let _ = self.insert_key("Esc");
                FeedResult { edit: true, ..FeedResult { handled: true, ..moved } }
            }
            Change::Del { backwards, .. } => self.delete_chars(count, backwards),
            Change::Tilde { .. } => self.toggle_case(count),
            Change::Join { .. } => self.join_lines(count),
            Change::Replace { ch, .. } => self.replace_chars(count, &ch),
            Change::Shift { right, .. } => self.shift(count, right),
            Change::Adjust { delta } => self.adjust_number(delta * count as isize),
            Change::Put { before, .. } => self.put(count, before),
            Change::Op { op, from, to, linewise } => {
                let len = self.text.len();
                let from = from.min(len);
                let to = to.min(len);
                self.apply_operator_range(&op, from, to, linewise, true, false, None, false, None)
            }
            Change::Insert { .. } => FeedResult::handled(),
        }
    }
}
