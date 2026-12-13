// The WRITE PATH of a contenteditable host, behind one object.
//
// Why a seam here and not somewhere else: the engine is host-free (it holds the text and
// the cursor and never touches a node), and everything above the driver — diffing the
// buffer against the document, refusing what the host would repaint, re-reading to catch a
// host that reverts silently — is host-agnostic policy that has taken months to get right
// and must not be rewritten per host.
//
// What is genuinely host-specific is the narrow band underneath it: how a character range
// becomes a real edit in THIS app, where the caret is, and how the host's own model is
// asked. Three hosts have already forced different answers inside that band:
//
//   * browser-owned (Gmail): `execCommand` IS the document, one command per change.
//   * app-owned (Google Keep): the same, then the host re-renders; the adapter verifies.
//   * `editor-kit` (Lark): a key-driven pipeline, one edit per tick, and a model that
//     re-inserts deletions — so today the payload sets `destructiveEdits: false` and the
//     host is scoped to navigation, insert and `:q`.
//
// A driver is that band. The default (`domDriver`) is exactly the code that shipped in
// `contenteditable-dom.js` — selection + `execCommand` — and behaviour is unchanged by
// this seam. A future host that owns its model can pass its own driver (the Lark
// transaction attempt is the one on the table) and apply edits through the host's own
// transaction API, while the diffing/verification policy above it keeps working, because
// that policy only ever compares TEXT and asks "did the document end up where we said".
//
// Contract, in one line: every method takes and returns FLAT OFFSETS into `read(el)`, and
// mutates the document in place. Nothing here returns nodes, so a driver is not required
// to have a DOM in the adapter's sense of the word — only the same offsets and the same
// promise: after a `true` return, `read(el)` is what the caller asked for.
//
// `capabilities()` is deliberately a METHOD, not a field: a payload can retune a host at
// runtime (the beacon serves `lark-config.json`), and reading it per commit is what makes
// "change the config and reload the page" work without a re-patch.

import * as dom from "./contenteditable-dom.js";

/**
 * The default driver: Chromium's own editing pipeline.
 *
 * Every branch in `contenteditable-dom.js` was paid for by a host (see that file's
 * header), so nothing here is speculative. What the driver adds is only the SHAPE: the
 * two host capabilities that used to be read as page globals from inside the adapter now
 * belong to the object that owns the write path.
 */
export const domDriver = {
  name: "dom",

  /**
   * What this host needs from the adapter above.
   *
   * Both values used to be ambient page globals read on the hot path
   * (`globalThis.__jsbareviSlowEdits`, `globalThis.__jsbareviDestructiveEdits`), set by a
   * payload. They keep exactly that meaning — the payload still sets them, and a config
   * change still takes effect on the next commit — but the decision now lives with the
   * write path it describes.
   *
   *   slowEdits      one edit per tick (`_drain`), for a host that coalesces a burst
   *   destructiveEdits
   *     false        the host re-inserts what we delete: refuse deletions, say why once
   *     "keys"       only its own key pipeline applies them: synthetic Backspace, 1/tick
   *     anything else
   *                  the normal path
   */
  capabilities() {
    return {
      slowEdits: globalThis.__jsbareviSlowEdits === true,
      destructiveEdits: globalThis.__jsbareviDestructiveEdits,
    };
  },

  // --- read ---------------------------------------------------------------
  /** The visible text, blocks joined by "\n". */
  read: (el) => dom.getFlatText(el),
  /** Block elements; `[el]` alone means a flat host where "\n" IS the line. */
  blocks: (el) => dom.getBlocks(el),
  /** Flat offset of a DOM position (a selection endpoint). */
  offsetAt: (el, node, offset) => dom.flatOffsetAt(el, node, offset),
  /** Flat offset of the host's own caret. */
  cursor: (el) => dom.flatOffsetFromSelection(el),

  // --- caret and projection ----------------------------------------------
  /** Put the host's caret at a flat offset (no selection). */
  place: (el, offset) => dom.setCursorAt(el, offset),
  /** Push a [from, to) range into the host as the real selection. */
  project: (el, from, to) => dom.projectRange(el, from, to),

  // --- ranges ------------------------------------------------------------
  /** Widen a range so neither end lands inside an unbreakable element. */
  snapRange: (el, from, to) => dom.snapRange(el, from, to),
  /** Where text may be inserted: never inside an unbreakable element. */
  snapInsert: (el, offset) => dom.snapInsert(el, offset),
  // A plain host has no document of its own: being in the page is the whole test.
  isLive: (el) => !!el && el.isConnected,
  /**
   * The atom an incoming host selection covers EXACTLY, or null.
   *
   * A host that will not let an atom (a mention chip, an inline object) be edited character by
   * character selects the WHOLE cell when the caret enters it. That selection is a CARET, not a
   * range the user made; treating it as one turned every cursor step across a chip into visual mode
   * (Edward, 2026-12-12). Anything LARGER than one atom is still a real selection.
   */
  atomCovering: (el, from, to) => {
    if (!(to > from)) return null;
    try {
      for (const s of dom.atomicSpans(el)) {
        if (from === s.start && to === s.end) return { start: s.start, end: s.end };
      }
    } catch { /* no atoms is not an error */ }
    return null;
  },

  // --- edits -------------------------------------------------------------
  /** Delete [from, to), one host-understandable step at a time. */
  deleteRange: (el, from, to) => dom.deleteRange(el, from, to),
  /** Delete ONE character before `at`. */
  deleteBackwardAt: (el, at) => dom.deleteBackwardAt(el, at),
  /** Delete ONE character via a synthetic Backspace (the "keys" capability). */
  backspaceViaKey: (el, at) => dom.backspaceViaKey(el, at),
  insertTextAt: (el, offset, str) => dom.insertTextAt(el, offset, str),
  /** Insert text, writing real blocks where it contains "\n". */
  insertWithBreaks: (el, offset, text) => dom.insertWithBreaks(el, offset, text),
  /** `o` / `O`: the host's own paragraph break. */
  insertParagraphAt: (el, offset) => dom.insertParagraphAt(el, offset),
  /**
   * Insert at the host's CURRENT insertion point (`<C-r>{register}`), with no range
   * arithmetic: the caret is already where the text goes, and the host owns that caret.
   */
  insertAtCursor(text) {
    try { return document.execCommand("insertText", false, text); } catch { return false; }
  },

  // --- geometry ----------------------------------------------------------
  caretRect: (el, offset) => dom.caretRect(el, offset),
  rangeRects: (el, from, to, opts) => dom.rangeRects(el, from, to, opts),
};

/** The driver a host asked for, or the default. */
export function driverFrom(opts = {}) {
  return opts.driver || domDriver;
}
