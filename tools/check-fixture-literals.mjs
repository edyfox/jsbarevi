#!/usr/bin/env node
// A BACKTICK INSIDE THE FIXTURE TEMPLATE IS CODE, NOT A COMMENT.
//
// `test/contenteditable-e2e.mjs` carries its fake host as ONE template literal
// (`LARK_MODEL_HOST`), so a backtick inside a comment there silently ENDS the string and the rest
// of the "comment" is parsed as JavaScript. It cost four cycles on 2026-12-12 alone - every time the
// failure arrived as `SyntaxError: Unexpected identifier 'dd'` AFTER a build stamp, and the fix was
// always "replace one backtick in one comment".
//
// The template always ends with `</script>` and a line break. If it does not, it was truncated, and
// this says WHERE the truncation is, in one second, instead of three minutes.
//
//   node tools/check-fixture-literals.mjs
//
// Exit 0 = clean, 1 = a literal was truncated (the offending line is printed).

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const FILE = path.join(ROOT, "test/contenteditable-e2e.mjs");
const OPEN = "const LARK_MODEL_HOST = `";
const TAIL = "</script>";

const src = fs.readFileSync(FILE, "utf8");
const start = src.indexOf(OPEN);
if (start < 0) {
  console.error(`check-fixture-literals: ${FILE} no longer defines LARK_MODEL_HOST with a template`);
  process.exit(1);
}
const bodyStart = start + OPEN.length;
const end = src.indexOf("`", bodyStart);
if (end < 0) {
  console.error("check-fixture-literals: LARK_MODEL_HOST is never closed");
  process.exit(1);
}
const body = src.slice(bodyStart, end);
const lineOf = (offset) => src.slice(0, bodyStart + offset).split("\n").length;

if (!body.endsWith(TAIL)) {
  const lines = src.split("\n");
  const lineNo = lineOf(body.length);
  console.error("check-fixture-literals: the fixture template was TRUNCATED by a backtick inside it.");
  console.error(`  it ends at ${FILE}:${lineNo}  ->  ${lines[lineNo - 1].trim().slice(0, 120)}`);
  console.error("  A backtick in a comment inside the fixture ends the literal. Use 'quotes' there.");
  process.exit(1);
}

// AN ESCAPE IN A COMMENT IS CODE TOO. The template is EVALUATED before the browser sees it, so a
// single `\n` written inside a `//` comment becomes a real newline, the comment ends there, and the
// rest of the line is parsed as JavaScript. That cost a full suite cycle on 2026-12-13:
//   // ... model "\n" against 17 characters ...
//   -> // ... model "
//       against 17 characters ...        <- a syntax error, in a file that parses fine as source
// The text you read in the editor is not the text the host receives; that is the whole hazard.
const escapeInComment = [];
body.split("\n").forEach((line, i) => {
  const t = line.trim();
  if (!t.startsWith("//")) return;
  const m = t.match(/\\[a-zA-Z'"\\`]/);
  if (m) escapeInComment.push(`${i + 1}: ${t.slice(0, 100)}`);
});
if (escapeInComment.length) {
  console.error("check-fixture-literals: an escape sequence inside a fixture comment is CODE once the");
  console.error("template is evaluated - it ends the comment and the rest of the line becomes JS.");
  for (const l of escapeInComment) console.error(`  line ${l}`);
  process.exit(1);
}

// `${` inside the fixture would be interpolated by the OUTER script, which is the other half of the
// same hazard: it compiles, and the host quietly receives the value of a variable that does not
// exist in scope.
const interpolations = [...body.matchAll(/\$\{/g)].map((m) => lineOf(m.index));
if (interpolations.length) {
  console.error(`check-fixture-literals: the fixture template interpolates at line(s) ${interpolations.join(", ")}`);
  process.exit(1);
}

console.log(`ok the fixture template: ${body.split("\n").length} lines, closed, no interpolation`);
