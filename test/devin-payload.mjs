// End-to-end test for the DEVIN DESKTOP PAYLOAD — the artefact the Devin installer puts
// beside workbench.html and sessions.html.
//
// Devin's agent composers are Slate contenteditables (`[data-slate-editor]`); Monaco
// stays native. The fixture leans on the host's own CSP shape (script-src 'self'
// 'unsafe-eval' blob: + require-trusted-types-for 'script') so a future payload change
// that needs dynamic script injection or eval fails here.
//
//   node test/devin-payload.mjs

import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, evaluate, waitFor, typeKeys, sleep } from "./lib/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAYLOAD = path.join(ROOT, "dist", "devin-payload.js");

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Devin</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*">
<style>
  body{font:16px system-ui;margin:0;padding:20px;background:#1f1f1f;color:#e6e8eb}
  [contenteditable],textarea{width:520px;min-height:60px;padding:10px;margin:10px 0;
    border:1px solid #333;border-radius:6px;background:#171717;outline:none;white-space:pre-wrap}
</style></head>
<body>
<div class="chat-client-root"><div id="slateInput" data-slate-editor="true" contenteditable="true" role="textbox">hello devin</div></div>
<div class="monaco-editor" id="editorSurface"><textarea class="inputarea" id="monacoInput">const answer = 42;</textarea></div>
<div id="stray" contenteditable="true">not a composer</div>
<script src="/devin-payload.js"></script>
</body></html>`;

function build() {
  execFileSync(process.execPath, [path.join(ROOT, "tools", "devin-payload.mjs")], { cwd: ROOT, stdio: "inherit" });
}

function serve() {
  const server = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    if (url === "/devin-payload.js") {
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

const consumed = (page, selector) => evaluate(page, `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  el.focus();
  const e = new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e.defaultPrevented;
})()`);

async function main() {
  build();
  const server = await serve();
  const port = server.address().port;
  const chromePort = 9720 + Math.floor(Math.random() * 100);
  const { child } = await launchChrome({ port: chromePort });
  let page;
  try {
    page = await openPage(chromePort, `http://127.0.0.1:${port}/`);
    await waitFor(page, "!!globalThis.__devinVimInjected", 10000);
    await sleep(200);

    check("the payload ran", await evaluate(page, "!!globalThis.__devinVimInjected"), true);
    check("it defines the host gate", await evaluate(page, "typeof globalThis.jsbareviHostGate"), "function");
    check("it left a breadcrumb", await evaluate(page, "(localStorage.getItem('devinExtProof') || '').includes('devin-')"), true);
    check("Monaco stays native", await consumed(page, "#monacoInput"), false);
    check("a bare contenteditable stays native", await consumed(page, "#stray"), false);
    check("no engine attached yet", await evaluate(page, "document.querySelectorAll('.jsbarevi-badge').length"), 0);

    await evaluate(page, "document.getElementById('slateInput').focus()");
    await sleep(300);
    check("Slate composer is ours, starting in INSERT",
      await evaluate(page, "document.getElementById('slateInput').getAttribute('data-jsbarevi-mode')"), "INSERT");
    await typeKeys(page, "<Esc>");
    check("Escape reaches NORMAL",
      await evaluate(page, "document.getElementById('slateInput').getAttribute('data-jsbarevi-mode')"), "NORMAL");
    const before = await evaluate(page, "document.getElementById('slateInput').innerText");
    await typeKeys(page, "dw");
    check("dw edits the host's DOM", (await evaluate(page, "document.getElementById('slateInput').innerText")) !== before, true);
    await typeKeys(page, "u");
    check("u restores it", await evaluate(page, "document.getElementById('slateInput').innerText"), before);
    await typeKeys(page, "i<Esc>");
    await evaluate(page, "document.getElementById('slateInput').focus()");
    await sleep(150);
    await typeKeys(page, "iabc");
    check("insert-mode typing still lands in the composer",
      (await evaluate(page, "document.getElementById('slateInput').innerText")).includes("abc"), true);

    console.log(`\n${fail === 0 ? "\x1b[32m" : "\x1b[31m"}${pass} passed, ${fail} failed\x1b[0m`);
    process.exit(fail === 0 ? 0 : 1);
  } finally {
    try { page?.close(); } catch { /* ignore */ }
    child.kill("SIGKILL");
    server.close();
  }
}

main().catch((err) => { console.error("devin-payload test crashed:", err); process.exit(2); });
