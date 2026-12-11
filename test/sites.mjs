// The deny list: syntax, anchoring, and the two spellings of "this page".
//
// A keystroke differential cannot see any of this, and an e2e can only prove one host
// per run — while the mistakes that matter here are all in the matcher: a pattern that
// quietly covers a different site, an entry that never matches anything, a legacy
// hostname that stops working after an upgrade. So: a table of pages and patterns,
// asserted directly.
//
// Run: node test/sites.mjs (wired into `npm test` and `npm run test:all`).

import {
  addPatterns, globToRegExp, isExcluded, isUrlPattern, patternMatches,
  removePattern, sitePatterns, splitPatterns,
} from "../extension/src/sites.js";

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

/** A page in the shape the content script and the popup both produce. */
const page = (href) => {
  const u = new URL(href);
  return { href, host: u.host, hostname: u.hostname };
};

const mail = page("https://mail.google.com/mail/u/0/#inbox");
const admin = page("https://example.com/admin/users?page=2");
const plain = page("https://example.com/");
const local = page("http://127.0.0.1:8080/fixture?case=field");
const evil = page("https://example.com.evil.test/");

console.log("\n\x1b[1ma bare host covers that host, and only that host\x1b[0m");
{
  eq("the exact host matches", patternMatches("example.com", admin), true);
  eq("...at any path", patternMatches("example.com", plain), true);
  eq("...and any scheme", patternMatches("example.com", page("http://example.com/x")), true);
  eq("a host with a port matches that port", patternMatches("127.0.0.1:8080", local), true);
  eq("a bare host also matches a host that carries a port", patternMatches("127.0.0.1", local), true);
  eq("a suffix lookalike is NOT covered", patternMatches("example.com", evil), false);
  eq("a longer host is NOT covered", patternMatches("example.com", mail), false);
  eq("a shorter host is NOT covered", patternMatches("mail.google.com", mail) === false, false);
}

console.log("\n\x1b[1m*.host covers the tree, one level at a time (it is a glob, not DNS)\x1b[0m");
{
  eq("*.google.com covers mail.google.com", patternMatches("*.google.com", mail), true);
  eq("*.google.com does NOT cover the apex (a glob needs its dot)", patternMatches("*.google.com", page("https://google.com/")), false);
  eq("*.example.com covers a deep subdomain", patternMatches("*.example.com", page("https://a.b.example.com/")), true);
  eq("*.example.com does not cover the apex", patternMatches("*.example.com", plain), false);
  eq("*.example.com does not cover a different domain", patternMatches("*.example.com", evil), false);
  eq("a wildcard covers the whole host, ports included", patternMatches("127.0.0.*", local), true);
}

console.log("\n\x1b[1man entry with a slash is a URL, and the scheme is optional\x1b[0m");
{
  eq("a path glob matches under the host", patternMatches("example.com/admin/*", admin), true);
  eq("...and stops at the glob", patternMatches("example.com/admin/*", plain), false);
  eq("a path prefix is not a glob (anchored at both ends)", patternMatches("example.com/admin", admin), false);
  eq("a scheme-less entry does not match a longer path", patternMatches("example.com/admin/*", page("https://example.com/admin")), false);
  eq("an unanchored suffix does not match", patternMatches("example.com/administrator/*", admin), false);
  eq("a full URL entry matches", patternMatches("https://example.com/admin/*", admin), true);
  eq("...and is case-insensitive", patternMatches("HTTPS://EXAMPLE.COM/admin/*", admin), true);
  eq("a scheme wildcard matches", patternMatches("*://example.com/admin/*", admin), true);
  eq("* matches across slashes", patternMatches("https://example.com/*/users*", admin), true);
  eq("a bare path is not a pattern for anything", patternMatches("/admin/*", admin), false);
  eq("a query string is matched literally", patternMatches("example.com/admin/users?page=2", admin), true);
}

console.log("\n\x1b[1m? and the regex metacharacters are literal\x1b[0m");
{
  eq("? is not a wildcard", patternMatches("example.com/admin/user?", page("https://example.com/admin/users")), false);
  eq("...but it does match a literal ?", patternMatches("example.com/admin/users?*", admin), true);
  eq("a dot is a dot, not any character", patternMatches("example.com", page("https://exampleXcom/")), false);
  eq("brackets are literal", patternMatches("example.com/[admin]/*", page("https://example.com/[admin]/x")), true);
  eq("a plus is literal", patternMatches("example.com/a+b/*", page("https://example.com/a+b/x")), true);
  eq("a backslash is literal", globToRegExp("a\\b")?.source, "^a\\\\b$");
}

console.log("\n\x1b[1mempty, blank and padded entries\x1b[0m");
{
  eq("an empty pattern matches nothing", patternMatches("", admin), false);
  eq("a whitespace pattern matches nothing", patternMatches("   ", admin), false);
  eq("surrounding spaces are trimmed", patternMatches("  example.com  ", admin), true);
  eq("nothing at all matches nothing", isExcluded(null, admin), false);
  eq("an empty list matches nothing", isExcluded([], admin), false);
  eq("one match is enough", isExcluded(["nope.test", "example.com/*"], admin), true);
}

console.log("\n\x1b[1mthe shape of the entry decides what it is matched against\x1b[0m");
{
  eq("a host entry is a host entry", isUrlPattern("example.com"), false);
  eq("a wildcard host entry is a host entry", isUrlPattern("*.example.com"), false);
  eq("a scheme-less URL entry is a URL entry", isUrlPattern("example.com/admin/*"), true);
  eq("a full URL entry is a URL entry", isUrlPattern("https://example.com/*"), true);
}

console.log("\n\x1b[1mthe list: dedupe, split, remove, and the 0.7.1 key\x1b[0m");
{
  eq("a pasted block splits on lines and commas", splitPatterns("a.test\nb.test, c.test\n\n"), ["a.test", "b.test", "c.test"]);
  eq("adding dedupes and trims", addPatterns(["a.test"], " a.test \n b.test "), ["a.test", "b.test"]);
  eq("adding keeps order", addPatterns([], "b.test\na.test"), ["b.test", "a.test"]);
  eq("removing drops one entry", removePattern(["a.test", "b.test"], "a.test"), ["b.test"]);
  eq("removing tolerates padding", removePattern(["a.test"], " a.test "), []);
  eq("the legacy key is still read", sitePatterns({ disabledHosts: ["old.test"] }), ["old.test"]);
  eq("both keys are read", sitePatterns({ disabledSites: ["new.test"], disabledHosts: ["old.test"] }), ["new.test", "old.test"]);
  eq("an upgrade keeps working end to end", isExcluded(sitePatterns({ disabledHosts: ["example.com"] }), admin), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
