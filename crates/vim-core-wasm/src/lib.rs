//! wasm-bindgen adapter for `vim-core`.
//!
//! JS-facing offsets are UTF-16 code units (the contract jsbarevi's adapters and
//! tests use); the canonical engine works in UTF-8 byte offsets, so every boundary
//! converts. Host capabilities (metrics / viewport / hscroll / scroll / status /
//! clipboard / host-ex) are synchronous callbacks into JS.

use std::cell::RefCell;
use std::rc::Rc;

use js_sys::{Function, Object, Reflect};
use vim_core::ex::ExResult;
use vim_core::*;
use wasm_bindgen::prelude::*;

fn prop(obj: &JsValue, key: &str) -> JsValue {
    if obj.is_undefined() || obj.is_null() {
        return JsValue::UNDEFINED;
    }
    Reflect::get(obj, &JsValue::from_str(key)).unwrap_or(JsValue::UNDEFINED)
}

fn as_fn(v: &JsValue) -> Option<Function> {
    v.dyn_ref::<Function>().cloned()
}

fn num(v: &JsValue, key: &str) -> Option<f64> {
    prop(v, key).as_f64()
}

fn str_prop(v: &JsValue, key: &str) -> Option<String> {
    prop(v, key).as_string()
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    i = i.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// UTF-16 code-unit offset (JS) -> UTF-8 byte offset (engine).
fn utf16_to_byte(text: &str, offset: usize) -> usize {
    if offset == 0 {
        return 0;
    }
    let mut units = 0usize;
    for (i, ch) in text.char_indices() {
        if units >= offset {
            return i;
        }
        let u = ch.len_utf16();
        if units + u > offset {
            return i;
        }
        units += u;
    }
    text.len()
}

/// UTF-8 byte offset (engine) -> UTF-16 code-unit offset (JS).
fn byte_to_utf16(text: &str, byte: usize) -> usize {
    let b = floor_char_boundary(text, byte);
    text[..b].encode_utf16().count()
}

fn mode_to_js(mode: Mode) -> &'static str {
    match mode {
        Mode::Normal => "NORMAL",
        Mode::Insert => "INSERT",
        Mode::Visual => "VISUAL",
        Mode::VisualLine => "VISUAL_LINE",
    }
}

fn mode_from_js(mode: &str) -> Mode {
    match mode {
        "INSERT" => Mode::Insert,
        "VISUAL" => Mode::Visual,
        "VISUAL_LINE" | "VISUAL LINE" => Mode::VisualLine,
        _ => Mode::Normal,
    }
}

fn set_prop(obj: &Object, key: &str, value: &JsValue) {
    let _ = Reflect::set(obj, &JsValue::from_str(key), value);
}

struct WasmClipboard {
    read: Option<Function>,
    write: Option<Function>,
}

impl Clipboard for WasmClipboard {
    fn read(&self) -> Option<String> {
        let f = self.read.as_ref()?;
        f.call0(&JsValue::UNDEFINED).ok().and_then(|v| v.as_string())
    }

    fn write(&self, text: &str) {
        if let Some(f) = self.write.as_ref() {
            let _ = f.call1(&JsValue::UNDEFINED, &JsValue::from_str(text));
        }
    }
}

fn feed_result_to_js(r: FeedResult) -> JsValue {
    let obj = Object::new();
    set_prop(&obj, "handled", &JsValue::from_bool(r.handled));
    set_prop(&obj, "edit", &JsValue::from_bool(r.edit));
    if let Some(text) = r.insert_text {
        set_prop(&obj, "insertText", &JsValue::from_str(&text));
    }
    if let Some(p) = r.prompt {
        let po = Object::new();
        set_prop(&po, "kind", &JsValue::from_str(p.kind));
        set_prop(&po, "initial", &JsValue::from_str(&p.initial));
        set_prop(&obj, "prompt", &po.into());
    }
    if r.enter_insert {
        set_prop(&obj, "enterInsert", &JsValue::from_bool(true));
    }
    obj.into()
}

fn ex_result_to_js(r: &ExResult) -> JsValue {
    let obj = Object::new();
    set_prop(&obj, "ok", &JsValue::from_bool(r.ok));
    set_prop(&obj, "message", &JsValue::from_str(&r.message));
    if r.quit {
        set_prop(&obj, "quit", &JsValue::from_bool(true));
    }
    obj.into()
}

fn submit_result_to_js(r: SubmitResult) -> JsValue {
    let obj = Object::new();
    set_prop(&obj, "handled", &JsValue::from_bool(r.handled));
    let quit = r.quit || r.ex.as_ref().is_some_and(|e| e.quit);
    if let Some(ex) = r.ex.as_ref() {
        set_prop(&obj, "ex", &ex_result_to_js(ex));
        set_prop(&obj, "quit", &JsValue::from_bool(quit));
    } else if quit {
        set_prop(&obj, "quit", &JsValue::from_bool(true));
    }
    obj.into()
}

#[wasm_bindgen]
pub struct VimEngine {
    inner: Engine,
}

#[wasm_bindgen]
impl VimEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(opts: JsValue) -> VimEngine {
        let mut engine = Engine::new();
        let mirror = Rc::new(RefCell::new(engine.text().to_owned()));

        // Options arrive as `opts.options` (the JS Engine contract).
        let opt_obj = prop(&opts, "options");
        if !opt_obj.is_undefined() && !opt_obj.is_null() {
            let mut o = Options::default();
            if let Some(v) = prop(&opt_obj, "autoindent").as_bool() { o.autoindent = v; }
            if let Some(v) = prop(&opt_obj, "expandtab").as_bool() { o.expandtab = v; }
            if let Some(v) = prop(&opt_obj, "ignorecase").as_bool() { o.ignorecase = v; }
            if let Some(v) = prop(&opt_obj, "smartcase").as_bool() { o.smartcase = v; }
            if let Some(v) = prop(&opt_obj, "showmatch").as_bool() { o.showmatch = v; }
            if let Some(v) = prop(&opt_obj, "flash").as_bool() { o.flash = v; }
            if let Some(v) = prop(&opt_obj, "tabstop").as_f64() { o.tabstop = v.max(0.0) as usize; }
            if let Some(v) = prop(&opt_obj, "shiftwidth").as_f64() { o.shiftwidth = v.max(0.0) as usize; }
            engine.options_mut().autoindent = o.autoindent;
            engine.options_mut().expandtab = o.expandtab;
            engine.options_mut().ignorecase = o.ignorecase;
            engine.options_mut().smartcase = o.smartcase;
            engine.options_mut().showmatch = o.showmatch;
            engine.options_mut().flash = o.flash;
            engine.options_mut().tabstop = o.tabstop;
            engine.options_mut().shiftwidth = o.shiftwidth;
        }

        // text mirror updated on every buffer mutation, used to convert offsets
        // inside synchronous callbacks, plus an optional JS mirror callback so hosts
        // never re-enter wasm while a callback is running.
        let on_text_js = as_fn(&prop(&opts, "onText"));
        let m = mirror.clone();
        engine.set_on_text(Box::new(move |t| {
            *m.borrow_mut() = t.to_owned();
            if let Some(f) = on_text_js.as_ref() {
                let _ = f.call1(&JsValue::UNDEFINED, &JsValue::from_str(t));
            }
        }));

        if let Some(f) = as_fn(&prop(&opts, "metrics")) {
            let m = mirror.clone();
            engine.set_metrics(Box::new(move |offset| {
                let text = m.borrow();
                let u16off = byte_to_utf16(&text, offset);
                drop(text);
                let res = f.call1(&JsValue::UNDEFINED, &JsValue::from_f64(u16off as f64)).ok()?;
                if !res.is_object() {
                    return None;
                }
                Some(Point {
                    x: num(&res, "x")? as f32,
                    y: num(&res, "y")? as f32,
                    width: num(&res, "width")? as f32,
                    height: num(&res, "height")? as f32,
                })
            }));
        }

        if let Some(f) = as_fn(&prop(&opts, "viewport")) {
            engine.set_viewport(Box::new(move || {
                let res = f.call0(&JsValue::UNDEFINED).ok()?;
                if !res.is_object() {
                    return None;
                }
                let top = num(&res, "top")?.max(0.0) as usize;
                let height = num(&res, "height")?.max(0.0) as usize;
                Some(Viewport { top, height })
            }));
        }

        if let Some(f) = as_fn(&prop(&opts, "hscroll")) {
            let m = mirror.clone();
            engine.set_hscroll(Box::new(move || {
                let res = f.call0(&JsValue::UNDEFINED).ok()?;
                if !res.is_object() {
                    return None;
                }
                let from_u16 = num(&res, "from")?.max(0.0) as usize;
                let to_u16 = num(&res, "to")?.max(0.0) as usize;
                let text = m.borrow();
                let from = utf16_to_byte(&text, from_u16);
                let to = utf16_to_byte(&text, to_u16);
                Some(Hscroll { from, to })
            }));
        }

        if let Some(f) = as_fn(&prop(&opts, "onScroll")) {
            engine.set_on_scroll(Box::new(move |row| {
                let _ = f.call1(&JsValue::UNDEFINED, &JsValue::from_f64(row as f64));
            }));
        }

        if let Some(f) = as_fn(&prop(&opts, "onStatus")) {
            engine.set_on_status(Box::new(move |msg, kind| {
                let _ = f.call2(
                    &JsValue::UNDEFINED,
                    &JsValue::from_str(msg),
                    &JsValue::from_str(kind),
                );
            }));
        }

        let clip = prop(&opts, "clipboard");
        if !clip.is_undefined() && !clip.is_null() {
            let read = as_fn(&prop(&clip, "read"));
            let write = as_fn(&prop(&clip, "write"));
            if read.is_some() || write.is_some() {
                engine.set_clipboard(Some(Box::new(WasmClipboard { read, write })));
            }
        }

        if let Some(f) = as_fn(&prop(&opts, "hostEx")) {
            engine.set_host_ex(Box::new(move |cmd, args, bang| {
                let res = f
                    .call3(
                        &JsValue::UNDEFINED,
                        &JsValue::from_str(cmd),
                        &JsValue::from_str(args),
                        &JsValue::from_bool(bang),
                    )
                    .ok()?;
                if res.is_undefined() || res.is_null() {
                    return None;
                }
                Some(ExResult {
                    ok: prop(&res, "ok").as_bool().unwrap_or(false),
                    message: str_prop(&res, "message").unwrap_or_default(),
                    quit: prop(&res, "quit").as_bool().unwrap_or(false),
                })
            }));
        }

        VimEngine { inner: engine }
    }

    // --- host API ----------------------------------------------------------

    #[wasm_bindgen(js_name = setText)]
    pub fn set_text(&mut self, text: &str, cursor: usize) {
        let ensured = vim_core::buffer::ensure_eol(text);
        let byte_cursor = utf16_to_byte(&ensured, cursor);
        self.inner.set_text(text, byte_cursor);
    }

    #[wasm_bindgen(js_name = setCursorFromHost)]
    pub fn set_cursor_from_host(&mut self, host_offset: usize) {
        let byte = utf16_to_byte(self.inner.text(), host_offset);
        self.inner.set_cursor_from_host(byte);
    }

    #[wasm_bindgen(js_name = setCursorRaw)]
    pub fn set_cursor_raw(&mut self, cursor: usize) {
        let byte = utf16_to_byte(self.inner.text(), cursor);
        self.inner.set_cursor_raw(byte);
    }

    #[wasm_bindgen(js_name = applyHostEdit)]
    pub fn apply_host_edit(&mut self, host_text: &str, host_cursor: usize) {
        let byte_cursor = utf16_to_byte(host_text, host_cursor);
        self.inner.apply_host_edit(host_text, byte_cursor);
    }

    #[wasm_bindgen(js_name = hostCaretMoved)]
    pub fn host_caret_moved(&mut self, text: &str, cursor: usize) {
        let ensured = vim_core::buffer::ensure_eol(text);
        let byte_cursor = utf16_to_byte(&ensured, cursor);
        self.inner.host_caret_moved(text, byte_cursor);
    }

    #[wasm_bindgen(js_name = restoreReplaceFromVisual)]
    pub fn restore_replace_from_visual(&mut self, cursor: usize) {
        let text = self.inner.text().to_owned();
        let byte_cursor = utf16_to_byte(&text, cursor);
        self.inner.restore_replace_from_visual(byte_cursor);
    }

    #[wasm_bindgen(getter, js_name = visualReplaceOrigin)]
    pub fn visual_replace_origin(&self) -> bool {
        self.inner.visual_replace_origin()
    }

    #[wasm_bindgen(js_name = enterVisualFromHost)]
    pub fn enter_visual_from_host(&mut self, anchor: usize, head: usize, linewise: bool) {
        let text = self.inner.text().to_owned();
        let a = utf16_to_byte(&text, anchor);
        let h = utf16_to_byte(&text, head);
        self.inner.enter_visual_from_host(a, h, linewise);
    }

    #[wasm_bindgen(js_name = extendVisualToClick)]
    pub fn extend_visual_to_click(&mut self, click: usize, anchor: usize, head: usize) {
        let text = self.inner.text().to_owned();
        let c = utf16_to_byte(&text, click);
        let a = utf16_to_byte(&text, anchor);
        let h = utf16_to_byte(&text, head);
        self.inner.extend_visual_to_click(c, a, h);
    }

    pub fn reset(&mut self) {
        self.inner.reset();
    }

    #[wasm_bindgen(js_name = beginHostInsert)]
    pub fn begin_host_insert(&mut self) {
        self.inner.begin_host_insert();
    }

    #[wasm_bindgen(js_name = recordHostEdit)]
    pub fn record_host_edit(&mut self, previous_text: &str, previous_cursor: usize) -> bool {
        let byte = utf16_to_byte(previous_text, previous_cursor);
        self.inner.record_host_edit(previous_text, byte)
    }

    pub fn feed(&mut self, key: &str) -> JsValue {
        feed_result_to_js(self.inner.feed(key))
    }

    #[wasm_bindgen(js_name = feedKeys)]
    pub fn feed_keys(&mut self, seq: &str) -> JsValue {
        feed_result_to_js(self.inner.feed_keys(seq))
    }

    #[wasm_bindgen(js_name = submitPrompt)]
    pub fn submit_prompt(&mut self, value: &str) -> JsValue {
        submit_result_to_js(self.inner.submit_prompt(value))
    }

    #[wasm_bindgen(js_name = cancelPrompt)]
    pub fn cancel_prompt(&mut self) {
        self.inner.cancel_prompt();
    }

    #[wasm_bindgen(js_name = visualSelection)]
    pub fn visual_selection(&self) -> JsValue {
        match self.inner.visual_selection() {
            Some((from, to, linewise)) => {
                let obj = Object::new();
                let text = self.inner.text();
                set_prop(&obj, "from", &JsValue::from_f64(byte_to_utf16(text, from) as f64));
                set_prop(&obj, "to", &JsValue::from_f64(byte_to_utf16(text, to) as f64));
                set_prop(&obj, "linewise", &JsValue::from_bool(linewise));
                obj.into()
            }
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = visualText)]
    pub fn visual_text(&self) -> String {
        self.inner.visual_text()
    }

    #[wasm_bindgen(js_name = visualAnchor)]
    pub fn visual_anchor(&self) -> JsValue {
        match self.inner.visual_anchor() {
            Some(anchor) => JsValue::from_f64(byte_to_utf16(self.inner.text(), anchor) as f64),
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = cursorHostOffset)]
    pub fn cursor_host_offset(&self) -> usize {
        let host = self.inner.host_text();
        let byte = self.inner.cursor().min(host.len());
        byte_to_utf16(&host, byte)
    }

    #[wasm_bindgen(js_name = registerRead)]
    pub fn register_read(&self, name: JsValue) -> JsValue {
        let name = name.as_string();
        match self.inner.registers().read(name.as_deref()) {
            Some(entry) => {
                let obj = Object::new();
                set_prop(&obj, "text", &JsValue::from_str(&entry.text));
                set_prop(&obj, "linewise", &JsValue::from_bool(entry.linewise));
                obj.into()
            }
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = yankRange)]
    pub fn yank_range(&mut self, from: usize, to: usize, linewise: bool, reg: JsValue) {
        let text = self.inner.text().to_owned();
        let f = utf16_to_byte(&text, from);
        let t = utf16_to_byte(&text, to);
        let reg = reg.as_string();
        self.inner.yank_range(f, t, linewise, reg.as_deref());
    }

    #[wasm_bindgen(js_name = deleteRange)]
    pub fn delete_range(&mut self, from: usize, to: usize, record: bool, linewise: bool, reg: JsValue) {
        let text = self.inner.text().to_owned();
        let f = utf16_to_byte(&text, from);
        let t = utf16_to_byte(&text, to);
        let reg = reg.as_string();
        self.inner.delete_range(f, t, record, linewise, reg.as_deref());
    }

    #[wasm_bindgen(js_name = badRegister)]
    pub fn bad_register(&self, name: &str) -> JsValue {
        match self.inner.bad_register(name) {
            Some(msg) => JsValue::from_str(&msg),
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = noteLineChange)]
    pub fn note_line_change(&mut self, _a: usize, _b: usize, _before: &str) {}

    // --- state getters / setters -------------------------------------------

    #[wasm_bindgen(getter)]
    pub fn text(&self) -> String {
        self.inner.text().to_owned()
    }

    #[wasm_bindgen(getter, js_name = hostText)]
    pub fn host_text(&self) -> String {
        self.inner.host_text()
    }

    #[wasm_bindgen(getter)]
    pub fn cursor(&self) -> usize {
        byte_to_utf16(self.inner.text(), self.inner.cursor())
    }

    #[wasm_bindgen(getter)]
    pub fn mode(&self) -> String {
        mode_to_js(self.inner.mode()).to_owned()
    }

    #[wasm_bindgen(js_name = setMode)]
    pub fn set_mode(&mut self, mode: &str) {
        self.inner.set_mode(mode_from_js(mode));
    }

    #[wasm_bindgen(getter, js_name = replaceActive)]
    pub fn replace_active(&self) -> bool {
        self.inner.replace_active()
    }

    #[wasm_bindgen(getter)]
    pub fn prompt(&self) -> JsValue {
        match self.inner.prompt() {
            Some(p) => JsValue::from_str(p),
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = setPrompt)]
    pub fn set_prompt(&mut self, prompt: JsValue) {
        match prompt.as_string().as_deref() {
            Some("ex") => self.inner.set_prompt(Some("ex")),
            Some("search") => self.inner.set_prompt(Some("search")),
            _ => self.inner.set_prompt(None),
        }
    }

    #[wasm_bindgen(js_name = promptSigil)]
    pub fn prompt_sigil(&self) -> JsValue {
        match self.inner.prompt_sigil() {
            Some(c) => JsValue::from_str(&c.to_string()),
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(getter, js_name = undoLen)]
    pub fn undo_len(&self) -> usize {
        self.inner.undo_len()
    }

    #[wasm_bindgen(getter, js_name = redoLen)]
    pub fn redo_len(&self) -> usize {
        self.inner.redo_len()
    }

    #[wasm_bindgen(js_name = pendingCount)]
    pub fn pending_count(&self) -> String {
        self.inner.pending_count()
    }

    #[wasm_bindgen(js_name = insertEntry)]
    pub fn insert_entry(&self) -> JsValue {
        match self.inner.insert_entry_kind() {
            Some(kind) => {
                let obj = Object::new();
                set_prop(&obj, "kind", &JsValue::from_str(&kind));
                obj.into()
            }
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(js_name = clearInsertEntry)]
    pub fn clear_insert_entry(&mut self) {
        self.inner.clear_insert_entry();
    }

    #[wasm_bindgen(js_name = setVisualAnchor)]
    pub fn set_visual_anchor(&mut self, anchor: JsValue) {
        match anchor.as_f64() {
            Some(v) => {
                let text = self.inner.text().to_owned();
                let byte = utf16_to_byte(&text, v.max(0.0) as usize);
                self.inner.set_visual_anchor(Some(byte));
            }
            None => self.inner.set_visual_anchor(None),
        }
    }

    #[wasm_bindgen(getter, js_name = desiredX)]
    pub fn desired_x(&self) -> JsValue {
        match self.inner.desired_x() {
            Some(x) => JsValue::from_f64(x as f64),
            None => JsValue::NULL,
        }
    }

    #[wasm_bindgen(getter, js_name = insertRegPending)]
    pub fn insert_reg_pending(&self) -> bool {
        self.inner.insert_reg_pending()
    }

    #[wasm_bindgen(js_name = options)]
    pub fn options(&self) -> JsValue {
        let o = self.inner.options();
        let obj = Object::new();
        set_prop(&obj, "autoindent", &JsValue::from_bool(o.autoindent));
        set_prop(&obj, "expandtab", &JsValue::from_bool(o.expandtab));
        set_prop(&obj, "ignorecase", &JsValue::from_bool(o.ignorecase));
        set_prop(&obj, "smartcase", &JsValue::from_bool(o.smartcase));
        set_prop(&obj, "showmatch", &JsValue::from_bool(o.showmatch));
        set_prop(&obj, "flash", &JsValue::from_bool(o.flash));
        set_prop(&obj, "tabstop", &JsValue::from_f64(o.tabstop as f64));
        set_prop(&obj, "shiftwidth", &JsValue::from_f64(o.shiftwidth as f64));
        obj.into()
    }

    #[wasm_bindgen(js_name = takeStatus)]
    pub fn take_status(&mut self) -> JsValue {
        let arr = js_sys::Array::new();
        for s in self.inner.take_status() {
            arr.push(&JsValue::from_str(&s));
        }
        arr.into()
    }

    #[wasm_bindgen(js_name = clearStatus)]
    pub fn clear_status(&mut self) {
        self.inner.clear_status();
    }
}
