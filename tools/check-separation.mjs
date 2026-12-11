#!/usr/bin/env node
// Each artifact may contain ONLY its own harness.
//
// Two failures this exists to stop, both real on 2026-12-12:
//   * Lark code compiled into the Chrome extension (the extension imported the Lark driver and the
//     model-space machinery it does not use);
//   * the extension's content script inlined into the Lark payload (deny list, chrome.* wiring,
//     escape-blocker) because the payload builder reused the extension build.
//
// Neither is a packaging nicety. Shipping Lark code in the extension means the extension's public
// version carries a harness for one app it cannot serve; inlining the extension into a hacked
// binary means every extension-only decision (site deny list, store review) rides along into a
// build nobody can review.
//
//   node tools/check-separation.mjs            report (exit 0)
//   node tools/check-separation.mjs --strict   fail on any violation
//
// Run it after a build. It reads the BUILT artifacts, because the point is what ships, not what the
// source graph looks like.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const strict = process.argv.includes("--strict");

const RULES = [
  {
    file: "dist/content.js",
    who: "the EXTENSION bundle",
    // A DOM-owned host never needs any of this.
    forbid: ["__larkVimCfg", "larkDriver", "lark-driver", "hostEditorOf", "insertEnter", "modelOnly", "lineOpenBlocked", "jsbareviHarness"],
    why: "Lark is a per-app harness; it must not ship to the Chrome Web Store inside the extension.",
  },
  {
    file: "dist/lark-payload.js",
    who: "the LARK payload",
    // Extension-only decisions must not ride into a hacked binary.
    forbid: ["sitePatterns", "isExcluded", "chrome.runtime", "escape-blocker", "jsbarevi:settings"],
    why: "the extension's site deny list and chrome.* wiring belong to the extension, not to an app payload.",
  },
];

let bad = 0;
for (const rule of RULES) {
  const file = path.join(ROOT, rule.file);
  if (!fs.existsSync(file)) { console.log(`  ? ${rule.who}: ${rule.file} not built`); continue; }
  const text = fs.readFileSync(file, "utf8");
  const hits = rule.forbid
    .map((needle) => [needle, text.split(needle).length - 1])
    .filter(([, n]) => n > 0);
  if (!hits.length) { console.log(`  ok ${rule.who}: clean`); continue; }
  bad++;
  console.log(`  ✗ ${rule.who} (${rule.file})`);
  for (const [needle, n] of hits) console.log(`      ${needle} × ${n}`);
  console.log(`      ${rule.why}`);
}

if (bad) {
  const tail = "\nthe split is tracked in docs/DECISIONS.md (2026-12-12) - one entry point per harness";
  if (strict) { console.error(`\n${bad} artifact(s) carry another harness${tail}`); process.exit(1); }
  console.log(`\n${bad} artifact(s) carry another harness (report only)${tail}`);
} else {
  console.log("\neach artifact contains only its own harness");
}
