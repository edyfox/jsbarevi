#!/usr/bin/env node
// The Lark seam payload.
//
// Lark on Linux is not Electron: the extension system and devtools are compiled out of
// `liblark.so`, and the UI is served from a custom scheme (`native-resource://`), so no
// content-script match pattern can ever apply. The only seam is the asar entry every
// shell loads — `resource.asar → js/after-js-load.js` — which
// `_local/bin/lark-ext-patch` appends to and rebuilds with its asar integrity
// recomputed. See `_local/scratchpad/ext-injection/lark.md`.
//
// This tool produces THAT payload for jsbarevi: the packaged content script (bundled by
// the same tool that packs the Chrome extension, so the two cannot drift) plus the three
// things the extension supplied through its own machinery:
//
//   * a host gate — the script loads in all ~340 Lark shells and the Docs/Bitable
//     editors are contenteditable too, so only the chat composer is ours. The content
//     script asks `globalThis.jsbareviHostGate`;
//   * the `blur()` patch the extension ships as a MAIN-world file. Here we ARE the page
//     world, so it needs no separate content script;
//   * a beacon — there is no devtools and no extension console to read a diagnostic
//     from, so the gate is tuned against what Lark actually focuses. Same beacon and
//     same config file as the Input Vim payload had, so retuning still needs no
//     re-patch and no sudo.
//
// Settings need no `chrome.storage` shim: with no `chrome.*` at all the content script
// already falls back to its own defaults plus `localStorage["jsbarevi:settings"]` — the
// path Electron hosts proved. `:e` will usually be refused by Lark's CSP (a page on a
// custom scheme may not fetch `http://127.0.0.1`); the engine is the point, and the
// status line says so rather than failing silently.
//
//   node tools/lark-payload.mjs                       # build dist/lark-payload.js
//   node tools/lark-payload.mjs --print-install       # …and print the install command

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bundleHarnessEntry, blurGuardSource } from "./bundle-content.mjs";
import { harnessVersion, engineVersion, readPackage as readHarnessPackage } from "./harness-version.mjs";
import { currentBuild } from "./build-id.mjs";
import { violations, describe } from "./check-separation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "dist", "lark-payload.js");
const CONFIG = path.join(ROOT, "..", "..", "_local", "scratchpad", "ext-injection", "config", "lark.json");
// Overridable so a TEST never inherits the developer machine's live beacon. That is not
// hypothetical: flipping `driverEdits` in the running config turned a green payload test red,
// because the live config overrode the one the test had baked in.
const BEACON = process.env.LARK_BEACON || "http://127.0.0.1:8765";
const DEFAULT_CONFIG = {
  enabled: true, gateSelector: "[class*=chat]", logFocus: true,
  // Which write path this host needs. `lark` = apply the change through editor-kit's own
  // changeset (src/adapters/lark-driver.js). The driver is INERT until `driverEdits` is
  // true, so naming it here cannot change what the composer does today.
  driver: "lark",
  driverEdits: false,
  // Measure the edit path in the live host (F10, or "auto" on first focus). Mutates the
  // composer, so it refuses to run on a composer that already has text in it.
  probeEdits: false,
};

const args = process.argv.slice(2);
const printInstall = args.includes("--print-install");

function config() {
  const cfg = { ...DEFAULT_CONFIG };
  for (const candidate of [process.env.LARK_GATE_CONFIG, CONFIG]) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    try {
      Object.assign(cfg, JSON.parse(fs.readFileSync(candidate, "utf8")));
      break;
    } catch (err) {
      console.error(`lark-payload: ${candidate} unreadable (${err.message}); using defaults`);
    }
  }
  return cfg;
}

/**
 * The gate.
 *
 * Lark chat is the target; Docs, Bitable, calendar and mail are contenteditable too and
 * must keep their own keys. `[class*=chat]` is the selector the Input Vim payload was
 * tuned to against real focused elements, and it stays configurable from the beacon so
 * retuning is a file edit rather than a re-patch.
 *
 * The report is throttled: eligibility is asked on every keydown that lands in an
 * editable we do not own, so an unthrottled beacon would emit one request per keystroke
 * for the whole time someone types in a Lark doc.
 */
function gate(cfg) {
  return `
  // --- activation gate (jsbarevi) -------------------------------------------
  var reported = 0;
  globalThis.jsbareviHostGate = function (el) {
    var CFG = globalThis.__larkVimCfg || ${JSON.stringify(DEFAULT_CONFIG)};
    if (CFG.enabled === false) return false;
    var selector = CFG.gateSelector || "[class*=chat]";
    var host = null;
    try { host = el.closest ? el.closest(selector) : null } catch (e) { host = null }
    if (CFG.logFocus) {
      var now = Date.now();
      if (now - reported > 1000) {
        reported = now;
        report("lark-focus",
          el.tagName + "." + String(el.className || "").slice(0, 60) +
          " | gate=" + selector + " | inChat=" + !!host +
          " | host=" + (host ? String(host.className || "").slice(0, 80) : "-"));
      }
    }
    if (CFG.probeEdits === "auto" && host && !globalThis.__larkVimProbed) {
      // Once per page, a moment after the first eligible focus: the composer has to be
      // empty for the battery to run at all, so the probe refuses rather than guesses.
      globalThis.__larkVimProbed = true;
      setTimeout(function () { try { probeEdits() } catch (e) {} }, 500);
    }
    // ONCE PER PAGE, READ-ONLY: report the ruler the driver is using. The battery cannot run on
    // a composer that holds a draft, and the first two live runs therefore produced NO evidence
    // at all ("F10 does nothing" from the reporter's side, correctly). This reports the zone
    // list, the chosen zone, both texts and the offsets on the first focus, without touching a
    // character, so the diagnosis never depends on an empty composer or on a key press.
    //
    // ...AND AGAIN WHEN THE FIELD HOLDS AN ATOM. A mention is the one shape the model and the DOM
    // cannot be reasoned about from the outside: the model keeps placeholder cells where the view
    // renders a name (live 2026-12-12 01:46). Rather than ask for a special run, the map reports
    // itself the next time the user works with one, throttled, so the evidence arrives during
    // ordinary use. Read-only either way.
    if (host && CFG.driverEdits === true) {
      var atom = false;
      try {
        atom = !!(el.querySelector && el.querySelector('[data-meta-block-props], .editor-kit-mention, [contenteditable="false"], img'));
      } catch (e) { atom = false; }
      var now2 = Date.now();
      var due = !globalThis.__larkVimMapped || (atom && now2 - (globalThis.__larkVimAtomAt || 0) > 5000);
      if (due) {
        globalThis.__larkVimMapped = true;
        if (atom) globalThis.__larkVimAtomAt = now2;
        setTimeout(function () {
          try {
            var map = globalThis.jsbareviHostModel ? globalThis.jsbareviHostModel(el) : null;
            report("lark-model-map", JSON.stringify(map).slice(0, 1700));
          } catch (e) { report("lark-model-map", "threw: " + String(e && e.message || e)); }
        }, 400);
      }
    }
    return !!host;
  };
  report("lark-gated", ${JSON.stringify(cfg.gateSelector)});`;
}

function main() {
  const cfg = config();
  // THE LARK ARTIFACT IS ITS OWN. It is the Lark entry bundled over the shared engine and glue -
  // never the extension's content script, which carries the deny list, chrome.* wiring and the popup
  // protocol this host has no use for.
  const bundled = bundleHarnessEntry("harness/lark/entry.js", { onceGlobal: "__jsbareviLarkPayload", label: "lark" });
  const content = bundled.source;
  const blocker = blurGuardSource();
  const build = currentBuild({ cwd: ROOT, harness: "lark" });

  const cfgPkg = readHarnessPackage(ROOT);
  const larkStamp = `${harnessVersion(cfgPkg, "lark")}+${(build && build.stamp) || "unknown"}`;
  // THE PAYLOAD SHIPS ITS OWN HARNESS ONLY: no deny list, no chrome.* wiring, no popup protocol.
  const foreign = violations(content, "the LARK payload");
  if (foreign.length) {
    throw new Error(`the Lark payload carries the extension harness: ${foreign.map(([n, c]) => `${n} x${c}`).join(", ")}. ${describe("the LARK payload")}`);
  }
  const payload = `/* jsbarevi lark ${larkStamp} (engine ${engineVersion(cfgPkg)}) - Lark harness */
;(function () {
  if (globalThis.__larkVimInjected) return;
  globalThis.__larkVimInjected = true;
  // This payload IS the Lark harness: name it and give it its own number, so :version and the status
  // line report the harness the user is running rather than the extension bundle inside it. A change
  // to this harness bumps harnesses.lark only - the Chrome Web Store version never moves for it.
  globalThis.jsbareviHarness = { name: "lark", version: ${JSON.stringify(harnessVersion(cfgPkg, "lark"))}, engine: ${JSON.stringify(engineVersion(cfgPkg))} };

  var BEACON = ${JSON.stringify(BEACON)};
  var report = function (src, detail) {
    var text = "[lark-ext] " + src + " " + String(detail || "") + " " + location.href.slice(0, 100);
    // disk channel: Lark's own frontend log survives CSP / mixed-content blocks
    try {
      if (globalThis.ShellAPI && ShellAPI.app && ShellAPI.app.log) {
        ShellAPI.app.log({ logModule: "lark-ext", level: 3, message: text });
      }
    } catch (e) {}
    // network channel: beacons + runtime gate config
    try {
      var img = new Image();
      img.src = BEACON + "/beacon?src=" + src + "&u=" + encodeURIComponent(location.href.slice(0, 140)) +
        (detail ? "&d=" + encodeURIComponent(String(detail).slice(0, 900)) : "");
    } catch (e) {}
  };
  report("lark-page", document.title || "");
  // Diagnostics for the ENGINE: when an edit goes wrong in this host we cannot step
  // through, the adapter reports through this sink and it lands in Lark's own log and on
  // the beacon server. Absent anywhere else, so the adapter's call is a no-op there.
  globalThis.__jsbareviReport = report;
  // Hosts whose editor keeps its own model need ONE edit per tick; this is the switch, so
  // trying it costs a config edit and a page load, not a re-patch.
  try {
    Object.defineProperty(globalThis, "__jsbareviDestructiveEdits", {
      get: function () { return !!(globalThis.__larkVimCfg && globalThis.__larkVimCfg.destructiveEdits); },
      configurable: true
    });
  } catch (e) {}
  try {
    Object.defineProperty(globalThis, "__jsbareviSlowEdits", {
      get: function () { return !!(globalThis.__larkVimCfg && globalThis.__larkVimCfg.slowEdits); },
      configurable: true
    });
  } catch (e) {}

  // --- the HOST side of an edit (jsbarevi) --------------------------------------
  //
  // Lark's editor-kit keeps its own document model, and this app refuses DevTools
  // ("DevTools remote debugging is disallowed by the system admin"), so an edit that
  // wedges the composer cannot be watched from outside. Watch it from inside instead:
  // every execCommand the engine issues, every beforeinput the host sees (and whether it
  // cancels it), every input it dispatches, and any exception. Config-gated — one beacon
  // per edit is cheap, but it is not something to leave on.
  var traced = function () {
    var c = globalThis.__larkVimCfg;
    return !!(c && c.trace);
  };
  var fieldNow = function () {
    try {
      var el = document.activeElement || document.querySelector(".innerdocbody");
      var sel = getSelection();
      return {
        text: String((el && (el.innerText || el.textContent)) || "").slice(0, 160),
        kids: el ? el.childNodes.length : -1,
        html: el ? String(el.innerHTML || "").slice(0, 200) : "",
        sel: sel ? (sel.isCollapsed ? "caret@" + sel.anchorOffset : "range " + String(sel).slice(0, 40)) : "-"
      };
    } catch (e) { return { error: String(e) } }
  };
  var nativeExec = document.execCommand;
  document.execCommand = function (cmd) {
    if (!traced()) return nativeExec.apply(document, arguments);
    var before = fieldNow();
    var ok, threw = null;
    try { ok = nativeExec.apply(document, arguments) } catch (e) { threw = String(e); }
    var after = fieldNow();
    // Short fields FIRST, html last: report() truncates, and a truncated record whose
    // first fields are still readable is worth more than one that ends mid-html.
    report("lark-exec", JSON.stringify({
      cmd: cmd, arg: arguments[1], ok: ok === undefined ? null : ok, threw: threw,
      changed: before.text !== after.text,
      from: before.text, to: after.text, sel: before.sel + ">" + after.sel,
      kids: before.kids + ">" + after.kids, html: after.html
    }));
    if (threw) throw threw;
    return ok;
  };
  document.addEventListener("beforeinput", function (e) {
    if (!traced()) return;
    var it = e.inputType, cancelable = e.cancelable;
    setTimeout(function () {
      report("lark-beforeinput", JSON.stringify({ it: it, data: e.data === null ? null : String(e.data || "").slice(0, 40), cancelable: cancelable, cancelled: e.defaultPrevented }));
    }, 0);
  }, true);
  document.addEventListener("input", function (e) {
    if (!traced()) return;
    report("lark-input", JSON.stringify({ it: e.inputType, data: e.data === null ? null : String(e.data || "").slice(0, 40), after: fieldNow().text }));
  }, true);
  window.addEventListener("error", function (e) {
    report("lark-error", String(e.message || "") + " @ " + String(e.filename || "").slice(-40) + ":" + (e.lineno || 0) + " " + String(e.error && e.error.stack || "").slice(0, 200));
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    report("lark-error", "rejection " + String(r && (r.stack || r.message || r)).slice(0, 250));
  });
  document.addEventListener("focusout", function (e) {
    if (!traced()) return;
    report("lark-focusout", String(e.target && e.target.className || e.target && e.target.tagName || "?").slice(0, 90));
  }, true);

  // --- probe: does this host act on an UNTRUSTED Backspace keydown? --------------
  //
  // If it does, a deletion can be issued through the host's own key pipeline and its own
  // model performs it — no fight, no coalescing, no ghost text. F9 in a composer runs the
  // probe and beacons what happened, so the question costs one keystroke per answer.
  window.addEventListener("keydown", function (e) {
    var CFG = globalThis.__larkVimCfg || {};
    if (!CFG.probeKeys || e.key !== "F9") return;
    var el = document.activeElement;
    if (!el || !el.isContentEditable) return;
    e.preventDefault();
    var before = String(el.innerText || "");
    var target = String(before).length ? (el.lastChild || el) : el;
    var ev = new KeyboardEvent("keydown", {
      key: "Backspace", code: "Backspace", keyCode: 8, which: 8,
      bubbles: true, cancelable: true, composed: true
    });
    try { ev.__jsbareviSynthetic = true; } catch (err) {}
    var notPrevented = el.dispatchEvent(ev);
    setTimeout(function () {
      report("lark-probe", JSON.stringify({
        trusted: ev.isTrusted, prevented: !notPrevented,
        before: before.slice(0, 80), after: String(el.innerText || "").slice(0, 80),
        applied: String(el.innerText || "") !== before
      }));
    }, 200);
  }, true);

  // --- probe: does this host apply a ranged edit through its OWN model? -----------
  //
  // The driver (src/adapters/lark-driver.js) is written but INERT (driverEdits: false):
  // a static read of the container can prove the API exists, not that a change applied to a
  // live composer survives. This measures it in place: F10, or probeEdits "auto" once on
  // the first focus. Diagnostics here and on the beacon, because this app has no console.
  //
  // It runs ONLY on an EMPTY composer and tries to leave it empty: a draft is never touched.
  // Where the probe reports. Same function the payload already publishes for the adapter
  // (__jsbareviReport), so production is unchanged, but a page or a test can wrap that
  // global and capture the battery's output, which is the only way to pin this in CI.
  var probeReport = function (src, detail) {
    var sink = globalThis.__jsbareviReport;
    if (typeof sink === "function" && sink !== report) {
      try { sink(src, detail); return; } catch (e) {}
    }
    report(src, detail);
  };
  var probeEdits = function () {
    var el = document.activeElement;
    if (!el || !el.isContentEditable) { probeReport("lark-model", "no contenteditable focused"); return; }
    var read = function () { return String(el.innerText || el.textContent || ""); };
    // Empty lines in this composer carry zero-width placeholders. They are layout, not
    // content, so every length and comparison below runs on the stripped text.
    var strip = function (s) { return String(s).replace(/[\u200B\uFEFF]/g, ""); };
    var CFG0 = globalThis.__larkVimCfg || {};
    // WHICH editable and WHAT is in it, always, before any guard. A refusal that only says
    // "23 chars" cannot be acted on: it is the difference between a draft the user can see
    // and content the host keeps in the composer that the user cannot (a placeholder zone, a
    // reply chip, a stale node). Report the shape, then decide.
    var cls = String(el.className || "").slice(0, 80);
    var now = read();
    probeReport("lark-model-target", JSON.stringify({
      tag: el.tagName, cls: cls, len: now.length, modelLen: null,
      preview: now.slice(0, 60), blank: !String(now).trim(),
    }));
    var force = String(CFG0.probeEdits).toLowerCase() === "force";
    var meaningful = strip(now);
    if (meaningful.length && !force) {
      probeReport("lark-model", "skipped: composer not empty (" + meaningful.length + " chars): " + meaningful.slice(0, 40));
      return;
    }
    var host = null;
    try { host = globalThis.jsbareviHostEditor ? globalThis.jsbareviHostEditor(el) : null } catch (e) {}
    var proto = [];
    try { proto = host ? Object.getOwnPropertyNames(Object.getPrototypeOf(host) || {}) : [] } catch (e) {}
    var editor = host && host.editor;
    var sel = editor && editor.selection;
    var t = function (o, k) { return o ? typeof o[k] : "-"; };
    probeReport("lark-model-host", JSON.stringify({
      found: !!host,
      insertData: t(host, "insertData"),
      editor: t(host, "editor"),
      getText: t(host, "getText"),
      setText: t(host, "setText"),
      contentState: t(host, "getContentState"),
      internalEditor: t(host && host.editor, "execCommand"),
      sel: {
        getSelection: typeof (sel && sel.getSelection),
        setSelection: typeof (sel && sel.setSelection),
        updateBrowserSelection: typeof (sel && sel.updateBrowserSelection),
      },
      proto: proto.slice(0, 26)
    }));
    if (!host || typeof host.insertData !== "function") return;

    // THE RULER. The driver now reads AND writes in the host's own coordinate space, so the one
    // thing a live run must report first is that space itself: the zone's text (and whether its
    // last line carries a terminator), each line's length and offsets, and the host's current
    // position. Every "off by one" of 2026-12-11 was a disagreement about this, so it is
    // measured instead of inferred.
    try {
      var map = globalThis.jsbareviHostModel ? globalThis.jsbareviHostModel(el) : null;
      if (map) probeReport("lark-model-map", JSON.stringify(map).slice(0, 900));
    } catch (e) { probeReport("lark-model-map", "threw: " + String(e && e.message || e)); }

    // The DOM is the oracle, NOT host.getText(): the first live run returned an EMPTY
    // string (a lone newline) from getText() while the composer held a 23-character draft,
    // so the model text is zone-scoped and cannot judge anything. Empty lines in the DOM
    // carry zero-width placeholders, which is why every naive comparison in that run read
    // false; strip them before comparing.
    // THE DRIVER'S OWN SPACE. The previous run mixed three coordinate systems: the driver reads
    // 'dom.getFlatText' (blocks joined by a newline, so a trailing empty block counts), the
    // probe compared against 'innerText' (which pads empty lines with zero-width characters),
    // and it projected with a text-node walker of its own. With one trailing empty line the
    // three disagree by exactly one character, and every placement then looks off by one --
    // which is what the 18:45 run measured. Measure in the space the code under test uses.
    var readNow = function () { return strip(driver.read(el)); };
    var inner = function () { return strip(String(el.innerText || el.textContent || "")); };
    // The host's own idea of the selection: {zoneId, start, len}. Reported before and after
    // every step, because "did the model selection actually move" is the whole question.
    var pos = function () {
      try {
        var p = sel.getSelection().toPosition();
        return { start: p.start, len: p.len, zone: String(p.zoneId || "").slice(0, 6) };
      } catch (e) { return "-"; }
    };
    // The host pulls the DOM selection into its model through an EventDelegator that
    // registers a "selectionchange" listener on the document (messenger.asar: F="selectionchange",
    // tt() adds addEventListener(t, dispatchNativeEvent), default scope = document). So the
    // event can be re-fired to make the host absorb our projection NOW instead of on its own
    // schedule — which is the hypothesis this battery exists to test.
    var sync = function () {
      try { document.dispatchEvent(new Event("selectionchange", { bubbles: true })); return "dispatched"; }
      catch (e) { return "threw: " + String(e && e.message || e); }
    };

    // Flat-offset projection, text nodes only: the probe edits plain runs on purpose, so it
    // does not need the block-aware walker the real driver already has.
    var select = function (from, to) {
      try { driver.project(el, from, to); return true; } catch (e) { return false; }
    };

    // The battery assumes it starts from an empty composer, and in "force" mode it starts
    // from whatever the user had — so capture that first and put it back at the end. A
    // measurement must not cost someone their draft.
    // Build strings with String.fromCharCode instead of escape sequences: this whole payload
    // is one template literal, so an escape written here is interpreted by the GENERATOR.
    var NL = String.fromCharCode(10);
    var norm = function () {
      var out = readNow();
      var end = out.length;
      while (end > 0 && out.charCodeAt(end - 1) === 10) end--;
      return out.slice(0, end);
    };
    var blocks = function () {
      try {
        return Array.prototype.map.call(el.children, function (c) {
          return c.tagName + "." + String(c.className || "").slice(0, 18);
        }).slice(0, 8);
      } catch (e) { return ["-"]; }
    };
    // The host's own position object, as near to raw as is safe to serialise: the driver now
    // hands these back to setSelection, so their shape IS the interface.
    var rawPos = function () {
      try {
        var r = sel && sel.getSelection ? sel.getSelection() : null;
        var p = r && r.start;
        if (!p) return "-";
        var out = {};
        Object.keys(p).slice(0, 8).forEach(function (k) {
          var v = p[k];
          out[k] = (v === null || typeof v !== "object") ? v : "obj";
        });
        if (r.toPosition) { var tp = r.toPosition(); out.tp = { s: tp.start, l: tp.len }; }
        return out;
      } catch (e) { return "threw: " + String(e && e.message || e); }
    };
    var caretAt = function (k) { try { driver.place(el, k); sync(); } catch (e) {} };
    var driver = globalThis.jsbareviHostDriver;
    var saved = readNow();
    probeReport("lark-model-saved", JSON.stringify({
      len: saved.length, text: saved.slice(0, 60), blocks: blocks(),
      // both spaces, side by side: driver-read vs innerText. A difference here is the whole
      // reason a run can look "off by one" while the driver is fine.
      innerLen: inner().length, innerHead: inner().slice(0, 40), driverHead: readNow().slice(0, 40),
    }));
    // The question this run answers: the driver no longer computes a range from flat offsets,
    // it asks the host for a position at each endpoint and lets the host build the range. So
    // this battery reports the position OBJECTS and then exercises cross-line edits THROUGH
    // the driver (the shape undo produces), instead of calling insertData directly.
    var jobs = [
      // Each edit starts from a KNOWN text: chaining them made the previous run's corruption
      // impossible to attribute to a step.
      // ONE change per step, deliberately: the 18:55 run issued a seed and an edit inside the
      // same task, and the host dropped the second one even though its placement was exact.
      // A user never does that, and measuring it was measuring the probe.
      { name: "seed-3-lines", want: "aaa" + NL + "bbb" + NL + "ccc", go: function () {
        select(0, 4000); sync(); host.insertData("aaa" + NL + "bbb" + NL + "ccc");
      } },
      // cross-line replace: the shape that landed exactly last run
      { name: "replace-line-2", want: "aaa" + NL + "XY" + NL + "ccc", go: function () {
        driver.deleteRange(el, 4, 7);
        driver.insertTextAt(el, 4, "XY");
      } },
      // cross-line delete whose END sits on a line start: the shape that over-deleted by one,
      // and therefore the one the placement verification exists to catch
      { name: "reseed-3-lines", want: "aaa" + NL + "bbb" + NL + "ccc", go: function () {
        select(0, 4000); sync(); host.insertData("aaa" + NL + "bbb" + NL + "ccc");
      } },
      { name: "delete-line-2", want: "aaa" + NL + "ccc", go: function () {
        driver.deleteRange(el, 4, 8);
      } },
      // single-line control: deleting the first line INCLUDING its terminator is the
      // cross-line shape with no trailing line start, so it isolates the ambiguity
      { name: "reseed-2-lines", want: "aaa" + NL + "ccc", go: function () {
        select(0, 4000); sync(); host.insertData("aaa" + NL + "ccc");
      } },
      { name: "delete-first-line-with-terminator", want: "ccc", go: function () {
        driver.deleteRange(el, 0, 4);
      } },
      // the structural case o/O uses, on a fresh single line: the same function production calls,
      // with no switch to turn on - the gesture is refused only when the model or the host's own
      // break primitive says it cannot be done.
      { name: "seed-one-line", want: "aaabbb", go: function () {
        select(0, 4000); sync(); host.insertData("aaabbb");
      } },
      { name: "paragraph-end-of-line", want: "aaa" + NL + "bbb", go: function () {
        driver.insertParagraphAt(el, 3);
      } },
      // restore: whole-document write first (no range rounding), then trim anything past the
      // saved length. The previous run left a trailing blank line, which is why.
      { name: "restore", want: saved, go: function () {
        if (typeof host.setText === "function") { host.setText(saved); }
        else { select(0, 4000); sync(); host.insertData(saved); }
        // trim whatever the host left past the saved text, through the DRIVER so the placement
        // is verified (the plain projection left one blank line in the previous runs)
        var extra = readNow().length;
        if (extra > saved.length) driver.deleteRange(el, saved.length, extra);
      } },
    ];
    var run = function () {
      var job = jobs.shift();
      if (!job) {
        probeReport("lark-model-done", JSON.stringify({
          restored: readNow() === saved,
          savedLen: saved.length, final: readNow().slice(0, 60), blocks: blocks(),
        }));
        return;
      }
      var before = pos();
      var outcome = "ok";
      try { job.go() } catch (e) { outcome = "threw: " + String(e && e.message || e) }
      var mid = pos();
      var raw = rawPos();
      var lat = {};
      [0, 16, 50, 200].forEach(function (t) {
        setTimeout(function () { lat["t" + t] = readNow().slice(0, 24); }, t);
      });
      setTimeout(function () {
        probeReport("lark-model-step", JSON.stringify({
          step: job.name, outcome: outcome, want: job.want,
          dom: readNow().slice(0, 60), blocks: blocks(), posBefore: before, posAfter: mid,
          raw: raw, lat: lat,
          applied: job.want === null ? null : norm() === job.want,
        }));
        run();
      }, 450);
    };
    run();
  };
  window.addEventListener("keydown", function (e) {
    var CFG = globalThis.__larkVimCfg || {};
    if (!CFG.probeEdits || e.key !== "F10") return;
    var el = document.activeElement;
    if (!el || !el.isContentEditable) return;
    e.preventDefault();
    probeEdits();
  }, true);

  // Runtime config lives on the beacon server: changing the gate needs no re-patch.
  globalThis.__larkVimCfg = ${JSON.stringify(cfg)};
  // Which write path this page needs, read by the content script at attach time. Set from
  // the baked config now and re-set when the beacon answers, so picking a driver is a
  // config edit plus a page load — the same promise the gate already makes.
  var applyDriverName = function () {
    var c = globalThis.__larkVimCfg || {};
    globalThis.jsbareviDriverName = c.driver || "";
  };
  applyDriverName();
  try {
    fetch(BEACON + "/lark-config.json", { cache: "no-store" })
      .then(function (r) { return r.json() })
      .then(function (c) { Object.assign(globalThis.__larkVimCfg, c || {}); applyDriverName() })
      .catch(function () {});
  } catch (e) {}
${gate(cfg)}
  // --- blurer patch (the extension's MAIN-world file; here we ARE the page world) --
  // Honest limitation: Lark has already started, so a handler that captured
  // HTMLElement.prototype.blur before this line still has the native method. Everything
  // the app calls later is covered, and the focus-reclaim guard covers the rest.
${blocker}
  // --- jsbarevi content script (bundled; one classic script) -----------------
${content}
})();
`;

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, payload);

  // Syntax-check the artefact, not the source: the bundle and the wrapper are two
  // halves that can each break, and this file is appended to a container whose
  // integrity is then trusted by a running application.
  execFileSync(process.execPath, ["--check", OUT], { stdio: "inherit" });
  console.log(`lark payload: ${path.relative(ROOT, OUT)} (${(payload.length / 1024).toFixed(0)} KiB)`);
  console.log(`  gate: ${cfg.gateSelector} · beacon: ${BEACON} · config: ${fs.existsSync(CONFIG) ? CONFIG : "defaults"}`);
  if (printInstall) {
    console.log(`\n  LARK_PAYLOAD_FROM=${OUT} ../../_local/bin/lark-ext-patch patch`);
  }
}

try {
  main();
} catch (err) {
  console.error(`lark-payload: ${err.message}`);
  process.exit(1);
}
