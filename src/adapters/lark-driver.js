// The LARK driver: apply an edit through `editor-kit`'s own model, not through the DOM.
//
// WHY THIS EXISTS. Lark's chat composer is `editor-kit`, which keeps its own document
// model and repaints from it. Every edit we make with `execCommand` is therefore a guess
// that the model accepts it, and its refusals arrive as silent repaints — which is why the
// Lark payload runs with `destructiveEdits: false` and is scoped to navigation, insert and
// `:q`. The fix is not a different engine: it is a different WRITE PATH, which is exactly
// what the driver seam (`docs/LAYERS.md` § 3, `docs/DECISIONS.md` 2026-12-11) is for.
//
// WHAT WAS MEASURED BEFORE WRITING THIS (2026-12-11, from the shipped containers, because
// Lark has no DevTools and no CDP — see `_local/scratchpad/ext-injection/lark-harness-2026-12-11.md`):
//
//   * React 18 is the framework that renders the composer; its fiber key
//     (`__reactFiber$<random>`) hangs off every DOM node, including `.innerdocbody`
//     (`resource.asar` → `js/shared-vendors-messenger-react18.js`).
//   * The composer's class component stores the editor INSTANCE: `handleInit` does
//     `this.editor = t`, and it publishes `insertData(text, entities, opt)` which builds
//     ONE changeset and hands it to the model:
//         `new Changeset({zoneId}).retain(start).delete(len).insert(text)`
//         `contentState.apply(changeset)`
//     (`messenger.asar` → the base-editor chunk; the chat wrapper re-exports it.)
//   * `ExecCommand` exists but is a RICH-INSERT surface only: every call site in the app
//     passes `FILE`, `LINK`, `MENTION`, `EMOJI`, `CODE_BLOCK_V2` — there is no plain
//     text-insert or delete command, so it cannot carry a ranged text edit.
//
// So the write path is: put the HOST's selection on the range, then ask the host to apply
// the change through its own pipeline. Reads and geometry stay DOM (`contenteditable-dom.js`,
// proven on three hosts) because the adapter verifies against the text it reads back, and
// the adapter's diff/verify policy is not this file's to weaken.
//
// OFF BY DEFAULT, DELIBERATELY. `__larkVimCfg.driverEdits` is the switch, and while it is
// false every method below delegates to `domDriver` — byte-for-byte today's behaviour. The
// probe in the payload measures whether the model path actually lands in the LIVE host;
// the beacon can flip this without a re-patch, which is the promise the config already makes.

import * as dom from "./contenteditable-dom.js";
import { domDriver } from "./contenteditable-driver.js";

const HOSTS = new WeakMap();

/**
 * The editor instance a Lark composer is driving, found from its own DOM.
 *
 * `stateNode` on a React class-component fiber IS the component instance, and the
 * base-editor component puts the editor instance on `this.editor` and `insertData` on
 * itself. Walking `return` (parent) is what makes this independent of which component in
 * the chain happens to hold it.
 *
 * Returns the ComponentInstance? No — returns whatever object owns `insertData`, because
 * that is the thing that knows how to apply a change.
 */
export function hostEditorOf(node) {
  const cached = HOSTS.get(node);
  if (cached && typeof cached.insertData === "function") return cached;
  HOSTS.delete(node);
  let fiber = null;
  try {
    for (const key of Object.keys(node)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) { fiber = node[key]; break; }
    }
  } catch { return null; }
  let hops = 0;
  while (fiber && hops++ < 200) {
    const inst = fiber.stateNode;
    if (inst && typeof inst.insertData === "function") { HOSTS.set(node, inst); return inst; }
    fiber = fiber.return;
  }
  return null;
}

/** Is the model write path on? Read per commit, so the beacon can flip it. */
function modelOn() {
  try {
    const cfg = globalThis.__larkVimCfg;
    return !!(cfg && cfg.driverEdits === true);
  } catch { return false; }
}

/**
 * One ranged change, through the host.
 *
 * `insertData` is the whole edit: it retains `start`, deletes `len` and inserts `text` in
 * ONE changeset, so a replace is one model transaction rather than a burst of key events
 * the model may coalesce. The range it uses is the host's OWN selection, which is why the
 * range is applied to the DOM selection first: the host owns that caret, and this driver
 * never writes a model that disagrees with the document the user can see.
 */
/**
 * Make the host absorb the DOM selection NOW.
 *
 * This one line is the difference between a working model edit and the symptom this whole
 * seam was scoped down for. Measured in a live composer on 2026-12-11 (battery
 * `lark-model-step`, `_local/scratchpad/ext-injection/lark-harness-2026-12-11.md`):
 *
 *   project [2,4) alone        -> host selection still at its own caret (6,0); a replace
 *                                 inserted at 6 instead of replacing anything
 *   project + this dispatch    -> host selection (2,2); `insertData("XY")` turned "abcdef"
 *                                 into "abXYef", and a delete of [0,2) turned it into "XYef"
 *
 * The host pulls the DOM selection into its model through an EventDelegator that registers
 * `selectionchange` on `document` (`messenger.asar`, `tt()`), so re-firing the event makes
 * it read our projection synchronously instead of on the browser's schedule. Without it the
 * model lags one step behind, which is exactly how "a range becomes a one-character
 * deletion" happens.
 */
function syncSelection() {
  try {
    document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

function applyRange(el, from, to, text) {
  const host = hostEditorOf(el);
  if (!host) return false;
  if (from !== to || text) {
    // `projectRange` returns nothing to judge: the adapter never checks it either, and a
    // host that ignores the projection is caught by verify-after-write, not here.
    dom.projectRange(el, from, to);
    // ...but the host will not see it until its own `selectionchange` handler runs, so ask.
    syncSelection();
  }
  try {
    host.insertData(text === undefined ? "" : String(text));
    return true;
  } catch {
    return false;
  }
}

export const larkDriver = {
  name: "lark",

  capabilities() {
    // While the model path is off this driver IS the default driver, so it must report the
    // same scope — including the payload's own `destructiveEdits` knob.
    if (!modelOn()) return domDriver.capabilities();
    // The host applies deletions itself now, one changeset at a time, and the adapter's
    // verify-after-write still catches a refusal. No per-tick drain is needed: there is no
    // key pipeline to pace.
    return { slowEdits: false, destructiveEdits: true };
  },

  // --- read (DOM: this is what the adapter verifies against) ----------------
  read: (el) => dom.getFlatText(el),
  blocks: (el) => dom.getBlocks(el),
  offsetAt: (el, node, offset) => dom.flatOffsetAt(el, node, offset),
  cursor: (el) => dom.flatOffsetFromSelection(el),

  // --- caret and projection (the host tracks this selection) ---------------
  place: (el, offset) => dom.setCursorAt(el, offset),
  project: (el, from, to) => dom.projectRange(el, from, to),

  // --- ranges -------------------------------------------------------------
  snapRange: (el, from, to) => dom.snapRange(el, from, to),
  snapInsert: (el, offset) => dom.snapInsert(el, offset),

  // --- edits --------------------------------------------------------------
  deleteRange(el, from, to) {
    if (!modelOn()) return dom.deleteRange(el, from, to);
    return applyRange(el, from, to, "");
  },
  deleteBackwardAt(el, at) {
    if (!modelOn()) return dom.deleteBackwardAt(el, at);
    const from = Math.max(0, at - 1);
    return applyRange(el, from, Math.max(from, at), "");
  },
  backspaceViaKey: (el, at) => dom.backspaceViaKey(el, at),
  insertTextAt(el, offset, str) {
    if (!modelOn()) return dom.insertTextAt(el, offset, str);
    return applyRange(el, offset, offset, str);
  },
  insertWithBreaks(el, offset, text) {
    if (!modelOn()) return dom.insertWithBreaks(el, offset, text);
    // The host normalises EOLs itself (`insertData` calls its own `normalizeEOL`), so a
    // "\n" here becomes the host's own block split, not a <br> we invented.
    return applyRange(el, offset, offset, text);
  },
  insertParagraphAt(el, offset) {
    // NOT through the model, deliberately (measured 2026-12-11, `o`/`O` in the live composer:
    // "it messed up the text area"). `insertData` carries a TEXT change; a newline in its
    // payload lands as a character, not as a host line, so the adapter's read-back does not
    // see the block it asked for, tries the "mid-block split needs two" path, and inserts a
    // second one. The host's own paragraph break is the operation it actually has, so use it
    // and let verify-after-write judge the result like any other structural edit.
    return dom.insertParagraphAt(el, offset);
  },
  insertAtCursor(text) {
    if (!modelOn()) return domDriver.insertAtCursor(text);
    // `<C-r>{register}` already sits on the host's caret: no range arithmetic, just the
    // change — the one case where the host's own selection is the answer by construction.
    const el = globalThis.document?.activeElement;
    const host = el ? hostEditorOf(el) : null;
    if (!host) return false;
    try { host.insertData(String(text)); return true; } catch { return false; }
  },

  // --- geometry -----------------------------------------------------------
  caretRect: (el, offset) => dom.caretRect(el, offset),
  rangeRects: (el, from, to, opts) => dom.rangeRects(el, from, to, opts),
};
