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
/** The last paragraph break this driver made: `{el, offset, after}`. See insertParagraphAt. */
let lastBreak = null;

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

/**
 * Lark keeps one or more EMPTY trailing `.ace-line` blocks in the composer, and `getFlatText`
 * joins blocks with "\n" - so each empty trailing block contributes a newline the host's own
 * document does not have.
 *
 * Measured 2026-12-11 on a 3-line composer (three `aaaaaa/bbbbbb/cccccc` lines plus two empty
 * blocks): `getFlatText` returned 22 characters, the host's model has 20, and the engine
 * adopted 22 - so its cursor could sit on a line that does not exist. Every caret projection
 * then inherited the phantom tail, which is why Escape appeared to move the caret two
 * characters too far left and `i` kept it there.
 *
 * Trailing empty lines carry no text, so they are not part of the buffer. The engine adds its
 * own end-of-line (`buffer.ensureEol`), so trimming here is the shape it already expects.
 */
const trimTrailingEmpties = (text) => String(text).replace(/\n+$/, "");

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

/** The host's own selection object, or null on an older build. */
function selectionOf(host) {
  return (host && host.editor && host.editor.selection) || null;
}

/**
 * The host's OWN position for a flat offset.
 *
 * This exists because our flat offsets do not survive the trip into the host's model across
 * line boundaries. Measured 2026-12-11 on a three-line composer (`aaa/bbb/ccc`, flat offsets
 * 0..10, newlines at 3 and 7):
 *
 *   project flat [4,5) -> host (start 3, len 2)      // 4 is line 2's first character
 *   project flat [8,9) -> host (start 7, len 2)      // 8 is line 3's first character
 *   project flat [4,7) + insertData("XY") -> "aaaXY\nccc"   // applied [3,6): "
bb" replaced
 *
 * i.e. every endpoint sitting on a line boundary lands one character early, so a cross-line
 * range silently eats the newline before it. Single-line edits are exact, which is why `dw`,
 * `x`, `dd` and `p` felt fine and undo (which usually spans a line break) did not.
 *
 * Rather than reimplement the host's line/marker arithmetic, ask it: put a caret there, let it
 * absorb the selection, and read back the position object it produced. Those objects are what
 * `setSelection({start, end})` wants, so the range never leaves the host's own coordinate space.
 */
function applyRange(el, from, to, text) {
  const host = hostEditorOf(el);
  if (!host) return false;
  if (from !== to || text) {
    // `projectRange` returns nothing to judge: the adapter never checks it either, and a host
    // that ignores the projection is caught by verify-after-write, not here.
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
    // Measured 2026-12-11: two changesets issued back to back in the same task can collide -
    // the second one placed exactly ({start 4, len 4}) and the document came back unchanged,
    // i.e. the host dropped it. Human typing never does that, and the adapter's drain exists
    // for exactly this shape ("a host that coalesces a burst"), so the knob is honoured here
    // too: one edit per tick, off by default.
    const cfg = globalThis.__larkVimCfg;
    return { slowEdits: !!(cfg && cfg.slowEdits === true), destructiveEdits: true };
  },

  // --- read (DOM: this is what the adapter verifies against) ----------------
  read: (el) => trimTrailingEmpties(dom.getFlatText(el)),
  blocks: (el) => dom.getBlocks(el),
  offsetAt: (el, node, offset) => dom.flatOffsetAt(el, node, offset),
  // The caret lives in the same trimmed document as `read`, or the engine and the driver
  // disagree about where the end is (the second half of the same bug).
  cursor: (el) => Math.min(dom.flatOffsetFromSelection(el), trimTrailingEmpties(dom.getFlatText(el)).length),

  // --- caret and projection (the host tracks this selection) ---------------
  /**
   * Put the caret at a flat offset, and PROVE the host agrees.
   *
   * Reported 2026-12-11, `o` on the middle line of `aaa/bbb/ccc`: the new line was created
   * correctly and the caret landed at offset 1 of `ccc` instead of the empty line's start -
   * a block-adjacent offset where an empty block's placeholder `<br>` makes the DOM position
   * ambiguous. `o`/`O` are the only gestures that hit it, and only their CARET was wrong, so
   * the fix is the same pattern as the range check: place, read the host's own position, and
   * correct by the measured delta before giving up.
   */
  // One plain DOM write, deliberately. 0.10.8-0.10.10 replaced this with "place, read the
  // host's position, correct, verify", and that was the regression: `_writeSelection` calls
  // this on EVERY selection change, so a mouse drag got several setCursorAt calls and several
  // synthetic `selectionchange` events per frame, which fought the user's own selection. A
  // caret is a hint to the host, not a claim that needs proving; the edit paths carry the
  // verification, where a wrong range actually costs text.
  place: (el, offset) => { dom.setCursorAt(el, offset); return true; },
  project: (el, from, to) => { dom.projectRange(el, from, to); return true; },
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
  /**
   * Lazily the same break twice: the adapter's `o`/`O` path calls this again when its read-back
   * disagrees with the text it expects ("mid-block split needs two"), and in this host the
   * first call already created the line - so the second one produced TWO empty lines above the
   * cursor. Reported 2026-12-11 on `aaa / [b]bb / ccc` + `O`.
   *
   * So: remember what the document looked like right after a break at an anchor, and treat an
   * immediate second call at the SAME anchor as satisfied. If anything else changed in between
   * (or the first call did nothing, because the host refused it), the text differs and the call
   * goes through as normal. Nothing else about the gesture changes.
   */
  insertParagraphAt(el, offset) {
    const snapshot = () => trimTrailingEmpties(dom.getFlatText(el));
    const now = snapshot();
    if (lastBreak && lastBreak.el === el && lastBreak.offset === offset && lastBreak.after === now) {
      return true;
    }
    const ok = modelOn() ? applyRange(el, offset, offset, "\n") : dom.insertParagraphAt(el, offset);
    const after = snapshot();
    lastBreak = { el, offset, after };
    // The adapter re-places the caret on the next tick (setTimeout 0), but in this host the
    // block structure is still settling at that point: reported 2026-12-11, `O` put the caret
    // two characters into the line BELOW the new one, identically for `o`. So the caret is
    // written once more after the structure settles - and written in the HOST's own terms (see
    // below) rather than through the DOM. Skipped if the text changed in the meantime, so a
    // fast typist is never moved, and nothing on the caret hot path does any of this.
    setTimeout(() => {
      try {
        if (snapshot() !== after) return;            // the user changed something: hands off
        // Bounded experiment, at the reporter's request: does the host normalise our caret LATE?
        //
        // 0.11.4/0.11.6 read the host's position immediately after placing and cancelled the
        // delta - which could never fire if the host only moves the caret on its own later tick
        // (it reads back exactly what we wrote, then normalises). So the reads are staged:
        // place -> read -> wait -> read -> (correct once) -> read. Two writes maximum, three
        // reads, and every stage is beaconed so the timing is measured instead of assumed.
        dom.setCursorAt(el, offset);
        const host = hostEditorOf(el);
        const sel = host && host.editor && host.editor.selection;
        if (!sel) return;
        const stage = (tag) => {
          try {
            const p = sel.getSelection().toPosition();
            // What did OUR write actually become in this DOM? Every earlier reading answered
            // with the host's model position, which is not what the user sees in INSERT mode -
            // there the visible caret IS the DOM selection. So report the node it landed in too.
            const s = getSelection();
            const node = s && s.anchorNode;
            const dom = node ? {
              node: node.nodeName,
              parent: node.parentElement ? String(node.parentElement.className || node.parentElement.nodeName).slice(0, 30) : "-",
              off: s.anchorOffset,
              text: String(node.textContent || "").slice(0, 16),
              siblings: node.parentElement ? node.parentElement.childNodes.length : -1,
            } : "-";
            const rep = globalThis.__jsbareviReport;
            if (rep) rep("lark-caret", JSON.stringify({
              stage: tag, want: offset, host: { start: p.start, len: p.len }, dom,
            }));
            return p;
          } catch { return null; }
        };
        stage("placed");
        setTimeout(() => {
          try {
            if (snapshot() !== after) return;                  // the user typed: hands off
            const p = stage("settled");
            if (!p || p.len !== 0 || p.start === offset) return;
            // The host moved it after we wrote it: cancel the measured delta, once.
            const delta = p.start - offset;
            dom.setCursorAt(el, offset - delta);
            setTimeout(() => {
              try { if (snapshot() === after) stage("corrected"); } catch { /* host gone */ }
            }, 80);
          } catch { /* host gone */ }
        }, 80);
      } catch { /* host gone */ }
    }, 40);
    return ok;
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
