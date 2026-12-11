// End-to-end test for the LARK PAYLOAD — the artefact, not the extension.
//
// The Lark seam installs one script that loads in every Lark shell, so the two things
// that matter can only be checked on a page shaped like Lark's:
//
//   * the GATE — a contenteditable in a chat composer gets the engine; a
//     contenteditable in a document (Docs, Bitable, mail) must be left completely alone,
//     because Lark's editors would otherwise fight us for every key;
//   * the ENGINE inside that payload — mode changes, an edit that lands in the host's
//     DOM, and the blur() patch, all without `chrome.*`, an extension origin or a
//     service worker (a Lark page has none of them).
//
// The fixture is two editiables with the gate's real selector between them.
//
//   node test/lark-payload.mjs

import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, evaluate, waitFor, typeKeys, sleep } from "./lib/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAYLOAD = path.join(ROOT, "dist", "lark-payload.js");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const pkgVersion = String(PKG.version || "0.0.0");
const pkgHarnesses = { engine: pkgVersion, ...(PKG.harnesses || {}) };

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

// A chat shell and a document editor in the same page — exactly Lark's situation, where
// one script is loaded by every module of a single-page app.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>lark-shaped fixture</title>
<style>
  body{margin:0;padding:24px;background:#14161a;color:#e6e8eb;font:15px/1.6 system-ui}
  [contenteditable]{width:460px;min-height:80px;padding:10px 12px;margin:12px 0;
    border:1px solid #2b3038;border-radius:8px;background:#0f1115;outline:none;white-space:pre-wrap}
</style></head>
<body>
<div class="doc-editor"><div id="doc" contenteditable="true">document text</div></div>
<div class="lark-chat-composer"><div id="chat" contenteditable="true" role="textbox">hello world</div></div>
<div class="lark-chat-composer"><textarea id="chatInput">a textarea in a chat shell</textarea></div>
<script src="/lark-payload.js"></script>
<!-- The payload fetches its runtime config from the beacon server. This build points it at a
     CLOSED port, so the baked config below is the one under test and a live beacon cannot
     change the result. Pin the deletion switch open anyway: this test is about the engine. -->
<script>
  Object.defineProperty(globalThis, "__jsbareviDestructiveEdits", { get: () => true, configurable: true });
</script>
</body></html>`;

function build() {
  // The payload must be built from the CURRENT source; a stale artefact is the failure
  // this seam already paid for once (see `lark-ext-patch status`).
  //
  // The gate config is also baked in, and the DEPLOYED one now refuses edits that delete
  // text (Lark scopes them — see docs/DECISIONS.md). This test is about the engine, so it
  // builds with a config that allows everything.
  const cfg = path.join(os.tmpdir(), `lark-gate-test-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({
    enabled: true, gateSelector: "[class*=chat]", logFocus: false, trace: false,
    slowEdits: false, destructiveEdits: true,
    // The write path the payload names, and the probe bridge it reads it from. Naming the
    // Lark driver here must change NOTHING until `driverEdits` is true, which is why the
    // engine checks below still run on the default path.
    driver: "lark", driverEdits: false,
    // The measurement battery, on its manual trigger, so the case below can run it.
    probeEdits: true,
  }));
  try {
    execFileSync(process.execPath, [path.join(ROOT, "tools", "lark-payload.mjs")], {
      cwd: ROOT, stdio: "inherit",
      // LARK_BEACON points at a closed port: the page's fetch then fails, the BAKED config
      // stands, and this suite cannot be flipped by whatever the machine's beacon is serving.
      env: { ...process.env, LARK_GATE_CONFIG: cfg, LARK_BEACON: "http://127.0.0.1:9" },
    });
  } finally {
    try { fs.unlinkSync(cfg); } catch { /* ignore */ }
  }
}

function serve() {
  const server = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    if (url === "/lark-payload.js") {
      const body = fs.readFileSync(PAYLOAD);
      res.writeHead(200, { "content-type": "text/javascript", "content-length": body.length });
      res.end(body);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function main() {
  build();
  const server = await serve();
  const port = server.address().port;
  const chromePort = 9750 + Math.floor(Math.random() * 100);
  const { child } = await launchChrome({ port: chromePort });
  let page;
  try {
    page = await openPage(chromePort, `http://127.0.0.1:${port}/lark`);
    await waitFor(page, "!!globalThis.__larkVimInjected", 10000);
    await sleep(150);

    console.log("\n\x1b[1mthe payload installs itself like a Lark shell would\x1b[0m");
    check("the payload ran", await evaluate(page, "!!globalThis.__larkVimInjected"), true);
    check("it names the write path the page needs", await evaluate(page, "globalThis.jsbareviDriverName"), "lark");
    // ONE NUMBER PER ARTEFACT. This payload is the Lark harness, so it declares its own identity and
    // its own version: a Lark-only change bumps harnesses.lark and must never move the Chrome Web
    // Store version of the extension bundle it contains. The engine keeps the third number.
    check("it declares the harness it is, not the bundle it contains",
      await evaluate(page, "globalThis.jsbareviHarness && globalThis.jsbareviHarness.name"), "lark");
    check("...with the Lark harness number",
      await evaluate(page, "globalThis.jsbareviHarness.version"),
      (pkgHarnesses.lark || pkgHarnesses.engine || pkgVersion));
    check("...and the engine it was built against",
      await evaluate(page, "globalThis.jsbareviHarness.engine"), pkgVersion);
    check("it publishes the host-editor lookup the probe measures through",
      await evaluate(page, "typeof globalThis.jsbareviHostEditor"), "function");
    check("...and with driverEdits off the named driver is the default one",
      await evaluate(page, `(globalThis.__larkVimCfg || {}).driverEdits === undefined || globalThis.__larkVimCfg.driverEdits === false`), true);
    check("it defines the host gate the content script asks for",
      await evaluate(page, "typeof globalThis.jsbareviHostGate"), "function");
    // A Chrome page always has a `chrome` object; what a Lark page lacks is the
    // EXTENSION surface, so the settings fallback is the thing to assert.
    check("there is no chrome.storage to lean on (the Lark situation)",
      await evaluate(page, "typeof (globalThis.chrome && globalThis.chrome.storage)"), "undefined");
    check("the content script is live and sees no fields yet",
      await evaluate(page, "globalThis.__jsbarevi.attachedCount()"), 0);

    console.log("\n\x1b[1mthe gate: chat yes, documents no\x1b[0m");
    await evaluate(page, "document.getElementById('doc').focus()");
    await sleep(120);
    check("a document editor is left alone — nothing attached",
      await evaluate(page, "document.getElementById('doc').hasAttribute('data-jsbarevi-active')"), false);
    check("...its text is untouched by us", await evaluate(page, "document.getElementById('doc').innerText"), "document text");
    check("...no badge either", await evaluate(page, "document.querySelectorAll('.jsbarevi-badge').length"), 0);
    // A key in a document must reach Lark un-consumed. The element's own listener is the
    // witness: a key the engine took would arrive with defaultPrevented set (or not at
    // all, since a consumed key stops propagation).
    await evaluate(page, `(() => {
      window.__docKeys = [];
      document.getElementById('doc').addEventListener('keydown', (e) => {
        window.__docKeys.push(e.key + ":" + e.defaultPrevented);
      });
      return true;
    })()`);
    await typeKeys(page, "x");
    check("a key in a document reaches Lark un-consumed", await evaluate(page, "window.__docKeys"), ["x:false"]);

    await evaluate(page, "document.getElementById('chat').focus()");
    await sleep(120);
    check("a chat composer IS ours",
      await evaluate(page, "document.getElementById('chat').hasAttribute('data-jsbarevi-active')"), true);
    check("...with the badge", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), true);
    check("...starting in INSERT, like every browser field",
      await evaluate(page, "document.getElementById('chat').getAttribute('data-jsbarevi-mode')"), "INSERT");

    console.log("\n\x1b[1mthe engine works with no chrome.* at all\x1b[0m");
    await typeKeys(page, "<Esc>");
    check("Escape reaches NORMAL",
      await evaluate(page, "document.getElementById('chat').getAttribute('data-jsbarevi-mode')"), "NORMAL");
    await typeKeys(page, "x");
    check("a vi command edits the host's own DOM",
      await evaluate(page, "document.getElementById('chat').innerText"), "ello world");
    await typeKeys(page, "u");
    check("u restores it", await evaluate(page, "document.getElementById('chat').innerText"), "hello world");

    // The blur patch: the extension ships this as a MAIN-world file; in Lark the payload
    // already runs in the page's world, so the same protection applies.
    await evaluate(page, "window.__blurred = false; document.getElementById('chat').blur(); window.__blurred = document.activeElement.id !== 'chat'");
    check("a programmatic blur() cannot take the field away",
      await evaluate(page, "document.activeElement.id"), "chat");

    // A textarea inside a chat shell is ours too — the gate is the container, not the
    // element type, so one selector covers both kinds of composer.
    await evaluate(page, "document.getElementById('chatInput').focus()");
    await sleep(120);
    check("a textarea inside the chat shell attaches too",
      await evaluate(page, "document.getElementById('chatInput').hasAttribute('data-jsbarevi-active')"), true);

    // The gate reads the same beacon config as the Input Vim payload did, so retuning
    // (`gateSelector`, `enabled`) is a file edit followed by a Lark restart — no re-patch.
    check("the gate config is present in the page",
      await evaluate(page, "globalThis.__larkVimCfg && globalThis.__larkVimCfg.gateSelector"), "[class*=chat]");

    // ---- the measurement probe: a refusal must say WHAT it refused ------------
    //
    // The first live run of this battery answered "composer not empty (23 chars)", which is
    // not actionable: 23 characters can be a draft someone can see or content the host keeps
    // behind their back. So the probe reports the focused element and a preview BEFORE any
    // guard, and this pins that it does — the fixture composer has text, so the guard must
    // refuse, and the refusal must carry the shape.
    {
      await evaluate(page, `(() => {
        window.__probe = [];
        globalThis.__jsbareviReport = (src, detail) => window.__probe.push([src, detail]);
        // Deterministic switch: a live beacon server may be serving this machine's config
        // (which can be "force"), and the guard is what this case is about.
        globalThis.__larkVimCfg.probeEdits = true;
        const el = document.getElementById("chat");
        el.focus();
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", bubbles: true, cancelable: true }));
        return true;
      })()`);
      await sleep(150);
      const probeLog = await evaluate(page, "JSON.stringify(window.__probe)");
      const lines = JSON.parse(probeLog);
      const target = lines.find(([src]) => src === "lark-model-target");
      const skip = lines.find(([src]) => src === "lark-model");
      check("the probe says which element it aimed at", !!target, true);
      check("...with the text it found, not just a count",
        target ? /^hello world/.test(JSON.parse(target[1]).preview) : null, true);
      check("...and a refusal carries that shape too",
        skip ? /skipped: composer not empty \(11 chars\): hello world/.test(skip[1]) : null, true);
    }
  } finally {
    try { page?.close(); } catch {}
    child.kill("SIGKILL");
    server.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => { console.error("lark payload test error:", err); process.exit(2); });
