// The deny list: patterns that say "leave this page alone".
//
// Why patterns rather than a list of hosts: one switch has to cover `mail.google.com`
// AND `example.com/admin/*`, and the two extensions that shaped this disagree on the
// mechanism — Vrome compiles every entry as a REGEX against the whole href, Input Vim
// globs `*` against the whole URL. A deny list is read far more often than it is
// written, so this takes the syntax nobody has to look up.
//
//   *                 matches any run of characters, "/" included. The ONLY wildcard:
//                     `?` stays a literal, because it is a legal URL character and
//                     giving it a second meaning would break every query string.
//   bare host         an entry with no "/" is matched against the HOST, with and
//                     without the port: `example.com`, `*.example.com`, `127.0.0.1`
//   anything else     an entry with "/" or "://" is matched against the URL, scheme
//                     optional: `example.com/admin/*` and `https://example.com/*`
//                     both work
//
// Every pattern is ANCHORED at both ends. That is the difference worth the extra
// keystroke: `example.com` must not cover `example.com.evil.test`, and
// `example.com/admin/*` must not cover `example.com/administrator`. The consequence
// is that a URL pattern has to name the host — `/admin/*` alone matches nothing —
// and the popup says so per pattern as you type ("matches this page").
//
// What is deliberately NOT here: subdomain folding. `example.com` does not cover
// `mail.example.com`; write `*.example.com` when you mean it. Folding would make the
// list unreadable at a glance (is `example.com` one site or a tree?), and a deny
// entry that silently covers more than it says is the failure that costs trust.
//
// `disabledHosts` (0.7.1 and earlier) is the same list under an older name: those
// entries were exact hostnames, which are valid bare-host patterns here, so the old
// key keeps working alongside the new one and the popup migrates what it finds.

/** Compiled patterns, so the per-keystroke attach path does not recompile them. */
const CACHE = new Map();
const CACHE_LIMIT = 500;

/** Trim only. An entry is otherwise taken literally, spaces included. */
export function normalizePattern(input) {
  return typeof input === "string" ? input.trim() : "";
}

/**
 * Turn one pattern into an anchored, case-insensitive RegExp.
 *
 * Case-insensitive on purpose: hosts are case-insensitive anyway, and a path that
 * differs only in case is not a thing anyone means to distinguish in a deny list.
 * Every regex metacharacter is escaped first, so the only thing that survives as
 * syntax is `*`.
 */
export function globToRegExp(pattern) {
  const escaped = normalizePattern(pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`, "i");
  } catch {
    return null;
  }
}

function regexFor(pattern) {
  const key = normalizePattern(pattern);
  if (!key) return null;
  let hit = CACHE.get(key);
  if (hit !== undefined) return hit;
  hit = globToRegExp(key);
  if (CACHE.size >= CACHE_LIMIT) CACHE.clear();
  CACHE.set(key, hit);
  return hit;
}

/** Does this entry describe a URL, or a bare host? Decided by the entry itself. */
export function isUrlPattern(pattern) {
  return /[\/]/.test(normalizePattern(pattern));
}

function withoutScheme(href) {
  return typeof href === "string" ? href.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "") : "";
}

/**
 * Does one pattern cover this page?
 *
 * `page` is anything shaped like `location` plus `href`: `{ href, host, hostname }`.
 * Both host forms are tested because `host` carries the port and `hostname` does
 * not, so `example.com:8080` and `example.com` are both spellable.
 */
export function patternMatches(pattern, page) {
  const re = regexFor(pattern);
  if (!re || !page) return false;
  const candidates = isUrlPattern(pattern)
    ? [page.href, withoutScheme(page.href)]
    : [page.hostname, page.host];
  return candidates.some((c) => typeof c === "string" && c !== "" && re.test(c));
}

/** Does any pattern in the list cover this page? */
export function isExcluded(patterns, page) {
  if (!Array.isArray(patterns) || !page) return false;
  return patterns.some((p) => patternMatches(p, page));
}

/**
 * The list a settings object means, newest key first.
 *
 * `disabledHosts` is lifted, never rewritten: storage is the user's, and a stale key
 * that still works costs nothing while a migration that runs on a bad day costs the
 * user their list.
 */
export function sitePatterns(settings) {
  const next = Array.isArray(settings?.disabledSites) ? settings.disabledSites : [];
  const legacy = Array.isArray(settings?.disabledHosts) ? settings.disabledHosts : [];
  return [...next, ...legacy];
}

/** One entry per line, commas allowed: what a pasted bulk edit looks like. */
export function splitPatterns(text) {
  return String(text || "")
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Add entries to a list, dropping blanks and duplicates, order preserved. */
export function addPatterns(list, incoming) {
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(list) ? list : []), ...splitPatterns(incoming)]) {
    const pattern = normalizePattern(raw);
    if (!pattern || seen.has(pattern)) continue;
    seen.add(pattern);
    out.push(pattern);
  }
  return out;
}

/** Remove one entry by exact value (the list's own text, not a compiled form). */
export function removePattern(list, pattern) {
  return (Array.isArray(list) ? list : []).filter((p) => normalizePattern(p) !== normalizePattern(pattern));
}
