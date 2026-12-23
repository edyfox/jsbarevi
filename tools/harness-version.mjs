// Version numbers, per artefact.
//
//   package.json  version             the ENGINE (src/engine/). Bumps when the engine changes.
//   harnesses.extension               input box + textarea + the no-model contenteditable
//                                     Chrome extension harness. This is the number the Chrome Web
//                                     Store sees.
//
// Never hard-code a version in a source file: these come from package.json.

import fs from "node:fs";
import path from "node:path";

export const FAMILIES = ["extension"];

export function readPackage(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
}

/** The engine's version. */
export function engineVersion(pkg) {
  return String(pkg.version || "0.0.0");
}

/**
 * A harness's version. Falls back to the engine's when a family has not been split off yet, so a
 * new seam works before anyone decides it needs its own line.
 */
export function harnessVersion(pkg, family) {
  const own = pkg.harnesses && pkg.harnesses[family];
  return String(own || pkg.version || "0.0.0");
}

/** `jsbarevi extension 1.0.0+abc1234 (engine 0.13.0)` — one line that names the facts. */
export function versionLabel(pkg, family, stamp) {
  return `jsbarevi ${family} ${harnessVersion(pkg, family)}+${stamp} (engine ${engineVersion(pkg)})`;
}

/** The stamp a page, a payload banner or the status line should print for this family. */
export function harnessStamp(pkg, family, stamp) {
  return `${harnessVersion(pkg, family)}+${stamp}`;
}
