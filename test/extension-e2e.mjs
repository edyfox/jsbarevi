// End-to-end test of the PACKAGED extension: load dist/ as an unpacked extension in
// real headless Chrome, on a page that knows nothing about jsbarevi, and drive it
// with real key events.
//
// Why this exists next to test/e2e-cdp.mjs and not inside it: that harness attaches
// the engine from the page itself, so it can read `window.jsbarevi.<field>.engine`
// for the mode, the cursor and the buffer. Here the engine runs in the extension's
// isolated world and the page cannot see any of it — so every assertion has to be
// observable from the page (the field's value, the `data-jsbarevi-active` marker,
// the badge, the status line).
//
//   npm run test:ext        # builds dist/ first
//
// What it proves that the other suites cannot:
//   * the bundle is a CLASSIC script and loads as a content script
//   * the manifest's content_scripts / permissions are actually sufficient
//   * settings gate attachment (master switch, per-site disable, deny list)
//   * the popup bundle runs, and its deny-list writes reach storage
//   * `:e` works through the service-worker transport (no CORS patch anywhere)
//   * `:version` reports the build the package was made from

import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  sleep, launchChrome, evaluate, waitFor, openPage, extensionWorker, typeKeys,
} from "./lib/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Which build to test. `dist/` by default; `JSBAREVI_EXT_DIR` points the harness at an
// EXTRACTED artifact so a release gate can test the zip it is about to ship, not the folder
// that produced it (they are not the same thing once anything has been rebuilt).
const DIST = process.env.JSBAREVI_EXT_DIR ? path.resolve(process.env.JSBAREVI_EXT_DIR) : path.join(ROOT, "dist");
// The artifact under test records its own identity in dist/build.json — the file the popup
// and `:version` are meant to agree with. Comparing against it (instead of a literal here)
// keeps this test from blessing a stale label: it blessed `0.1.0` on every build to 0.6.0.
const PACKAGED = JSON.parse(fs.readFileSync(path.join(DIST, "build.json"), "utf8"));

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};
const checkMatch = (name, got, re) => {
  const ok = typeof got === "string" && re.test(got);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${re}`}`);
  ok ? pass++ : fail++;
};

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>extension fixture</title>
<style>body{font:16px system-ui;margin:0;padding:24px}textarea{width:420px;height:120px;font:16px/1.6 monospace}</style>
</head><body>
<h1>a page that knows nothing about jsbarevi</h1>
<textarea id="field">alpha beta gamma
delta epsilon
zeta eta theta</textarea>
<input id="search" type="text" value="find me">
<input id="secret" type="password" value="hunter2">
<input id="plain" type="number" value="42">
<input id="mail" type="email" value="someone@example.com">
<input id="site" type="url" value="https://example.com/">
<div data-jsbarevi="off"><textarea id="optedout">leave me alone</textarea></div>
<div id="ce-wrapper"><div id="ce" contenteditable="true" role="textbox" aria-label="composer">editable prose</div></div>
<button id="elsewhere">elsewhere</button>
<script>
  // Both shapes of the real bug, because they fail differently:
  //   1. keydown -> blur(): a programmatic blur, which preventDefault cannot stop
  //      (the MAIN-world blocker handles this one);
  //   2. keyup -> other.focus(): focus moved away, which no blur patch can stop and
  //      which is what makes the field look "dead until I press another key"
  //      (the escaped-focus guard handles this one).
  window.__escSeen = 0;
  document.getElementById("ce").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    window.__escSeen++;
    document.getElementById("ce").blur();
  });
  document.getElementById("ce").addEventListener("keyup", (e) => {
    if (e.key !== "Escape") return;
    setTimeout(() => document.getElementById("elsewhere").focus(), 0);
  });
  // A third shape, and the one behind the real report: the app runs its own key driver
  // as a WINDOW-capture listener (chext_driver.js in OpenCode). A listener on document
  // runs after it, sees nothing, and the field is already gone.
  window.__driverSawEsc = 0;
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    window.__driverSawEsc++;
    const wrapper = document.getElementById("ce-wrapper");
    if (wrapper) wrapper.blur();          // blur the WRAPPER, not the field
  }, true);
</script>
</body></html>`;

// A page that focuses its field BEFORE the content script exists — the autofocus
// case, which the extension has to notice on load because no focus event will follow.
const AUTOFOCUS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>autofocus</title></head>
<body><textarea id="auto">focused during parse</textarea>
<script>document.getElementById('auto').focus();</script>
</body></html>`;

// A framework-shaped composer: on Escape the app hands focus to its own chrome AND redraws
// the editable from state. Both halves are the report — the redraw replaces the text NODE,
// so when the guard claims focus back the browser has no selection to restore and the caret
// sits at offset 0 (measured in OpenCode's web composer, 2026-12-01).
const RERENDER_ON_BLUR_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>reclaim</title></head>
<body>
<div id="wrap"><div id="ce" contenteditable="true" role="textbox" aria-label="composer">editable prose</div></div>
<button id="away">away</button>
<script>
  const ce = document.getElementById('ce');
  ce.addEventListener('keyup', (e) => {
    if (e.key !== 'Escape') return;
    document.getElementById('away').focus();
    setTimeout(() => { ce.innerHTML = ce.innerHTML; }, 0);   // a re-render: new text node
  });
</script>
</body></html>`;

function serve() {
  const server = createServer((req, res) => {
    const url = decodeURIComponent((req.url || "/").split("?")[0]);
    if (url === "/edit") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        // An editor session: answer slowly enough that an idle service worker would
        // be torn down without the adapter's pinger.
        const body = Buffer.concat(chunks).toString("utf8");
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain", "x-file-changed": "true" });
          res.end(`[from the real editor] ${body.toUpperCase()}`);
        }, 1200);
      });
      return;
    }
    if (url === "/reclaim") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(RERENDER_ON_BLUR_PAGE);
      return;
    }
    if (url === "/autofocus") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(AUTOFOCUS_PAGE);
      return;
    }
    if (url === "/fixture" || url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(PAGE);
      return;
    }
    res.writeHead(404).end("nope");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const fieldValue = (session, id = "field") => evaluate(session, `document.getElementById('${id}').value`);

/**
 * Send one character the way a user's keyboard does, WITHOUT consulting our own badge.
 *
 * `sendKey` decides whether to emit a text event by looking for the INSERT badge — which
 * is right when driving the engine and wrong when the point is that there is no engine any
 * more (`:q`). This is the plain "a keyboard typed this" path.
 */
async function typeRaw(session, ch) {
  const vk = ch.toUpperCase().charCodeAt(0);
  const base = { key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await session.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: ch });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(30);
}

async function setSettings(worker, patch) {
  await evaluate(worker, `chrome.storage.local.set(${JSON.stringify(patch)})`);
  await sleep(250); // storage.onChanged -> content script re-reads
}

async function goto(page, port, name) {
  await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/fixture?case=${name}` });
  const ok = await waitFor(page, "!!document.getElementById('field') && document.readyState === 'complete'", 8000);
  if (!ok) throw new Error("fixture page never finished loading");
}

/**
 * Focus a field and report whether the harness attached.
 *
 * The callers use BOTH directions: `true` for a page the harness manages, `false` for a site the
 * deny list excludes. So a timeout here is an ANSWER, not an error - `waitFor` started throwing on
 * timeout in 0.14.1 (b0b6c75, right change: a timeout is not a value), and the four negative call
 * sites in this file have been unpassable ever since. The boolean is the verdict; let it come back
 * and let the assertion do the judging.
 */
async function focusAndAttach(page, id) {
  await evaluate(page, `document.getElementById('${id}').focus()`);
  try {
    await waitFor(page, `document.getElementById('${id}').hasAttribute('data-jsbarevi-active')`, 3000);
  } catch { /* expected on a site that is deliberately off */ }
  return evaluate(page, `document.getElementById('${id}').hasAttribute('data-jsbarevi-active')`);
}

async function main() {
  if (!fs.existsSync(path.join(DIST, "manifest.json"))) throw new Error("dist/ is missing — run npm run build:ext first");
  const version = JSON.parse(fs.readFileSync(path.join(DIST, "build.json"), "utf8"));

  const server = await serve();
  const port = server.address().port;
  const chromePort = 9400 + Math.floor(Math.random() * 400);
  const { child } = await launchChrome({
    port: chromePort,
    extraArgs: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
  });
  let page;
  let worker;
  let extId;
  try {
    page = await openPage(chromePort, `http://127.0.0.1:${port}/fixture`);
    await waitFor(page, "!!document.getElementById('field')", 8000);

    const found = await extensionWorker(chromePort);
    worker = found.session;
    extId = new URL(found.target.url).host;
    checkMatch("service worker is the packaged background.js", found.target.url, /^chrome-extension:\/\/[a-p]{32}\/background\.js$/);
    check("the packaged manifest is the one running", await evaluate(worker, "chrome.runtime.getManifest().version"), version.harness_version || version.version);
    check("the worker has the storage permission", await evaluate(worker, "typeof chrome.storage.local.get"), "function");

    // Settings before the first focus: a transport is built when a field attaches, so
    // a later change applies to the NEXT attachment (which is the honest behaviour —
    // the endpoint belongs to the session, not to the keystroke).
    await setSettings(worker, { editorUrl: `http://127.0.0.1:${port}/edit` });

    // ---- attach on focus -------------------------------------------------
    await goto(page, port, "attach");
    check("textarea attached", await focusAndAttach(page, "field"), true);
    check("badge exists in the page", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), true);
    // Liveness markers a person (or an agent) can read without a console: "is the engine
    // running, and which build?" cost two test cycles on 2026-11-30, when a reload left
    // the content script dead and the symptom looked like a broken undo.
    check("the page says which build is running", /^\d+\.\d+\.\d+\+[0-9a-f]{7,}/.test(await evaluate(page, "document.documentElement.dataset.jsbareviBuild || ''")), true);
    check("the MAIN-world Escape blocker reports itself", await evaluate(page, "document.documentElement.dataset.jsbareviBlocker"), "1");

    // A freshly focused field starts in INSERT: a browser input accepts typing the
    // moment you click it, and the vi modes are one Escape away.
    check("a field starts in INSERT", await evaluate(page, "document.getElementById('field').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await typeKeys(page, "Z");
    check("typing works on arrival, with no `i`", await fieldValue(page), "Zalpha beta gamma\ndelta epsilon\nzeta eta theta");
    await typeKeys(page, "<Esc>x");
    check("Escape leaves that INSERT and x works at once", await fieldValue(page), "alpha beta gamma\ndelta epsilon\nzeta eta theta");
    check("caret is owned by the engine", await evaluate(page, "document.getElementById('field').style.caretColor"), "transparent");
    // The overlay CSS must actually apply: hosts with a strict style-src (Electron
    // apps, webviews) refuse an inline <style>, and the badge would then be unstyled.
    check("overlay CSS is in force", await evaluate(page, "getComputedStyle(document.querySelector('.jsbarevi-badge')).position"), "fixed");
    check("the stylesheet is constructable, not an inline <style>", await evaluate(page, "document.adoptedStyleSheets.length > 0 && !document.getElementById('jsbarevi-style')"), true);

    // ---- normal mode ------------------------------------------------------
    await typeKeys(page, "dw");
    check("dw deletes a word through the packaged engine", await fieldValue(page), "beta gamma\ndelta epsilon\nzeta eta theta");
    await typeKeys(page, "u");
    check("u restores it", await fieldValue(page), "alpha beta gamma\ndelta epsilon\nzeta eta theta");

    // ---- insert mode belongs to the browser -------------------------------
    await typeKeys(page, "i");
    check("i shows no badge (INSERT is the host's own state)",
      await evaluate(page, "document.querySelector('.jsbarevi-badge').style.display"), "none");
    await typeKeys(page, "XY<Esc>");
    check("typed text landed at the cursor", await fieldValue(page), "XYalpha beta gamma\ndelta epsilon\nzeta eta theta");
    check("Escape returns to NORMAL, and the badge says so",
      await evaluate(page, "document.querySelector('.jsbarevi-badge').textContent"), "-- NORMAL --");

    // ---- visual line ------------------------------------------------------
    await typeKeys(page, "Vd");
    check("Vd deletes the line", await fieldValue(page), "delta epsilon\nzeta eta theta");

    // ---- :version tells you which build is running ------------------------
    await typeKeys(page, ":version<CR>");
    check(":version reports the harness, its number and the engine",
      await evaluate(page, "document.querySelector('.jsbarevi-line').textContent"),
      `jsbarevi extension ${PACKAGED.version_name} (engine ${PACKAGED.version})`);

    // ---- :e through the service worker ------------------------------------
    await typeKeys(page, ":e<CR>");
    const afterEdit = await waitFor(page, `(() => {
      const v = document.getElementById('field').value;
      return v.startsWith('[from the real editor]') ? v : '';
    })()`, 8000);
    checkMatch(":e returned the editor's text (worker transport, no CORS)", afterEdit, /^\[from the real editor\] DELTA EPSILON/);
    if (!afterEdit) {
      console.log(`       status line: ${JSON.stringify(await evaluate(page, "document.querySelector('.jsbarevi-line').textContent"))}`);
    }

    // ---- :q hands THIS field back to the browser, until it is refocused ----
    //
    // The escape hatch, and its exact contract: `:q` is typed from NORMAL mode, and what
    // comes back must be a NORMAL text box — focused, native caret visible at the same
    // place, no overlay, no hooks, typing goes straight in. A keystroke must not re-arm
    // it (only a blur does), or `:q` would undo itself on the next key.
    await goto(page, port, "quit");
    await focusAndAttach(page, "field");
    await typeKeys(page, "<Esc>");                    // NORMAL: how :q is actually typed
    check("the caret is the engine's before :q", await evaluate(page, "document.getElementById('field').style.caretColor"), "transparent");
    await typeKeys(page, ":q<CR>");
    check(":q removes the badge", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), false);
    check(":q drops the active marker", await evaluate(page, "document.getElementById('field').hasAttribute('data-jsbarevi-active')"), false);
    check(":q drops the mode marker", await evaluate(page, "document.getElementById('field').hasAttribute('data-jsbarevi-mode')"), false);
    check("the native caret comes back", await evaluate(page, "document.getElementById('field').style.caretColor"), "");
    check("the box is left focused", await evaluate(page, "document.activeElement === document.getElementById('field')"), true);
    const beforeQuit = await fieldValue(page);
    await typeRaw(page, "Q");
    check("typing goes straight in, in insert mode", (await fieldValue(page)).length, beforeQuit.length + 1);
    check("...and a keystroke does not re-arm it", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), false);
    await evaluate(page, "document.getElementById('field').blur()");
    await sleep(80);
    check("leaving and coming back re-arms it", await focusAndAttach(page, "field"), true);
    check("...with a badge again", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), true);
    check("...in INSERT, like any freshly focused field", await evaluate(page, "document.getElementById('field').getAttribute('data-jsbarevi-mode')"), "INSERT");

    // ---- a field that was focused before we existed ------------------------
    await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/autofocus` });
    check("an already-focused field attaches on load", !!(await waitFor(page, "document.getElementById('auto').hasAttribute('data-jsbarevi-active')", 5000)), true);
    check("and it is live straight away in INSERT", await evaluate(page, "document.getElementById('auto').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await typeKeys(page, "Q");
    check("so the autofocused field accepts typing", (await evaluate(page, "document.getElementById('auto').value")).startsWith("Q"), true);

    // ---- eligibility rules ------------------------------------------------
    await goto(page, port, "eligibility");
    await evaluate(page, "document.getElementById('search').focus()");
    await sleep(400);
    check("text input attaches", await evaluate(page, "document.getElementById('search').hasAttribute('data-jsbarevi-active')"), true);
    for (const id of ["secret", "plain", "optedout"]) {
      await evaluate(page, `document.getElementById('${id}').focus()`);
      await sleep(200);
    }
    check("password field never attaches", await evaluate(page, "document.getElementById('secret').hasAttribute('data-jsbarevi-active')"), false);
    check("number field never attaches", await evaluate(page, "document.getElementById('plain').hasAttribute('data-jsbarevi-active')"), false);
    // `email` has no selection API: attaching threw `InvalidStateError` on every caret write
    // (Chrome's error log for this extension, 2026-11-30, Cursor's sign-in page). A `url`
    // field DOES support it, so the rule is the selection API, not "looks like a text box".
    await evaluate(page, "document.getElementById('mail').focus()");
    await sleep(200);
    check("email field never attaches (no selection API)", await evaluate(page, "document.getElementById('mail').hasAttribute('data-jsbarevi-active')"), false);
    await evaluate(page, "document.getElementById('site').focus()");
    await sleep(200);
    check("url field attaches (it does support selection)", await evaluate(page, "document.getElementById('site').hasAttribute('data-jsbarevi-active')"), true);
    check("data-jsbarevi=off is honoured", await evaluate(page, "document.getElementById('optedout').hasAttribute('data-jsbarevi-active')"), false);
    await evaluate(page, "document.getElementById('ce').focus()");
    check("a contenteditable composer IS claimed", !!(await waitFor(page, "document.getElementById('ce').hasAttribute('data-jsbarevi-active')", 3000)), true);

    // ---- the composer case, end to end through the packaged bundle ---------
    await typeKeys(page, "<Esc>");     // the field arrived in INSERT
    await typeKeys(page, "gg0");       // deterministic start: the caret is wherever focus left it
    await typeKeys(page, "dw");
    check("a rich composer is editable through the extension", await evaluate(page, "document.getElementById('ce').textContent"), "prose");

    // Escape must return to NORMAL and keep the field, not eject the user. The host's
    // own handler never runs (we consumed the key), and a blur() from anywhere else is
    // swallowed by the MAIN-world blocker.
    await typeKeys(page, "i");
    check("insert mode marks the field", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await typeKeys(page, "<Esc>");
    check("Escape returns the composer to NORMAL", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "NORMAL");
    check("Escape does not reach the host's own Escape handler", await evaluate(page, "window.__escSeen"), 0);
    check("Escape does not reach the app's WINDOW-capture key driver", await evaluate(page, "window.__driverSawEsc"), 0);
    // The host moves focus on keyup (a path we do not, and should not, intercept).
    check("focus is reclaimed after the host moves it", !!(await waitFor(page, "document.activeElement.id === 'ce'", 3000)), true);
    // The user-facing symptom was "the next key does nothing": the FIRST key after
    // Escape must act as NORMAL.
    await typeKeys(page, "x");
    check("the first key after Escape acts as NORMAL", await evaluate(page, "document.getElementById('ce').textContent"), "rose");

    // An app can also re-render the composer on Escape and focus the NEW node: the key
    // that follows then belongs to an element we have never seen. It must still act.
    await evaluate(page, `(() => {
      const el = document.getElementById('ce');
      const clone = el.cloneNode(true);
      el.replaceWith(clone);
      clone.focus();
      return true;
    })()`);
    // The replacement field arrives in INSERT like any other fresh field, so the first
    // proof that it is live is that Escape leaves it.
    await typeKeys(page, "<Esc>");
    check("a re-rendered composer is live at once", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "NORMAL");
    await typeKeys(page, "x");
    check("and its next key acts as NORMAL", await evaluate(page, "document.getElementById('ce').textContent"), "ose");

    // ---- a leave by leaving the WINDOW is not a swallowed Escape -----------------
    // The guard corrects the mode and reclaims focus when a focus loss has no explanation.
    // "Clicked another app / another window" is a focus loss with NO pointer event and no
    // Escape, so the guard used to force NORMAL and clear the remembered mode — which is
    // why a composer left in INSERT came back in NORMAL (reported 2026-12-11; the adapter
    // fix was invisible because the guard got there first).
    await typeKeys(page, "i");
    check("INSERT before leaving by leaving the window",
      await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await evaluate(page, `(() => {
      window.dispatchEvent(new Event("blur"));            // the window lost focus
      document.getElementById('ce').blur();               // ...and the field went with it
      document.getElementById('elsewhere').focus();       // focus is on a BUTTON, not a field
    })()`);
    await sleep(250);
    check("a window leave is not reclaimed", await evaluate(page, "document.activeElement.id"), "elsewhere");
    await evaluate(page, "document.getElementById('ce').focus()");
    await sleep(200);
    check("...and the composer comes back in the mode it was left in",
      await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    check("...with no badge, because INSERT is the host's own state",
      await evaluate(page, "getComputedStyle(document.querySelector('.jsbarevi-badge')).display"), "none");
    await typeKeys(page, "<Esc>");
    check("...and Escape still works afterwards",
      await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "NORMAL");

    // ...and the DOCUMENT-leave shape: the document loses focus while the window keeps it
    // (a title bar, browser chrome). The only in-page evidence is `document.hasFocus()`, and
    // the isolated world is not fooled by a page-world stub — so this one is real: another
    // tab is brought to the front, which blurs the field with hasFocus already false
    // (measured).
    await typeKeys(page, "i");
    check("INSERT before the document leave",
      await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    const otherTab = await openPage(chromePort, `http://127.0.0.1:${port}/fixture?case=elsewhere`);
    await otherTab.send("Page.bringToFront");
    await sleep(500);
    check("the document really did lose focus", await evaluate(page, "document.hasFocus()"), false);
    await page.send("Page.bringToFront");
    await sleep(500);
    check("a document leave comes back in the mode it was left in",
      await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await typeKeys(page, "<Esc>");
    try { otherTab.close(); } catch { /* ignore */ }

    await typeKeys(page, "<Esc>");

    // ---- an Escape whose KEYDOWN was swallowed (another extension, a key driver) ----
    // Only the keyup reaches us. Input Vim's fallback: handle Escape on keyup when the
    // keydown never arrived.
    await evaluate(page, "document.getElementById('ce').focus()");
    await waitFor(page, "document.getElementById('ce').hasAttribute('data-jsbarevi-active')", 3000);
    await typeKeys(page, "i");
    check("insert mode marks the field", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await evaluate(page, `document.getElementById('ce').dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true, composed: true }))`);
    await sleep(100);
    check("an Escape with no keydown still leaves INSERT", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "NORMAL");


    // A programmatic blur() is a function call, so no key handler can stop it: the
    // MAIN-world patch is what keeps the field focused.
    await evaluate(page, "document.getElementById('ce').blur()");
    check("the host cannot blur a field we own", await evaluate(page, "document.activeElement === document.getElementById('ce')"), true);

    // …but the patch is scoped by our marker: a field we do not manage keeps its Escape.
    await evaluate(page, "document.getElementById('secret').focus()");
    await evaluate(page, "document.getElementById('secret').blur()");
    check("an unmanaged field keeps native blur", await evaluate(page, "document.activeElement === document.getElementById('secret')"), false);

    // ---- repeated focus theft must not exhaust the guard ------------------
    // The cap exists to stop a focus LOOP; if it never reset, one bad session would
    // leave the extension permanently unable to keep focus ("until I click the box").
    for (let i = 0; i < 6; i++) {
      await evaluate(page, "document.getElementById('elsewhere').focus()");
      await sleep(140);
    }
    check("the guard still reclaims after repeated thefts", await evaluate(page, "document.activeElement.id"), "ce");

    // ---- a reclaim must not move the CURSOR ------------------------------
    // Every case above proves the guard gets focus BACK. None proved the caret came back
    // with it, and that is the whole of the OpenCode report (2026-12-01): Escape blurred the
    // composer, the guard reclaimed it, Chromium parked the caret at offset 0, and the engine
    // adopted that as the user's caret — `x` deleted the FIRST character of the prompt.
    //
    // The re-render is what makes it reproducible: a framework composer redraws itself from
    // state on the way out, which replaces the text NODE, so the browser has no selection to
    // restore and the caret really does land at 0. Focus alone is half of "the field comes
    // back the way it was left".
    await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/reclaim` });
    await waitFor(page, "!!document.getElementById('ce') && document.readyState === 'complete'", 8000);
    await evaluate(page, "document.getElementById('ce').focus()");
    check("the re-rendering composer attaches",
      await waitFor(page, "document.getElementById('ce').hasAttribute('data-jsbarevi-active')", 3000), true);
    await typeKeys(page, "<Esc>");
    await sleep(250);
    check("a reclaim after a re-render keeps focus", await evaluate(page, "document.activeElement.id"), "ce");
    check("and it is NORMAL, as the user left it", await evaluate(page, "document.getElementById('ce').getAttribute('data-jsbarevi-mode')"), "NORMAL");
    await typeKeys(page, "$");
    await typeKeys(page, "h");
    await typeKeys(page, "h");
    await typeKeys(page, "<Esc>");            // the host steals + re-renders again
    await sleep(250);
    const caret = await evaluate(page, `(() => {
      const ce = document.getElementById('ce');
      const s = window.getSelection();
      const r = s.getRangeAt(0);
      const p = r.cloneRange();
      p.selectNodeContents(ce);
      p.setEnd(r.startContainer, r.startOffset);
      return { at: p.toString().length, len: ce.textContent.length, focused: document.activeElement === ce };
    })()`);
    check("the reclaim leaves the caret where the user left it", caret.at, caret.len - 3);
    // Back to the main fixture: the per-site switch below asserts on its fields.
    await goto(page, port, "after-reclaim");

    // ---- per-site switch --------------------------------------------------
    await setSettings(worker, { disabledHosts: ["127.0.0.1"] });
    await sleep(200);
    check("disabling the site detaches what is live", await evaluate(page, "document.getElementById('search').hasAttribute('data-jsbarevi-active')"), false);
    check("disabling the site removes the badge", await evaluate(page, "!!document.querySelector('.jsbarevi-badge')"), false);
    await goto(page, port, "disabled");
    check("a site that is off does not attach", await focusAndAttach(page, "field"), false);

    // ---- deny list: the 0.7.1 key, then wildcards --------------------------
    // `disabledHosts` is what 0.7.1 wrote; an upgrade must keep honouring it.
    await setSettings(worker, { disabledHosts: ["127.0.0.1"], disabledSites: [] });
    await goto(page, port, "deny-legacy");
    check("the 0.7.1 key still excludes a host", await focusAndAttach(page, "field"), false);

    await setSettings(worker, { disabledHosts: [], disabledSites: ["127.0.0.*"] });
    await goto(page, port, "deny-wildcard");
    check("a wildcard host entry excludes the page", await focusAndAttach(page, "field"), false);

    await setSettings(worker, { disabledSites: ["127.0.0.5"] });
    await goto(page, port, "deny-anchored");
    check("an entry that is not this host does not exclude it", await focusAndAttach(page, "field"), true);

    await setSettings(worker, { disabledSites: [`http://127.0.0.1:${port}/fixture*`] });
    await goto(page, port, "deny-url");
    check("a URL entry excludes the page it names", await focusAndAttach(page, "field"), false);

    await setSettings(worker, { disabledSites: [`http://127.0.0.1:${port}/somewhere-else*`] });
    await goto(page, port, "deny-url-miss");
    check("a URL entry for another path leaves this one alone", await focusAndAttach(page, "field"), true);

    // ---- master switch ----------------------------------------------------
    await setSettings(worker, { disabledHosts: [], disabledSites: [], enabled: false });
    await goto(page, port, "master-off");
    check("the master switch stops everything", await focusAndAttach(page, "field"), false);

    await setSettings(worker, { enabled: true, disabledHosts: [], disabledSites: [] });
    await goto(page, port, "back-on");
    check("and turning it back on re-attaches", await focusAndAttach(page, "field"), true);

    // ---- the popup --------------------------------------------------------
    // The popup is its own esbuild entry now (it shares the deny-list parser with the
    // content script), and nothing else loads it. What is worth pinning is that the
    // packaged file runs at all and that a write from the UI lands in storage with the
    // 0.7.1 key emptied — the two ways a shared-parser/migration change goes wrong.
    await setSettings(worker, { enabled: true, disabledHosts: ["legacy.test"], disabledSites: ["*.example.com"] });
    const popup = await openPage(chromePort, `chrome-extension://${extId}/popup.html`);
    await waitFor(popup, "!!document.getElementById('patterns')", 8000);
    await sleep(300);
    check("the list is labelled as URLs, because an entry can be one page",
      await evaluate(popup, `document.querySelector("#excluded label").textContent.trim().startsWith("Excluded URLs")`), true);
    check("the popup loads and lists both spellings of the deny list",
      await evaluate(popup, "[...document.querySelectorAll('#patterns li code')].map((e) => e.textContent)"),
      ["*.example.com", "legacy.test"]);
    check("...after folding the 0.7.1 key into the list",
      await evaluate(worker, "chrome.storage.local.get('disabledHosts').then((s) => s.disabledHosts.length)"), 0);
    await evaluate(popup, `(() => {
      const el = document.getElementById('pattern');
      el.value = "added.test";
      el.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('add').click();
    })()`);
    await sleep(300);
    check("adding from the popup reaches storage",
      await evaluate(worker, "chrome.storage.local.get('disabledSites').then((s) => s.disabledSites.join(','))"),
      "*.example.com,legacy.test,added.test");
    await evaluate(popup, "document.querySelector('#patterns li .drop').click()");
    await sleep(300);
    check("removing from the popup reaches storage",
      await evaluate(worker, "chrome.storage.local.get('disabledSites').then((s) => s.disabledSites.join(','))"),
      "legacy.test,added.test");
    popup.close();
  } finally {
    try { page?.close(); } catch { /* ignore */ }
    try { worker?.close(); } catch { /* ignore */ }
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
