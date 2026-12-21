# The extension package

`extension/` is the product surface; `src/` is unchanged by it. This document covers
what the package is, why it is built the way it is, how to load it, and what will
bite you.

```bash
npm run build:ext     # dist/ + dist/jbarevi-<version>.zip  (upload this)
npm run test:ext      # build + 57 assertions in real Chrome for Testing
npm run store:shots   # regenerate the store screenshots from the real engine
npm run icons         # regenerate the icon set
```

## What is in `dist/`

| File | What |
|---|---|
| `manifest.json` | MV3. Version from `package.json`, `version_name` = `<version>+<commit>` |
| `content.js` | **one classic script**: the engine (all of `src/`) plus `extension/src/content.js` |
| `escape-blocker.js` | MAIN-world `document_start` patch: a site cannot `blur()` a field we own |
| `background.js` | the service worker: the only context that may fetch cross-origin |
| `popup.html/.css/.js` | the toolbar UI: switches, `:e` endpoint, key card |
| `icons/` | 16/32/48/128 |
| `build.json` | the stamp the package was built from |

## Why a build step when `src/` has none

Two hard constraints, one artifact:

1. **A content script cannot use `import`.** Chrome loads it as a classic script.
   Loading an ES module into a page would mean `chrome.scripting` with
   `world: "MAIN"` or a web-accessible module — more moving parts, and it breaks the
   second constraint anyway.
2. **Electron hosts inject the same file into a page world.** OpenCode Desktop's
   renderer is served from `oc://`, a scheme content-script match patterns reject
   outright, so the host patch injects the extension's content scripts itself by
   concatenating them and running them via `executeJavaScript`. In that world there
   is no `chrome.runtime` at all: a dynamic `import()` of an extension URL cannot
   work, and neither can messaging.

So: one file, no module loader, no runtime resolution. esbuild bundles; nothing is
transformed. `tools/build-extension.mjs` asserts the output has no module syntax,
because that failure mode is a silent syntax error on a user's machine.

`esbuild` is the only dependency and it is a devDependency — the engine still runs
unbundled in the page fixture.

## The `:e` transport seam

Moved into the extension, the old story ("a page cannot read a cross-origin reply")
becomes avoidable: the service worker holds `host_permissions` for `127.0.0.1` and
`localhost`, so it has no CORS to fight. That is one seam in
`src/adapters/editor-session.js`:

```js
this.fetch = opts.fetchImpl || ((...args) => fetch(...args));
```

`content.js` supplies `workerFetch`, which talks to the worker over a **port**, not
`sendMessage`. Two reasons, both learned the hard way:

- a service worker is torn down after ~30 s of idleness and an editor session runs
  up to 15 minutes; the client pings every 20 s to keep it alive;
- one-shot messages have nowhere to put a 15-minute reply.

The worker does not know the protocol: URL, method, headers and body all come from
the adapter, so the wire format has exactly one definition.

Where there is no worker (Electron's page-world copy) the seam falls back to a plain
`fetch` — the same request a page would have made, with the same diagnostics. The
decision is a real round trip (`jsbarevi:ping` → the worker answers), not a feature
test: Electron *loads* the extension but never runs an MV3 worker, so
`chrome.runtime.connect` exists and produces a port nobody will ever answer.

## Two things that are only true outside Chrome

Written down because both cost an install to find:

- **Settings may arrive callback-style.** Chrome's `chrome.storage.local.get`
  returns a promise (and accepts a callback); Electron hosts that inject the content
  script into a page world supply a localStorage-backed shim that is
  **callback-only** and returns `undefined`. `loadSettings()` therefore handles both
  — reading only one style silently ignores whichever host chose the other.
- **The overlay CSS is a constructable stylesheet** (`document.adoptedStyleSheets`)
  rather than an inline `<style>` element. A host with a strict `style-src` — an
  Electron app served from a custom scheme, a webview, Lark — refuses the inline
  element, and the badge would render as unstyled text over the page. CSSOM
  insertion is not subject to `style-src`; the `<style>` path remains as a fallback.
  The extension test asserts the computed `position: fixed`, so a regression fails
  the suite rather than looking slightly wrong in one host.

## The palette follows the page, not the OS

Everything vi paints — the mode badge, the status line, the command line, the block
caret, the visual selection — sits **on top of** the host page. The palette was tuned
for a dark editor, which is where the first hosts lived, and on a white document a
35 %-alpha light-green caret is simply not findable. The page's own colors are not
ours to change, so the palette adapts instead.

- **Two palettes, one set of CSS custom properties** (`src/adapters/theme.js`):
  `--jsbarevi-ui-bg/-fg/-accent/-error/-prompt`, a ring and a shadow, plus
  `--jsbarevi-caret-bg/-border` and `--jsbarevi-sel-bg/-border`. Every overlay keeps
  its dark value as the CSS fallback, so a page we cannot measure renders exactly what
  it rendered before this existed.
- **The field decides.** Detection starts at the element and walks up to the first
  ancestor that actually paints a background, because a dark composer on a light page
  (Lark in light mode, a code editor in a light app) is still a dark surface.
  `prefers-color-scheme` is only the tie-break when nothing paints, and a background
  *image* stops the walk — its color is unknowable, and guessing could invert a light
  chip onto a dark photo.
- **The switch point is contrast, not taste.** Text goes dark when dark text has the
  better contrast ratio against that background, which puts the boundary at relative
  luminance **0.179** (`LIGHT_SWITCH`), not an eyeballed 0.5 — 0.5 calls mid-gray
  "dark" and then puts white text on it.
- **It repaints live.** A `MutationObserver` on `<html>`/`<body>` attributes (the
  elements a page actually re-themes), the `prefers-color-scheme` media query, and
  field focus all trigger a re-measure. A host that re-themes some other way calls
  `window.__jsbarevi.refreshTheme()`.
- **A page can overrule the measurement** with `data-jsbarevi-theme="light|dark"` on
  the field or an ancestor — the escape hatch for a shell whose real background we
  cannot read (a canvas, a painted gradient).

`npm test` asserts the detection boundary and that **every** text color in **both**
palettes clears 4.5:1 against its own chip; `npm run test:e2e` flips the fixture from
dark to light and checks the chip, caret and ring change without a reload, and that
the `data-jsbarevi-theme` override wins.

## The system clipboard (`"+` / `"*`)

The engine never touches `navigator.clipboard`; it is synchronous by contract, and the
clipboard API is not. So the clipboard is a **host capability** passed into the engine
(`{read: () => string|null, write: (text) => void}`), the same shape as `viewport`:

- the read order is deliberate: `document.execCommand("paste")` first, because it is the
  only **synchronous** read and the `clipboardRead` permission makes it work without a
  per-page prompt; then a `paste` event (always available, and the only source in a page
  world with no extension), then our own writes, then a `readText()` on focus that is
  attempted but never waited on. `navigator.clipboard.readText()` from a content script
  is gated by the PAGE's permission — a prompt per site — which is why it is last;
- a write tries `navigator.clipboard.writeText` and falls back to `execCommand("copy")`
  — which needs the keypress gesture we are already inside, and restores the focus and
  selection it borrows, because in a rich composer that selection is the host's model;
- `"*` is an alias of `"+`: a browser has one clipboard, so a second name is honest where
  a second implementation would not be;
- with no clipboard API at all (Lark's `native-resource://`, an Electron page world) the
  register reports its absence and nothing else changes.

Ctrl-C in visual mode goes through the same capability, so `v`…`y`-style copy followed
by `"+p` sees what the copy put there.

## `:q` — handing one field back to the browser

The engine has no listeners to remove, so `:q` is a **host** feature: the ex layer reports
`quit: true`, the adapter calls its `onQuit`, and the content script restores the field and
remembers it.

- **Restore, not just detach.** The native caret comes back at the vi cursor's position
  (`setSelectionRange` for a flat field; a rich composer already has the collapsed
  selection the adapter left), the overlay nodes and both markers go, the adapter's
  listeners are removed, and the box is left **focused** — `:q` is typed from NORMAL mode
  and the next thing the user does is type.
- **The latch is one-way.** `quitFields` remembers the element and `attachField` refuses
  it; a `focusout` clears the entry **unless** focus moved to our own command line (that is
  the tail of `:q` itself: the prompt closes and focus comes back). Re-arming is what
  `blur` does, so a keystroke in the still-focused field cannot undo the command.
- **An idle transport is not an open editor.** Every field carries a session object so
  `:e` works, so `:q` asks `session.isOpen()` before deciding to close it. Treating "a
  transport exists" as "the editor is open" made `:q` a silent no-op on every field.

`npm run test:ext` asserts the whole contract in Chrome for Testing: badge, `data-jsbarevi-active`
and `data-jsbarevi-mode` gone, `caretColor` restored, `document.activeElement` still the
field, a raw keystroke landing as text, no badge after that keystroke, and the badge back
after blur + refocus.

## What attaches, and when

- **On focus**, one adapter per element, never two (a second engine would double
  every keystroke).
- **Also on load** if the page autofocused a field before the content script ran —
  without that, an autofocused field looks broken until the user clicks away.
- Never: `readonly`/`disabled` fields, `<input type=password|number|date|…>`,
  anything inside `[data-jsbarevi="off"]`, and contenteditable (not implemented —
  there is no adapter for it yet; the `contenteditable` adapter is the next piece of
  engine work).
- The command line is an `<input>`, so the UI marks itself `data-jsbarevi-ui` and
  eligibility refuses it. Without that marker the engine attaches to its own prompt.

A page can opt out for a subtree with `data-jsbarevi="off"`, or suspend the extension
for itself by dispatching `jsbarevi:suspend` with `detail: true` (and `false` to
resume).

## Contenteditable: the composer case

A `<textarea>` gives you `.value` and `selectionStart`. A rich composer gives you a
DOM, a `role="textbox"`, own key handling, its own model, and chips. The adapter for
that is `src/adapters/contenteditable.js`, and its DOM primitives are **ported from
Input Vim** (`content/handlers/contenteditable-handler.js`, MIT) rather than
re-derived — that project solved this across six hosts:

| Rule | Why it is not obvious |
|---|---|
| The field is a list of BLOCKS joined by `\n`; with no block children the element is one block | `text<br>text` is a single block with an internal newline — treating `<br>` as a block boundary doubles every line |
| A `<br>` with nothing meaningful after it is a **placeholder** | every browser leaves one to make the last line reachable; counting it turns a one-line field into two |
| An element inside the text contributes its **text**, and offsets inside it stay inside it | a mention chip is also an element the host keeps a reference to |
| Edits go through the **selection + `execCommand`** | it deletes a chip whole, keeps the host's undo stack coherent, and works in editors that `preventDefault` on `beforeinput` |

### Escape must not leave the field

A site's Escape handler usually means "leave this input", and it implements that with
`el.blur()` — a function call, which `preventDefault()` cannot cancel. Two defenses,
both needed:

A host has two shapes for "Escape leaves the input", and they need different answers:

- **`el.blur()`** — a programmatic blur; `preventDefault()` cannot cancel it, so the
  MAIN-world prototype patch below handles it.
- **`other.focus()`** — focus moved away. No prototype patch can stop this without
  breaking legitimate focus moves, and it is the shape that looks like *"Escape worked,
  but the field is dead until I press another key"*: the key that follows lands on
  whatever the host focused, so the engine never sees it. The content script therefore
  opens a **600 ms window** after a consumed Escape and reclaims focus from anything that
  is not a field we own, not our own command line, and not a real click (pointer events
  set a timestamp the window respects). Attempt-capped at three, so a host with a focus
  loop cannot turn it into a fight, and a `console.info` names whatever took the focus.

### The third defense: the keyup, and the focus loss itself

Two more mechanisms, both **ported from Input Vim**, and both are what make this work
next to another key-binding extension (Vimium binds Escape on the same pages):

1. **Escape on `keyup`.** A competitor that eats the keydown and calls
   `stopImmediatePropagation` also eats our chance to answer it — but nobody eats the
   keyup. `event-interceptor.js` says it plainly: *"Escape fallback: if keydown was
   swallowed by the page, handle Escape on keyup"*. Ours does the same, pairing the
   events with a flag (set when our keydown consumed an Escape, cleared by its own
   keyup) rather than a time window, which is a race.
2. **A focus loss without a click is an Escape.** `focus-manager.js`: if the field loses
   focus and no pointer press preceded it, leave the current mode and take the focus
   back. Tab and "focus moved to another field" are exempt. This needs no key at all,
   which is the point: it is the only mechanism that survives a key we never receive.

Every decision in that handler runs **after focus settles** (`requestAnimationFrame`),
because inside `focusout` `document.activeElement` is still the old node — deciding there
stole focus from the element the user had just moved to.

Both sit under the same first defense:

1. **Capture on the document at `document_start`** (the content script runs before the
   page's own scripts), so a consumed Escape never reaches the host's handler.
2. **A MAIN-world prototype patch** (`extension/src/escape-blocker.js`, ported from
   Input Vim): while an element carries `data-jsbarevi-mode`, a programmatic `blur()`
   from page code is ignored. It has to be the page's world — a content script's
   isolated world has its own `HTMLElement.prototype` and patching it changes nothing
   for the site. The marker is removed on `destroy()`, so a site the user turned the
   extension off for keeps its normal behavior.

Three things that are ours, not the reference's:

- **Keydown is captured on the document**, not the element, and a consumed key calls
  `stopImmediatePropagation`. A composer registers its own handler (Enter sends,
  arrows walk history) — and a listener added to the element later runs *after* it.
  Without this, `j` navigates and Enter both moves a line and sends the message.
- **Edits are still surgical**: the engine returns a whole buffer, so we diff it and
  apply only the changed span. A rewrite would destroy the host's document.
- **`u` restores markup, not text.** A text diff cannot re-create an element, so a
  snapshot of the host's HTML is kept per text state and an exact restoration puts the
  markup back — undoing a deleted mention returns the mention, not the string
  `@a.ts`. (Same idea as Input Vim's innerHTML undo stack, scoped to states we saw.)

Two measured traps, both fixed and both pinned by `npm run test:ce`:

- **`execCommand` normalizes a selection that ends inside a non-editable element**: a
  range from the end of the text before a chip to one character *into* the chip
  deletes the TEXT and keeps the chip. So no selection endpoint may land inside one —
  both boundaries snap to the element's edge, which is what `x` on a mention means.
- **A deletion may remove more than asked.** The adapter re-reads the DOM after every
  edit and adopts what really happened instead of insisting on its own buffer.

## The Lark seam (an app with no extension system)

Lark's desktop client compiles the extension system and devtools out of `liblark.so` and
serves its UI from `native-resource://`, so the packaged extension cannot reach it at
all. The one seam is the asar entry every shell loads; `tools/lark-payload.mjs` builds
the payload that gets appended there, and `_local/bin/lark-ext-patch` (in the personal
workspace, not this repo) owns the container: integrity recomputation, backup, atomic
install, verify, restore.

```bash
npm run lark:payload          # dist/lark-payload.js
npm run test:lark             # the ARTEFACT, against a Lark-shaped page in Chrome
```

The payload is the same content script the extension ships — bundled by the same
`tools/build-extension.mjs`, so the two cannot drift — wrapped in three things a page
world does not provide:

| Wrapper | Why |
|---|---|
| **Host gate** — `globalThis.jsbareviHostGate(el)` | One script loads in all ~340 shells, and Docs/Bitable are contenteditable. `isEligible()` refuses any field the gate rejects, so the engine never even attaches outside the chat composer |
| **`blur()` patch** | The extension ships this as a separate `world: "MAIN"` content script; in Lark the payload already *is* the page world. Honest limit: an app that captured `HTMLElement.prototype.blur` before injection keeps the native method, and the focus-reclaim guard covers that case |
| **Beacon** | No devtools, no extension console. `report()` writes to Lark's own frontend log and to a local beacon server, and it **fetches the gate config from it at page load**, so retuning the selector needs no re-patch and no sudo |

The gate config is the same file the previous Input Vim payload used
(`_local/scratchpad/ext-injection/config/lark.json` → `http://127.0.0.1:8765/lark-config.json`):

```json
{"enabled": true, "gateSelector": "[class*=chat]", "logFocus": true}
```

Two deliberate details:

- **The focus report is throttled to 1/s.** Eligibility is asked on every keydown that
  lands in an editable we do not own — i.e. throughout someone typing in a Lark doc — so
  an unthrottled beacon would be one HTTP request per keystroke.
- **The report is the tuning instrument.** `inChat=false` next to the focused element's
  classes is how the selector was chosen against reality rather than guessed, and it is
  how it gets re-chosen after a Lark release.

`:e` does not travel: a page on a custom scheme may not fetch `http://127.0.0.1`, so the
transport reports "cannot reach" and the session stays in the field.

### What the chat composer does to an edit we make

Lark's composer is ByteDance `editor-kit` (`DIV.zone-container editor-kit-container
innerdocbody`). It keeps its own document model and repaints from it, which changes two
things about editing it:

- **A ranged delete reaches it as a one-character backspace.** `execCommand("delete")`
  over the projected range empties the span in the DOM, but the only event the host gets is
  `input` with `inputType: "deleteContentBackward"` and no data — and Chromium fires no
  `beforeinput` for an `execCommand` edit at all. Measured 2026-11-24: `C` on `test` left
  the composer holding `cbtest`, with the caret pointing at text that no longer existed.
  Fixed by deleting from the tail, one caret-width at a time (`deleteRange`), so each step
  is the edit every editor models the same way.
- **It can repaint after we finish, silently.** The immediate post-edit check sees our own
  DOM write and passes; the host's copy lands a moment later with no `input` event. So the
  field is re-read shortly after and the host's text is adopted, reported as
  `edit-reverted`. `docs/DECISIONS.md` has both rules and the evidence.

## Settings

`chrome.storage.local`, four keys — nothing else is stored anywhere:

```js
{ enabled: true, disabledSites: [], disabledHosts: [], editorUrl: "http://127.0.0.1:31416/", startMode: "insert" }
```

`startMode` answers "what does a field I just focused do?":

- **`insert` (default)** — the field accepts typing immediately, like any browser input;
  the vi modes are one Escape away. Any other default is a surprise for someone who
  clicks a search box and finds that `t` jumps to the next word.
- **`normal`** — attach straight into vi, for people who want that.

The adapters' own default stays `normal` (a host that attaches them directly is opting
into vi); the *extension* passes `insert`. Same knob Input Vim calls `startMode`.

A change applies immediately to the *switches* (enabled → detach everything, deny list
→ detach everything it now covers). `editorUrl` applies to the next attachment, because
the transport is built per adapter — the endpoint belongs to the session, not to the
keystroke.

### The deny list (`disabledSites`)

One list of patterns that say "leave this page alone". `*` is the only wildcard and it
matches any run of characters, `/` included; every entry is anchored at both ends. What
an entry is matched against is decided by the entry itself, so there is no mode to pick:

| entry | means |
|---|---|
| `mail.google.com` | that host, any path, any scheme |
| `*.example.com` | every subdomain (the apex needs its own entry — a wildcard glob is not a DNS wildcard) |
| `127.0.0.1:8080` | that host **and** port |
| `example.com/admin/*` | URLs on that host under `/admin/` |
| `https://example.com/admin/*` | the same, scheme included |
| `*://example.com/*` | explicit scheme wildcard |

`?` is **not** a wildcard: it is a legal URL character, so `example.com/a?b` stays
literal. Anchoring is deliberate — `example.com` must not cover `example.com.evil.test`,
and `example.com/admin/*` must not cover `/administrator`. The cost is that a URL entry
has to name its host (`/admin/*` matches nothing), which is why the popup tells you, per
entry, whether it matches the page you are on.

`disabledHosts` is the 0.7.1 spelling of the same thing. Its entries were exact
hostnames, which are valid bare-host patterns, so it is **read** by the content script
forever and folded into `disabledSites` the first time the popup writes anything (it
writes the old key back empty, so a removed entry cannot reappear).

Scope: the deny list is tested against the **frame's own URL**. An iframe on an excluded
page is a different document and keeps the editor — the safe direction, since otherwise
excluding a page would silently disable the editor inside an embedded editor elsewhere.

## Installing it

**In Chrome, for use.** `chrome://extensions` → Developer mode → **Load unpacked** →
select `dist/`. (Reload the extension after a rebuild; a page loaded before that
keeps the old copy.)

**In the Web Store, for everyone.** Upload `dist/jbarevi-<version>.zip`. Listing copy,
permission justifications, screenshots and the privacy policy are in `store/`
(`listing.md`, `PRIVACY.md`, `screenshots/`, `promo-440x280.png`). The listing needs a
**public privacy-policy URL** — host `store/PRIVACY.md` and paste the URL.

### Before you upload — the gate and the smoke list

**`npm run release:check`** is the gate, and it exists because 0.6.1 was published broken and
sat in the Store for weeks: every test ran against `dist/`, the upload came from
`dist/jsbarevi-<v>.zip`, and nothing ever loaded the zip. A release is the one moment where
"it works on my tree" is the wrong question.

It refuses to pass unless all of these hold:

1. the working tree is clean (a dirty build stamps `+dirty`);
2. the version is not already tagged (publishing over a tag is a silent re-release);
3. `npm run test:all` passes;
4. the zip extracts, and `manifest.version` / `version_name` / `build.json` agree with
   `package.json` and are not dirty;
5. **the EXTRACTED ZIP** passes `test/extension-e2e.mjs` (the harness takes
   `JSBAREVI_EXT_DIR`, so the artifact under test is the artifact you ship);
6. it prints the size and sha256 for the tag message.

`npm run release:check -- --fast` skips step 3 for a re-run after a docs-only change. It
never skips step 5.

**`npm run store:version`** answers the other half: *what is the Store actually serving?* It asks
Google's update service — the endpoint every Chrome install polls — for the published package and
reads `manifest.json` / `build.json` out of the CRX, printing the version and its sha256. No human
has to read a Store page (which is a JS app and redirects). Run it after the review clears, and the
release row above gets its **LIVE** status from that output, not from the upload confirmation.

**Then the smoke list — a machine cannot log into these hosts.** Five minutes, in this order,
on the build you are about to upload:

| # | where | do | expect |
|---|---|---|---|
| 1 | any plain `<textarea>` | `Esc`, then `x` | the character under the cursor goes, badge reads `NORMAL`. **Do this one first** — 0.6.1 shipped with Escape never reaching NORMAL, which made the extension inert, and this row catches that in one second |
| 2 | same field, `Esc` | press `Backspace` | cursor steps LEFT, nothing is deleted (the 0.7.0 rule) |
| 3 | Gmail compose, three lines | `Esc`, `0`, `o` | exactly ONE new line, caret on it; `i` types there |
| 4 | Gmail, same note | `<delete>` a line, `Esc`, `u` | the line comes back with its break |
| 5 | Google Keep note | `Esc`, `dd` on a normal line, `u` | one line gone, then restored WITH its break. Keep is text-only for structural commands — an odd `o` there is the documented boundary, not a failure |
| 6 | Cursor composer | `Esc`, `dw`, `u` | word gone, then restored |
| 7 | Lark composer | motions, insert, `:q` | works; destructive commands refused with a message (scoped seam) |
| 8 | DevTools on any page | read `document.documentElement.dataset.jsbareviBuild` | equals the released `version_name` (e.g. `0.7.0+41d067d`) — this is how you prove the Store is serving the build you tested |
| 9 | OpenCode web composer | type a sentence, `Esc`, `h`, `Esc` | the block does **not** move on the last `Esc`; then `x` deletes the character it is sitting on, not the first one in the prompt (the 0.7.1 rule — the host steals focus on Escape and the guard takes it back, which used to hand the browser the caret position) |

If a row fails, do not upload: the fix belongs in the code and the gate, not in the release notes.

**Recording a release (decided 2026-11-24).** The **Chrome Web Store is the distribution
channel**; this repo does not publish GitHub *Releases*. What it does is **tag the commit
the uploaded zip was built from**:

```bash
git tag -a v<version> <commit> -m "jsbarevi <version>+<commit> — published <date>"
```

The tag message carries the pairing nobody can recover later: the runtime `version_name`
(`<version>+<commit>`), which artifact was uploaded, and what changed since the previous
tag. `v0.5.0 → 7921fc2`, `v0.6.1 → 65da41e`, `v0.7.0 → 41d067d` and `v0.7.1 → db93e83` are the
releases so far.

| release | commit | artifact | status | notes |
|---|---|---|---|---|
| `v0.5.0` | `7921fc2` | `jsbarevi-0.5.0.zip` | superseded | first Store upload |
| `v0.6.1` | `65da41e` | `jsbarevi-0.6.1.zip` | **❌ KNOWN BROKEN — do not ship** | native-selection behavior, and **Escape never reached NORMAL**: the field stayed in INSERT forever, so the whole vi surface was unreachable. A host that blurred the field first made our focus-reclaim restore INSERT — fixed by `4f5d9df` (`v0.6.17`) and `d689cc0` (`v0.6.19`). It sat in the Store for weeks with nothing recording it; the release gate and the smoke list exist because of it |
| `v0.7.0` | `41d067d` | `jsbarevi-0.7.0.zip` — 81,092 B, sha256 `7d6e5355…` | **✅ LIVE since 2026-11-30** — verified by `npm run store:version` (live CRX reports `0.7.0+41d067d`, sha256 `c757a88c…`) | Backspace, `o`/`O` paragraphs, Keep undo + repaint, email inputs, documented host boundary |
| `v0.7.1` | `db93e83` | `jsbarevi-0.7.1.zip` — 81,924 B, sha256 `1a29d003…8e2a9c` | **✅ LIVE — verified 2026-12-13 by `npm run store:version`:** the published CRX reports `0.7.1+db93e83`, 85,464 B, sha256 `dbdb7f3d90fc…7f5f35`. (This row said "in review" for twelve days after it cleared; the check is the record, not the upload confirmation.) The flip is not a thing anyone waits on: `npm run store:version` reads the published CRX on demand. | Escape no longer sends the cursor to column 0 in a composer that re-renders while blurred (OpenCode web). The focus guard now hands back the caret with the focus. Gate: all seven steps passed, including the extracted zip in Chrome |
| `v0.9.0` | `5b1252e` | `jsbarevi-0.9.0.zip` — 89,836 B, sha256 `e5c6bd87…1ae36e` | **✅ LIVE — verified 2026-12-21 by `npm run store:version`:** the published CRX reports `0.9.0+5b1252e`, 93,393 B, sha256 `8efb4818…4c23df`. The release gate passed all six steps, including the EXTRACTED zip in Chrome. No watcher: fire-and-forget since 2026-12-21 | The engine grew up behind the extension: an @mention is ONE character in the buffer and is mapped both ways (never written back as text), the empty-state hint and an empty composer's padding are not content, a structural break applies through the host's own `{type:"doReturnKey"}` (so `o` at the end of a note keeps the field), a field the host replaces or DISPOSES is released (`isLive` asks the zone state), and `:q` scrubs the buffer's placeholder out before handing the field back. Users come from `0.7.1`, so this is their first build with any of it |
| `v1.0.0` | `f9909c1` | `jsbarevi-1.0.0.zip` — 323,644 B, sha256 `245c9306…50799b8` | **⏳ uploaded 2026-12-21, fire-and-forget (no watcher).** The release gate passed all steps, including the EXTRACTED zip in Chrome. `0.9.0+5b1252e` was the last build verified live by `npm run store:version`; check on demand if the live identity matters | Engine 1.0.0 and extension 1.0.0: one shared Rust crate (`vim-core` + wasm wrapper), replace-mode decisions (busybox-style Enter, wrapping, hostCaretMoved, visual-origin restore), regex trimmed to `std + unicode-case + unicode-perl` (wasm 949 KB -> 476 KB, zip 580 KB -> 324 KB), Devin Desktop payload on the shared wasm engine |

**Fire and forget (2026-12-21).** A Store upload is not watched: whether review passes or not,
there is nothing to act on, so no polling job or release record is owed. Check the Store only
when a question needs the answer: `npm run store:version` reads the published CRX (not the
dashboard, not the upload confirmation) and prints the version the Store is actually serving.
A release row is flipped to LIVE by hand from such a reading, so the table still only ever says
LIVE because a person read the CRX identity.

**The status column is not decoration.** A release that turns out to be broken gets its row
marked *in the same commit that fixes it* — that is the record a user, a future session or a
support thread needs, and `0.6.1` is the cautionary case: the fixes landed one commit at a
time, every one of them describing its own bug, and **none of them said "the published build
is broken"**. The table stayed reassuring while the Store served a bad version.

`v0.7.0` jumps from the published `0.6.1` over the whole 0.6.2–0.6.25 line, because none of
those were uploaded — the tag message lists what a user actually sees. HEAD is one docs
commit ahead of the tag, as after `v0.6.1`: a local build now stamps its own commit, which is
expected.

A GitHub Release would add a second downloadable copy of a build artifact — exactly the
thing `dist/` is kept out of git to avoid, and the near-miss on 2026-11-23 was a carried
zip two releases old. Revisit only if someone needs a stable download link without the
Store, or if a signed archive/SBOM becomes worth attaching.

**Only a Store upload gets a `v<version>` tag** (decided 2026-11-30, Edward). The `v*`
namespace means exactly one thing: *this zip was published*. Development checkpoints do not
get tags — the work is already named by the commit subject, which is all a tag message would
repeat, and a namespace with both kinds in it stops answering "what is the published
version?".

Before that rule the repo carried ten checkpoint tags from 2026-11-24. They were deleted on
2026-11-30 (**labels only — every commit is still here**). Recreate any of them with
`git tag -a <tag> <commit>` if it is ever needed again:

| tag | commit | tag | commit |
|---|---|---|---|
| `v0.6.9` | `5bcb343` | `v0.6.16` | `8fc57cb` |
| `v0.6.12` | `e2c9062` | `v0.6.17` | `4f5d9df` |
| `v0.6.13` | `826c7fe` | `v0.6.19` | `d689cc0` |
| `v0.6.14` | `4f1a3f0` | `v0.6.20` | `29f34f1` |
| `v0.6.15` | `d7f6dfb` | `v0.6.21` | `52dcfc2` |

**In an Electron host (OpenCode Desktop, VS Code-family).** Copy `dist/` into the
host's unpacked-extension directory (for OpenCode,
`~/.local/share/opencode-desktop-extensions/jbarevi/`) and restart. A host patch is what
makes an app's `oc://` window receive content scripts at all: Electron rejects custom
schemes in content-script match patterns, so such hosts inject the extension's content
scripts into the page world themselves. Two consequences specific to that world: settings
fall back to `localStorage` (`chrome.storage` is not there), and `:e` needs a
`pyTextFilter` that allows the `oc://` origin.

## Test traps that cost real time

- **Branded Chrome ignores `--load-extension` and `--disable-extensions-except`**
  (137+). The extension test therefore requires **Chrome for Testing**
  (`test/lib/cdp.mjs` finds the newest one under `~/.cache/puppeteer/`; `CHROME=`
  overrides). A human can still load unpacked from `chrome://extensions`.
- **Chrome's own component extensions use `background.js` too** (Gemini in Chrome,
  Contextual Tasks). Identify the extension under test by the name its worker
  reports — matching on `/background.js$/` tested somebody else's extension and
  produced two confidently wrong assertions.
- **Screenshots are generated from the engine, not mocked.** `npm run store:shots`
  loads `dist/` in Chrome for Testing, drives real keys on `store/demo.html`, and
  fails if an image is not 1280×800.

## Known limitations, stated rather than hidden

| Limitation | Why |
|---|---|
| A yanked mention is put back as its text, not as a chip | one buffer character cannot describe an element; the host's own chip is restored only by `u` (markup snapshot) |
| Framework editors that `preventDefault` on `beforeinput` (CKEditor, ProseMirror) may refuse an edit | reported through the status line as "this editor refused the edit"; Input Vim bridges into the editor's JS API, we do not (scope) |
| Ctrl-W / Ctrl-R are consumed while a field is focused | insert mode consumes both — they are vi's `C-w` / `C-r`, and a field that swallowed neither would be a field where vi half-works. Esc or a click outside gives the browser back. **In plain Chrome the browser wins Ctrl-W anyway** (it closes the tab before a page can answer), so insert-mode `C-w` / `C-u` only earn their keep in a PWA window, an Electron app, or a host that dispatches its own keymap (an OpenCode composer). In NORMAL mode `C-w` is vim's window prefix, which this editor does not implement, so it falls through to the host rather than being swallowed into a no-op. no option changes any of it: insert-mode `C-w`/`C-u` follow one fixed rule set, and the column-1 line join is refused on purpose (`docs/ENGINE.md`) |
| Esc never blurs the field | vi's rule; Tab leaves |
| `:e` needs a local server | by design — it is the "hand this to a real editor" escape hatch, not a remote service |
| `"+p` is empty where `execCommand("paste")` is refused | the extension holds `clipboardRead`, so Chrome is fine; a PAGE world (Lark's custom scheme, an Electron `oc://` window) has no extension permission, so `"+p` falls back to what a `paste` event taught the cache. The status line says "system clipboard unavailable in this host" rather than pretending the clipboard is empty |
| A page that stops `focusin` in capture on `document` ahead of us | discovery rides that one event; there is no per-field fallback, so such a page would never attach |


## Version numbers are per artifact (2026-12-12)

Three numbers, three owners — see `docs/DECISIONS.md` (2026-12-12).

| number | bump it for | command |
|---|---|---|
| engine (`package.json` `version`) | `src/engine/` changes | `npm run bump:engine -- patch` |
| extension harness (`harnesses.extension`) | input box, textarea, no-model contenteditable. **The Chrome Web Store version** | `npm run bump:extension -- patch` |
| lark harness (`harnesses.lark`) | the Lark driver/payload | `npm run bump:lark -- patch` |

A Lark change never moves the store version. `:version` prints the harness, its number, the build and
the engine.
