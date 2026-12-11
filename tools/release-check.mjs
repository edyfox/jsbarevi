#!/usr/bin/env node
// Release gate: prove the ARTIFACT works before it is uploaded.
//
// Why this exists (2026-11-30): 0.6.1 was published to the Chrome Web Store and was broken,
// and nothing in the process could have noticed — the tests ran against `dist/`, the upload
// came from `dist/jsbarevi-<v>.zip`, and nothing ever loaded the zip. A release is the one
// moment where "it works on my tree" is not the question; the question is "does the file I am
// about to give 100% of users work".
//
// It refuses to pass unless ALL of these hold:
//   1. the working tree is clean           — a build from a dirty tree stamps `+dirty`
//   2. this version is not already tagged   — publishing over a tag is a silent re-release
//   3. the full suite passes                — `npm run test:all`
//   4. the zip extracts and is self-consistent (manifest version/version_name == build.json)
//   5. THE EXTRACTED ZIP passes the packaged-extension e2e
//   6. the sha256 is printed for the upload record / `git tag -a` message
//
// Usage:  npm run release:check            (full gate)
//         npm run release:check -- --fast  (skip test:all; for a re-run after a docs change)

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { harnessVersion } from "./harness-version.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAST = process.argv.includes("--fast");
const steps = [];
let failed = false;

const ok = (name, detail = "") => { steps.push(`  \x1b[32mPASS\x1b[0m ${name}${detail ? ` — ${detail}` : ""}`); };
const bad = (name, detail = "") => { failed = true; steps.push(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? ` — ${detail}` : ""}`); };
const skip = (name) => { steps.push(`  \x1b[33mSKIP\x1b[0m ${name}`); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts });
const git = (args) => run("git", args, { cwd: ROOT });

function step(name, fn) {
  try { fn(); } catch (err) { bad(name, err.message.split("\n")[0]); }
}

// 1. clean tree -----------------------------------------------------------------
step("working tree is clean", () => {
  const out = git(["status", "--porcelain"]).stdout.trim();
  if (out) throw new Error(`${out.split("\n").length} uncommitted path(s); a build from a dirty tree stamps +dirty`);
  ok("working tree is clean");
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

// 2. version not already released ----------------------------------------------
step(`0.0.0 is untouched`.replace("0.0.0", harnessVersion(pkg, "extension")), () => {
  const tag = `v${harnessVersion(pkg, "extension")}`;
  const exists = git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).status === 0;
  if (exists) throw new Error(`${tag} already exists — publishing this again is a silent re-release; bump the version`);
  ok(`${tag} is a new version`, harnessVersion(pkg, "extension"));
});

// STOP HERE if preflight failed. Building anyway would overwrite
// `dist/jsbarevi-<version>.zip` — the file named exactly like the published artifact — with
// bytes from a different commit. That is the provenance trap this gate exists to prevent
// (it happened on the first run of this script, against the real 0.7.0 zip).
if (failed) {
  console.log(`\n${steps.join("\n")}`);
  console.log("\n\x1b[31mRELEASE BLOCKED\x1b[0m before the build — nothing was overwritten.\n");
  process.exit(1);
}

// 3. full suite -----------------------------------------------------------------
if (FAST) skip("full suite (--fast)");
else step("full suite (npm run test:all)", () => {
  const r = run("npm", ["run", "test:all"], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`test:all exited ${r.status}`);
  ok("full suite (npm run test:all)", "all suites green");
});

// 4. build + extract ------------------------------------------------------------
let artifact = null;
step("build the artifact", () => {
  const r = run("npm", ["run", "build:ext"], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`build:ext exited ${r.status}`);
  artifact = path.join(ROOT, "dist", `jsbarevi-${harnessVersion(pkg, "extension")}.zip`);
  if (!fs.existsSync(artifact)) throw new Error(`no artifact at ${path.relative(ROOT, artifact)}`);
  ok("build the artifact", `${path.relative(ROOT, artifact)} (${fs.statSync(artifact).size} B)`);
});

let extracted = null;
step("extract the artifact", () => {
  extracted = fs.mkdtempSync(path.join(os.tmpdir(), "jsbarevi-release-"));
  const r = run("unzip", ["-q", artifact, "-d", extracted]);
  if (r.status !== 0) throw new Error(`unzip exited ${r.status}`);
  ok("extract the artifact", path.basename(extracted));
});

// 5. the artifact is self-consistent --------------------------------------------
step("artifact says what it is", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, "manifest.json"), "utf8"));
  const build = JSON.parse(fs.readFileSync(path.join(extracted, "build.json"), "utf8"));
  if (manifest.version !== harnessVersion(pkg, "extension")) throw new Error(`manifest ${manifest.version} != package ${harnessVersion(pkg, "extension")}`);
  if (build.harness_version !== harnessVersion(pkg, "extension")) throw new Error(`build.json harness_version ${build.harness_version} != harnesses.extension ${harnessVersion(pkg, "extension")}`);
  if (!manifest.version_name || !manifest.version_name.startsWith(`${harnessVersion(pkg, "extension")}+`)) throw new Error(`bad version_name ${manifest.version_name}`);
  if (manifest.version_name.includes("dirty")) throw new Error(`artifact is stamped DIRTY: ${manifest.version_name}`);
  if (!fs.readFileSync(path.join(extracted, "content.js"), "utf8").includes("jsbarevi")) throw new Error("content.js does not look like ours");
  ok("artifact says what it is", `${manifest.version_name}, ${fs.readdirSync(extracted).length} files`);
});

// 6. THE EXTRACTED ZIP passes the packaged-extension e2e -------------------------
step("the extracted artifact works in Chrome", () => {
  const r = run("node", ["test/extension-e2e.mjs"], { stdio: "inherit", env: { ...process.env, JSBAREVI_EXT_DIR: extracted } });
  if (r.status !== 0) throw new Error(`extension-e2e exited ${r.status} against the EXTRACTED artifact`);
  ok("the extracted artifact works in Chrome", "packaged-extension e2e green");
});

// summary -----------------------------------------------------------------------
if (extracted) fs.rmSync(extracted, { recursive: true, force: true });
console.log(`\n${steps.join("\n")}`);

if (failed) {
  console.log("\n\x1b[31mRELEASE BLOCKED\x1b[0m — do not upload. Fix the failures above.\n");
  process.exit(1);
}

const sha = crypto.createHash("sha256").update(fs.readFileSync(artifact)).digest("hex");
const size = fs.statSync(artifact).size;
console.log(`\n\x1b[32mRELEASE READY\x1b[0m — upload \x1b[1m${path.relative(ROOT, artifact)}\x1b[0m`);
console.log(`  size   ${size} B`);
console.log(`  sha256 ${sha}`);
console.log(`\n  then:  git tag -a v${harnessVersion(pkg, "extension")} <commit> -m "jsbarevi <version>+<commit> — published <date> ..."`);
console.log(`  and run the MANUAL smoke list in docs/EXTENSION.md § "Before you upload" —`);
console.log(`  a machine cannot log into Gmail, Keep, Cursor or Lark.\n`);
