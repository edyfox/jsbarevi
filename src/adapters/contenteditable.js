// Adapter for contenteditable hosts: the composer in a chat app, a rich comment box,
// `role="textbox"` editors.
//
// The DOM work lives behind the DRIVER (contenteditable-driver.js → contenteditable-dom.js),
// ported from Input Vim, which had already solved the flat-text model, the offset ⇄
// DOM-position maps and the execCommand edits across six hosts. What is OURS here is the
// part that is about the engine rather than the DOM: keys, modes, the caret/highlight
// overlay, and turning a whole-buffer change into the smallest possible host edit.
//
// The driver is the seam a host with its own document model supplies instead of ours
// (docs/DECISIONS.md, 2026-12-11). Everything below it is "how a range becomes an edit in
// THIS app"; everything above it — the diff against the document's current text, the
// snapshots, the slow drain, the verify-after-write policy — is host-agnostic and stays.
//
// The two host differences this adapter exists for:
//   * the host owns a DOCUMENT, so an edit must be surgical. We diff the engine's new
//     buffer against what we last read and apply only the changed span, through the
//     selection and execCommand, so chips and inline marks survive and the host's own
//     undo stack stays coherent.
//   * the host may have its OWN key handling (a composer that sends on Enter). Our
//     keydown listener is on the document in the capture phase, and a consumed key
//     stops immediate propagation — otherwise `j` would also navigate and Enter would
//     also send.

import { Engine, Mode } from "../engine/engine.js";
import { fromField } from "../engine/buffer.js";
import { BlockCaret } from "./caret.js";
import { SelectionHighlight } from "./highlight.js";
import { attachSession } from "./session.js";
import { tokenFor, shiftMotionFor } from "./keys.js";
import { modeToReturn, applyReturnedMode, deliberateLeave } from "./focus-mode.js";
import { driverFrom } from "./contenteditable-driver.js";

/**
 * A field-report trace, readable from the DOM instead of a console.
 *
 * Diagnosing an undo that "joined two lines" in Google Keep took four sessions of
 * inferring from outside: the host owns the document, a key the host takes never reaches
 * any listener, and the adapter's own branch (markup restore vs text diff, snapshot taken
 * or not) is invisible once the fact. `localStorage["jsbarevi:debug"] = "1"` turns this
 * on and every decision lands in `document.documentElement.dataset.jsbareviTrace` — one
 * attribute read for anyone, no DevTools, no isolated-world globals to reach into.
 *
 * Off by default, bounded, and never throws: a broken trace must not break an edit.
 */
let TRACE_ON = null;
let TRACE_KEY = null;   // one ring per DOCUMENT (see traceState)
const TRACE_MAX = 24;
function traceState(msg, data) {
  try {
    if (TRACE_ON === null) TRACE_ON = globalThis.localStorage?.getItem("jsbarevi:debug") === "1";
    if (!TRACE_ON) return;
    // ONE RING PER DOCUMENT, and it is the document's own key: a single shared key was
    // overwritten by every tab on the origin, so my agent tabs and the user's window
    // interleaved and a two-line trace looked like "the undo never ran" (2026-11-30). Reading
    // a run means reading the key whose entries are the gesture you just performed.
    if (!TRACE_KEY) {
      const id = (globalThis.crypto?.randomUUID?.() || Math.random().toString(36)).replace(/-/g, "").slice(0, 8);
      TRACE_KEY = "jsbarevi:trace:" + id;
    }
    const ring = JSON.parse(globalThis.localStorage?.getItem(TRACE_KEY) || "[]");
    ring.push(`${msg} ${JSON.stringify(data || {})}`);
    const trimmed = ring.slice(-TRACE_MAX);
    document.documentElement.dataset.jsbareviTrace = JSON.stringify(trimmed);
    // ALSO in localStorage, which is per-origin and outlives the tab. A live test of this
    // bug needs the notes, the extension and the relay all alive at once, and twice today
    // the relay dropped and took the evidence with it (the DOM attribute dies with the
    // document; this does not — any later tab on the same origin can read it).
    globalThis.localStorage?.setItem(TRACE_KEY, JSON.stringify(trimmed));
  } catch { /* a trace must never break the edit it describes */ }
}

/**
 * Do two texts differ ONLY in line breaks?
 *
 * The question the adapter needs after an edit: a host that owns its block structure may
 * collapse a block a change command emptied (`S`/`cc`, or `ciw` on a one-word line) or add
 * the placeholder block it needs. That is line structure, not a lost edit — while any
 * other difference is text that went missing, which must be reported.
 */
// Hosts normalize the document in ways that are not edits: a block join becomes a break,
// an emptied chip leaves a non-breaking space, Lark sprinkles zero-width spaces. Two texts
// that differ only in those are the SAME text, and treating them as a lost edit is what
// made a successful chip deletion report "refused".
const withoutBreaks = (text) => text.replace(/\n/g, "").replace(/\u00a0/g, " ").replace(/\u200b/g, "");

/** Longest common prefix/suffix, i.e. the smallest edit between two buffers. */
export function diffRange(prev, next) {
  const max = Math.min(prev.length, next.length);
  let start = 0;
  while (start < max && prev[start] === next[start]) start++;
  let end = 0;
  while (end < max - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++;
  return { from: start, to: prev.length - end, insert: next.slice(start, next.length - end) };
}

export class ContenteditableAdapter {
  constructor(el, opts = {}) {
    this.el = el;
    this.engine = new Engine({
      viewport: () => this.viewport(),
      metrics: (offset) => this.metricsFor(offset),
      // Image-based notes wrapped? These hosts use white-space: pre-wrap, so the row
      // model applies and hscroll stays unused.
      hscroll: () => null,
      onStatus: (msg, kind) => this.onStatus?.(msg, kind),
      onScroll: (line) => this.scrollToLine(line),
      describeBuffer: () => opts.describeBuffer?.() ?? this.describe(),
      session: opts.session ?? null,
      clipboard: opts.clipboard ?? null,
      version: opts.version,
      options: opts.options,
    });
    this.onStatus = opts.onStatus;
    this.onModeChange = opts.onModeChange;
    this.onPrompt = opts.onPrompt;
    // `:q` (see finishPrompt): the host detaches this field until it is focused again.
    this.onQuit = opts.onQuit;
    // Host capability, same contract as the textarea adapter: a synchronous cache in
    // front of the browser's asynchronous clipboard.
    this.clipboard = opts.clipboard ?? null;
    this.onKeyConsumed = opts.onKeyConsumed;
    this._keysDispatchedByHost = !!opts.keysDispatchedByHost;
    // How THIS host turns a range into a real edit (see contenteditable-driver.js).
    // Default: the browser's own pipeline via selection + execCommand.
    this.driver = driverFrom(opts);
    // WHAT THIS HOST DOES WHEN THE TWO DISAGREE. Not a host-name check: a strategy supplied once,
    // by the harness that knows its own layer. The DOM-owned default is the browser's behaviour,
    // which has been paid for by every host this project supports.
    //
    //   onHostRevert      "slow"  finish the command one edit per tick (the DOM is the document)
    //                     "drop"  abandon it and report (the host owns the document; retrying
    //                             through the view is a fight the view always loses)
    //   lineOpenFallback  "text"  a text newline IS a paragraph break (a flat host)
    //                     "refuse"  only the host's own structural op is acceptable
    this.policy = { onHostRevert: "slow", lineOpenFallback: "text", ...(opts.policy || {}) };
    this.caret = opts.caret === false ? null : new BlockCaret(el, { enabled: opts.caret !== false });
    this.highlight = new SelectionHighlight(el);

    this._lastText = this.driver.read(el);
    this._target = this._lastText;
    this._draining = false;
    this._slow = false;
    this._reverts = 0;
    this._commitSeq = 0;
    this._ignoreSelectionUntil = 0;
    this._destroyed = false;
    // Text → the host's own DOM for that text. A text diff cannot re-create an
    // element, so restoring a state that still exists as markup (vim's u and redo)
    // puts the markup back instead. Same idea as Input Vim's innerHTML undo stack,
    // scoped to what we need: the states we have actually seen.
    this._snaps = [];
    // What we last asked the host selection to be (a range in visual mode).
    this._expectedSel = null;
    // Projection health (see textarea.js): bounded re-assertion, then paint it ourselves.
    this._reasserts = [];
    this._projectionOff = false;
    this._mouseDown = false;
    this._composing = false;
    this._beforeClick = null;
    this._typing = false;
    // The mode to come back in after a blur (see focus-mode.js).
    this._returnMode = null;
    // What the field looked like when it lost focus, kept until the FOCUS decides: the
    // window's own blur can arrive after the element's (see _modeFromBlur).
    this._blurMoment = null;
    // When the WINDOW last lost focus: a leave by leaving the window is deliberate, and it
    // is the only shape with no pointer event (see focus-mode.js).
    this._windowBlurAt = 0;
    // When TAB last moved the focus: the keyboard leaving is deliberate too, and it carries
    // neither a pointer press nor a window blur (see focus-mode.js).
    this._lastTabAt = 0;

    this._bound = {
      // Keydown on the DOCUMENT in the capture phase: the host's own handler may be
      // registered on the element, and anything registered later on the same node
      // runs after it. Capture on the document always runs first.
      keydown: (e) => this._onKeydown(e),
      input: (e) => this._onInput(e),      // the inputType decides host-deletion handling
      compositionstart: () => { this._composing = true; },
      compositionend: () => { this._composing = false; },
      // Some hosts perform a native Cut/Paste themselves and fire NO `input` for it
      // (Google Keep, measured 2026-11-24: `cut` fires, `beforeinput`/`input` never do).
      // Without a signal the engine stays in visual and keeps projecting a range whose
      // nodes the edit moved — the highlight then sits over the text below.
      cut: (e) => this._onHostClipboard(e),
      paste: (e) => this._onHostClipboard(e),
      mouseup: (e) => this._onMouseUp(e),
      mousedown: (e) => this._onMouseDown(e),
      selectionchange: () => this._onSelectionChange(),
      // See textarea.js: a drag inside the projected range would MOVE TEXT, outside the
      // engine's undo. In visual mode a drag means "adjust the selection", never "move".
      dragstart: (e) => {
        if (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE) e.preventDefault();
      },
      contextmenu: (e) => this._onContextMenu(e),
      blur: () => this._onBlur(),
      focus: () => this._onFocus(),
      windowBlur: () => { this._windowBlurAt = Date.now(); },
      scroll: () => this._updateCaret(),
      resize: () => { this.highlight.invalidate(); this._updateCaret(); },
    };
    // WINDOW capture, not document: a host's own key driver listens on window and runs
    // before anything on document — which is exactly how an app handles Escape first.
    // Skipped when the extension dispatches keys to us (see textarea.js: two listeners
    // mean every key twice, and `d` twice is `dd`).
    if (!opts.keysDispatchedByHost) window.addEventListener("keydown", this._bound.keydown, true);
    el.addEventListener("input", this._bound.input);
    el.addEventListener("compositionstart", this._bound.compositionstart);
    el.addEventListener("compositionend", this._bound.compositionend);
    el.addEventListener("cut", this._bound.cut);
    el.addEventListener("paste", this._bound.paste);
    el.addEventListener("contextmenu", this._bound.contextmenu);
    el.addEventListener("dragstart", this._bound.dragstart);
    el.addEventListener("blur", this._bound.blur);
    el.addEventListener("focus", this._bound.focus);
    el.addEventListener("scroll", this._bound.scroll);
    document.addEventListener("mouseup", this._bound.mouseup, true);
    document.addEventListener("mousedown", this._bound.mousedown, true);
    document.addEventListener("selectionchange", this._bound.selectionchange);
    window.addEventListener("resize", this._bound.resize);
    window.addEventListener("blur", this._bound.windowBlur);
    if (typeof ResizeObserver !== "undefined") {
      this._resizeObserver = new ResizeObserver(() => this._bound.resize());
      this._resizeObserver.observe(el);
    }

    attachSession(this, this.engine, opts);

    this.syncFromHost();
    // See textarea.js: the extension starts a field in INSERT; a plain host does not.
    if (opts.startMode === "insert") {
      this.engine.mode = Mode.INSERT;
      this.engine.insertEntry = null;
      this._writeSelection();
    }
    this._emitMode();
  }

  destroy() {
    this._destroyed = true;
    clearTimeout(this._verifyTimer);
    if (!this._keysDispatchedByHost) window.removeEventListener("keydown", this._bound.keydown, true);
    this.el.removeEventListener("input", this._bound.input);
    this.el.removeEventListener("compositionstart", this._bound.compositionstart);
    this.el.removeEventListener("compositionend", this._bound.compositionend);
    this.el.removeEventListener("cut", this._bound.cut);
    this.el.removeEventListener("paste", this._bound.paste);
    this.el.removeEventListener("contextmenu", this._bound.contextmenu);
    this.el.removeEventListener("blur", this._bound.blur);
    this.el.removeEventListener("focus", this._bound.focus);
    this.el.removeEventListener("scroll", this._bound.scroll);
    document.removeEventListener("mouseup", this._bound.mouseup, true);
    document.removeEventListener("mousedown", this._bound.mousedown, true);
    document.removeEventListener("selectionchange", this._bound.selectionchange);
    window.removeEventListener("resize", this._bound.resize);
    window.removeEventListener("blur", this._bound.windowBlur);
    this._resizeObserver?.disconnect();
    // The beam is hidden INLINE in NORMAL/VISUAL mode (`caret-color: transparent`). Put it
    // back, or a detached field keeps an invisible caret — which is what `:q` looks like in
    // a rich composer that the host refuses to re-style (found in Lark, 2026-11-14).
    this.el.style.caretColor = "";
    this.caret?.destroy();
    this.highlight?.destroy();
  }

  describe() {
    const hint = this.el.getAttribute("aria-label") || this.el.className || "editable";
    return `contenteditable: ${String(hint).slice(0, 40)}`;
  }

  /** These hosts wrap (`white-space: pre-wrap`), so screen rows are real rows. */
  wraps() { return true; }

  // -------------------------------------------------------------------------
  // host → engine
  // -------------------------------------------------------------------------

  /** Insert a register's text at the host's own insertion point (`<C-r>{register}`). */
  _insertFromRegister(text) {
    const ok = this.driver.insertAtCursor(text);
    if (!ok) { this.onStatus?.("this editor refused the insert", "error"); return; }
    // The execCommand fires `input`; read the result anyway so a host that suppresses
    // that event still ends up in sync with what its document now says.
    this.syncFromHost();
  }

  /**
   * Take the document's text when it has diverged from the buffer. NEVER writes.
   *
   * Called where the document is the authority and this adapter has no edit of its own to
   * apply: entering the field, and a click. A host can clear or rewrite its composer without
   * firing `input` at all — a framework re-render does exactly that — leaving the buffer
   * holding text the document no longer has. Anything that then compares the two and writes
   * the difference puts that text back: measured 2026-12-11, send a message, click out of
   * the window, click back, and the previous message reappeared (the click was the writer,
   * through `_commit`).
   */
  _adoptDocument({ keepCursor = false } = {}) {
    if (this._destroyed || this._draining || this._typing || this.engine.prompt) return;
    const text = this.driver.read(this.el);
    if (text === this.engine.hostText) return;
    const at = keepCursor ? this.engine.cursor : this.driver.cursor(this.el);
    this.engine.applyHostEdit(fromField(text), Number.isFinite(at) ? at : 0);
    this._lastText = this.engine.hostText;
    traceState("adopt-document", { domLen: text.length, bufLen: this.engine.hostText.length });
  }

  syncFromHost(options = {}) {
    const before = this.engine.hostText;
    const text = this.driver.read(this.el);
    const offset = this.driver.cursor(this.el);
    this.engine.applyHostEdit(fromField(text), offset);
    const endedVisual = this._afterHostEdit(before, options.fromInput === true);
    if (this.engine.hostText !== text) this._commit();
    else {
      this._lastText = text;
      if (options.deleted) {
        // The browser deleted text under a range it still holds. Collapse it here as well,
        // not only when a visual was live: the range is stale either way, and Chrome keeps
        // painting it over whatever moved into its place (Google Keep, 2026-11-24).
        this._ignoreSelectionUntil = Date.now() + 150;
        this._writeSelection();
        this.highlight.clear();
      }
      if (endedVisual) {
        // End the selection for real: our overlay goes, and so does the BROWSER's range —
        // a host edit moves the nodes under it, so a range left behind keeps painting and
        // appears to slide onto the text below (Google Keep, 2026-11-24).
        //
        // Chrome reports that range's `selectionchange` AFTER this input event, and the
        // adapter reads a range as "the user selected this" — which re-armed visual on a
        // range whose nodes the edit had moved. Ignore the echo window while we collapse it.
        this._ignoreSelectionUntil = Date.now() + 150;
        this._writeSelection();
        this.highlight.clear();
      }
      this._updateCaret();
    }
    if (endedVisual) this._emitMode();
  }

  /**
   * A host edit that changes the text invalidates a visual selection's anchor. Native Cut
   * and Paste are host edits, which is the accepted cost of letting the browser do them.
   */
  _afterHostEdit(before, fromInput = false) {
    // `fromInput` matters because a cut can leave our text EXACTLY as it was (the browser
    // removed what we had already accounted for) while the anchor is still live — the text
    // comparison alone let that case through, which is the Keep bug.
    if (this.engine.hostText === before && !fromInput) return false;
    if (this.engine.mode !== Mode.VISUAL && this.engine.mode !== Mode.VISUAL_LINE) return false;
    // A native Cut/Paste mutated the document behind the engine's back. Three things have
    // to happen, and the field reported all three as one symptom:
    //   1. it must be UNDOABLE, or `u` skips it and undoes an older command;
    //   2. visual mode ends — the range it was measured from is gone;
    //   3. it ends in the mode the selection was MADE FROM: one begun in insert goes back
    //      to insert, because that is where the next keystroke belongs.
    // Vim puts the cursor where the undone change BEGAN, not where the cursor happened to sit
    // when the host performed it: after a cut that is the first removed character, and after
    // Keep's <delete> it is the start of the line the text came from (reported 2026-11-26 —
    // landing at the end of the restored line instead).
    const after = this.engine.hostText;
    let began = 0;
    while (began < before.length && began < after.length && before[began] === after[began]) began++;
    const fromReplace = this.engine.visualReplaceOrigin;
    this.engine.recordHostEdit(fromField(before), began);
    if (fromReplace) {
      this._selectionReturn = null;
      this.engine.restoreReplaceFromVisual(this.engine.cursor);
    } else {
      this.engine.mode = this._selectionReturn || Mode.NORMAL;
      this.engine.visual = null;
    }
    return true;
  }

  /**
   * A native Cut/Paste the host performed without telling us through `input`.
   *
   * The document has NOT changed yet when the event fires (the browser or the host applies
   * it right after), so read it on the next tick — by then the text and the stale range are
   * both in place and the ordinary host-edit path can end visual and collapse them.
   */
  _onHostClipboard(event) {
    // The event fires before the edit lands, so this is the last moment the document is intact.
    this._snapshotBeforeHostEdit();
    // Do NOT bail on `defaultPrevented`: Keep cancels the default cut and performs it
    // inside its own model, so the flag says "the host took this", not "nothing happened".
    // Two checks, because that host applies the change after the event returns.
    const deleted = !event || event.type === "cut";
    setTimeout(() => this.syncFromHost({ fromInput: true, deleted }), 0);
    setTimeout(() => this.syncFromHost({ fromInput: true, deleted }), 80);
  }

  _onInput(event) {
    // `_drain` (and `_dispatchInput`) drive the document themselves; a host's echo of one
    // of those writes must not overwrite the text the drain is converging on.
    if (this._typing || this._draining) return;
    // A host DELETION can never leave a meaningful selection behind, whatever our mode was.
    const inputType = String((typeof event !== "undefined" && event && event.inputType) || "");
    this.syncFromHost({ fromInput: true, deleted: inputType.startsWith("delete") });
  }

  /**
   * Keep the document as it is BEFORE the host edits it.
   *
   * A paragraph break is MARKUP, not a character: dropping a "\n" into a `<span>` is a soft
   * break the host flattens on its next render, which is exactly how undoing a host delete
   * joined two lines in Google Keep (measured 2026-11-26). Snapshotting here means the undo
   * finds a state whose TEXT is the target and puts the original markup back —
   * `_commitBody` restores it verbatim, chips and blocks included.
   */
  _snapshotBeforeHostEdit() {
    const text = this.driver.read(this.el);
    traceState("snapshot", { len: text.length, blocks: this.el.children.length, snaps: this._snaps.length + 1 });
    this._remember(text, this.el.innerHTML);
  }

  /**
   * Read the document back after a key the HOST kept, when a selection is live.
   *
   * A host can delete text in its own model and tell us nothing at all — Google Keep
   * fires neither `beforeinput` nor `input` for <delete> on a selection (measured
   * 2026-11-26). The collapse of the native range is the usual signal and it is handled in
   * `_onSelectionChange`, but a host that re-renders and restores a range emits no change
   * at all, so after a destructive key we verify instead of assuming. Gated on a REAL text
   * change: a Backspace that deleted nothing must not end the selection.
   */
  _readbackHostEdit() {
    for (const ms of [0, 80]) setTimeout(() => {
      if (this._destroyed || this._typing || this._draining) return;
      if (this.driver.read(this.el) === this.engine.hostText) return;
      this.syncFromHost({ fromInput: true, deleted: true });
    }, ms);
  }

  /** Flat offsets of both ends of the host selection, or null when it is elsewhere. */
  _selection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!this.el.contains(range.startContainer)) return null;
    return {
      anchor: this.driver.offsetAt(this.el, sel.anchorNode, sel.anchorOffset),
      focus: this.driver.offsetAt(this.el, sel.focusNode, sel.focusOffset),
      collapsed: range.collapsed,
      button: null,
    };
  }

  /**
   * Is the field still ours? A host can REPLACE the composer element instead of reusing it - Lark
   * throws the whole widget away when the input is cleared - and every later hook of ours would then
   * be writing into a tree nobody renders. `isConnected` is what notices; `isContentEditable` alone
   * does not, because a detached node still reports its attribute (measured 2026-12-13).
   */
  _isOurs() {
    if (!this.el || !this.el.isContentEditable || !this.el.isConnected) return false;
    // AND THE HOST ITSELF KNOWS BETTER. A model host disposes a composer by dropping its zone while
    // leaving the element in the page (`ggdG` in Lark leaves the user typing into a "disposed text
    // area"), so the driver is asked when it can answer.
    const live = this.driver && typeof this.driver.isLive === "function" ? this.driver.isLive(this.el) : true;
    return live !== false;
  }

  _onSelectionChange() {
    if (!this._isOurs()) {
      // Let go completely: `onQuit` is the host's release (it removes our UI and marker);
      // a bare destroy would leave an orphaned badge behind.
      if (this.onQuit) this.onQuit();
      else this.destroy();
      return;
    }
    if (this._draining) return;
    if (this._composing) return;
    // `deleteRange` sets a REAL range as the edit primitive, and Chrome reports
    // selectionchange for it asynchronously — after the edit returned. Without this guard
    // the adapter reads its own edit selection as "the user selected this" and switches
    // to visual, which is what made `x` on a chip do nothing at all.
    if (Date.now() < this._ignoreSelectionUntil) return;
    if (document.activeElement !== this.el) return;
    if (this.engine.prompt || this._mouseDown) return;
    const sel = this._selection();
    if (!sel) return;
    if (this._isEcho(sel)) return;

    if (sel.collapsed) {
      // A collapsed caret while a selection is live has two causes, and they take opposite
      // answers. If the TEXT is unchanged, the host merely took our range away — put it
      // back. If the text moved, the host edited the document in its OWN model and said
      // nothing: Google Keep fires no `beforeinput` and no `input` for <delete> on a
      // selection (measured 2026-11-26; `x` and `s` were fine because they go through the
      // engine's own delete path), so this collapse is the only signal there is. Treating
      // it as a stolen range re-projected the stale anchor over the text that slid up.
      if (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE) {
        if (this.driver.read(this.el) !== this.engine.hostText) {
          this.syncFromHost({ fromInput: true, deleted: true });
          return;
        }
        // Collapsed while the engine is in charwise visual: our range was taken away.
        // Put it back, bounded (see textarea.js for why this is not a loop).
        if (this.engine.mode === Mode.VISUAL && !this._projectionOff) { this._reassert(); return; }
      }
      if (this.engine.mode === Mode.INSERT) {
        // While inserting, the host's insertion point IS the model. In replace mode a real
        // caret move finalizes the run and starts a fresh one at the new caret.
        this.engine.hostCaretMoved(fromField(this.driver.read(this.el)), sel.focus);
        this._lastText = this.engine.hostText;
        return;
      }
      this.engine.setCursorFromHost(sel.focus);
      this._writeSelection();
      this._updateCaret();
      return;
    }

    // A selection the host makes IS visual mode — same rule as the textarea adapter, in
    // every mode: a mouse drag, Shift+arrow, Ctrl-A. The range's own direction decides
    // which end is the head.
    const [anchor, head] = sel.anchor <= sel.focus
      ? [sel.anchor, sel.focus - 1]
      : [sel.anchor - 1, sel.focus];
    // Only when ENTERING visual: a second Shift+arrow reports another range
    // while we are already visual, and that must not overwrite the origin.
    if (this.engine.mode !== Mode.VISUAL && this.engine.mode !== Mode.VISUAL_LINE) {
      this._selectionReturn = this.engine.mode === Mode.INSERT ? Mode.INSERT : Mode.NORMAL;
    }
    // Adopting a selection is a READ. The write below used to be unconditional, and an
    // engine buffer that had drifted SHORT of the document (it did: 34 chars against the
    // document's 42, measured 2026-11-30 in Google Keep) then DELETED the difference — the
    // user drag-selected a line and eight characters of their note disappeared. The
    // document is the authority (`_commitBody` already says so): adopt its text FIRST, so
    // the offsets below index the same string, then take the selection. Never write here.
    const dom = this.driver.read(this.el);
    traceState("visual-from-host", { anchor, head, blocks: this.el.children.length,
      domLen: dom.length, engineLen: this.engine.hostText.length, same: dom === this.engine.hostText });
    if (dom !== this.engine.hostText) {
      traceState("visual-adopted-text", { blocks: this.el.children.length, domLen: dom.length, engineLen: this.engine.hostText.length });
      this.engine.setText(fromField(dom), Math.min(sel.focus, dom.length));
    }
    // AN ATOM CELL IS A CARET, NOT A RANGE (Edward, 2026-12-12). Lark refuses to let an @mention be
    // edited character by character: when the caret enters the cell the host selects the WHOLE cell.
    // Read as a range, every cursor step across a mention entered visual mode. A range that is
    // EXACTLY one atom is the host's caret in a selection's clothes; anything LARGER than that is
    // the user's own selection and still goes visual.
    if (this.engine.mode !== Mode.VISUAL && this.engine.mode !== Mode.VISUAL_LINE) {
      const atom = this.driver.atomCovering?.(this.el, Math.min(sel.anchor, sel.focus), Math.max(sel.anchor, sel.focus));
      if (atom) {
        if (this.engine.mode === Mode.INSERT) {
          this.engine.hostCaretMoved(fromField(dom), Math.min(atom.start, dom.length));
        } else {
          if (dom !== this.engine.hostText) this.engine.setText(fromField(dom), Math.min(atom.start, dom.length));
          this.engine.setCursorFromHost(Math.min(atom.start, dom.length));
        }
        this._lastText = dom;
        // Deliberately NOT written back: the host already has this cell selected, and answering its
        // own selection with another one is the loop that cost 0.10.8. Marking it expected makes the
        // echo a no-op instead.
        this._expectedSel = { anchor: sel.anchor, focus: sel.focus };
        this._updateCaret();
        this._emitMode();
        return;
      }
    }
    this.engine.enterVisualFromHost(anchor, head);
    this._lastText = dom;
    this._project();
    this._updateCaret();
    this._emitMode();
  }

  /** Is this event the echo of a selection write we just did? */
  _isEcho(sel) {
    const e = this._expectedSel;
    if (!e) return false;
    return sel.anchor === e.anchor && sel.focus === e.focus;
  }

  /** The host took our visual range away — put the engine's back, bounded. */
  _reassert() {
    const now = Date.now();
    this._reasserts = this._reasserts.filter((t) => now - t < 500);
    this._reasserts.push(now);
    if (this._reasserts.length > 3) {
      this._projectionOff = true;
      this.onStatus?.("this host keeps clearing the selection; painting it ourselves", "error");
      this._writeSelection();
      this._updateCaret();
      return;
    }
    this._project();
    this._updateCaret();
  }

  /**
   * The flat offset under a viewport point, or null when the point is elsewhere. Same
   * reason as the textarea adapter: with a range projected, the browser's shift+click
   * moves the other end from the one vim moves, so the click must come from the pointer.
   */
  _offsetAtPoint(x, y) {
    const pos = document.caretPositionFromPoint?.(x, y);
    if (!pos || !this.el.contains(pos.offsetNode)) return null;
    return Math.max(0, this.driver.offsetAt(this.el, pos.offsetNode, pos.offset));
  }

  _onMouseDown(e) {
    this._lastPointerAt = Date.now();
    this._lastPointerInside = this.el.contains(e.target);

    const target = e.composedPath?.()[0] ?? e.target;
    if (!(target === this.el || this.el.contains(target))) return;
    this._menuProjection = false;
    this._mouseDown = true;
    this._pressPoint = { x: e.clientX, y: e.clientY };
    this._beforeClick = {
      cursor: this.engine.cursor,
      mode: this.engine.mode,
      anchor: this.engine.visual ? this.engine.visual.anchor : this.engine.cursor,
    };
  }

  _onMouseUp(e) {
    const inside = this.el.contains(e.target) || document.activeElement === this.el;
    this._mouseDown = false;
    if (!inside) return;
    // Deferred by a tick: the browser finishes updating the selection after the event,
    // which is the same reason Input Vim's mouseup handler defers.
    setTimeout(() => {
      if (document.activeElement !== this.el || this.engine.prompt) return;
      const sel = this._selection();
      if (!sel) return;
      // See textarea.js: a drag can read as collapsed for one task after `mouseup`.
      const moved = this._pressPoint
        && (Math.abs(e.clientX - this._pressPoint.x) > 2 || Math.abs(e.clientY - this._pressPoint.y) > 2);
      if (moved && sel.collapsed && (this._dragRetry = (this._dragRetry || 0) + 1) < 4) {
        setTimeout(() => this._onMouseUp(e), 0);
        return;
      }
      this._dragRetry = 0;
      this._lastText = this.driver.read(this.el);
      const before = this._beforeClick;

      if (this.engine.mode === Mode.INSERT && sel.collapsed) {
        // A click while inserting: the host's insertion point is the model. A drag is a
        // selection, and a selection means visual mode in every mode.
        this.engine.hostCaretMoved(fromField(this._lastText), sel.focus);
        this._emitMode();
        return;
      }
      if (e.button === 2 && before && (before.mode === Mode.VISUAL || before.mode === Mode.VISUAL_LINE)) {
        this.engine.extendVisualToClick(sel.focus, before.anchor, before.cursor);
      } else if (e.shiftKey && before && (before.mode === Mode.VISUAL || before.mode === Mode.VISUAL_LINE)) {
        // See textarea.js: with a projected range the browser extends from its own anchor,
        // so the vim rule needs the click resolved from the POINTER.
        const click = this._offsetAtPoint(e.clientX, e.clientY);
        this.engine.extendVisualToClick(click ?? sel.focus, before.anchor, before.cursor);
      } else if (!sel.collapsed) {
        // A drag is adopted from the host's range; the press decides where it is anchored
        // (see textarea.js — a browser drag restarts even from inside the selection).
        const [a, h] = sel.anchor <= sel.focus
          ? [sel.anchor, sel.focus - 1]
          : [sel.anchor - 1, sel.focus];
        // Only when ENTERING visual: a second Shift+arrow reports another range
        // while we are already visual, and that must not overwrite the origin.
        if (this.engine.mode !== Mode.VISUAL && this.engine.mode !== Mode.VISUAL_LINE) {
          this._selectionReturn = this.engine.mode === Mode.INSERT ? Mode.INSERT : Mode.NORMAL;
        }
        this.engine.enterVisualFromHost(a, h);
      } else {
        // A bare click ends visual mode (vim's rule, mouse.c:769).
        const fromReplace = (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE)
          && this.engine.visualReplaceOrigin;
        if (fromReplace) {
          this._selectionReturn = null;
          this.engine.restoreReplaceFromVisual(sel.focus);
        } else {
          if (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE) {
            this.engine.mode = Mode.NORMAL;
            this.engine.visual = null;
          }
          this.engine.setCursorFromHost(sel.focus);
        }
      }
      // A CLICK IS NOT AN EDIT (2026-12-11). This used to `_commit()`, which writes the
      // engine's buffer into the document — so a click after the host had cleared its
      // composer put the previous message back. Adopt instead, and only re-project.
      this._adoptDocument();
      this._project();
      this._updateCaret();
      this._emitMode();
    }, 0);
  }

  /**
   * See textarea.js: charwise visual already has a real native selection, so the menu needs
   * no suppressing; VISUAL LINE projects its range just before the menu opens (a native
   * range cannot paint its bar, so it normally stays collapsed) and the overlay steps
   * aside.
   */
  _onContextMenu() {
    if (this.engine.mode !== Mode.VISUAL_LINE) return;
    const sel = this.engine.visualSelection();
    if (!sel) return;
    const flat = this.driver.read(this.el).length;
    const from = Math.max(0, Math.min(sel.from, flat));
    const to = Math.max(from, Math.min(sel.to, flat));
    this._expectedSel = { anchor: from, focus: to };
    this.driver.project(this.el, from, to);
    this._menuProjection = true;
    this.highlight.clear();
  }

  /**
   * The mode this field should come back in, judged when every fact has arrived.
   *
   * A pointer press and the WINDOW's blur are two events with no guaranteed order, and the
   * window one does not exist at all when the leave is "clicked another app". Judging on the
   * way out read `_windowBlurAt` as 0 and came back in NORMAL (reported 2026-12-11, after the
   * first attempt at this fix). Judging on the way back in has both facts.
   */
  _modeFromBlur() {
    const moment = this._blurMoment;
    this._blurMoment = null;
    if (!moment) return null;
    const deliberate = deliberateLeave({
      pointerAt: moment.pointerAt,
      pointerInside: moment.pointerInside,
      windowBlurAt: this._windowBlurAt,
      tabAt: this._lastTabAt,
      documentLeft: moment.documentLeft === true,
    });
    // Which signal was actually there, and how old it was: the difference between "the user
    // left by leaving the window" and "a host ate the Escape" is exactly this line, and a
    // field report can only say which mode it came back in.
    traceState("blur-return", {
      mode: moment.mode || "NORMAL",
      pointerAge: moment.pointerAt ? Date.now() - moment.pointerAt : null,
      windowBlurAge: this._windowBlurAt ? Date.now() - this._windowBlurAt : null,
      documentLeft: moment.documentLeft === true,
      deliberate,
    });
    return deliberate ? moment : null;
  }

  _onBlur() {
    const active = document.activeElement;
    if (this.engine.prompt || active?.classList?.contains("jsbarevi-prompt")) return;
    // See textarea.js: leaving insert on a blur must still take vim's step to the left,
    // or the block lands on the character after where the beam was. The mode is
    // remembered first, so the field comes back the way it was left (focus-mode.js).
    // Only a DELIBERATE leave remembers INSERT — a pointer press outside the field
    // (see textarea.js): a key-driven blur is normally another extension taking the
    // Escape, and restoring INSERT there undoes what the user asked for.
    // Judge LATER, in the focus handler: when this runs the WINDOW's blur may not
    // have been dispatched yet (measured 2026-12-11 on OpenCode/Chrome: clicking another
    // app blurs the FIELD first), so "the window lost focus" is not knowable here.
    this._blurMoment = {
      mode: modeToReturn(this.engine),
      // The position too: the browser parks the caret at offset 0 on the way back in, so
      // "the way it was left" cannot be read from the document.
      cursor: this.engine.cursor,
      pointerAt: this._lastPointerAt,
      pointerInside: this._lastPointerInside,
      documentLeft: false,
    };
    // Read AFTER this task: the document is still focused while the element blurs, so
    // asking now answers about the state we are leaving, not the one we are in.
    {
      const moment = this._blurMoment;
      const check = () => {
        if (this._blurMoment !== moment) return;
        try { if (!document.hasFocus()) moment.documentLeft = true; } catch { /* no document */ }
      };
      setTimeout(check, 0);
      setTimeout(check, 30);
    }
    traceState("blur-moment", { mode: this._blurMoment.mode || "NORMAL", cursor: this.engine.cursor, domCaret: this.driver.cursor(this.el) });
    this._returnMode = null;
    if (this.engine.mode === Mode.INSERT || this.engine.replaceSession) this.engine.feed("Esc");
    this.engine.reset();
    // A blurred composer must not keep a selection no mode owns. Dropping the ranges
    // rather than writing a caret: `setCursorAt` REFOCUSES a contenteditable in Chromium
    // (measured — the focus handler then restored INSERT and the blur never happened).
    try { window.getSelection()?.removeAllRanges(); } catch { /* nothing selected */ }
    this.caret?.hide();
    this.highlight.clear();
    this.onModeChange?.(this.engine.mode, "");
  }

  _onFocus() {
    const moment = this._returnMode ? { mode: this._returnMode, cursor: null } : this._modeFromBlur();
    const remembered = moment ? moment.mode : null;
    this._returnMode = null;
    applyReturnedMode(this.engine, remembered);
    // Coming back into the field: whatever the document says now is the truth. This is the
    // other half of the 2026-12-11 resurrection: the blur left the buffer holding a message
    // the host had already cleared, and the next write put it back.
    //
    // ...but on a DELIBERATE return the document does not get to dictate the caret.
    // Chromium parks it at offset 0 when the field is focused again after a keyboard leave
    // (Tab) or a re-render, so adopting it moved the cursor to the start of the text on
    // every return — reported 2026-12-11 with the mode bug, and just as bad on its own.
    // "The way it was left" is the mode AND the position.
    this._adoptDocument({ keepCursor: !!moment });
    if (moment) {
      // The remembered cursor, not `engine.cursor`: the browser's caret write on the way in
      // reaches the engine through selectionchange before this runs.
      const want = Math.min(Number.isFinite(moment.cursor) ? moment.cursor : this.engine.cursor,
        this.engine.hostText.length);
      // The ENGINE first, and synchronously — and through `_setEngineCursor`, not
      // `setCursorFromHost`: the latter clamps to a CHARACTER, so an insertion point at the
      // END of the text (offset == length, which is the buffer's newline) came back one
      // character left. That is the reported "the caret moves once and only once": cycle 1
      // left the engine one behind the document, cycle 2 then remembered that and moved the
      // visible caret, and every cycle after that agreed with itself.
      traceState("focus-return", { moment: moment.cursor, want, engine: this.engine.cursor, dom: this.driver.cursor(this.el) });
      this._setEngineCursor(want);
      this._restoreCursor(want);
    }
    this._emitMode();
  }

  /** Put the ENGINE's cursor where the host's was, INSERT semantics included. */
  _setEngineCursor(at) {
    if (this.engine.mode === Mode.INSERT || this.engine.replaceSession) {
      // `setText` knows an insertion point may sit AFTER the last character; in INSERT it
      // keeps it there instead of clamping onto a character (see engine.setText).
      this.engine.setText(this.engine.hostText, at);
    } else {
      this.engine.setCursorFromHost(at);
    }
  }

  /**
   * Put OUR caret back after a deliberate return, and ignore the host's echo of it.
   *
   * The same machinery `reclaimFocus()` uses, except it also applies in INSERT: there the
   * host owns the caret while you type, but returning to a field must not silently move the
   * insertion point to the beginning of the text.
   */
  _restoreCursor(at) {
    const want = Math.min(Number.isFinite(at) ? at : this.engine.cursor, this.engine.hostText.length);
    this._ignoreSelectionUntil = Date.now() + 150;
    let tries = 0;
    const put = () => {
      // The field may not be the active element yet on the first frame (focus arrives with
      // the window), and a write into a blurred contenteditable REFOCUSES it — so wait for
      // it, bounded, instead of dropping the restore on the floor.
      if (document.activeElement !== this.el) {
        if (tries++ < 12) setTimeout(put, 16);
        return;
      }
      this._ignoreSelectionUntil = Date.now() + 80;
      this.driver.place(this.el, want);
      this._updateCaret();
    };
    put();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(put);
  }

  /**
   * The host took focus away without a pointer press, and the content script's focus guard
   * is about to hand the field back (`guardEscape` in content.js: a key-driven focus loss
   * is an Escape).
   *
   * Chromium parks the caret at the START of a contenteditable when it is focused again.
   * That is the browser's default, not a gesture, and this adapter was adopting it: the
   * engine's cursor jumped to column 0 (measured 2026-12-01 in OpenCode's web composer —
   * Escape blurred the composer, the guard reclaimed it, `selectionchange(0)` followed, and
   * `x` then deleted the FIRST character of the prompt, `h` could not move off it, and the
   * block sat at the beginning of the line). `focus-mode.js` already says the field comes
   * back the way it was left — the caret is part of "the way it was left", which is the
   * half that was missing.
   */
  reclaimFocus() {
    // Swallow the echo of the browser's own caret write. 150 ms is the window this adapter
    // already uses after a host edit, and the measured echo lands within ~25 ms of FOCUS.
    this._ignoreSelectionUntil = Date.now() + 150;
    const restore = () => {
      if (document.activeElement !== this.el) return;
      // INSERT owns the caret in the host; there is nothing of ours to put back.
      if (this.engine.mode === Mode.INSERT || this.engine.replaceSession) return;
      this._ignoreSelectionUntil = Date.now() + 80;
      this._project();
      this._updateCaret();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
    else restore();
  }

  // -------------------------------------------------------------------------
  // keys
  // -------------------------------------------------------------------------

  _onKeydown(e) {
    // A key aimed at a composer the host has already thrown away is not ours to consume - and a hook
    // that keeps answering on a dead node is half of the "duplicate widget" failure the host then
    // produces (measured 2026-12-13).
    if (!this._isOurs()) { if (this.onQuit) this.onQuit(); else this.destroy(); return; }
    // An Escape is an Escape even when it lands somewhere else: another extension blurs the
    // field on Escape first, so by the time the key arrives the target is <body> — and a
    // handler that checks the target before noting the key leaves `_returnMode` set to
    // INSERT, which the focus reclaim then restores. Escape "just moved the cursor left"
    // was exactly this (measured live, 2026-11-24).
    if (e.key === "Escape") { this._lastEscapeAt = Date.now(); this._returnMode = null; this._blurMoment = null; }
    // Noted before any target check: a Tab the host took still means the user walked away.
    if (e.key === "Tab") this._lastTabAt = Date.now();
    if (e.__jsbareviSynthetic) return;           // a key WE dispatched (probe or edit)
    const target = e.composedPath?.()[0] ?? e.target;
    if (!(target === this.el || this.el.contains(target))) return;
    // See textarea.js: the composition guard belongs to insert mode only, otherwise a
    // stale isComposing flag eats one keystroke after every Escape.
    if (e.isComposing && (this.engine.mode === Mode.INSERT || this.engine.replaceSession)) {
      this.onKeyConsumed?.("composing");
      return;
    }
    // See textarea.js: Shift+caret is the host's everywhere except VISUAL LINE, which has
    // no native selection to extend.
    this._menuProjection = false;
    const key = shiftMotionFor(e, this.engine.mode) ?? tokenFor(e, this.engine.mode);
    if (key == null) {
      // The host owns this key, but if a selection is live and the key can destroy text we
      // cannot rely on being told (see _readbackHostEdit).
      traceState("declined", { key: e.key, mode: this.engine.mode, live: !!this.engine.visual });
      if (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE) {
        this._snapshotBeforeHostEdit();
        if (e.key === "Delete" || e.key === "Backspace") this._readbackHostEdit();
      }
      return;
    }

    const wasInsert = this.engine.mode === Mode.INSERT || !!this.engine.replaceSession;
    const r = this.engine.feed(key);
    // An Escape always wins over the mode the field would come back in — including when
    // ANOTHER extension blurred the field first (it sets `_returnMode` from the mode it
    // found), and the focus-reclaim then walks us straight back into INSERT. Clearing it
    // here is what makes Escape stick regardless of who saw the blur first.
    if (key === "Esc") { this._returnMode = null; this._blurMoment = null; }
    if (!wasInsert && (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE)) {
      if (key === "v" || key === "V") this._selectionReturn = null;
    }
    this._emitMode();
    if (r.insertText != null) {
      // `<C-r>{register}`. execCommand rather than a text-node rewrite: it is the
      // host's own undo entry, and it cannot delete a chip the register ends inside.
      e.preventDefault();
      e.stopImmediatePropagation();
      this._insertFromRegister(r.insertText);
      return;
    }

    if (r.prompt) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.onPrompt?.(r.prompt.kind, r.prompt.initial ?? "");
      return;
    }
    if (!r.handled) {
      // Declined, so the host performs it (Ctrl-X in visual is a native cut): same snapshot.
      if (this.engine.mode === Mode.VISUAL || this.engine.mode === Mode.VISUAL_LINE) this._snapshotBeforeHostEdit();
      return;                                         // insert mode: the host types
    }
    this.onKeyConsumed?.(key);

    // preventDefault AND stopImmediatePropagation: the host's own keymap must not
    // also act on a key the engine just consumed. In a plain textarea there is
    // nothing to suppress; in a composer this is the difference between `j` moving
    // and `j` navigating, or Enter moving a line and Enter sending the message.
    e.preventDefault();
    e.stopImmediatePropagation();
    this._commit();
  }

  /**
   * Escape whose keydown never reached us.
   *
   * PORTED FROM INPUT VIM (event-interceptor.js): "if keydown was swallowed by the
   * page, handle Escape on keyup". Another extension (Vimium) or a host's own key
   * driver can consume the keydown and stop propagation; nobody consumes the keyup.
   * Returns true when it changed something.
   */
  handleEscape() {
    // An Escape always wins over the mode the field would have come back in (see
    // focus-mode.js): the user asked to leave insert, a focus regain must not undo it.
    this._returnMode = null;
    this._blurMoment = null;
    if (this.engine.mode === Mode.NORMAL && !this.engine.prompt) return false;
    const r = this.engine.feed("Esc");
    this._emitMode();
    if (r.prompt) return false;
    if (r.handled) this._commit();
    return !!r.handled;
  }

  finishPrompt(kind, value) {
    this.engine.prompt = kind === "ex" ? "ex" : kind === "search" ? "search" : null;
    const r = this.engine.submitPrompt(value);
    if (r.quit) {
      // `:q` — the host lets go of this field; nothing to commit, and no mode to emit.
      // The engine has no listeners to remove, so this is the host's call, not ours.
      this.onQuit?.();
      return;
    }
    this._commit();
    this._emitMode();
  }

  cancelPrompt() {
    this.engine.prompt = null;
    this._emitMode();
  }

  // -------------------------------------------------------------------------
  // engine → host
  // -------------------------------------------------------------------------

  /** Write the engine's buffer back, touching only the span that changed. */
  _commit() {
    // The DOM writes below drop the native selection, so the projection and the caret are
    // re-established for EVERY path out of this method — refused edits included.
    try {
      this._commitBody();
    } finally {
      this._project();
      this._updateCaret();
    }
  }

  _commitBody() {
    this._commitSeq++;
    // A host can declare that it needs one edit per tick (the driver's `slowEdits`, which
    // the default driver reads from `__jsbareviSlowEdits` — set from the payload's runtime
    // config). Detection alone is too slow to rely on: Lark repaints its model back SECONDS
    // later, so the 80 ms check never fires and the adapter never learns.
    const caps = this.driver.capabilities();
    if (!this._slow && (caps.slowEdits || caps.destructiveEdits === "keys")) this._slow = true;
    const next = this.engine.hostText;
    // The document is the base, not our memory of it. A host that reflows its own DOM between
    // our edits — Google Keep drops a paragraph it has emptied, and fires nothing — leaves the
    // cached text stale, and diffing against a stale base lands the change at the wrong
    // offset: undoing a host delete put the restored line INSIDE the following line, joining
    // them (measured 2026-11-26, and reproducible only once the fixture reflows too).
    const prev = this.driver.read(this.el);
    this._lastText = prev;
    if (next === prev) return;
    const html = this.el.innerHTML;
    const restore = this._snaps.find((s) => s.text === next && s.html !== html);
    if (restore) {
      traceState("restore", { fromBlocks: this.el.children.length, nextLen: next.length, prevLen: prev.length, snaps: this._snaps.length });
      // An exact restoration (vim's u, or a redo): put the host's own markup back so
      // chips and inline marks survive. A text diff cannot re-create an element, and
      // undoing a deleted mention into plain text would be a lie about the document.
      this.el.innerHTML = restore.html;
      this._lastText = next;
      this._dispatchInput();
      this._nudgeRepaint();
      // …and then WATCH it. This branch used to return without any verification, while the
      // other write paths end in `_verifySoon()`. A host that repaints its own model can
      // therefore collapse the paragraph breaks we just restored, and nobody notices —
      // which is precisely "undo messed up the line breaks" (Google Keep, 2026-11-30).
      // Worse, `_verifyNow`'s rule for a break-only difference is to ADOPT it silently
      // (right for a host normalizing its own line model, wrong for a lost line), so even
      // with verification a lost break would have been accepted. Re-assert instead.
      this._reassertRestore(restore.html, next, 0);
      return;
    }
    this._remember(prev, html);
    // `o` / `O` open a LINE. That is a structural edit, and it belongs at the end (or start)
    // of the current line — not wherever a character diff happens to land. When the engine's
    // buffer has drifted from the document, the diff offset falls MID-block and the generic
    // write produces one block holding two breaks ("two new lines", caret left behind in
    // Google Keep, 2026-11-30). Handle it the way Input Vim's `_doInsertEnter` does:
    // insertParagraph at the line boundary, a second one for a mid-block split, and
    // reposition the caret on the next tick because the host's DOM updates settle later.
    const entry = this.engine.insertEntry;
    if (entry && (entry.kind === "o" || entry.kind === "O") && !this._slow) {
      const opened = this._openLineEntry(entry.kind, prev, next);
      if (opened === "blocked") {
        // THE GESTURE IS FORBIDDEN ON THIS HOST. Completing it through the text path is what kept
        // producing the old caret bug while every layer below claimed to refuse: a text newline is
        // not a structural break, so the host settles the caret wherever its own line model says.
        // Restore the buffer to the document and do nothing.
        this._lastText = this.driver.read(this.el);
        this.engine.setText(fromField(this._lastText), Math.min(this.engine.cursor, this._lastText.length));
        this.onStatus?.("the line break could not be verified on this host - the document was left alone", "error");
        return;
      }
      if (opened) {
        this._lastText = this.driver.read(this.el);
        this._dispatchInput();
        this._verifySoon();
        return;
      }
    }
    // The miss is the interesting case: a snapshot SHOULD have matched an exact undo, and
    // when it does not the text diff runs against block structure it cannot rebuild.
    traceState("diff", { snaps: this._snaps.length, nextLen: next.length, prevLen: prev.length,
      nextBlocks: next.split("\n").length, prevBlocks: prev.split("\n").length, htmlLen: html.length });

    // A host that has already disagreed once gets the slow path from then on.
    if (this._slow) {
      this._target = next;
      this._drain();
      return;
    }

    const { from, to, insert } = diffRange(prev, next);
    // WHICH characters, not just how many: `from`/`to` in flat offsets, and the inserted
    // text quoted. An offset that sits at 0 (or at a block boundary) is the signature of
    // the empty-block normalization that sends an insert into the block BELOW.
    traceState("diff-range", { from, to, del: to - from, ins: JSON.stringify(insert).slice(0, 40),
      prevBlocks: this.el.children.length, prevLen: prev.length, nextLen: next.length });

    // A host can forbid edits that DELETE text (the driver's `destructiveEdits === false`;
    // the default driver reads it from `__jsbareviDestructiveEdits`, set by the payload).
    // Lark's editor-kit keeps its own model: it accepts our deletions and then re-inserts
    // what we removed, so a deletion there is a fight with no winner — measured
    // 2026-11-24: per-tick deletes applied, then the host re-inserted them, 59 deletes in one
    // second. Refuse cleanly instead: no DOM write, no loop, and say why once.
    if (to > from && caps.destructiveEdits === false) {
      globalThis.__jsbareviReport?.("edit-blocked", JSON.stringify({ from, to, insert, prev, next }).slice(0, 900));
      this._lastText = this.driver.read(this.el);
      this.engine.setText(fromField(this._lastText), Math.min(this.engine.cursor, this._lastText.length));
      this.onStatus?.("this host blocks edits that delete text — Esc/:q to leave", "error");
      return;
    }

    let ok = true;
    this._ignoreSelectionUntil = Date.now() + 60;
    // Our OWN edit. `execCommand` fires `input` synchronously, and letting that echo through
    // adopts the caret the editing pipeline happened to leave behind — which is how `u` after
    // a host delete put the cursor at the END of the restored line instead of where the change
    // began (reported 2026-11-26). The write path re-reads and compares the document below.
    this._typing = true;
    try {
      if (to > from) {
        // A deletion never half-covers an unbreakable element: `x` on a mention deletes the
        // whole mention, because that is the only thing the host can do.
        const range = this.driver.snapRange(this.el, from, to);
        ok = this.driver.deleteRange(this.el, range.from, range.to);
        if (ok && insert) ok = this.driver.insertWithBreaks(this.el, this.driver.snapInsert(this.el, range.from), insert);
      } else if (insert) {
        ok = this.driver.insertWithBreaks(this.el, this.driver.snapInsert(this.el, from), insert);
      }
    } finally {
      this._typing = false;
    }
    if (!ok) {
      // The host refused. Do not rewrite its document to force the point: re-read what is
      // really there and say so.
      globalThis.__jsbareviReport?.("edit-refused", JSON.stringify({ from, to, insert, prev, next }).slice(0, 900));
      this._lastText = this.driver.read(this.el);
      this.engine.setText(fromField(this._lastText), Math.min(this.engine.cursor, this._lastText.length));
      this.onStatus?.("this editor refused the edit", "error");
      return;
    }

    const actual = this.driver.read(this.el);
    this._lastText = actual;
    if (actual !== next) {
      // The host re-styled its own document. Two shapes, and only one of them is a problem:
      //
      //   * ONLY line breaks differ — the host collapsed a block that a change command
      //     emptied (`S`, `cc`, `ciw` on a one-word line) or added the placeholder it
      //     needs. That is the host's line model, not a lost edit, so it is adopted
      //     SILENTLY: a red status line for the host's own normalization trains the user
      //     to ignore the status line.
      //   * any other difference — text survived that we deleted, or disappeared that we
      //     did not remove. That is a host with its own model that did not apply the edit.
      const breaksOnly = withoutBreaks(actual) === withoutBreaks(next);
      const removedMore = withoutBreaks(actual).length < withoutBreaks(next).length;
      this.engine.setText(fromField(actual), Math.min(this.engine.cursor, actual.length));
      globalThis.__jsbareviReport?.(breaksOnly ? "edit-reflowed" : removedMore ? "edit-mismatch" : "edit-reverted", JSON.stringify({
        from, to, insert, prev, next, actual,
      }).slice(0, 900));
      if (removedMore) {
        // The host took MORE than we asked — an unbreakable element went whole, which is
        // the only thing it can do. Adopt its document and say so once.
        this.onStatus?.("the host removed more than the command asked for (an unbreakable element)", "error");
        this._dispatchInput();
        this._verifySoon();
        return;
      }
      if (!breaksOnly && this.policy.onHostRevert === "drop") {
        // NOT RETRIED THROUGH THE VIEW. "One character per tick" is the contenteditable layer,
        // which on a model-owning host is a repaint target, not a document — the Google Keep dead
        // end in miniature. Adopt what the host has, report it, and let the next command start from
        // a document we can address.
        //
        // AND PUT THE HOST'S MODEL BACK ON IT. A dropped edit is recoverable; a model that kept the
        // edit while the screen did not is the split pair that refuses every later command (live
        // 2026-12-13: one `dd`, then nothing worked until the field was reloaded).
        this.driver.reconcile?.(this.el, actual);
        this.onStatus?.("the host keeps the document itself; the command was dropped", "error");
        return;
      }
      if (!breaksOnly) {
        // Stop asking this host for range edits, and finish the command the slow way so
        // the user is not left with a half-applied change.
        this._slow = true;
        this.engine.setText(fromField(next), Math.min(from, next.length));
        this._target = next;
        this._dispatchInput();
        this._drain();
        return;
      }
    }
    this._dispatchInput();
    this._verifySoon();
  }

  /**
   * The host can rewrite its document AFTER we finish, and tell nobody.
   *
   * The check above runs in the same tick, so it sees the DOM we just wrote and reports
   * success — while a host with its own model can paint that model back over the field a
   * moment later, with no `input` event to announce it. The result is ghost text: the field
   * shows what we deleted and the next keystrokes land at a caret the content does not back.
   *
   * Read the field once, shortly after, and ADOPT what the host really has — a host is the
   * authority on its own document. Two content mismatches are enough to conclude the host
   * models its own text, and from then on it gets one edit per tick (`_drain`).
   */
  _verifySoon() {
    clearTimeout(this._verifyTimer);
    clearTimeout(this._verifyLate);
    const seq = this._commitSeq;
    // A host that repaints lazily can take seconds. Check once quickly and once late, so a
    // silent rewrite is caught before it can eat the next keystroke.
    this._verifyLate = setTimeout(() => this._verifyNow(seq), 1200);
    this._verifyTimer = setTimeout(() => {
      this._verifyNow(seq);
    }, 80);
  }

  _verifyNow(seq) {
    {
      const actual = this.driver.read(this.el);
      const expected = this._lastText;
      if (actual === expected) return;
      this._lastText = actual;
      this.engine.setText(fromField(actual), Math.min(this.engine.cursor, actual.length));
      // Line breaks are the host's own line model — adopt them silently, exactly as
      // `_commit` does. Only a CONTENT difference means the host rewrote our edit.
      if (withoutBreaks(actual) === withoutBreaks(expected)) return;
      // One repaint is proof enough: from here on this host gets one edit per tick. The
      // edit that revealed it is absorbed rather than chased — a host that just refused
      // would only refuse again, and chasing it would fight the person typing.
      if (this.policy.onHostRevert === "drop") {
        // ...except on a host that owns the document: the slow path is the view layer, and this
        // host repaints from the model. Absorb, report, and never crawl (see _commit). The model is
        // put back on the host's document here too, because THIS is the path an asynchronous revert
        // arrives on (a repaint that is later undone), and a split pair cannot be recovered from.
        this.driver.reconcile?.(this.el, actual);
        this.onStatus?.("the host keeps the document itself; the command was dropped", "error");
        return;
      }
      this._slow = true;
      this.onStatus?.("the host re-rendered the text after the edit", "error");
      globalThis.__jsbareviReport?.("edit-reverted", JSON.stringify({
        expected: expected.slice(0, 300),
        actual: actual.slice(0, 300),
      }).slice(0, 900));
    }
  }

  /**
   * Open a line for `o` / `O`, as a PARAGRAPH at the line boundary.
   *
   * `o` and `O` are structural: vim opens a line below / above the line the caret is on,
   * whatever column it sits in. A character diff cannot say that — it says "a newline at
   * offset N", which is only a line boundary while the engine's buffer and the document
   * agree. They drift (a host edit, a reflow), the offset lands MID-block, and Chrome turns
   * one text newline into one block holding two breaks: two lines appear and the caret has
   * nowhere new to go.
   *
   * Input Vim's `_doInsertEnter` solved this and is the model here: anchor at the computed
   * line boundary, use `insertParagraph` (the host's own "new line"), issue a SECOND one
   * when the boundary turned out to be mid-block, and move the caret on the next tick —
   * their comment says it plainly: "Cursor lands on the wrong block after insertParagraph.
   * Defer repositioning so ProseMirror's async DOM updates settle."
   */
  _openLineEntry(kind, prev, next) {
    const blocks = this.driver.blocks(this.el);
    if (blocks.length === 1 && blocks[0] === this.el) return false; // flat host: "\n" IS the line
    const d = diffRange(prev, next);
    if (d.to !== d.from || d.insert !== "\n") return false;        // not a bare newline
    const at = d.from;
    const lineStart = prev.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
    // `o` opens BELOW the line, so the split belongs at that line's END. The diff reports
    // the position right AFTER its existing newline (the inserted one is adjacent to it),
    // which is the START of the next line — one character too far.
    const anchor = kind === "o"
      ? (at > 0 && prev[at - 1] === "\n" ? at - 1 : at)
      : lineStart;
    traceState("open-line", { kind, at, lineStart, anchor, blocks: blocks.length });
    if (!this.driver.insertParagraphAt(this.el, anchor)) {
      // Three outcomes, and they are NOT the same thing:
      //   "blocked" - this host accepts only its own structural break: do NOT complete it as text
      //   false     - not a structural candidate (flat host, a non-newline diff): fall through
      if (this.policy.lineOpenFallback === "refuse") return "blocked";
      return false;
    }
    let text = this.driver.read(this.el);
    if (text !== next) {
      this.driver.insertParagraphAt(this.el, anchor);                           // mid-block split needs two
      text = this.driver.read(this.el);
      if (text !== next) return false;
    }
    const caret = kind === "o" ? anchor + 1 : anchor;
    // The host pads an empty block with its own placeholder <br>, and Keep leaves TWO of
    // Reposition on the next tick: the host's DOM settles after `insertParagraph`
    // (Input Vim's `_doInsertEnter` defers for the same reason). No trimming here — a host
    // that pads the block it did not create is detected as app-owned and stopped instead of
    // being corrected on a timer.
    setTimeout(() => {
      if (this.engine.mode === Mode.INSERT) {
        // `placeExact` when the host can express a caret in its OWN coordinates: the o/O target
        // is a line start, which is the one flat offset a DOM projection cannot disambiguate
        // (an empty block's placeholder, plus a host's trailing empty blocks). That ambiguity is
        // the "caret off by two" half of a trade-off that took two evenings; the model has no
        // phantom blocks, so the same number means the same thing on both sides.
        this._ignoreSelectionUntil = 0;
        (this.driver.placeExact || this.driver.place).call(this.driver, this.el, caret);
        this._updateCaret();
      }
    }, 0);
    return true;
  }

  /**
   * Make the browser actually paint a subtree we just replaced.
   *
   * `innerHTML = restore.html` puts the right blocks in the DOM, and in Google Keep the
   * screen keeps showing the OLD line until something else invalidates it — the user
   * reported "any single cursor movement fixes it", and the document read back perfect
   * while the paint was stale (2026-11-30). A caret move is what normally invalidates
   * those line boxes, and moving the user's cursor to fix our own write is not a fix.
   *
   * So invalidate the layer ourselves: a compositing hint plus a forced style/layout
   * flush, then put the style back. Reversible, caret-free, and cheap — one element, one
   * frame.
   */
  _nudgeRepaint() {
    const el = this.el;
    if (!el || !el.style) return;
    const before = el.style.transform;
    try {
      el.style.transform = "translateZ(0)";
      void el.offsetHeight;
      el.style.transform = before;
      void el.offsetHeight;
    } catch { /* a paint hint must never break the edit */ }
  }

  /**
   * Make a restored markup line survive the host's own render.
   *
   * `_snaps` restoration puts the host's original blocks back verbatim, and a host that
   * keeps its own document model can paint that model over the top a moment later. When
   * what comes back is missing a LINE, that is not the host's line model — it is the
   * user's paragraph — so re-assert the markup, bounded, and then say so. Deliberately no
   * cursor move: a `j`/`k` nudge forces a re-render, which only helps a stale paint and
   * moves the caret the user is working with (2026-11-30).
   *
   * Once the user types, the text is theirs and this stops: it only ever re-asserts the
   * exact buffer the undo produced.
   */
  _reassertRestore(html, text, attempt) {
    clearTimeout(this._restoreTimer);
    this._restoreTimer = setTimeout(() => {
      if (this.engine.hostText !== text) return;      // the user typed on; their text wins
      const actual = this.driver.read(this.el);
      if (actual === text) return;                    // it held
      traceState("restore-reverted", { attempt, blocks: this.el.children.length, len: actual.length, want: text.length });
      if (attempt >= 2) {
        // Out of attempts: leave the engine agreeing with the document (a disagreement is
        // the ghost-text failure mode) and tell the user once, in the field.
        this.engine.setText(fromField(actual), Math.min(this.engine.cursor, actual.length));
        this._lastText = actual;
        globalThis.__jsbareviReport?.("restore-reverted", JSON.stringify({
          attempt, want: text.slice(0, 200), actual: actual.slice(0, 200),
        }).slice(0, 900));
        this.onStatus?.("this host reverted the restored line breaks", "error");
        return;
      }
      this.el.innerHTML = html;
      this._lastText = text;
      this._dispatchInput();
      this._nudgeRepaint();
      this._reassertRestore(html, text, attempt + 1);
    }, attempt === 0 ? 60 : 200);
  }

  /**
   * Make the DOM converge on `this._target`, ONE edit per tick.
   *
   * This is the shape a host with its own document model can actually apply. Lark's
   * `editor-kit` takes exactly one edit per input event and applies the `inputType` it is
   * given — a burst issued in one tick collapses into a single model update, so a
   * multi-character deletion has to be delivered as a sequence of single backward deletes,
   * each in its own tick (measured 2026-11-24: seven deletes in one tick reached the model
   * as one, and `est` came back; a single ranged delete lost six of seven).
   *
   * The engine stays the authority on TEXT: every keystroke just moves `_target`, and this
   * loop chases it. Nothing is dropped and nothing races, because a keystroke never writes
   * the DOM directly.
   */
  async _drain() {
    if (this._draining) return;
    this._draining = true;
    let changed = false;
    let stuck = 0;
    let lastSeen = null;
    let noProgress = 0;
    let best = Infinity;
    try {
      for (let guard = 0; guard < 800; guard++) {
        if (this._destroyed) break;
        const current = this.driver.read(this.el);
        if (current === this._target) break;
        // A host that keeps putting the same text back (it does not believe the edit):
        // stop after two attempts and adopt what it really has.
        if (current === lastSeen) {
          if (++stuck > 2) break;
        } else {
          lastSeen = current;
          stuck = 0;
        }
        // MONOTONIC PROGRESS OR STOP. A host that fights the edit (Lark re-inserts a
        // character we just removed) turns this loop into a visible thrash — hundreds of
        // deletes a second. Distance to the target must keep shrinking; if it does not for
        // three steps, give up, adopt what the host has, and report it.
        const distance = Math.abs(current.length - this._target.length);
        if (distance < best) { best = distance; noProgress = 0; }
        else if (++noProgress > 3) break;

        const { from, to, insert } = diffRange(current, this._target);
        if (to > from) {
          // One character per tick — except a span so large that stepping through it would
          // take longer than the user is willing to wait.
          this._ignoreSelectionUntil = Date.now() + 60;
        const viaKeys = this.driver.capabilities().destructiveEdits === "keys";
        const ok = to - from > 160 && !viaKeys
            ? this.driver.deleteRange(this.el, from, to)
            : viaKeys
              ? this.driver.backspaceViaKey(this.el, Math.min(to, current.length))
              : this.driver.deleteBackwardAt(this.el, Math.min(to, current.length));
          if (!ok) break;
          changed = true;
          // A host edited through its own key pipeline applies the edit ASYNCHRONOUSLY: its
          // model lands a few tens of milliseconds after the key. Measuring in the same tick
          // made the drain stop one character early and the host repaint the survivor on the
          // next keystroke (`abc` became `tbc`, measured 2026-11-24). Give it room to land.
          await new Promise((resolve) => setTimeout(resolve, viaKeys ? 30 : 0));
          continue;
        }
        if (insert) {
          if (!this.driver.insertWithBreaks(this.el, this.driver.snapInsert(this.el, from), insert)) break;
          changed = true;
          await new Promise((resolve) => setTimeout(resolve, 0));
          continue;
        }
        break;                                  // nothing left to converge
      }
    } finally {
      this._draining = false;
    }

    const actual = this.driver.read(this.el);
    const expected = this._target;
    this._lastText = actual;
    if (actual !== expected) {
      // The host rewrote it. Adopt its text — it is the authority on its own document —
      // and say so, instead of keeping a caret the document does not back.
      this.engine.setText(fromField(actual), Math.min(this.engine.cursor, actual.length));
      this.onStatus?.("the host edited this differently", "error");
      globalThis.__jsbareviReport?.("edit-reverted", JSON.stringify({
        expected: expected.slice(0, 300),
        actual: actual.slice(0, 300),
      }).slice(0, 900));
    }
    this._project();
    this._updateCaret();
    if (changed) this._dispatchInput();
    this._verifySoon();
  }

  _remember(text, html) {
    if (this._snaps.some((s) => s.text === text && s.html === html)) return;
    this._snaps.push({ text, html });
    if (this._snaps.length > 40) this._snaps.shift();
  }

  /**
   * Tell the host its document changed.
   *
   * A textarea needs nothing here (its value IS the state). A rich composer keeps its
   * own model and rebuilds it from the DOM on `input`; without this event the engine
   * would edit the screen while the host sent the old text.
   */
  _dispatchInput() {
    this._typing = true;
    try {
      this.el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    } catch {
      this.el.dispatchEvent(new Event("input", { bubbles: true }));
    } finally {
      this._typing = false;
    }
  }

  /** Collapse the native selection onto the engine cursor, remembering that we did. */
  _writeSelection() {
    // A host may flip `contenteditable` off under a field we already own (Keep does it on
    // every re-render). Writing a range into a non-editable container is how a stale engine
    // paints a selection over the wrong text — and with two of our adapters on the same
    // subtree, one of them is always stale (measured in Keep, 2026-11-24).
    if (!this.el.isContentEditable) return;
    const offset = Math.min(this.engine.cursor, this.driver.read(this.el).length);
    this._expectedSel = { anchor: offset, focus: offset };
    const current = this.driver.cursor(this.el);
    const sel = window.getSelection();
    if (sel?.isCollapsed && current === offset && document.activeElement === this.el) return;
    this.driver.place(this.el, offset);
  }

  /**
   * Put the engine's selection into the host: the visual range in charwise visual, a caret
   * everywhere else. The host's two ends are the anchor and the focus, and the focus is
   * always on the HEAD side, which is where the direction comes from. VISUAL LINE stays
   * collapsed on purpose — its look is a full-width bar, which is the overlay's job.
   */
  _project() {
    if (!this.el.isContentEditable) return;
    const sel = this._projectionOff ? null : this.engine.visualSelection();
    if (!sel || this.engine.mode !== Mode.VISUAL) { this._writeSelection(); return; }
    const flat = this.driver.read(this.el).length;
    const from = Math.max(0, Math.min(sel.from, flat));
    const to = Math.max(from, Math.min(sel.to, flat));
    const backward = this.engine.visual.anchor > this.engine.cursor;
    const anchor = backward ? to : from;
    const focus = backward ? from : to;
    this._expectedSel = { anchor, focus };
    const cur = this._selection();
    if (cur && !cur.collapsed && cur.anchor === anchor && cur.focus === focus) return;
    this.driver.project(this.el, anchor, focus);
  }

  _emitMode() {
    const replace = !!this.engine.replaceSession;
    const label = replace ? "REPLACE" : this.engine.mode;
    this.onModeChange?.(label, this.engine.pending?.count || "");
    const focused = document.activeElement === this.el;
    const beam = this.engine.mode === Mode.INSERT && !replace;
    // The native caret has to go for the same reason as in a textarea: a beam next to a
    // block is two cursors, and at a line end (where the insertion point sits one past
    // the last character) the beam is the one you notice. The textarea adapter has
    // always done this; the contenteditable one never did.
    this.el.style.caretColor = beam || !focused ? "" : "transparent";
    if (beam || !focused) { this.caret?.hide(); this.highlight.clear(); }
    else this._updateCaret();
  }

  _updateCaret() {
    if (document.activeElement !== this.el) { this.caret?.hide(); this.highlight.clear(); return; }
    if (this.engine.mode === Mode.INSERT && !this.engine.replaceSession) {
      this.caret?.hide();
      this.highlight.clear();
      return;
    }
    const linewise = this.engine.mode === Mode.VISUAL_LINE;
    this._scrollToCaret();
    this.caret?.update(this.engine.cursor, { linewise, rect: this.driver.caretRect(this.el, this.engine.cursor) });
    // The browser paints charwise visual now; we paint the linewise bar, and everything
    // when this field has fallen back off the projection.
    const sel = this.engine.visualSelection();
    if (sel && (sel.linewise || this._projectionOff) && !this._menuProjection) {
      this.highlight.paint(this.driver.rangeRects(this.el, sel.from, sel.to, { linewise }));
    } else this.highlight.clear();
  }

  /** Bring the cursor back into the host's viewport, like vim never letting it leave. */
  _scrollToCaret() {
    const rect = this.driver.caretRect(this.el, this.engine.cursor);
    if (!rect) return;
    const box = this.el.getBoundingClientRect();
    if (rect.top < box.top) this.el.scrollTop -= box.top - rect.top;
    else if (rect.top + rect.height > box.bottom) this.el.scrollTop += rect.top + rect.height - box.bottom;
  }

  /** Content-space position of the character at `offset`, for screen-line questions. */
  metricsFor(offset) {
    const rect = this.driver.caretRect(this.el, offset);
    if (!rect) return null;
    const box = this.el.getBoundingClientRect();
    const cs = getComputedStyle(this.el);
    return {
      x: rect.left - box.left - (parseFloat(cs.paddingLeft) || 0),
      y: rect.top - box.top - (parseFloat(cs.paddingTop) || 0),
      width: rect.width,
      height: rect.height,
    };
  }

  viewport() {
    const cs = getComputedStyle(this.el);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2 || 16;
    const height = Math.max(1, Math.floor(this.el.clientHeight / lh));
    return { top: Math.max(0, Math.floor(this.el.scrollTop / lh)), height };
  }

  scrollToLine(line) {
    const cs = getComputedStyle(this.el);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2 || 16;
    this.el.scrollTop = Math.max(0, line * lh);
  }
}

export { Mode };
