// The extension's content script — the only file that knows it is running in a
// browser (or in an Electron host that loads this extension).
//
// Two jobs, and nothing else:
//   1. decide WHETHER and WHEN the engine attaches (settings, the deny list,
//      what counts as a text field)
//   2. supply the one thing a page cannot: a `:e` transport that is not subject to
//      CORS, by routing the request through the service worker (which holds the
//      host permissions).
//
// It is bundled with ../../src into ONE classic script by tools/build-extension.mjs,
// so this same source also runs where there is no `chrome.*` at all: Electron's
// oc:// windows get it injected into the page world, where `chrome.runtime` does
// not exist and the transport degrades to a plain fetch — exactly what a page
// would have got on its own.

import { attach } from "../entry.js";
import { initVimCore } from "../engine/engine.js";
import { pageTheme, refreshTheme } from "../adapters/theme.js";

// The defaults and the way settings are READ are the harness's business (`env`). What is shared
// is what happens with them: which fields are eligible, when to attach, and when to let go.
/**
 * Install ONE harness into this page.
 *
 * Everything below is shared by every harness: eligibility, the attach lifecycle, the escape
 * guard, the key dispatch, `:q`, and the diagnostics. A harness supplies only the four things that
 * genuinely differ, and supplies them once, here:
 *
 *   defaults          its settings and their defaults
 *   loadSettings()    where those settings come from (`chrome.storage`, a beacon, a baked object)
 *   onSettingsChanged(cb) / onMessage(describe) / isBlocked(location) / fetchImpl / sessionFactory
 *   drivers           the write paths it can name (none for the extension; a host harness may add one)
 *   publish(ctx)      what it wants to expose to its own diagnostics
 *
 * There is no host-name check anywhere in this file. A harness difference is a different `env`,
 * which is the point: two artifacts, two entries, no runtime switches.
 */
export function installHarness(env = {}) {
  const DEFAULTS = env.defaults || {};

  // <input type> values that carry text and therefore have a selection model.
  // Everything else (number, date, color, file, range, checkbox, password) either has
  // no selection API at all or is none of our business.
  // <input type> values that carry text AND support the selection API, which is what the
  // textarea adapter drives (`selectionStart`, `setSelectionRange`).
  //
  // `email` is NOT one of them, and that is not a judgement call: the HTML spec excludes it
  // (Chrome throws `InvalidStateError: the input element's type ('email') does not support
  // selection`) while `url` and `tel` do support it. Attaching there threw on EVERY caret
  // write, which is what filled Chrome's error log for this extension on 2026-11-30
  // (measured on Cursor's sign-in page). An exception inside the attach path also takes the
  // rest of that page's setup with it, so "no vi in one email field" is the cheap outcome.
  const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "tel"]);

  let settings = { ...DEFAULTS };
  let suspended = false;
  /** element -> attach() handle, so a settings change can take effect immediately. */
  const active = new Map();

  const settingsReady = Promise.resolve()
    .then(() => (typeof env.loadSettings === "function" ? env.loadSettings() : null))
    .then((s) => { if (s) settings = { ...settings, ...s }; });
  // The engine is wasm now: attach and key claiming wait for both settings and
  // the module initialisation (a key that arrives first is handed over once ready).
  const engineReady = initVimCore().catch((err) => {
    try { console.error("[jsbarevi] engine wasm failed to initialize:", err); } catch { /* no console */ }
    throw err;
  });
  const ready = Promise.all([settingsReady, engineReady]);

  function __removed_loadSettings() {
    const local = globalThis.chrome?.storage?.local;
    if (local?.get) {
      // Both styles are real: Chrome's MV3 API returns a promise (and also accepts a
      // callback), while the Electron page-world shim is callback-only and returns
      // undefined. Handling one style silently ignores the other — and with the shim
      // that means ignoring the settings the host injected.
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

  function isTextField(el) {
    if (!el || el.nodeType !== 1) return false;
    // A contenteditable ROOT — the composer case. Its descendants are also
    // `isContentEditable`, and claiming those would put a second engine inside the
    // first one's document, so the attribute is the test.
    if (el.isContentEditable && el.hasAttribute("contenteditable")) return true;
    const tag = el.tagName;
    if (tag === "TEXTAREA") return true;
    if (tag !== "INPUT") return false;
    return TEXT_INPUT_TYPES.has((el.getAttribute("type") || "").toLowerCase());
  }

  /**
   * A host that injects this script into a larger application can narrow where the engine
   * attaches by defining `globalThis.jsbareviHostGate`.
   *
   * The asar seam in Lark is the case it exists for: one script loads in all ~340 shells,
   * and the Docs/Bitable editors are contenteditable too. Returning `false` leaves a field
   * completely alone — no engine, no badge, no key handling. Absent, or throwing, means
   * "ours": a broken gate must never silently disable the editor everywhere.
   */
  function hostGate(el) {
    const gate = globalThis.jsbareviHostGate;
    if (typeof gate !== "function") return true;
    try { return gate(el) !== false; } catch { return true; }
  }

  function isEligible(el) {
    if (!isTextField(el)) return false;
    if (el.disabled || el.readOnly) return false;
    // Our own prompt line is an <input>; attaching an engine to it would mean two
    // engines and a doubled keystroke.
    if (el.hasAttribute("data-jsbarevi-ui")) return false;
    // Per-field and per-subtree opt-out, so a host page whose own editor handles keys
    // (or a field that is not a text field in spirit) can say so.
    if (el.closest?.('[data-jsbarevi="off"]')) return false;
    if (!hostGate(el)) return false;
    return true;
  }

  /**
   * Is this page on the deny list?
   *
   * The list is patterns, not hostnames (`sites.js` owns the syntax): a bare host covers
   * that host, anything with a "/" covers URLs. `disabledHosts` is read as well, so an
   * entry from 0.7.1 keeps working.
   *
   * Scope note: this is the FRAME's own URL. A cross-origin iframe inside an excluded
   * page is a different document with its own `location`, and it keeps the editor — the
   * same shape `disabledHosts` always had, and the safe direction: excluding a page must
   * not silently disable the editor in an embedded editor on some other site.
   */
  function siteDisabled() {
    // The deny list is the EXTENSION's decision; a page-world payload has no list and no store.
    return typeof env.isBlocked === "function" ? !!env.isBlocked(location, settings) : false;
  }

  function shouldAttach() {
    return !suspended && !!settings.enabled && !siteDisabled();
  }

  /**
   * Escape means "leave insert mode", never "leave the field".
   *
   * A host can implement Escape as `blur()` — swallowed by the MAIN-world blocker — or,
   * just as commonly, by focusing something else (`other.focus()`, which no blur patch
   * can stop). That second shape looks exactly like "Escape worked, but the field went
   * dead until I pressed another key", because the key that follows lands on the element
   * the host chose.
   *
   * So a consumed Escape opens a short window in which focus is reclaimed if it moves to
   * anything that is not a field we own. A real click is exempt (it sets `pointerAt`
   * first), and the window is short and attempt-capped so a host with a focus loop can
   * never turn into a fight.
   */
  /**
   * Diagnostics a person can actually use: every line is prefixed and says what the
   * extension saw, so one Escape plus one key in the tab console explains the behaviour
   * without guesswork. Content-script logs show up in the page's console.
   */
  function trace(message) {
    try { console.info(`[jsbarevi] ${message}`); } catch { /* no console */ }
  }

  function nameOf(node) {
    if (!node) return "nowhere";
    const tag = (node.tagName || "?").toLowerCase();
    const id = node.id ? `#${node.id}` : "";
    const mode = node.getAttribute?.("data-jsbarevi-mode");
    const slot = node.getAttribute?.("data-slot") || node.getAttribute?.("data-component");
    return `${tag}${id}${slot ? `[${slot}]` : ""}${mode ? ` (${mode})` : ""}`;
  }

  let escapeGuardUntil = 0;
  let escapeAttempts = 0;
  let escapeAttemptAt = 0;
  let pointerAt = 0;
  const ESCAPE_GUARD_MS = 1200;

  document.addEventListener("pointerdown", () => { pointerAt = Date.now(); }, true);
  document.addEventListener("mousedown", () => { pointerAt = Date.now(); }, true);

  /** Was there a pointer interaction just now? A click is the user's decision to leave. */
  function pointerRecently() { return Date.now() - pointerAt < 400; }

  /**
   * Set when our keydown path consumed an Escape, cleared by that Escape's own keyup.
   *
   * A flag rather than a timer: Input Vim pairs the events the same way (`_blocked` is
   * cleared on the matching keyup). A time window is a race — with enough round trips
   * between the two, a real keydown+keyup pair is mistaken for a swallowed keydown.
   */
  let escapeKeydownPending = false;
  /** Tab is the user walking the form, not a stolen focus. */
  let lastTabAt = 0;

  /**
   * When the whole WINDOW last lost focus.
   *
   * A focus loss with no pointer press is normally a swallowed Escape, and the guard below
   * corrects the mode and takes the focus back for exactly that case. But "the user clicked
   * another app / another window" is also a focus loss with no pointer press — and treating it
   * as an Escape forced NORMAL and cleared the remembered mode, which is why a composer left
   * in INSERT came back in NORMAL (reported 2026-12-11, twice: the adapter-level fix had no
   * effect because the guard got there first).
   */
  let windowBlurAt = 0;
  globalThis.addEventListener?.("blur", () => { windowBlurAt = Date.now(); });

  /**
   * Focus policy for a field the engine owns — PORTED FROM INPUT VIM
   * (focus-manager.js). Their rule, and the reason it works regardless of who wins the
   * key race: **a focus loss that the user did not click away from is an Escape**, so the
   * engine goes back to NORMAL and the field takes the focus back.
   *
   *   * a pointer press within 300 ms before it → the user's decision, let go
   *   * focus moving to another field we own → that field's focusin takes over
   *   * Tab → the user is moving through the form, let go
   *   * anything else (a key driver, another extension, a framework effect) → leave the
   *     current mode if we are in one, then refocus on the next frame
   *
   * Capped at a few attempts so a host with a focus loop cannot turn this into a fight,
   * and every decision is traced.
   */
  function guardEscape(el, handle) {
    const onFocusOut = (e) => {
      // EVERY decision happens after focus settles. Inside `focusout`,
      // document.activeElement is still the old node (or body) in Chrome, so "is another
      // field taking focus?" answered here is answered wrong — and the guard then steals
      // focus back from the element the user actually went to. Cost me two rounds; it is
      // now one rule: read the settled state, then decide.
      const to = e.relatedTarget;
      requestAnimationFrame(() => {
        if (!el.isConnected) return;
        const cur = document.activeElement;
        if (cur === el) return;
        if (cur && cur.hasAttribute && cur.hasAttribute("data-jsbarevi-ui")) return;   // our command line
        if (cur && isTextField(cur)) { trace(`focusout -> ${nameOf(cur)} (another field)`); return; }
        if (pointerRecently()) { trace(`focusout -> ${nameOf(cur)} (pointer, leaving)`); return; }
        // Leaving the WINDOW is the third way a focus loss happens without an Escape, and it
        // has no pointer event on the page at all (see `windowBlurAt`).
        if (Date.now() - windowBlurAt < 500) { trace(`focusout -> ${nameOf(cur)} (window, leaving)`); return; }
        // ...and the fourth: the DOCUMENT lost focus while the window kept it. Clicking this
        // window's title bar or its browser chrome does exactly that — no `window.blur`, no
        // pointer event on the page, no Tab (reported 2026-12-11).
        try { if (!document.hasFocus()) { trace(`focusout -> ${nameOf(cur)} (document, leaving)`); return; } } catch { /* no document */ }
        if (Date.now() - lastTabAt < 300) { trace(`focusout -> ${nameOf(cur)} (Tab, leaving)`); return; }
        // The cap is per incident, not per session: it exists to stop a focus LOOP, and a
        // session that hit four steals would otherwise go permanently quiet — which is
        // exactly the "it never intercepts Escape again until I click" report.
        if (Date.now() - escapeAttemptAt > 2000) escapeAttempts = 0;
        if (escapeAttempts >= 4) { trace(`focusout -> ${nameOf(cur)} (attempt cap reached)`); return; }

        // The key may never have reached us — that is exactly what a swallowed Escape
        // looks like — so correct the mode here instead of waiting for a key we may
        // never get. PORTED FROM INPUT VIM (focus-manager): a focus loss without a click
        // is an Escape.
        if (handle.engine && handle.engine.mode !== "NORMAL") {
          trace(`focus lost in ${handle.engine.mode} to ${nameOf(cur)}: treating it as Escape`);
          try { handle.escape(); } catch { /* the host may have torn the field down */ }
        }

        escapeAttempts++;
        escapeAttemptAt = Date.now();
        trace(`focus reclaimed from ${nameOf(cur)} (attempt ${escapeAttempts})`);
        el.focus({ preventScroll: true });
        // Focus alone is only half of "the field comes back the way it was left": the
        // browser parks the caret wherever it likes on the way in, and adopting that put the
        // engine's cursor at column 0 in OpenCode's web composer (measured 2026-12-01).
        // The adapter puts OUR caret back, and ignores the echo of the browser's own write.
        try { handle.adapter?.reclaimFocus?.(); } catch { /* the host may have torn the field down */ }
      });
    };
    const onFocus = () => { escapeAttempts = 0; };
    el.addEventListener("focusout", onFocusOut);
    el.addEventListener("focus", onFocus);
    return () => {
      el.removeEventListener("focusout", onFocusOut);
      el.removeEventListener("focus", onFocus);
    };
  }

  /**
   * Fields that ran `:q`: vi stays off there until the user leaves and comes back.
   *
   * The rule is the one the user asked for — "until the input box loses focus and regains
   * it" — and it is a one-way latch, not a toggle: the focus that returns when the command
   * line closes must not re-arm it, or `:q` would undo itself immediately. Leaving the
   * field is the only re-arm signal.
   */
  const quitFields = new Set();

  /**
   * `:q` in a field: hand it back to the browser, focused and usable, until it is blurred.
   *
   * `:q` is normally typed from NORMAL mode, and the user's next action is to keep typing —
   * so this does not merely stop listening, it RESTORES the field: the native caret comes
   * back at the place the vi cursor was, the overlay and the mode marker go, every hook the
   * adapter installed is removed, and the box is left focused. What it must not do is let a
   * later keystroke re-arm it: only a blur does that (see `quitFields`).
   */
  function releaseField(el, handle) {
    quitFields.add(el);
    active.delete(el);
    // Where the vi cursor was, before the engine that knows it is destroyed.
    const at = handle?.engine?.cursor ?? null;
    // HAND IT BACK CLEAN. `:q` releases the field, and a field released with the buffer's placeholder
    // written into it is abandoned, not released - the user is left with characters nobody can edit
    // (live 2026-12-13). The driver scrubs it: through the host when the zone is alive, on the dead box
    // itself when the host has already disposed it, and it reports which.
    try { handle?.adapter?.driver?.scrub?.(el); } catch { /* a failed scrub must not trap the field */ }
    try { handle.destroy(); } catch { /* the host may have torn the node down */ }
    el.removeAttribute("data-jsbarevi-active");
    el.removeAttribute("data-jsbarevi-mode");
    // A flat field takes a range; a rich composer already has the collapsed native
    // selection the adapter left behind.
    if (at != null && typeof el.setSelectionRange === "function") {
      try {
        const to = Math.max(0, Math.min(at, el.value.length));
        el.setSelectionRange(to, to);
      } catch { /* an input type without a selection */ }
    }
    try { el.focus({ preventScroll: true }); } catch { /* the page may be tearing down */ }
    trace(`:q — vi is off in ${nameOf(el)} until it loses focus; field restored to the browser`);
  }

  document.addEventListener("focusout", (e) => {
    const el = e.composedPath?.()[0] ?? e.target;
    if (!quitFields.has(el)) return;
    // Moving focus to our own command line is not "leaving the field": that is the tail of
    // `:q` itself (the prompt closes and focus comes back). Re-arming there would undo it.
    if (e.relatedTarget && e.relatedTarget.hasAttribute?.("data-jsbarevi-ui")) return;
    quitFields.delete(el);
    trace(`${nameOf(el)} blurred — vi is armed again`);
  }, true);

  /**
   * The write paths a page-world payload can name.
   *
   * One entry today: Lark's composer, which owns its document model and applies edits through
   * `editor-kit`'s own changeset. A name that is absent or unknown resolves to `undefined`,
   * and `attach()` then uses the default driver — so an old payload, the extension, and every
   * other host keep exactly what they had.
   */
  // Which write path this harness can name. The extension names none; a page-world payload names
  // its own. A name that is absent or unknown resolves to `undefined`, and `attach()` then uses the
  // default driver.
  const HOST_DRIVERS = env.drivers || {};

  function hostDriverFor(name) {
    if (!name) return undefined;
    return HOST_DRIVERS[name];
  }

  // A harness may publish what IT is (the Lark probe reads these). Nothing in production needs them
  // from the extension, so the extension passes no hook at all.
  try { env.publish?.({ attach, hostDriverFor }); } catch { /* diagnostics never break attaching */ }

  /**
   * Drop the handles whose field has LEFT THE DOCUMENT.
   *
   * A host that replaces its composer (Lark throws the widget away when the input is cleared) leaves
   * us holding a node nobody renders: our badge stays, our hooks write into a dead tree, and the new
   * composer competes with the ghost. Sweeping on every focusin costs one `isConnected` per live
   * field and is enough, because a replacement always ends with focus going into the new one.
   */
  function sweepDetached() {
    for (const [el, handle] of active) {
      if (el.isConnected) continue;
      try { handle.destroy(); } catch { /* the host may be mid-teardown */ }
      active.delete(el);
      try { el.removeAttribute("data-jsbarevi-active"); } catch { /* detached */ }
      trace(`${nameOf(el)} left the document — released`);
      // One line in the beacon: a replacement is the shape that used to leave a ghost widget behind,
      // and "did the harness notice in time" is the only thing worth knowing about it.
      try {
        globalThis.__jsbareviReport?.("harness-sweep", JSON.stringify({
          released: String(nameOf(el)).slice(0, 60),
          live: active.size,
          focused: (() => { try { return nameOf(document.activeElement); } catch { return "-"; } })(),
        }).slice(0, 240));
      } catch { /* diagnostics never break the release */ }
    }
  }

  /** One field, one adapter, one UI. Attaching twice would mean two engines. */
  function attachField(el) {
    if (active.has(el) || quitFields.has(el) || !isEligible(el) || !document.body) return null;
    let handle = null;
    handle = attach(el, {
      // Whatever the harness decided about ITS host travels once, as options: a strategy is data,
      // never a host-name check inside the shared adapter.
      ...(env.attachOptions || {}),
      startMode: settings.startMode === "normal" ? "normal" : "insert",
      // Which write path this page needs, named by the page itself.
      //
      // A page-world payload (Lark, Cursor) knows its host; the extension does not. So the
      // payload sets `globalThis.jsbareviDriverName`, this one lookup resolves it, and
      // `attach()` keeps the same options it always had. Absent or unknown ⇒ the default
      // driver, which is what every other host already gets.
      driver: hostDriverFor(globalThis.jsbareviDriverName),
      sessionFactory: typeof env.sessionFactory === "function"
        ? (engine) => env.sessionFactory(engine, { settings, location, fetchImpl: workerFetch })
        : undefined,
      // The extension owns the key listener (document_start, before any page script) and
      // routes keys here; the adapter must not also register its own.
      keysDispatchedByHost: true,
      // `:q`: the engine has no listeners to remove, so the host does the detaching.
      onQuit: () => releaseField(el, handle),
      onKeyConsumed: (key) => {
        if (key === "composing") {
          // Diagnostic only: a key dropped for composition in NORMAL mode is the "press
          // it twice" shape, and it is silent everywhere else.
          trace("key ignored: isComposing while in NORMAL (would swallow exactly one key)");
          return;
        }
        if (key !== "Esc") return;
        escapeKeydownPending = true;
        trace("Esc consumed (keydown)");
        escapeGuardUntil = Date.now() + ESCAPE_GUARD_MS;
        escapeAttempts = 0;
      },
    });
    escapeAttempts = 0;
    handle.releaseFocusGuard = guardEscape(el, handle);
    el.setAttribute("data-jsbarevi-active", "");
    active.set(el, handle);
    return handle;
  }

  function detachAll() {
    for (const [el, handle] of active) {
      try { handle.releaseFocusGuard?.(); } catch { /* already gone */ }
      try { handle.destroy(); } catch { /* the host may have removed the node */ }
      el.removeAttribute("data-jsbarevi-active");
    }
    active.clear();
  }

  function onFocusIn(e) {
    // composedPath()[0], not e.target: a field inside a shadow root is retargeted to
    // its host by the time the event reaches the document, and rich composers live in
    // shadow roots.
    const el = e.composedPath?.()[0] ?? e.target;
    if (!isTextField(el)) return;
    ready.then(() => {
      if (shouldAttach()) attachField(el);
    });
  }

  /**
   * `:e` transport.
   *
   * A content script's fetch is the PAGE's fetch, so it inherits the page's origin
   * and therefore its CORS rules — pyTextFilter answers OPTIONS with 501, so a page
   * cannot talk to it directly. The service worker has the host permissions and no
   * such restriction, so the request goes there. Where there is no worker (Electron's
   * page-world copy) this falls back to a plain fetch.
   */
  // `:e` transport. The extension routes it through its service worker (host permissions, no CORS);
  // a payload has no worker, so it gets a plain fetch and `:e` is refused by the CSP - which the
  // engine already reports instead of hanging.
  const workerFetch = typeof env.fetchImpl === "function" ? env.fetchImpl : ((url, init = {}) => fetch(url, init));

  // ---------------------------------------------------------------------------
  // wiring
  // ---------------------------------------------------------------------------

  env.onSettingsChanged?.(() => {
    ready.then(() => (typeof env.loadSettings === "function" ? env.loadSettings() : null)).then((next) => {
      if (next) settings = { ...settings, ...next };
      if (!shouldAttach()) detachAll();
    });
  });

  // A page can suspend the extension for itself (a site with its own modal keymap) by
  // dispatching `jsbarevi:suspend` with detail=true.
  globalThis.addEventListener?.("jsbarevi:suspend", (e) => {
    suspended = !!(e && e.detail);
    if (suspended) detachAll();
  });

  document.addEventListener("focusin", onFocusIn, true);

  /**
   * Claim a field the moment a key lands in it.
   *
   * Focus is normally the trigger, but a host can replace the composer node on Escape (a
   * re-render) and focus the new one: focusin fires, our attach is asynchronous, and the
   * key that follows can arrive first and be swallowed — which is indistinguishable from
   * "I have to press a second key". Handing the key straight to the freshly built adapter
   * closes that window, because a listener added during dispatch never sees the event.
   */
  function onKeydownClaim(e) {
    const el = e.composedPath?.()[0] ?? e.target;
    if (active.has(el)) return;
    sweepDetached();
    if (!isEligible(el)) {
      // A key landing in an editable we do not own is worth a line: it is what a host
      // re-render looks like from here, and it explains a swallowed keystroke.
      if (el && el.isContentEditable) trace(`key ignored in ${nameOf(el)}: not eligible (mode ${el.getAttribute("contenteditable")})`);
      return;
    }
    ready.then(() => {
      if (!shouldAttach() || active.has(el)) return;
      const handle = attachField(el);
      if (handle) {
        trace(`claimed ${nameOf(el)} on keydown (no focus event had arrived)`);
        handle.keydown(e);
      }
    });
  }

  /**
   * Deliver keys to the adapter for the field that owns them.
   *
   * This listener has to be installed HERE, at document_start, not per attach: adapters
   * register their own keydown when a field is focused, which is after the page has
   * parsed — so a host's window-capture key driver (OpenCode's chext_driver, any app with
   * a global keymap) would already be registered ahead of us and would see Escape first.
   * A listener registered before the page's scripts cannot be beaten.
   */
  function onKeydownDispatch(e) {
    const target = e.composedPath?.()[0] ?? e.target;
    let node = target;
    while (node && node !== document) {
      const handle = active.get(node);
      if (handle) { handle.keydown(e); return; }
      node = node.parentNode;
    }
  }

  window.addEventListener("keydown", onKeydownDispatch, true);
  // Claims an unowned field when a key lands in it first (see the comment there).
  window.addEventListener("keydown", onKeydownClaim, true);

  /**
   * Escape fallback, on KEYUP.
   *
   * PORTED FROM INPUT VIM (event-interceptor.js): "Escape fallback: if keydown was
   * swallowed by the page, handle Escape on keyup". Another extension (Vimium lives in the
   * same pages and binds Escape) or a host's own key driver can consume the keydown and
   * call stopImmediatePropagation — but the keyup still reaches us. Without this the user
   * sees exactly what was reported: Escape leaves insert mode by way of a blur, and the
   * engine never learns an Escape happened.
   */
  window.addEventListener("keyup", (e) => {
    if (e.key !== "Escape") return;
    if (escapeKeydownPending) { escapeKeydownPending = false; return; }   // the keydown path already handled it
    const target = e.composedPath?.()[0] ?? e.target;
    const el = isTextField(target) ? target : deepActiveElement();
    const handle = el ? findHandle(el) : null;
    if (!handle) {
      trace("Escape keyup fallback: no field to apply it to");
      return;
    }
    const changed = handle.escape();
    trace(`Esc via keyup fallback (${changed ? "mode changed" : "nothing to do"})`);
  }, true);

  /** Trace that an Escape reached us at all — the difference from "never arrived". */
  window.addEventListener("keydown", (e) => {
    if (e.key === "Tab") lastTabAt = Date.now();
    if (e.key !== "Escape") return;
    const el = e.composedPath?.()[0] ?? e.target;
    if (isTextField(el)) trace(`Escape reached us (target ${nameOf(el)})`);
  }, true);

  /** The attach handle owning `el` (or an ancestor of it). */
  function findHandle(el) {
    let node = el;
    while (node && node !== document) {
      const handle = active.get(node);
      if (handle) return handle;
      node = node.parentNode;
    }
    return null;
  }

  /**
   * The field that already has focus when we arrive.
   *
   * A page can autofocus a field (or a single-page app can restore focus) before a
   * `document_idle` content script exists. No focus event will follow, so without this
   * the extension sits inert until the user clicks away and back — the field looks
   * broken even though the engine is loaded.
   */
  function deepActiveElement() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  ready.then(() => {
    if (!shouldAttach()) return;
    const el = deepActiveElement();
    if (el && isTextField(el)) attachField(el);
  });

  // The popup asks the page who it is: the host to toggle, and whether an adapter is
  // live. Asking the content script avoids the "tabs" permission (and its "read your
  // browsing history" warning) entirely — the extension never needs to know a URL it
  // is not already running on.
  env.onMessage?.(() => ({
    host: location.hostname,
    href: location.href,
    authority: location.host,
    attached: active.size,
    enabled: shouldAttach(),
  }));

  // Diagnostics, readable from the isolated world (CDP / devtools console with the
  // extension's context selected). The page-visible proof of an attachment is the
  // `data-jsbarevi-active` attribute plus the badge element.
  globalThis.__jsbarevi = {
    defaults: DEFAULTS,
    textField: isTextField,
    attachedCount: () => active.size,
    settings: () => settings,
    ready: () => ready,
    attach: (el) => attachField(el),
    detachAll,
    // The palette follows the page, and a host that re-themes without touching <html> or
    // <body> (a framework swapping a stylesheet, a shell we injected into) can ask for a
    // re-measure instead of waiting for the next focus.
    theme: (el) => pageTheme(el),
    refreshTheme,
  };

  return { attachField, detachAll, active };
}
