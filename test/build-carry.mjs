// Regression test: an extension rebuild must not delete the other tools' payloads.
//
// `build-extension.mjs` clears its output directory because the extension package must
// not contain stale files — but dist/ also holds the page-world payloads the Cursor /
// Lark / chat-webview installers read and the Web Store zips. On 2026-12-16 a release
// check (which calls `npm run build:ext`) wiped dist/cursor-payload.js and the Cursor
// patcher refused to run until it was rebuilt by hand. Every `*-payload.js` and `.zip`
// must survive a rebuild byte-for-byte; only files owned by the extension build are
// replaced.
//
//   node test/build-carry.mjs

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "jsbarevi-build-carry-"));

const carried = {
  "lark-payload.js": "/* lark-payload sentinel */\n",
  "cursor-payload.js": "/* cursor-ext-patch — injected sentinel */\n",
  "webview-payload.js": "/* webview-payload sentinel */\n",
  "jsbarevi-0.0.1.zip": "PK old store zip sentinel\n",
};
for (const [name, data] of Object.entries(carried)) {
  fs.writeFileSync(path.join(out, name), data);
}
fs.writeFileSync(path.join(out, "stale-extension-file.js"), "not ours after the rebuild\n");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       ${detail}`}`);
  ok ? pass++ : fail++;
};

try {
  execFileSync(process.execPath, [path.join(ROOT, "tools", "build-extension.mjs"), "--no-zip", "--out", out], {
    cwd: ROOT,
    stdio: "inherit",
  });
  for (const [name, data] of Object.entries(carried)) {
    const target = path.join(out, name);
    const got = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    check(`${name} carried across rebuild`, got === data, `got ${JSON.stringify(got)}`);
  }
  check("stale extension file removed", !fs.existsSync(path.join(out, "stale-extension-file.js")));
  check("extension manifest rebuilt", fs.existsSync(path.join(out, "manifest.json")));
} finally {
  fs.rmSync(out, { recursive: true, force: true });
}

console.log(`\n${fail ? "\x1b[31mFAIL\x1b[0m" : "\x1b[32mOK\x1b[0m"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
