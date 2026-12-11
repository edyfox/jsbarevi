// Bundle a HARNESS ENTRY for a page-world payload.
//
// A page-world host (Lark) and an Electron workbench (Cursor) cannot use a content script, so they
// get one classic script containing the harness they need. What they must NOT get is the extension
// bundle: the Lark payload used to be built by calling build-extension.mjs and inlining its
// content.js, which dragged the site deny list, `chrome.*` wiring and the popup protocol into a
// hacked binary (measured 2026-12-12, see tools/check-separation.mjs).
//
// So a payload names its OWN entry point here. The esbuild options are shared with the extension
// build on purpose — the ENGINE inside must be the same bytes the tests cover — but the entry, and
// therefore everything compiled in, is the harness's own.
//
// The packager is still invoked, never re-implemented, for the options.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `{ source }` for one harness entry, bundled exactly the way the extension bundles its own.
 *
 * `onceGlobal` is the duplicate-injection guard: two copies of the engine on one document is the
 * failure this project has paid for, and a payload can be appended twice by a re-patch.
 */
export function bundleHarnessEntry(entryRelPath, { onceGlobal = "__jsbareviPayload", label = "" } = {}) {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "jsbarevi-harness-"));
  try {
    const banner = `/* jsbarevi ${label || "harness"} — one bundled classic script (esbuild), no module loader */`;
    const outfile = path.join(outdir, "harness.js");
    esbuild.buildSync({
      entryPoints: [path.join(ROOT, entryRelPath)],
      outfile,
      bundle: true,
      format: "iife",
      platform: "browser",
      target: ["chrome110"],
      charset: "utf8",
      legalComments: "none",
      banner: { js: `${banner}\nif (globalThis.${onceGlobal}) {\n  try { console.warn("[jsbarevi] a second copy of this harness was loaded into the same page; the first copy owns it. This copy stands down."); } catch (e) {}\n} else {\n  globalThis.${onceGlobal} = true;` },
      footer: { js: "\n}" },
      logLevel: "warning",
    });
    const source = fs.readFileSync(outfile, "utf8");
    if (/^\s*(import|export)\s/m.test(source)) throw new Error(`${entryRelPath} bundled to module syntax; a payload must be a classic script`);
    return { source };
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

/**
 * The MAIN-world blur guard, as a standalone classic script.
 *
 * Shared host code, not extension code: a content script's world cannot patch the page's
 * `HTMLElement.prototype`, so any harness that needs Escape not to blur the field carries this.
 */
export function blurGuardSource() {
  return fs.readFileSync(path.join(ROOT, "extension", "src", "escape-blocker.js"), "utf8");
}

/** `{ content, blocker }` — the EXTENSION's two classic scripts, freshly built. Keep for the
 *  payloads that genuinely package the extension harness (the Cursor / webview seams). */
export function bundleContentScripts() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jsbarevi-payload-"));
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, "tools", "build-extension.mjs"), "--no-zip", "--out", tmp,
    ], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    const read = (name) => {
      const file = path.join(tmp, name);
      if (!fs.existsSync(file)) throw new Error(`build-extension produced no ${name}`);
      const source = fs.readFileSync(file, "utf8");
      if (/^\s*(import|export)\s/m.test(source)) throw new Error(`${name} is not a classic script`);
      return source;
    };
    let build = {};
    try { build = JSON.parse(fs.readFileSync(path.join(tmp, "build.json"), "utf8")); } catch { /* older packager */ }
    return { content: read("content.js"), blocker: read("escape-blocker.js"), build };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
