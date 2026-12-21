// End-to-end test for the CONTENTEDITABLE adapter, in real headless Chrome.
//
// The fixture is a chat composer shaped like the one that forced this adapter: a
// `role="textbox"` contenteditable holding one flat run of text, `<br>`s for
// newlines, and a non-editable mention chip. It also carries the two host behaviours
// that make a rich composer different from a textarea, and both are asserted:
//
//   * the host has its OWN keydown handler (Enter sends) — a key the engine consumes
//     must never reach it;
//   * the host keeps its own model and rebuilds it from the DOM on `input` — an
//     engine edit that did not dispatch `input` would leave the host sending stale
//     text while the screen showed the new text.
//
//   node test/contenteditable-e2e.mjs

import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, evaluate, waitFor, typeKeys, sendKey, sleep } from "./lib/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The semver the status line must print comes from package.json — never a literal here,
// which is how the test itself kept blessing the hard-coded `0.1.0` label.
// Three numbers, three meanings: the engine (version), this bundle's harness (extension), and the
// harness that packages it. The status line shows the harness; :version shows all three.
const { version: VERSION, harnesses = {} } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const HARNESS = "extension";
const HARNESS_VERSION = harnesses.extension || VERSION;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json" };

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>composer fixture</title>
<style>
  body{margin:0;padding:24px;background:#14161a;color:#e6e8eb;font:15px/1.6 system-ui}
  #editor{width:520px;min-height:120px;padding:12px 14px;border-radius:10px;border:1px solid #2b3038;
    background:#0f1115;white-space:pre-wrap;outline:none}
  [data-mention]{color:#7fb4ff;background:#1b2a3d;border-radius:4px;padding:0 3px}
</style></head>
<body>
<div id="editor" role="textbox" aria-multiline="true" aria-label="Compose a message" contenteditable="true">hello world<br>second line <span contenteditable="false" data-mention="file" data-path="a.ts">@a.ts</span> tail</div>
<script type="module">
  window.hostLog = { keys: [], inputs: 0, model: "" };
  const editor = document.getElementById("editor");

  // A host keymap: Enter sends. This is the composer's own handler, and a key the
  // engine consumes must not reach it.
  editor.addEventListener("keydown", (e) => {
    window.hostLog.keys.push(e.key);
    if (e.key === "Enter") { e.preventDefault(); window.hostLog.sent = (window.hostLog.sent || 0) + 1; }
  });

  // A host model rebuilt from the DOM on every input, exactly like the real one.
  const parse = () => {
    let text = "";
    const visit = (n) => {
      if (n.nodeType === 3) { text += n.data; return; }
      if (n.nodeType !== 1) return;
      if (n.hasAttribute("data-mention")) { text += n.textContent; return; }
      if (n.tagName === "BR") { text += "\\n"; return; }
      [...n.childNodes].forEach(visit);
    };
    [...editor.childNodes].forEach((n, i, all) => {
      visit(n);
      if (n.nodeType === 1 && ["DIV", "P"].includes(n.tagName) && i < all.length - 1) text += "\\n";
    });
    return text;
  };
  editor.addEventListener("input", () => {
    window.hostLog.inputs++;
    window.hostLog.model = parse();
  });

  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.attach = attach;
  window.handle = attach(editor, { editorUrl: "" });
  window.hostLog.model = parse();
  window.ready = true;
</script>
</body></html>`;

// ---- hosts with their own document MODEL (Lark's editor-kit) ------------------
//
// editor-kit does not rebuild its model from the DOM; it applies the edits it is told
// about and re-renders from its own string. Two shapes matter, and both broke the
// composer on 2026-11-24 (`C` on "test" ended up holding `cbtest`):
//
//   * it models `deleteContentBackward` literally — ONE character — so a ranged delete
//     we perform in the DOM removes one character in ITS copy;
//   * it renders that copy back over the field afterwards, with no `input` event.
const MODEL_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  const editor = document.getElementById("editor");
  let model = "test";                       // the host's own copy, NOT read from the DOM
  window.hostLog = { model: () => model, rerenders: 0 };
  // The input event, NOT beforeinput: Chromium does not fire beforeinput for an edit
  // made through execCommand, which is how every jsbarevi edit reaches the DOM.
  editor.addEventListener("input", (e) => {
    const it = String(e.inputType || "");
    if (it === "deleteContentBackward") model = model.slice(0, -1);    // one character, literally
    else if (it === "deleteContentForward") model = model.slice(1);
    // A replace is one edit over a selection: the host removes exactly that span and puts
    // the data in its place. With no data it is a pure deletion; the DOM is the record of
    // which span was selected, which is what an editor applies here too.
    else if (it === "insertText") model = e.data ? model + e.data : editor.textContent;
  });
  window.rerender = () => { editor.textContent = model; window.hostLog.rerenders++; };
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

// A host that simply does not believe the edit: it keeps its model and paints it back.
const REVERTING_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  const editor = document.getElementById("editor");
  const model = "test";
  window.hostLog = { reverts: 0 };
  window.reports = [];
  globalThis.__jsbareviReport = (src, detail) => window.reports.push([src, detail]);
  editor.addEventListener("input", () => {
    setTimeout(() => { editor.textContent = model; window.hostLog.reverts++; }, 60);
  });
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

// A host that models one char per delete AND normalizes an emptied block the way Lark does
// (a <br> plus a zero-width span, so the block keeps a caret). That normalization changes
// the text without shortening it — which made a length-based progress test call a finished
// deletion "refused" (2026-11-24, `abcest`).
const NORMALIZING_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  const editor = document.getElementById("editor");
  let model = "test";
  window.hostLog = { model: () => model, paints: 0 };
  window.reports = [];
  globalThis.__jsbareviReport = (src, detail) => window.reports.push([src, detail]);
  const paint = () => {
    editor.innerHTML = model === ""
      ? '<br><span data-zero-space="true">\\u200b</span>'
      : model;
    window.hostLog.paints++;
  };
  editor.addEventListener("input", (e) => {
    const it = String(e.inputType || "");
    if (it === "deleteContentBackward") model = model.slice(0, -1);
    // A replace adopts what the DOM now holds — minus the empty-block placeholder this
    // host paints (a model never contains a zero-width space the viewer cannot see).
    else if (it === "insertText") model = e.data ? model + e.data
      : editor.textContent.replace(/[\u200b]/g, "").replace(/^\\n+$/, "");
    paint();                                  // repaint at once, the way editor-kit does
  });
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

// A composer padded the way Lark pads its lines: U+200B zero-width spaces as caret anchors,
// plus empty blocks. They are not text, and the engine must never count them — every motion
// and change command was off by the padding before it (2026-11-24).
const PADDED_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test<span data-zero-space="true">\u200b</span></div>
<script type="module">
  const editor = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

// A host that forbids edits which delete text (Lark's editor-kit: it re-inserts whatever we
// remove). The adapter must refuse cleanly — no DOM write, no loop — and say why.
const SEALED_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  globalThis.__jsbareviDestructiveEdits = false;
  window.reports = [];
  globalThis.__jsbareviReport = (src, detail) => window.reports.push([src, detail]);
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(document.getElementById("editor"), { editorUrl: "" });
  window.ready = true;
</script>`;

// A host that ignores what we do to the DOM but acts on a key it receives — Lark's
// `editor-kit`, measured 2026-11-24. Declares `destructiveEdits: "keys"`, so the adapter
// must dispatch Backspaces through its own pipeline instead of editing the DOM.
const KEYS_ONLY_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  const editor = document.getElementById("editor");
  let model = "test";
  window.hostLog = { model: () => model, repaints: 0 };
  globalThis.__jsbareviDestructiveEdits = "keys";
  const paint = () => { editor.textContent = model; window.hostLog.repaints++; };
  // It repairs any DOM edit it did not make…
  editor.addEventListener("input", () => { if (editor.textContent !== model) paint(); });
  // …and acts on its own key pipeline.
  editor.addEventListener("keydown", (e) => {
    if (e.key !== "Backspace") return;
    e.preventDefault();
    model = model.slice(0, -1);
    paint();
  }, true);
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

// A Keep-shaped note: a flat contenteditable with two lines. Used for host edits — a native
// Cut, which the browser performs and the engine has to absorb.
const NOTE_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">alpha<br>beta gamma</div>
<script type="module">
  const editor = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  // Select the first line the way a person does (Shift+Home), then let the BROWSER cut it:
  // delete the range and report it as the host's own edit, which is what a real Cut does.
  window.selectFirstLine = () => {
    const r = document.createRange();
    r.setStart(editor.firstChild, 0);
    r.setEnd(editor.firstChild, 5);              // "alpha"
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  };
  // Google Keep's shape, measured in the live app: a native Cut fires the cut event and
  // NOTHING else — no beforeinput, no input — and the host leaves a range behind whose
  // nodes the edit moved, so it keeps painting over the text below.
  // Keep CANCELS the default cut and performs the edit in its own model, so the flag says
  // "the host took this", not "nothing happened" — the adapter must not bail on it.
  editor.addEventListener("cut", (e) => e.preventDefault(), true);
  window.hostCut = () => {
    const sel = getSelection();
    const range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    editor.dispatchEvent(new Event("cut", { bubbles: true, cancelable: true }));
    if (range) range.deleteContents();
    const stale = document.createRange();
    stale.setStart(editor.lastChild, 0);
    stale.setEnd(editor.lastChild, 4);
    sel.removeAllRanges();
    sel.addRange(stale);
  };
  window.ready = true;
</script>`;

// A host that deletes a selection in its OWN model and says nothing: no `beforeinput`, no
// `input`, then it leaves the native range where the edit moved it. Google Keep's shape,
// measured 2026-11-26 — `<delete>` over a selection is the case that reported the stale
// highlight, and `x`/`s` never hit it because they delete through the engine.
const SILENT_DELETE_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true"><div>alpha</div><div>beta gamma</div><div>delta</div></div>
<script type="module">
  const editor = document.getElementById("editor");
  const { getFlatText } = await import("/src/adapters/contenteditable-dom.js");
  window.flat = () => getFlatText(editor);
  window.hostLog = { deletes: 0, inputs: 0, leaveRange: false };
  editor.addEventListener("input", () => { window.hostLog.inputs++; });
  // Silent by construction: the host applies the edit itself and fires nothing.
  editor.addEventListener("keydown", (e) => {
    if (e.key !== "Delete") return;
    const sel = getSelection();
    if (sel.isCollapsed || !sel.rangeCount) return;
    e.preventDefault();
    const range = sel.getRangeAt(0);
    const anchor = range.startContainer, at = range.startOffset;
    range.deleteContents();
    window.hostLog.deletes++;
    if (!window.hostLog.leaveRange) sel.collapse(anchor, Math.min(at, anchor.textContent ? anchor.textContent.length : 0));
  }, true);
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.selectAlpha = () => {
    const r = document.createRange();
    r.setStart(editor.firstChild.firstChild, 0);
    r.setEnd(editor.firstChild.firstChild, 5);   // "alpha"
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  };
  // The selection that leaves the LAST character of the line behind ("alph" of "alpha"):
  // reported 2026-11-30 as "I get all the text back except the last character outside the
  // selection" — an off-by-one at the range boundary, not a block-structure problem.
  window.selectAlphaNoLast = () => {
    const r = document.createRange();
    r.setStart(editor.firstChild.firstChild, 0);
    r.setEnd(editor.firstChild.firstChild, 4);   // "alph"
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  };
  window.ready = true;
</script>`;

// The same silent delete, but this host REFLOWS afterwards: it drops the paragraph it has
// emptied. Google Keep does exactly this on its next render, and it is the difference that
// made the undo join two lines — the adapter's cached base text went stale, so the diff was
// computed against a document that no longer existed and the restored line landed INSIDE the
// next one (measured 2026-11-26; the non-reflowing fixture above never caught it).
const SILENT_REFLOW_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}
#editor p{margin:0}</style>
<div id="editor" contenteditable="true"><p dir="ltr"><span data-ri="0">alpha</span></p><p dir="ltr"><span data-ri="0">beta gamma</span></p><p dir="ltr"><span data-ri="0">delta</span></p></div>
<script type="module">
  const editor = document.getElementById("editor");
  const { getFlatText } = await import("/src/adapters/contenteditable-dom.js");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.flat = () => getFlatText(editor);
  window.hostLog = { deletes: 0, reflows: 0, inputs: 0, leaveRange: false };
  editor.addEventListener("input", () => { window.hostLog.inputs++; });
  editor.addEventListener("keydown", (e) => {
    if (e.key !== "Delete") return;
    const sel = getSelection();
    if (sel.isCollapsed || !sel.rangeCount) return;
    e.preventDefault();
    const range = sel.getRangeAt(0);
    const p = range.startContainer.parentElement.parentElement;
    const at = range.startOffset;
    range.deleteContents();
    p.querySelector("span").innerHTML = "<br>";
    window.hostLog.deletes++;
    if (window.hostLog.leaveRange) { sel.collapse(p.querySelector("span"), 0); return; }
    sel.collapse(p.querySelector("span"), 0);
    // …its next render drops the emptied paragraph and moves the caret up with it
    setTimeout(() => {
      if ((p.innerText || "").trim() === "" && editor.children.length > 1) { p.remove(); window.hostLog.reflows++; }
      const s = getSelection(); const r = document.createRange();
      r.selectNodeContents(editor.children[0]); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
    }, 120);
  }, true);
  window.handle = attach(editor, { editorUrl: "" });
  window.selectAlpha = () => {
    const span = editor.querySelector("p span");
    const r = document.createRange();
    r.setStart(span.firstChild, 0); r.setEnd(span.firstChild, span.firstChild.length);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  };
  window.ready = true;
</script>`;

// A host that hands us the same node twice and later flips contenteditable off (Keep does
// both on every re-render). One adapter per field, and a field that stops being editable
// must not keep projecting ranges into it.
// A BLOCK-shaped host: three <p><span> lines — the shape a rich editor uses, and the only
// shape that can show a paragraph split. The o/O tests live here (a flat `<br>` host cannot
// express the difference).
const BLOCK_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}
#editor p{margin:0}</style>
<div id="editor" contenteditable="true"><p dir="ltr"><span data-ri="0">alpha</span></p><p dir="ltr"><span data-ri="0">beta gamma</span></p><p dir="ltr"><span data-ri="0">delta</span></p></div>
<script type="module">
  const editor = document.getElementById("editor");
  const { getFlatText } = await import("/src/adapters/contenteditable-dom.js");
  window.flat = () => getFlatText(editor);
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.ready = true;
</script>`;

const REATTACH_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:80px;padding:12px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">test</div>
<script type="module">
  const editor = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.editor = editor;
  window.first = attach(editor, { editorUrl: "" });
  window.second = attach(editor, { editorUrl: "" });   // the host re-attaches the same node
  window.ready = true;
</script>`;

// ---- a host-supplied DRIVER (the seam itself) --------------------------------
//
// Every way a host turns a range into a real edit lives behind one object
// (`adapters/contenteditable-driver.js`). Two properties matter here and neither is
// visible from behaviour alone: the adapter must CALL the driver rather than the DOM
// module behind it, and it must BELIEVE the answer — a refused edit is reported, not
// worked around by writing the DOM anyway.
const DRIVER_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div id="editor" contenteditable="true">alpha beta gamma<br>delta</div>
<script type="module">
  const editor = document.getElementById("editor");
  const refuse = location.search.includes("refuse");
  const { attach, domDriver, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.driverLog = [];
  const note = (name) => { window.driverLog.push(name); };
  const driver = {
    ...domDriver,
    name: "fixture",
    read(el) { note("read"); return domDriver.read(el); },
    place(el, at) { note("place"); return domDriver.place(el, at); },
    project(el, from, to) { note("project"); return domDriver.project(el, from, to); },
    insertAtCursor(text) { note("insertAtCursor"); return domDriver.insertAtCursor(text); },
    deleteRange(el, from, to) { note("deleteRange"); return refuse ? false : domDriver.deleteRange(el, from, to); },
    insertWithBreaks(el, at, text) { note("insertWithBreaks"); return domDriver.insertWithBreaks(el, at, text); },
  };
  window.handle = attach(editor, { editorUrl: "", driver });
  window.flat = () => [...editor.childNodes].map((n) =>
    n.nodeType === 3 ? n.data : n.tagName === "BR" ? "\\n" : n.textContent).join("");
  window.ready = true;
</script>`;

// ---- a host that clears its composer WITHOUT an event (2026-12-11) -----------
//
// The framework shape: React (or any controlled model) empties the editor node when the
// message is sent, and fires no `input` at all — while our buffer still holds the message.
// What must never happen next is us writing that buffer back on the strength of a click or a
// focus. The real report: send a message, click out of the window, click back, and the
// previous message reappears in the composer.
const ADOPT_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}
button{margin-top:12px}</style>
<div id="editor" contenteditable="true">alpha beta gamma<br>delta</div>
<button id="other">elsewhere</button>
<script type="module">
  const editor = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  window.handle = attach(editor, { editorUrl: "" });
  window.editor = editor;
  window.flat = () => [...editor.childNodes].map((n) =>
    n.nodeType === 3 ? n.data : n.tagName === "BR" ? "\\n" : n.textContent).join("");
  // No input event, no beforeinput, no timer: exactly what a re-render does.
  window.silentClear = () => { editor.textContent = ""; return window.flat(); };
  window.ready = true;
</script>`;

// ---- a LARK-shaped composer: the host owns its own document model ------------
//
// What the real composer looks like from the page world, measured on 2026-12-11 from the
// shipped containers (there is no DevTools in Lark): a React 18 fibRE hangs off the DOM node
// (`__reactFiber$<random>`), the base-editor component on that fiber stores the editor, and
// it publishes `insertData(text)`, which builds ONE changeset against its own model and
// repaints. This fixture reproduces exactly that shape, so the driver's discovery (fiber
// walk), its edit (host selection + insertData) and its inert default are testable without
// a live Lark.
const LARK_DRIVER_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;white-space:pre-wrap;outline:none}</style>
<div class="lark-chat-composer"><div id="editor" contenteditable="true">alpha beta gamma<br>delta</div></div>
<script type="module">
  window.addEventListener("error", (e) => { window.__err = String((e && e.message) || e); });
  const el = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  const { larkDriver } = await import("/src/adapters/lark-driver.js");
  const query = new URLSearchParams(location.search);
  const withHost = !query.has("nohost");
  window.driverLog = [];

  // The model the host owns. Everything the driver does goes through insertData; if the
  // driver cheats with execCommand, \`model\` stops matching \`flat()\` and the checks notice.
  let model = "alpha beta gamma\\ndelta";
  const flat = () => [...el.childNodes].map((n) =>
    n.nodeType === 3 ? n.data : n.tagName === "BR" ? "\\n" : n.textContent).join("");
  const repaint = (caret) => {
    el.textContent = model;
    try {
      const node = el.firstChild || el;
      const r = document.createRange();
      const at = Math.min(caret, (el.textContent || "").length);
      if (node.nodeType === 3) r.setStart(node, at); else r.setStart(el, 0);
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    } catch { /* the fixture's own caret is best-effort */ }
  };
  const offsetOf = (node, offset) => {
    let acc = 0, w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), n;
    while ((n = w.nextNode())) { if (n === node) return acc + offset; acc += n.data.length; }
    return acc;
  };
  const rangeNow = () => {
    const s = getSelection();
    if (!s.rangeCount) return null;
    const r = s.getRangeAt(0);
    if (!el.contains(r.startContainer)) return null;
    const start = offsetOf(r.startContainer, r.startOffset);
    return { start, len: offsetOf(r.endContainer, r.endOffset) - start };
  };

  // THE HOST'S SELECTION IS ITS OWN, AND IT LAGS. That is the measured behaviour of the real
  // composer (2026-12-11): a projected DOM range does not reach the host's model until its
  // own selectionchange handler runs, so an edit issued immediately after projecting lands on
  // the PREVIOUS caret. This fixture reproduces that on purpose — the model selection is only
  // refreshed by the event — otherwise the test would pass on a host that does not exist.
  let modelSel = { start: 0, len: 0 };
  document.addEventListener("selectionchange", () => {
    const r = rangeNow();
    if (r) modelSel = r;
  });
  window.modelSel = () => modelSel;
  // The falsification witness: project, then edit WITHOUT the sync dispatch. On the real host
  // this is where "a range became a one-character deletion" comes from.
  window.__noSyncEdit = (from, to, text) => {
    const nodes = [], w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    let n; while ((n = w.nextNode())) nodes.push(n);
    const at = (off) => {
      let acc = 0;
      for (const node of nodes) { if (off <= acc + node.data.length) return [node, off - acc]; acc += node.data.length; }
      const last = nodes[nodes.length - 1];
      return last ? [last, last.data.length] : [el, 0];
    };
    const a = at(from), b = at(to), r = document.createRange(), sel = getSelection();
    r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]);
    sel.removeAllRanges(); sel.addRange(r);
    host.insertData(text);            // no selectionchange: the host still holds the old range
    return model;
  };

  const host = {
    // the ONE edit primitive: retain(start).delete(len).insert(text) against the model,
    // applied at whatever range the HOST believes its selection is
    insertData(text) {
      const r = modelSel;
      model = model.slice(0, r.start) + String(text || "") + model.slice(r.start + r.len);
      repaint(r.start + String(text || "").length);
      window.driverLog.push("insertData");
    },
    getText() { return model; },
    setText(t) { model = String(t || ""); repaint(0); },
    getContentState() { return { model }; },
  };
  if (withHost) {
    // React 18's key on a DOM node. The component instance sits on the fiber's stateNode.
    el["__reactFiber$fixture"] = { stateNode: host, return: null };
  }
  // What the beacon serves for this host: the model path is the thing under test.
  globalThis.__larkVimCfg = { driverEdits: !query.has("inert") };
  window.handle = attach(el, { editorUrl: "", driver: larkDriver });
  window.flat = flat;
  window.modelText = () => model;
  window.ready = true;
</script>`;

// ---- a Lark composer with its EMPTY TRAILING BLOCKS -------------------------
//
// Lark keeps one or two empty `.ace-line` blocks at the end of the composer, and `getFlatText`
// joins blocks with a newline - so each empty trailing block used to add a phantom newline the
// host's own document does not have. Measured 2026-12-11: `getFlatText` 22 characters, the host
// 20, and the engine adopted 22, so its cursor could sit on a line that does not exist. That is
// why Escape looked like it moved the caret two characters too far left.
const LARK_TRAIL_HOST = `<!doctype html>
<meta charset="utf-8">
<div id="editor" contenteditable="true"><div class="ace-line">aaaaaa</div><div class="ace-line">bbbbbb</div><div class="ace-line">cccccc</div><div class="ace-line"><br></div><div class="ace-line"><br></div></div>
<script type="module">
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  const { larkDriver } = await import("/src/adapters/lark-driver.js");
  const el = document.getElementById("editor");
  window.handle = attach(el, { editorUrl: "", driver: larkDriver });
  window.editor = el;
  window.ready = true;
</script>`;

// ---- a Lark composer whose HOST OWNS A REAL DOCUMENT MODEL ------------------
//
// The fixture above models the write path as a flat string, which is enough to prove that the
// driver goes through `insertData` — but not enough to exercise a driver that addresses the
// model directly. This one implements the shape read out of the shipped chunk
// (`messenger.asar` → `common/a8789d1380.js`), because that shape is the whole reason the
// driver exists:
//
//   contentState.getZoneState(zoneId) -> zone
//   zone.getModelText() | length() (line count) | getLine(i)
//   line.getModelText() | length() | hasLineMarker()
//   zone.pointToOffset({line, offset})  /  zone.offsetToPoint(flat)
//   selection.getSelection() -> range.start/end + toPosition() -> {zoneId, start, len}
//   selection.setSelection({start, len, zoneId}) -> the host's own flat -> point conversion,
//       then `fixRangePoint`'s clamp (offset capped at getModelText().length - 1)
//   insertData(text) -> ONE changeset at that selection
//
// Two shapes are served, because the clamp makes them behave differently and only measurement
// can say which one the real composer uses:
//   /larkmodel           every line carries its terminator (the measured shape: 11-character
//                        three-line document, host position 11 = last line offset 3)
//   /larkmodel?noEol     the last line has no terminator, so "one past the end" is not a legal
//                        model position and the driver must refuse rather than shorten a range
const LARK_MODEL_HOST = `<!doctype html>
<meta charset="utf-8">
<style>#editor{width:520px;min-height:100px;padding:12px 14px;outline:none}
#editor .ace-line{min-height:1.4em}</style>
<div class="lark-chat-composer"><div id="editor" contenteditable="true"></div></div>
<script type="module">
  const el = document.getElementById("editor");
  const { attach, initVimCore } = await import("/src/entry.js");
  await initVimCore();
  const { larkDriver, larkModelMap } = await import("/src/adapters/lark-driver.js");
  const q = new URLSearchParams(location.search);
  const eolLast = !q.has("noEol");
  // A MARKED line: the model carries the marker character, the DOM renders a glyph. That is the
  // shape that refused every edit for one evening (marker: true, model 23 chars vs field 21).
  //
  // WHICH lines are marked is a Set, not "line 0", because the host COPIES the source line's
  // marker onto the line a break creates — measured live 2026-12-12 01:36, where 'markers' grew
  // 10 → 11 across one 'o'. A fixture that could only ever mark line 0 could not express the
  // thing the break verdict actually checks.
  const markerOn = q.has("marker");
  const marked = new Set(markerOn ? [0] : []);
  const isMarker = (i) => marked.has(i);
  // THE SHAPE THAT BROKE 'o' (live 2026-12-12 15:34): the composer's FIRST line has no marker, and
  // every line a break creates has one. 'lineAttrs' is non-empty for any line (the host's Return
  // hands 'getLineAttributes().toMap()' to 'insertLineMarker', which CREATES the new line's marker),
  // so a break at the END of line 0 produces 'newMarked:true, wantMarked:false' - a correct edit
  // that the old verdict read as a mismatch and restored.
  const lmkrNew = q.has("lmkrnew");
  // A HOST THAT ACCEPTS THE EDIT AND DOES NOT REPAINT IT - the live poison (2026-12-12 01:59:24): a
  // 'dd' emptied the MODEL while the document kept the text, and from then on every command
  // refused. One repaint is refused, then the host behaves normally again, so a test can prove both
  // that the write is dropped AND that the field is left usable.
  const splitWrite = q.has("splitwrite");
  let freezeRepaints = 0;
  // AN @MENTION IN THE DRAFT. The host renders a name and keeps ONE cell for it: live 2026-12-12
  // 00:33, the view read 'test @Lifu Tang test ' while the model read 'test   test ' - one cell for
  // ten characters. Every offset after a mention is shifted by one per atom, which is why the rulers
  // disagreed and EVERY edit in the field was refused, dd included.
  const atomMode = q.has("atom");
  const ATOM_LINE = "test   test ";
  // THE EMPTY-STATE HINT. editor-kit paints a hint into an empty composer and marks it on the
  // container with 'data-placeholder', removing the attribute as soon as the editor is not empty
  // ('_setPlaceholder' / 'togglePlaceHolder', common/529c108be6.js). Read literally it becomes a
  // draft the user never typed: live 2026-12-13, the model held ONE newline and the field held 17
  // characters of hint.
  const placeholderHint = q.has("placeholder") ? "24小时内回应，哪怕先发个“收到”" : null;
  // A HOST THAT LEAVES ITS REPLACED RENDER IN THE DOM. The root then holds the whole document twice,
  // reading it returns two copies, and every o/O refused with no-agreement (live 2026-12-13 02:44).
  const doubled = q.has("doubled");
  // AN EMPTY COMPOSER PADDED WITH A NON-EDITABLE WRAPPER around a real <br>: the shape Lark renders
  // when the field is empty. It must NOT read as one indivisible character (live 2026-12-13: after
  // 'dG' the document read as a single U+FFFC and every later edit refused).
  const padWhenEmpty = q.has("padempty");
  // A host that answers one newline with TWO, i.e. a different document than the one asked for.
  // That is the measured o/O failure (ourLines 7 vs hostLines 6) and the reason the gesture needs
  // a verdict on the MODEL, not on the screen.
  const noisy = q.has("noisy");
  // A host that answers insertEnter() by also inserting a literal marker character. Measured live
  // 2026-12-12 00:31 ("aaa / *bbb / * / *ccc"). It must be caught by the raw verdict and repaired,
  // never accepted because the visible text looked right.
  const leak = q.has("leak");
  // A build that exposes no class with insertEnter: the gesture must refuse, not be faked.
  const noapi = q.has("noapi");
  // A host whose input is DEBOUNCED: the DOM shows what the user typed and the model has not heard
  // it yet, until inputModel._flushInput() runs. That window is when a command is pressed "too
  // soon", and it is where o/O refused live on 2026-12-12 01:49.
  const lag = q.has("lag");
  // The stale-zone fixture (zone-c) exists to prove ranking; it must not be present when a test is
  // about the debounce window, or the fallback read picks it and the test measures the wrong thing.
  const clean = q.has("clean");
  // A composer that renders MORE than the draft: Lark's reply composer puts the quoted message
  // inside the same editor root, above the lines, and the host filters it out of 'zone.getNode()'
  // with an attribute of its own. 'getFlatText(el)' counts it, which is how every o/O gesture in a
  // reply refused with 'no-agreement' (live 2026-12-12 02:00 → 11:26: dom = quote + model, four
  // times, to the character).
  const quoteText = q.get("quote");
  // A build without 'zone.getNode()': the driver must fall back to the root's flat text.
  const noNode = q.has("nonode");
  const zoneId = "zone-a";
  window.driverLog = [];

  // ---- the host's document: lines, each carrying its own terminator ----------
  let lines = atomMode ? [ATOM_LINE, "second"] : ["alpha beta gamma", "delta"];
  const term = (i) => i < lines.length - 1 || eolLast;
  const lineLen = (i) => lines[i].length + (term(i) ? 1 : 0) + (isMarker(i) ? 1 : 0);
  const modelText = () => lines.map((t, i) => (isMarker(i) ? "*" : "") + t + (term(i) ? "\\n" : "")).join("");
  const starts = () => { const out = []; let acc = 0; for (let i = 0; i < lines.length; i++) { out.push(acc); acc += lineLen(i); } return out; };
  const lineObj = (i) => ({
    getModelText: () => (isMarker(i) ? "*" : "") + lines[i] + (term(i) ? "\\n" : ""),
    length: () => lineLen(i),
    hasLineMarker: () => isMarker(i),
    // The host copies these onto the line a break creates (getLineAttributes().toMap()).
    getLineAttributes: () => ({ toMap: () => (isMarker(i) || lmkrNew ? { lmkr: 1 } : {}) }),
    // The host's own accessor: content with the line marker already removed.
    getText: () => lines[i] + (term(i) ? "\\n" : ""),
    _getDelta: noapi ? undefined : () => ({ constructor: FixtureChangeset }),
  });

  // offsetToPoint / pointToOffset, as shipped: a flat position that lands on a line's end
  // belongs to the NEXT line at offset 0, and the absolute end lands on the last line.
  const offsetToPoint = (flat) => {
    if (flat === null || flat < 0) return { zoneId, line: 0, offset: 0 };
    const st = starts();
    for (let i = 0; i < lines.length; i++) {
      const end = st[i] + lineLen(i);
      if (flat <= end) {
        if (flat === end && i < lines.length - 1) return { zoneId, line: i + 1, offset: 0 };
        return { zoneId, line: i, offset: flat - st[i] };
      }
    }
    return { zoneId, line: lines.length - 1, offset: lineLen(lines.length - 1) };
  };
  const pointToOffset = (p) => {
    if (!p || p.line < 0 || p.line >= lines.length) return null;
    return starts()[p.line] + p.offset;
  };
  // fixRangePoint, as shipped: line clamped into range, offset capped at len - 1, and 0 stays
  // 0 on a line with no marker. This is the clamp that can shorten a range by one.
  const fixPoint = (p) => {
    const last = lines.length - 1;
    let line = Math.max(0, p.line);
    let offset = p.offset;
    if (line > last) { line = last; offset = lineObj(last).getModelText().length - 1; }
    offset = Math.min(lineObj(line).getModelText().length - 1, offset);
    offset = Math.max(0, offset);
    if (offset <= 0) offset = isMarker(line) ? 1 : 0;   // "column 0" is offset 1 on a marker line
    return { zoneId, line, offset };
  };

  const zone = {
    getModelText: modelText, length: () => lines.length, getLine: lineObj, pointToOffset, offsetToPoint, getContainer: () => liveRoot,
    // THE HOST'S OWN LINE LIST, as editor-kit ships it: 'zone.getNode()' is 'this._node.childNodes'
    // filtered to the children the host considers lines (it drops the ones carrying its own
    // non-line attribute). 'nonode' models a build without it, which must fall back to the root's
    // flat text exactly as before.
    getNode: noNode ? undefined : () => Array.from(liveRoot.childNodes)
      .filter((n) => n.nodeType === 1 && !n.hasAttribute("data-nonline")),
  };

  // A SECOND zone, rendered somewhere else (a quoted/reply area, in the real composer). The
  // selection can be sitting in it while the user types in this field — which is how every edit
  // refused on the first live run. The driver must pick the zone this FIELD is rendered from.
  const otherEl = document.createElement("div");
  const zoneB = {
    getModelText: () => "zzz\\n",
    length: () => 1,
    getLine: () => ({ getModelText: () => "zzz\\n", length: () => 4, hasLineMarker: () => false }),
    pointToOffset: (p) => p.offset,
    offsetToPoint: (n) => ({ zoneId: "zone-b", line: 0, offset: n }),
    getContainer: () => otherEl,
  };
  // THE LIVE FAILURE, reproduced: a STALE zone that still renders into this very composer but
  // holds a previous draft. It is inserted before the real zone on purpose, because "first zone
  // whose container matches" is exactly the rule that refused every edit on 2026-12-11 22:53.
  const staleText = "This is a test\\n";
  const zoneC = {
    getModelText: () => staleText,
    length: () => 1,
    getLine: () => ({ getModelText: () => staleText, length: () => staleText.length, hasLineMarker: () => false }),
    pointToOffset: (p) => p.offset,
    offsetToPoint: (n) => ({ zoneId: "zone-c", line: 0, offset: n }),
    getContainer: () => el,
  };

  // ---- the selection: the host's own, not the DOM's ------------------------
  let sel = { start: { zoneId, line: 0, offset: 0 }, end: { zoneId, line: 0, offset: 0 } };
  const selection = {
    getSelection() {
      const r = sel;
      return {
        start: r.start, end: r.end,
        toPosition() {
          const a = pointToOffset(r.start), b = pointToOffset(r.end);
          return { zoneId, start: a, len: Math.max(0, b - a) };
        },
        isCollapsed() { return this.toPosition().len === 0; },
      };
    },
    // The host converts the FLAT range itself, then clamps both ends. Nothing is projected
    // onto the DOM: that translation is what landed every cross-line endpoint one early.
    setSelection(input, force) {
      const a = offsetToPoint(input.start);
      const b = offsetToPoint(input.start + input.len);
      sel = { start: fixPoint(a), end: fixPoint(b) };
      if (force) paint();
      return true;
    },
    updateBrowserSelection() { paint(); },
  };

  // ---- apply one changeset, then repaint (including the empty tail blocks) --
  //
  // liveRoot is the node the host is CURRENTLY rendering. Lark may drop a tree it considers
  // inconsistent and build a new one (see window.detachNode); the model does not move with it, and
  // nothing may be written into the discarded tree.
  let liveRoot = el;
  const paint = (force) => {
    // The host applied a change and did not repaint it: the model and the view now describe two
    // different documents. 'force' is the host's own setText, which does repaint.
    if (!force && freezeRepaints > 0) { freezeRepaints--; return; }
    liveRoot.textContent = "";
    // The host announces its hint on the container, and only while it is empty.
    const emptyDoc = lines.length === 1 && lines[0] === "";
    if (placeholderHint) {
      if (emptyDoc) liveRoot.setAttribute("data-placeholder", placeholderHint);
      else liveRoot.removeAttribute("data-placeholder");
    }
    if (quoteText) {
      // The host's own "this is not a line" marker: 'zone.getNode()' filters on it.
      const quote = document.createElement("div");
      quote.className = "msg-quote";
      quote.setAttribute("data-nonline", "1");
      quote.textContent = quoteText;
      liveRoot.appendChild(quote);
    }
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i];
      const d = document.createElement("div");
      d.className = "ace-line";
      if (atomMode && i === 0 && lines[0] === ATOM_LINE) {
        d.appendChild(document.createTextNode("test "));
        const chip = document.createElement("span");
        chip.className = "editor-kit-mention";
        chip.setAttribute("data-meta-block-props", "mentionBlock");
        chip.setAttribute("contenteditable", "false");
        chip.textContent = "@Lifu Tang";
        d.appendChild(chip);
        d.appendChild(document.createTextNode(" test "));
      } else if (t === "" && padWhenEmpty && i === 0) {
        const pad = document.createElement("span");
        pad.setAttribute("contenteditable", "false");
        pad.appendChild(document.createElement("br"));
        d.appendChild(pad);
      } else if (t === "" && placeholderHint && emptyDoc && i === 0) d.textContent = placeholderHint;
      else if (t === "") d.appendChild(document.createElement("br")); else d.textContent = t;
      liveRoot.appendChild(d);
    }
    // ...and the stale render the host forgot to remove, above the live one.
    if (doubled) {
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i];
        const d = document.createElement("div");
        d.className = "ace-line";
        if (t === "") d.appendChild(document.createElement("br")); else d.textContent = t;
        liveRoot.appendChild(d);
      }
    }
    // Lark keeps one or two EMPTY trailing blocks; they are layout, not document.
    for (let i = 0; i < 2; i++) {
      const d = document.createElement("div");
      d.className = "ace-line";
      d.appendChild(document.createElement("br"));
      liveRoot.appendChild(d);
    }
    try {
      const caret = pointToOffset(sel.start);
      const block = liveRoot.children[sel.start.line];
      const node = block && block.firstChild && block.firstChild.nodeType === 3 ? block.firstChild : null;
      const r = document.createRange();
      const markerOff = isMarker(sel.start.line) ? 1 : 0;
      if (node) r.setStart(node, Math.min(Math.max(0, sel.start.offset - markerOff), node.data.length)); else r.setStart(block || liveRoot, 0);
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    } catch (e) { /* best effort, the model is the truth */ }
  };

  const apply = (start, del, insert) => {
    const flat = modelText();
    const next = flat.slice(0, start) + String(insert || "") + flat.slice(start + del);
    lines = next.split("\\n");
    if (next.endsWith("\\n")) lines.pop();
    if (!lines.length) lines = [""];
    // The marker is not content: the model carries it, the document does not. Strip it by MARKED
    // LINE, not just line 0 - the host marks every line a break creates (live 2026-12-12 15:34), and
    // a stale marker set across setLines put a literal "*" into the document ("**bbb").
    lines = lines.map((t, i) => (isMarker(i) && t.startsWith("*") ? t.slice(1) : t));
    const p = fixPoint(offsetToPoint(Math.min(start + String(insert || "").length, modelText().length)));
    sel = { start: p, end: p };
    paint();
  };

  // THE HOST'S OWN BREAK PRIMITIVE. The app builds a paragraph break as
  //   retain(start).delete(len).insertEnter().insertLineMarker(lineAttributes)
  // and applies it to the content state. This is that class, reachable through the same registry
  // the host resolves Range from, so the driver's structural path is exercised for real.
  let lineMarkerApplied = null;
  class FixtureChangeset {
    constructor(input) { this.__ops = []; this.zoneId = input && input.zoneId; }
    retain(n) { this.__ops.push({ t: "retain", n }); return this; }
    delete(n) { this.__ops.push({ t: "delete", n }); return this; }
    insert(str) { this.__ops.push({ t: "insert", s: String(str) }); return this; }
    insertEnter() {
      this.__ops.push({ t: "enter" });
      if (noisy) this.__ops.push({ t: "enter" });
      if (leak) this.__ops.push({ t: "insert", s: "*" });
      return this;
    }
    insertLineMarker(attrs) { this.__ops.push({ t: "marker", a: attrs }); return this; }
  }

  // A HOST THAT DISPOSES THE COMPOSER: the element stays in the page, the zone is gone. That is what
  // Lark does to the widget it replaces, and 'isConnected' cannot see it (live 2026-12-13, ggdG).
  let zoneDisposed = false;
  window.disposeZone = () => { zoneDisposed = true; };
  const contentState = {
    content: new Map(clean ? [[zoneId, zone]] : [["zone-c", zoneC], [zoneId, zone], ["zone-b", zoneB]]),
    getZoneState: (id) => (zoneDisposed ? null : (id === zoneId ? zone : (!clean && id === "zone-b" ? zoneB : (!clean && id === "zone-c" ? zoneC : null)))),
    // Apply a changeset in op order. A break is "enter"; the marker op records the attributes the
    // host copies onto the new line, which is the half a text newline can never carry.
    apply(cs, opts) {
      if (opts && opts.type) window.driverLog.push("apply-type:" + opts.type);
      let at = 0;
      for (const op of (cs && cs.__ops) || []) {
        if (op.t === "retain") { at += op.n; continue; }
        if (op.t === "delete") { apply(at, op.n, ""); continue; }
        if (op.t === "insert") { apply(at, 0, op.s); at += op.s.length; continue; }
        if (op.t === "enter") {
          // A break SPLITS the line it is in: every marker below it moves down one line.
          const split = offsetToPoint(at);
          if (split) for (const i of [...marked]) { if (i > split.line) { marked.delete(i); marked.add(i + 1); } }
          apply(at, 0, "\\n");
          at += 1;
          continue;
        }
        if (op.t === "marker") {
          const keys = op.a && Object.keys(op.a);
          lineMarkerApplied = keys;
          // ...and the host copies the source line's marker onto the new line - only when the
          // source line HAD one (an empty attribute set means "plain line"). This is the half a
          // text newline can never carry, and the break verdict checks it.
          if (keys && keys.length) {
            const created = offsetToPoint(at);
            if (created) marked.add(created.line);
          }
        }
      }
      window.driverLog.push("changeset");
    },
    // The host's own "rebuild these lines and tell the views" call. Without it a structural change
    // lands in the model and the screen keeps the old lines (measured live 2026-12-12 00:39).
    _forceRefresh(zone, lineIndexes) {
      window.refreshed = { zone, lines: lineIndexes };
      window.driverLog.push("refresh");
    },
  };
  const host = {
    // The registry the host resolves classes through (it uses it for Range), so the structural
    // path can reach the same class the host itself would use for a paragraph break.
    editor: { selection, modulesContainer: noapi ? new Map() : new Map([["Changeset", FixtureChangeset]]) },
    insertData(text) {
      const p = selection.getSelection().toPosition();
      const body = noisy && String(text) === "\\n" ? "\\n\\n" : (text === undefined ? "" : String(text));
      apply(p.start, p.len, body);
      window.driverLog.push("insertData");
    },
    getContentState: () => contentState,
    getText: () => modelText(),
    setText(t) {
      const s = String(t || "");
      lines = s.split("\\n");
      if (s.endsWith("\\n")) lines.pop();
      if (!lines.length) lines = [""];
      sel = { start: { zoneId, line: 0, offset: 0 }, end: { zoneId, line: 0, offset: 0 } };
      paint(true);
    },
  };
  if (lag) {
    // The host's debounce queue: keystrokes sit here until inputModel._flushInput runs (the host
    // flushes on apply, on a timeout, or on composition end).
    host.editor.inputModel = {
      _flushInput: () => { if (window.__typed) { lines = window.__typed; window.__typed = null; } },
    };
  }
  el["__reactFiber$fixture"] = { stateNode: host, return: null };

  // The DOM -> model direction the host really has, used only by the last-resort path: the
  // selection is pulled in on the selectionchange event, so a projection is invisible until
  // that event fires.
  const flatFromDom = () => {
    const s = getSelection();
    if (!s.rangeCount) return null;
    const r = s.getRangeAt(0);
    const blockOf = (n) => { while (n && n.parentNode !== liveRoot) n = n.parentNode; return n; };
    const at = (n, off) => {
      const b = blockOf(n);
      if (!b) return null;
      const idx = Array.prototype.indexOf.call(liveRoot.children, b);
      if (idx < 0 || idx >= lines.length) return null;
      const pre = lines.slice(0, idx).join("\\n").length + (idx ? 1 : 0);
      return pre + Math.min(off, lines[idx].length);
    };
    const a = at(r.startContainer, r.startOffset), b = at(r.endContainer, r.endOffset);
    return a === null || b === null ? null : { start: a, end: b };
  };
  // The visible offset of a DOM position, then translated into MODEL space (a marked line is one
  // character longer there). Without the translation the fixture's own DOM->model direction
  // corrupts a marked document, which is the same mistake the driver made live at 23:15.
  const toHost = (v) => {
    let acc = 0, host = 0;
    for (let i = 0; i < lines.length; i++) {
      const visLen = lines[i].length + (term(i) ? 1 : 0);
      if (v < acc + visLen || i === lines.length - 1) return host + Math.min(Math.max(0, v - acc), lineLen(i));
      acc += visLen;
      host += lineLen(i);
    }
    return host;
  };
  document.addEventListener("selectionchange", () => {
    const f = flatFromDom();
    if (!f) return;
    sel = { start: fixPoint(offsetToPoint(toHost(f.start))), end: fixPoint(offsetToPoint(toHost(f.end))) };
  });

  globalThis.__larkVimCfg = { driverEdits: !q.has("inert") };
  // The beacon sink, so a test can assert what the driver REPORTED, not only what it did.
  window.reports = [];
  globalThis.__jsbareviReport = (src, detail) => { window.reports.push(src + "|" + String(detail).slice(0, 240)); };
  paint();                                  // the fixture starts with a document, like a real one
  window.handle = attach(el, { editorUrl: "", driver: larkDriver, policy: { onHostRevert: "drop", lineOpenFallback: "refuse" } });
  window.editor = el;
  window.driver = larkDriver;
  window.setLines = (arr) => { marked.clear(); if (markerOn) marked.add(0); freezeRepaints = splitWrite ? 1 : 0; host.setText(arr.join("\\n")); };
  window.modelText = () => modelText();
  window.readDriver = () => larkDriver.read(el);
  window.map = () => larkModelMap(el);
  window.pos = () => { try { return selection.getSelection().toPosition(); } catch (e) { return null; } };
  // The stale-model witness: the model moves, the DOM does not. Measured on the real composer
  // after opening a chat, where the model can still hold the previous draft.
  window.makeStale = () => { lines = ["stale draft"]; };
  // LARK DROPS THE RENDERED TREE AND BUILDS A NEW ONE. The model does not move; the node the
  // adapter was attached to does. Everything after this must go through the model and nothing may
  // be written into the discarded tree.
  window.detachNode = () => {
    const parent = el.parentNode;
    el.remove();
    const fresh = document.createElement("div");
    fresh.id = "editor-live";
    fresh.setAttribute("contenteditable", "true");
    if (parent) parent.appendChild(fresh);
    liveRoot = fresh;
    paint();
  };
  window.deadText = () => el.textContent;
  // Type-ahead: the DOM takes the text, the MODEL does not, exactly like the host's debounce window.
  window.typeAhead = (arr) => {
    const before = lines.slice();
    lines = arr.slice();
    paint();
    lines = before;
    window.__typed = arr.slice();
  };
  window.lineMarkerApplied = () => lineMarkerApplied;
  // Put the HOST's selection in the other zone, as a composer with a quoted/reply area can.
  window.selectOtherZone = () => {
    sel = { start: { zoneId: "zone-b", line: 0, offset: 0 }, end: { zoneId: "zone-b", line: 0, offset: 0 } };
  };
  window.ready = true;
</script>`;

function serve() {
  const server = createServer((req, res) => {
    const url = decodeURIComponent((req.url || "/").split("?")[0]);
    if (["/", "/ce", "/model", "/reverting", "/normalizing", "/padded", "/sealed", "/keysonly", "/note", "/silent", "/silent-reflow", "/blocks", "/reattach", "/driver", "/larkdriver", "/larktrail", "/larkmodel", "/adopt"].includes(url)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(url === "/model" ? MODEL_HOST : url === "/reverting" ? REVERTING_HOST
        : url === "/normalizing" ? NORMALIZING_HOST
        : url === "/padded" ? PADDED_HOST
        : url === "/sealed" ? SEALED_HOST
        : url === "/keysonly" ? KEYS_ONLY_HOST
        : url === "/note" ? NOTE_HOST
        : url === "/silent" ? SILENT_DELETE_HOST
        : url === "/silent-reflow" ? SILENT_REFLOW_HOST
        : url === "/blocks" ? BLOCK_HOST
        : url === "/reattach" ? REATTACH_HOST
        : url === "/driver" ? DRIVER_HOST
        : url === "/larkdriver" ? LARK_DRIVER_HOST
        : url === "/larktrail" ? LARK_TRAIL_HOST
        : url === "/larkmodel" ? LARK_MODEL_HOST
        : url === "/adopt" ? ADOPT_HOST : PAGE);
      return;
    }
    const file = path.join(ROOT, url);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("nope");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "text/javascript" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function main() {
  const server = await serve();
  const port = server.address().port;
  const chromePort = 9550 + Math.floor(Math.random() * 100);
  const { child } = await launchChrome({ port: chromePort });
  let page;
  try {
    page = await openPage(chromePort, `http://127.0.0.1:${port}/ce`);
    await waitFor(page, "!!window.ready", 10000);

    const text = () => evaluate(page, "window.handle.engine.hostText");
    const cursor = () => evaluate(page, "window.handle.engine.cursor");
    const domText = () => evaluate(page, "document.getElementById('editor').innerText");
    const host = () => evaluate(page, "JSON.parse(JSON.stringify(window.hostLog))");
    const focus = () => evaluate(page, "document.getElementById('editor').focus()");

    await focus();
    await sleep(150);

    // The flat model is Input Vim's: text, "\n" for <br> and block joins, and a
    // mention chip contributing its own text (offsets inside it stay inside it).
    check("flat text matches the host's own model", await text(), "hello world\nsecond line @a.ts tail");
    check("caret starts on the first character", await cursor(), 0);

    // ---- motions ----------------------------------------------------------
    await typeKeys(page, "j");
    check("j moves to the second line", await cursor(), 12);
    await typeKeys(page, "w");
    check("w moves a word", await cursor(), 19);
    await typeKeys(page, "w");
    check("w lands on the mention", await cursor(), 24);
    await typeKeys(page, "w");
    // The buffer holds the mention's TEXT (Input Vim's model), so `w` steps into it
    // like text — "@" is punctuation, so the next word starts at "a". The ELEMENT is
    // still unbreakable, which the delete below proves.
    check("w steps into the mention's text", await cursor(), 25);

    // ---- operators over a rich document ----------------------------------
    await typeKeys(page, "0dd");
    check("dd removes the line from the buffer", await text(), "hello world");
    check("and from the DOM", (await domText()).trim(), "hello world");
    await typeKeys(page, "u");
    check("u restores the line", await text(), "hello world\nsecond line @a.ts tail");
    check("u restores the mention ELEMENT, not its text", await evaluate(page, "document.querySelectorAll('[data-mention]').length"), 1);

    // ---- deleting an unbreakable element ---------------------------------
    await typeKeys(page, "j0ww");
    check("cursor is on the mention", await cursor(), 24);
    await typeKeys(page, "x");
    check("x removes the whole element", await evaluate(page, "document.querySelectorAll('[data-mention]').length"), 0);
    check("and the buffer adopts what the host really did", await text(), "hello world\nsecond line  tail");
    await typeKeys(page, "u");
    check("undo brings the mention back", await evaluate(page, "document.querySelectorAll('[data-mention]').length"), 1);
    check("with its text", await text(), "hello world\nsecond line @a.ts tail");

    // ---- insert mode belongs to the host --------------------------------
    // gg0 = the real start of the document (0 alone is the start of the LINE, which
    // after the undo is line 2 — a reminder that the engine is vi, not a text input).
    await typeKeys(page, "gg0i");
    await typeKeys(page, "X");
    await typeKeys(page, "<Esc>");
    check("typed text landed at the cursor in the document", (await domText()).startsWith("Xhello"), true);
    check("and the host's own model saw it", (await host()).model.startsWith("Xhello"), true);

    // ---- a stale composition flag after Escape ---------------------------
    // Chrome can leave isComposing set on the first key after a composition is
    // cancelled by Escape. Dropping that key is invisible everywhere except to the
    // user, who sees "press it twice".
    await typeKeys(page, "gg");
    const composing = await evaluate(page, `(() => {
      const before = window.handle.engine.cursor;
      const ev = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true, composed: true, isComposing: true });
      document.activeElement.dispatchEvent(ev);
      return { before, after: window.handle.engine.cursor };
    })()`);
    check("a key flagged isComposing in NORMAL is not dropped", composing.after !== composing.before, true);

    // ---- the host's keymap must not double-act ---------------------------
    const beforeKeys = (await host()).keys.length;
    await typeKeys(page, "<CR>");
    check("Enter in NORMAL does not reach the host keymap", (await host()).keys.length, beforeKeys);
    check("so nothing was sent", (await host()).sent ?? 0, 0);

    // ---- engine edits must tell the host ---------------------------------
    const beforeInputs = (await host()).inputs;
    await typeKeys(page, "dw");
    const afterCommit = await host();
    check("an engine edit dispatches input", afterCommit.inputs > beforeInputs, true);
    check("and the host re-parsed exactly the engine's buffer", afterCommit.model, await text());

    // ---- leaving insert at a line end ------------------------------------
    // The insertion point sits one past the last character; in NORMAL the native beam
    // must be gone, or what you see at the line end is a beam, not the block cursor.
    await typeKeys(page, "A");
    await typeKeys(page, "<Esc>");
    check("no native beam in NORMAL", await evaluate(page, "document.getElementById('editor').style.caretColor"), "transparent");
    check("the block cursor is drawn in NORMAL", await evaluate(page, "[...document.querySelectorAll('.jsbarevi-caret')].some((c) => getComputedStyle(c).display !== 'none')"), true);
    check("the cursor sits ON the last character, not past it", await evaluate(page, "window.handle.engine.hostText[window.handle.engine.cursor]"), await evaluate(page, "window.handle.engine.hostText.slice(-1)"));

    // ---- a blur that stands in for the Escape we never received ----------
    // Another extension can take the Escape keydown and blur the field. Leaving insert
    // must still take vim's step to the left, otherwise the block lands on the
    // character AFTER where the beam was — the reported "cursor covers the wrong char".
    await typeKeys(page, "gg0lll");
    await typeKeys(page, "iZ");
    const beforeBlur = await evaluate(page, "window.handle.engine.cursor");
    // A DELIBERATE blur is the user clicking away — the adapter only remembers the mode for
    // those (a key-driven blur is usually another extension taking the Escape, and must not
    // be turned back into INSERT).
    await evaluate(page, `(() => {
      const el = document.getElementById("editor");
      // a press OUTSIDE the field is what "the user clicked away" means
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      el.blur();
    })()`);
    const afterBlur = await evaluate(page, "JSON.stringify({ mode: window.handle.engine.mode, cursor: window.handle.engine.cursor, under: window.handle.engine.hostText[window.handle.engine.cursor] })");
    check("a blur while inserting steps the cursor left", JSON.parse(afterBlur), { mode: "NORMAL", cursor: beforeBlur - 1, under: "Z" });
    // ...and the field comes back the way it was left: INSERT. A composer that returns
    // in NORMAL turns the next keystroke aimed at the text into a command.
    await evaluate(page, "document.getElementById('editor').focus()");
    await sleep(150);
    check("the mode the field was left in is restored", await evaluate(page, "window.handle.engine.mode"), "INSERT");
    // Leaving by leaving the WINDOW is a deliberate leave too, and it carries NO pointer
    // event — measured 2026-12-11: a composer left in INSERT came back in NORMAL, because
    // the old test was the pointer press alone.
    await typeKeys(page, "i");
    await sleep(80);
    check("back in INSERT for the window case", await evaluate(page, "window.handle.engine.mode"), "INSERT");
    // The REAL order, measured 2026-12-11 in OpenCode on Chrome: the FIELD blurs first and
    // the WINDOW second — so the decision cannot be made on the way out (the window blur has
    // not happened yet); it is made on the way back in.
    await evaluate(page, `(() => {
      document.getElementById("editor").blur();          // the field goes first ...
      window.dispatchEvent(new Event("blur"));           // ... the window second
    })()`);
    await sleep(120);
    await evaluate(page, "document.getElementById('editor').focus()");
    await sleep(150);
    check("a field left by leaving the WINDOW (field blur first) comes back the way it was left",
      await evaluate(page, "window.handle.engine.mode"), "INSERT");
    // ...and the other order, which some hosts produce.
    await evaluate(page, `(() => {
      window.dispatchEvent(new Event("blur"));
      document.getElementById("editor").blur();
    })()`);
    await sleep(120);
    await evaluate(page, "document.getElementById('editor').focus()");
    await sleep(150);
    check("...and the same when the window reports first",
      await evaluate(page, "window.handle.engine.mode"), "INSERT");
    await typeKeys(page, "<Esc>");
    check("an explicit Escape still wins over the restore", await evaluate(page, "window.handle.engine.mode"), "NORMAL");
    await evaluate(page, "document.getElementById('editor').blur()");
    await sleep(120);
    await evaluate(page, "document.getElementById('editor').focus()");
    await sleep(150);
    check("a field left in NORMAL comes back in NORMAL", await evaluate(page, "window.handle.engine.mode"), "NORMAL");

    // ---- visual line ------------------------------------------------------
    await typeKeys(page, "gg");
    const beforeVisual = await text();
    await typeKeys(page, "Vd");
    check("Vd deleted a line", (await text()) !== beforeVisual, true);
    await typeKeys(page, "u");
    check("u restored it", await text(), beforeVisual);

    // ---- :version reports the build --------------------------------------
    await typeKeys(page, ":version<CR>");
    // The status line names the HARNESS and ITS number (the extension's, for this bundle). The
    // engine's number is not the artefact's: that is what :version is for. Both come from
    // build-info at bundle time, so neither can be a hard-coded literal.
    check("status line carries this harness's number",
      (await evaluate(page, "document.querySelector('.jsbarevi-line').textContent")).startsWith(`jsbarevi ${HARNESS} ${HARNESS_VERSION}+`), true);
    // ---------------------------------------------------------------------
    // AN ATOM CELL IS A CARET, NOT A SELECTION.
    //
    // A host that will not let a mention chip be edited character by character selects the WHOLE
    // chip when the caret enters it (Lark's at-mention, Edward 2026-12-12). Read as a range, every
    // cursor step across a chip entered visual mode and broke the next command. The rule: a
    // selection that is EXACTLY one atom is the caret; anything LARGER is still a selection.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1man atom cell is a caret, not a selection\x1b[0m");
    await evaluate(page, `(() => {
      const el = document.getElementById('editor');
      el.innerHTML = 'hello <span contenteditable="false" data-mention="file">@a.ts</span> tail';
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      window.selAtom = (wider) => {
        const chip = el.querySelector('[data-mention]');
        const r = document.createRange();
        if (wider) { r.setStart(chip.previousSibling, 0); r.setEndAfter(chip); }
        else { r.selectNode(chip); }
        const s = getSelection(); s.removeAllRanges(); s.addRange(r);
        document.dispatchEvent(new Event("selectionchange"));
        return true;
      };
      return true;
    })()`);
    await sleep(80);
    await focus();
    await evaluate(page, "window.selAtom(false)");
    await sleep(120);
    check("a selection that is exactly one atom stays NORMAL",
      await evaluate(page, "window.handle.engine.mode"), "NORMAL");
    check("...with the cursor on the atom's first position",
      await evaluate(page, "window.handle.engine.cursor"), 6);
    await evaluate(page, "window.selAtom(true)");
    await sleep(120);
    check("a selection LARGER than the atom is visual",
      await evaluate(page, "window.handle.engine.mode"), "VISUAL");
    await typeKeys(page, "<Esc>");
    await sleep(60);
    // ---------------------------------------------------------------------
    // `<C-r>{register}` in a rich composer.
    //
    // Insert mode belongs to the host, so the engine hands the adapter the text and
    // the adapter inserts it with execCommand at the host's own caret — the one way
    // that keeps the host's undo entry and cannot delete a chip the text ends inside.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1m<C-r>{register} in a rich composer\x1b[0m");
    // Earlier cases have edited this fixture, so start from a known document.
    await evaluate(page, `(() => {
      const el = document.getElementById('editor');
      el.textContent = "hello world";
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      return true;
    })()`);
    await sleep(60);
    await focus();
    await typeKeys(page, '"ayw');
    await typeKeys(page, "i");
    await sendKey(page, "C-r");
    await sendKey(page, "a");
    check("the register text landed in the DOM", (await domText()).startsWith("hello hello world"), true);
    check("...and the engine agrees", (await text()).startsWith("hello hello world"), true);
    await typeKeys(page, "<Esc>");
    check("...and NORMAL still works after Esc", await evaluate(page, "window.handle.engine.mode"), "NORMAL");

    // ---------------------------------------------------------------------
    // Insert-mode C-w / C-u in a rich composer.
    //
    // The same two commands one layer up. A real Ctrl-W is the BROWSER's close-tab and
    // Ctrl-U its view-source, so no browser test can press them and still be running —
    // that is why these only earn their keep in a PWA, an Electron window, or a host
    // that dispatches the key itself (OpenCode's composer is exactly that). So the
    // event under test is a cancelable keydown the page dispatches itself, and two
    // things must hold that the textarea test cannot show: the composer's OWN keymap
    // never sees the key, and the host model (rebuilt on `input`) follows the edit.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1minsert-mode C-w and C-u in a rich composer\x1b[0m");
    await evaluate(page, `(() => {
      const el = document.getElementById('editor');
      el.textContent = "hello world";
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      return true;
    })()`);
    await sleep(60);
    await focus();
    await sleep(30);
    const synthCtrl = (key) => evaluate(page, `(() => {
      window.hostLog.keys.length = 0;
      const ev = new KeyboardEvent('keydown', {
        key: ${JSON.stringify(key)}, bubbles: true, cancelable: true, composed: true, ctrlKey: true,
      });
      document.activeElement.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, hostSaw: window.hostLog.keys.slice() };
    })()`);
    const inputsBefore = (await host()).inputs;
    await typeKeys(page, "A!");
    check("typed at the end of the composer", await text(), "hello world!");
    check("C-w is consumed and the host keymap never sees it", await synthCtrl("w"), { prevented: true, hostSaw: [] });
    check("...and the composer's model follows the edit", await text(), "hello world");
    check("C-u is consumed the same way", await synthCtrl("u"), { prevented: true, hostSaw: [] });
    check("...and with nothing typed it clears the line", await text(), "");
    check("the host was told through an input event", (await host()).inputs > inputsBefore, true);
    await sendKey(page, "Escape");
    check("NORMAL after the deletions", await evaluate(page, "window.handle.engine.mode"), "NORMAL");

    // ---------------------------------------------------------------------
    // `ciw` in a rich composer: a CHANGE command, so it deletes and enters insert in
    // one keystroke combination — the shape that broke in Lark, while plain deletes
    // were fine. Here it is pinned, so a regression in either half is caught.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1mciw in a rich composer\x1b[0m");
    await evaluate(page, `(() => {
      const el = document.getElementById('editor');
      el.textContent = "hello world here";
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      return true;
    })()`);
    await sleep(60);
    await focus();
    await sleep(30);
    await typeKeys(page, "ciw");
    await sleep(60);
    check("ciw removes the word from the DOM", await domText(), " world here");
    check("...and the engine agrees", await text(), " world here");
    check("...and it is in INSERT, ready to type", await evaluate(page, "window.handle.engine.mode"), "INSERT");
    await typeKeys(page, "XYZ");
    await sleep(60);
    check("typed text lands where the word was", await domText(), "XYZ world here");
    check("...and the engine agrees", await text(), "XYZ world here");
    await typeKeys(page, "<Esc>");
    await sleep(40);
    check("...and Esc returns to NORMAL", await evaluate(page, "window.handle.engine.mode"), "NORMAL");

    // ---------------------------------------------------------------------
    // A host that rewrites its own document after an edit.
    //
    // Two shapes and two answers. If only LINE BREAKS differ, the host collapsed a block
    // a change command emptied (`S`/`cc`, or `ciw` on a one-word line) — its line model,
    // not a lost edit, so it is adopted silently. If TEXT differs, something we did not
    // ask for was removed and the status line must say so.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1ma host that reflows its own blocks\x1b[0m");
    await evaluate(page, `(() => {
      const make = (id, onInput) => {
        const host = document.createElement('div');
        host.id = id;
        host.setAttribute('contenteditable', 'true');
        host.style.cssText = 'width:400px;min-height:80px;white-space:pre-wrap;background:#111;color:#eee;padding:8px';
        host.innerHTML = '<div>alpha beta</div><div>gamma</div>';
        document.body.appendChild(host);
        host.addEventListener('input', onInput);
        window[id] = window.attach(host, { editorUrl: '' });
        return host;
      };
      // (a) Lark-shaped: an emptied block does not survive the host's own render.
      make('reflowing', () => {
        for (const b of [...document.getElementById('reflowing').children]) {
          if (b.tagName === 'DIV' && b.textContent.trim() === '' && document.getElementById('reflowing').children.length > 1) b.remove();
        }
      });
      return true;
    })()`);
    await sleep(80);

    // (a) reflowed: silent, and the engine follows the host's document
    await evaluate(page, "document.getElementById('reflowing').focus()");
    await sleep(60);
    await typeKeys(page, "<Esc>S");
    await sleep(150);
    check("a reflowed block is adopted without a red status",
      /removed more than/.test(await evaluate(page, "(document.querySelector('.jsbarevi-line')||{}).textContent || ''")), false);
    check("...and the engine follows the host's document",
      await evaluate(page, "window.reflowing.engine.hostText"), "gamma");
    // Clean up: this host is a second attachment, and later assertions count the page's
    // overlays.
    await evaluate(page, `(() => { window.reflowing.destroy(); document.getElementById('reflowing').remove(); return true; })()`);

    // The other half of that branch — a host losing TEXT rather than structure — keeps its
    // red status, and is not tested here on purpose: a synthetic host that mutates on
    // `input` is adopted by our own input sync before `_commit` ever compares, so the test
    // would prove nothing. Its real trigger is the unbreakable-element case above.


    // ---------------------------------------------------------------------
    // destroy() must leave the box as it found it.
    //
    // The beam is hidden INLINE in NORMAL/VISUAL, so a destroyed field that keeps
    // `caret-color: transparent` has an invisible caret: editing works and you cannot
    // see where you are. That is exactly what `:q` looked like in Lark's composer.
    // ---------------------------------------------------------------------
    console.log("\n\x1b[1mdestroy() leaves the box as it found it\x1b[0m");
    await focus();
    await typeKeys(page, "i");
    await typeKeys(page, "<Esc>");                 // NORMAL: the beam is hidden inline
    await sleep(40);
    check("the beam is hidden while the engine owns the field",
      await evaluate(page, "document.getElementById('editor').style.caretColor"), "transparent");
    await evaluate(page, "window.handle.destroy()");
    await sleep(40);
    check("...and visible again once it lets go",
      await evaluate(page, "document.getElementById('editor').style.caretColor"), "");
    check("...with no overlay left behind",
      await evaluate(page, "document.querySelectorAll('.jsbarevi-caret, .jsbarevi-sel, .jsbarevi-badge').length"), 0);
    check("...and no mode marker", await evaluate(page, "document.getElementById('editor').hasAttribute('data-jsbarevi-mode')"), false);

    // ---- a host padded with zero-width placeholders (Lark's shape) --------
    {
      const padPage = await openPage(chromePort, `http://127.0.0.1:${port}/padded`);
      await waitFor(padPage, "!!window.ready", 10000);
      await evaluate(padPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("zero-width padding is not characters in the buffer",
        await evaluate(padPage, "window.handle.engine.hostText"), "test");
      await typeKeys(padPage, "<Escape>");
      await sleep(80);
      await typeKeys(padPage, "0");
      await typeKeys(padPage, "C");
      await sleep(300);
      check("...and a change command clears exactly the visible text",
        await evaluate(padPage, "window.handle.engine.hostText.replace(/[\\s\\u200b]/g, '')"), "");
      try { padPage.close(); } catch { /* ignore */ }
    }

    // ---- an Escape must stick even when another extension saw it first ----
    // Another extension blurs the field on Escape (Vimium-style). The blur handler leaves
    // INSERT through the engine and REMEMBERS it as the mode to come back in; our keydown
    // then sees the Escape. If it does not clear that memory, the focus-reclaim walks
    // straight back into INSERT and the user sees "Escape just moves the cursor left".
    {
      const page2 = await openPage(chromePort, `http://127.0.0.1:${port}/ce`);
      await waitFor(page2, "!!window.ready", 10000);
      await evaluate(page2, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(page2, "<Escape>");
      await typeKeys(page2, "i");                       // back into INSERT
      await sleep(80);
      const mode = await evaluate(page2, `(() => {
        const el = document.getElementById("editor");
        el.blur();                                      // the other extension blurs first
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
        el.focus();                                     // the focus guard reclaims
        return window.handle.engine.mode;
      })()`);
      check("an Escape that arrived after a blur still lands", mode, "NORMAL");
      try { page2.close(); } catch { /* ignore */ }
    }

    // ---- one adapter per field, and none on a field that stopped being editable ---
    {
      const rePage = await openPage(chromePort, `http://127.0.0.1:${port}/reattach`);
      await waitFor(rePage, "!!window.ready", 10000);
      await sleep(120);
      check("attaching twice to one field leaves ONE adapter",
        await evaluate(rePage, `document.querySelectorAll(".jsbarevi-badge").length`), 1);
      // the host flips it off under us, then reports a selection change
      await evaluate(rePage, `(() => {
        window.editor.setAttribute("contenteditable", "false");
        document.dispatchEvent(new Event("selectionchange"));
      })()`);
      await sleep(120);
      check("...and a field that stops being editable is let go",
        await evaluate(rePage, `document.querySelectorAll(".jsbarevi-badge").length`), 0);
      check("...with its marker removed",
        await evaluate(rePage, `window.editor.hasAttribute("data-jsbarevi-mode")`), false);
      try { rePage.close(); } catch { /* ignore */ }
    }

    // ---- a host edit must not leave the browser's range painted -----------
    // Reported in Google Keep: Shift+Home selects the line, Ctrl-X cuts it, and the
    // highlight stayed on screen — over the text BELOW, because the browser's range still
    // pointed at nodes the cut had moved.
    {
      const notePage = await openPage(chromePort, `http://127.0.0.1:${port}/note`);
      await waitFor(notePage, "!!window.ready", 10000);
      await evaluate(notePage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(notePage, "window.selectFirstLine()");
      await sleep(120);
      check("selecting in insert mode becomes visual", await evaluate(notePage, "!!window.handle.engine.visual"), true);
      await evaluate(notePage, "window.hostCut()");
      await sleep(200);
      check("...the cut ends visual mode", await evaluate(notePage, "window.handle.engine.visual"), null);
      check("...the browser selection is COLLAPSED, so nothing stays painted",
        await evaluate(notePage, "getSelection().isCollapsed"), true);
      check("...our own highlight overlay is gone",
        await evaluate(notePage, `document.querySelectorAll(".jsbarevi-sel").length`), 0);
      check("...and the buffer adopted what the host did",
        await evaluate(notePage, "window.handle.engine.hostText"), "\nbeta gamma");
      try { notePage.close(); } catch { /* ignore */ }
    }

    // ---- a host that DELETES silently: <delete> over a selection ----------
    // Reported in Google Keep 2026-11-26: drag-select, press <delete>, the text goes and
    // the highlight stays — over the text that slid up. Keep applies the edit in its own
    // model and fires NEITHER beforeinput NOR input (measured live; `x` and `s` were fine
    // because they delete through the engine), so the collapsed caret is the only signal.
    // Reading that collapse as "my range was stolen" is what re-projected the stale anchor.
    {
      const silentPage = await openPage(chromePort, `http://127.0.0.1:${port}/silent`);
      await waitFor(silentPage, "!!window.ready", 10000);
      await evaluate(silentPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(silentPage, "window.selectAlpha()");
      await sleep(120);
      check("drag-selecting in insert mode becomes visual",
        await evaluate(silentPage, "!!window.handle.engine.visual"), true);
      await sendKey(silentPage, "Delete");
      await sleep(250);
      check("the host really did delete, and fired no input",
        await evaluate(silentPage, "JSON.parse(JSON.stringify(window.hostLog))"), { deletes: 1, inputs: 0, leaveRange: false });
      check("...a silent host delete ends visual mode", await evaluate(silentPage, `window.handle.engine.visual`), null);
      check("...the browser selection is COLLAPSED, so nothing stays painted over the text below",
        await evaluate(silentPage, "getSelection().isCollapsed"), true);
      check("...our own highlight overlay is gone",
        await evaluate(silentPage, `document.querySelectorAll(".jsbarevi-sel").length`), 0);
      check("...and the buffer adopted the host's text",
        await evaluate(silentPage, "window.handle.engine.hostText"), "\nbeta gamma\ndelta");
      // The gesture is undoable, like every other host edit: a cut that cannot be undone
      // makes `u` silently skip a step. The LINE BREAK is the point — undoing into the empty
      // block a delete leaves behind used to insert the restored text into the block BELOW
      // (Chromium's editing pipeline normalizes a caret in an empty block), which joined the
      // two lines and left the cursor at the end of the joined text (reported 2026-11-26).
      await evaluate(silentPage, `document.getElementById("editor").focus()`);
      await typeKeys(silentPage, "<Escape>");
      await typeKeys(silentPage, "u");
      await sleep(250);
      check("...and it is ONE undoable step",
        await evaluate(silentPage, "window.handle.engine.hostText"), "alpha\nbeta gamma\ndelta");
      check("...the restored line is its own block again",
        await evaluate(silentPage, "window.flat()"), "alpha\nbeta gamma\ndelta");
      check("...three lines, not two",
        await evaluate(silentPage, `document.getElementById("editor").children.length`), 3);
      check("...and the cursor is where the change began, not at the end of the restored text",
        await evaluate(silentPage, "window.handle.engine.cursor"), 0);
      try { silentPage.close(); } catch { /* ignore */ }
    }

    // ---- the same silent delete, on a host that also REFLOWS --------------
    // The emptied paragraph goes away on the host's next render, which is what made the
    // relaxed "cache == document" assumption produce a joined line.
    {
      const reflowPage = await openPage(chromePort, `http://127.0.0.1:${port}/silent-reflow`);
      await waitFor(reflowPage, "!!window.ready", 10000);
      await evaluate(reflowPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(reflowPage, "window.selectAlpha()");
      await sleep(120);
      await sendKey(reflowPage, "Delete");
      await sleep(400);
      check("a reflowing host really did drop the emptied paragraph",
        await evaluate(reflowPage, "window.hostLog.reflows"), 1);
      check("...and the buffer follows it",
        await evaluate(reflowPage, "window.flat()"), "beta gamma\ndelta");
      await typeKeys(reflowPage, "<Escape>");
      await sleep(120);
      await typeKeys(reflowPage, "u");
      await sleep(300);
      check("...so the undo must diff against the DOCUMENT, not a stale cache",
        await evaluate(reflowPage, "window.flat()"), "alpha\nbeta gamma\ndelta");
      check("...the restored line is its own block",
        await evaluate(reflowPage, `document.getElementById("editor").children.length`), 3);
      check("...and the cursor lands where the change began",
        await evaluate(reflowPage, "window.handle.engine.cursor"), 0);
      try { reflowPage.close(); } catch { /* ignore */ }
    }

    // ---- the same host, but it leaves the range where it was --------------
    // No selectionchange at all, so the collapse path above never runs: only the bounded
    // read-back after a destructive host key can catch this one.
    {
      const silentPage = await openPage(chromePort, `http://127.0.0.1:${port}/silent`);
      await waitFor(silentPage, "!!window.ready", 10000);
      await evaluate(silentPage, "window.hostLog.leaveRange = true; document.getElementById('editor').focus()");
      await sleep(120);
      await evaluate(silentPage, "window.selectAlpha()");
      await sleep(120);
      await sendKey(silentPage, "Delete");
      await sleep(300);
      check("a silent delete that leaves the range alone still ends visual",
        await evaluate(silentPage, "window.handle.engine.visual"), null);
      check("...and the buffer still adopted the host's text",
        await evaluate(silentPage, "window.handle.engine.hostText"), "\nbeta gamma\ndelta");
      try { silentPage.close(); } catch { /* ignore */ }
    }

    // ---- a partial line: the selection leaves the last character behind ----
    // Reported 2026-11-30: "if I drag-select the first line excluding the last character,
    // then delete, esc, undo — everything comes back except the character that was OUTSIDE
    // the selection." That is an off-by-one at the range boundary, and it has nothing to do
    // with block structure, so it must reproduce here.
    {
      const partPage = await openPage(chromePort, `http://127.0.0.1:${port}/silent`);
      await waitFor(partPage, "!!window.ready", 10000);
      await evaluate(partPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(partPage, "window.selectAlphaNoLast()");
      await sleep(120);
      await sendKey(partPage, "Delete");
      await sleep(300);
      check("a partial delete leaves the untouched tail in place",
        await evaluate(partPage, "window.flat()"), "a\nbeta gamma\ndelta");
      await typeKeys(partPage, "<Escape>");
      await sleep(120);
      await typeKeys(partPage, "u");
      await sleep(400);
      check("...and the undo puts the WHOLE line back, tail character included",
        await evaluate(partPage, "window.flat()"), "alpha\nbeta gamma\ndelta");
      try { partPage.close(); } catch { /* ignore */ }
    }

    // ---- a host that only accepts edits through its own key pipeline ------
    {
      const keysPage = await openPage(chromePort, `http://127.0.0.1:${port}/keysonly`);
      await waitFor(keysPage, "!!window.ready", 10000);
      await evaluate(keysPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(keysPage, "<Escape>");
      await sleep(80);
      await typeKeys(keysPage, "0");
      await typeKeys(keysPage, "C");
      await sleep(600);
      check("a keys-only host is edited through its own key pipeline",
        await evaluate(keysPage, `[window.handle.engine.hostText, window.hostLog.model()]`), ["", ""]);
      check("...and the DOM agrees with the host model",
        await evaluate(keysPage, `document.getElementById("editor").innerText`), "");
      try { keysPage.close(); } catch { /* ignore */ }
    }

    // ---- a host that forbids destructive edits (scoped seam) ---------------
    {
      const sealedPage = await openPage(chromePort, `http://127.0.0.1:${port}/sealed`);
      await waitFor(sealedPage, "!!window.ready", 10000);
      await evaluate(sealedPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(sealedPage, "<Escape>");
      await sleep(80);
      await typeKeys(sealedPage, "0");
      await typeKeys(sealedPage, "C");
      await sleep(300);
      check("a sealed host is told, not fought: status line explains it",
        await evaluate(sealedPage, `document.querySelector(".jsbarevi-line").className.includes("error")`), true);
      check("...the document is untouched", await evaluate(sealedPage, `document.getElementById("editor").innerText`), "test");
      check("...the buffer still agrees with the host", await evaluate(sealedPage, "window.handle.engine.hostText"), "test");
      check("...and it is reported, not silent",
        await evaluate(sealedPage, `window.reports.some((r) => r[0] === "edit-blocked")`), true);
      try { sealedPage.close(); } catch { /* ignore */ }
    }

    // ---- a host with its own document MODEL (Lark's editor-kit) -----------
    //
    // The ranged delete used to be ONE execCommand: right in the DOM, one character in
    // the host's model — which Lark then painted back over the field (2026-11-24). The
    // host here re-renders from its model, so this is the end-to-end check: after `C`
    // both copies must say the same thing, and a re-render must resurrect nothing.
    {
      const modelPage = await openPage(chromePort, `http://127.0.0.1:${port}/model`);
      await waitFor(modelPage, "!!window.ready", 10000);
      await evaluate(modelPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(modelPage, "<Escape>");
      await sleep(80);
      await typeKeys(modelPage, "0");
      await typeKeys(modelPage, "C");
      await sleep(250);
      check("a modelled host and the engine agree after `C`",
        await evaluate(modelPage, `[window.handle.engine.hostText, window.hostLog.model()]`), ["", ""]);
      await evaluate(modelPage, "window.rerender()");
      await sleep(60);
      check("...so the host's own re-render resurrects nothing",
        await evaluate(modelPage, `document.getElementById("editor").innerText`), "");
      // The first edit may be absorbed (a modelling host repaints it away). That has now
      // taught the adapter this host needs ONE EDIT PER TICK, so the next edit must land.
      await typeKeys(modelPage, "abc");
      await sleep(120);
      await typeKeys(modelPage, "<Escape>");
      await sleep(80);
      await typeKeys(modelPage, "0");
      await typeKeys(modelPage, "C");
      await sleep(500);
      check("a second edit converges, one character per tick",
        await evaluate(modelPage, `[window.handle.engine.hostText, window.hostLog.model()]`), ["", ""]);
      try { modelPage.close(); } catch { /* ignore */ }
    }

    // ---- a host that normalizes the emptied block (Lark's placeholder) ----
    {
      const normPage = await openPage(chromePort, `http://127.0.0.1:${port}/normalizing`);
      await waitFor(normPage, "!!window.ready", 10000);
      await evaluate(normPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(normPage, "<Escape>");
      await sleep(80);
      await typeKeys(normPage, "0");
      await typeKeys(normPage, "C");
      await sleep(250);
      check("an emptied block that the host normalizes is not a false refusal",
        await evaluate(normPage, `window.reports.some((r) => r[0] === "edit-refused")`), false);
      // The engine's buffer legitimately keeps the host's zero-width placeholder here
      // (Lark leaves one in every empty block), so compare the VISIBLE text.
      check("...the edit still lands: host model and engine agree",
        await evaluate(normPage, `[window.hostLog.model(), window.handle.engine.hostText.replace(/[\\s\\u200b]+/g, "")]`), ["", ""]);
      await typeKeys(normPage, "abc");
      await sleep(200);
      check("...and the field still takes typing, in order",
        await evaluate(normPage, `document.getElementById("editor").innerText`), "abc");
      try { normPage.close(); } catch { /* ignore */ }
    }

    // ---- a host that rewrites over us afterwards --------------------------
    // Adopting the host's text is the difference between a wedged composer and a
    // recoverable one: the engine must never keep a caret the document does not back.
    {
      const revertPage = await openPage(chromePort, `http://127.0.0.1:${port}/reverting`);
      await waitFor(revertPage, "!!window.ready", 10000);
      await evaluate(revertPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(revertPage, "<Escape>");
      await sleep(80);
      await typeKeys(revertPage, "0");
      await typeKeys(revertPage, "C");
      await sleep(300);
      check("the reverting host really did paint its model back",
        await evaluate(revertPage, "window.hostLog.reverts >= 1"), true);
      check("the engine adopts the text the host really has",
        await evaluate(revertPage, "window.handle.engine.hostText"), "test");
      check("...and reports it instead of failing silently",
        await evaluate(revertPage, `window.reports.some((r) => r[0] === "edit-reverted")`), true);
      try { revertPage.close(); } catch { /* ignore */ }
    }

    // ---- o / O: a new line is a PARAGRAPH, not a character ----
    // Reported 2026-11-30 in Google Keep: `o` opened TWO lines and left the caret where it
    // was. The DOM said why — one new block whose run held "<br><br>", because the line was
    // sent as execCommand("insertText", "\n"), a character newline in a host whose lines are
    // blocks. Keep's own Enter produces exactly one block, so a paragraph is what we must
    // ask for (`insertWithBreaks` -> insertParagraphAt).
    {
      const oPage = await openPage(chromePort, `http://127.0.0.1:${port}/blocks`);
      await waitFor(oPage, "!!window.ready", 10000);
      await evaluate(oPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(oPage, "<Escape>");
      await sleep(80);
      await typeKeys(oPage, "0");
      await typeKeys(oPage, "o");
      await sleep(250);
      check("o opens exactly one new line", await evaluate(oPage, "window.flat()"), "alpha\n\nbeta gamma\ndelta");
      check("...as one real block, not two breaks inside a run",
        await evaluate(oPage, `document.getElementById("editor").children.length`), 4);
      check("...with the caret on the new line", await evaluate(oPage, "window.handle.engine.cursor"), 6);
      await typeKeys(oPage, "X");
      await sleep(150);
      check("...and typing lands on that new line", await evaluate(oPage, "window.flat()"), "alpha\nX\nbeta gamma\ndelta");
      try { oPage.close(); } catch { /* ignore */ }
    }
    {
      const oPage = await openPage(chromePort, `http://127.0.0.1:${port}/blocks`);
      await waitFor(oPage, "!!window.ready", 10000);
      await evaluate(oPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(oPage, "<Escape>");
      await sleep(80);
      await typeKeys(oPage, "0");
      await typeKeys(oPage, "O");
      await sleep(250);
      check("O opens exactly one new line above", await evaluate(oPage, "window.flat()"), "\nalpha\nbeta gamma\ndelta");
      check("...as one real block", await evaluate(oPage, `document.getElementById("editor").children.length`), 4);
      check("...with the caret on it", await evaluate(oPage, "window.handle.engine.cursor"), 0);
      try { oPage.close(); } catch { /* ignore */ }
    }

    // ---- a TAB leave: deliberate, and the CARET comes back too ------------------
    // The reported gesture had no pointer press in the document at all (`pointerAge: null`
    // in the trace): the keyboard walked away with Tab. And Chromium parks the caret at
    // offset 0 when the field is focused again, so "the way it was left" must include the
    // position, or the next keystroke lands at the start of the text.
    {
      const tPage = await openPage(chromePort, `http://127.0.0.1:${port}/adopt`);
      await waitFor(tPage, "!!window.ready", 10000);
      await evaluate(tPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(tPage, "<Escape>");
      await typeKeys(tPage, "0");
      await typeKeys(tPage, "lllll");
      await typeKeys(tPage, "i");
      const caretBefore = await evaluate(tPage, "window.handle.engine.cursor");
      check("cursor parked mid-text before the Tab leave", caretBefore, 5);
      await evaluate(tPage, `(() => {
        const el = document.getElementById("editor");
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
        el.blur();
        window.dispatchEvent(new Event("blur"));
        el.focus();
      })()`);
      check("a TAB leave comes back in INSERT",
        await waitFor(tPage, `window.handle.engine.mode === "INSERT"`, 2000), true);
      check("...with the caret where it was left",
        await waitFor(tPage, `window.handle.engine.cursor === ${caretBefore}`, 2000), true);
      await typeKeys(tPage, "X");
      await sleep(150);
      check("...so the next keystroke lands where the user was",
        await evaluate(tPage, "window.flat()"), "alphaX beta gamma\ndelta");

      // The TITLE BAR: the document loses focus while the window keeps it — no window blur,
      // no pointer event on the page, no Tab. The user's words: "I clicked on the title bar,
      // so in theory the cursor inside the window shouldn't even move."
      await typeKeys(tPage, "<Escape>");
      await typeKeys(tPage, "0");
      await typeKeys(tPage, "lll");
      await typeKeys(tPage, "i");
      const caretAtBar = await evaluate(tPage, "window.handle.engine.cursor");
      await evaluate(tPage, `(() => {
        const el = document.getElementById("editor");
        const real = document.hasFocus.bind(document);
        document.hasFocus = () => false;              // the document is unfocused, the window is not
        el.blur();
        setTimeout(() => { document.hasFocus = real; }, 80);
      })()`);
      await sleep(200);
      await evaluate(tPage, `document.getElementById("editor").focus()`);
      check("a title-bar leave comes back in INSERT",
        await waitFor(tPage, `window.handle.engine.mode === "INSERT"`, 2000), true);
      check("...and the caret has not moved",
        await waitFor(tPage, `window.handle.engine.cursor === ${caretAtBar}`, 2000), true);
      await typeKeys(tPage, "Y");
      await sleep(150);
      check("...so typing continues where the user was",
        await evaluate(tPage, "window.flat()"), "alpYhaX beta gamma\ndelta");
      try { tPage.close(); } catch { /* ignore */ }
    }

    // ---- the caret must not drift over REPEATED leaves -------------------------
    // The reported shape: the caret sits at the END of the text (where you type), you leave
    // and come back, and the caret moves one character left — once, and never again. The
    // cause was `setCursorFromHost` clamping an insertion point at the end onto a character.
    {
      const cPage = await openPage(chromePort, `http://127.0.0.1:${port}/adopt`);
      await waitFor(cPage, "!!window.ready", 10000);
      await evaluate(cPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await typeKeys(cPage, "<Escape>");
      await typeKeys(cPage, "G");          // last line
      await typeKeys(cPage, "A");          // append: the insertion point is past the last char
      const atEnd = await evaluate(cPage, "window.handle.engine.cursor");
      check("caret parked at the end of the text", atEnd, (await evaluate(cPage, "window.handle.engine.hostText")).length);
      for (let cycle = 1; cycle <= 3; cycle++) {
        await evaluate(cPage, `(() => {
          window.dispatchEvent(new Event("blur"));
          document.getElementById("editor").blur();
        })()`);
        await sleep(150);
        await evaluate(cPage, `document.getElementById("editor").focus()`);
        check(`cycle ${cycle}: the caret is still at the end`,
          await waitFor(cPage, `window.handle.engine.cursor === ${atEnd}`, 2000), true);
        check(`cycle ${cycle}: still INSERT`,
          await waitFor(cPage, `window.handle.engine.mode === "INSERT"`, 2000), true);
      }
      await typeKeys(cPage, "Z");
      await sleep(150);
      check("...and typing still lands at the end",
        await evaluate(cPage, "window.handle.engine.hostText.endsWith('Z')"), true);
      try { cPage.close(); } catch { /* ignore */ }
    }

    // ---- the driver seam ---------------------------------------------------
    {
      const dPage = await openPage(chromePort, `http://127.0.0.1:${port}/driver`);
      await waitFor(dPage, "!!window.ready", 10000);
      await evaluate(dPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(dPage, "<Escape>");
      await sleep(80);
      await typeKeys(dPage, "dw");
      await sleep(250);
      check("a host-supplied driver performs the edit", await evaluate(dPage, "window.flat()"), "beta gamma\ndelta");
      check("...through its own methods, not the module behind it",
        await evaluate(dPage, `window.driverLog.includes("deleteRange") && window.driverLog.includes("read")`), true);
      try { dPage.close(); } catch { /* ignore */ }
    }
    {
      const rPage = await openPage(chromePort, `http://127.0.0.1:${port}/driver?refuse=1`);
      await waitFor(rPage, "!!window.ready", 10000);
      await evaluate(rPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(rPage, "<Escape>");
      await sleep(80);
      await typeKeys(rPage, "dw");
      await sleep(250);
      check("a driver that refuses an edit is believed, not worked around",
        await evaluate(rPage, "window.flat()"), "alpha beta gamma\ndelta");
      check("...and the status line says the host refused it",
        await evaluate(rPage, `(document.querySelector(".jsbarevi-line") || {}).className.includes("error")`), true);
      try { rPage.close(); } catch { /* ignore */ }
    }

    // ---- the Lark driver: the host applies the change, not the DOM -------------
    //
    // Three properties, none of which is visible from the text alone:
    //   * with the model path ON, the edit goes through the host's own `insertData`, so its
    //     model and the document cannot disagree;
    //   * with it OFF (the deployed default) the driver IS the default driver, so naming it
    //     in a payload cannot change what a composer does today;
    //   * with no host found (an unpatched or unexpected Lark build) the edit is REFUSED and
    //     reported, never written around.
    for (const [label, query, want, wantInsert, wantRefused] of [
      // This fixture's host exposes insertData but NO addressable model (no zone state), which is
      // exactly the "model host we cannot address" case: it must refuse rather than project the
      // edit through the view and have the host repaint it away.
      ["a model host with no addressable model refuses the edit", "", "alpha beta gamma\ndelta", false, true],
      ["an inert driver is the default driver", "?inert", "beta gamma\ndelta", false, false],
    ]) {
      const lPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkdriver${query}`);
      await waitFor(lPage, "!!window.ready", 10000);
      await evaluate(lPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(lPage, "<Escape>");
      await sleep(80);
      await typeKeys(lPage, "dw");
      await sleep(300);
      check(label, await evaluate(lPage, "window.flat()"), want);
      check(`...${wantInsert ? "through insertData" : "not through insertData"}`,
        await evaluate(lPage, `window.driverLog.includes("insertData")`), wantInsert);
      if (wantRefused) {
        check("...and the status line says the editor refused it",
          await evaluate(lPage, `(document.querySelector(".jsbarevi-line") || {}).className.includes("error")`), true);
      }
      if (wantInsert) {
        // On the inert path the DOM was edited by the browser and the host's model never
        // heard about it — that is precisely today's behaviour, and why it is inert.
        check("...and the host's model agrees with the document",
          await evaluate(lPage, "window.modelText() === window.flat()"), true);
      }
      try { lPage.close(); } catch { /* ignore */ }
    }
    {
      const nPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkdriver?nohost`);
      await waitFor(nPage, "!!window.ready", 10000);
      await evaluate(nPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await typeKeys(nPage, "<Escape>");
      await sleep(80);
      await typeKeys(nPage, "dw");
      await sleep(300);
      check("with no host editor the edit is refused, not faked",
        await evaluate(nPage, "window.flat()"), "alpha beta gamma\ndelta");
      check("...and the status line says the host refused it",
        await evaluate(nPage, `(document.querySelector(".jsbarevi-line") || {}).className.includes("error")`), true);
      try { nPage.close(); } catch { /* ignore */ }
    }

    // ---- the Lark driver in the host's OWN coordinate space --------------------
    //
    // The seam's whole claim is that "our document" and "their document" stop being two
    // objects: every offset is a point in the host's model, and a range is handed to the host
    // as `{start, len, zoneId}` so its own `offsetToPoint` does the conversion. These cases run
    // against a fixture that implements that model as shipped (see LARK_MODEL_HOST), so the
    // shapes that failed for nine versions — a cross-line delete ending on a line start, and
    // the paragraph break — are pinned with their real arithmetic rather than a flat string.
    {
      const mPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel`);
      await waitFor(mPage, "!!window.ready", 10000);
      await evaluate(mPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("read is the host's document, not the DOM's padded block list",
        await evaluate(mPage, "window.readDriver()"), "alpha beta gamma\ndelta");
      check("...while the DOM still carries Lark's empty trailing blocks",
        await evaluate(mPage, `window.editor.children.length`), 4);
      // The map the live probe reports: the ruler itself, so an off-by-one has numbers.
      check("the model map exposes lines with their own offsets",
        await evaluate(mPage, `window.map().lines.map(l => [l.len, l.start, l.end])`),
        [[17, 0, 16], [6, 17, 22]]);
      check("the zone comes from the field's own container",
        await evaluate(mPage, "window.map().zoneFrom"), "container+agree");
      check("...and a stale zone rendering into the same field is NOT chosen",
        await evaluate(mPage, "window.map().zoneId"), "zone-a");
      check("...which the candidate list shows explicitly",
        await evaluate(mPage, `window.map().cands.some(c => c.startsWith("zone-c@container@no"))`), true);
      check("...and the two rulers agree on the document",
        await evaluate(mPage, "window.map().agree"), true);

      // THE FIRST LIVE FAILURE, pinned: a composer can hold more than one zone, and the host's
      // selection can be sitting in one that is not this field. Resolving the zone from the
      // selection then measures a different document, every edit refuses, and nothing says why.
      await evaluate(mPage, `window.setLines(["aaa","bbb","ccc"]); window.selectOtherZone()`);
      check("a selection in ANOTHER zone does not change which document we edit",
        await evaluate(mPage, `window.driver.deleteRange(window.editor, 4, 8)`), true);
      check("...and the field's own document is the one that changed",
        await evaluate(mPage, "window.readDriver()"), "aaa\nccc");

      // A cross-line delete whose END sits on a line start. Measured 2026-12-11 in the live
      // host: the DOM projection turned `{start 4, len 4}` into `{start 4, len 5}` and the
      // driver refused. In the model's own space it is exactly expressible.
      await evaluate(mPage, `window.setLines(["aaa","bbb","ccc"])`);
      check("a cross-line delete through the host's own range is accepted",
        await evaluate(mPage, `window.driver.deleteRange(window.editor, 4, 8)`), true);
      check("...and removes exactly those characters",
        await evaluate(mPage, "window.readDriver()"), "aaa\nccc");
      check("...through the host's own changeset, not the DOM",
        await evaluate(mPage, `window.driverLog.includes("insertData")`), true);

      await evaluate(mPage, `window.setLines(["aaa","bbb","ccc"])`);
      check("a cross-line replace deletes", await evaluate(mPage, `window.driver.deleteRange(window.editor, 4, 7)`), true);
      check("...and inserts at the same point", await evaluate(mPage, `window.driver.insertTextAt(window.editor, 4, "XY")`), true);
      check("...leaving exactly the intended document",
        await evaluate(mPage, "window.readDriver()"), "aaa\nXY\nccc");

      // o/O: one newline at the anchor, and the settled document is exactly "the text plus one
      // newline". This is the measurement the gesture was taken out of service for.
      await evaluate(mPage, `window.setLines(["aaabbb"])`);
      check("o/O inserts one break through the model",
        await evaluate(mPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...and the settled document is the text plus exactly one newline",
        await evaluate(mPage, "window.readDriver()"), "aaa\nbbb");
      // THE HOST'S OWN BREAK, end to end: the class is resolved, insertEnter splits the line and
      // insertLineMarker carries the line's attributes onto the new one - the half a text newline
      // cannot express. Then the caret, from the same model.
      await evaluate(mPage, "window.setLines(['aaa','bbb','ccc'])");
      const broke = await evaluate(mPage, `(() => {
        const d = window.driver, el = window.editor;
        const before = d.read(el);
        const n0 = window.driverLog.length;
        const ok = d.insertParagraphAt(el, 7);      // before the last line
        const log = window.driverLog.slice(n0);
        return JSON.stringify({ ok, before, after: d.read(el), viaChangeset: log.includes("changeset") || log.includes("insertData"), refreshed: log.includes("refresh") });
      })()`);
      check("o/O inserts the host's own structural break", JSON.parse(broke).ok, true);
      check("...one newline, in the right place", JSON.parse(broke).after, "aaa\nbbb\n\nccc");
      check("...through the host's own changeset",
        JSON.parse(broke).viaChangeset, true);
      check("...and the host's line refresh ran, so the view follows the model",
        JSON.parse(broke).refreshed, true);
      // THE CARET, in the SAME coordinate system as the text. This is the half that historically
      // could only be bought by breaking the other half.
      check("o/O writes the caret in the host's own coordinates",
        await evaluate(mPage, `window.driver.placeExact(window.editor, 4)`), true);
      check("...and the host's caret is exactly where the new line starts",
        await evaluate(mPage, `window.pos().start === 4 && window.pos().len === 0`), true);
      check("...while the document is untouched by the caret write",
        await evaluate(mPage, "window.driver.read(window.editor)"), "aaa\nbbb\n\nccc");
      // NO ENABLE SWITCH. The gesture refuses only when the host's own break primitive cannot be
      // reached, and it says so instead of faking a text newline.
      await evaluate(mPage, `window.setLines(["aaabbb"])`);

      // A stale model must never be trusted for a READ, and it must not dead-end the field: the
      // first live run refused every deletion when the model disagreed and the reporter lost
      // `x` and `dw` for it. Degrading to the pre-0.12 projection is the correct floor.
      await evaluate(mPage, `window.setLines(["aaa","bbb","ccc"]); window.makeStale(); window.reports.length = 0`);
      const beforeStale = await evaluate(mPage, "window.readDriver()");
      check("a stale model is not trusted for a read",
        await evaluate(mPage, "window.readDriver()"), "aaa\nbbb\nccc");
      check("a stale model refuses rather than writing through the view",
        await evaluate(mPage, `window.driver.deleteRange(window.editor, 0, 3)`), false);
      check("...and it says so, naming the zone and both texts",
        await evaluate(mPage, `window.reports.some(r => r.startsWith("lark-range|") && r.includes("stale-model"))`), true);
      try { mPage.close(); } catch { /* ignore */ }
    }
    {
      // The deployed default: the name resolves, the model path is off, and the driver IS the
      // default one — so a payload cannot change a composer by naming it.
      const iPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?inert`);
      await waitFor(iPage, "!!window.ready", 10000);
      await evaluate(iPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(iPage, `window.setLines(["aaa","bbb","ccc"])`);
      const inert = await evaluate(iPage, `window.driver.deleteRange(window.editor, 4, 7)`);
      check("an inert model path is the default driver", inert, true);
      check("...which does not use the host's changeset",
        await evaluate(iPage, `window.driverLog.includes("insertData")`), false);
      try { iPage.close(); } catch { /* ignore */ }
    }
    {
      // THE MARKER LINE: the model carries one character per marked line that the document does
      // not have (`marker: true`, model 23 chars vs field 21 — 2026-12-11 23:02). Without the
      // marker table this reads as a stale model and every edit degrades; with it, the offsets
      // are shifted by one on those lines and the edit is exact.
      const kPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?marker`);
      await waitFor(kPage, "!!window.ready", 10000);
      await evaluate(kPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("a marked line does not become part of the document",
        await evaluate(kPage, "window.readDriver()"), "alpha beta gamma\ndelta");
      check("...and the rulers still agree, through the marker table",
        await evaluate(kPage, "window.map().agree"), true);
      check("...which reports the marker it accounted for",
        await evaluate(kPage, "window.map().markers"), 1);
      check("...while the model text really does carry the extra character",
        await evaluate(kPage, `window.map().raw.includes("*")`), true);
      // The break happens INSIDE the marked line, which is the only case where there are attributes
      // to copy. A line with none must get no insertLineMarker call at all (see below): on the class
      // we can reach, an EMPTY map inserts a literal marker character and poisons the model.
      await evaluate(kPage, `window.setLines(["aaa","bbb","ccc"])`);
      check("a cross-line delete on a marked document is still exact",
        await evaluate(kPage, `window.driver.deleteRange(window.editor, 4, 8)`), true);
      check("...and removes exactly those characters",
        await evaluate(kPage, "window.readDriver()"), "aaa\nccc");
      check("...through the host's own changeset",
        await evaluate(kPage, `window.driverLog.includes("insertData")`), true);
      // THE LIVE 00:51 FAILURE: a delete inside a MARKER-bearing line applied in the model and the
      // document kept the old text, because the line was never rebuilt. Every model write now asks
      // the host to refresh the lines it touched.
      await evaluate(kPage, `window.setLines(["aaa","bbb","ccc","this is a test"]); window.driverLog.length = 0`);
      check("a delete inside a marked line is accepted",
        await evaluate(kPage, `window.driver.deleteRange(window.editor, 17, 20)`), true);
      check("...and the host was asked to rebuild the lines it touched",
        await evaluate(kPage, `window.driverLog.includes("refresh")`), true);
      check("...so the document is the one the model has",
        await evaluate(kPage, "window.readDriver()"), "aaa\nbbb\nccc\nthis a test");
      await evaluate(kPage, `window.setLines(["aaa","ccc"])`);   // back to what the caret cases expect
      // The caret on a marked document: visible 4 is MODEL 5, because the first line carries a
      // marker character the document does not. Both halves move together or neither does.
      check("the exact caret lands in the host's space on a marked line",
        await evaluate(kPage, `window.driver.placeExact(window.editor, 4)`), true);
      check("...at the model offset for visible 4, not visible 4",
        await evaluate(kPage, `JSON.stringify([window.pos().start, window.pos().len, window.map().markers, window.map().agree])`),
        JSON.stringify([5, 0, 1, true]));
      check("...and the caret write went through the host's own selection",
        await evaluate(kPage, `window.reports.some(r => r.startsWith("lark-break|") && r.includes("caret-ok"))`), true);
      check("...with the document untouched", await evaluate(kPage, "window.readDriver()"), "aaa\nccc");
      try { kPage.close(); } catch { /* ignore */ }
    }
    {
      // `o` AND `O` ARE THE SAME GESTURE AT DIFFERENT OFFSETS - and the live host treats them
      // differently in exactly one respect: a break at a LINE START (`O`) cuts inside a line that
      // already carries a marker, while a break at a LINE END (`o`, usually the composer's first
      // line) CUTS THE UNMARKED FIRST LINE AND CREATES A MARKED ONE.
      //
      // Live 2026-12-12 15:34: `o` reported `sameText:true grew:true newMarked:true wantMarked:false`
      // and was restored on every press, while `O` at another offset passed. The content was right
      // every time; the verdict's prediction was wrong. An ADDED marker is the host's structural
      // treatment; only a DROPPED one is a defect.
      const oPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?lmkrnew&clean`);
      await waitFor(oPage, "!!window.ready", 10000);
      await evaluate(oPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("the fixture starts with an UNMARKED first line",
        await evaluate(oPage, `window.map().markers`), 0);
      await evaluate(oPage, `window.setLines(["aaa","bbb","ccc"]); window.reports.length = 0`);
      // `o` ON THE ONLY LINE = a break at the very end of the document, which the host's clamp cannot
      // express: our write lands one cell short, our verdict says ok, and the host then discards the
      // whole composer (live 2026-12-13). Refused until it can be driven through the host's own Return.
      await evaluate(oPage, `window.setLines(["aaa"]); window.reports.length = 0`);
      // `o` ON THE ONLY LINE = a break at the very END of the document. The host allows the trailing
      // line; what it needs is its OWN apply type, or the model gains a line it did not build and the
      // composer is thrown away (live 2026-12-13).
      check("o on the last line lands, through the host's own Return",
        await evaluate(oPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      // The buffer trims a trailing newline by design (the engine adds its own EOL), so the proof that
      // the host really has the trailing line is the HOST's model, not our read.
      check("...and the host's document has the trailing empty line it allows",
        await evaluate(oPage, "window.modelText()"), "aaa\n*\n");
      check("...while the buffer stays the one line it edits",
        await evaluate(oPage, "window.readDriver()"), "aaa");
      check("...carrying the host's own apply type, not a bare apply",
        await evaluate(oPage, `window.driverLog.includes("apply-type:doReturnKey")`), true);
      // back to the document the next case expects (this block interrupted its setup)
      await evaluate(oPage, `window.setLines(["aaa","bbb","ccc"]); window.reports.length = 0`);
      check("o: a break at the END of the unmarked first line lands",
        await evaluate(oPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...with the content exactly one newline longer",
        await evaluate(oPage, "window.readDriver()"), "aaa\n\nbbb\nccc");
      check("...the new line marked by the host, the first one still not",
        await evaluate(oPage, `JSON.stringify([window.map().markers, window.map().raw])`),
        JSON.stringify([1, JSON.stringify("aaa\n*\nbbb\nccc\n")]));
      check("...and no restore was attempted",
        await evaluate(oPage, `window.reports.some(r => r.includes("mismatch"))`), false);
      // `O`, same document: the break cuts a line that already carries a marker, and a DROPPED
      // marker there is still a defect - the claim that must survive this fix.
      await evaluate(oPage, `window.setLines(["aaa","bbb","ccc"]); window.reports.length = 0`);
      check("O: a break at a line START still lands",
        await evaluate(oPage, `window.driver.insertParagraphAt(window.editor, 8)`), true);
      check("...leaving the document it asked for",
        await evaluate(oPage, "window.readDriver()"), "aaa\nbbb\n\nccc");
      try { oPage.close(); } catch { /* ignore */ }
    }
    {
      // A HOST THAT ACCEPTS THE EDIT AND NEVER REPAINTS IT. Live 2026-12-12 01:59:24: `dd` on the
      // whole draft emptied the model (`"*\n"`) while the document kept the text, and from that
      // press on EVERY command refused - the composer was dead until reload. That is the one
      // failure that makes the harness unusable rather than merely limited.
      //
      // A write the screen does not show is not a write: the model goes back to what the user can
      // see, the edit is refused, and the field stays usable.
      const sPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?splitwrite&clean`);
      await waitFor(sPage, "!!window.ready", 10000);
      await evaluate(sPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(sPage, `window.setLines(["aaa","bbb"]); window.reports.length = 0`);
      check("a write the host never repaints is refused",
        await evaluate(sPage, `window.driver.deleteRange(window.editor, 0, 7)`), false);
      check("...the document is the one the user was looking at",
        await evaluate(sPage, "window.readDriver()"), "aaa\nbbb");
      check("...the model was put back on it, and it says so",
        await evaluate(sPage, `JSON.stringify([window.map().agree, window.reports.some(r => r.startsWith("lark-range|") && r.includes("write-reverted") && r.includes('"healed":true'))])`),
        JSON.stringify([true, true]));
      check("...so the very next command works instead of refusing forever",
        await evaluate(sPage, `window.driver.deleteRange(window.editor, 0, 1)`), true);
      check("...and removes exactly what it asked for",
        await evaluate(sPage, "window.readDriver()"), "aa\nbbb");
      check("the driver can be asked to put the host back on its document",
        await evaluate(sPage, `typeof window.driver.reconcile`), "function");
      try { sPage.close(); } catch { /* ignore */ }
    }
    {
      // THE EMPTY-STATE HINT IS NOT THE DOCUMENT.
      //
      // Live 2026-12-13: after a `dd` emptied the composer, the host painted its hint
      // ("24小时内回应，哪怕先发个…") inside the field and we read it back as a 17-character draft, so
      // an empty box looked full and the engine held a sentence it could not edit. The host marks the
      // hint on the container with `data-placeholder` and removes it the moment the editor is not
      // empty, so the attribute is the reliable test.
      const hPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?placeholder&clean`);
      await waitFor(hPage, "!!window.ready", 10000);
      await evaluate(hPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(hPage, `window.setLines([""])`);
      check("the host really is showing its hint in the field",
        await evaluate(hPage, `document.getElementById("editor").textContent.includes("24小时内回应")`), true);
      check("...and an empty field reads as EMPTY, not as the hint",
        await evaluate(hPage, "window.readDriver()"), "");
      check("...which the rulers agree on", await evaluate(hPage, "window.map().agree"), true);
      check("...so the first character typed lands at 0",
        await evaluate(hPage, `window.driver.insertTextAt(window.editor, 0, "hi")`), true);
      check("...leaving exactly that text", await evaluate(hPage, "window.readDriver()"), "hi");
      check("...and the host removed its hint", await evaluate(hPage, `document.getElementById("editor").hasAttribute("data-placeholder")`), false);
      // THE SAME ON A HOST THAT PADS AN EMPTY FIELD WITH A NON-EDITABLE WRAPPER: one `<br>` inside
      // `contenteditable="false"` is layout, not a character, and it must not read as U+FFFC.
      const padPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?padempty&clean`);
      await waitFor(padPage, "!!window.ready", 10000);
      await evaluate(padPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(padPage, `window.setLines([""])`);
      check("an empty field padded with a non-editable wrapper reads as EMPTY",
        await evaluate(padPage, "window.readDriver()"), "");
      check("...and the padding is not counted as an atom", await evaluate(padPage, `window.map().agree`), true);
      try { hPage.close(); } catch { /* ignore */ }
    }
    {
      // A LATE REVERT. The host repaints, then puts its own document back, and only the adapter's
      // 80 ms / 1200 ms verify sees it - live 2026-12-13 01:08:52: one `dd`, and then NOTHING worked
      // until the field was reloaded, because the model kept an edit the screen no longer had.
      // `reconcile` is what the adapter calls on that path, and it has to leave the field USABLE.
      const pPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?clean`);
      await waitFor(pPage, "!!window.ready", 10000);
      await evaluate(pPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(pPage, `window.setLines(["aaa","bbb","ccc"]); window.makeStale(); window.reports.length = 0`);
      check("a model that kept an edit the screen dropped can be healed",
        await evaluate(pPage, `window.driver.reconcile(window.editor, window.readDriver())`), true);
      check("...leaving the rulers in agreement again",
        await evaluate(pPage, "window.map().agree"), true);
      check("...and the next command works instead of refusing forever",
        await evaluate(pPage, `window.driver.deleteRange(window.editor, 0, 1)`), true);
      check("...on the document the user can see",
        await evaluate(pPage, "window.readDriver()"), "aa\nbbb\nccc");
      check("...and the beacon says it healed",
        await evaluate(pPage, `window.reports.some(r => r.startsWith("lark-range|") && r.includes("reconciled") && r.includes('"healed":true'))`), true);
      try { pPage.close(); } catch { /* ignore */ }
    }
    {
      // AN @MENTION IS ONE CHARACTER IN THE DOCUMENT WE EDIT.
      //
      // Live 2026-12-12 00:33: the view read `test @Lifu Tang test ` and the model `test   test ` -
      // one cell for a ten-character name. Every offset after a mention was therefore wrong, the two
      // rulers disagreed, and EVERY edit in the field refused, `dd` on an unrelated line included
      // ("dd doesn't work anywhere"). The rule: an atom is one buffer character, on both sides.
      const aPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?atom&clean`);
      await waitFor(aPage, "!!window.ready", 10000);
      await evaluate(aPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("a mention is ONE character in the document we edit, and it is NOT blank",
        await evaluate(aPage, "window.readDriver()"), "test \uFFFC test \nsecond");
      check("...so the rulers agree and edits are not refused",
        await evaluate(aPage, "window.map().agree"), true);
      check("...and the atom is measured, not guessed",
        await evaluate(aPage, `window.map().own.includes("@Lifu Tang")`), false);
      // THE COMMAND THAT WAS BROKEN EVERYWHERE: a line delete in a draft that contains a mention.
      await evaluate(aPage, `window.reports.length = 0`);
      check("dd deletes a line in a draft that contains a mention",
        await evaluate(aPage, `window.driver.deleteRange(window.editor, 0, 13)`), true);
      check("...leaving the rest of the document", await evaluate(aPage, "window.readDriver()"), "second");
      check("...through the host's own changeset, not a refusal",
        await evaluate(aPage, `window.reports.some(r => r.startsWith("lark-range|") && r.includes("model-refused"))`), false);
      // ONE CHARACTER OF ATOM: x on the cell deletes the cell (the host's own behaviour), and the
      // offsets after it stay aligned because the buffer never counted the name.
      await evaluate(aPage, `window.setLines(["test   test ", "second"]); window.reports.length = 0`);
      check("x on the atom deletes exactly that cell",
        await evaluate(aPage, `window.driver.deleteRange(window.editor, 5, 6)`), true);
      check("...and the rest of the line survives", await evaluate(aPage, "window.readDriver()"), "test  test \nsecond");
      // The browser's flat space still counts the rendered name, so the caret has to be translated.
      check("the caret maps across a mention, in both directions",
        await evaluate(aPage, `(() => { window.driver.place(window.editor, 8); return window.driver.cursor(window.editor); })()`), 8);
      // THE COMMAND THAT BROKE: a word motion must not treat the atom as a gap and delete through it.
      await evaluate(aPage, `window.setLines(["test   test ", "second"]); window.reports.length = 0`);
      check("a five-character delete at the start of the line lands",
        await evaluate(aPage, `window.driver.deleteRange(window.editor, 0, 5)`), true);
      // Exactly five characters are gone and the atom's CELL survives - which is the whole point of it
      // being one non-blank character: a word motion cannot sweep it up with the word before it.
      check("...removing exactly those five characters, not the mention with them",
        await evaluate(aPage, "window.modelText()"), "  test \nsecond\n");
      // A MENTION MUST NEVER BE REWRITTEN AS TEXT. The healing path re-seeds the host from the buffer,
      // and the buffer shows an atom as U+FFFC - writing that back turns the mention into a literal
      // placeholder in the user's draft ("at-mention becomes ￼", live 2026-12-13). The heal refuses on
      // a document that holds atoms, and says so.
      const adPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?atom&clean`);
      await waitFor(adPage, "!!window.ready", 10000);
      await evaluate(adPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(adPage, `window.setLines(["test   test ", "second"]); window.makeStale(); window.reports.length = 0`);
      check("the heal refuses to rewrite a document that holds a mention",
        await evaluate(adPage, `window.driver.reconcile(window.editor, "test \\uFFFC test \\nsecond")`), false);
      check("...and says why", await evaluate(adPage, `window.reports.some(r => r.includes("atom-document"))`), true);
      check("...leaving the host's own document free of U+FFFC",
        await evaluate(adPage, `window.modelText().includes("\\uFFFC")`), false);
      check("...and the mention element still there",
        await evaluate(adPage, `!!document.querySelector("[data-meta-block-props]")`), true);
      // ...AND THE TEXT ITSELF: after a `ggdG` the chip is GONE from the DOM, so the atom map is empty
      // while the buffer still reads U+FFFC. Writing that back as text is how a ￼ ended up in a draft
      // (live 2026-12-13 03:10:35: actual "￼", then "reconciled healed:true len:1").
      await evaluate(adPage, `window.setLines(["a", "b"]); window.reports.length = 0`);
      check("a re-seed carrying the buffer's placeholder is refused",
        await evaluate(adPage, `window.driver.reconcile(window.editor, "x \\uFFFC y")`), false);
      check("...and says why", await evaluate(adPage, `window.reports.some(r => r.includes("atom-document"))`), true);
      check("...leaving the host's document untouched",
        await evaluate(adPage, `window.modelText()`), "a\nb\n");
      // The same character cannot go in the other direction either: `p` after yanking a line that held
      // a mention has U+FFFC in the register, and typing it would put a placeholder in the draft.
      check("pasting the buffer's placeholder is refused, not written",
        await evaluate(adPage, `window.driver.insertTextAt(window.editor, 0, "x \\uFFFC")`), false);
      check("...and the document is untouched", await evaluate(adPage, `window.modelText()`), "a\nb\n");
      // ...BUT A LITERAL U+FFFC IN THE DOCUMENT IS CONTENT. A draft damaged by an older build carries one
      // as a character, and refusing every write there wedges the composer for good (live 2026-12-13
      // 03:20: the model and the view both held "￼   " and nothing could be edited).
      await evaluate(adPage, `window.setLines(["a\\uFFFCb", "second"]); window.reports.length = 0`);
      check("a document carrying a literal U+FFFC reads as itself",
        await evaluate(adPage, "window.readDriver()"), "a\uFFFCb\nsecond");
      check("...and a re-seed carrying that same character is allowed",
        await evaluate(adPage, `window.driver.reconcile(window.editor, "a\\uFFFCb\\nsecond")`), true);
      check("...and an edit in that document still lands",
        await evaluate(adPage, `window.driver.deleteRange(window.editor, 0, 1)`), true);
      // `:q` HANDS THE FIELD BACK, AND IT HANDS IT BACK CLEAN. A field released with our buffer's
      // placeholder written into it is abandoned, not released (live 2026-12-13: characters nobody
      // could edit). The driver scrubs on the way out, through the host when the zone is alive.
      await evaluate(adPage, `window.setLines(["a\\uFFFCb", "second"]); window.reports.length = 0`);
      check("the driver scrubs the placeholder out of the document",
        await evaluate(adPage, `JSON.stringify(window.driver.scrub(window.editor))`),
        JSON.stringify({ ok: true, why: "scrubbed", live: true, removed: 1, len: 9 }));
      check("...leaving the rest of the text", await evaluate(adPage, "window.modelText()"), "ab\nsecond\n");
      check("...and :q is wired to it",
        await evaluate(adPage, `typeof window.handle?.adapter?.driver?.scrub`), "function");
      // A BREAK MUST NOT EAT A MENTION. Lark will not let a cell be edited in pieces, and `o` at the
      // END of a line holding one loses the cell in the model while the view keeps the chip - which is
      // what then leaves the widget unusable (live 2026-12-13). The verdict counts atoms across the
      // break, and the repair refuses to rewrite a document that holds one.
      await evaluate(adPage, `window.setLines(["test   test ", "second"]); window.reports.length = 0`);
      const atomsBefore = await evaluate(adPage, `document.querySelectorAll("[data-meta-block-props]").length`);
      await evaluate(adPage, `window.driver.insertParagraphAt(window.editor, 11)`);   // end of the mention line
      check("a break at the end of a mention line never loses the mention",
        await evaluate(adPage, `document.querySelectorAll("[data-meta-block-props]").length`), atomsBefore);
      check("...and the rulers still agree afterwards", await evaluate(adPage, "window.map().agree"), true);
      // THE DOUBLED VIEW: the host left its replaced render in the root, so reading it returns the
      // whole document TWICE and every o/O refused with no-agreement (live 2026-12-13 02:44).
      const dPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?doubled&clean`);
      await waitFor(dPage, "!!window.ready", 10000);
      await evaluate(dPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("the root really is rendering the document twice",
        await evaluate(dPage, `(document.getElementById("editor").textContent.match(/alpha beta gamma/g) || []).length`), 2);
      check("...and the document we edit is the model's, once",
        await evaluate(dPage, "window.readDriver()"), "alpha beta gamma\ndelta");
      check("...which the rulers agree on", await evaluate(dPage, "window.map().agree"), true);
      await evaluate(dPage, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("o/O lands on a host that renders the document twice",
        await evaluate(dPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...producing the text plus one newline, once",
        await evaluate(dPage, "window.readDriver()"), "aaa\nbbb");
      check("...and the beacon says it was the doubled view",
        await evaluate(dPage, `window.reports.some(r => r.includes("dom-doubled"))`), true);
      try { aPage.close(); } catch { /* ignore */ }
      // THE LIVE 01:51 SHAPE: `own: null` - this composer exposes no line list at all, so the collapse
      // has to happen in the ROOT's flat text too. Without it the buffer holds the rendered name, the
      // rulers disagree, and every deletion in the draft is refused (x, dw and dd alike).
      const n2Page = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?atom&nonode&clean`);
      await waitFor(n2Page, "!!window.ready", 10000);
      await evaluate(n2Page, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("a host with no line list says so", await evaluate(n2Page, `window.map().own === null`), true);
      check("...and a mention is still ONE character in the document",
        await evaluate(n2Page, "window.readDriver()"), "test \uFFFC test \nsecond");
      check("...so the rulers still agree", await evaluate(n2Page, "window.map().agree"), true);
      check("...and x on the atom still deletes that cell",
        await evaluate(n2Page, `window.driver.deleteRange(window.editor, 5, 6)`), true);
      check("...leaving the rest of the line", await evaluate(n2Page, "window.readDriver()"), "test  test \nsecond");
      check("...and dd works in that draft too",
        await evaluate(n2Page, `(() => { window.setLines(["test   test ", "second"]); return window.driver.deleteRange(window.editor, 0, 13); })()`), true);
      check("...leaving only the next line", await evaluate(n2Page, "window.readDriver()"), "second");
    }
    {
      // THE BAN, pinned. A host that answers one newline with two produces a different document;
      // the screen can look fine while the model is wrong, so the verdict has to come from the
      // model and the model has to be put back. This is the case o/O was taken out of service for.
      const qPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?noisy`);
      await waitFor(qPage, "!!window.ready", 10000);
      await evaluate(qPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(qPage, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("a break the host turns into a different document is refused",
        await evaluate(qPage, `window.driver.insertParagraphAt(window.editor, 3)`), false);
      check("...the HOST's model is put back, not just the screen",
        await evaluate(qPage, "window.modelText()"), "aaabbb\n");
      check("...and the document reads as it did before the gesture",
        await evaluate(qPage, "window.readDriver()"), "aaabbb");
      check("...and it says that it restored",
        await evaluate(qPage, `window.reports.some(r => r.startsWith("lark-break|") && r.includes("mismatch-restored"))`), true);
      try { qPage.close(); } catch { /* ignore */ }
    }
    {
      // LARK DROPS THE RENDERED TREE. The model is the truth and the DOM is only a representation,
      // so after this the adapter holds a discarded node: reads must come from the model, edits
      // must land in the model, and nothing may be written into the dead tree (that is the
      // duplicated edit box Lark does not acknowledge).
      const dPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel`);
      await waitFor(dPage, "!!window.ready", 10000);
      await evaluate(dPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(dPage, `window.setLines(["aaa","bbb","ccc"]); window.detachNode(); window.reports.length = 0`);
      check("the discarded node is reported, not trusted",
        await evaluate(dPage, "window.map().nodeLive"), false);
      // The host renders a NEW tree for new content; the dead one keeps the old text. A read that
      // fell back to the node would return the old draft.
      await evaluate(dPage, `window.setLines(["new","text"])`);
      check("the model is the document once the node is gone",
        await evaluate(dPage, "window.readDriver()"), "new\ntext");
      check("an edit still lands through the model",
        await evaluate(dPage, `window.driver.deleteRange(window.editor, 0, 4)`), true);
      check("...and the discarded tree was not written to",
        await evaluate(dPage, "window.deadText()"), "aaabbbccc");
      check("...nor did the driver fall back to a projection",
        await evaluate(dPage, `window.reports.some(r => r.startsWith("lark-range|"))`), false);
      check("...while the live document has the edit",
        await evaluate(dPage, "window.modelText()"), "text\n");
      try { dPage.close(); } catch { /* ignore */ }
    }
    {
      // THE DEBOUNCE WINDOW. The user typed; the DOM has it; the model does not until the host flushes.
      // A command pressed in that window must flush first, not refuse.
      const gPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?lag&clean`);
      await waitFor(gPage, "!!window.ready", 10000);
      await evaluate(gPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(gPage, `window.setLines(["aaa"]); window.reports.length = 0`);
      await evaluate(gPage, `window.typeAhead(["aaa","bbb"])`);
      check("the flush consumed the host queue, so the model caught up",
        await evaluate(gPage, `(() => { const m = window.map(); return JSON.stringify([window.__typed === null, m.agree, window.readDriver(), m.raw]); })()`),
        JSON.stringify([true, true, "aaa\nbbb", JSON.stringify("aaa\nbbb\n")]));
      check("a break in that window still lands (the host's queue is flushed first)",
        await evaluate(gPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...on the typed text, not the stale model",
        await evaluate(gPage, "window.readDriver()"), "aaa\n\nbbb");
      check("...and the beacon says it was ok",
        await evaluate(gPage, `window.reports.some(r => r.startsWith("lark-break|") && r.includes('"fixed":"ok"'))`), true);
      try { gPage.close(); } catch { /* ignore */ }
    }
    {
      // THE QUOTED REPLY. Lark's reply composer renders the quoted message INSIDE the same editor
      // root, above the draft, and the host filters it out of its own line list. `getFlatText(el)`
      // counts it, so the agreement gate could never pass and the buffer fused quote + draft.
      // Live 2026-12-12: every o/O refusal was `dom = quote + model`, to the character.
      const QUOTE = "%20%20This%20is%20the%20quoted%20message%0Aand%20a%20second%20line";
      const qPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?quote=${QUOTE}&clean`);
      await waitFor(qPage, "!!window.ready", 10000);
      await evaluate(qPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("the composer root carries the quote in its flat text",
        await evaluate(qPage, `window.map().dom.includes("quoted message")`), true);
      check("...and the host's own line list does not",
        await evaluate(qPage, `window.map().own.includes("quoted message")`), false);
      check("...so the model still describes the field",
        await evaluate(qPage, `window.map().agree`), true);
      check("...and the chrome above the draft is measured, not guessed",
        await evaluate(qPage, `window.map().chrome > 0`), true);
      check("a quoted composer reads as the DRAFT, without the quote",
        await evaluate(qPage, "window.readDriver()"), "alpha beta gamma\ndelta");
      // The gesture that cost two evenings, in the composer where it was actually failing.
      await evaluate(qPage, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("o/O lands in a composer that renders a quote",
        await evaluate(qPage, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...producing the text plus one newline, and no quote",
        await evaluate(qPage, "window.readDriver()"), "aaa\nbbb");
      check("...and the beacon says ok, not no-agreement",
        await evaluate(qPage, `window.reports.some(r => r.startsWith("lark-break|") && r.includes('"fixed":"ok"'))`), true);
      // An edit through the model must not touch the chrome.
      await evaluate(qPage, `window.setLines(["aaa","bbb","ccc"])`);
      check("a delete in a quoted composer goes through the host",
        await evaluate(qPage, `window.driver.deleteRange(window.editor, 4, 7)`), true);
      check("...and removes exactly those characters", await evaluate(qPage, "window.readDriver()"), "aaa\n\nccc");
      check("...while the quote is still rendered",
        await evaluate(qPage, `document.querySelector(".msg-quote").textContent.includes("quoted message")`), true);
      // The caret lives in the buffer's space: place() must translate it back into the root's.
      check("the caret is written in the draft, not in the quote",
        await evaluate(qPage, `(() => { window.driver.place(window.editor, 4); return window.driver.cursor(window.editor); })()`), 4);
      try { qPage.close(); } catch { /* ignore */ }
    }
    {
      // The same composer on a build with MARKERS, which is what the live one has. The marker
      // table and the chrome offset have to compose: one strips a per-line cell, the other skips
      // the root's chrome.
      const QUOTE2 = "quoted";
      const kPage2 = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?quote=${QUOTE2}&marker&clean`);
      await waitFor(kPage2, "!!window.ready", 10000);
      await evaluate(kPage2, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("a marked, quoted composer still agrees",
        await evaluate(kPage2, `window.map().agree`), true);
      check("...and the markers are counted", await evaluate(kPage2, `window.map().markers > 0`), true);
      await evaluate(kPage2, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("o/O lands on a marked line in a quoted composer",
        await evaluate(kPage2, `window.driver.insertParagraphAt(window.editor, 3)`), true);
      check("...with the new line carrying the source line's marker",
        await evaluate(kPage2, `window.map().markers`), 2);
      try { kPage2.close(); } catch { /* ignore */ }
    }
    {
      // A build WITHOUT the host's line list: nothing to compare against but the root, so the
      // quote is indistinguishable from the draft. This is the pre-fix behaviour, kept visible on
      // purpose — it is the floor, not an acceptable end state.
      const nPage3 = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?quote=quoted&nonode&clean`);
      await waitFor(nPage3, "!!window.ready", 10000);
      await evaluate(nPage3, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("with no line list there is no own-text to compare",
        await evaluate(nPage3, `window.map().own === null`), true);
      await evaluate(nPage3, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("...so a quoted composer refuses, and says both texts",
        await evaluate(nPage3, `(() => {
          const ok = window.driver.insertParagraphAt(window.editor, 3);
          return !ok && window.reports.some(r => r.startsWith("lark-break|") && r.includes("no-agreement"));
        })()`), true);
      try { nPage3.close(); } catch { /* ignore */ }
    }
    {
      // A build with no reachable insertEnter class: refuse, do not substitute a text newline, and
      // say which routes were tried.
      const aPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?noapi`);
      await waitFor(aPage, "!!window.ready", 10000);
      await evaluate(aPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      await evaluate(aPage, `window.setLines(["aaabbb"]); window.reports.length = 0`);
      check("with no reachable break primitive the gesture is refused",
        await evaluate(aPage, `window.driver.insertParagraphAt(window.editor, 3)`), false);
      check("...the document is untouched", await evaluate(aPage, "window.readDriver()"), "aaabbb");
      check("...and the beacon names the routes it tried",
        await evaluate(aPage, `window.reports.some(r => r.startsWith("lark-break|") && r.includes("no-structural-api"))`), true);
      try { aPage.close(); } catch { /* ignore */ }
    }
    {
      // A model whose last line has NO terminator: the host cannot express "one past the last
      // character", so the clamp shortens a range that ends there. The driver must refuse that
      // shape rather than silently eating a character — which is exactly why the clamp is
      // checked and not assumed. (The live map settles which shape the real composer uses.)
      const nPage2 = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?noEol`);
      await waitFor(nPage2, "!!window.ready", 10000);
      await evaluate(nPage2, `document.getElementById("editor").focus()`);
      await sleep(120);
      await evaluate(nPage2, `window.setLines(["aaa","bbb","ccc"])`);
      check("a range the host cannot express is refused",
        await evaluate(nPage2, `window.driver.deleteRange(window.editor, 10, 11)`), false);
      check("...and the last character survives",
        await evaluate(nPage2, "window.readDriver()"), "aaa\nbbb\nccc");
      check("...while an expressible cross-line range still lands",
        await evaluate(nPage2, `window.driver.deleteRange(window.editor, 4, 8)`), true);
      check("...exactly", await evaluate(nPage2, "window.readDriver()"), "aaa\nccc");
      try { nPage2.close(); } catch { /* ignore */ }
    }

    // o / O: the host owns the paragraph break, and the model path must not fake it. A
    // newline pushed through insertData lands as a CHARACTER, so the adapter's read-back does
    // not see the block it asked for, tries "mid-block split needs two", and inserts a second
    // one - which is the "messed up the text area" report from 2026-12-11.
    {
      const oPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkdriver`);
      await waitFor(oPage, "!!window.ready", 10000);
      await evaluate(oPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      const lines = () => evaluate(oPage, `window.handle.adapter.engine.hostText.split("\\n").length`);
      const before = await lines();
      await typeKeys(oPage, "<Escape>");
      await sleep(80);
      await typeKeys(oPage, "o");
      await sleep(250);
      // A MODEL host never gets o/O completed as text: the newline would be a view-level edit that
      // the host is free to repaint away. Refused beats half-right.
      check("o is refused on a model host, never completed as text", await lines(), before);
      // The diff that follows a structural edit may legitimately go through the model (it is a
      // text change); what must NOT happen is the paragraph break itself being faked, which is
      // what produced two breaks and a mangled composer. So assert the text is stable instead.
      const once = await evaluate(oPage, `window.handle.adapter.engine.hostText`);
      await sleep(250);
      check("...and the text settles instead of growing a second break",
        await evaluate(oPage, `window.handle.adapter.engine.hostText`), once);
      try { oPage.close(); } catch { /* ignore */ }
    }

    // The trailing empty blocks Lark keeps must NOT become part of the document.
    {
      const tPage = await openPage(chromePort, `http://127.0.0.1:${port}/larktrail`);
      await waitFor(tPage, "!!window.ready", 10000);
      await evaluate(tPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("empty trailing blocks are not part of the document",
        await evaluate(tPage, `window.handle.adapter.engine.hostText`), "aaaaaa\nbbbbbb\ncccccc");
      // Put the caret at the end of the last real line, then Escape: vim moves it one left,
      // onto the last character. Before the trim this landed on a phantom line instead.
      await evaluate(tPage, `window.handle.adapter.driver.place(window.editor, 20)`);
      await sleep(120);
      await typeKeys(tPage, "<Escape>");
      await sleep(180);
      check("Escape lands on the last character of the last real line",
        await evaluate(tPage, `window.handle.adapter.engine.cursor`), 19);
      check("...and the document caret agrees with it",
        await evaluate(tPage, `window.handle.adapter.driver.cursor(window.editor)`), 19);
      // o/O: the adapter asks for the paragraph break TWICE when its read-back disagrees
      // ("mid-block split needs two"). In this host the first call already made the line, so
      // the second produced two empty lines above the cursor. The driver now treats an
      // immediate repeat at the same anchor as satisfied.
      await evaluate(tPage, `(() => {
        const d = window.handle.adapter.driver, el = window.editor;
        d.insertParagraphAt(el, 4);      // the first call: one line
        d.insertParagraphAt(el, 4);      // the adapter's second call: must be a no-op
        return true;
      })()`);
      await sleep(150);
      check("o/O asks for one break and gets exactly one",
        await evaluate(tPage, `window.handle.adapter.engine.hostText.split("\\n").length`), 4);
      // The delayed re-place must never yank a caret the user has moved in the meantime.
      await evaluate(tPage, `(() => {
        const d = window.handle.adapter.driver, el = window.editor;
        d.insertParagraphAt(el, 5);        // schedules a write at 5 on a later tick
        d.insertTextAt(el, 0, "X");        // ...but the document changes first
        return true;
      })()`);
      await sleep(140);
      check("a delayed caret write is dropped when the text changed meanwhile",
        await evaluate(tPage, `window.handle.adapter.driver.cursor(window.editor) !== 5`), true);
      try { tPage.close(); } catch { /* ignore */ }
    }

    // The witness for why the driver fires `selectionchange`: the same host, the same edit,
    // WITHOUT the sync — the range silently becomes the stale one the host still holds.
    {
      const wPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkdriver`);
      await waitFor(wPage, "!!window.ready", 10000);
      await sleep(150);
      // Project [0,6) and edit with no sync: the host still holds (0,0), so "ZZ" is INSERTED
      // at 0 and "alpha " survives untouched. Nothing is deleted, nothing is replaced.
      const witness = await evaluate(wPage, `window.__noSyncEdit(0, 6, "ZZ")`);
      check("without the sync the edit lands on the host's stale range",
        witness, "ZZalpha beta gamma\ndelta");
      try { wPage.close(); } catch { /* ignore */ }
    }

    // ---- a silent host clear must not be undone by a click or a focus ---------
    {
      const aPage = await openPage(chromePort, `http://127.0.0.1:${port}/adopt`);
      await waitFor(aPage, "!!window.ready", 10000);
      await evaluate(aPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      const box = await evaluate(aPage, `(() => {
        const r = document.getElementById("editor").getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);

      // OUT of focus and back: the document is the truth on entry.
      await evaluate(aPage, "window.silentClear()");
      await sleep(60);
      check("a silent clear changes the document, not the buffer",
        await evaluate(aPage, "window.handle.engine.hostText"), "alpha beta gamma\ndelta");
      await evaluate(aPage, `document.getElementById("other").focus()`);
      await sleep(80);
      await evaluate(aPage, `document.getElementById("editor").focus()`);
      await sleep(150);
      check("coming back into the field adopts the document",
        await evaluate(aPage, "window.handle.engine.hostText"), "");
      check("...and the cleared text is NOT written back", await evaluate(aPage, "window.flat()"), "");

      // The click shape, and the NORMAL mode is the point: the field is in NORMAL (Escape,
      // or the blur that fed one), the host clears silently, and the click is the only event
      // left. This is the reported sequence — and the click used to write the buffer back.
      await typeKeys(aPage, "second message");
      await sleep(150);
      await typeKeys(aPage, "<Escape>");
      await sleep(150);
      check("the field is in NORMAL before the click",
        await evaluate(aPage, "window.handle.engine.mode"), "NORMAL");
      await evaluate(aPage, "window.silentClear()");
      await sleep(60);
      await aPage.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await aPage.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await sleep(250);
      check("a click after a silent clear does not restore the text", await evaluate(aPage, "window.flat()"), "");
      check("...and the buffer agrees with the document",
        await evaluate(aPage, "window.handle.engine.hostText"), "");
      check("...still in NORMAL, the branch that used to write",
        await evaluate(aPage, "window.handle.engine.mode"), "NORMAL");
      try { aPage.close(); } catch { /* ignore */ }
    }
    {
      // A FIELD THE HOST THROWS AWAY IS NO LONGER OURS.
      //
      // Lark replaces the whole composer element when the input is cleared. A detached node still
      // reports `isContentEditable`, so the old condition never fired: our hooks kept answering on a
      // dead tree and the host grew a second widget beside the ghost (measured 2026-12-13). The test
      // is `isConnected`, checked before anything else in both entry points.
      const gPage = await openPage(chromePort, `http://127.0.0.1:${port}/ce`);
      await waitFor(gPage, "!!window.ready", 10000);
      await evaluate(gPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      check("a field is live to begin with", await evaluate(gPage, "window.handle.adapter._isOurs()"), true);
      // DISPOSED, NOT DETACHED: the element is still in the page and still contenteditable, and only
      // the host's own zone state says the field is gone (Lark replaces the composer this way).
      const zPage = await openPage(chromePort, `http://127.0.0.1:${port}/larkmodel?clean`);
      await waitFor(zPage, "!!window.ready", 10000);
      await evaluate(zPage, `document.getElementById("editor").focus()`);
      await sleep(120);
      check("the driver says a live composer is live", await evaluate(zPage, `window.driver.isLive(window.editor)`), true);
      await evaluate(zPage, `window.disposeZone()`);
      check("...and a composer whose zone the host dropped is NOT live",
        await evaluate(zPage, `window.driver.isLive(window.editor)`), false);
      try { zPage.close(); } catch { /* ignore */ }
      await evaluate(gPage, `(() => {
        const el = document.getElementById("editor");
        el.remove();
        document.dispatchEvent(new Event("selectionchange"));
        return true;
      })()`);
      await sleep(120);
      check("...and lets go the moment the host removes it",
        await evaluate(gPage, "window.handle.adapter._destroyed === true"), true);
      check("...so its own liveness test now says no", await evaluate(gPage, "window.handle.adapter._isOurs()"), false);
      try { gPage.close(); } catch { /* ignore */ }
    }

  } finally {
    try { page?.close(); } catch { /* ignore */ }
    child.kill("SIGKILL");
    server.close();
  }

  console.log(`\n  ${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} passed, ${fail} failed\x1b[0m`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});
