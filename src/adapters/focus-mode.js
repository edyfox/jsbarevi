// Mode survives a focus loss.
//
// vi has no "unfocused" mode, and an editor you come back to should still be the editor
// you left: leaving a composer in INSERT and returning to it in NORMAL means the next
// keystroke you aim at the text (`a`, `x`, a letter) is quietly a command. The engine
// cannot know this on its own — a blur is a host event — so the adapters remember the
// mode and the engine is told on the way back in.
//
// The rule lives here, once, because both adapters would otherwise re-derive it, and the
// first divergence would be a mode that only one host restores.
//
// What is NOT restored, and why:
//
//   * REPLACE (`R`) — it rebuilds the buffer from the snapshot taken when the key was
//     pressed, and a blur is time in which the host can change the text underneath it.
//     Coming back in plain INSERT would silently turn `R` into `i`, so it comes back in
//     NORMAL and says nothing.
//   * VISUAL — the selection the user made is gone, and a visual mode with no selection
//     is a lie about what the next operator would act on.
//
// An explicit Escape always wins: the adapters clear the memory in `handleEscape`, so the
// swallowed-Escape path (a host key driver eats the keydown, then blurs the field and the
// content script reclaims focus) comes back in NORMAL — which is what the user asked for
// by pressing Escape.

import { Mode } from "../engine/engine.js";

/** The mode this field should come back in when it is focused again, or null. */
export function modeToReturn(engine) {
  if (engine.replaceSession) return null;
  return engine.mode === Mode.INSERT ? Mode.INSERT : null;
}

/**
 * Did the field leave focus because the PERSON left it, or because something took it?
 *
 * Two shapes count as deliberate, and the second one has no pointer event at all:
 *
 *   * a press outside the field (another field, a button, the page itself);
 *   * the whole WINDOW losing focus — clicking another app or another window, alt-tab,
 *     browser chrome. Measured 2026-12-11: a composer left by clicking another window came
 *     back in NORMAL although it was left in INSERT ("shouldn't it remain what it was"). The
 *     old test was the pointer press alone, so a leave by leaving the window looked exactly
 *     like a key-driven blur;
 *   * the DOCUMENT losing focus while the window keeps it (this window's title bar, its
 *     browser chrome) — see `documentLeft`;
 *   * TAB, the keyboard walking away. Same measurement, second round: the composer's document
 *     had no pointer press in it AT ALL (`pointerAge: null`), the leave came from the
 *     keyboard, and the content script's trace already said `(Tab, leaving)`.
 *
 * NOT deliberate: a key-driven blur. That is usually another extension taking the Escape,
 * and restoring INSERT there undoes what the user asked for. `handleEscape` clears the
 * memory in that case anyway, so a real Escape still wins.
 *
 * `windowBlurAt` is a timestamp, not `document.hasFocus()`: a background TAB reports
 * `hasFocus() === false` for its whole life, which would turn every programmatic blur in an
 * unfocused tab into a deliberate leave — and would quietly falsify the tests that model a
 * key-driven blur.
 */
export function deliberateLeave({ pointerAt = 0, pointerInside = false, windowBlurAt = 0, tabAt = 0, documentLeft = false, now = Date.now() } = {}) {
  if (pointerAt && now - pointerAt < 400 && !pointerInside) return true;
  if (windowBlurAt && now - windowBlurAt < 500) return true;
  // The DOCUMENT lost focus without the window doing so: clicking this window's title bar,
  // the browser chrome, or any chrome of this same window. No `window.blur`, no pointer event
  // on the page, no Tab — reported 2026-12-11 by a user who clicked a title bar and was told
  // "in theory the cursor inside the window shouldn't even move".
  if (documentLeft) return true;
  // Tab: the keyboard walking away from the field. The content script already exempts it
  // from the "this was a swallowed Escape" correction for the same reason; the adapters
  // did not, so a Tab-leave came back in NORMAL (measured 2026-12-11: no pointer press had
  // ever happened in that document, so the leave had no pointer signal at all).
  return !!tabAt && now - tabAt < 400;
}

/**
 * Apply a remembered mode on focus. Returns true when it changed anything.
 *
 * Only NORMAL is upgraded, and never while a prompt owns the field: a `:`/`/` line in
 * flight means the mode is not the interesting state.
 */
export function applyReturnedMode(engine, remembered) {
  if (remembered !== Mode.INSERT) return false;
  if (engine.mode !== Mode.NORMAL || engine.prompt) return false;
  engine.mode = Mode.INSERT;
  // A FRESH insert session, exactly what `startMode: "insert"` creates at attach time:
  // there is no typed run to remember, so insert-mode `C-w` treats the cursor as the wall
  // instead of reaching into text typed before the blur.
  engine.insertEntry = null;
  return true;
}
