// THE EXTENSION HARNESS — entry point.
//
// What makes a Chrome extension a harness: it is injected by the browser at document_start, it
// owns the key listener before any page script, it stores its settings in `chrome.storage`, it
// routes `:e` through its service worker (host permissions, so no CORS), and it honours a site deny
// list the user edits in the popup.
//
// Everything else — eligibility, the attach lifecycle, the escape guard, key dispatch, `:q` — is
// the shared glue. This file supplies only the extension's own answers, which is why the Lark
// harness can use the same glue without a single `if (lark)` in it.
//
// It names NO write path beyond the default one: the DOM is the document in every browser field,
// so `domDriver` is correct and the Lark driver is not compiled into this artifact at all.

import { installHarness } from "../../src/harness/glue.js";
import { HttpEditorSession } from "../../src/adapters/editor-session.js";
import { isExcluded, sitePatterns } from "./sites.js";

const DEFAULTS = {
  enabled: true,
  // The deny list. `disabledHosts` is the 0.7.1 spelling of the same thing and stays
  // in the defaults so an upgrade keeps the exclusions someone already has.
  disabledSites: [],
  disabledHosts: [],
  editorUrl: "http://127.0.0.1:31416/",
  // "insert" | "normal" — what a freshly attached field starts in. INSERT because a
  // browser input is supposed to accept typing the moment you click it; the vi modes
  // are then one Escape away. (Input Vim calls the same knob startMode.)
  startMode: "insert",
};

function readLocalStorage() {
  try {
    return JSON.parse(localStorage.getItem("jsbarevi:settings") || "{}") || {};
  } catch { return {}; }
}

/**
 * Settings, from the extension's own storage.
 *
 * Both styles are real: Chrome's MV3 API returns a promise (and also accepts a callback), while the
 * Electron page-world shim is callback-only and returns undefined. Handling one style silently
 * ignores the other — and with the shim that means ignoring the settings the host injected.
 */
function loadSettings() {
  const local = globalThis.chrome?.storage?.local;
  if (local?.get) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (got) => {
        if (settled) return;
        settled = true;
        resolve({ ...DEFAULTS, ...(got || {}) });
      };
      try {
        const maybe = local.get(DEFAULTS, (got) => done(got));
        if (maybe && typeof maybe.then === "function") maybe.then(done, () => done(null));
      } catch {
        done(null);
      }
    });
  }
  // No storage API at all: read the same value from localStorage.
  return Promise.resolve({ ...DEFAULTS, ...readLocalStorage() });
}

/**
 * `:e` transport.
 *
 * A content script's fetch is the PAGE's fetch, so it inherits the page's origin and therefore its
 * CORS rules — pyTextFilter answers OPTIONS with 501, so a page cannot talk to it directly. The
 * service worker has the host permissions and no such restriction, so the request goes there.
 * Where there is no worker (Electron's page-world copy) this falls back to a plain fetch.
 */
let seq = 0;

/**
 * Is there a service worker to route through?
 *
 * Asked once: a host can load this extension without ever running an MV3 worker (Electron's
 * `loadExtension` does exactly that), and `connect()` to a worker that will never answer produces a
 * port that hangs instead of an error. So the decision is made by a real round trip, and a failure
 * falls back to a plain fetch.
 */
let workerAlive = null;
function hasWorker() {
  if (workerAlive) return workerAlive;
  workerAlive = new Promise((resolve) => {
    const runtime = globalThis.chrome?.runtime;
    if (!runtime?.sendMessage) { resolve(false); return; }
    try {
      runtime.sendMessage({ type: "jsbarevi:ping" }, (reply) => {
        resolve(!!reply?.ok && !runtime.lastError);
      });
    } catch { resolve(false); }
  });
  return workerAlive;
}

function workerFetch(url, init = {}) {
  return hasWorker().then((alive) => (alive ? portFetch(url, init) : fetch(url, init)));
}

function portFetch(url, init) {
  const runtime = globalThis.chrome.runtime;
  const id = ++seq;
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = runtime.connect({ name: "jsbarevi:fetch" });
    } catch {
      fetch(url, init).then(resolve, reject);
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearInterval(beat);
      try { port.disconnect(); } catch { /* already gone */ }
      fn(value);
    };
    // A service worker idles out after ~30 s; an editor session can run 15 min. The port is the
    // liveness signal, so keep it warm while the request is in flight.
    const beat = setInterval(() => { try { port.postMessage({ id, ping: true }); } catch { /* done */ } }, 20000);
    port.onMessage.addListener((msg) => {
      if (!msg || msg.id !== id || msg.ping) return;
      if (msg.error) { finish(reject, new Error(msg.error)); return; }
      finish(resolve, new Response(msg.body ?? "", {
        status: msg.status || 200,
        statusText: msg.statusText || "",
        headers: msg.headers || {},
      }));
    });
    port.onDisconnect.addListener(() => finish(reject, new Error("jsbarevi: background worker disconnected")));
    init.signal?.addEventListener?.("abort", () => finish(reject, new Error("aborted")), { once: true });
    port.postMessage({
      id,
      url: String(url),
      method: init.method || "GET",
      headers: init.headers || {},
      body: typeof init.body === "string" ? init.body : undefined,
    });
  });
}

installHarness({
  defaults: DEFAULTS,
  loadSettings,
  // The deny list: patterns, not hostnames (`sites.js` owns the syntax). Scope note: this is the
  // FRAME's own URL, so a cross-origin iframe inside an excluded page keeps the editor.
  isBlocked: (loc, settings) => isExcluded(sitePatterns(settings), loc),
  fetchImpl: workerFetch,
  sessionFactory: (engine, ctx) => new HttpEditorSession({
    engine,
    url: ctx.settings.editorUrl || DEFAULTS.editorUrl,
    pageUrl: ctx.location.href,
    fetchImpl: ctx.fetchImpl,
  }),
  onSettingsChanged: (cb) => globalThis.chrome?.storage?.onChanged?.addListener?.(cb),
  // The popup asks the page who it is: the host to toggle, and whether an adapter is live. Asking
  // the content script avoids the "tabs" permission (and its "read your browsing history" warning).
  onMessage: (describe) => {
    globalThis.chrome?.runtime?.onMessage?.addListener?.((msg, _sender, respond) => {
      if (msg?.type !== "jsbarevi:hello") return;
      respond(describe());
    });
  },
});
