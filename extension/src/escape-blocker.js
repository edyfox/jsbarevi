// Escape must not leave the field.
//
// PORTED FROM INPUT VIM (MIT) — `content/page-escape-blocker.js`. The problem it
// solves cannot be solved from a keydown handler: a site's Escape handler is free to
// call `el.blur()`, and `preventDefault()` only cancels the browser's default action,
// not a function call made by page code. A chat composer that treats Escape as "leave
// the composer" therefore wins against every key-level guard.
//
// So the prototype is patched in the PAGE'S OWN WORLD, where the site's calls land. A
// content script's isolated world has its own `HTMLElement.prototype`, so patching it
// there changes nothing for the page — which is why this file is declared with
// `world: "MAIN"` and runs at `document_start`, before the app can capture a
// reference to the native method.
//
// The marker is the extension's own contract with this file: `data-jsbarevi-mode` is
// set on the element the engine owns, for as long as it owns it. No marker, native
// behaviour — a page that the user turned us off for keeps its Escape.
(function () {
  if (typeof HTMLElement === "undefined") return;
  const proto = HTMLElement.prototype;
  if (proto.blur.__jsbareviBlocked) return;
  // The MAIN world is a SEPARATE registration from the isolated one, and in Chrome they can
  // fail independently: on 2026-11-30 this file was not injected at all while
  // `content.js` was, so Escape ejected the field and the user's `u` was typed as text.
  // Nothing on the page said so. This marker does, in one attribute read.
  try { document.documentElement.dataset.jsbareviBlocker = "1"; } catch { /* no document */ }

  const nativeBlur = proto.blur;
  const blocked = function () {
    // While the engine owns this element, focus is released only by the extension
    // itself (:q / :q!), which calls the native method from its own world. The
    // ANCESTOR case is separate and real: an app may blur the composer's wrapper,
    // which takes the field out of focus just as effectively, and the wrapper carries
    // no marker of its own.
    if (this.getAttribute && this.getAttribute("data-jsbarevi-mode") !== null) return;
    if (this.querySelector && this.querySelector("[data-jsbarevi-mode]")) return;
    return nativeBlur.apply(this, arguments);
  };
  blocked.__jsbareviBlocked = true;
  proto.blur = blocked;
})();
