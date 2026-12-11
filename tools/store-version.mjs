#!/usr/bin/env node
// What is the Chrome Web Store actually serving?
//
// Asks Google's own update service — the same endpoint every Chrome install polls — for the
// published package, then reads `manifest.json` / `build.json` out of it. This is the only
// answer to "did my upload go live, and is it the build I tested?" that does not rely on a
// human reading a Store page (which is a JS app and redirects).
//
//   npm run store:version
//
// Exit 0 when it could read the live version; prints whether it matches package.json.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessVersion } from "./harness-version.mjs";

const ID = "kjkagomcgiagbieohmbapadgjojcpmea";
const UPDATE_URL = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=140&acceptformat=crx2,crx3&x=id%3D${ID}%26uc`;

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const res = await fetch(UPDATE_URL, { redirect: "follow" });
if (!res.ok) {
  console.error(`could not reach the update service: HTTP ${res.status}`);
  process.exit(1);
}
const crx = Buffer.from(await res.arrayBuffer());

// CRX3 = "Cr24" + version(4) + headerLength(4) + header + a plain ZIP. Find the zip by its
// local-file-header magic rather than parsing protobuf — the same trick the release gate uses
// on the artifact, and it works for CRX2 as well.
const zipStart = crx.indexOf(Buffer.from("PK\x03\x04", "binary"));
if (zipStart < 0) {
  console.error("no ZIP payload inside the CRX — is this really a package?");
  process.exit(1);
}

// Read an entry out of the payload with `unzip` — the same tool the release gate trusts. A
// hand-rolled parser is tempting and wrong: a streamed entry keeps its sizes in the central
// directory, so the local header reads 0 and inflate fails (learned the hard way here).
const tmpZip = path.join(os.tmpdir(), `jsbarevi-live-${process.pid}.zip`);
fs.writeFileSync(tmpZip, crx.subarray(zipStart));
const readEntry = (name) => {
  try {
    return execFileSync("unzip", ["-p", tmpZip, name], { maxBuffer: 8 << 20 });
  } catch {
    return null;
  }
};

const manifestRaw = readEntry("manifest.json");
if (!manifestRaw) {
  console.error("manifest.json not found inside the published package");
  process.exit(1);
}
const manifest = JSON.parse(manifestRaw.toString("utf8"));
const buildRaw = readEntry("build.json");
const build = buildRaw ? JSON.parse(buildRaw.toString("utf8")) : null;

fs.rmSync(tmpZip, { force: true });
const sha = crypto.createHash("sha256").update(crx).digest("hex");
const same = manifest.version === harnessVersion(pkg, "extension");

console.log(`\nlive on the Chrome Web Store (as Google serves it)`);
console.log(`  version      ${manifest.version}`);
console.log(`  version_name ${manifest.version_name || "(none)"}`);
if (build) console.log(`  build.json   ${build.version_name} · stamp ${build.stamp}`);
console.log(`  crx          ${crx.length} B · sha256 ${sha}`);
console.log(`\n  local package.json ${harnessVersion(pkg, "extension")} → ${same ? "\x1b[32mmatches the live build\x1b[0m" : "\x1b[33mdiffers (local is ahead — expected between releases)\x1b[0m"}\n`);

process.exit(0);
