#!/usr/bin/env node
/**
 * Ship: build the package and install it into the homes that load it from disk.
 *
 *     node tools/ship.mjs               # build + sync the OpenCode desktop extension
 *     node tools/ship.mjs --no-sync     # build (and the zip) only
 *     node tools/ship.mjs --lark        # …and rebuild the Lark payload, print the patch
 *     node tools/ship.mjs --patch       # …and re-patch OpenCode's loader (one command)
 *
 * Why this exists: the same three steps (build, zip, copy into the desktop's extension
 * directory) were done by hand four times, and hand-copies drift — one of them left a
 * stale `content.js` next to an updated `manifest.json`, which reads as "the new feature
 * does not work" rather than as a bad copy.
 *
 * `--patch` closes the other hand-off: the seam that loads these extensions lives in an
 * extracted app/ directory, which a fresh app.asar silently overshadows after an app
 * update. `_local/bin/opencode-ext-patch patch` now ships first and patches second, so
 * this flag is the same two steps with the build already done (`--no-ship` on that side).
 * Either command brings OpenCode fully current.
 *
 * What it does NOT do: restart anything. The desktop app loads the extension into its
 * persistent session at startup, and the Lark seam is an asar patch that needs Lark
 * closed. Both are printed at the end instead of guessed at.
 *
 * Recovery: the previous copy of the extension directory is MOVED aside, never deleted
 * (`<dir>.<timestamp>`), so a bad ship is one `mv` from undone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { harnessVersion } from "./harness-version.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const DESKTOP_ROOT = path.join(os.homedir(), ".local", "share", "opencode-desktop-extensions");
const DESKTOP_EXT = path.join(DESKTOP_ROOT, "jbarevi");
/**
 * Where a replaced copy goes.
 *
 * NOT next to the live one. The desktop loader treats every subdirectory holding a
 * `manifest.json` as an extension and — for the app's own `oc://` window, which no
 * content-script match pattern can reach — concatenates ALL of their content scripts
 * into ONE page-world bundle. A backup kept beside the live copy therefore loads as a
 * second, older copy of this extension on every page: two engines on one composer, one
 * of them eating the keys while the other shows the badge. That is the "the badge says
 * -- INSERT -- but every key is a normal-mode command" report (2026-11-16).
 */
const RETIRED = path.join(os.homedir(), ".local", "state", "jsbarevi", "ships");
// Built for host page worlds, not part of a browser extension: each one is a payload its
// own installer injects. Never copy them into the desktop extension directory.
const NOT_AN_EXTENSION_FILE = new Set(["lark-payload.js", "cursor-payload.js", "webview-payload.js"]);

const args = process.argv.slice(2);
const sync = !args.includes("--no-sync");
const lark = args.includes("--lark");
const patch = args.includes("--patch");
if (patch && !sync) {
  console.error("--patch needs the desktop sync it just verified — drop --no-sync");
  process.exit(1);
}

function run(file, argv, opts = {}) {
  execFileSync(file, argv, { cwd: ROOT, stdio: "inherit", ...opts });
}

function stamp(msg) {
  console.log(`\x1b[1m${msg}\x1b[0m`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
stamp(`ship jsbarevi ${harnessVersion(pkg, "extension")}`);

// 1. Build (the packager stamps the build id, substitutes the manifest version, and
//    writes dist/ + the Web Store zip).
run(process.execPath, [path.join(ROOT, "tools", "build-extension.mjs")]);

// 2. Verify what was built, not what we intended to build.
const manifest = JSON.parse(fs.readFileSync(path.join(DIST, "manifest.json"), "utf8"));
if (manifest.version !== harnessVersion(pkg, "extension")) {
  console.error(`manifest version ${manifest.version} != package ${harnessVersion(pkg, "extension")}`);
  process.exit(1);
}
const build = JSON.parse(fs.readFileSync(path.join(DIST, "build.json"), "utf8"));
// The zip must be THIS version's. A carried-over zip from a previous release is worse than
// no zip at all, because it looks like the artifact you asked for.
const zipName = `jsbarevi-${harnessVersion(pkg, "extension")}.zip`;
const zip = fs.existsSync(path.join(DIST, zipName)) ? zipName : null;
console.log(`  manifest   ${manifest.version} (${manifest.version_name})`);
console.log(`  build      ${build.stamp ?? build.build ?? JSON.stringify(build).slice(0, 60)}`);
if (!zip) {
  console.error(`  zip        MISSING: dist/${zipName} was not produced`);
  process.exit(1);
}
console.log(`  zip        dist/${zip} (${(fs.statSync(path.join(DIST, zip)).size / 1024).toFixed(0)} KiB)`);

// 3. Sync the desktop extension directory: move the old one aside, copy the new one in.
if (sync) {
  if (!fs.existsSync(DESKTOP_EXT)) {
    console.log(`  desktop    ${DESKTOP_EXT} does not exist — not an OpenCode install? skipped`);
  } else {
    // Anything else named jbarevi* in that root is a copy the loader will ALSO load —
    // including every `<dir>.<timestamp>` a previous ship left behind. Move them out
    // first (never delete: they stay recoverable under RETIRED), or the app runs several
    // engines on the same field and the keystrokes go to whichever loaded first.
    const strays = fs.readdirSync(DESKTOP_ROOT)
      .filter((name) => /^jbarevi([.-]|$)/.test(name) && name !== "jbarevi")
      .map((name) => path.join(DESKTOP_ROOT, name))
      .filter((dir) => fs.existsSync(path.join(dir, "manifest.json")));
    if (strays.length) {
      fs.mkdirSync(RETIRED, { recursive: true });
      for (const dir of strays) {
        const target = path.join(RETIRED, path.basename(dir));
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(dir, target);
        console.log(`  retired    ${path.basename(dir)} -> ${target}  (a duplicate the loader would have run)`);
      }
    }

    const previous = fs.readFileSync(path.join(DESKTOP_EXT, "manifest.json"), "utf8");
    const previousVersion = JSON.parse(previous).version;
    const retired = path.join(RETIRED, `jbarevi.${new Date().toISOString().replace(/[:.]/g, "-")}`);
    fs.mkdirSync(RETIRED, { recursive: true });
    fs.renameSync(DESKTOP_EXT, retired);
    fs.mkdirSync(DESKTOP_EXT, { recursive: true });
    for (const entry of fs.readdirSync(DIST)) {
      if (NOT_AN_EXTENSION_FILE.has(entry) || entry.endsWith(".zip")) continue;
      fs.cpSync(path.join(DIST, entry), path.join(DESKTOP_EXT, entry), { recursive: true });
    }
    const after = JSON.parse(fs.readFileSync(path.join(DESKTOP_EXT, "manifest.json"), "utf8"));
    console.log(`  desktop    ${previousVersion} -> ${after.version}  (previous kept at ${retired})`);
    if (after.version !== harnessVersion(pkg, "extension")) {
      console.error("copy did not take: the desktop manifest still disagrees");
      process.exit(1);
    }
    // Verify the invariant, not the intention: the loader sees directories, so exactly
    // one of them may be ours after this run.
    const stillLoaded = fs.readdirSync(DESKTOP_ROOT)
      .filter((name) => /^jbarevi([.-]|$)/.test(name))
      .filter((name) => fs.existsSync(path.join(DESKTOP_ROOT, name, "manifest.json")));
    if (stillLoaded.length !== 1) {
      console.error(`  desktop    ${stillLoaded.length} loadable jbarevi directories in ${DESKTOP_ROOT}: ${stillLoaded.join(", ")}`);
      process.exit(1);
    }
  }
}

// 4. The page-world payloads. `build-extension.mjs` clears dist/ because it knows only
//    about the extension itself, and each Cursor / chat-webview installer installs exactly
//    one of these artifacts. A ship that skips them leaves those installers with nothing:
//    they fall back to the retired Input Vim builder and FAIL on a manifest that no longer
//    exists (`opencode-desktop-extensions/input-vim`) — an error that names the wrong
//    problem. Build them here, so the build and the seam stay one operation.
for (const [tool, artifact] of [
  ["cursor-payload.mjs", "cursor-payload.js"],
  ["webview-payload.mjs", "webview-payload.js"],
]) {
  run(process.execPath, [path.join(ROOT, "tools", tool)]);
  const built = path.join(DIST, artifact);
  if (!fs.existsSync(built)) {
    console.error(`  ${artifact.padEnd(18)} MISSING: nothing was produced`);
    process.exit(1);
  }
  console.log(`  ${artifact.padEnd(18)} dist/${artifact} (${(fs.statSync(built).size / 1024).toFixed(0)} KiB)`);
}

// 5. Lark's payload is a different artifact (page world, no extension machinery).
if (lark) {
  run(process.execPath, [path.join(ROOT, "tools", "lark-payload.mjs")]);
  console.log(`  lark       payload rebuilt: dist/lark-payload.js`);
}

// 6. The OpenCode seam itself. Our loader lives in an extracted `app/` directory that a
//    fresh `app.asar` quietly outranks, so an app update leaves the extension dir
//    perfectly healthy and completely unused. `--no-ship` stops the patcher rebuilding
//    what this run just built; it still patches and verifies.
if (patch) {
  const patcher = path.resolve(ROOT, "..", "..", "_local", "bin", "opencode-ext-patch");
  if (!fs.existsSync(patcher)) {
    console.error(`  patch      MISSING: ${patcher}`);
    process.exit(1);
  }
  console.log(`  patch      ${patcher} patch --no-ship`);
  run(patcher, ["patch", "--no-ship"], { cwd: path.resolve(ROOT, "..", "..") });
}

stamp("next");
if (sync) console.log("  · restart the OpenCode desktop app (the extension loads at startup, into its persistent session)");
console.log("  · Cursor:    ../../_local/bin/cursor-ext-patch patch          (needs sudo; then restart Cursor)");
console.log("  · webviews:  ../../_local/bin/chat-webview-ext-patch patch    (no sudo; then restart the editor)");
if (lark) {
  // The env var is not optional: without it the installer assembles the LEGACY Input Vim
  // payload and quietly skips ours ("no Input Vim extension ... this path assembles the
  // legacy payload"), which reads as a successful no-op.
  console.log("  · close Lark, then:");
  console.log(`      LARK_PAYLOAD_FROM=${path.join(ROOT, "dist", "lark-payload.js")} \\`);
  console.log("        ../../_local/bin/lark-ext-patch patch        (then reopen Lark)");
}
console.log("  · Chromebook / other Chrome: chrome://extensions → Developer mode → Load unpacked → dist/");
