// The engine: a pure state machine over (text, cursor, mode), backed by the Rust
// crate in crates/vim-core (compiled to wasm). One engine for jsbarevi and
// OpenCode's composer Vim layer.
//
// Contract with the host:
//   * the engine emits a NEW TEXT + CURSOR; the adapter commits the difference
//   * insert mode belongs to the host - the engine returns handled:false and the
//     host does the typing, IME, paste and its own undo
//   * anything needing the layout is optional: without a viewport capability the
//     screen commands report why instead of guessing
//
// Offsets crossing this facade are UTF-16 code units (JS string indices); the
// wasm wrapper converts them to the engine's UTF-8 byte offsets.

import wasmInit, { VimEngine as WasmEngine } from "./wasm/vim_core_wasm.js";
import wasmBase64 from "./wasm/vim_core_wasm_bg_base64.js";

export const Mode = { NORMAL: "NORMAL", INSERT: "INSERT", VISUAL: "VISUAL", VISUAL_LINE: "VISUAL_LINE" };

let ready = false;
let readyPromise = null;

function decodeBase64(b64) {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const buf = globalThis.Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Load the wasm module once. Every entry point awaits this before constructing an Engine. */
export function initVimCore() {
  if (!readyPromise) {
    readyPromise = Promise.resolve()
      .then(() => wasmInit({ module_or_path: decodeBase64(wasmBase64) }))
      .then(() => { ready = true; });
  }
  return readyPromise;
}

export function isVimCoreReady() {
  return ready;
}

export class Engine {
  constructor(opts = {}) {
    if (!ready) {
      throw new Error("jsbarevi: engine wasm is not initialized; await initVimCore() before constructing an Engine");
    }
    this.version = opts.version || "0.1.0";
    this.session = opts.session || null;
    this.describeBuffer = opts.describeBuffer || null;
    this.status = [];
    // Cached mirrors for synchronous callbacks: wasm-bindgen forbids re-entering the
    // engine while a callback runs, so host callbacks read these instead of calling back.
    this._text = "\n";
    this._cursor = 0;
    const onStatus = (msg, kind) => {
      if (msg) this.status.push(msg);
      (opts.onStatus || (() => {}))(msg, kind);
    };
    this._wasm = new WasmEngine({
      options: opts.options,
      onText: (text) => { this._text = text; },
      metrics: typeof opts.metrics === "function" ? (offset) => opts.metrics(offset) : undefined,
      viewport: typeof opts.viewport === "function" ? () => opts.viewport() : undefined,
      hscroll: typeof opts.hscroll === "function" ? () => opts.hscroll() : undefined,
      onScroll: typeof opts.onScroll === "function" ? (line) => opts.onScroll(line) : undefined,
      onStatus,
      clipboard: opts.clipboard || null,
      hostEx: (cmd, args, bang) => this._hostEx(cmd, args, bang),
    });
  }

  _sync() {
    this._cursor = this._wasm.cursor;
  }

  // --- host API ------------------------------------------------------------
  setText(text, cursor = 0) {
    this._wasm.setText(text, Number.isFinite(cursor) ? cursor : 0);
    this._sync();
  }

  get text() { return this._text; }
  get hostText() { return this._text === "\n" ? "" : this._text.replace(/\n$/, ""); }

  setCursorFromHost(hostOffset) {
    this._wasm.setCursorFromHost(Number.isFinite(hostOffset) ? hostOffset : 0);
    this._sync();
  }

  get cursor() { return this._cursor; }
  set cursor(v) {
    if (Number.isFinite(v)) { this._wasm.setCursorRaw(v); this._sync(); }
  }

  get mode() { return this._wasm.mode; }
  set mode(m) { this._wasm.setMode(String(m)); }

  get replaceActive() { return this._wasm.replaceActive; }
  /** Compatibility shim for adapters/tests that test truthiness of the replace session. */
  get replaceSession() { return this._wasm.replaceActive ? { active: true } : null; }

  get prompt() { return this._wasm.prompt; }
  set prompt(v) { this._wasm.setPrompt(v ?? null); }

  get promptSigil() { return this._wasm.promptSigil(); }

  get visual() {
    const anchor = this._wasm.visualAnchor();
    return anchor == null ? null : { anchor };
  }
  set visual(v) {
    this._wasm.setVisualAnchor(v && typeof v === "object" && Number.isFinite(v.anchor) ? v.anchor : null);
  }

  get insertEntry() { return this._wasm.insertEntry(); }
  set insertEntry(v) {
    if (v == null) this._wasm.clearInsertEntry();
  }

  get pending() { return { count: this._wasm.pendingCount() }; }

  get options() { return this._wasm.options(); }

  get undoStack() { return { length: this._wasm.undoLen }; }
  get redoStack() { return { length: this._wasm.redoLen }; }
  get desiredX() { return this._wasm.desiredX ?? undefined; }
  get _insertRegPending() { return this._wasm.insertRegPending; }

  get registers() {
    return {
      read: (name = null) => this._wasm.registerRead(name ?? null),
    };
  }

  applyHostEdit(hostText, hostCursor) {
    this._wasm.applyHostEdit(hostText, Number.isFinite(hostCursor) ? hostCursor : 0);
    this._sync();
  }

  hostCaretMoved(hostText, hostCursor) {
    this._wasm.hostCaretMoved(hostText ?? "", Number.isFinite(hostCursor) ? hostCursor : 0);
    this._sync();
  }

  restoreReplaceFromVisual(cursor) {
    this._wasm.restoreReplaceFromVisual(Number.isFinite(cursor) ? cursor : 0);
    this._sync();
  }

  get visualReplaceOrigin() { return this._wasm.visualReplaceOrigin; }

  enterVisualFromHost(anchor, head, linewise = false) {
    this._wasm.enterVisualFromHost(anchor, head, !!linewise);
    this._sync();
  }

  extendVisualToClick(click, anchor, head) {
    this._wasm.extendVisualToClick(click, anchor, head);
    this._sync();
  }

  reset() {
    this._wasm.reset();
    this._sync();
  }

  beginHostInsert() {
    this._wasm.beginHostInsert();
    this._sync();
  }

  cancelPrompt() {
    this._wasm.cancelPrompt();
  }

  feed(key) {
    const r = this._wasm.feed(key);
    this._sync();
    return r;
  }

  feedKeys(seq) {
    const r = this._wasm.feedKeys(seq);
    this._sync();
    return r;
  }

  submitPrompt(value) {
    const r = this._wasm.submitPrompt(value);
    this._sync();
    return r;
  }

  cursorHostOffset() {
    return this._wasm.cursorHostOffset();
  }

  visualSelection() {
    return this._wasm.visualSelection();
  }

  visualText() {
    return this._wasm.visualText();
  }

  visualAnchor() {
    return this._wasm.visualAnchor();
  }

  yankRange(from, to, linewise = false, reg = null) {
    this._wasm.yankRange(from, to, !!linewise, reg ?? null);
    this._sync();
  }

  deleteRange(from, to, opts = {}) {
    const { record = true, linewise = false, reg = null } = opts;
    this._wasm.deleteRange(from, to, !!record, !!linewise, reg ?? null);
    this._sync();
    return { handled: true, edit: true };
  }

  noteLineChange(a = 0, b = 0, before = "") {
    this._wasm.noteLineChange(a, b, before);
  }

  badRegister(name) {
    return this._wasm.badRegister(name) ?? "";
  }

  recordHostEdit(previousText, previousCursor = 0) {
    const r = this._wasm.recordHostEdit(previousText, Number.isFinite(previousCursor) ? previousCursor : 0);
    this._sync();
    return r;
  }

  takeStatus() {
    const out = this.status.slice();
    this.status.length = 0;
    this._wasm.clearStatus();
    return out;
  }

  clearStatus() {
    this.status.length = 0;
    this._wasm.clearStatus();
  }

  // Host-facing ex commands (:e/:w/:q/:version/:file): the engine has no business
  // knowing a host's version string or editor transport, so they stay on the JS side.
  _hostEx(cmd, args, bang) {
    if (cmd === "version" || cmd === "ve") {
      return { ok: true, message: this.version || "jsbarevi 0.1.0" };
    }
    if (cmd === "features") {
      return { ok: true, message: "jsbarevi: no ex mode, no macros, no block visual, JS regex, marks, registers, visual, viewport" };
    }
    if (cmd === "file" || cmd === "f") {
      return { ok: true, message: this.describeBuffer ? this.describeBuffer() : "[No Name]" };
    }
    const session = this.session;
    if (cmd === "e" || cmd === "edit") {
      if (args) return { ok: false, message: "no file — this buffer is a page field" };
      if (!session) return { ok: false, message: "no editor transport configured for this host" };
      return session.open();
    }
    if (cmd === "w" || cmd === "write" || cmd === "wq" || cmd === "x") {
      if (!session) return { ok: false, message: "no editor transport configured for this host" };
      const r = session.write ? session.write() : { ok: true };
      if (cmd !== "w") session.close(false);
      return r;
    }
    if (cmd === "q" || cmd === "quit") {
      if (session && (session.isOpen ? session.isOpen() : true)) {
        session.close(bang);
        return { ok: true, message: "" };
      }
      return { ok: true, message: "", quit: true };
    }
    return null;
  }
}
