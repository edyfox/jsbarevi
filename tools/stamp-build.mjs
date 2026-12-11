#!/usr/bin/env node
// Write src/build-info.js with the current commit, so a cached page is
// distinguishable from a broken one: the UI prints this string, `:version` reports
// it, and the dev server overrides it per request (see tools/dev-server.mjs).
import fs from "node:fs";
import path from "node:path";
import { currentBuild, buildInfoSource, buildInfoPath } from "./build-id.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
// Which harness this stamp is for. Defaults to the extension bundle, which is what the shared
// content script is; a page-world payload re-stamps for itself before bundling.
const at = process.argv.indexOf("--harness");
const harness = at > 0 && process.argv[at + 1] ? process.argv[at + 1] : "extension";
const build = currentBuild({ cwd: ROOT, harness });
fs.writeFileSync(buildInfoPath(ROOT), buildInfoSource(build));
console.log(`build stamp: ${build.harness} ${build.harnessVersion}+${build.stamp} (engine ${build.version})`);
