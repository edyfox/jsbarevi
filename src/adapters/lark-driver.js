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
//   * The model can be ADDRESSED, in both directions, from the page
//     (`common/a8789d1380.js`, the editor-kit chunk):
//         `contentState.getZoneState(zoneId)`            -> the zone
//         `zone.getLine(i)` .getModelText() .length() .hasLineMarker()
//         `zone.pointToOffset({line, offset})`           position -> flat
//         `zone.offsetToPoint(flat)`                     flat -> position
//         `selection.setSelection({start, len, zoneId})` flat range -> model selection
//     and `insertData` reads that selection back with `toPosition()` and applies ONE
//     changeset. So an edit needs no DOM range at all.
//
// THE SECOND MEASUREMENT, and the reason this file was rewritten (2026-12-11, 0.11.x):
// every DOM-projected range was a translation between two documents, and the translations
// were wrong in a shape-dependent way — an endpoint on a line boundary landed one
// character early (measured `start 3, len 2` for `[4,5)`), `o`/`O` produced two line breaks
// in two places, and a delete ending on a line start over-deleted by one. Nine versions
// verified the write and could not fix it, because the ruler was wrong. So the driver now
// READS and WRITES in the host's own coordinate space, and the DOM keeps only geometry
// (`caretRect`, `rangeRects`), the caret hint, and the repaint target.
//
// WHAT IS NOT THIS FILE'S TO CHANGE: the adapter above still diffs against the document,
// still snapshots, and still re-reads after every write (`edit-reverted` / `edit-refused`).
// A refused range is reported, never applied. OFF BY DEFAULT via the same switch as
// before (`__larkVimCfg.driverEdits`), read per commit so a beacon change needs no
// re-patch; while it is false every method below delegates to `domDriver`, byte-for-byte
// yesterday's behaviour.
//
// ONE THING STAYS DOM ON PURPOSE: `place`/`project`. 0.10.8–0.10.10 put a verify-and-
// correct loop on the caret, which `_writeSelection` calls on EVERY selection change —
// several DOM writes and synthetic events per frame, racing the user's mouse. A caret is a
// hint, not a claim. The edit paths carry the verification, because a wrong range costs
// text; the caret does not.

import * as dom from "./contenteditable-dom.js";
import { domDriver } from "./contenteditable-driver.js";

const HOSTS = new WeakMap();
/** Zone id per field, so a read before the host has a selection can still find its zone. */
const ZONES = new WeakMap();
/**
 * The last paragraph break made on the DOM path: `{el, offset, after}`.
 *
 * The adapter asks for the break a second time when its read-back disagrees ("mid-block split
 * needs two"). On a host where the first call already created the line, that produced two empty
 * lines - reported 2026-12-11 - so an immediate repeat at the same anchor is treated as satisfied.
 * This is host-agnostic and independent of the Lark model path.
 */
let lastBreak = null;

/**
 * The editor instance a Lark composer is driving, found from its own DOM.
 *
 * `stateNode` on a React class-component fiber IS the component instance, and the
 * base-editor component puts the editor instance on `this.editor` and `insertData` on
 * itself. Walking `return` (parent) is what makes this independent of which component in
 * the chain happens to hold it.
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

/** Empty lines in the DOM carry zero-width placeholders; they are layout, not content. */
const stripZeroWidth = (text) => String(text).replace(/[\u200B\uFEFF]/g, "");

/** What a user would call "the same text", in either ruler. */
const sameText = (a, b) => trimTrailingEmpties(stripZeroWidth(a)) === trimTrailingEmpties(stripZeroWidth(b));

/** Is the model write path on? Read per commit, so the beacon can flip it. */
function modelOn() {
  try {
    const cfg = globalThis.__larkVimCfg;
    return !!(cfg && cfg.driverEdits === true);
  } catch { return false; }
}

function config() {
  try { return globalThis.__larkVimCfg || {}; } catch { return {}; }
}

/**
 * Flush the host's DEBOUNCED input into the model before we read or write it.
 *
 * The editor buffers keystrokes: `new InputModel(editor, {debounceFlush})` merges them and applies a
 * changeset on a timeout, on composition end, or when something else is about to apply
 * (`_handleContentWillApply` calls `_flushInput`). So for a short window the DOM holds what the user
 * typed and the MODEL DOES NOT - measured live 2026-12-12 01:49: model "\n" against a 17-character
 * draft, and later a model holding only the last four lines of seven.
 *
 * That window is exactly when a command is pressed "too soon", and our agreement gate then refuses
 * with a perfectly true but useless message. The host's own remedy is one call, and it is cheap: it
 * does nothing unless a flush is pending, and it returns early during IME composition.
 */
function flushPendingInput(host) {
  try {
    const input = host && host.editor && host.editor.inputModel;
    if (input && typeof input._flushInput === "function") { input._flushInput(); return true; }
  } catch { /* an unflushed queue is not a reason to fail a read */ }
  return false;
}

/** The host's own selection object, or null on an older build. */
function selectionOf(host) {
  return (host && host.editor && host.editor.selection) || null;
}

/**
 * Every zone id the content state is holding, if it can be enumerated.
 *
 * `getZoneState(t)` is `this.content.get(t)`, so `content` is the zone map itself. A Map exposes
 * keys(); an object/collection exposes Object.keys(). Both are best-effort: a build that hides it
 * simply falls back to the selection, which is what 0.12.0 first shipped and what the first live
 * run showed can be the WRONG zone (every edit refused).
 */
function zoneIdsOf(content) {
  try {
    const map = content && content.content;
    if (!map) return [];
    if (typeof map.keys === "function") return [...map.keys()];
    return Object.keys(map);
  } catch { return []; }
}

/**
 * Which zones COULD be the one this field renders, best first.
 *
 * A composer's content state can hold more than one zone, and the ones that do not represent
 * this field are not harmless: the first live run of 0.12.1 read `"This is a test\n"` from a
 * stale zone while the composer held a different draft, so every edit refused. Two rules follow:
 *
 *   1. the CONTAINMENT has to be ranked, not just tested. `root === node` is the field itself;
 *      a loose ancestor/descendant match is much weaker, and the nearest one wins a tie, so a
 *      stale editor root that still contains the new composer cannot outrank the composer.
 *   2. among the zones that could render this field, the one whose text IS the field's text
 *      wins. That is not circular - it is the only test that separates "this zone describes
 *      what the user sees" from "this zone exists in the content state".
 */
function zoneCandidates(content, host, node) {
  const out = [];
  const seen = new Set();
  const depth = (n) => { let d = 0; while (n) { d++; n = n.parentElement; } return d; };
  const add = (id, rank, dist, live) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, rank, dist, live: live !== false });
  };
  for (const id of zoneIdsOf(content)) {
    let state = null;
    try { state = content.getZoneState(id); } catch { state = null; }
    let root = null;
    try { root = state && typeof state.getContainer === "function" ? state.getContainer() : null; } catch { root = null; }
    if (!root) continue;
    // A container that is no longer in the document is a discarded representation: it is still a
    // candidate, but it must never outrank one that is live.
    const live = nodeLive(root);
    if (root === node) add(id, 0, 0, live);
    else if (node.contains(root)) add(id, 1, depth(root) - depth(node), live);
    else if (root.contains(node)) add(id, 1, depth(node) - depth(root), live);
  }
  const sel = selectionOf(host);
  try {
    const range = sel && typeof sel.getSelection === "function" ? sel.getSelection() : null;
    const start = range && range.start;
    if (start && start.zoneId) add(start.zoneId, 2, 0, true);
  } catch { /* an unreadable selection is not a candidate */ }
  const cached = ZONES.get(node);
  if (cached) add(cached, 3, 0, true);
  return out.sort((a, b) => (Number(b.live) - Number(a.live)) || (a.rank - b.rank) || (a.dist - b.dist));
}

const RANK_NAME = ["container", "near-container", "selection", "cached"];

/**
 * THE ZONE'S OWN LINE NODES, from the host's own accessor.
 *
 * `zone.getNode()` is the editor-kit zone state's `this._node.childNodes`, filtered by the host
 * itself to the nodes it considers LINES (it drops children carrying its own non-line
 * attribute) — `common/529c108be6.js`, read out of `main-window.asar` 2026-12-12. That makes it
 * the only honest answer to "which DOM nodes are my document": the composer ROOT also renders
 * chrome that is not part of the draft (a quoted-reply preview, mention chips), and
 * `getFlatText(el)` counts all of it.
 *
 * THE LIVE FAILURE THIS EXPLAINS (beacons.log, 2026-12-12 02:00 → 11:26). Every `no-agreement`
 * refusal was `dom = quote + model`, to the character:
 *
 *   02:00:00  model "This/is/a/test."  (4 lines)  dom 9 = quote 5 + model 4
 *   02:00:32  model "aaa/bbb/ccc"      (3)        dom 8 = quote 5 + model 3
 *   02:01:23  model "this/is"          (2)        dom 7 = quote 5 + model 2
 *   11:26:38  model "this/is"          (2)        dom 7 = quote 5 + model 2
 *
 * The quote was the message the user had just sent and was REPLYING to. `o`/`O` worked all
 * evening because every test before 02:00 was in a composer with no quote in it. The 0.14.8
 * `flushPendingInput` was innocent: that commit added this report, not the condition.
 */
function zoneLineNodes(zone) {
  try {
    const state = zone && zone.state;
    const get = state && state.getNode;
    if (typeof get !== "function") return null;
    const nodes = get.call(state);
    if (!nodes) return null;
    const out = [];
    const len = typeof nodes.length === "number" ? nodes.length : 0;
    for (let i = 0; i < len; i++) {
      const n = nodes[i];
      // A detached line renders nothing: it is not this field's document any more.
      if (n && n.nodeType === 1 && nodeLive(n)) out.push(n);
    }
    return out.length ? out : null;
  } catch { return null; }
}

/**
 * THE HOST'S EMPTY-STATE HINT IS NOT THE DOCUMENT.
 *
 * editor-kit paints a hint into the composer when it is empty and marks it on the container:
 * `_setPlaceholder` → `togglePlaceHolder` → `container.setAttribute("data-placeholder", text)`, and
 * the attribute is REMOVED as soon as the editor is not empty (`common/529c108be6.js`). Read
 * literally the hint becomes a draft the user never typed, the engine's buffer holds a sentence it
 * cannot edit, and an empty field looks full. Measured live 2026-12-13: model `"\n"` against 17
 * characters of hint ("24小时内回应，哪怕先发个…").
 */
function placeholderOf(node) {
  try {
    const v = node && node.getAttribute && node.getAttribute("data-placeholder");
    return typeof v === "string" && v ? v : null;
  } catch { return null; }
}

/** The document text with the host's hint taken back out of it. */
function withoutPlaceholder(text, holder) {
  if (text === null || text === undefined || !holder) return text;
  if (text === holder) return "";
  if (text.startsWith(holder)) return text.slice(holder.length).replace(/^\n+/, "");
  return text;
}

/**
 * The text the zone's OWN lines render — the DOM side of every comparison.
 *
 * Null means "this host does not expose its line list", and every caller then falls back to
 * `getFlatText(el)`, which is exactly the previous behaviour.
 */
function zoneDomText(zone, node) {
  let nodes = zoneLineNodes(zone);
  if (!nodes) {
    // `zone.getNode()` is null while the host is between renders, but each LINE still points at the
    // node it is rendered by. Reading those is exact, and it is the difference between "the view is
    // this document" and "read the whole root", which on a host that leaves its replaced tree in the
    // DOM returns the document TWICE (measured live 2026-12-13 02:44, every o/O refused).
    const out = [];
    let count = 0;
    try { count = zone.state.length(); } catch { count = 0; }
    for (let i = 0; i < count; i++) {
      let ln = null;
      try { ln = zone.state.getLine(i)._node; } catch { ln = null; }
      if (ln && ln.nodeType === 1 && nodeLive(ln)) out.push(ln);
    }
    nodes = out.length && out.length === count ? out : null;
  }
  if (!nodes) return null;
  // AN ATOM IS ONE CHARACTER, like it is in the model. Without this a mention makes the two rulers
  // disagree about everything after it (see `measureAtoms`). And the host's empty-state hint is not
  // the document (see `placeholderOf`).
  try {
    const text = nodes.map((n) => dom.textOfBlock(n, ATOM_VIEW)).join("\n");
    return withoutPlaceholder(text, node ? placeholderOf(node) : null);
  } catch { return null; }
}

/**
 * How much flat text of the ROOT precedes the zone's first line.
 *
 * Non-zero only when the composer renders chrome above the draft (a quoted reply). The engine's
 * buffer is the draft, the browser's flat offsets are root-based, and this is the one number
 * that reconciles them. Measured here, on a real element, never guessed from a shape.
 */
function chromeOffset(node, zone) {
  const nodes = zoneLineNodes(zone);
  if (!nodes || !nodes.length) return 0;
  let off = 0;
  try { off = dom.flatOffsetAt(node, nodes[0], 0); } catch { return 0; }
  return Number.isFinite(off) && off > 0 ? off : 0;
}

/**
 * The measured chrome per attach element, refreshed by every `read`.
 *
 * It lives in a WeakMap for the same reason `ZONES` does: `place` runs on the selection hot path
 * (a mouse drag calls it per move) and must not re-walk the content state. A read refreshes it,
 * and a composer without chrome pays nothing.
 */
const CHROME = new WeakMap();
const chromeOf = (node) => CHROME.get(node) || 0;

/**
 * THE ATOMS, and the map between the two flat spaces they create.
 *
 * An @mention is ONE cell in the model and the rendered name in the view: live 2026-12-12 00:33, a
 * line reading `test @Lifu Tang test ` carried `test   test ` in the model - one cell for ten
 * characters. That is not a prefix shift like the quote; it is a shift INSIDE the document, and it
 * made every offset after a mention wrong, which made the rulers disagree, which refused every edit
 * in the field (`dd` on a line that had nothing to do with the mention included).
 *
 * So one map, measured per read from the host's own DOM, in both directions:
 *
 *   buffer (the model's view)  <->  root flat (what the browser addresses)
 *
 * An atom is ONE buffer character, whatever its rendered width.
 */
/**
 * WHAT AN ATOM LOOKS LIKE IN THE BUFFER: one character, and NOT whitespace.
 *
 * The model keeps one cell for an @mention and that cell reads as a space, so a buffer built from the
 * model alone makes a mention look like a gap - and then `dw`, `dW`, `db` and every other motion that
 * treats whitespace as a boundary delete straight through it. Measured live 2026-12-13 02:01: "any
 * deletion removes the at-mention block".
 *
 * U+FFFC (object replacement) is exactly the character for this: one column, not blank, and it is what
 * a plain-text projection of an object uses. Offsets are unchanged - one character either way - so the
 * write path needs nothing.
 */
const ATOM_CHAR = "\uFFFC";
const ATOM_VIEW = { atomsAs: ATOM_CHAR };

/** Replace the character at each measured atom position with `ATOM_CHAR`. */
/**
 * WOULD THIS TEXT PUT OUR STAMP INTO THE DOCUMENT, or is that U+FFFC the document's own character?
 *
 * Both look identical in the string, and telling them apart matters in both directions: a `ggdG` leaves
 * our stamp in the buffer with no atom in the DOM (writing it in is corruption), while a document that
 * already carries a literal U+FFFC - a draft damaged by an older build, or one somebody pasted - must
 * still be editable (refusing there wedges the composer forever).
 *
 * The MODEL is the witness: at each position where the text holds U+FFFC, the host's own text either
 * holds the same character (content, safe to write) or does not (our stamp, never write it).
 */
function writesStamp(node, text) {
  const s = String(text === null || text === undefined ? "" : text);
  if (s.indexOf(ATOM_CHAR) === -1) return false;
  const zone = zoneOf(node);
  if (!zone) return true;                       // cannot tell: assume the worst
  const raw = modelTextOf(zone);
  if (raw === null) return true;
  const model = stampAtoms(raw, node);
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== ATOM_CHAR) continue;
    if (model[i] !== ATOM_CHAR) return true;
  }
  return false;
}

function stampAtoms(text, node) {
  if (text === null || text === undefined) return text;
  const atoms = atomMapOf(node);
  if (!atoms || !atoms.length) return text;
  const starts = new Set(atoms.map((a) => a.start));
  let out = "";
  for (let i = 0; i < text.length; i++) out += starts.has(i) ? ATOM_CHAR : text[i];
  return out;
}

const ATOMS = new WeakMap();
const atomMapOf = (node) => ATOMS.get(node) || [];

/** Measure the atoms of this composer. Refreshed by every read, like the chrome. */
function measureAtoms(node) {
  let any = null;
  try { any = node.querySelector && node.querySelector(dom.ATOM_SELECTOR); } catch { any = null; }
  if (!any) { ATOMS.delete(node); return; }
  const c = chromeOf(node);
  const spans = [];
  try {
    for (const s of dom.atomicSpans(node)) {
      if (s.end > s.start) spans.push({ from: s.start, to: s.end });
    }
  } catch { ATOMS.delete(node); return; }
  spans.sort((a, b) => a.from - b.from);
  let delta = 0;
  const out = [];
  for (const s of spans) {
    const start = Math.max(0, s.from - c - delta);
    out.push({ start, end: start + 1, from: s.from, to: s.to });
    delta += (s.to - s.from) - 1;
  }
  if (out.length) ATOMS.set(node, out); else ATOMS.delete(node);
}

/** Root flat offset -> buffer offset. A position inside an atom belongs to the atom's start. */
function domToBuf(node, off) {
  const atoms = atomMapOf(node);
  let out = off - chromeOf(node);
  for (const a of atoms) {
    if (off <= a.from) break;
    if (off >= a.to) out -= (a.to - a.from) - 1;
    else { out = a.start; break; }
  }
  return Math.max(0, out);
}

/** Buffer offset -> root flat offset. An offset on the atom addresses its first rendered char. */
function bufToDom(node, off) {
  let out = off + chromeOf(node);
  for (const a of atomMapOf(node)) {
    if (off <= a.start) break;
    if (off >= a.end) out += (a.to - a.from) - 1;
    else return a.from;
  }
  return out;
}

/** Does this zone's text describe the field, allowing for line markers? */
/**
 * IS THE ROOT RENDERING THE DOCUMENT MORE THAN ONCE?
 *
 * A host that replaces its rendered tree can leave the old one in the DOM. Reading the root then
 * returns the document TWICE, the model never agrees, and every `o`/`O` refuses with `no-agreement`
 * (live 2026-12-13 02:44: `model "is a test\n*aaa   test\n*cc\n*"` against a `dom` holding that
 * document and then the same document again).
 *
 * The test is deliberately narrow: the model's FIRST line must be the first thing in the DOM and must
 * occur more than once, and the document must be long enough for that to mean something. A stale model
 * in front of a longer view does not look like this - its first line is not there at all - so the
 * "trust the view" rule above is untouched for that case.
 */
function looksDoubled(own, domText) {
  if (!own || !domText) return false;
  // Trailing newlines are layout in both rulers; compare the text.
  const mine = String(own).replace(/\n+$/, "");
  const seen = String(domText).replace(/\n+$/, "");
  if (!mine || mine === seen) return false;
  if (!seen.startsWith(mine)) return false;
  // The DOM holds our document and THEN our document again: a replaced render left in place. "The
  // same text twice" cannot be a user's edit either, because the model would then hold it twice too.
  const rest = seen.slice(mine.length).replace(/^\n+/, "");
  if (!rest) return false;
  return rest === mine || rest.startsWith(mine.split("\n")[0]);
}

function agreesWith(zone, raw, domText, node) {
  if (raw === null || domText === null) return false;
  const own = node ? stampAtoms(raw, node) : raw;
  if (sameText(own, domText)) return true;
  const table = markerTable(zone, raw);
  const visible = node ? stampAtoms(table.visible, node) : table.visible;
  if (table.markers > 0 && sameText(visible, domText)) return true;
  // ONE DOCUMENT, RENDERED TWICE: the model is still the document (see `looksDoubled`).
  return looksDoubled(visible, domText);
}

/**
 * The zone being edited, resolved in the host's own terms.
 *
 * Returns `{host, content, state, zoneId, from}` or null. Null means "this build does not
 * expose the model" - every caller then keeps the old DOM behaviour instead of guessing.
 */
function zoneOf(node) {
  const host = hostEditorOf(node);
  if (!host || typeof host.getContentState !== "function") return null;
  let content = null;
  try { content = host.getContentState(); } catch { return null; }
  if (!content || typeof content.getZoneState !== "function") return null;

  const candidates = zoneCandidates(content, host, node);
  if (!candidates.length) return null;

  let domText = null;
  // The model's view of an atom is ONE character (see `measureAtoms`): compare like with like even
  // when the host exposes no line list, or a composer holding a mention refuses every edit.
  try { domText = dom.getFlatText(node, ATOM_VIEW); } catch { domText = null; }

  let best = null;
  for (const cand of candidates) {
    let state = null;
    try { state = content.getZoneState(cand.id); } catch { state = null; }
    if (!state || typeof state.getModelText !== "function" || typeof state.length !== "function") continue;
    if (typeof state.offsetToPoint !== "function") continue;
    const entry = { host, content, state, zoneId: cand.id, from: RANK_NAME[cand.rank] || "rank" + cand.rank };
    if (!best) best = entry;
    if (domText === null) break;
    // Agreement is tested with the SAME ruler the edit path uses, markers included - otherwise a
    // marked composer never looks like it agrees and a stale zone outranks it. And the DOM side is
    // the zone's OWN lines when the host exposes them: the root also renders chrome (a quote
    // preview) that is not part of any draft, which would make every zone look like a disagreement.
    if (agreesWith(entry, modelTextOf(entry), zoneDomText(entry, node) ?? domText, node)) {
      ZONES.set(node, cand.id);
      return { ...entry, from: entry.from + "+agree" };
    }
  }
  if (!best) return null;
  ZONES.set(node, best.zoneId);
  return best;
}

/**
 * The host's own document text. This IS the document: it is what the host repaints from.
 *
 * `zoneState.getModelText()` is the concatenation of the zone's lines, each carrying its own
 * terminator, so it is one newline longer than the visible text when the last line ends with
 * one. `read` trims that tail for the same reason it trims the DOM's empty blocks: a trailing
 * blank line is not part of the buffer, and the engine adds its own.
 */
function modelTextOf(zone) {
  try {
    const text = zone.state.getModelText();
    return typeof text === "string" ? text : null;
  } catch { return null; }
}

/**
 * LINE MARKERS: the character that made every edit refuse for one evening.
 *
 * The first live map (2026-12-11 23:02) printed the whole disagreement in one line:
 *
 *   model "*This is a test test. \n"  (23 chars)   marker: true
 *   field "This is a test test. "     (21 chars)
 *
 * `zone.getModelText()` keeps each line's MARKER character; the DOM renders that marker as a
 * glyph and has no character for it. The host's own code says so: `line.getText()` is
 * `modelText.slice(1)` when `hasLineMarker()`, and `fixRangePoint` turns offset 0 into 1 on such
 * a line. So the model is one character longer per marked line, and every offset after it is
 * shifted by one.
 *
 * The table below is that mapping, and nothing else: visible text = model text minus each line's
 * marker; a visible offset becomes `hStart + within + (marker ? 1 : 0)`. Built only when the two
 * rulers disagree, so an ordinary composer (no markers) never pays for it.
 */
function markerTable(zone, raw) {
  const rows = [];
  let visible = 0;
  let host = 0;
  let markers = 0;
  let count = 0;
  try { count = zone.state.length(); } catch { count = 0; }
  const parts = [];
  for (let i = 0; i < count; i++) {
    let line = null;
    try { line = zone.state.getLine(i); } catch { line = null; }
    // THE HOST'S OWN TEXT ACCESSOR. `line.getText()` is the line's content with its line marker
    // already removed (it substitutes it, then slices it off); `getModelText()` is the raw cell
    // string, where a marker is a cell the host renders as a space. Building the document from
    // `getText()` is therefore exact, and needs no "strip one character" arithmetic of ours.
    let text = "";
    try {
      text = line && typeof line.getText === "function"
        ? String(line.getText())
        : (line && typeof line.getModelText === "function" ? String(line.getModelText()) : "");
    } catch { text = ""; }
    let marker = false;
    try { marker = !!(line && typeof line.hasLineMarker === "function" && line.hasLineMarker()); } catch { marker = false; }
    let hostLen = text.length;
    try { hostLen = line && typeof line.length === "function" ? Number(line.length()) : text.length; } catch { hostLen = text.length; }
    const visLen = text.length;
    rows.push({ vStart: visible, hStart: host, visLen, hostLen, marker });
    parts.push(text);
    if (marker) markers++;
    visible += visLen;
    host += hostLen;
  }
  return { rows, visibleLen: visible, hostLen: host, markers, visible: parts.join("") };
}

/** A visible offset (the adapter's space) as a model offset (the host's space). */
function hostOffsetOf(table, offset) {
  const rows = table.rows;
  if (!rows.length) return offset;
  let row = rows[0];
  for (const r of rows) { if (r.vStart <= offset) row = r; else break; }
  const within = Math.min(Math.max(0, offset - row.vStart), row.visLen);
  return row.hStart + within + (row.marker ? 1 : 0);
}

/**
 * Is this node still the one the host is rendering?
 *
 * Lark treats its in-memory document as the truth and the DOM as a REPRESENTATION: when it detects
 * an inconsistency it may drop the rendered tree and build a new one. Writing into the discarded
 * tree is how a hack ends up with a duplicated edit box that Lark does not acknowledge - the
 * content goes into a node nobody is reading, and the visible editor never changes.
 *
 * So every write asks this first. A dead node is not a target; the model is.
 */
function nodeLive(node) {
  try { return !!(node && node.isConnected && globalThis.document && document.contains(node)); } catch { return false; }
}

/** The node the host is actually rendering for this zone, or null if it is not reachable. */
function liveNodeOf(node, zone) {
  if (nodeLive(node)) return node;
  let root = null;
  try { root = zone && zone.state && typeof zone.state.getContainer === "function" ? zone.state.getContainer() : null; } catch { root = null; }
  if (root && nodeLive(root)) return root;
  try {
    const active = globalThis.document && document.activeElement;
    if (active && nodeLive(active) && active.isContentEditable) return active;
  } catch { /* ignore */ }
  return null;
}

/**
 * The document as the buffer should see it, plus which ruler it came from.
 *
 * The model is preferred because it is the host's truth. BUT it can hold STALE text that
 * disagrees with the document - measured 2026-12-11, the first model edit after opening a chat
 * repainted the previous draft over the new lines. So the two rulers must agree on the visible
 * text before the model is trusted; when they disagree the DOM is used, which is the text the
 * user can see. A marked line is not a disagreement: it is a documented one-character offset.
 *
 * When the node is not live there is nothing to compare against, and the host's own priority
 * applies: the model is the truth. `blind: true` says so, and the adapter's verify still judges
 * the text it gets back.
 */
function readBoth(node) {
  const hostNow = hostEditorOf(node);
  if (hostNow) flushPendingInput(hostNow);
  const live = nodeLive(node);
  // The root's flat text is only a fallback, and it can carry the host's empty-state hint - which is
  // not a document (see `placeholderOf`).
  let domText = live ? trimTrailingEmpties(withoutPlaceholder(dom.getFlatText(node, ATOM_VIEW), placeholderOf(node))) : null;
  if (!modelOn()) {
    CHROME.delete(node);
    ATOMS.delete(node);
    return { text: domText === null ? dom.getFlatText(node) : domText, zone: null, model: false, table: null };
  }
  const zone = zoneOf(node);
  if (!zone) {
    CHROME.delete(node);
    ATOMS.delete(node);
    return { text: domText === null ? dom.getFlatText(node) : domText, zone: null, model: false, table: null };
  }
  // THE DOM SIDE IS THE ZONE'S OWN LINES, not the root's flat text. A composer can render chrome
  // above the draft (a quoted-reply preview) that the model does not have and the document does
  // not contain; comparing against the root makes agreement impossible and fuses the quote into
  // the engine's buffer. `null` here means the host exposes no line list, and the root stands in.
  // Chrome and atoms are measured whenever there IS a zone: they are properties of the composer,
  // not of whether this build exposes a line list. Measured only inside the `ownDom` branch, a host
  // without `getNode()` lost the atom map too - and then the caret and every click in a draft with a
  // mention were arithmetic between two rulers again.
  const ownDom = zoneDomText(zone, node);
  const chrome = chromeOffset(node, zone);
  if (chrome > 0) CHROME.set(node, chrome); else CHROME.delete(node);
  measureAtoms(node);
  if (ownDom !== null) domText = trimTrailingEmpties(ownDom);
  const raw = modelTextOf(zone);
  if (raw === null) return { text: domText === null ? "" : domText, zone, model: false, table: null };
  // THE MODEL'S OWN TEXT, with each atom stamped as ONE NON-BLANK CHARACTER (see `ATOM_CHAR`): the
  // buffer the engine edits, and the ruler every offset is expressed in.
  const rawNow = stampAtoms(raw, node);
  if (domText === null) {
    const table0 = markerTable(zone, raw);
    return { text: trimTrailingEmpties(table0.markers > 0 ? stampAtoms(table0.visible, node) : rawNow), zone, model: true, table: table0.markers > 0 ? table0 : null, blind: true };
  }
  if (sameText(rawNow, domText)) return { text: trimTrailingEmpties(rawNow), zone, model: true, table: null };
  const table = markerTable(zone, raw);
  const visibleMarked = stampAtoms(table.visible, node);
  if (table.markers > 0 && sameText(visibleMarked, domText)) {
    return { text: trimTrailingEmpties(visibleMarked), zone, model: true, table };
  }
  // ONE DOCUMENT, RENDERED TWICE (see `looksDoubled`): the model is still the document, and the extra
  // copy in the root is a replaced render, not content.
  if (looksDoubled(visibleMarked, domText)) {
    reportRange({ why: "dom-doubled", dom: String(domText).slice(0, 60) });
    return { text: trimTrailingEmpties(visibleMarked), zone, model: true, table: table.markers > 0 ? table : null };
  }
  return { text: domText, zone, model: false, stale: true, table };
}

/**
 * Put the host's selection on a FLAT range, in the host's own coordinate space.
 *
 * `setSelection({start, len, zoneId})` goes through the host's own `toRange()`, which resolves
 * both ends with `zoneState.offsetToPoint()` - the same mapping the host uses for its caret -
 * and then clamps them with `fixRangePoint()`. Nothing is projected onto the DOM, so there is no
 * translation to get wrong, and no `selectionchange` to dispatch afterwards.
 *
 * The range is then READ BACK, because the clamp is real: `fixRangePoint` caps a line's offset
 * at `getModelText().length - 1`, so an end that sits past the last character comes back one
 * short. Accepting an unverified range is what ate characters for nine versions; this returns
 * false instead and lets the caller try the next shape or refuse.
 */
function setRange(zone, from, len) {
  const sel = selectionOf(zone.host);
  if (!sel || typeof sel.setSelection !== "function" || typeof sel.getSelection !== "function") return false;
  try {
    sel.setSelection({ start: from, len, zoneId: zone.zoneId }, false);
  } catch { return false; }
  let now = null;
  try {
    const range = sel.getSelection();
    now = range && typeof range.toPosition === "function" ? range.toPosition() : null;
  } catch { return false; }
  return !!now && now.start === from && now.len === len;
}

/** Apply one changeset, reporting a throw instead of swallowing it. */
function insertThrough(zone, body) {
  try {
    zone.host.insertData(body);
    return true;
  } catch (err) {
    reportRange({ why: "insert-threw", message: String((err && err.message) || err).slice(0, 160) });
    return false;
  }
}

/**
 * Put the HOST's model back on what the user can SEE.
 *
 * The host can accept a change in its model and never repaint (measured live 2026-12-12 01:59:24:
 * a `dd` on the whole draft emptied the model to `"*\n"` while the document kept
 * `"This / '' / is / a / test."`). After that the two rulers disagree for the rest of the session,
 * every command refuses, and the composer is dead until it is reloaded - the one failure that makes
 * the harness unusable rather than merely limited.
 *
 * The screen is the authority here: the host already decided not to show the edit. `setText` is the
 * host's own document setter (the break repair path uses it too), so this is not a DOM write wearing
 * a model's clothes.
 */
function reseedModel(node, visibleText) {
  try {
    // NEVER WRITE A TEXT RE-SEED OVER A MENTION.
    //
    // The buffer shows an atom as ATOM_CHAR (U+FFFC) and the host's model keeps a CELL for it, and no
    // string can express a cell. Re-seeding therefore turns the mention into a literal U+FFFC in the
    // user's own draft - measured live 2026-12-13: "at-mention becomes ￼ this time". Losing a heal is
    // recoverable; writing a placeholder into somebody's message is not.
    // ...AND THE TEXT ITSELF CAN CARRY THE PLACEHOLDER, which the measured atoms do NOT catch: after a
    // `ggdG` LARK DELETES THE CHIP but the buffer still reads it as U+FFFC, so the map is empty and the
    // placeholder was written straight into the document as text (live 2026-12-13 03:10:35,
    // `actual:"￼"`, then `reconciled healed:true len:1`). A re-seed is a WRITE: it may never carry a
    // character that only exists in the buffer.
    if (atomMapOf(node).length || writesStamp(node, visibleText)) {
      reportRange({ why: "atom-document", healed: false });
      return false;
    }
    const zone = zoneOf(node);
    if (!zone || !zone.host || typeof zone.host.setText !== "function") return false;
    zone.host.setText(String(visibleText));
    const fresh = zoneOf(node);
    const now = fresh ? modelTextOf(fresh) : null;
    if (now === null) return false;
    const table = markerTable(fresh, now);
    return sameText(table.markers > 0 ? table.visible : now, visibleText);
  } catch { return false; }
}

/**
 * DID THE WRITE LAND IN BOTH PLACES? A write is model + the host's own repaint; content without the
 * repaint is indistinguishable from corruption, because the next edit compares the two.
 *
 * Returns false only for the one shape that must not be kept: the model took the edit and the screen
 * is still showing the document as it was BEFORE it. That is the host refusing to repaint, and
 * keeping it poisons the field. Both other disagreements are left to the adapter, which owns the
 * revert policy.
 */
function settleWrite(node, zone, prevText, nextText) {
  const view = zoneDomText(zone, node) ?? dom.getFlatText(node, ATOM_VIEW);
  const model = modelTextOf(zone);
  if (view === null || model === null) return true;          // nothing to compare against
  const table = markerTable(zone, model);
  const visible = stampAtoms(table.markers > 0 ? table.visible : model, node);
  const modelHas = sameText(visible, nextText);
  const viewHas = sameText(view, nextText);
  if (modelHas && viewHas) return true;
  if (!modelHas && viewHas) {
    // The model lagged the document: repair it silently, the user sees the edit either way.
    reseedModel(node, view);
    return true;
  }
  if (!modelHas) return true;                               // neither side has it: the adapter judges
  if (!sameText(view, prevText)) return true;               // the view moved somewhere else: ditto
  const healed = reseedModel(node, view);   // refuses on a document that holds atoms, and says so
  reportRange({ why: "write-reverted", len: nextText.length, healed });
  return false;
}

/**
 * One ranged change, through the host's own pipeline.
 *
 * Order matters: the model range first (exact for every shape, including cross-line ones),
 * then the same range extended to the untrimmed end (the clamp above shortens a range that
 * ends on the last character), then - only if the model cannot express it - the old DOM
 * projection with the `selectionchange` sync, which is exact for single-line ranges and is the
 * shape that already worked. Every one of the three ends in the host's own `insertData`, so the
 * change is always ONE changeset in the host's model. The adapter's verify-after-write then
 * judges the result; this function never papers over one.
 *
 * Every refusal reports WHY (`lark-range`). The first live run of 0.12.0 refused every edit and
 * said nothing, which cost a round trip: a monitor that only fires on one of four exits is not
 * a monitor.
 */
function applyRange(node, from, to, text) {
  // The user's last keystrokes may still be in the host's debounce queue; ranges computed against a
  // stale model land in the wrong place. The host flushes before applying, and so do we.
  const hostBefore = hostEditorOf(node);
  if (hostBefore) flushPendingInput(hostBefore);
  const body = text === undefined || text === null ? "" : String(text);
  const ruler = readBoth(node);
  const zone = ruler.zone;
  const rootText = dom.getFlatText(node, ATOM_VIEW);
  const ownText = zone ? zoneDomText(zone, node) : null;
  const stale = !!zone && !ruler.model;
  if (stale) {
    reportRange({
      why: "stale-model", from, to, len: Math.max(0, to - from),
      zone: zone ? String(zone.zoneId).slice(0, 8) : null,
      zoneFrom: zone ? zone.from : null,
      model: String(stampAtoms(modelTextOf(zone) ?? "", node)).slice(0, 60),
      dom: String(rootText).slice(0, 60),
      // The zone's own lines, when the host exposes them: a difference between `own` and `dom`
      // is composer chrome (a quote preview), and it is NOT a stale model.
      own: ownText === null ? null : String(ownText).slice(0, 60),
    });
  }

  if (zone && ruler.model) {
    // Visible offsets in, MODEL offsets out: on a marked line the model carries one extra
    // character, and the host applies the change in its own space.
    const table = ruler.table;
    const hFrom = table ? hostOffsetOf(table, from) : from;
    const hTo = table ? hostOffsetOf(table, to) : to;
    const nextText = ruler.text.slice(0, from) + body + ruler.text.slice(to);
    if (setRange(zone, hFrom, hTo - hFrom) && insertThrough(zone, body)) {
      refreshLines(zone, lineWindow(ruler.text, from, to), from, to);
      return settleWrite(node, zone, ruler.text, nextText);
    }

    // The clamp: `fixRangePoint` caps a line offset at `getModelText().length - 1`, so a range
    // that ends on the document's last character loses its last character. The host's own text
    // keeps a terminator on the final line, so extending the end to the untrimmed length is the
    // same *text* position expressed where the clamp allows it.
    const rawLen = table ? table.hostLen : String(modelTextOf(zone) || "").length;
    if (to >= ruler.text.length && rawLen > hTo) {
      if (setRange(zone, hFrom, rawLen - hFrom) && insertThrough(zone, body)) {
        refreshLines(zone, lineWindow(ruler.text, from, to), from, to);
        return settleWrite(node, zone, ruler.text, nextText);
      }
    }
    reportRange({ why: "no-exact-range", from, to, len: Math.max(0, to - from), hFrom, hTo, rawLen, markers: table ? table.markers : 0 });
  }

  // Last resort: the DOM projection the previous generation used.
  //
  // It is ALSO the degradation path, deliberately. 0.12.0 refused a deletion when the model
  // disagreed with the document, and the first live run showed what that costs: `x` and `dw`
  // stopped working while `A` (which writes no text) still did. 0.11.12 did this projection for
  // every edit and the reporter verified `dw`/`x`/`dd`/`p` working on it, so "model disagrees"
  // means "be 0.11.12 for this commit", never "refuse". The range is checked against the host's
  // own position whenever the model CAN be trusted to judge it.
  //
  // ...but NEVER into a node the host may have discarded. Lark drops a rendered tree it considers
  // inconsistent and builds a new one; a projection into the dead tree creates an edit box nobody
  // reads. If the node is not live there is no DOM path at all, and this refuses.
  // A MODEL HOST GETS NO DOM PATH AT ALL. The projection below exists for hosts that expose
  // `insertData` but no addressable model; on this one the model IS the document, so expressing an
  // edit through the view is how a "fixed" edit gets repainted away and how a caret ends up two
  // characters from its text. If the model refused it, the edit is refused.
  if (modelOn()) {
    reportRange({ why: "model-refused", from, to, len: Math.max(0, to - from), live: nodeLive(node) });
    return false;
  }
  const host = hostEditorOf(node);
  if (!host) return false;
  if (!nodeLive(node)) {
    reportRange({ why: "node-stale", from, to, live: false });
    return false;
  }
  if (from !== to || body) {
    dom.projectRange(node, from, to);
    syncSelection();
  }
  if (zone && ruler.model) {
    const table = ruler.table;
    const hFrom = table ? hostOffsetOf(table, from) : from;
    const hTo = table ? hostOffsetOf(table, to) : to;
    const sel = selectionOf(zone.host);
    let now = null;
    try {
      const range = sel && sel.getSelection && sel.getSelection();
      now = range && typeof range.toPosition === "function" ? range.toPosition() : null;
    } catch { now = null; }
    if (!now || now.start !== hFrom || now.len !== hTo - hFrom) {
      reportRange({ why: "projection-mismatch", from, to, want: { start: hFrom, len: hTo - hFrom }, got: now && { start: now.start, len: now.len } });
      return false;
    }
  }
  try {
    host.insertData(body);
    return true;
  } catch (err) {
    reportRange({ why: "dom-insert-threw", message: String((err && err.message) || err).slice(0, 160) });
    return false;
  }
}

/**
 * Put the host's caret on a MODEL offset — the same space the edit used.
 *
 * This is the answer to the trade-off that cost two evenings: "fix the caret and the content goes
 * wrong, fix the content and the caret is off by two". Both symptoms came from writing the caret
 * as a FLAT OFFSET PROJECTED INTO THE DOM while the edit was applied in the host's model — two
 * coordinate systems, so the phantom trailing blocks and the marker character moved one and not
 * the other.
 *
 * `setSelection(range, true)` sets the model selection AND calls the host's own
 * `updateBrowserSelection()`, which is the only DOM caret write that agrees with the model by
 * construction. It is ONE write: no read-back, no correction loop, no synthetic events — the
 * three things that broke basic mouse selection in 0.10.8.
 */
function setCaret(zone, hostOffset) {
  const sel = selectionOf(zone.host);
  if (!sel || typeof sel.setSelection !== "function") return false;
  try {
    sel.setSelection({ start: hostOffset, len: 0, zoneId: zone.zoneId }, true);
  } catch { return false; }
  return true;
}

/**
 * Make the host absorb the DOM selection NOW. Only the last-resort path uses this.
 *
 * The host pulls the DOM selection into its model through an EventDelegator that registers
 * `selectionchange` on `document`, so re-firing it asks the host to read the selection it is
 * already watching instead of waiting for the browser's schedule.
 */
function syncSelection() {
  try {
    document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

/** The document text, from whichever ruler can be trusted for this read. */
function readText(node) {
  return readBoth(node).text;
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
    return { slowEdits: config().slowEdits === true, destructiveEdits: true };
  },

  // --- read (the host's own document; the DOM only when the two disagree) ---
  read: (el) => readText(el),
  blocks: (el) => dom.getBlocks(el),
  offsetAt: (el, node, offset) => domToBuf(el, dom.flatOffsetAt(el, node, offset)),
  // The caret lives in the same document as `read`, or the engine and the driver disagree
  // about where the end is (that was the second half of the phantom-line bug). The browser's
  // offset is root-based: with chrome above the draft, the buffer's position is that offset
  // minus the chrome, never the offset itself.
  cursor: (el) => { const len = readText(el).length; return Math.min(domToBuf(el, dom.flatOffsetFromSelection(el)), len); },

  // --- caret and projection (the host tracks this selection) ---------------
  // One plain DOM write, deliberately. 0.10.8-0.10.10 replaced this with "place, read the
  // host's position, correct, verify", and that was the regression: `_writeSelection` calls
  // this on EVERY selection change, so a mouse drag got several setCursorAt calls and several
  // synthetic `selectionchange` events per frame, which fought the user's own selection. A
  // caret is a hint to the host, not a claim that needs proving; the edit paths carry the
  // verification, where a wrong range actually costs text.
  place: (el, offset) => {
    // Never write a caret into a node the host may have discarded: that is the duplicated edit box
    // Lark does not acknowledge. A dead node is not a target; the model is (see `placeExact`).
    if (!nodeLive(el)) return true;
    dom.setCursorAt(el, bufToDom(el, offset));
    return true;
  },
  /**
   * The exact caret, in the host's own coordinates — used ONLY by the `o`/`O` gesture.
   *
   * `place` stays a plain DOM write because it runs on the selection hot path (a mouse drag calls
   * it per move). This one is called from the adapter's single-shot `setTimeout` after a
   * paragraph break, where the caret target IS a line start: the one position a DOM offset cannot
   * express unambiguously (an empty block's placeholder `<br>`, plus Lark's trailing empty blocks,
   * is where "off by two" came from). The model has no phantom blocks, so the same number means
   * the same thing on both sides.
   *
   * Falls back to the DOM write whenever the model cannot be trusted, so a host without the API
   * behaves exactly as before.
   */
  placeExact(el, offset) {
    if (!modelOn()) {
      if (!nodeLive(el)) return true;
      reportBreak({ fixed: "caret-dom", why: "model-off" });
      return dom.setCursorAt(el, offset);
    }
    const ruler = readBoth(el);
    if (!ruler.model || !ruler.zone) {
      if (!nodeLive(el)) return true;          // a dead node gets no DOM write, ever
      reportBreak({ fixed: "caret-dom", why: ruler.zone ? "no-agreement" : "no-zone", offset });
      return dom.setCursorAt(el, offset);
    }
    const table = ruler.table;
    const want = table ? hostOffsetOf(table, offset) : offset;
    const ok = setCaret(ruler.zone, want);
    if (!ok) {
      if (!nodeLive(el)) return true;
      reportBreak({ fixed: "caret-dom", why: "set-threw", offset, want });
      return dom.setCursorAt(el, offset);
    }
    // One beacon per gesture: what we asked for, and what the host says it has. This is the
    // measurement that settles o/O, so it must not be inferred from a screenshot.
    let got = null;
    try {
      const sel = selectionOf(ruler.zone.host);
      const range = sel && sel.getSelection && sel.getSelection();
      const pos = range && typeof range.toPosition === "function" ? range.toPosition() : null;
      if (pos) got = { start: pos.start, len: pos.len };
    } catch { got = null; }
    reportBreak({ fixed: got && got.start === want && got.len === 0 ? "caret-ok" : "caret-off", want, got, offset, markers: table ? table.markers : 0 });
    return true;
  },
  project: (el, from, to) => { dom.projectRange(el, bufToDom(el, from), bufToDom(el, to)); return true; },

  // --- ranges -------------------------------------------------------------
  // Snapping is about ATOMIC nodes, and those are found by walking the root, so the offsets go
  // out to the root's space and come back to the buffer's. Zero shift on an ordinary composer.
  // AN ATOM IS ONE BUFFER CHARACTER, so no boundary can fall inside one and there is nothing to
  // snap: the buffer's offsets ARE the model's. Kept as identity for the same reason the DOM
  // version exists on a plain host - it is the shape the engine calls, and it must stay total.
  snapRange: (el, from, to) => ({ from, to }),
  snapInsert: (el, offset) => offset,
  /**
   * The atom an incoming host selection covers EXACTLY, or null.
   *
   * Lark will not let an @mention cell be edited character by character: when the caret enters the
   * cell the host selects the WHOLE cell. Read as a range, that turned every cursor step across a
   * mention into visual mode (Edward, 2026-12-12). The test is done on the DOM's own span, before
   * any model/marker arithmetic, because "is this exactly one cell" is a question about the DOM and
   * its answer is exact there.
   */
  atomCovering(el, from, to) {
    if (!(to > from)) return null;
    for (const a of atomMapOf(el)) {
      if (from === a.start && to === a.end) return { start: a.start, end: a.end };
    }
    return null;
  },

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
    if (writesStamp(el, str)) return false;        // see `writesStamp`: a buffer character is not content
    return applyRange(el, offset, offset, str);
  },
  insertWithBreaks(el, offset, text) {
    if (!modelOn()) return dom.insertWithBreaks(el, offset, text);
    if (writesStamp(el, text)) return false;
    // The host normalises EOLs itself (`insertData` calls its own `normalizeEOL`), so a
    // "\n" here becomes the host's own block split, not a <br> we invented.
    return applyRange(el, offset, offset, text);
  },
  /**
   * `o` / `O`: the host's own paragraph break, in the model, then the host's own line refresh.
   *
   * There is no enable switch. A gesture either lands verifiably or is refused with a reason:
   *
   *   - the model must be readable, addressable, and agree with the document (else refuse);
   *   - the break must be the host's shape - `insertEnter()` plus `insertLineMarker(attrs)` - and
   *     the class that builds it must be reachable (else `no-structural-api` and refuse);
   *   - the VISIBLE text after the write must be exactly our text plus one newline, the line count
   *     must have grown by one, and a marker the source line had must not be dropped (an ADDED
   *     marker is the host's own structural treatment - see the verdict below), else the model is
   *     restored and the gesture refused;
   *   - only then is the caret written, in the same model coordinates.
   *
   * A configuration flag on top of that was a second, weaker guard: it made the gesture look banned
   * while the real guard lived in the code, and it invited turning the gesture on without the
   * evidence. The evidence is now the beacon (`lark-break` + `lark-refresh`), per gesture.
   */
  insertParagraphAt(el, offset) {
    if (modelOn()) {
      const zone = zoneOf(el);
      // MODEL ONLY. A break is structural: the host can accept a change and still end up with a
      // different document. Verifying that against `read` would fall back to the DISPLAY when the
      // rulers disagree - the exact trap the gesture was banned for. So: no model, no break.
      const raw = zone ? modelTextOf(zone) : null;
      if (!zone || raw === null) { reportBreak({ fixed: "no-model", offset }); return false; }
      // The DOM side is the ZONE's own lines: the root can render chrome (a quoted reply) that
      // belongs to no draft, and comparing against it refuses every gesture in a reply.
      const ownText = zoneDomText(zone, el);
      const against = ownText === null ? dom.getFlatText(el, ATOM_VIEW) : ownText;
      if (!agreesWith(zone, raw, against, el)) {
        // The rulers disagree even after a flush: report both, so the next diagnosis has the text.
        reportBreak({ fixed: "no-agreement", offset, model: JSON.stringify(raw).slice(0, 60), dom: JSON.stringify(against).slice(0, 60) });
        return false;
      }
      const table = markerTable(zone, raw);
      const before = table.visible;
      // A BREAK AT THE VERY END OF THE DOCUMENT IS NOT EXPRESSIBLE - REFUSE IT, DO NOT DAMAGE THE FIELD.
      //
      // `o` on the last line (a one-line draft especially) asks for a break at the end of the document.
      // The host's clamp caps a position at the last line's `len - 1`, so the range we build lands one
      // cell short; our own verdict then sees "one newline, one more line" and says `ok`, and the host -
      // whose model now holds a trailing line it did not build - throws the whole composer away
      // (measured 2026-12-13: "o on a single line of text breaks the whole widget"). `O` never hits
      // this: it always breaks at a line START.
      //
      // Refusing loses one gesture; writing it loses the field. The proper fix is to drive the host's
      // own Return at this position, which is the next piece of work - not a shape guess.
      const want = before.slice(0, offset) + "\n" + before.slice(offset);
      // The same point in the HOST's coordinates, for the raw verdict (a marked line is one longer).
      const hostFrom = table.markers > 0 ? hostOffsetOf(table, offset) : offset;
      // A BREAK IS A NEWLINE THROUGH `insertData`, and that IS structural in this editor (measured:
      // a "\n" through the host's changeset produced three real DOM line blocks). The host's own
      // Return handler builds `insertEnter() + insertLineMarker(attrs)`, which needs a class this
      // build does not expose; a delta built from a live instance applies the content but does NOT
      // trigger the repaint, so the model ran ahead of the screen and every later gesture saw a
      // disagreement (live, 2026-12-12 00:39: model "aaa\n\nbbb\n\nccc\n", dom "aaa\n\nbbb\nccc").
      //
      // Going through `insertData` keeps the ONE property that matters: the same pipeline as every
      // other edit, so the host repaints what we wrote.
      const beforeAtoms = (() => { try { return el.querySelectorAll("[data-meta-block-props], [data-mention]").length; } catch { return 0; } })();
      const atEnd = offset >= before.replace(/\n+$/, "").length;
      const made = applyStructuralBreak(zone, hostFrom, 0, lineAttrsAt(zone, hostFrom));
      if (!made.ok) { reportBreak({ fixed: "no-structural-api", offset, tried: made.tried }); return false; }
      const zoneNow = zoneOf(el);
      const rawNow = zoneNow ? modelTextOf(zoneNow) : null;
      const tableNow = zoneNow && rawNow !== null ? markerTable(zoneNow, rawNow) : null;
      const after = tableNow ? tableNow.visible : null;
      // THE VERDICT, in the host's own terms. A break adds TWO model cells - the line break AND the
      // line marker copied from the source line - so "raw text plus one newline" can never match and
      // would reject every correct break (measured live: mismatch-restored on every press). Content
      // is the VISIBLE text, which is exactly one newline longer.
      //
      // THE MARKER, corrected against live evidence (2026-12-12 15:34). The claim used to be "the
      // new line carries the SOURCE line's marker", and that is not what the host does: it CREATES a
      // marker for the line the break produces. So `o` (a break at the END of line 0, the one line a
      // fresh composer never marks) was reported as `newMarked:true, wantMarked:false` - a CORRECT
      // edit refused and restored, on every press, while `O` (a break at a line START, inside an
      // already-marked line) agreed by accident. Live raw after the refused `o`:
      //   "aaa\n*\n*bbb\n*test\n*ccc\n"   line 0 unmarked, every created line marked.
      // What is actually a defect is a marker the host DROPS from a source line that had one; a
      // marker it ADDS is its own structural treatment and none of our business.
      const linesNow = tableNow ? tableNow.rows.length : -1;
      const grew = linesNow === table.rows.length + 1;
      // WHICH of the two lines carries the marker depends on WHERE the break is, and predicting the
      // index was wrong: at a line START the created line is AT the split index (the content moves
      // down), at a line END it is AFTER it. Live 2026-12-12 15:34 pinned the first half:
      //   o  (end of the unmarked line 0) -> raw "aaa\n*\n*bbb\n*test\n*ccc\n", new line marked
      // and the fixture pinned the second. So the claim is about the PAIR, which is position-free:
      // the break must have produced a line the host marked, and it must not have dropped one the
      // source had (searched over both).
      // AN ATOM MUST SURVIVE A BREAK. Lark refuses to let a mention cell be edited character by
      // character, and a break at the very end of a line containing one loses the cell in the model
      // while the view keeps the chip (live 2026-12-13: `model "aaa\n*\n"` against `dom "aaa\n￼"`).
      // That disagreement is what then breaks the widget, so it is part of the verdict.
      // COUNT THE MENTIONS, not every indivisible node: the composer's own empty-state hint is not
      // editable either, and counting it made a correct break look like a lost mention (live
      // 2026-12-13: `o` at the end refused with atomsKept:false on a draft with no mention in it).
      const atomCount = () => { try { return el.querySelectorAll("[data-meta-block-props], [data-mention]").length; } catch { return 0; } };
      const atomsKept = atomCount() === beforeAtoms;
      const at = hostLineIndex(tableNow, hostFrom);
      const pair = [tableNow && tableNow.rows[at], tableNow && tableNow.rows[at + 1]];
      const newMarked = pair.some((r) => !!(r && r.marker));
      const wantMarked = table.rows[hostLineIndex(table, hostFrom)]?.marker === true;
      const markerOk = wantMarked ? newMarked : true;   // a DROPPED marker is the defect; an ADDED one is the host's
      if (after === want && grew && markerOk && atomsKept) {
        reportBreak({ fixed: "ok", offset, via: made.via, refreshed: made.refreshed, ourLines: before.split("\n").length, expectedLen: want.length, now: after.slice(0, 60), newMarked, wantMarked, atEnd });
        return true;
      }
      // THE HOST PRODUCED A DIFFERENT DOCUMENT. Put the model back where it was, through the
      // model, before anything else touches this field - "content looks right" is not a verdict.
      let restored = false;
      try {
        // A TEXT REPAIR OVER A MENTION DESTROYS THE MENTION (see `reseedModel`): the cell cannot be
        // expressed as characters. Refuse to "repair" and leave the host's own document alone.
        if (beforeAtoms > 0) {
          reportBreak({ fixed: "mismatch-atoms", offset, atoms: beforeAtoms, ourLines: before.split("\n").length });
          return false;
        }
        if (typeof zoneNow?.host?.setText === "function") { zoneNow.host.setText(before); }
        const check = modelTextOf(zoneOf(el) || zoneNow) || null;
        restored = check !== null && markerTable(zoneOf(el) || zoneNow, check).visible === before;
      } catch { restored = false; }
      reportBreak({ fixed: restored ? "mismatch-restored" : "mismatch", offset, ourLines: before.split("\n").length, expectedLen: want.length, now: String(after).slice(0, 60),
        // WHY it failed, not just that it did: content, line count and the new line's marker are
        // three independent claims, and "mismatch" alone cost a night of guessing (2026-12-12).
        sameText: after === want, grew, linesWas: table.rows.length, linesNow, newMarked, wantMarked, markerOk, atomsKept, rawNow: String(rawNow || "").slice(0, 40) });
      return false;
    }
    const snapshot = () => dom.getFlatText(el);
    const now = snapshot();
    if (lastBreak && lastBreak.el === el && lastBreak.offset === offset && lastBreak.after === now) {
      return true;                       // the break is already there
    }
    const ok = dom.insertParagraphAt(el, offset);
    lastBreak = { el, offset, after: snapshot() };
    return ok;
  },
  insertAtCursor(text) {
    if (!modelOn()) return domDriver.insertAtCursor(text);
    // `<C-r>{register}` already sits on the host's caret: no range arithmetic, just the
    // change — the one case where the host's own selection is the answer by construction.
    const el = globalThis.document?.activeElement;
    const zone = el ? zoneOf(el) : null;
    if (!zone) return false;
    try { zone.host.insertData(String(text)); return true; } catch { return false; }
  },

  /**
   * The host reverted the edit, possibly LATER than our own check could see it.
   *
   * `settleWrite` judges the pair immediately after a write; a host that repaints and then puts its
   * own document back (live 2026-12-13 01:08:52, a cross-line `dd`) reverts asynchronously and the
   * adapter is the one that notices, at its 80 ms / 1200 ms verify. When that happens the model has
   * the edit and the screen does not, which is the split pair that refuses every later command - so
   * the model is put back on what the user can see HERE, not only in the immediate path.
   */
  reconcile(el, text) {
    if (!modelOn()) return false;
    const want = String(text === undefined || text === null ? "" : text);
    const healed = reseedModel(el, want);
    reportRange({ why: "reconciled", healed, len: want.length });
    return healed;
  },

  /**
   * IS THIS FIELD STILL ALIVE IN THE HOST'S OWN TERMS?
   *
   * `isConnected` is not enough: Lark DISPOSES the old composer by dropping its zone from the content
   * state while leaving the element in the document (measured 2026-12-13, `ggdG` leaves the user typing
   * into "a disposed text area"). Only the host knows, so this asks it: is there a zone whose container
   * is this element? Anywhere else - a replaced widget, a discarded tree - the answer is no, and the
   * adapter releases and lets the new composer be claimed.
   */
  isLive(el) {
    if (!el || !el.isConnected) return false;
    const host = hostEditorOf(el);
    if (!host || typeof host.getContentState !== "function") return true;   // cannot tell: assume live
    let content = null;
    try { content = host.getContentState(); } catch { return true; }
    const ids = zoneIdsOf(content);
    // A HOST WITH NO ZONES IS NOT A DISPOSED COMPOSER - it is a build that exposes `insertData` and
    // no addressable model (the shared fixture is exactly that). Only a host that HAS zones and none
    // of them this element has thrown the field away.
    if (!ids.length) return true;
    for (const id of ids) {
      let root = null;
      try {
        const st = content.getZoneState(id);
        root = st && typeof st.getContainer === "function" ? st.getContainer() : null;
      } catch { root = null; }
      if (!root) continue;
      if (root === el || (root.contains && root.contains(el)) || (el.contains && el.contains(root))) return true;
    }
    return false;
  },

  /**
   * SCRUB THE FIELD ON THE WAY OUT.
   *
   * `:q` means "hand this field back to the host" - and a field handed back with our buffer's
   * placeholder written into it is not handed back, it is abandoned. A `￼` in the document can only
   * come from a build that wrote it (2026-12-13), it is not something a person types, so `:q` takes it
   * out before letting go.
   *
   * Two cases, and they are not the same:
   *
   *   - the ZONE IS ALIVE: rewrite the document through the host's own `setText`, which is the only
   *     writer that leaves the host consistent. A real @mention becomes a space this way; that is the
   *     cost of a field that was already damaged, and it is stated in the report.
   *   - the ZONE IS GONE (the host disposed the composer): there is no host document to fix and writing
   *     into a discarded tree is exactly what this driver refuses everywhere else. The dead box is left
   *     untouched and the report says so, so nobody believes a repair happened.
   */
  scrub(el) {
    const report = (detail) => {
      try { globalThis.__jsbareviReport?.("lark-scrub", JSON.stringify(detail).slice(0, 300)); } catch { /* ignore */ }
      return detail;
    };
    if (!el) return report({ ok: false, why: "no-element" });
    const zone = modelOn() ? zoneOf(el) : null;
    const live = this.isLive(el);
    let text = null;
    try { text = zone && modelOn() ? readText(el) : dom.getFlatText(el, ATOM_VIEW); } catch { text = null; }
    if (text === null) return report({ ok: false, why: "no-text", live });
    const before = String(text);
    const cleaned = before.split(ATOM_CHAR).join("");
    if (cleaned === before) return report({ ok: true, why: "nothing-to-scrub", live, removed: 0, len: before.length });
    const removed = before.length - cleaned.length;
    if (!zone || !live) {
      // No host document to fix: clean the DEAD BOX itself so the user is not left staring at garbage,
      // and say plainly that this was a DOM write with no host behind it.
      try { el.textContent = cleaned; } catch { return report({ ok: false, why: "dead-write-threw", live, removed }); }
      return report({ ok: false, why: "disposed", live: false, removed, len: cleaned.length });
    }
    try {
      zone.host.setText(cleaned);
      const after = readText(el);
      return report({ ok: after === cleaned, why: after === cleaned ? "scrubbed" : "setText-mismatch", live, removed, len: cleaned.length });
    } catch (err) {
      return report({ ok: false, why: "setText-threw", live, removed, message: String((err && err.message) || err).slice(0, 80) });
    }
  },

  // --- geometry -----------------------------------------------------------
  caretRect: (el, offset) => dom.caretRect(el, bufToDom(el, offset)),
  rangeRects: (el, from, to, opts) => dom.rangeRects(el, bufToDom(el, from), bufToDom(el, to), opts),
};

/**
 * A paragraph break, the way the host makes one: a STRUCTURAL op in the model, then the host's own
 * line refresh.
 *
 * The app's Return handler builds `retain().delete().insertEnter().insertLineMarker(attrs)` and calls
 * `apply(changeset, {type:"doReturnKey"})`. `ContentState.apply` normalizes the changeset against the
 * schema, applies it per zone and then calls `triggerChangeCbk` - the notification the views
 * re-render from - and for a LINE-level change the host also has `_forceRefresh(zoneId, lineIndexes)`,
 * which clones those line states and calls `_refreshCbk({zoneId, lineArr})`.
 *
 * Text edits only need `apply` (that is why `x`, `dw` and typing repaint). A break changes the LINE
 * STRUCTURE, and without the line refresh the content lands and the screen keeps the old lines -
 * measured live: model "aaa\n\nbbb\n\nccc\n" while the document showed "aaa\n\nbbb\nccc".
 * So a break is: model op, then the host's refresh, with no fallback that skips the refresh.
 */
function structuralCandidates(zone) {
  const out = [];
  const wanted = (proto) => !!proto
    && typeof proto.retain === "function"
    && typeof proto.delete === "function"
    && typeof proto.insertEnter === "function";
  try {
    const mc = zone.host.editor && zone.host.editor.modulesContainer;
    if (mc) {
      const keys = typeof mc.keys === "function" ? [...mc.keys()] : Object.keys(mc);
      for (const key of keys) {
        let Ctor = null;
        try { Ctor = typeof mc.get === "function" ? mc.get(key) : mc[key]; } catch { Ctor = null; }
        if (Ctor && wanted(Ctor.prototype)) out.push({ from: "modules:" + String(key).slice(0, 12), Ctor });
      }
    }
  } catch { /* the registry is optional */ }
  try {
    const line = zone.state.getLine(0);
    const delta = line && typeof line._getDelta === "function" ? line._getDelta() : null;
    const Ctor = delta && delta.constructor;
    if (Ctor && wanted(Ctor.prototype)) out.push({ from: "delta-ctor", Ctor });
  } catch { /* optional */ }
  return out;
}

/** The line attributes the host copies onto the new line (`getLineAttributes().toMap()`). */
function lineAttrsAt(zone, hostOffset) {
  try {
    let point = null;
    try { point = zone.state.offsetToPoint(hostOffset); } catch { point = null; }
    const index = point && typeof point.line === "number" ? point.line : 0;
    const line = zone.state.getLine(index);
    if (!line || typeof line.getLineAttributes !== "function") return null;
    const attrs = line.getLineAttributes();
    return attrs && typeof attrs.toMap === "function" ? attrs.toMap() : (attrs || null);
  } catch { return null; }
}

/**
 * Make the host rebuild the lines this write touched.
 *
 * `ContentState.apply` notifies the views, and for most text that is enough. But a line that carries
 * a MARKER (`lmkr`) is re-rendered from its own line state, and a write inside it does not rebuild
 * that state - measured live 2026-12-12 00:51: `dw` deleted "is " in the model while the document
 * kept "this is a test", and every later gesture then saw the two disagree. The host's own call for
 * this is `_forceRefresh(zoneId, lineIndexes)`, so we make it after every model write.
 *
 * Returns true when the call was made. A build without it keeps the old behaviour: text that
 * repaints on its own still works, and a line that needed rebuilding shows up as a disagreement,
 * which the adapter reports instead of papering over.
 */
/**
 * The two line indexes a [from, to) edit touches, in the document BEFORE the write.
 *
 * A line index is a line index in every ruler - the model, the markers and the view all count the
 * same lines - so this needs nothing from the host and cannot go stale. It only has to be read from
 * the PRE-edit text, which is the whole point (see `refreshLines`).
 */
function lineWindow(preText, from, to) {
  const text = String(preText || "");
  const at = (off) => (text.slice(0, Math.max(0, Math.min(off, text.length))).match(/\n/g) || []).length;
  return [at(from), at(to)];
}

function refreshLines(zone, preLines, visibleFrom, visibleTo) {
  try {
    const content = zone.host.getContentState();
    if (typeof content._forceRefresh !== "function") return false;
    // THE WINDOW COMES FROM THE DOCUMENT BEFORE THE WRITE (2026-12-13).
    //
    // This used to re-read the model HERE, i.e. AFTER the change, and map the caller's pre-edit
    // offsets through the post-edit ruler. For a `dd` that is meaningless - the document is shorter,
    // the line indexes have moved, and with markers the mapping is off by one per line - so the
    // refresh rebuilt the wrong lines and the view kept the deleted line while the model dropped it.
    // That is the live 01:08:52 `edit-reverted`: model "aaa\n*ccc\n", view still "aaa\nbbb\nccc".
    //
    // The caller already knows the two line indexes it touched, from the SAME table it used to build
    // the range. Only the CLAMP has to come from the document as it is now.
    let current = null;
    try { current = content.getZoneState(zone.zoneId); } catch { current = null; }
    const stateNow = current || zone.state;
    let first = preLines ? preLines[0] : 0;
    let last = preLines ? preLines[1] : 0;
    if (!preLines) {
      const raw0 = modelTextOf(zone) || "";
      const t0 = markerTable(zone, raw0);
      const lineOf = (offset) => {
        try {
          const point = stateNow.offsetToPoint(offset);
          return point && typeof point.line === "number" ? point.line : 0;
        } catch { return 0; }
      };
      first = lineOf(Math.min(visibleFrom, visibleTo));
      last = lineOf(Math.max(visibleFrom, visibleTo));
    }
    if (first > last) { const t = first; first = last; last = t; }
    // IN RANGE ONLY: `_forceRefresh` does `zone.getLine(r).clone()` with no null check, so an index
    // past the last line throws mid-loop and abandons the rest of the refresh.
    let max = 0;
    try { max = Math.max(0, stateNow.length() - 1); } catch { max = last + 1; }
    const want = [];
    for (let i = Math.max(0, first - 1); i <= Math.min(max, last + 1); i++) want.push(i);
    // THE SELF-CHECK, per write. `_forceRefresh` re-keys each line and remounts it, so a successful
    // refresh is observable twice: the key changed, and the line's node now carries the line's own
    // text. Reporting both turns "did the view take the model?" into a field instead of an opinion.
    // BEFORE, read from the zone the host is about to splice (a stale reference reports nothing).
    const keyOf = (state, i) => {
      try { const l = state && state.getLine(i); return l && typeof l.getKey === "function" ? l.getKey() : null; } catch { return null; }
    };
    const keysBefore = want.map((i) => keyOf(stateNow, i));
    content._forceRefresh(zone.zoneId, want);
    // AFTER, from the CONTENT STATE's zone: `_forceRefresh` splices clones in there, so the object we
    // held before is not the one that changed (that is why the first self-check read 0 everywhere).
    let stateAfter = null;
    try { stateAfter = content.getZoneState(zone.zoneId); } catch { stateAfter = null; }
    let keysChanged = 0;
    let agree = false;
    try {
      for (let i = 0; i < want.length; i++) {
        if (keyOf(stateAfter, want[i]) !== keysBefore[i]) keysChanged++;
      }
      // Agreement is judged by the caller's next read (and by the adapter's verify-after-write); the
      // one thing only this call can tell us is whether the host re-keyed the lines we touched.
      agree = keysChanged > 0;
    } catch { /* the self-check must never break a write */ }
    reportRefresh({ zone: String(zone.zoneId).slice(0, 8), lines: want, keysChanged, agree });
    return true;
  } catch { return false; }
}

/**
 * Apply one structural break, then make the host rebuild the lines it touched.
 *
 * `_forceRefresh` is the host's own call for exactly this (`apply` alone notifies, but a line-level
 * change also needs those line states rebuilt). Without it the model and the screen disagree - the
 * failure that made every later gesture refuse. Returns `{ok, via, refreshed}`.
 */
function applyStructuralBreak(zone, hostOffset, hostLen, attrs) {
  const candidates = structuralCandidates(zone);
  for (const cand of candidates) {
    try {
      const cs = new cand.Ctor({ zoneId: zone.zoneId });
      cs.retain(hostOffset);
      if (hostLen) cs.delete(hostLen);
      cs.insertEnter();
      // TWO CELLS, like the host's Return handler: the break op AND the line marker carrying the
      // source line's attributes. A line without `lmkr` is a shape this editor never produces, and
      // its renderer treats marked and unmarked lines differently (`_getLineWrappers`).
      if (typeof cs.insertLineMarker === "function") cs.insertLineMarker(attrs || {});
      const content = zone.host.getContentState();
      // THE HOST'S OWN APPLY TYPE. The app's Return handler is
      //   content.apply(changeset, {type:"doReturnKey"})
      // (read out of the shipped code 2026-12-11, recorded in `structuralCandidates`) and the type is
      // part of the contract, not decoration: it is how the editor knows a line it did not have before
      // is a paragraph break the user asked for, including the trailing line that `o` on the LAST line
      // creates. Without it the content lands and the host later decides the model is inconsistent and
      // throws the composer away (measured 2026-12-13: "o on a single line breaks the whole widget").
      try { content.apply(cs, { type: "doReturnKey" }); } catch { content.apply(cs); }
      let refreshed = false;
      try {
        const point = zone.state.offsetToPoint(hostOffset);
        const line = point && typeof point.line === "number" ? point.line : 0;
        if (typeof content._forceRefresh === "function") {
          content._forceRefresh(zone.zoneId, [Math.max(0, line - 1), line, line + 1]);
          refreshed = true;
        }
      } catch { refreshed = false; }
      return { ok: true, via: cand.from, refreshed };
    } catch { /* try the next route */ }
  }
  return { ok: false, via: null, tried: candidates.map((c) => c.from), refreshed: false };
}

// WHY THERE IS NO STRUCTURAL-BREAK CALL HERE (recorded so nobody rebuilds it hopefully).
//
// The host's own Return handler builds `retain().delete().insertEnter().insertLineMarker(attrs)`. We
// resolved a class that HAS insertEnter - a live delta instance's constructor, since
// `editor.modulesContainer` exposes only `Range` - and it applied the content correctly. It did not
// trigger the repaint: the model gained the line and the screen did not (live, 2026-12-12 00:39).
// A model write that the host does not re-render is worse than a plain edit, because it makes every
// following gesture look like a disagreement.
//
// `insertData("\n")` is structural in this editor (a measured fact: three real line blocks) AND it
// goes through the pipeline that repaints, so that is what a break uses.

/** One beacon per `o`/`O`: what the break became, so the next diagnosis has numbers. */
function reportBreak(detail) {
  try {
    globalThis.__jsbareviReport?.("lark-break", JSON.stringify(detail).slice(0, 400));
  } catch { /* diagnostics must not be able to break a gesture */ }
}

/** One beacon per write: did the host re-key and re-render the lines we touched? */
function reportRefresh(detail) {
  try {
    globalThis.__jsbareviReport?.("lark-refresh", JSON.stringify(detail).slice(0, 400));
  } catch { /* diagnostics must never break a write */ }
}

/** Which line does a model offset fall on, in a table's own terms? */
function hostLineIndex(table, hostOffset) {
  const rows = table.rows || [];
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].hStart <= hostOffset) return i;
  return 0;
}

/** A refused range, with the numbers that explain the refusal. */
function reportRange(detail) {
  try {
    globalThis.__jsbareviReport?.("lark-range", JSON.stringify(detail).slice(0, 400));
  } catch { /* ignore */ }
}

/** Read-only view of the coordinate system, for the payload's probe. */
export function larkModelMap(node) {
  const host = hostEditorOf(node);
  let content = null;
  try { content = host && host.getContentState ? host.getContentState() : null; } catch { content = null; }
  const zoneIds = zoneIdsOf(content);
  const zone = zoneOf(node);
  const ruler = readBoth(node);
  const domText = (() => { try { return dom.getFlatText(node, ATOM_VIEW); } catch { return null; } })();
  // Every zone that could be this field, with its rank and whether its text IS the field's
  // text. This is what the next live run needs: the first two named the wrong zone without
  // ever printing the list.
  let cands = [];
  try {
    cands = zoneCandidates(content, host, node).slice(0, 6).map((c) => {
      let st = null; try { st = content.getZoneState(c.id); } catch { st = null; }
      const raw = st ? modelTextOf({ state: st }) : null;
      const agree = raw !== null && domText !== null ? sameText(raw, domText) : null;
      return String(c.id).slice(0, 6) + "@" + (RANK_NAME[c.rank] || c.rank) + "@" + (agree === null ? "?" : agree ? "yes" : "no");
    });
  } catch { cands = ["-"]; }
  let containerOk = null;
  try {
    const root = zone && zone.state && zone.state.getContainer ? zone.state.getContainer() : null;
    if (root) containerOk = root === node || root.contains(node) || node.contains(root);
  } catch { containerOk = "-"; }
  let lines = [];
  let raw = null;
  let ownDom = null;
  let lineNodes = null;
  let chrome = 0;
  if (zone) {
    raw = modelTextOf(zone);
    ownDom = zoneDomText(zone, node);
    lineNodes = zoneLineNodes(zone);
    chrome = chromeOffset(node, zone);
    try {
      const count = zone.state.length();
      for (let i = 0; i < count && i < 40; i++) {
        const line = zone.state.getLine(i);
        const text = line && typeof line.getModelText === "function" ? line.getModelText() : null;
        // The line's OWN rendered node, when the host links it: this is the field that separates
        // "the model is wrong" from "we were reading the wrong DOM text" in a single run.
        let domText = null;
        try {
          const ln = line && line._node;
          domText = ln ? JSON.stringify(dom.textOfBlock(ln)).slice(0, 40) : null;
        } catch { domText = null; }
        // THE ATOM SHAPE. A mention is not a character the DOM and the model agree on: live
        // 2026-12-12 01:46, the model held "This is a test   test\n" against a document reading
        // "This is a test @Lifu Tang test" - so the model has placeholder CELLS where the view has a
        // name, and every motion or edit across one is arithmetic between two rulers. The line's own
        // leaves are the only place that shape is stated rather than inferred; the first two lines
        // only, because the beacon slices this.
        let leaves = null;
        if (i < 2) {
          try {
            const st = line && typeof line.getState === "function" ? line.getState() : null;
            if (Array.isArray(st)) {
              leaves = st.slice(0, 8).map((lf) => ({
                n: lf && typeof lf.length === "function" ? lf.length() : null,
                t: lf && typeof lf.getModelText === "function" ? JSON.stringify(String(lf.getModelText())).slice(0, 20) : null,
              }));
            }
          } catch { leaves = null; }
        }
        lines.push({
          i,
          text: text === null ? null : JSON.stringify(text).slice(0, 40),
          dom: domText,
          leaves,
          len: line && typeof line.length === "function" ? line.length() : null,
          marker: line && typeof line.hasLineMarker === "function" ? line.hasLineMarker() : null,
          start: typeof zone.state.pointToOffset === "function" && text !== null
            ? zone.state.pointToOffset({ line: i, offset: 0 }) : null,
          end: typeof zone.state.pointToOffset === "function" && text !== null
            ? zone.state.pointToOffset({ line: i, offset: Math.max(0, String(text).length - 1) }) : null,
        });
      }
    } catch { /* a partial map is still a map */ }
  }
  let sel = null;
  try {
    const s = selectionOf(host);
    const r = s && s.getSelection && s.getSelection();
    const p = r && r.toPosition && r.toPosition();
    if (p) sel = { start: p.start, len: p.len, zone: String(p.zoneId || "").slice(0, 8) };
  } catch { /* ignore */ }

  // STRUCTURAL API DISCOVERY, read-only. The host's own Return key is
  //   retain(start).delete(len).insertEnter().insertLineMarker(lineAttributes)
  // (`_handleReturnKey`, messenger.asar) - a structural break PLUS the line's attributes, not a
  // text newline. So the question that decides whether o/O has a proper fix is whether that class
  // is reachable from the page. `editor.modulesContainer` is how the host itself resolves classes
  // (`get(m.i.Range)`), so enumerate it and look for the prototype that carries insertEnter.
  let structural = null;
  try {
    const mc = host && host.editor && host.editor.modulesContainer;
    if (!mc) structural = "no-container";
    else {
      const keys = typeof mc.keys === "function" ? [...mc.keys()] : Object.keys(mc);
      const get = (k) => (typeof mc.get === "function" ? mc.get(k) : mc[k]);
      const hits = [];
      for (const k of keys) {
        let Ctor = null;
        try { Ctor = get(k); } catch { Ctor = null; }
        const proto = Ctor && Ctor.prototype;
        if (!proto) continue;
        const enter = typeof proto.insertEnter === "function";
        const marker = typeof proto.insertLineMarker === "function";
        const range = typeof proto.retain === "function" && typeof proto.delete === "function";
        if (enter || marker) hits.push(String(k).slice(0, 14) + (enter ? "+enter" : "") + (marker ? "+marker" : "") + (range ? "+retain" : ""));
      }
      structural = { keys: keys.length, hits: hits.slice(0, 6) };
    }
  } catch (e) { structural = "threw:" + String((e && e.message) || e).slice(0, 40); }

  let lineAttrs = null;
  try {
    const l0 = zone && zone.state.getLine(0);
    const a = l0 && typeof l0.getLineAttributes === "function" ? l0.getLineAttributes() : null;
    lineAttrs = a && typeof a.toMap === "function" ? Object.keys(a.toMap()).slice(0, 6) : (a ? "no-toMap" : null);
  } catch { lineAttrs = "threw"; }

  return {
    // The fields that answer a question FIRST, because the payload slices this JSON and the last
    // keys are the ones that get cut. The structural discovery is the whole point of the run.
    structural,
    lineAttrs,
    agree: ruler.model,
    markers: ruler.table ? ruler.table.markers : 0,
    nodeLive: nodeLive(node),
    blind: ruler.blind === true,
    zoneId: zone ? String(zone.zoneId).slice(0, 8) : null,
    zoneFrom: zone ? zone.from : null,
    zoneCount: zoneIds.length,
    cands,
    rawLen: raw === null ? null : raw.length,
    raw: raw === null ? null : JSON.stringify(raw).slice(0, 60),
    domLen: domText === null ? null : domText.length,
    dom: domText === null ? null : JSON.stringify(domText).slice(0, 60),
    // The zone's OWN lines, and how much root text precedes them. `own` is what the agreement test
    // uses; `chrome` > 0 means the composer is rendering something above the draft (a quote).
    ownLen: ownDom === null ? null : ownDom.length,
    own: ownDom === null ? null : JSON.stringify(ownDom).slice(0, 60),
    lineNodes: lineNodes === null ? null : lineNodes.length,
    chrome: chrome || null,
    modelVisible: JSON.stringify(ruler.text).slice(0, 60),
    containerOk,
    zones: zoneIds.slice(0, 6).map((id) => String(id).slice(0, 8)),
    lines: lines.slice(0, 3),
    sel,
  };
}
