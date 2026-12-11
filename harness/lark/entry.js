// THE LARK HARNESS — entry point.
//
// A hacked binary is not a browser. There is no extension system, no content script, no
// `chrome.*`, no popup, no site deny list, and nothing to review in a store. What there is: one
// script appended to `resource.asar → js/after-js-load.js`, loaded by every shell, running in the
// page's own world. So this entry installs the same shared glue with Lark's own answers and the
// Lark write path — and nothing from the extension is compiled into it.
//
// This is the whole reason the harness seam exists: `editor-kit` keeps the document, so writes go
// through its model (`larkDriver`), and the DOM is a representation we never trust for text.

import { installHarness } from "../../src/harness/glue.js";
import { larkDriver, hostEditorOf, larkModelMap } from "../../src/adapters/lark-driver.js";
import { setHarnessIdentity } from "../../src/entry.js";

const DEFAULTS = {
  enabled: true,
  // The gate is the payload's own: one script loads in ~340 shells and the Docs/Bitable editors are
  // contenteditable too, so only a chat composer is ours. The beacon can retune it at runtime.
  gateSelector: "[class*=chat]",
  logFocus: true,
  trace: false,
  startMode: "insert",
};

function loadSettings() {
  // The payload's config is baked at build time and refreshed from the beacon
  // (`globalThis.__larkVimCfg`, see tools/lark-payload.mjs). Nothing else can be a source here.
  const cfg = globalThis.__larkVimCfg;
  return Promise.resolve({ ...DEFAULTS, ...(cfg && typeof cfg === "object" ? cfg : {}) });
}

// The payload baked these numbers at build time (tools/lark-payload.mjs). Declaring them here is
// what makes :version and the status line name THIS harness rather than the bundle it was built from.
setHarnessIdentity(globalThis.jsbareviHarness || null);

installHarness({
  defaults: DEFAULTS,
  // Model-owned host: the document is the model, so an edit is either in the model or not done.
  // No per-tick DOM retry, and `o`/`O` never completed as a text newline.
  attachOptions: {
    policy: { onHostRevert: "drop", lineOpenFallback: "refuse" },
  },
  loadSettings,
  // No deny list: the gate already decides which fields are ours, and there is no user setting
  // for "sites" in an app that is the site.
  drivers: { lark: larkDriver },
  // The probe needs the SAME answers the driver uses: which editor this composer is driving, the
  // driver itself, and a read-only map of the host's coordinate space. Publishing them here (rather
  // than in the shared glue) is what keeps the extension free of them.
  publish: () => {
    globalThis.jsbareviHostEditor = hostEditorOf;
    globalThis.jsbareviHostDriver = larkDriver;
    globalThis.jsbareviHostModel = larkModelMap;
  },
});
