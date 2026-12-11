#!/usr/bin/env node
// Bump ONE number, and only that one.
//
//   node tools/bump-harness.mjs engine    patch|minor|major|X.Y.Z
//   node tools/bump-harness.mjs extension patch|minor|major|X.Y.Z
//   node tools/bump-harness.mjs lark      patch|minor|major|X.Y.Z
//
// Why a tool: the failure this replaces is a single shared number, where changing a Lark-only
// harness moved the Chrome Web Store version for code the extension does not contain. A command
// that names the artefact makes the wrong bump impossible, and prints the other two numbers so it
// is obvious that they did not move.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const [target, how] = process.argv.slice(2);
const KIND = ["engine", "extension", "lark"];
if (!KIND.includes(target)) {
  console.error(`usage: bump-harness.mjs <${KIND.join("|")}> <patch|minor|major|X.Y.Z>`);
  process.exit(1);
}

const file = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
const current = target === "engine"
  ? String(pkg.version || "0.0.0")
  : String((pkg.harnesses && pkg.harnesses[target]) || pkg.version || "0.0.0");

const next = !how ? "" : /^\d+\.\d+\.\d+$/.test(how) ? how : (() => {
  const [maj, min, pat] = current.split(".").map(Number);
  if (how === "major") return `${maj + 1}.0.0`;
  if (how === "minor") return `${maj}.${min + 1}.0`;
  if (how === "patch") return `${maj}.${min}.${pat + 1}`;
  return "";
})();
if (!next) {
  console.error("usage: bump-harness.mjs <engine|extension|lark> <patch|minor|major|X.Y.Z>");
  process.exit(1);
}

if (target === "engine") pkg.version = next;
else pkg.harnesses = { ...(pkg.harnesses || {}), [target]: next };
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");

const shown = (name) => name === "engine"
  ? pkg.version
  : (pkg.harnesses && pkg.harnesses[name]) || pkg.version;
console.log(`bumped ${target}: ${current} -> ${next}`);
console.log(`  engine    ${shown("engine")}`);
console.log(`  extension ${shown("extension")}   <- Chrome Web Store version`);
console.log(`  lark      ${shown("lark")}`);
