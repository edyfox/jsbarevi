// Version numbers, per artefact.
//
// One number for everything was wrong in a specific way: a change to a HARNESS for one app (Lark)
// forced a new Chrome Web Store version, so the extension's public number moved for code the
// extension does not contain. Three lines now, and each bumps for its own reason:
//
//   package.json  version             the ENGINE (src/engine/). Bumps when the engine changes.
//   harnesses.extension               input box + textarea + the no-model contenteditable
//                                     harness. Bumps for any of those. This is the number the
//                                     Chrome Web Store sees.
//   harnesses.lark                    the invasive Lark harness (driver + payload). Bumps for Lark
//                                     work only, and never moves the extension's number.
//
// A surface that packages the extension harness (the Cursor and webview payloads) uses the
// extension number, because that is what it contains. It declares its own NAME, not a version.
//
// Never hard-code a version in a source file: every one of these comes from package.json.

import fs from "node:fs";
import path from "node:path";

export const FAMILIES = ["extension", "lark"];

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

/** `jsbarevi lark 0.13.1+abc1234 (engine 0.13.0)` — one line that names all three facts. */
export function versionLabel(pkg, family, stamp) {
  return `jsbarevi ${family} ${harnessVersion(pkg, family)}+${stamp} (engine ${engineVersion(pkg)})`;
}

/** The stamp a page, a payload banner or the status line should print for this family. */
export function harnessStamp(pkg, family, stamp) {
  return `${harnessVersion(pkg, family)}+${stamp}`;
}
