// Popup: the extension's only user interface. It reads settings from storage and
// asks the page's content script what host it is on — so the extension needs no
// "tabs" permission and never reads a URL it is not already running on.
//
// Bundled as its own classic script by tools/build-extension.mjs: it shares the
// deny-list parser with the content script, and a second copy of that syntax is
// exactly the kind of drift this repo pays for elsewhere.

import {
  addPatterns, isExcluded, patternMatches, removePattern, sitePatterns,
} from "./src/sites.js";

const DEFAULTS = {
  enabled: true,
  // `disabledSites` is the list; `disabledHosts` is its 0.7.1 name, read once and
  // emptied on the next write (see migrate()).
  disabledSites: [],
  disabledHosts: [],
  editorUrl: "http://127.0.0.1:31416/",
  startMode: "insert",
};

const $ = (id) => document.getElementById(id);

async function activeTabInfo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { tab: null, page: null };
  try {
    const page = await chrome.tabs.sendMessage(tab.id, { type: "jsbarevi:hello" });
    return { tab, page };
  } catch {
    // No content script: chrome:// pages, the Web Store, other extensions' pages,
    // and pages loaded before the extension was installed or updated.
    return { tab, page: null };
  }
}

/** The content script's hello, in the shape the matcher takes (`location`-like). */
function pageShape(page) {
  if (!page?.host) return null;
  return { href: page.href || "", host: page.authority || page.host, hostname: page.host };
}

function patternsOf(settings) {
  return addPatterns(sitePatterns(settings), "");
}

function render({ settings, page }) {
  $("build").textContent = chrome.runtime.getManifest().version_name
    || chrome.runtime.getManifest().version;
  $("enabled").checked = !!settings.enabled;

  const shape = pageShape(page);
  const host = page?.host || "";
  const patterns = patternsOf(settings);
  const covering = shape ? patterns.filter((p) => patternMatches(p, shape)) : [];
  const siteRow = $("site-row");
  const unsupported = $("unsupported");
  if (host) {
    siteRow.hidden = false;
    unsupported.hidden = true;
    $("host").textContent = host;
    // The switch is about THIS host by name; a wildcard that covers it is shown but
    // cannot be flipped from here — dropping `*.example.com` to use one subdomain is
    // a decision the list has to show, not a side effect of a toggle.
    const byName = covering.includes(host);
    const byPattern = covering.filter((p) => p !== host);
    $("site").checked = covering.length === 0;
    $("site").disabled = !settings.enabled || byPattern.length > 0;
    $("site-hint").textContent = byPattern.length
      ? `Disabled by ${byPattern.map((p) => `"${p}"`).join(", ")}. Remove that entry below to use this site.`
      : byName
        ? "Disabled here — turn on to edit text fields on this site."
        : page.attached
          ? `Live — engine attached to ${page.attached} field${page.attached === 1 ? "" : "s"}.`
          : "Focus a text field to start.";
  } else {
    siteRow.hidden = true;
    unsupported.hidden = false;
  }

  renderPatterns(patterns, shape);
  $("editor").value = settings.editorUrl || DEFAULTS.editorUrl;
  $("startMode").value = settings.startMode === "normal" ? "normal" : "insert";
}

function renderPatterns(patterns, shape) {
  const list = $("patterns");
  list.textContent = "";
  $("no-patterns").hidden = patterns.length > 0;
  $("pattern-count").textContent = patterns.length ? `(${patterns.length})` : "";
  for (const pattern of patterns) {
    const li = document.createElement("li");
    const code = document.createElement("code");
    code.textContent = pattern;
    code.title = shape && patternMatches(pattern, shape)
      ? "This page is covered by this entry"
      : "Not matching this page";
    if (shape && patternMatches(pattern, shape)) li.classList.add("hit");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "drop";
    button.textContent = "\u00d7";
    button.title = "Remove";
    button.addEventListener("click", async () => {
      last.settings = await save({ disabledSites: removePattern(patternsOf(last.settings), pattern) });
    });
    li.append(code, button);
    list.append(li);
  }
}

/** Live feedback while typing: the reason the syntax needs no manual. */
function renderPreview() {
  const value = $("pattern").value.trim();
  const shape = pageShape(last.page);
  if (!value || !shape) {
    $("pattern-hint").textContent = "";
  } else {
    const hit = patternMatches(value, shape);
    $("pattern-hint").textContent = hit
      ? "Matches this page."
      : "Does not match this page — a URL entry has to name the host, and * matches any run of characters.";
    $("pattern-hint").classList.toggle("hit", hit);
  }
  $("add").disabled = !value;
}

async function save(patch) {
  const current = await chrome.storage.local.get(DEFAULTS);
  // `disabledHosts` is always written BACK EMPTY: everything it held is in the list
  // by the time we get here (migrate()), and leaving it populated would let a legacy
  // entry reappear after the user removed it.
  const next = { ...DEFAULTS, ...current, ...patch, disabledHosts: [] };
  await chrome.storage.local.set(next);
  // The content script listens on storage.onChanged and re-reads; repainting here
  // keeps the popup honest about what it just wrote.
  render({ settings: next, page: last.page });
  return next;
}

/** Fold the 0.7.1 key into the list once, so removal keeps working. */
async function migrate(settings) {
  const legacy = Array.isArray(settings.disabledHosts) ? settings.disabledHosts : [];
  if (!legacy.length) return settings;
  const merged = addPatterns(sitePatterns(settings), "");
  await chrome.storage.local.set({ ...settings, disabledSites: merged, disabledHosts: [] });
  return { ...settings, disabledSites: merged, disabledHosts: [] };
}

let last = { settings: { ...DEFAULTS }, page: null };

async function main() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  last.settings = await migrate({ ...DEFAULTS, ...stored });
  const info = await activeTabInfo();
  last.page = info.page;
  render({ settings: last.settings, page: info.page });

  $("enabled").addEventListener("change", (e) => {
    save({ enabled: e.target.checked });
  });

  $("site").addEventListener("change", async (e) => {
    const host = last.page?.host;
    if (!host) return;
    const patterns = patternsOf(last.settings);
    last.settings = await save({
      disabledSites: e.target.checked ? removePattern(patterns, host) : addPatterns(patterns, host),
    });
  });

  $("add").addEventListener("click", async () => {
    const value = $("pattern").value;
    if (!value.trim()) return;
    $("pattern").value = "";
    last.settings = await save({ disabledSites: addPatterns(patternsOf(last.settings), value) });
    renderPreview();
    $("pattern").focus();
  });

  // Enter adds; a pasted block of entries is split into one per line/comma.
  $("pattern").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("add").click(); }
  });
  $("pattern").addEventListener("input", renderPreview);

  $("startMode").addEventListener("change", (e) => {
    save({ startMode: e.target.value === "normal" ? "normal" : "insert" });
  });

  $("save").addEventListener("click", async () => {
    const url = $("editor").value.trim() || DEFAULTS.editorUrl;
    last.settings = await save({ editorUrl: url });
    $("save").textContent = "Saved";
    setTimeout(() => { $("save").textContent = "Save"; }, 1200);
  });

  renderPreview();
}

main();
