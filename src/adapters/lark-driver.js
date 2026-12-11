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
/** The host's own flat idea of its selection: `{start, len}`. */
function hostRange(host) {
  try {
    const r = selectionOf(host).getSelection();
    const p = r.toPosition();
    return { start: p.start, len: p.len };
  } catch {
    return null;
  }
}

/** A collapsed caret at `offset`, read back as the host's own position object. */
function hostPosition(el, host, offset) {
  try {
    dom.setCursorAt(el, offset);
    syncSelection();
    const range = selectionOf(host).getSelection();
    return (range && range.start) || null;
  } catch {
    return null;
  }
}

/**
 * Put the host's selection on flat `[from, to)`, and PROVE it before anyone writes.
 *
 * Measured 2026-12-11 on a three-line composer: a collapsed caret converts perfectly
 * (0->0, 4->line 1 offset 0->4, 8->line 2 offset 0->8, 11->11), a cross-line REPLACE
 * landed exactly, and a cross-line DELETE whose end sat on a line start applied one
 * character too many (`aaa\nbbb\nccc` minus `[4,8)` came out `aaa\ncc`).
 *
 * So placement is not trustworthy in one shot, and the difference between "the range I asked
 * for" and "the range the host will apply" is exactly the thing that made `u` unreliable. The
 * answer is not a cleverer offset formula: it is to place, read the host's own `toPosition()`,
 * and accept ONLY an exact match — trying the next strategy otherwise, and refusing if none
 * of them agrees. A refused edit is reported by the adapter; a mis-placed one silently eats a
 * character.
 */
/**
 * Put the caret at `offset`, and compensate for a systematic error.
 *
 * The block-adjacent ambiguity is a CONSTANT in practice (two characters on the report that
 * produced this: `aaaaaa/bbbbbb/cccccc`, Escape landing on the 4th character of the last line
 * instead of the 6th, twice in a row). So measure where the host actually put it, subtract
 * that delta, and place again — instead of trying fixed candidate positions and hoping one of
 * them is the right shape.
 */
function placeCaret(el, host, offset) {
  const read = (target) => {
    if (target < 0) return null;
    dom.setCursorAt(el, target);
    syncSelection();
    const p = hostRange(host);
    return p && p.len === 0 ? p.start : null;
  };
  const first = read(offset);
  if (first === offset) return true;
  if (typeof first === "number") {
    const second = read(offset - (first - offset));
    if (second === offset) return true;
    if (typeof second === "number" && read(offset - (second - offset)) === offset) return true;
  }
  for (const nudge of [1, -1, 2, -2, 3, -3]) {
    if (read(offset + nudge) === offset) return true;
  }
  return false;
}

function placeRange(el, host, from, to) {
  const want = { start: from, len: to - from };
  // Verification needs the host to expose its own selection. If it does not (a stripped build,
  // or the e2e fixture), there is nothing to check against and the DOM bridge is all there is.
  if (!hostRange(host)) {
    dom.projectRange(el, from, to);
    syncSelection();
    return true;
  }
  const matches = () => {
    const p = hostRange(host);
    return !!p && p.start === want.start && p.len === want.len;
  };
  const strategies = [
    // 1. two host positions, as the host reports them
    () => {
      const end = hostPosition(el, host, to);
      const begin = hostPosition(el, host, from);
      if (!begin || !end) return false;
      const sel = selectionOf(host);
      sel.setSelection({ start: begin, end });
      return true;
    },
    // 2. the same, then let the host write it back to the DOM (it may normalize)
    () => {
      if (!strategies[0]()) return false;
      const sel = selectionOf(host);
      if (typeof sel.updateBrowserSelection === "function") sel.updateBrowserSelection();
      return true;
    },
    // 3. the DOM bridge: exact for single-line ranges, off by one across a line boundary
    () => {
      dom.projectRange(el, from, to);
      syncSelection();
      return true;
    },
  ];
  for (const strategy of strategies) {
    try {
      if (!strategy()) continue;
    } catch {
      continue;
    }
    if (matches()) return true;
  }
  return false;
}

function applyRange(el, from, to, text) {
  const host = hostEditorOf(el);
  if (!host) return false;
  if (from !== to || text) {
    if (!placeRange(el, host, from, to)) return false;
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
  place(el, offset) {
    // Every NORMAL-mode movement writes the caret through `project` (see the adapter's
    // _writeSelection), so this is only the explicit "put it here" path.
    return this.project(el, offset, offset);
  },
  /**
   * Put the selection on [from, to) — the caret in NORMAL mode, a range in VISUAL — and
   * PROVE the host agrees.
   *
   * Measured 2026-12-11, and it is the last one: `place()` was verified from 0.10.8 but the
   * adapter moves the NORMAL caret with `driver.project`, which was still an unverified DOM
   * write. Result, reported from live use on `aaaaaa/bbbbbb/cccccc`: Escape put the caret on
   * the 4th character of the last line instead of the 6th, and `i` then kept that wrong caret
   * (INSERT deliberately does not move it). Two characters early, every time, because the
   * block-adjacent offsets are exactly where the DOM position is ambiguous.
   */
  project(el, from, to) {
    if (!modelOn()) { dom.projectRange(el, from, to); return true; }
    const host = hostEditorOf(el);
    if (!host) { dom.projectRange(el, from, to); return true; }
    // A caret is the hot path (every movement, every mode change) and its error is a constant,
    // so measure and compensate. A range gets the strategy loop, which tries shapes.
    if (from === to) return placeCaret(el, host, from);
    return placeRange(el, host, from, to);
  },
  // --- ranges -------------------------------------------------------------
  snapRange: (el, from, to) => dom.snapRange(el, from, to),
  snapInsert: (el, offset) => dom.snapInsert(el, offset),

  // --- edits --------------------------------------------------------------
  deleteRange(el, from, to) {
    if (!modelOn()) return dom.deleteRange(el, from, to);
    if (applyRange(el, from, to, "")) return true;
    // The host does not always agree with one big range. Measured 2026-12-11: a delete from a
    // line start to the NEXT line start was reported as `{start 4, len 5}` instead of 4 and was
    // refused by the placement check, while both halves of that range land exactly. So when a
    // single range is refused, bisect ONE character off the end: in this host the shapes it
    // agrees with are "inside a line" and "up to just before a line start".
    //
    // Each half is placed AND verified before it is applied, and the result is checked against
    // the text the caller asked for, so a partial application is reported rather than believed.
    if (to - from > 1) {
      const before = dom.getFlatText(el);
      if (applyRange(el, from, to - 1, "") && applyRange(el, to - 1, to, "")) {
        return dom.getFlatText(el) === before.slice(0, from) + before.slice(to);
      }
    }
    return false;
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
    // A newline through the model IS structural here: measured 2026-12-11, `insertData` with
    // three newlines produced three real `DIV.ace-line` blocks, so the host does build lines
    // from it. `dom.insertParagraphAt` (execCommand "insertParagraph") is a NO-OP in this host
    // - the same run reported one block and unchanged text - so it must not be used.
    //
    // What broke `o`/`O` was the PLACEMENT, not the newline: the old projection landed one
    // character early at every line boundary, so the split happened mid-block, the adapter's
    // "mid-block split needs two" path fired, and two breaks appeared inside one block. With
    // the range now built from the host's own positions, a single newline at the boundary is
    // the whole operation.
    if (!modelOn()) return dom.insertParagraphAt(el, offset);
    return applyRange(el, offset, offset, "\n");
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
