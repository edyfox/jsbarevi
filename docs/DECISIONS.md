# DECISIONS — the frozen surface

Status: **frozen 2026-11-12.** Additions must displace something; the point of
freezing is that the engine gets written instead of the spec growing.

## The rule that decides everything

**Cost decides, not personal taste.** A feature that a reference implementation
does simply is cheap enough to carry, even if nobody uses it daily. The original
cut list was about keeping the implementation small, never about preference.

A command may only be excluded for one of three reasons:

1. **No ex mode** — `Q`, `\`. (`:` stays: it is one-shot, and the escape hatch
   rides it.)
2. **No referent in a single text field** — screen geometry and file lifecycle
   belong to the host: `Z`, `^L`, `^R`, `^Z`, `^W`, `^T`, `^]`.
3. **Needs an external process** — `!` (shell), `K` (keyword program).

## The surface: 88 vi-mode commands

| Family | Commands |
|---|---|
| Motions, characters/lines | `h l j k <BS> <space> + - _ 0 $ ^ \|` |
| Motions, screen lines | `gj gk g0 g$ g^` — see the note below |
| Motions, words | `w b e W B E` |
| Motions, paragraphs/sentences | `{ } ( )` |
| Jumps and search | `f F t T ; , % / ? n N * # G gg` |
| Increment/decrement | `^A` `^X` — with counts, and `.` repeats |
| Turn off in one field | `:q` — hand the field back to the browser until it is refocused (see README) |
| Marks | `m ' `` ` `` |
| Viewport | `H M L z ^B ^D ^E ^F ^U ^Y ^G` |
| Insert entry | `i a I A o O R` |
| Delete/change/yank | `d c y x X s S D C Y r` |
| Put | `p P` |
| Repeat/undo | `.` `u` `U` |
| Join/case/indent | `J ~ < >` |
| Visual | `v` `V` (no block visual) |
| Registers | `"` `_` `+` `*` (and `"a`-`"z`, `"A`-`"Z`) |
| Ex mode | `:` |

Explicitly **out**: `[ ]` (C sections — no referent), `^V` (block visual),
`@`/`q` (macros — a replay loop plus register recording, and it would have to own
insert mode to replay typing), `"0`-`"9` and `"-` (see below), `.` (the
last-inserted-text register), `!` `=` `&` `K` `` `^A ``-style nvi extras with no
counterpart (the `=` *command* that prints a line number, not the `=` register),
`Q` `\` (ex mode).

### Registers: the set, and the set we refused

The reason to have registers at all is the system clipboard: without `"+` there is no
way to get text out of a browser field into the rest of the machine, and making the
clipboard the *default* would put every `x` and every word of a `cw` on the system
clipboard. So the unnamed register stays in-engine, and `"+` is the explicit door.

| In | Why |
|---|---|
| `""` | what `p` reads; every yank and delete writes it |
| `"a`-`"z` | one character, one store — a line of code each |
| `"A`-`"Z` | the append form. Not useful, but leaving it out is a **silent wrong**: `"Ayy` would quietly create a second register named `A` rather than appending. One rule covers it (linewise if either side is) |
| `"_` | the black hole. Writes go nowhere, including to `""` — that is the whole point |
| `"+` `"*` | the system clipboard. One clipboard, two spellings: `*` is vim's X11 primary selection, which a browser does not have, so aliasing is the only honest option |
| `<C-r>{register}` | insert-mode insertion. Vim's fastest route from the clipboard into a field, and the one case where a Ctrl key is fatal to leave unconsumed: browser Ctrl-R reloads the page. The engine decides the text; the adapter inserts it, because insert mode belongs to the host |

| Out | Why not |
|---|---|
| `"0`, `"1`-`"9`, `"-` | Not one rule but three that interact: they rotate on a linewise or multi-line delete, hold *small* deletes back in `"-` instead, and rotate anyway when that small delete was given a named register (`"adw` fills `"a` and leaves `"-` alone, while `dd` fills `"1` and leaves `"-`). Measured against vim 9.2 and written into `docs/ENGINE.md`; the rotation exists so you can walk back through a session's deletes, which is not what this editor is for, and the small/big split needs a per-operation classification nothing else in the engine has |
| `.` (last insert) | A whole second recording surface for one case: "repeat the text I typed, not the command". `.` already replays the *command* by diffing a snapshot (`docs/DECISIONS.md` above), and this register would not improve that — it would only add a second, subtly different answer |
| `q`/`@` (macros) | A replay loop, plus key recording that has to capture insert-mode typing — which belongs to the host, so the recording would be a reconstruction, not a recording. Every failure in this area is a silently wrong buffer |
| `"=` (expression) | It needs `eval`. In the hosts that matter — a page world like Lark's, an Electron `oc://` page — the **page's CSP refuses it**, so the feature would work in Chrome and fail silently in the others. The same code in every host, or it is not in. (Measured, not assumed: the failure appears in the field's own status line.) |

Scope rule this follows: a register goes in when it is one rule; it stays out when it is
a state machine (numbered), a second recording surface (`.`), a replay engine (`@`), or a
capability the host may refuse (`=`).

### Where we are approximate, and say so

Nothing in the register or motion surface is knowingly approximate any more: the three
divergences found on 2026-11-14 (`U`'s cursor column, `C-e`/`C-y` and the cursor, and `d}`
at the end of the buffer) were measured and fixed — see "Divergences: closed" in
`docs/ENGINE.md`. The approximations that remain are the old, documented ones about `.`
replaying an insert by diffing a snapshot, and the viewport commands needing a host that
can report a viewport.

One motion rule was revised on 2026-12-21: **`h` and `l` never wrap, but `<BS>`, `<Space>`,
and the arrow keys do.** vim's default `'whichwrap'` is `b,s`, so `<BS>` at column 1 jumps
to the last character of the previous line and `<Space>` at the end of a line jumps forward.
Those two now wrap here too. The arrow keys are a product extension: they wrap across hard
line boundaries in normal/visual/operator forms to match host-native insert caret behavior
(which already wraps). `h` and `l` remain line-local as in vim. The rest of `<BS>` is vim's:
a caret-left that deletes nothing, in normal mode, in both visual modes, and as an operator's
motion (`d<BS>`, `c<BS>`). Cross-line operator/visual ranges use ordinary charwise semantics
(see the 2026-12-21 replace-mode decision section at the end of this file); `h`/`l` stop at
the boundary, arrows/BS wrap.

Four vi tokens from that family are **not bound yet**, and the table above no longer
claims them: `^H` is `<BS>`'s own character and is covered, but `^J` (CR), `^M` (CR),
`^N` (`j`) and `^P` (`k`) are declined to the host — `Ctrl-J`/`Ctrl-M` in a field mean
newline/send, and `Ctrl-N`/`Ctrl-P` are the browser's own suggestion keys in a composer.
Binding them is a decision about which host gestures we take, not a missing line.


### Notable inclusions, and why

- **Marks and registers** are in because busybox implements them in ~20 lines
  each (`mark[26]`, `char *reg[28]`), and the registers stay **in-engine** — the
  browser's clipboard is async and permission-gated, so `p` must not wait on it.
  The system clipboard is a host *capability* behind a cache rather than a register
  the engine owns; see "Registers" in `docs/ENGINE.md` for the set, the reason for
  each, and the ones that were measured and refused.
- **`. ` repeat, `U`, `R`** are in because both references have them. `.` is the
  highest-value single addition and the hardest: insert mode belongs to the host,
  so the typed text is captured by diffing snapshots, not by recording keys.
- **The case operators `gu` / `gU` / `g~`** (2026-11-15) are an exception with the gate
  held shut: three operators, ONE transform rule shared by the motion, text-object,
  doubled, count and visual forms, no new option, no new state, and an explicit refusal
  list for the neighbours (`gq`/`gw` formatting, `g?` rot13, `g<C-a>`/`g<C-x>` increment —
  none of them a case map, all of them new subsystems). They cost one branch in
  `_applyOperatorRange` because the operator machinery already resolved motions, text
  objects and counts for `d`/`c`/`y`; a second pipeline would have been the wrong shape.
  Three gaps are recorded in `docs/ENGINE.md` instead of fixed: `.` replay, `gUgU`, and a
  quote object reached from outside the quotes.
- **Visual `r`** (2026-11-15) is the cheapest kind of exception: busybox has no visual
  mode at all, so the mode is already beyond baseline, and replacing every selected
  character is the same range-shaped edit the other visual operators perform. No new state,
  ~15 lines, and it fixed two pre-existing bugs in the same rule (`r<CR>` inserting the
  text "CR", and `u` restoring a visual change to the selection head instead of the range
  start) — see `docs/ENGINE.md`.
- **Text objects** (`iw aw i" a( a{` …) are in even though *neither* reference has
  them: they are Vim lineage, already implemented, and `ciw` is most of what makes
  insert-mode editing usable.
- **Viewport commands** are in because one adapter capability unlocks ten of
  them. They are inert on a host that cannot report a viewport.
- **Insert-mode `C-w` / `C-u`** are in as an explicit, narrow exception to busybox
  parity (2026-11-15): busybox has neither, but the browser's own answers to those keys
  are close-tab and view-source, and the hand reaches for them without thinking. The
  exception is capped — no `'backspace'` option, no line join, and a written refusal list
  for the twelve neighbouring keys (see the section above).
- **`^G`** is in by the rule, against Edward's own preference, reporting
  `[Modified] line N of M · col C · K chars`.

### Screen-line motions, and why they are not scope creep

`gj gk g0 g$` were added on 2026-11-13, after the freeze, and the displacement
argument is the host's own behaviour: a browser caret moves by **screen** line
(`<Up>`, `<Down>`, `Home`, `End` all wrap-aware in insert mode), and vim's arrows
are screen-line motions too when `'wrap'` is set. Without them, normal mode could
not be consistent with insert mode in the same field — the caret would jump to a
different place depending on which mode you were in. They are gated on a `metrics`
capability and degrade to `j k 0 $` without it, which is the same shape as the
viewport commands.

What they displace: `gm`, `gM`, `g'`, `gE`, `g_` are **not** added. One family — row
start, row end, one row up, one row down, first non-blank — is what a text field
actually needs. (`g^` joined them on 2026-11-13, because with `'wrap'` off it is the
only way to reach the first non-blank of the *visible* window, which is a real place in a
horizontally scrolling field.)

## Insert-mode `C-w` / `C-u`: beyond baseline, no option, one corner broken on purpose

Added 2026-11-15, after the freeze, for two reasons that are not taste:

1. **In a browser field the browser's own answer to both keys is destructive** —
   Ctrl-W closes the tab, Ctrl-U is view-source — so an editor that leaves them alone is
   an editor you lose work in.
2. **Frequency beats baseline parity.** Measured (`oracle/cases/insert-backspace-refs.json`):
   **busybox does not implement either command at all** — it inserts the raw control byte
   into the buffer, which is worse than doing nothing — while **nvi** implements both with
   classic vi semantics (it deletes only what the insert typed, and never joins a line).
   So this is a **beyond-baseline, Vim-lineage** command like text objects and marks.

### The scope rule, stated once (Edward, 2026-11-15)

**Evidence first, personal taste second.** Two separate questions, and mixing them is how
a good command gets refused for the wrong reason:

**A. Which features to accept** — an evidence question, decided before any code:

| Evidence that COUNTS | Evidence that does NOT |
|---|---|
| a reference implements it, and we measured what it does in the corners | "I would use it" / "I would never use it" — anybody's, including the maintainer's |
| the cost, measured: seams touched, lines, cases | "it looks like a few lines" (it was 7× that for the case operators) |
| it reuses a primitive we already have (one rule, no new state) | "vim has it" on its own — vim has ~600 commands |
| an independent emulator's behaviour as calibration (VsVim *fails* the pre-existing-word case; it *has* the operator forms) | popularity guesses, blog posts |
| observed demand: a bug report, a workflow that cannot be expressed otherwise, a host that needs it | "it would be nice to be complete" |

**B. How an accepted feature behaves** — a fidelity question, and here taste genuinely has
no vote: muscle memory wins, because an operation done without thinking must land where the
hand expects. Corners are then kept only when they fall out of the same primitive, and
documented when they do not.

The two are independent: a feature nobody here uses can be accepted if the evidence for it
is good (that is how `gUgU`/`gugu`/`g~g~` came in — vim's own long spellings, 7 lines, the
same primitive), and a feature everybody likes can be refused if the measured cost is a
subsystem (that is `gq`/`gw`).

**Every refusal is recorded with its MEASURED cost, so it can be overturned with data**
rather than re-argued from taste:

| Refused (or accepted) | Measured cost of the version we would accept | What would change our mind |
|---|---|---|
| `gq` / `gw` (format) | a text-width model, a paragraph reflow, `'textwidth'`, and an interaction with every insertion point | demand for formatting *inside a chat field*, which is unlikely but is evidence, not taste |
| `g<C-a>` / `g<C-x>` (increment) | a sequenced-pattern engine (find the *next* number, then the one after it) — new state | a report from a host that needs it |
| `g?` (rot13) | **11 lines** on the case primitive we already have | **it is IN** (2026-11-15). It was refused on taste first — the maintainer's own words: "I would reject rot13 hard" — and admitted anyway because the measured cost was 11 lines and the reference implements it. The taste objection is kept here on purpose: it is the clearest case of the rule overriding its author |
| the twelve insert-mode neighbours (`C-o`, `C-n`, …) | see the table above; `C-o` is the expensive one (a temporary mode switch with the caret in two owners' hands) | any of them, with a use case — the cost is already written down |

Scope is capped on purpose, following that rule (2026-11-15): *implement it, do not chase completeness
— most people use a few happy paths, and the corners are not worth their code.* The
concrete consequences, all recorded in `docs/ENGINE.md`:

- **No `'backspace'` option.** The first draft had one — vim's flag string `indent,eol,start`,
  plus its obsolete numeric form — because that is how vim expresses this. Removed. An
  option does not add a case to the test matrix, it **multiplies** it; three flags over two
  commands over the caret and replace-mode variants is a matrix nobody keeps running, and
  the third option in a codebase is where the suite stops being convincing. The behaviour
  is fixed instead: typed text, the word before the insert start, and (since 2026-12-21)
  the line break at column 1 are deletable.
- **The line join at column 1 is now implemented (revised 2026-12-21).** vim deletes the
  break and joins the lines there; the engine now matches vim, because native insert
  Backspace already joins lines in the browser and the old refusal made C-w/C-u inconsistent
  with the host caret. `C-w`/`C-u` at column 1 delete the line break only; see the 2026-12-21
  decision section at the end of this file.
- **What survives is the happy path plus the walls that make it safe**: the insert start is
  a wall once text is typed (so a second C-w cannot reach into the document), the word
  before the insert start goes when nothing is typed (the case that makes the key useful,
  and the one nvi refuses), and whitespace travels with the word.

The one piece that looks like a corner but stays is **replace mode**: there the deletion
has to UN-type, restoring what the typed characters displaced, because a plain deletion
would leave the snapshot reconstruction re-inserting text the user deleted. It is ~10 lines
and shares its rule with the write path (`_replaceConsumed`), so it is not a second surface.

### One insert-mode command invited the other twelve, all refused

Adding `C-w`/`C-u` is how an insert-mode keymap starts. These are the neighbours a user
will ask for next, and each is refused for a reason that does not change when it is asked
again — busybox has none of them, so every one of them is a beyond-baseline addition that
has to earn its code:

| Refused | What vim does | Why not |
|---|---|---|
| `<C-o>` | run ONE normal-mode command, then return to insert | the biggest one, and the one people miss most. It is a temporary mode switch whose whole value is that the host's caret survives it — a state machine across two owners of the caret, for a command that normal mode already does one keystroke later |
| `<C-a>` | insert the text inserted last time | a second recording surface (the same reason `.`-as-a-register and `"0`-`"9` were refused), and `C-a` is already increment in normal mode |
| `<C-n>` / `<C-p>` | keyword completion | a completion engine: candidate sources, a menu, host-specific behaviour. Not a field editor's job |
| `<C-x>` submodes | completion, again | same |
| `<C-t>` / `<C-d>` | indent / dedent the current line | this engine never inserts an automatic indent, so there is no indent state to adjust; `>>`/`<<` in normal mode do it |
| `<C-e>` / `<C-y>` | copy the character below / above | needs a column model across lines plus wrap interaction — and both keys already mean scroll-lines in normal mode |
| `<C-v>` | insert the next key literally | the host already inserts what the host inserts; a literal-next mode would mean capturing keys we deliberately do not own |
| `<C-k>` | digraph | an input-method feature, and the OS/IME already owns it |

The rule that produces that table is the one above it: **busybox parity is the closed goal;
anything past it is a deliberate exception, and an exception needs a reason that survives
being written down.** One insert-mode command was worth an exception. Twelve are not.

## The `:` line: busybox parity## The `:` line: busybox parity

18 commands: `delete` `edit` `file` `features` `list` `quit` `next` `prev`
`read` `rewind` `set` `version` `write` `yank` `s` `x` `=` `!`, plus addresses
and ranges (numbers, `.`, `$`, `%`, `/pat/`, `?pat?`, `'x` marks, `,` `;`), a
count, and a `!` force suffix. **Prefix matching**, as busybox does (`:d`, `:e`,
`:w`, `:q`, `:se`).

Disposition in a browser field:

| Group | Commands |
|---|---|
| Implement | `s` `delete` `yank` `=` `list` `set` `version` `features` |
| Repoint at the external editor session | `e` `w` `wq` `q` `q!` `x` |
| Repoint at the same status line as `^G` | `file` |
| Refuse with a message (no referent) | `read` `next` `prev` `rewind` |
| Refuse (no shell — and it is the RCE we designed against) | `!` |

## `:set`

`autoindent` · `expandtab` · `err_method` (users see it as `flash`) ·
`ignorecase` · `showmatch`, each with a `no` prefix, plus numeric
`tabstop`/`ts`. This replaces a bespoke settings UI **and** persists.

## Escape hatch

`:e` launches a real editor on the buffer; `scratch-buffer.js` (fake vim inside
fake vim) is deleted. `:wq`/`:x` commit, `:q!`/`:cq` discard — free, because the
editor is real vim on a real temp file. Return path is **compare-and-swap**: if
the field changed while the editor was open, do not clobber it.

Transport is per host (decided 2026-11-12): native messaging on Chrome, a
main-process channel on OpenCode, WebSocket on Devin's sessions window, the
clipboard as a first-class path elsewhere, with the TextEditAid-compatible HTTP
protocol as an optional backend. A page-world payload cannot be handed a secret,
so `X-Edit-Token` only applies where a real extension origin exists; otherwise the
transport itself is the boundary.

Editor launch: `vim -N -u NONE -i NONE -n --cmd 'set nomodeline'` — `-N` is
mandatory (`-u NONE` alone is *compatible* mode), and `nomodeline` closes the
"opening the file is already execution" vector. Cursor opens via
`+call cursor(l,c)` (not `+l:c`, which is not vim syntax) and returns via a
`VimLeavePre` sidecar.

## One engine per document (a duplicate delivery stands down)

Decided 2026-11-16, after the "`-- INSERT --` but every key is a normal-mode command"
report. The packaged bundle can arrive in **one JS scope twice**, and a second copy is
not harmless: two `active` maps, two key dispatchers, two badges on the same field. Only
the first-registered dispatcher sees a key (it calls `stopImmediatePropagation`), while
the badge on screen can belong to another copy — so the mode you read and the mode the
keystrokes obey are different programs.

The concrete host is OpenCode desktop. Its loader cannot use content scripts for its own
`oc://` window (Electron rejects a custom scheme in a match pattern), so it concatenates
the content scripts of **every** directory under `opencode-desktop-extensions/` into one
page-world bundle. A retired copy of this extension kept next to the live one — which is
what `npm run ship` used to do — therefore ran a second engine on the composer.

Two rules, in this order:

1. **Packaging must not create duplicates.** `npm run ship` retires the previous copy
   under `~/.local/state/jsbarevi/ships/`, never beside the live directory, moves any
   stray `jbarevi*` directory out of the loader's root, and then asserts that exactly one
   loadable directory is left.
2. **A duplicate that arrives anyway must not become a second editor.** The packager
   wraps the bundle in a one-shot guard (`globalThis.jsbareviContentLoaded`): the first
   copy owns the document, every later copy logs one warning and stands down. It lives in
   `tools/build-extension.mjs` rather than `extension/src/content.js` because it is a
   property of the artifact — the content script, the `oc://` injection and the Lark
   payload all pass through that packager — and an ESM module cannot bail out of its own
   body.

First copy wins, deliberately: a duplicate is a configuration error, and picking the
winner by version would need a copy that already failed to install itself to be able to
uninstall. `test/duplicate-injection.mjs` (`npm run test:dup`) pins the behaviour: one
badge, one active root, and `Esc i <text>` still types after the field loses and regains
focus. Pointing it at a pre-guard build (`JSBAREVI_DIST=…`) goes red, which is how the
test was shown to be able to fail.

Also fixed at the same time: the guard's scope test. `escape-blocker.js` was already
idempotent (`HTMLElement.prototype.blur.__jsbareviBlocked`); `content.js` was not.

## Mode survives a focus loss

Decided 2026-11-16. vi has no "unfocused" mode, so what a field should be doing while it
is not focused has to be a decision, not a side effect. The decision: **the field comes
back the way it was left.**

Blur still leaves the engine in NORMAL, and still takes vim's step to the left (a blur is
often the only Escape we ever see, and stopping the cursor at the insertion point draws the
block on the character *after* the beam). What is new is that the adapters remember
`INSERT` and the focus handler restores it — otherwise the first keystroke aimed at the
text (`a`, `x`, a letter) is quietly a command, which is the "I cannot type" report's
quieter sibling.

Not restored, and why:

| Mode at blur | Comes back as | Why |
|---|---|---|
| `NORMAL` | `NORMAL` | nothing to do |
| `INSERT` | `INSERT` | the rule |
| `REPLACE` (`R`) | `NORMAL` | `R` rebuilds the buffer from the snapshot taken when the key was pressed; a blur is time the host can use to change the text under it. Coming back in plain `INSERT` would silently turn `R` into `i`. |
| `VISUAL` | `NORMAL` | the selection the user made is gone; visual mode without a selection lies about what the next operator acts on |

**An explicit Escape wins over the restore.** Both adapters clear the memory in
`handleEscape`, so the swallowed-Escape shape (a host key driver eats the keydown, blurs
the field, and the content script's focus guard reclaims it) still comes back in NORMAL —
that is what the user asked for by pressing Escape. The restore is also a *fresh* insert
session (`insertEntry = null`), exactly like `startMode: "insert"` at attach time, so
insert-mode `C-w` treats the cursor as the wall instead of reaching into text typed before
the blur.

The rule lives in one file, `src/adapters/focus-mode.js`, because both adapters need it and
the first divergence would be a mode only one host restores. Pinned by `e2e-cdp` (textarea:
restore, badge, next keystroke is text, Escape wins, NORMAL stays NORMAL, `R` → NORMAL) and
`contenteditable-e2e` (rich composer: same, plus the blur's step to the left).

**The caret must not drift across repeated leaves (2026-12-12, 0.8.9).** Reported as "switch away
and back twice and the caret moves one character left — once, and never again". Reproduced in the
harness with two tabs and a real `Page.bringToFront`: cycle 1 returns at 16, cycle 2 at 15, cycle
3+ stay at 15. Cause: the blur steps the engine one left (vim's rule), and the return restored it
with `setCursorFromHost()`, which **clamps to a CHARACTER** — so an insertion point at the END of
the text (offset == length, the buffer's newline) came back one short. The engine then sat one
behind the document, and the NEXT leave remembered that value and moved the visible caret. The
restore now goes through `setText()` in INSERT (it knows an insertion point may sit after the last
character), synchronously, with the DOM placement retried while the field is not yet the active
element. Pinned by three leaves at the end of the text, and the typing that follows.

**The TITLE BAR: the document loses focus and the window keeps it (2026-12-12, 0.8.7).** Fourth
round, and the reporter's gesture was named exactly: he clicked a window's **title bar**, so the
window stayed focused while the document did not — which is the one shape with **no `window.blur`,
no pointer event on the page and no Tab**. All three signals were silent, so the leave still read
as a swallowed Escape. Measured with two tabs and a real `Page.bringToFront`: the focused element
receives `blur` with `document.hasFocus()` **already false**, so the signal is readable at blur
time (`_blurMoment.documentLeft`, re-read at 0 and 30 ms because the document can still be focused
while the element blurs). It is now the fourth deliberate-leave signal, and the focus guard exempts
it too (`focusout … (document, leaving)`) — without that, a title-bar click would have had the
guard pull the focus back out of the browser chrome.
Not covered by the harness: the guard's own branch, because a background tab keeps the field as
`document.activeElement` and the guard returns before reaching it. That one is verified by the
report itself, not by a test.

**TAB, and the caret, on a deliberate return (2026-12-12, 0.8.6).** The third round: the trace
from the reporter's window said `blur-return {"mode":"INSERT","pointerAge":null,
"windowBlurAge":59001,"deliberate":false}` — INSERT was there to restore, but `pointerAge: null`
means **no pointer press had ever happened in that document**: the leave came from the keyboard,
and the content script's own trace already said `(Tab, leaving)`. Tab is now a deliberate-leave
signal everywhere (the guard had it; the adapters did not), and the moment carries the **cursor**
too: Chromium parks the caret at offset 0 on the way back in, and adopting it moved the insertion
point to the start of the text on every return. "The way it was left" is the mode AND the
position — the same rule the 2026-12-01 CARET fix established for the focus guard, applied to the
deliberate-return path.

**The GUARD was the one forcing NORMAL (2026-12-12, 0.8.5).** Two adapter-level fixes did
nothing in the field, and the trace from the reporter's own window said why: `blur-return
{"mode":"NORMAL"}` — the engine was *already* NORMAL when it blurred. The content script's
focus guard treats "a focus loss with no pointer press and no Tab" as a swallowed Escape
(correct, that is the Input Vim rule) and it did so for a leave by leaving the window too:
it called `handle.escape()` (NORMAL, and it clears the remembered mode) and then stole the
focus back. The adapter never got a chance. The guard now has a third exemption next to
pointer and Tab — a recent `window` blur — and says `focusout … (window, leaving)` in the
trace. Lesson: the same question ("did the user leave, or was the focus taken?") is asked at
two layers, and the guard answers first.

**Leaving the WINDOW counts as leaving (2026-12-11).** The test for "the user left
deliberately" was a pointer press outside the field alone, and a leave by clicking another app
or another window has no pointer event on the page at all: measured in the OpenCode composer,
left in INSERT, it came back in NORMAL ("shouldn't it remain what it was?"). A window `blur`
now counts, tracked as a timestamp in the adapters and decided by one shared function
(`deliberateLeave()` in `src/adapters/focus-mode.js`). Not `document.hasFocus()`: a background
tab reports `false` for its whole life, which would turn every programmatic blur in an
unfocused tab into a deliberate leave and would quietly falsify the key-driven-blur tests.
An explicit Escape still wins, because `handleEscape` clears the memory.

**The CARET comes back too (2026-12-01).** "The way it was left" is the mode *and* the
cursor. When focus returns after a key-driven focus loss, Chromium picks the caret itself —
and a framework composer that re-renders while blurred has no selection left for the browser
to restore, so the caret lands at **offset 0**. The adapter adopted that as the user's own
caret, which made Escape behave like `0` rather than like doing nothing: `h` could not move
off column 0 and `x` deleted the first character of the prompt (OpenCode's web composer,
reported from the field). The guard now tells the adapter it is handing the field back
(`reclaimFocus`), which ignores the echo of the browser's own caret write and re-projects the
engine's. Pinned by `test/extension-e2e.mjs` → "the reclaim leaves the caret where the user
left it", on a fixture that re-renders on the way out; that check fails without the fix
(verified: 64 passed / 1 failed with the call removed).

## Shift-modified caret keys belong to the host

Decided 2026-11-23 (documenting behaviour that has shipped since the mouse work — and
measured first, because two of the six keys turned out to be defective rather than
deliberate).

**The rule.** `tokenFor` returns `null` for any caret key carrying `shiftKey`
(`keys.js:38-41`), so `Shift+←/→/↑/↓`, `Shift+Home/End` and `Shift+PageUp/PageDown` belong
to the **browser** in every mode. Their unshifted forms are the engine's
(`h l gk gj g0 g$ C-b C-f`). A host-created selection is adopted as visual mode
(`enterVisualFromHost`), so a Shift-key in NORMAL **enters** VISUAL and in VISUAL
**extends** it.

**Why.** vi has no Shift-modified motions, so there is nothing here to be faithful to;
and in a browser field Shift+arrow IS the native select gesture. Intercepting it would
make selection feel foreign in exactly the way the mouse would — the same reason the
mouse belongs to the host.

**Measured** (Chromium 157, `test/e2e.html`, three-line buffer; the probe and its raw
output are in the session's scratchpad):

| keys | measured | against the engine's own motion |
|---|---|---|
| `Shift+End` in NORMAL | VISUAL, anchor 0, head 15, span = the line | **agrees** with `v` + `g$` |
| `Shift+End` in VISUAL | same span as `v` then `$` | agrees |
| `Shift+Home` past column 3 | anchored at the old caret, head 0 | agrees with `v` + `g0` |
| `Shift+PageDown` | the browser's viewport page | **differs**: `C-f` pages by rows (`vp.height − 2`) |
| `Shift+↓/↑` | the browser's visual row, and it can land on the line separator | **differs**: `j`/`k` are buffer lines |
| `Shift+←/→` repeated | **stalls at one character** | defect, below |

**Two limitations in NORMAL/VISUAL, deliberately out of scope.** Both were found by
measuring, and they share one root cause:

1. **`Shift+→` does not accumulate — FIXED 2026-11-23** by the projection below. It used
   to: after adopting a host selection the adapter `_commit()`ed, collapsing the native
   selection to the engine cursor (the head *character*), so a one-character extension
   rewound the caret to where it started and the next press extended one character again.
   Keys that move far in a single event (`Shift+End`, `Shift+PageDown`) looked correct and
   hid it. Charwise visual now holds the range between keystrokes, so the browser's own
   anchor survives and the extension accumulates.
2. **In VISUAL, the anchor is replaced.** `v` `ll` then `Shift+→` gives a one-character
   selection anchored at the head, discarding the original span.

**These are recorded, not scheduled.** Normal mode is close to where it should be, and it is
deliberately closed to new features (Edward, 2026-11-23): adding Shift-key handling there
would be scope creep against a mode that already works. They are written down for two
reasons — so nobody re-derives them as mysteries, and so the insert-mode work below does
not disturb them by accident. Mouse drag and Shift+click are unaffected: they carry their
own anchor/head.

**What we deliberately do not do:** map the Shift keys onto vi motions; treat
`Shift+PageDown` as `C-f`; add any Shift-key handling to NORMAL or VISUAL.

**Insert mode was the scope, and the rule it needed is the opposite of "stay native".**
Measured in `test/e2e.html` (Chromium 157) before the change: `Shift+→`, `Shift+End` and
`Ctrl-A` already flipped the field into VISUAL (the adoption rule applies in every mode),
but a mouse drag did NOT — it left a live native selection that nothing owned, with the
badge still saying INSERT. The incoherence was in *where* the adoption lived, not in a
decision. Fixing it made insert mode uniform: **every selection the user makes becomes
VISUAL** — drag, `Shift+…`, `Ctrl-A` — and a drag is adopted in the mouseup handler
instead of being skipped there.

**Coverage today:** one assertion — a single `Shift+→` entering visual
(`test/e2e-cdp.mjs:537`).

## Charwise visual owns the native selection; VISUAL LINE keeps its own paint

Decided 2026-11-23. The question was whether visual mode could *be* the browser's selection,
so the native menu and the native shortcuts work instead of being suppressed. It can — for
one of the two visual modes.

**The rule, and it is two rules, not a pile of cases:**

1. **In INSERT, any selection the user creates becomes VISUAL.** Drag, `Shift+…`, `Ctrl-A`.
   (vim agrees: `State & MODE_INSERT` + drag + `'mouse'` containing `v` → `MOUSE_MAY_VIS`.)
   `Ctrl-A` lands with the cursor on the **last** character, which is what `ggVG` would do.
2. **Charwise visual (`v`) delegates to the browser; VISUAL LINE (`V`) simulates.** Never a
   third path. The linewise look is a full-width bar, and a native selection cannot draw
   one (measured: its paint is the glyph extents only), so `V` keeps the overlay and a
   collapsed native selection and performs the keys itself.

**What that buys.** In `v`, the browser's own `Ctrl-C` / `Ctrl-X` / `Ctrl-V` / `Ctrl-A`
work on the selection — the extension stops intercepting them — and `Shift+arrow`,
`Shift+Home/End`, `Shift+PageUp/Down` extend and shrink it natively because the anchor the
browser extends from survives between keystrokes. That last point is what fixes a defect
this project had shipped: repeated `Shift+→` used to stall at one character, because the
adopted selection was collapsed to the caret after every key and the next press started
where the previous one had.

**What `V` does instead**, since it has no native selection to act on: the six `Shift+…`
keys become the engine's motions (`h l j k`, `g0 g$`, `C-b C-f`), `Ctrl-C` copies (it
already did), `Ctrl-X` copies then deletes, `Ctrl-V` pastes the system clipboard over the
selection, and `Ctrl-A` selects everything **staying linewise** (delegating would have
selected charwise natively and silently turned `V` into `v`). Paste semantics are measured
against vim 9.2: a linewise clipboard replaces the selected lines, a charwise one replaces
their contents and keeps the break.

**Two deliberate refusals in NORMAL**, because both used to fail silently: `Ctrl-V` /
`Ctrl-Q` answer `block visual: not implemented` (before, the key reached the browser and
pasted into the field *outside* the engine's undo), and `q` / `@` / `Q` answer
`macros: not implemented` (before, they landed on the generic `unmapped:` line, which read
like an accident). Both features are permanently out — see "Non-goals" — so saying so is
more honest than falling through.

**The `Insert` key** now runs the keyboard's own cycle: normal → insert → replace → insert.

### The mechanics that were not obvious

| fact | measured |
|---|---|
| one programmatic range write | exactly one `selectionchange`; an unchanged write emits **none**, so re-asserting is idempotent and cannot loop |
| `setBaseAndExtent` on a contenteditable | keeps base/focus reversed, so `o` and a leftward drag keep their direction; `getRangeAt(0)` stays ordered |
| `document.caretPositionFromPoint` in a `<textarea>` | returns the character offset directly — this is how shift+click and right-click find the clicked character once a range is projected (the browser's own gesture moves the *other* end) |
| Chrome finishes a drag | a task **after** `mouseup`, so the first deferred read can see a collapsed caret; the handler retries, bounded |
| a press inside the projected range | is a **drag-and-drop** candidate, and a drag there MOVED TEXT (observed: "al" relocated) — `dragstart` is now prevented in visual modes, which turns the gesture back into a selection adjustment |
| writing a caret into a blurred contenteditable | REFOCUSES it (the focus handler then restored INSERT); a blur drops the ranges instead |

**Hosts that take the range away.** A `selectionchange` that collapses a charwise visual
selection is treated as a host rewrite: the engine's range is re-asserted, bounded (3 in
500 ms), after which the field falls back to painting the selection itself — the behaviour
from before this change. A host edit that changes the text ends visual mode outright (the
anchor's referent is gone), which is the accepted cost of letting the browser perform
`Ctrl-X`/`Ctrl-V`.

**The collapse is ambiguous, and the TEXT decides.** A collapsed caret while a selection is
live means one of two things: the host took our range away (re-assert it) or the host
deleted the text in its own model and told us nothing (absorb it as a host edit). The
discriminator is a comparison against the host's own text, made **before** re-asserting —
otherwise the stale anchor is re-projected onto whatever slid up into the selection's place.
Google Keep is the host that forces this: `<delete>` over a selection fires **no
`beforeinput` and no `input` at all** (measured 2026-11-26), so the collapse is the only
signal there is; `x` and `s` were unaffected because they delete through the engine. Keep's
`Ctrl-X` has the same shape (`cut` and nothing else), which is why both are handled by the
same path.

Because a host may also re-render and leave the range where it was, a destructive key the
host keeps (`Delete` / `Backspace`) while a selection is live triggers a bounded read-back
(0 ms and 80 ms) — the same shape as the cut handler. It is gated on a **real** text change,
so a Backspace that deleted nothing cannot end the selection.

**Undoing one of those edits restores a LINE, not just characters.** Two facts decide it,
both measured on 2026-11-26:

- Chromium's editing pipeline normalizes a collapsed caret that sits in an **empty block**:
  `execCommand("insertText")` there writes into the FOLLOWING block, silently joining two
  lines (`alpha` + `beta gamma` → `alphabeta gamma`). The caret is placed correctly and still
  it happens. Giving the empty block the `<br>` Chrome's own convention expects makes the
  insert land where it was asked — which is what `insertTextAt` does before it edits. A
  placeholder `<br>` contributes no text, so the flat model does not move.
- Undo puts the cursor where the undone change **began**, not where the cursor sat when the
  host performed the edit. `recordHostEdit` therefore records the first offset the two texts
  disagree on, not the previous cursor.

**The document is the base, not our memory of it.** A host can reflow its own DOM between
our edits and say nothing — Google Keep drops a paragraph it has emptied, on its next render.
The adapter's cached text then describes a document that no longer exists, and a diff against
it lands the change at the wrong offset: undoing a host delete put the restored line **inside
the following line**, joining two lines (measured 2026-11-26, and only reproducible once the
fixture reflowed too). `_commitBody` therefore reads the host's current text as its base; the
cache is an optimization, never an authority.

Finally, an engine edit's own `input` event is not a host edit: `execCommand` fires it
synchronously, and letting it through adopted the caret the editing pipeline left behind —
which put the cursor at the end of a restored line. The write path re-reads the document and
compares it anyway, so the echo is suppressed for the duration of the write.

### The classic clipboard keys

`Shift+Delete` (cut), `Ctrl+Insert` (copy) and `Shift+Insert` (paste) are the older set, and
they are the reason the `Insert` key is handled **before** the named-key table in `keys.js`:
the modifier decides everything. Plain `Insert` is the engine's replace toggle; with Shift it
is the host's paste. Swallowing Shift+Insert was a real defect — it silently toggled replace
mode instead of pasting, because the key looked like a bare `Insert`.

They are the **same gesture** as `Ctrl-X/Ctrl-C/Ctrl-V`, so they are given the same token
(`keys.js`) and therefore the same behaviour in every mode: declined — and so native — in
insert and charwise visual, simulated by the engine in `V`. Normal mode is the one exception,
and deliberately so: there `Ctrl-V` is vim's block-visual and is refused, while `Shift+Insert`
must still paste, which is the terminal convention that predates it.

### The context menu

Suppressing it was the original reason any of this work happened: while the native
selection was collapsed, the menu's Copy copied nothing and its Paste bypassed the
engine's registers and undo, so `preventDefault()` was the honest thing to do. That reason
is gone. **The menu is not suppressed any more.** In charwise visual the native range IS
the selection, so the menu acts on exactly what is painted. VISUAL LINE keeps its
collapsed native selection for the bar's sake, so its `contextmenu` handler projects the
engine's range first (the one moment `V` needs a native one) and hides the overlay while
the menu is up. Whatever the menu then does is a host edit: it ends visual mode, returns to
the mode the selection was made in, and is recorded as one undoable step.

### Known deviations, recorded not chased

- A drag always **re-anchors at the press point**; vim keeps the anchor when the drag begins
  inside the selection. Getting vim's rule needs pointer hit-testing inside the gesture,
  and the browser's drag-and-drop competes for the same gesture.
- `V`'s `Ctrl-V` pastes **plain text** (the flat model has no markup) and reads the
  clipboard through the synchronous path, so a refusing host pastes stale text with a
  status line.
- In `V`, the simulated `Ctrl-X`/`Ctrl-V` are engine-undoable while the native ones in `v`
  are not.

## No ProseMirror transaction adapter (the DOM is the contract)

Decided 2026-11-16, when Cursor's Agent window came up. Input Vim carried a
ProseMirror-*transaction* adapter and bridged into the editor's `EditorView` by patching
`createNodeViews` in Cursor's (content-hashed) bundles. Porting that would have meant
re-inventing the engine's edit path for one host family, and re-anchoring a minified
bundle on every Cursor release.

Not ported, deliberately: **this engine edits the host's DOM and reads it back**, which is
what it already does in the IDE composer — and that is the same prompt-input component the
Agent surfaces use. One edit path, one set of invariants, no host-specific transaction
model. The cost of being wrong is bounded by design: when a host refuses an edit, the
contenteditable adapter reports `edit-refused` / `edit-mismatch` through
`globalThis.__jsbareviReport` (wired to the beacon), so "this host needs a transaction
adapter after all" arrives as a measurement, not as a mystery.

The bundle bridges Input Vim needed (Glass/Molten anchors) are therefore skipped whenever
the jsbarevi payload is the engine: the Agent window gets the same sibling-script seam the
workbench gets, and a Cursor update can no longer break the patch by renaming a hashed
asset.

## Host capability: browser-owned vs app-owned editing (2026-11-30)

Decided with Edward after Google Keep and Gmail behaved in opposite ways on the same code.

**The distinction is who owns the document, not what markup it uses.**

| | browser-owned (Gmail compose) | app-owned (Google Keep) |
|---|---|---|
| the truth | Chrome's editing pipeline | the app's model, which renders the DOM |
| our `execCommand` edit | *is* the document | is patched or re-rendered away |
| native Enter | normal | normal — because the MODEL made it |
| our paragraph | one block, done | padded with a second placeholder `<br>` ~150 ms later, with no event |
| `dd` on that block | one line | acts on the DOM's two lines, not our buffer's one |

Measured on 2026-11-30: `execCommand("insertParagraph")` leaves ONE placeholder and the host
pads it to two within ~150 ms; dispatching the matching `beforeinput`/`input` pair changes
nothing; a zero-width anchor inside the block does not prevent it; a **native** Enter never
grows a second one. The host is not correcting a mistake — it is re-rendering a document it
does not believe we edited.

**Decision: we support the browser-owned path — Gmail's happy path — and structural editing
in an app-owned document is out of scope.** Not because it is impossible, but because every
mechanism a content script has is either refused (synthetic keys are untrusted; Keep ignores
them or applies them in the wrong place) or overwritten on the host's next render, and a
half-applied structural edit is worse for the user than a refusal.

**Detection is behavioural, not a fingerprint.** `_noteStructureRewritten()` reuses the
post-write verification we already run: compare the document with the buffer, and "same
characters, different LINE COUNT" is the signature of a host that rewrote a structure it did
not create — whitespace normalization cannot produce it. Once seen, the field is text-only
for structural commands and `o`/`O` are refused in the field with a status line.

- Still works in an app-owned host: motions, insert typing, `x` / `dw` / `ciw` inside a
  block, undo/redo (including the restored markup), and `:` commands.
- Refused: `o`, `O`, and any command that would cross a block boundary.

Rejected alternatives, with the measurement that killed each:

- **Synthetic Enter keys.** Untrusted events; Keep refuses or applies them in the wrong place
  (2026-11-26, re-measured 2026-11-30).
- **Reconcile on a timer or a poll.** A renderer can always win the next frame. The loop never
  converges and the patch list grows — today's `<br>` trims and markup re-asserts are exactly
  that, and the host padded the block anyway.
- **A framework fingerprint** (React fibre, ProseMirror classes, …). Correlates with app
  ownership, but Gmail's compose is a React app whose editing surface is browser-owned — the
  fingerprint would scope out a host that works.

**Non-goal, stated once:** we are not going to model another app's document. If a host's
renderer owns the DOM, we take the text surface it allows and say so.

## Non-goals, permanently

- Vim script, plugins, autocommands, `:g`/`:v`, folds, tags, sessions.
- Block visual mode.
- Multi-cursor.
- Reimplementing the host's typing, IME, paste or undo.
- A settings popup (`:set` is the settings).

## A deletion has to be *told* to a host that keeps its own model

Decided 2026-11-24, from Lark (`editor-kit`, `innerdocbody`).

One ranged `execCommand("delete")` empties the span in the DOM — and fires
`input` with `inputType: "deleteContentBackward"`, `data: null`. Chromium does **not**
fire `beforeinput` for an edit made through `execCommand` at all, so the only thing the
host is told is *"backspace one character"*. A host with its own model applies exactly
that (one character gone there), then re-renders its copy back over the field later, with
no event to announce it. Measured end state in Lark: `C` on `test` left the composer
holding `cbtest`, with our caret pointing at content that no longer existed.

Two rules, and the second one generalises:

1. **Delete from the tail, one caret-width at a time** (bounded at 240 steps, then one
   ranged delete for very large spans). Every step is the single backward delete every
   editor models the way we do, so the two documents stay in step. `deleteRange` in
   `adapters/contenteditable-dom.js`.
2. **"The DOM changed" is not "the edit was applied."** Re-read the field shortly after
   the edit and adopt what the host really has, reporting `edit-reverted`. The immediate
   check cannot see a host that repaints later; without the second read the engine keeps a
   caret the document does not back, which is what "wedged" feels like to a person.

3. **"Is the deletion done?" is a content question, not a length question.** A host that
   swaps the last character for its empty-block placeholder (`<br>` + a zero-width space)
   changes the text without shortening it, so a length-based progress test calls a finished
   edit *refused* (0.6.2 shipped that; Lark answered "this editor refused the edit" and left
   `abcest`). And the check must not fire early either: accepting "only line breaks differ"
   stops `dd` before it deletes the line's own break, leaving a trailing newline in the
   buffer. The rule that satisfies both: compare for exact equality, let the span (not the
   text) decide when to stop, and accept the placeholder shape only once the span is spent.

4. **Prefer ONE edit over a burst — a host may coalesce.** Seven synchronous
   `deleteContentBackward` events land in the DOM and reach the host as *one* model update
   (measured in Lark: its model lost a single character while seven were deleted, and `est`
   came back). So a range change is issued as a single
   `execCommand("insertText", …)` over the real selection — a pure deletion is
   `insertText("")`, which the browser reports as one `input` with `inputType: "insertText"`
   and `data: ""`. `replaceRange` does that; `deleteRange`'s tail-wise loop stays as the
   fallback for a host that ignores the empty insert.

5. **The edit path is adaptive: fast by default, one-edit-per-tick for a host that has
   proved it needs it.** The DOM is made to *converge* on the engine's text (`_drain`), one
   `deleteBackwardAt` per tick, and a host is only put on that path after it has repainted a
   content change over us once (`_verifySoon`). Everything else keeps the synchronous fast
   path, so no ordinary host pays for a tick loop. The engine stays the authority on TEXT:
   a keystroke never writes the DOM directly, it moves the target.
6. **"Same text, different spelling" is not an edit.** A block join becomes a break, an
   emptied chip leaves a non-breaking space, Lark sprinkles zero-width spaces. A chip
   deletion that WORKED was reported "refused" because the leftover `\u00a0` made the text
   differ. `withoutBreaks` normalizes breaks, `\u00a0` and `\u200b`; a host that removed MORE
   than we asked (an unbreakable element went whole) is adopted with a message, never
   retried.
7. **Never project a real selection as the edit primitive without a guard.** Chrome reports
   `selectionchange` for it asynchronously, *after* the edit returns, and the adapter then
   reads its own edit range as a user selection and switches to visual — the edit silently
   never lands (`x` on a chip did nothing, `A` inserted at column 0). `_ignoreSelectionUntil`
   covers the write window.

8. **Zero-width placeholders are not characters.** Lark pads every line with U+200B caret
   anchors and empty blocks. Counting them as text put invisible content in the buffer, so
   every motion and every change command was off by the padding in front of it — `dd` left a
   character behind, `C` deleted a range that ended in padding, and a host that applies one
   edit per event spent its single edit on an invisible character. `blockText`, `countChars`
   and `domPosInBlock` now skip them in BOTH directions, so an offset means "visible
   character number N" and the padding is neither deleted nor counted.

9. **Some hosts are scoped, not fixed — and the scope is enforced in code.** `editor-kit`
   (Lark) accepts our per-tick deletes and then *re-inserts* what we removed: measured as a
   visible loop, 59 deletes in one second, 79 in the next. Chasing that is a fight with no
   winner, so `__jsbareviDestructiveEdits === false` (Lark's config) makes the adapter
   REFUSE any edit that deletes text: no DOM write, the buffer re-reads the host, one status
   line explains it, and `edit-blocked` is reported. Navigation, insert mode and `:q` are
   unaffected. A scoped seam that says why beats a seam that corrupts.

10. **The key pipeline works, and the host's model is still a step ahead of us.** Lark DOES
    act on a synthetic Backspace (`trusted:false, prevented:true, applied:true`), so
    `destructiveEdits: "keys"` deletes through its own pipeline — and `dd` and `C` on a short
    line really do land. But the host applies that edit to its model tens of milliseconds
    later: we converge the DOM to `""`, it still holds `t`, and it reclaims the character on
    the NEXT keystroke (`abc` → `tbc`, `x` leaves a duplicate: `Thiis`). Waiting 30 ms per
    step did not close it, because the model's own transaction is not observable. Editing
    that model reliably would mean intercepting its transactions — out of scope for a page
    world payload. **Lark therefore stays scoped (`destructiveEdits: false`); the key path
    stays in the code behind config, with this note, so the next attempt starts from here.**

Evidence: `state/ext-injection/beacons.log` 2026-11-24 15:37 (Lark, in-page trace), and the `model` /
`reverting` fixtures in `test/contenteditable-e2e.mjs` — the model fixture fails against
the old ranged delete (`tes` resurrects), which is the regression this guards.

## The deny list is a glob, anchored, and the entry decides what it matches (2026-12-11)

Asked for as "a wildcard-supported deny list — Vrome has one, Input Vim has one". Both do,
and they disagree on the mechanism: **Vrome compiles every entry in `disablesites` as a
regular expression** and tests it against the whole href, comma-separated; **Input Vim globs
`*` against the whole URL**, one per line, anchored at both ends. So "the same idea" is the
list, not the syntax, and the syntax had to be chosen.

**Decision: glob, anchoring both ends, and the shape of the entry decides its target.**

| entry | target |
|---|---|
| no `/` | the HOST (`hostname` and `host`, so a port is spellable) |
| any `/` | the URL (full href, and the href with its scheme stripped) |

Why this over Vrome's regex:

- A regex in a deny list is a footgun in the ordinary case. `example.com` as a regex matches
  `example.com.evil.test`, and the person who typed it has no way to know. Regex is also a
  thing most users cannot read back and check.
- Anchoring is what makes a bare host mean the host. `example.com` covers that site, not every
  host that mentions it.
- One list, two targets, no mode switch: `*.example.com` and `example.com/admin/*` sit next to
  each other and each does the obvious thing. The scheme is optional, because typing `https://`
  when you mean "the site" is noise — `example.com/admin/*` and `https://example.com/admin/*`
  are the same entry.
- `*` is the only wildcard. `?` stays literal: it is a legal URL character, so a wildcard
  meaning for it would corrupt every query string someone pastes in.

Rejected alternatives:

- **Unanchored or prefix matching.** `example.com/admin` would cover `/administrator`, and
  `google` would cover `google.com` — a deny entry that silently covers more than it says is
  the failure that costs trust. The cost of anchoring is that a URL entry must name its host;
  the popup answers that by telling you, per entry, whether it matches the page you are on.
- **Subdomain folding** (`example.com` covering `mail.example.com`). It reads as "one site" but
  behaves as a tree, so nobody can tell from the list what is excluded. Write
  `*.example.com`; note that a glob is not a DNS wildcard, so the apex needs its own entry.
- **Regex entries (`re:…`).** Cheap to add and we skipped it: it is a second syntax to test and
  document, and nothing has asked for it yet. If it ever is, it arrives with the same anchored
  contract, not as an escape from it.

**Migration is a read, not a rewrite.** `disabledHosts` (0.7.1) was a list of exact hostnames,
which are valid bare-host patterns here, so the content script reads both keys forever and the
popup folds the old one into `disabledSites` on its first write — writing the old key back
**empty**, because a legacy entry left in place would reappear after the user removed it.

**Scope is the frame's own URL.** A cross-origin iframe inside an excluded page is a different
document with its own `location` and keeps the editor. That is the same shape `disabledHosts`
always had, and the safe direction: the alternative (matching ancestor origins too) would let
one exclusion silently disable the editor inside an embedded editor on a *different* site.

Where it lives: `extension/src/sites.js` (the syntax and the matcher, no DOM), gated in
`extension/src/content.js` (`siteDisabled()`), edited in `extension/popup.js`. The popup is now
an esbuild entry point too — it shares this parser, and a second copy of the syntax is exactly
the drift this repo has paid for elsewhere. Asserted by `test/sites.mjs` (49 cases: anchoring,
both targets, literal metacharacters, the legacy key) and by the deny-list cases in
`test/extension-e2e.mjs` (a wildcard host, a non-matching entry, a URL entry that hits and one
that misses).

Note against "Non-goals, permanently → *a settings popup*": that non-goal is about the engine
(`:set` is the settings). A per-page deny list cannot be typed into a page you are not attached
to, so it has to be edited from the extension's own surface — the popup that already exists.

## The write path is a driver, so a host can stop being a guest (2026-12-11)

Provoked by the Lark seam being scoped to navigation + insert + `:q`: what makes Lark
"poor" is not the injection depth, it is **ownership**. `editor-kit` holds its own document
model, so every edit we make through the DOM is a guess that the model will accept it, and
its refusals arrive as silent repaints. Fixing that properly means applying edits through
*its* pipeline — which is a different write path, not a different engine.

**Decision: the write path of a contenteditable host is an object the host can supply.**

```js
attach(el, { driver: myDriver })   // default: domDriver = selection + execCommand
```

The interface is deliberately flat-offset only (`read`, `blocks`, `offsetAt`, `cursor`,
`place`, `project`, `snapRange`, `snapInsert`, `deleteRange`, `deleteBackwardAt`,
`backspaceViaKey`, `insertTextAt`, `insertWithBreaks`, `insertParagraphAt`,
`insertAtCursor`, `caretRect`, `rangeRects`, `capabilities`): every method takes and returns
offsets into `read(el)` and mutates in place, so a driver never has to hand back a DOM node
and the adapter never has to know how the edit happened.

**What stayed in the adapter, on purpose:** the diff against the document's CURRENT text, the
snapshot/markup restore, the `o`/`O` structural entry, the slow one-edit-per-tick drain, and
the whole verify-after-write policy (`edit-reverted`, `edit-refused`, `edit-blocked`,
`restore-reverted`). That code has taken months to get right on real hosts, it only ever asks
"is the text what we said", and a host-specific driver must not be able to weaken it.

**Two capabilities moved with it, and their meaning did not change.** `slowEdits` and
`destructiveEdits` (`false` = refuse deletions, `"keys"` = synthetic Backspace one per tick)
used to be page globals read from two places in the hot path. They are now
`driver.capabilities()`, read **per commit** rather than cached — that is what keeps the
beacon's "retune and reload the page, no re-patch" promise true. The payload still sets the
globals; the default driver still interprets them.

Boundary test that matters, not just "tests still pass": a driver that REFUSES an edit must
leave the host's text alone and produce an error status, never a silent DOM write-around.
Two of the new cases in `test/contenteditable-e2e.mjs` pin exactly that (`/driver`,
`/driver?refuse=1`), plus that the adapter actually calls the driver rather than the module
behind it.

Not covered, deliberately:

- **The textarea adapter.** No host has ever needed a different write path there; it is the
  browser's own editing pipeline end to end. A driver seam with one implementation and no
  divergence is ceremony.
- **When and where to attach.** Focus timing, gate selectors, injection seams and settings
  are DELIVERY, one layer up (`docs/LAYERS.md`). A pre-load harness that owns the composer
  instance at construction time belongs there, and it can still pass a driver.

Evidence for the split (measured 2026-12-11, `docs/LAYERS.md`): since 2026-11-25 the engine
took 1 commit (+13 lines, a Backspace bug) while the host bridge took 18 — the boundary the
refactor draws is the one the churn already follows.

## A click is not an edit, and a silent clear is the document's truth (2026-12-11, 0.8.1)

Found by Edward in the OpenCode composer and reproduced twice: **send a message, click outside
the window, click back, and the previous message reappears in the empty composer.** Bisected by
turning the extension off for the site — it does not happen then, so it was ours.

The mechanism, three steps, each of them ordinary:

1. **The host clears its composer without an event.** A framework emptying its own node fires
   no `input`, and nothing else we listen to says "the document just changed". Our buffer keeps
   the message; `_lastText` agrees; nothing is wrong yet.
2. **Leaving the field by leaving the WINDOW does not restore INSERT.** `_onBlur` feeds `Esc`
   (a blur is a blur), and `_returnMode` is only restored for a deliberate pointer press inside
   the page — an OS-level window blur is not one. So the field comes back in NORMAL, which is
   what the reporter's own inspector showed: `data-jsbarevi-mode="NORMAL"` on an empty composer.
3. **The click wrote the buffer back.** `_onMouseUp` ended in `this._commit()` — a real write
   path — and `_commitBody` diffs the buffer against the document and re-creates whatever is
   missing. On a click it is missing the entire message, so the message came back (and, with a
   remembered snapshot, with its markup).

Clicking out *inside the page* instead (a button, another field) sets `_returnMode`, restores
INSERT, and the INSERT branch of the same handler adopts the document — which is why the bug
looked intermittent and why "send fast enough" changed the odds: it only needs the field to be
in NORMAL when the click lands.

**Two rules, both asserted:**

1. **A click never writes.** `_onMouseUp` now adopts the document if the buffer disagrees, then
   re-projects the caret. Nothing in the handler changes text — dragging sets a selection,
   a plain click moves the cursor — so there was never an edit for it to apply.
2. **On entry, the document is the truth.** `_onFocus` adopts (`_adoptDocument()`), so the
   stale-buffer half is cleared even when the first event after the host's clear is focus rather
   than a click. It never writes, and it is a no-op whenever the two agree.

Captured in the live app before the fix (opencode.yuhaowen.com in Chrome, Store build
`0.7.1+db93e83`, composer in NORMAL, DOM cleared with no event, then a real click), from
`data-jsbarevi-trace`:

```
diff       {"snaps":1,"nextLen":42,"prevLen":0,"nextBlocks":1,"prevBlocks":1,"htmlLen":0}
diff-range {"from":0,"to":0,"del":0,"ins":"\"previous message that should not come b","prevLen":0,"nextLen":42}
```

`prevLen: 0` is the emptied document, `nextLen: 42` the message still in the buffer, and the
insert is that message — written by the click, not by the host.

Verified fixed in the same window, same composer, after loading the unpacked build
(`0.8.1+2b11e1d`): the identical sequence (silent clear, then a real click) leaves the composer
empty, and the trace records `adopt-document {"domLen":0,"bufLen":0}` where it used to record
`diff-range` with the whole message being re-created.

Evidence that the tests are not vacuous: reverting both rules makes them fail with the real
artifact — `"econd messagelpha beta gammadelta"`, the new text and the resurrected buffer
merged by the diff — and passing keeps the composer empty in both shapes (focus back, and a
real CDP click).

Not addressed here, deliberately: the host's silent clear itself. Making a framework fire
`input` is out of our reach, and adopting on entry is the robust answer — we react to the
document we actually have instead of demanding a notification it never promised.

## Lark stops being a guest: the change goes through the host's own changeset (2026-12-11, 0.9.0)

The Lark seam was scoped to navigation, insert and `:q` (`destructiveEdits: false`) because
`editor-kit` keeps its own document model and repaints from it: our `execCommand` edits were
guesses, and its refusals arrived as one-character deletions, re-inserted text and padded
structure. The driver seam (above, same day) is where that gets fixed — a different WRITE
PATH, not a different engine.

**Measured before writing any of it**, because Lark has no DevTools and no CDP
(`DevTools remote debugging is disallowed by the system admin`), so the only honest source is
the shipped containers themselves. They are world-readable, so this needs no root:

| question | answer | evidence |
|---|---|---|
| Is there a page-reachable object that can change text? | **Yes — the editor instance, via the React fiber.** React 18 is vendored by the shell, the composer's class component stores it (`this.editor = t` in `handleInit`), and it publishes **`insertData(text)`**, which builds ONE changeset — `new Changeset({zoneId}).retain(start).delete(len).insert(text)` — and calls `contentState.apply(...)`. | `resource.asar → js/shared-vendors-messenger-react18.js` (the `__reactFiber` key); `messenger.asar → common/4e04926cb0.js` (`baseEditor2`, 75 `this.editor.*` sites), `common/21a6b22668.js` (the chat composer that passes `innerdocbody`) |
| Is there a module registry to hook instead? | **Not reachable from the page.** The app is **rspack**, not webpack: no `webpackChunk` global, and the runtime is an ES module that `export`s `__webpack_require__`. Chunks register by exporting `__webpack_modules__`, which the runtime merges into a private registry. Reaching it means importing the runtime by URL — a second, deeper asar hook for no gain, since the instance is already reachable. | `runtime~my-ai-chat/8b969a0675.js` (`export{E as __webpack_require__}`) |
| Can `execCommand` carry a text edit? | **No.** Every call site in the app passes a RICH-INSERT command (`FILE`, `LINK`, `MENTION`, `EMOJI`, `CODE_BLOCK_V2`, `USE_PLUGIN_DELTASET`). There is no plain insert/delete command, so it cannot express "replace this range". | 40 `execCommand(` call sites in `messenger.asar`, deduped |
| Is there a window global? | **No.** Nothing on `window` hands back an editor, and the composer is discovered the way the gate already does it: by focus, from `.innerdocbody` upward. | grep of both containers |

**Built: `src/adapters/lark-driver.js`.** `insertData` is the whole edit (retain + delete +
insert in one transaction), and the range it uses is the HOST's own selection — so the driver
projects the range onto the DOM selection first and then asks the host to apply it. That is
also why it is not a rewrite of the policy above: the adapter still diffs, still snapshots,
and still re-reads after the write, and a host that ignores the change is reported as
`edit-reverted` rather than papered over.

**Discovery, and why it is a fiber walk.** `hostEditorOf(el)` looks for `__reactFiber$*`
on the node and walks `return` until it finds an object with `insertData`. A class
component's fiber `stateNode` IS the instance, so this needs no module ids, no internals and
no knowledge of which component in the chain holds it. It is cached per node in a `WeakMap`
and re-resolved whenever the cached object stops looking like a host.

**Selection of the driver needs no caller change.** The payload names a write path
(`globalThis.jsbareviDriverName`, from the beacon config); the shared content script resolves
that name (`HOST_DRIVERS`) and passes it as `attach(el, { driver })`. `attach()`'s options and
every other host are untouched, and a name that is absent or unknown still resolves to the
default driver — so an old payload, the extension, and Cursor/OpenCode/Devin behave exactly
as before.

**Inert until a live composer says otherwise.** `driverEdits: false` is the deployed
default: while it is false every method delegates to `domDriver`, so naming the driver cannot
change what the composer does today. Flipping it is a beacon config edit plus a page load, no
re-patch — the promise the gate already makes. The switch is read **per commit**, so it can
be flipped inside one session.

**Measurement apparatus, not a claim.** A static read proves the API exists; it cannot prove
a change survives in a live composer. `probeEdits` (F10 in a composer, or `"auto"` once on
first focus) runs a battery — insert, a 2-of-3 ranged replace, delete-all, a three-delete
burst, a synthetic `beforeinput`, then cleanup — and beacons `model` AND `dom` text per step,
because the interesting failure is the two disagreeing. It refuses to run on a composer that
already has text, and it tries to leave the composer empty.

**Pinned by tests, and falsified at least once in the writing:**
- `test/contenteditable-e2e.mjs` `/larkdriver` — the model path carries the edit through
  `insertData` (host model === document after), the inert driver is the default driver, and
  with no host editor the edit is REFUSED with an error status rather than faked.
- `test/lark-payload.mjs` — the payload names the write path, publishes the host-editor
  lookup, and with `driverEdits` off still behaves like the default driver.
- The first version of the driver treated `projectRange`'s return as a verdict; it returns
  nothing, so every model edit was refused and the e2e caught it on the first run. The
  adapter never judges it either — that is what verify-after-write is for.

Not done, deliberately: `editor.execCommand` (rich-insert only, above), the rspack runtime
import (a deeper hook for no capability), and turning `driverEdits` on before the probe has
been read in a live composer.

## The model edit needed one line: re-fire `selectionchange` (2026-12-11, 0.10.0)

Measured in a live composer, with the probe battery, on the draft that had blocked two runs
(text and numbers in `../docs/ext-injection/lark-harness-2026-12-11.md`).

**`insertData` alone is not enough, and this is why the seam was scoped down.** The host
applies a change at the range IT believes is selected, and it learns that range from the DOM
through its own `selectionchange` handler. So a projected DOM range does not reach the model
in the same task:

| what the driver did | result |
|---|---|
| project `[2,4)`, then `insertData("XY")` | model `abcdef` → `abcXY…`-style: the insert landed at the host's OWN caret, nothing replaced |
| delete `[0,2)`, then `insertData("")` | nothing deleted |
| project `[2,4)` and re-fire `selectionchange` on `document`, then `insertData("XY")` | host selection moved `(6,0) → (2,2)`, and `abcdef` became **`abXYef`** |
| same shape, delete `[0,2)` | **`XYef`** |
| same shape, delete one character | **`Xef`** |

That is the whole fix: `dom.projectRange(...)` followed by
`document.dispatchEvent(new Event("selectionchange", { bubbles: true }))` before `insertData`.
The event is the host's own input: its EventDelegator registers `selectionchange` on
`document` and resolves the nearest `[contenteditable]`, so re-firing it is not a hack, it is
asking the host to read the selection it is already watching.

**Why this also explains the original symptom.** A stale caret is exactly how "a range comes
back as a one-character deletion" happens: the operation is issued against the range the host
still holds, so a replace degrades into a small insert or a small delete. Two earlier payload
generations fought that with `destructiveEdits: false`, then with synthetic Backspace keys —
both treated the symptom. The cause was one missing event.

**Two other things that measurement corrected, both now in the probe:**
- `editor.getText()` is NOT the document. It returned a lone newline while the composer held
  a 23-character draft, so it is zone-scoped and cannot judge an edit. The DOM is the oracle.
- Empty lines in this composer are `\u200B\n\u200B\n\u200B`. Every comparison that did not strip
  those read `applied: false` on edits that had, in fact, succeeded — which is how "the
  battery reported all-false" can be a formatting artefact rather than a result.

**Pinned by tests, including a falsification witness.** `test/contenteditable-e2e.mjs` now
runs the Lark driver against a fixture whose selection *lags on purpose* (the model range is
only refreshed by `selectionchange`): the driver's edit lands correctly, and a separate case
proves the same host misplaces an edit when the sync is omitted. Without that fixture the test
would pass against a host that does not exist.

**Placement is not a command: read the range back before writing (2026-12-11, 0.10.4).**

Carrying on from the entry above. Once the range is built from the host's own position objects
(0.10.3), a caret converts perfectly — measured on a three-line composer, `0 → 0`,
`4 → line 1 offset 0 → 4`, `8 → line 2 offset 0 → 8`, `11 → 11` — and a cross-line REPLACE
landed exactly (`aaa/bbb/ccc` with `[4,7)` replaced became `aaa/XY/ccc`). But a cross-line
DELETE whose end sat on a line start applied **one character too many**: `[4,8)` produced
`aaa/cc` instead of `aaa/ccc`.

So the same placement strategy is exact in one shape and off by one in another, which means no
offset formula is going to be right in general. The driver now treats placement as a claim to
be checked:

1. place (host positions → `setSelection`; then the same plus `updateBrowserSelection`; then
   the DOM bridge + `selectionchange`);
2. read the host's own `toPosition()` and accept **only** an exact `{start, len}`;
3. if none of the strategies agrees, **refuse** the edit and let the adapter report it.

A refused edit is a visible error on a status line. A mis-placed one silently eats a character,
which is the failure this whole seam exists to remove. The check costs one `getSelection()` per
commit, and a host that exposes no selection object falls back to the DOM bridge unverified
(documented, because verification is impossible there and the fixture depends on it).

## The document was lying: Lark's empty trailing blocks are not part of it (2026-12-11, 0.11.0)

Seven versions (0.10.4 -> 0.10.10) chased this as a PLACEMENT bug: verify the range, verify the
caret, route every setter through the verified path, compensate a delta. The reporter's verdict
after all of them was "exactly the same behaviour", and that was the correct diagnosis of the
work, not of the bug.

**The error was in the ruler.** Lark keeps one or two EMPTY `.ace-line` blocks at the end of the
composer. `getFlatText` is `blocks.map(text).join("\n")`, so every empty trailing block adds a
newline the host's own document does not have:

```
three real lines + two empty blocks
  getFlatText -> "aaaaaa\nbbbbbb\ncccccc\n\n"   22 characters
  host model  -> "aaaaaa\nbbbbbb\ncccccc"       20 characters
```

The driver's `read()` is what the engine adopts as the document, so the buffer ended in phantom
lines: the cursor could sit on a line that exists only in our reader, `Esc` moved left inside
that phantom space, and every projection then wrote a legal offset computed on the longer
document. Nothing threw, nothing was out of range, and no amount of verifying the write could
see it — the write agreed with the wrong ruler.

So: **the read has to be the document**, not the DOM's block structure.
`read` now trims trailing empty lines and `cursor` clamps into the same trimmed text, because a
caret in a different space from the text is the same bug wearing a different hat.

Verified locally on the composer's exact DOM shape (three text blocks + two empty blocks): before,
`read` 22 and the engine's cursor at 22; after, `read` 20, and `Escape` from the end of the last
line puts the engine cursor at 19 and the document caret at 19 — the last `c`, which is where vim
puts it. Pinned by `/larktrail` in `test/contenteditable-e2e.mjs`; the assertion fails if the trim
is removed, which is the only reason to believe it.

Two things this says about the eight versions before it:

- **A verification loop cannot catch a wrong input.** "Did the host agree with my offset" is
  vacuous when the offset came from a document the host never had. The probe runs that measured
  the caret map as "exact" were exact *against the same wrong ruler*.
- **The instrument had the same bug as the code.** The probe compared `innerText` (which pads
  empty lines) with `getFlatText` (which counts them) and called the difference "three spaces" —
  and then the fix made the probe agree with the driver, hiding the host's disagreement instead
  of surfacing it.

Not addressed here, deliberately: the engine's own buffer policy (it adds its EOL; trailing
blank lines a user types are still not in the buffer). If a real draft ever needs to end in
blank lines, that is a separate decision about the adapter, not a trim.

## Reverted: verifying the caret on the hot path (2026-12-11, 0.11.1)

Reported from live use, correctly and bluntly: "very messed up, even for the very basic mouse
movement... all the basic text editing used to be working quite well until we attempted to fix
`o`/`O`."

That was right, and it was my regression, not the host's behaviour. 0.10.8–0.10.10 routed the
caret through a verified placement: `setCursorAt`, read the host's own position, correct, re-read,
try neighbours. `_writeSelection` calls that on **every selection change**, so a mouse drag got
several caret writes and several synthetic `selectionchange` dispatches per frame, each one
overwriting the selection the user was making and re-entering the host's own selection handler.

The pattern is what was wrong, not the arithmetic:

- **A caret is a hint, not a claim.** The host eventually decides where the caret is; writing it,
  reading it back, and writing it again is a loop that races the user. The edit paths keep their
  verification, because there a wrong range costs text.
- **The hot path is not the place to add proof.** One read-back per keystroke is cheap; six DOM
  writes and three synthetic events per frame are not, and on a drag they are destructive.
- **The bug being chased was never in this path** — it was the phantom trailing newlines in
  `read()` (above). Nine versions instrumented the write; the input was wrong. Adding machinery
  to the wrong layer does not just fail to help, it breaks what worked.

Reverted to a single plain DOM write for `place`/`project`, and the delete range no longer
bisects (a refused range must not be followed by two more destructive writes). **The trim stays**
— that is the actual fix, and it is verified.

Lesson worth keeping: when a fix stops working on the way to a fix, suspect the fix. The reporter
noticed the regression before the instrumentation did, and the instrumentation was measuring the
wrong layer at the time.

**`O` made two empty lines because the adapter asks twice and the first one worked (0.11.2).**

Reported: `aaa / [b]bb / ccc` + `O` gave two empty lines above the cursor instead of one. The
adapter's `_openLineEntry` issues `insertParagraphAt` a **second** time when its read-back
disagrees ("mid-block split needs two"). In this host the first call already created the line, so
the second one added a second empty line and then the check failed — the text was committed and
the status said failure.

Minimal fix, inside the driver only: after a break at an anchor, remember what the document looked
like; an immediate second call at the SAME anchor is treated as already satisfied. If anything
else changed in between, or the first call did nothing (a host that refused it), the text differs
and the call goes through normally. `o`/`O` are the only callers, so nothing else is touched, and
the caret/mouse path is untouched.

Test: `/larktrail` calls `insertParagraphAt` twice at one anchor and asserts the document gained
exactly one line; disabling the memo fails it.

**The o/O caret is now expressed in the host's coordinates, not corrected by a delta (0.11.5).**

Asking for a systematic diagnosis rather than a measured offset was the right question, and it
changed the fix. Two facts from the host's own source settle it:

- the DOM writer *can* address an empty block: `selectionFromFlatOffset` -> `domPosInBlock(block, 0)`
  returns `{node: block, offset: 0}` (via the placeholder `<br>`'s parent), measured round-trip
  exact in the harness. So the writer was never the problem.
- the host stores positions as `{zoneId, line, offset}` - measured, the end of line 3 of a
  three-line document is `{line:2, offset:3}`.

So the caret after a paragraph break has an exact expression in the host's own language: a break
always leaves the caret at a LINE START, i.e. `(line: newlines before the offset, offset: 0)`.
0.11.4 corrected a measured +2 by subtracting it; 0.11.5 never measures a delta - it hands the
host the coordinate the host itself stores, then writes it back to the DOM with
`updateBrowserSelection()`. The compensation is gone.

It also reports one read-only `lark-caret` beacon per `o`/`O`: what we asked for, the line we
computed, and what the host says it has afterwards. If those disagree, the next diagnosis has the
numbers instead of another guess - and if they agree, the placement is provably right rather than
visually right.

Scoped as before: this runs only from `insertParagraphAt`, only after the text is confirmed
unchanged, and nothing on the caret hot path reads or corrects anything.

**`o`/`O`: the caret can only be written in the host's own coordinates (0.11.9).**

Every DOM-side attempt traded content for caret, and the reporter put it exactly: "even taking the
extra newline into consideration, the position is just +1 wrong" — i.e. the correction moved the
caret one step and paid a line for it. The reason is structural: the `o`/`O` caret target IS a
block boundary, and a DOM position at a boundary makes this host **adjust its model** (that is
where the extra empty line comes from). So no offset of a DOM position can be correct there.

The host's own source states the coordinate system, so the caret is written in it:

```js
t.offset = Math.min(line.getModelText().length - 1, t.offset)
t.offset <= 0 && (t.offset = +!!line.hasLineMarker())   // "column 0" is offset 1 on a marker line
```

- `line` is counted from the **untrimmed** text. A trailing empty line is exactly what `o` at the
  end of the document creates, and the trimmed read hides it — that is what made 0.11.5 address
  the wrong line and add a blank one.
- `offset` is `1` when the line reports `hasLineMarker()`, else `0` — asked of the host, not assumed.
- The intended caret (anchor+1 for `o`, anchor for `O`) is captured from the adapter's own `place()`
  call rather than inferred in the driver.

If the host's line object is unavailable, nothing is written and the content stays safe. That
ordering is deliberate: content first, caret second, and a caret write is never allowed to be the
thing that changes the document.

**Prove the end state first: remove the spurious line, then place the caret (0.11.10).**

Reported, and it is the right call: "patch the end result first — that gives us an answer that if
the host is making something dirty, a correct answer is never possible no matter what."

So the driver now compares the settled document against the text it *knows* one break should
produce (`before` + exactly one "\n" at the break point), on the **raw** DOM text — a trailing
empty line is invisible to the trimmed buffer read, which is why the earlier comparisons could not
see the very line being reported. If the host produced one extra newline, that single character is
deleted through the model (one changeset) and the result is checked; anything that is not exactly
"one extra newline" is left alone and reported instead of guessed at.

Then, and only then, the caret is placed — as a model position (0.11.9) — and **only if the
document now matches what we expect**. On a document we cannot vouch for, no caret is written.

Two beacons per gesture make the outcome unambiguous:

- `lark-break {fixed, want, expectedLen, now}` — `removed` means a correct end state IS reachable
  and the extra line was the host's, `not-simple` means its output is not our text plus one
  newline (a character patch cannot be trusted), and `none` with a line still visible means the
  line arrives after our window, which no post-hoc patch can survive.
- `lark-caret {stage:"model", want, line, offsetInLine, host, flatLen}`.

The point of this build is not the patch. It is the answer: whether a correct end state is
reachable at all in this seam, before spending another evening on how.

**`o`/`O` are out of service on this host, until positions come from the model (0.11.12).**

The measurement the reporter asked for settled it:

```
lark-break {"fixed":"attempted","ourLines":7,"hostLines":6,
            "expectedLen":14,"now":"aaa\n\n\nbbb\n\n\nccc"}
```

One break does **not** produce "the text plus one newline". The result is a structurally different
document (blank lines in two places), our flat view and the host's model do not agree on the line
count, and the single-character patch ran and still could not restore the expected text. So the
answer to "can we patch the end result first" is **no** — and repeated presses can damage a draft.

Rather than leave that hazard in a daily driver, `insertParagraphAt` now returns `false` when the
model path is on: the adapter reports that the editor refused the edit and the document is not
touched. That is the only outcome on this host that is always safe. The DOM path (every other
host, and the e2e fixtures) keeps the double-call dedupe from 0.11.2, which is host-agnostic.

What this costs: `o` and `O` do nothing in Lark and say so on the status line. What it buys: no
more silent draft damage while the real fix is designed — reading and writing positions in the
host's own coordinate space (`getContentState()` lines, `{zoneId, line, offset}`), which is the
only way "our document" and "their document" stop being two different objects.

Recorded so nobody re-litigates it: everything else measured today still stands — cross-line
replace is exact, a wrong range is refused rather than applied, `dw`/`x`/`dd`/`p` work, and the
trailing-phantom-line trim is verified.

## The driver reads and writes in the host's own space (2026-12-11, 0.12.0)

The previous entry ended on a promise: `o`/`O` stay out of service until positions come from
the model. This is that change, and it went further than `o`/`O`, because once the model is
addressable there is no reason to translate the DOM for any edit.

**The coordinate system, read out of the shipped chunk** (`messenger.asar` →
`common/a8789d1380.js`; Lark has no DevTools, so the container is the only source):

| what | where it lives | what it means |
|---|---|---|
| the zone's text | `contentState.getZoneState(id).getModelText()` | the concatenation of its lines, each with its own terminator |
| the lines | `zone.getLine(i)` → `.getModelText()`, `.length()`, `.hasLineMarker()` | `length()` includes the terminator; a line marker makes column 0 offset 1 |
| flat → position | `zone.offsetToPoint(n)` | a flat offset on a line's END belongs to the **next** line at 0 |
| position → flat | `zone.pointToOffset({line, offset})` | `line._offsetStart + offset` |
| a range | `selection.setSelection({start, len, zoneId})` | the host converts it with `offsetToPoint` and clamps it itself |
| an edit | `host.insertData(text)` | one changeset at the selection, read back with `toPosition()` |

**Two measurements decided the design, both from source and both cheap to re-check:**

1. **`setSelection` takes a FLAT range.** `_calcCompleteModelRange` branches on
   `typeof start === "number"`: a number is converted with `offsetToPoint`, an object is taken
   as a `{line, offset}` point. So the driver never builds a range out of DOM positions at all —
   it hands over `{start, len, zoneId}` and the host does the conversion the same way it does
   for the user's own caret.
2. **The clamp is real and it is lossy.** `fixRangePoint` caps a line's offset at
   `getModelText().length - 1`, so a range whose end sits exactly past the last character of
   the document comes back SHORT. That is the shape where a "verified" placement used to eat a
   character. The driver therefore treats placement as a claim: set, read `toPosition()` back,
   accept only an exact `{start, len}`, and otherwise try one documented alternative (extend the
   end to the untrimmed length, which is the same text position where the clamp allows it) and
   then REFUSE.

**Why this is not a rewrite of the policy above it.** `capabilities()`, the diff, the
snapshots and verify-after-write are untouched. A refused range reaches the adapter as
`false`, which it already reports as "this editor refused the edit". The engine is untouched
(`src/engine/` has not changed since 2026-11-25).

**What the driver now does, in one table:**

| method | 0.11.x | 0.12.0 |
|---|---|---|
| `read` | DOM blocks joined, trailing empties trimmed | the host's `getModelText()`, trimmed — **but only when it agrees with the DOM** (see below) |
| `deleteRange` / `insertTextAt` / `insertWithBreaks` | project the DOM, re-fire `selectionchange`, `insertData` | `setSelection({start, len, zoneId})`, verify, `insertData`; DOM projection kept only as a verified last resort |
| `insertParagraphAt` (`o`/`O`) | refused | one "\n" through the model, **behind `breakEdits`**, reporting `lark-break` |
| `place` / `project` | one plain DOM write | **unchanged** — deliberately |
| `cursor` | DOM caret, clamped to the read length | unchanged, clamped to the new read |
| `blocks`, `offsetAt`, `snap*`, geometry | DOM | unchanged |

**The stale-model guard, and why it is not paranoia.** Measured 2026-12-11: after a chat is
opened the model can still hold the PREVIOUS draft, and the first model edit repaints it over
what the user typed. If `read` trusted the model unconditionally, the adapter would adopt that
ghost text as the document. So both directions are gated on the two rulers agreeing on the
visible text (zero-width placeholders and trailing newlines stripped); when they disagree the
DOM is read and the edit is refused. A refused keystroke is recoverable in one tick; a
resurrected draft is not.

**`o`/`O` stay gated behind `breakEdits: false`.** The refusal that produced the 0.11.12
entry was measured against the wrong ruler (`ourLines 7` vs `hostLines 6`, blank lines in two
places), so it is being re-measured in the model's own space rather than re-litigated — but not
by trusting this reasoning. The payload's battery turns `breakEdits` on for one step, runs the
REAL function on a seeded document, and reports `lark-break {fixed, offset, ourLines,
expectedLen, now}`. The gesture comes back when that run says the settled text is exactly the
text plus one newline at the anchor.

**Pinned by tests, and each case has a witness:** `test/contenteditable-e2e.mjs` `/larkmodel`
is a fixture that implements the shipped model (`offsetToPoint`, `fixRangePoint`'s clamp,
`insertData` as one changeset) — a flat-string fixture could not have exercised any of this.
It covers: `read` being the host's document while the DOM still carries Lark's empty tail
blocks; a cross-line delete whose end sits on a line start (the shape that over-deleted and
then refused for nine versions); a cross-line replace; the paragraph break with `breakEdits` on
and off; a stale model refusing the edit; the inert path staying the default driver; and a
model whose last line has no terminator, where the clamp makes a range inexpressible and the
driver must refuse rather than shorten it. `?inert` and the old `/larkdriver` and `/larktrail`
cases are unchanged and still pass.

**Not done, deliberately:** the `o`/`O` switch stays off until a live run (above); the
last-resort DOM projection is still unverified on a host with no model AND no readable
selection (an old build — there is nothing to compare against, and refusing would remove the
insert path that works there); and `getText()` is still not an oracle (it is zone-scoped; the
DOM and the zone's own line list are).

**One trap re-paid:** a backtick inside `tools/lark-payload.mjs`'s template literal breaks the
GENERATED file and is reported against the generator. It cost one build again today, in a
comment. The durable fix (payload body in its own file, read with `fs.readFileSync`) is still
worth doing and still not done.

**0.12.1: the zone comes from the field, and every refusal says why (same day, first live run).**

The first live run of the model path refused every driver-mediated edit — `edit-refused` for
`x`, `dw`, `A` and `o` alike — while native typing still landed. Two defects, both mine:

1. **The zone was resolved from the selection.** `selection.getSelection().start.zoneId` is the
   zone the CARET is in, and a composer can hold more than one (the body, plus a quoted/reply
   zone). Address the wrong one and `getModelText()` describes a different document, so the
   rulers never agree and every edit refuses. The zone this field is rendered from now wins:
   the ids are enumerated from `contentState.content` (the map `getZoneState` reads) and the
   zone whose `getContainer()` contains the node is taken; the selection and the remembered id
   are fallbacks. The map reports `zoneFrom` and `containerOk` so the next run cannot hide it.
2. **Two refusal exits returned silently.** A monitor that fires on one of four exits is not a
   monitor: every exit now reports `lark-range` with its reason (`stale-model` with both texts,
   `no-exact-range` with the lengths, `insert-threw` / `dom-insert-threw` with the message,
   `projection-mismatch` with both ranges).

**Degradation, not a dead field.** On a host whose model disagrees with the document the driver
used to refuse everything. Inserts now go through the DOM path — what this host did before
0.12.0 — and deletions still refuse, because a DOM delete against a stale model is the fight
this seam exists to end. The worst case is therefore 0.11.12 behaviour, never a broken composer.

Pinned by `/larkmodel`: a second zone rendered elsewhere, with the host's selection moved into
it, and the edit still landing on the field's own document. 176 pass / 0 fail.

Still owed and unchanged: `o`/`O` report "refused" BY DESIGN while `breakEdits` is false, and
the live `lark-model-map` run is what decides the ruler (and the break).

**0.12.2: rank the zones, prefer the one that describes the field, and never refuse (same night).**

The second live run was more informative and worse in one respect: `x` and `dw` still refused
while `A` worked (it only moves the caret into INSERT), `F10` produced nothing visible, and the
one beacon that fired said exactly why:

```
lark-range {"why":"stale-model","from":13,"len":1,
            "model":"This is a test\\n",          <- the zone we read
            "dom":"aaa\\nbbb\\n…"}                 <- the field
```

So the content state's FIRST zone whose container matched was a stale one that still renders
into this composer. Two corrections:

1. **Containment is ranked, not tested.** `root === node` (the field itself) beats a loose
   ancestor/descendant match, nearer wins a tie, then the selection, then the remembered id. And
   among those candidates **the one whose text IS the field's text wins** — that is the only
   test that separates "this zone describes what the user sees" from "this zone exists". The map
   reports the whole candidate list (`zone-c@container@no`), so the next run cannot hide it.
2. **Never worse than the last known-good.** Refusing a deletion when the model disagreed cost
   the reporter `x` and `dw`; 0.11.12 did the DOM projection for every edit and those worked, so
   a disagreement now degrades to that path instead of refusing. The model path is the upgrade;
   it is not allowed to take the previous generation's behaviour away with it.

**A silent instrument is a broken instrument.** `F10` (the battery) refuses on a composer that
holds a draft — correct, it mutates — but the refusal was only in the log, so from the reporter's
side it "did nothing", twice. The payload now also reports `lark-model-map` ONCE PER PAGE on the
first eligible focus, with `driverEdits` on: read-only, no key press, no draft touched. The
ruling on the coordinate system no longer depends on remembering to press a function key.

Test witness: `/larkmodel` now seeds a stale zone rendering into the same composer, ordered first
in the content state — the exact shape that refused every edit at 22:53 — and asserts the
agreeing zone is the one chosen, plus that a disagreement degrades and says `stale-model` with
both texts. 178 pass / 0 fail.

**0.12.3: the line-marker character, and why `dw` crawled (same night, third run).**

The first auto-reported map (23:02) printed the whole night in one line:

```
model "*This is a test test. \n"   (23 chars)   marker: true
field  "This is a test test. "      (21 chars)
```

`zone.getModelText()` keeps each line's MARKER character; the DOM renders that marker as a glyph
and has no character for it. The host's own code says exactly this — `line.getText()` is
`modelText.slice(1)` when `hasLineMarker()`, and `fixRangePoint` turns offset 0 into 1 on such a
line. So on a marked line the model is one character longer and every offset after it is shifted
by one, which made `agree` false forever and put every edit on the degradation path.

That is also the answer to "why does `dw` delete one character at a time": the adapter's
`_drain` (one edit per tick, `contenteditable.js` line 1102/1326) is what it does when a host
reverts a range edit. `dw` was not slow, it was DEGRADED — the model range never agreed, the DOM
projection got reverted, and the slow path finished the errand character by character.

Fix: a `markerTable` built only when the two rulers disagree. Visible text = model text minus
each line's marker; a visible offset becomes `hStart + within + (marker ? 1 : 0)`. `read` returns
the visible text, `applyRange` translates both ends into the host's space, and the agreement test
used for zone ranking is the SAME one the edit path uses (markers included) — otherwise a marked
composer never looks like it agrees and a stale zone outranks it, which the new fixture caught
before the release.

Evidence worth keeping: an ordinary composer never pays for the table (the first `sameText`
succeeds); the cost appears only on marked lines. `place`/`project` stay DOM and therefore stay
in visible offsets, so the caret path is unaffected by markers by construction.

Tests: 185 pass / 0 fail, including `/larkmodel?marker` — a marked line where the read carries no
marker, the map reports `markers: 1` and `agree: true`, and a cross-line delete on a marked
document is exact through the host's own changeset.

**0.12.4: the caret is written in the model too — the trade-off was two rulers (same night).**

The reporter was right to be suspicious: "content correct, caret off by two; fix one, break the
other" is exactly what 0.10.x produced, and `o`/`O` reproduced it again. The reason it kept
happening is structural, not arithmetic: **the content was applied in the host's model while the
caret was projected as a flat offset into the DOM.** Two coordinate systems, so every fix to one
moved the other. Lark's trailing empty `.ace-line` blocks (and, after 0.12.3, the line-marker
character) shift the DOM's flat space by one or two characters, which is the "off by two".

So the caret now goes through the same door the text does:

```js
selection.setSelection({start, len: 0, zoneId}, /* force */ true)
```

`force` makes the host call its own `updateBrowserSelection()`, i.e. the DOM caret is DERIVED from
the model position it just accepted. One write, no read-back, no correction loop, no synthetic
`selectionchange` — the three things that broke mouse selection in 0.10.8. The offset is expressed
with the same marker table the edit uses, so a marked line lands on model 5 for visible 4, not 4.

**Why this is not 0.11.10 again.** 0.11.10 also wrote the caret in model coordinates and still
failed, because the numbers came from the wrong ruler: `line` counted on the trimmed text,
`hasLineMarker` guessed rather than asked, and the offsets derived from a document the host never
had. The ruler is now measured (`getModelText` + `hasLineMarker` + a per-line table), and the SAME
table drives the content and the caret. One ruler, two writes, same space.

**Scope.** `place` stays a plain DOM write — it runs on the selection hot path, per mouse move.
The model write is `placeExact`, called from exactly one place: the adapter's single-shot
`setTimeout` after a paragraph break, where the target IS a line start (the one position a DOM
offset cannot disambiguate). It falls back to the DOM write whenever the model cannot be trusted,
with a `lark-break {fixed:"caret-dom", why}` beacon naming the reason.

**Measured, not argued.** One beacon per gesture:
`lark-break {fixed:"caret-ok"|"caret-off", want, got:{start,len}, offset, markers}`. In the
fixture, `/larkmodel?marker`: `want 5, got {start:5, len:0}` with the document untouched — both
halves at once, which is the thing that did not exist before.

`o`/`O` are enabled (`breakEdits: true`) because the break and the caret are now the same
measurement: if the break does not produce exactly one newline the driver returns false and the
adapter reports a refusal, and the caret is only written after that check passes.

Tests: 192 pass / 0 fail.

**0.12.5: `o`/`O` re-banned, and the reason `dw` crawled (same night).**

Two questions from the reporter, both correct to ask.

**1. "Why does `dw` delete character by character, if we edit the model?"** Because `_slow` is
STICKY. `contenteditable.js` sets it on any edit the host reverts (`_commit` line 1102, and
`_verifySoon` line 1151) and NEVER resets it. Once slow, `_commit` goes through `_drain`, which is
one `deleteBackwardAt` per tick by design (only a span wider than 160 characters goes back to
`deleteRange`). So the crawl is not the model path — it is the scar of an earlier revert on that
same field. Every stale-model episode tonight (degrade → DOM projection → host reverts) poisoned
the composer it happened in, and a reload is the only reset.

The falsifiable check: on a FRESH page, `dw` is one changeset. If it still crawls on a fresh page,
the model edit is being reverted and `edit-reverted` in the beacon log carries the exact range.

**2. "Why resurrect the bug we hit hundreds of times?"** `breakEdits` was turned on by the agent
without being asked, and the verification it relied on could fall back to the DISPLAY
(`readText()` returns the DOM text when the two rulers disagree). That is precisely the trap the
gesture was banned for: the screen looks right while the model is corrupt.

Reverted, and the hole closed:

- `breakEdits: false` again. `o`/`O` refuse, as they did before.
- The break's verdict is now MODEL ONLY. No zone, no readable model, or a model that disagrees
  with the document → refuse before writing anything (a display verdict is not a verdict).
- If the host answers with a different document — the measured `ourLines 7` vs `hostLines 6` — the
  driver puts the MODEL back through the host (`setText(before)`), verifies the model is the text
  it had, and reports `lark-break {fixed:"mismatch-restored"|"mismatch"}`. A corrupted model is no
  longer a possible end state of the gesture.

Pinned by `/larkmodel?noisy`, a fixture whose host answers one newline with two: the break is
refused, `modelText()` is the original, the document reads unchanged, and the beacon says
`mismatch-restored`. 196 pass / 0 fail.

**What is model and what is display, plainly.** Content: `insertData`, always — including the
degradation path, which only differs in how the selection is placed before it. Display: `place`
and `project` (the caret and the selection), plus a projection used to position an edit the model
cannot express. The remaining security hole is that `read` falls back to the DOM when the rulers
disagree, so a text edit's verification can be a display verdict; making it strictly model-only
means refusing edits on a disagreeing field, which is what made the composer dead in 0.12.0. That
is a policy choice for the reporter, not a thing to slip in.

**Is `o`/`O` fixable at all? Yes — the host has a structural break, and we never used it (0.12.6).**

Read out of the containers (`messenger.asar`, the editor's input handler). The app's OWN Return key:

```js
_handleReturnKey(e) {
  const n = editor.getContentState();
  const zoneId = n.getActiveZone().getZoneId();
  const { start, len } = editor.selection.getSelection().toPosition();
  const lineIndex = editor.selection.getSelection().start.line;
  const attrs = n.getZoneState(zoneId).getLine(lineIndex).getLineAttributes().toMap();
  ...
  new Changeset({ zoneId }).retain(start).delete(len).insertEnter().insertLineMarker(attrs);
  this._apply(changeset, { type: Return });
}
```

A paragraph break is **`insertEnter()` plus `insertLineMarker(lineAttributes)`** — a structural op
and the line's attributes — not a text `"\n"`. `insertData(text)` builds
`retain(start).delete(len).insert(text)` only, which is why our breaks produced a line with no
marker: a structurally different document, and the likely origin of the marker anomalies we have
been chasing all evening.

**So the answer is not "deeper hacking is required" — we are already at the model.** What we have
been missing is the *right op* in it. That reframes the ban: the 0.11.12 verdict ("one break does
not produce the text plus one newline") was measured through the broken DOM projection, with the
phantom-line ruler and, after tonight, without the marker table. It is not trustworthy evidence
about `insertEnter`.

**Reachability is the open question, and it is now measurable read-only.** The host resolves
classes through `editor.modulesContainer.get(...)` (it uses it for `Range`), so `larkModelMap`
now enumerates that container and reports any prototype carrying `insertEnter` /
`insertLineMarker` / `retain+delete`, plus `getLineAttributes().toMap()` for the first line:

```
lark-model-map {…,"structural":{"keys":N,"hits":["…+enter+marker+retain"]},"lineAttrs":[…]}
```

- `hits` non-empty → the Changeset class is reachable and the app's own Return can be reproduced
  verbatim, with the line attributes.
- `hits` empty but `keys` large → the registry hides the class; the alternatives are a delta
  instance's constructor (`line._getDelta()`), or composing through
  `editor.modulesContainer` by enum, or the plugin hook `editorWillDoReturnKey` (a delta a plugin
  can fill in, then composed exactly as the host composes it).
- `no-container` → the registry is not exposed on this build, and the structural path needs a
  deeper hook after all.

Nothing changed in behaviour: `breakEdits` stays false, `o`/`O` still refuse, and this release only
adds the read-only discovery so the next run answers the reachability question instead of arguing
about it.

**0.12.7: the model is the truth, the node is only a representation (same night).**

The reporter stated the host's contract precisely: Lark's in-memory document is the truth, the DOM
is a representation of it, and when the host detects an inconsistency it may **drop the rendered
tree and build a new one**. A hack that writes into the discarded tree gets a duplicated edit box
Lark does not acknowledge: the change goes somewhere nobody reads, and the visible editor never
moves. That is a correctness rule, not a preference, so it is now enforced in the driver.

- **`nodeLive(node)`** (`isConnected` + `document.contains`) gates EVERY DOM write: `place`,
  `placeExact`'s fallback, and the projection path. A dead node gets no write, ever — that is the
  duplicate-box maker.
- **The model is read directly when the node is dead** (`blind: true`). A detached tree still
  returns its old text, so falling back to it would resurrect a draft; the host's own priority says
  the model is right.
- **Zone ranking prefers a LIVE container.** A stale zone whose `getContainer()` is a discarded
  node still looks like an exact match; it must never outrank a live one. (Found by the new test —
  the first version picked the dead zone and returned the wrong document.)
- **No DOM path at all when the node is dead**: an edit either lands in the model or is refused
  with `lark-range {why:"node-stale"}`.

Pinned by `/larkmodel` + `window.detachNode()`, which throws the rendered tree away and builds a
fresh one exactly as described: the map reports `nodeLive:false`, reads come from the model, an
edit lands through the model, the discarded tree's text is **unchanged**, and no projection is
attempted. 202 pass / 0 fail.

This is also why the structural research (0.12.6) matters more than a caret fix: if `o`/`O` is
going to exist, it has to be `insertEnter() + insertLineMarker(attrs)` in the model, because a
representation-level break is exactly the thing the host is free to drop.

**0.13.0: on a model-owning host the DOM is a VIEW — the slow path was the dead end in code.**

The reporter's framing, and it is the right one: the engine is host-free; the harness is per host;
when the DOM holds the truth the injection is easy; when the app holds an in-memory model the DOM is
only a representation. Google Keep proved that patching the representation is a dead end.

**`_slow` / `_drain` was exactly that dead end, still in the tree.** When a host reverted an edit the
adapter stopped asking for ranges and finished the errand one DOM deletion per tick. On a host that
owns the document that is not a workaround, it is a fight with the repaint — and it is why `dw`
crawled character by character tonight while every layer "worked".

Removed for model hosts (`larkDriver.modelOnly()`):

- a reverted edit is **dropped and reported**, never retried through the view (`_commit` and
  `_verifySoon` both refuse to enter slow mode);
- the **DOM-projection fallback is gone**: if the model cannot express an edit the driver reports
  `lark-range {why:"model-refused"}` and returns false. No edit reaches the host through the view;
- `o`/`O` is never completed as a text newline on a model host (`lineOpenBlocked`), because that is a
  view-level break the host is free to repaint away.

What this costs and what it buys, stated plainly: on a model host, a command either lands in the
model or does nothing with a status line. There is no longer any path where we quietly work through
the representation.

**Where the model work stands** (this is capability, not policy): text edits, carets and reads are
model-native today — `selection.setSelection` + `insertData`, `getContentState().apply(changeset)`,
`getModelText()` and the per-line marker table. `o`/`O` additionally needs the app's structural op
(`insertEnter() + insertLineMarker(attrs)`) and the class that builds it; the driver resolves that
class at runtime from `editor.modulesContainer` (falling back to a delta instance's constructor) and
reports `no-structural-api` with the routes tried when it cannot. If no build exposes it, `o`/`O`
cannot be done model-natively on that build — and that is the honest stop line, not a reason to go
back to the view.

Tests: 205 pass / 0 fail, encoding the policy (a model host with no addressable model refuses; a
stale model refuses instead of writing through the view; `o` is never completed as text).

## Version numbers are per artefact: the engine's, the extension harness's, Lark's (2026-12-12)

One number for everything was wrong in a specific, expensive way: a change to a harness for ONE app
(Lark) forced a new Chrome Web Store version, so the extension's public number moved for code the
extension does not contain. Nobody could say what "0.13.0" referred to.

Three numbers, each with one owner:

| number | where | bumps when |
|---|---|---|
| **engine** | `package.json` `version` | `src/engine/` changes |
| **extension harness** | `harnesses.extension` | input box, textarea, or the no-model contenteditable changes. **This is the number Chrome sees** |
| **Lark harness** | `harnesses.lark` | the Lark driver/payload changes. Never moves the extension's number |

`node tools/bump-harness.mjs <engine|extension|lark> <patch|minor|major|X.Y.Z>` (or
`npm run bump:lark -- minor`) bumps exactly one and prints the other two, so the wrong bump is
visible immediately.

**Where the numbers stand, traced rather than guessed:**

- **engine = 0.6.25.** The last nontrivial engine edit is `01d582f` (2026-11-30, "Normal-mode
  Backspace moves left; it no longer deletes"); the version in force at that commit was 0.6.25.
  `src/engine/` has had no commit since. Every number after that (0.7.x, 0.8.x, 0.9-0.13) was
  released for harness work, which is exactly the confusion this split removes.
- **extension = 0.8.9.** Behaviour has not changed since `3404194` (0.8.9). Six commits since then
  touched extension-harness *files*, and every one of them is inert for the default driver: the
  `entry.js` diff is an added `export`, and each `contenteditable.js` change sits behind
  `driver.modelOnly?.()` / `driver.lineOpenBlocked?.()`, which do not exist on a DOM host. A file
  being touched is not the harness changing; the version tracks the harness.
- **lark = 0.13.0.** Its own line starts here, at the number the shared counter had reached.

The Chrome Web Store still takes ONE version, and it is the extension harness's: the manifest is
built from `harnesses.extension` (`0.8.9`), which is above the published 0.7.1. Everything internal
is shown where it belongs — `:version` prints
`jsbarevi <harness> <harnessVersion>+<stamp> (engine <engineVersion>)`, and each artifact's banner
carries the same line so an installed file can be identified with one grep:

```
grep -ao "jsbarevi extension [0-9.]*+[a-f0-9]*"   # the extension bundle
grep -ao "jsbarevi lark [0-9.]*+[a-f0-9]*"        # the Lark payload inside the asar
```

A page-world payload declares its own identity (`globalThis.jsbareviHarness = {name, version,
engine}`) before the shared bundle loads; that is the only thing the shared code reads, and it is
what makes one bundle report the right harness in a host that is not the extension.

## The harnesses are separate ARTIFACTS, not one bundle with switches (2026-12-12)

The reporter's point, and it is the correct one: there is no reason to compile Lark code into the
Chrome extension, and no reason to inject the extension's content script into a hacked Lark binary.
Both were true on the day it was said, measured on the built files:

```
LARK code in the EXTENSION bundle     __larkVimCfg 2 · larkDriver 3 · hostEditorOf 5
                                     insertEnter 3 · modelOnly 3 · lineOpenBlocked 3
EXTENSION code in the LARK payload   sitePatterns 2 · isExcluded 2 · chrome.runtime 1 · escape-blocker 1
```

Two causes, both structural:

1. `extension/src/content.js` imports `larkDriver` (to resolve `jsbareviDriverName`) and
   `src/entry.js` re-exports it, so the extension bundle carries the whole model-space machinery
   for a host that does not have it.
2. `tools/lark-payload.mjs` builds by calling `build-extension.mjs` and inlining its `content.js`,
   so the extension's deny list, `chrome.*` wiring and escape-blocker ship inside every Lark patch.

Why it matters beyond tidiness: shipping Lark code in the extension means the store version carries
a harness the extension cannot serve; inlining the extension into a hacked binary means
extension-only decisions (site deny list, reviewable store artifact) ride along into a build nobody
reviews. A `driver.modelOnly?.()` gate inside a shared adapter is the same mistake one layer down —
a switch that exists only because the two harnesses were one artifact.

**Target shape — one entry point per harness, sharing only the engine and the host-free adapters:**

```
src/engine/                      shared, host-free, unchanged
src/adapters/                    shared primitives (caret, keys, theme, highlight, session)
src/adapters/contenteditable.js  the DOM-owned adapter: no Lark checks of any kind
src/adapters/lark-driver.js      the Lark write path (moves under harness/lark/)

harness/extension/entry.js       extension composition: gate, settings, deny list, domDriver,
                                 popup/background wiring
harness/lark/entry.js            Lark composition: its gate, its beacon, its driver, its probe
```

Each entry owns its own decisions and imports nothing from the other. Shared code contains ZERO
host-name checks; a harness-specific behaviour is expressed by which modules the entry composes.

**Enforcement landed now** (`tools/check-separation.mjs`, `npm run check:separation`): it reads the
BUILT artifacts and reports which foreign identifiers are present. `--strict` exits non-zero, and is
the state the build must reach; today it prints the punch list above. The split itself is the next
task, guarded by the 205 contenteditable + 26 payload tests.

**The split, executed: two entry points, two artifacts, no host checks in shared code (2026-12-12).**

Follows the entry above. The punch list it left is now empty, and the reason it is empty is
structural rather than conditional:

| was | now |
|---|---|
| `extension/src/content.js` — 672 lines: settings, deny list, `:e` transport, key dispatch, escape guard, the popup protocol, **and the Lark driver** | `src/harness/glue.js` — the shared half, as an `installHarness(env)` factory. `extension/src/content.js` is its extension composition (`chrome.storage`, deny list, service-worker `:e`, popup) |
| the Lark payload inlined `build-extension`'s `content.js` | the Lark payload bundles `harness/lark/entry.js` — its own gate, its own driver, the same engine and glue |
| `driver.modelOnly?.()` / `driver.lineOpenBlocked?.()` inside the shared adapter | `attach(el, { policy })`: `onHostRevert: "slow" \| "drop"`, `lineOpenFallback: "text" \| "refuse"`. The extension passes nothing; `harness/lark/entry.js` passes the model host's two answers |
| `src/entry.js` exported `larkDriver` (so the extension compiled it in) | it exports `attach`, `domDriver`, and `setHarnessIdentity`; the Lark entry imports its driver from `src/adapters/lark-driver.js` |
| the shared entry sniffed `globalThis.jsbareviHarness` | the harness declares its identity once (`setHarnessIdentity`), so `:version` and the banner name the harness without a switch in shared code |

**Measured result** (`npm run check:separation`, now `--strict` in `test:all`, and called by BOTH
builders so contamination fails the build):

```
ok the EXTENSION bundle: clean
ok the LARK payload: clean
```

Before: extension carried `larkDriver`, `hostEditorOf`, `insertEntry`, `modelOnly`, `lineOpenBlocked`,
`jsbareviHarness`; the payload carried `sitePatterns`, `isExcluded`, `chrome.runtime`,
`jsbarevi:settings`. After: neither carries the other's code, and neither carries a host-name check.

Cost: 2 entry files (~130 lines together), `glue.js` (the old content script, re-shaped), and the
adapter's three gates collapsed into one policy object. Behaviour is unchanged on both sides — 205
contenteditable tests, 26 payload tests, and the packaged-extension suite all green — which is the
only reason to believe a refactor of this size landed rather than moved the problem.

**0.14.1: the structural break worked, then poisoned the model (live, 2026-12-12 00:31).**

First live run of the Lark harness on 0.14.0. `o`/`O` **worked** — `lark-break {"fixed":"ok"}` — and
then every later gesture refused. The beacons show why:

```
lark-break {"fixed":"ok", "now":"aaa\nbbb\n\nccc\n"}
lark-range {"why":"stale-model", "model":"aaa\n*bbb\n*\n*ccc\n", "dom":"aaa\nbbb\n\nccc"}
```

The break was right; the MODEL then carried a literal `*` on every new line. Two causes, both ours:

1. **`insertLineMarker({})` is not a no-op on every class that has the method.** `lineAttrs` was an
   empty map, we called it anyway, and on the class we could actually reach (a delta instance's
   constructor — the module registry exposes only `Range`) it inserts a marker CHARACTER. A line
   with no attributes must get no call at all.
2. **The verdict compared the marker-STRIPPED text.** That is exactly the pollution it hid: the
   visible text was right, so it said "ok". The verdict is now on the RAW model text — our text with
   exactly one newline inserted at the model offset — so anything the host adds is a mismatch, and
   the existing repair puts the model back (`setText(before)`) before returning false.

So the gesture can no longer leave a corrupted model: either the raw text is exactly one newline
longer, or the model is restored and the command is refused.

**What the run also established, and it is the important part:** the structural path is REACHABLE on
this build. The break applied `insertEnter()` through a delta constructor and the content came out
exactly right — the class does not have to come from `modulesContainer` (which exposes only `Range`).
`o`/`O` are not blocked on reachability; they are blocked on this marker detail.

Tests: 211 pass / 0 fail, including `?leak` — a fixture whose break inserts a literal marker
character, which must be refused, restored, and reported as `mismatch-restored`.

**0.14.2: a model write the host does not re-render is a poisoned document (live, 00:39).**

The structural break worked and still broke everything:

```
lark-break {"fixed":"ok", "now":"aaa\n\nbbb\n\nccc\n"}     model got the line
lark-range {"why":"stale-model",
            "model":"aaa\n\nbbb\n\nccc\n",
            "dom":"aaa\n\nbbb\nccc"}                        screen never followed
```

The delta constructor we could reach applies content correctly but does not go through the pipeline
that repaints. So the model ran one line ahead of the screen, every later gesture compared the two and
refused, and `o`/`O` looked "rejected" while the model quietly held the right document.

**The rule that follows: on a model host, the write must be the pipeline the host repaints from, not
merely one that changes the content.** `insertData("\n")` satisfies both — it is structural in this
editor (measured: three real line blocks from one newline) and it is the same call every other edit
uses, so the host re-renders what we wrote.

So the structural experiment is removed rather than left as an option: the host's `insertEnter()`
path needs a class this build does not expose, and the substitute we could build changes the
document behind the view's back. A break is a newline through `insertData`, verified against the RAW
model text, restored on anything else, with the caret placed in the model afterwards.

This is the answer to "shouldn't we be able to do any modification if we are already in the model":
**the model is writable, but a modification is only done when the host has both the content AND the
repaint.** Content without a repaint is indistinguishable, from the next gesture's point of view,
from corruption. `insertData` is the one door that gives both.

Tests: 205 / 0. Payload 0.14.2.

**0.14.3: a write is `apply` PLUS the host's line refresh — what Lark itself does (live, 00:45).**

The reporter asked the right question: what does Lark do when IT edits — modify the model, then
refresh the view? Yes, and the source says exactly where:

```js
// ContentState
apply(changeset, opts) {
  const changes = this.applyToContentState(changeset, opts);  // schema-normalize, per-zone apply
  return this.triggerChangeCbk({ ...changes, options: opts }); // the views' re-render
}
_forceRefresh(zoneId, lineIndexes) {   // rebuild those LINE states, then notify
  ... clone + splice each line ... ; this._refreshCbk?.({ zoneId, lineArr: lineIndexes });
}
```

Text edits only need `apply` — that is why `x`, `dw` and typing repaint. A break changes the LINE
STRUCTURE, and a line change needs `_forceRefresh` on those lines as well. We were doing the model
half only, which is why the content landed and the screen kept the old lines:

```
model "aaa\n\nbbb\n\nccc\n"      doc "aaa\n\nbbb\nccc"
```

So `o`/`O` is now: the host's own structural op (`insertEnter()`, resolved from a reachable class)
**and** `_forceRefresh(zoneId, [line-1, line, line+1])`, then the raw verification, the repair on
mismatch, and the caret in the model. There is no fallback that skips the refresh — a write the host
does not re-render is the failure mode we keep paying for.

The beacon carries the proof per gesture: `{"fixed":"ok","via":"delta-ctor","refreshed":true,...}`.
`refreshed:false` means the build has no `_forceRefresh`, and then the gesture must refuse rather
than diverge — that is the same class of decision as `no-structural-api`.

Tests: 206 / 0, and `/larkmodel` asserts the refresh call happened for a break (a fixture whose host
exposes `_forceRefresh` the way the app does).

**0.14.5: the render path, read instead of bisected (Opus-5.5 static analysis of the containers).**

The reporter's criticism was correct: the previous rounds bisected a black box. A read-only analysis of
`messenger.asar` (every claim below carries an entry + byte offset in `/tmp/opencode/lark-read/FINDINGS.md`)
produced the mechanism in one pass:

| fact | code |
|---|---|
| `ContentState.apply` is MODEL ONLY: it normalizes, applies per zone, then `triggerChangeCbk` | `a8789d1380.js@111235` |
| that callback is **deferred** (`Promise.resolve().then`) and cancellable (`task.canceled`), and the React rebuild is **key-gated** | `88018/f673cd6624.js@187799` |
| a span's text is written only when its `offset` changes or its op had `enter`; `offset` accumulates `op.insert.length`, and a MARKER OP HAS NO INSERT | `88018@15096`, `88018@3589` |
| `_forceRefresh(zoneId, lineIndexes)` is the only SYNCHRONOUS model→DOM push: clone the line, **re-key** it, clone `_node`, splice, `handleRefresh` → `setState` | `a8789d1380.js@120207`, `88018@188345` |
| the host calls it exactly once, for an iPad IME repair | `@101589` |
| a paragraph break is TWO cells: `insertEnter()` + `insertLineMarker(lineAttributes)` | `887104@87502` |
| `getModelText()` contains no `*` (non-text cells read as a space); `getText()` substitutes `*` then strips it when marked — it is the marker-free oracle | `@128998`, `@130667` |

That explains every symptom at once: text edits repaint when the op count changes (offset moves) and do
not when it doesn't; a marked line takes a `WrapperItem` branch whose key is a content hash, so the
re-key is what forces a remount; and `apply` alone never guarantees any of it.

0.14.5 acts on the code:

- **read** builds the document from `line.getText()` (marker already removed) per line, instead of
  `getModelText()` plus our own strip-one-character arithmetic;
- **every model write** is followed by `_forceRefresh(zoneId, [touched lines ± 1])`, clamped to the
  zone (the call has no null check and throws mid-loop on an out-of-range index);
- **a break** is `insertEnter()` + `insertLineMarker(attrs)` — the host's own two cells — then the
  refresh on `[line, line+1]`;
- every write reports `lark-refresh {zone, lines, keysChanged, domMatch, nodeLen}`: the key must have
  changed and the line's `_node.textContent` must equal the line's own `getText()`. "Did the view take
  the model" is now a measurement, not a hope.

209 + 26 tests green. What remains opinion-free: if `keysChanged`/`domMatch` come back short in live
use, the analysis's open questions (two kit copies, two zone renderers, wrapper plugins per business)
say exactly where to look next - and it lists what is statically unknowable instead of guessing.

**0.14.7: my verdict rejected every correct break, and my self-check read a stale object (live, 01:30).**

Two numbers from the first run on the new instrument, and both were ours:

```
lark-break   {"fixed":"mismatch-restored", ...}    every press
lark-refresh {"lines":[2,3],"keysChanged":0,"agree":false,"nodeLen":null}
```

1. **The verdict could never pass.** A break adds TWO model cells - `insertEnter()` AND
   `insertLineMarker(attrs)` - so "raw model text == our text plus one newline" is false even when the
   host did exactly the right thing. The court was wrong, not the host. The verdict is now the host's
   own terms: the VISIBLE text is our text plus one newline, the line count grew by exactly one, and
   the new line carries the source line's marker flag. Marker characters leaking into other lines,
   extra lines or lost text still fail all three, and the model is restored.
2. **The self-check read an object the host had already replaced.** `_forceRefresh` splices cloned
   lines into the CONTENT STATE's zone; the `zone` we captured earlier is not it, so keys compared
   equal and `_node` was null - which read as "the host refuses to render" when it said nothing at all.
   Keys are now read from `content.getZoneState(zoneId)` after the call. `keysChanged > 0` is the one
   signal only that call can produce; whether the text agrees is judged by the next read and by the
   adapter's verify-after-write.

Also corrected: the status line said "o/O is off on this host until the line break is model-native",
which described the old ban rather than what happened. It now says the break could not be verified and
that the document was left alone.

Lesson worth keeping: **a verification is a claim about the host, and a wrong verdict looks exactly
like a broken host.** Both numbers above were the instrument, not the subject.

**o/O WORKS: the host's own break, the host's own refresh, the host's own caret (0.14.7, live 01:36).**

First correct `o`/`O` on Lark, after two evenings. The proof, from the beacon log:

```
01:36:07 lark-break   {"fixed":"ok","offset":49,"via":"delta-ctor","refreshed":true,"ourLines":7,...}
01:36:07 lark-refresh {"zone":"0","lines":[4,5,6],"keysChanged":3,"agree":true}
01:36:21 lark-break   {"fixed":"caret-ok","want":62,"got":{"start":62,"len":0}}
01:36:24 lark-break   {"fixed":"ok","offset":54,...}   + caret-ok 62
```

Three independent facts, per gesture:

- **content**: `insertEnter()` + `insertLineMarker(attrs)` in the model, and the settled VISIBLE text is
  exactly our text plus one newline with the line count up by one;
- **view**: `_forceRefresh(zoneId, touched lines)` re-keyed every line it was given
  (`keysChanged: 3` of 3) - the host's own synchronous model→DOM push;
- **caret**: written as a model position, read back identical (`want 62 == got.start 62`).

It repeated across presses (offsets 49, 54, 55), so it is the mechanism and not a lucky run.

**What it took, in order, and none of it was a hack:** read the host's render path from the containers
(the previous entry), use the host's structural op rather than a text newline, then call the host's own
line refresh, and write the caret in the same coordinates. Four things I had wrong along the way, all
mine: the marker character read from `getModelText` instead of `getText`; a verdict that a correct break
could never pass (two cells, not one); a self-check reading a zone object the host had already replaced;
and an enable switch that made a working mechanism look banned.

Status: Lark now supports navigation, insert, delete (cross-line included), registers, visual, `:q`, and
`o`/`O` - all as model writes through editor-kit's own pipeline.

**0.14.8: the model lags the DOM by a debounce, and the host flushes before it applies (live, 01:49).**

The last refusal ("the line break could not be verified") was not a verdict about the host at all. The map
at that moment:

```
zoneCount:1   raw:"\n" (1 char)   dom:"24小时内回应，哪怕先发个"收到"" (17 chars)   agree:false
```

and later, a model holding the last four lines of a seven-line draft. That is the host's **debounced
input queue**, straight from the source:

```js
new InputModel(editor, { debounceFlush })        // keystrokes merge into a queue first
_handleContentWillApply() { this.inputModel._flushInput() }   // flushed before any apply
_flushInput(t) { … this.timeout && (… this._doInput(FlushInput)) }   // no-op when idle
```

So for a short window the DOM holds what the user typed and the model does not. A command pressed
inside that window computed its ranges against a stale document, the two rulers disagreed, and we
refused with a message that was true but useless.

0.14.8 flushes first, the way the host does: `flushPendingInput(host)` before every read and every edit.
It is cheap (nothing happens unless a flush is pending) and it returns early during IME composition.

Pinned by `/larkmodel?lag&clean`: a fixture whose model deliberately lags the document until
`_flushInput` runs. A break pressed inside that window now lands on the typed text (`aaa / bbb` +
`O` → `aaa / '' / bbb`), and the beacon says `ok`.

Also: the earlier refusal paths in `insertParagraphAt` no longer refuse silently - `no-model` and
`no-agreement` (with both texts) are reported, because "true but useless" is what cost this round.

Test count 214 / 0.

**0.15.0: the composer is not the document — a quoted reply is chrome (live, 2026-12-12 11:26).**

`o`/`O` "regressed" twenty minutes after the 01:36 proof and the overnight note blamed the 0.14.8
flush. The beacon log says otherwise, and it says it arithmetically. Every `no-agreement` refusal
that night was `dom = quote + model`, to the character:

```
02:00:00  model This/is/a/test.  (4 lines)   dom 9 = quote 5 + model 4
02:00:32  model aaa/bbb/ccc      (3)         dom 8 = quote 5 + model 3
02:01:23  model this/is          (2)         dom 7 = quote 5 + model 2
11:26:38  model this/is          (2)         dom 7 = quote 5 + model 2
```

The quote was the message he had just sent at 01:59 and was REPLYING to. Every test before 02:00
was in a composer with no quote in it, which is the whole of the "regression". 0.14.8 changed the
REPORT, not the condition: `agreesWith(zone, raw, dom.getFlatText(el))` was byte-identical to
0.14.7's. A new diagnostic that finally printed both texts is not a new defect.

**The mistake was ours and it was old**: `getFlatText(el)` was treated as "the field's text". It
is "everything the editor root renders" - the draft AND chrome that belongs to no draft: a
quoted-reply preview (whole lines, above the cursor) and, in an earlier case, an `@mention` atom
(the model holds placeholder spaces where the DOM holds text).

The host already knows the difference. From `common/529c108be6.js` in `main-window.asar`:

```js
// zone state
getContainer() { return this._node }
getNode()      { const e = this._node.childNodes;
                 return Array.from(e).filter(n => !(n instanceof Element && n.getAttribute(NON_LINE))) }
getModelText() { return this.lines.reduce((acc, l) => acc + l.getModelText(), "") }
```

`getNode()` is the zone's own LINE LIST, filtered by the host's own "this is not a line"
attribute. That is the DOM side of every comparison from now on. `getFlatText(el)` stays only as a
fallback for a build that exposes no line list.

**Consequences, in order of how much they cost:**

- **The agreement gate can pass in a reply**, so `o`/`O`, `x`, `dw`, `dd` and typing work there.
- **The buffer is the draft again.** Falling back to `dom` while the model disagreed fused the
  quote into the engine's document (measured 02:00:12: buffer
  `This / '' / is / a / test. / this. / is. / a. / test.`), which is why the follow-up `dd` was
  refused at offset 30..34 - it was addressing a document that does not exist.
- **One measured number reconciles the two flat spaces.** `chrome` = the flat offset of the zone's
  first line inside the root, measured with `flatOffsetAt`, refreshed by every read. The buffer's
  offsets are root offsets minus chrome; every DOM write adds it back (`place`, `project`,
  `snapRange`, `snapInsert`, `caretRect`, `rangeRects`). It is 0 in every composer without chrome,
  so an ordinary field pays nothing and behaves exactly as before.
- **The map now prints the answer**: `own` (the zone's lines), `ownLen`, `lineNodes`, `chrome`, and
  per line its `_node` text next to its model text. The next ambiguity is one run away, not two
  evenings.

Pinned by `/larkmodel?quote=<text>&clean` (unmarked and `&marker`): the root carries the quote and
the zone does not, the read is the draft, a break lands with its marker copied, a delete leaves the
quote rendered, and `place`/`cursor` round-trip a buffer offset through the chrome. `/larkmodel?quote&nonode`
keeps the old behaviour visible on purpose: with no line list there is nothing to compare against
but the root, and the gesture still refuses and says so.

Also in this version: the fixture can now carry a marker onto the line a break creates (a Set, not
"line 0"), because the host does that - measured 01:36, `markers` 10 → 11 across one `o` - and the
break verdict checks it.

Test count 232 / 0.

**And the full gate had been red since 0.14.1, hidden by running one suite.** `waitFor` was changed
to THROW on timeout (0.14.1, `b0b6c75`) - the right change, since a timeout is not a value. But
`extension-e2e`'s `focusAndAttach` returns a boolean that four call sites assert is `false`, for
sites the deny list excludes; a throw there fails the test before the assertion can judge it. Nobody
noticed because every session since ran `test:ce` (the suite being changed) and never `test:all`.
`focusAndAttach` now catches the timeout and lets the boolean carry the verdict. A hardening that
changes an interface has to be swept for the callers that relied on the old contract - including the
ones that relied on it being WORSE.

**0.15.1: `o` and `O` are the same gesture — the VERDICT was what differed (live, 2026-12-12 15:34).**

First live run of 0.15.0: `O` worked, `o` did nothing at all. The beacon answered in one press, with
the fields 0.15.0 added for exactly this:

```
o  offset 3  sameText:true  grew:true  linesWas:4  linesNow:5  newMarked:true  wantMarked:false
             rawNow "aaa\n*\n*bbb\n*test\n*ccc\n"
O  offset 8  fixed:"ok"
```

The content was EXACTLY right and we restored it. `o` and `O` are the same call at different
offsets - a break at a line START for `O`, at a line END for `o` - so the difference was never in
the mechanism. It was the verdict's marker claim: "the new line carries the SOURCE line's marker".
The host does not copy it, it CREATES one for the line the break produces. A composer's FIRST line
has no marker, and `o` on that line was therefore reported as a mismatch - `newMarked:true,
wantMarked:false` - on every press, while `O` inside an already-marked line agreed by accident.

Two corrections:

- The claim is now about the PAIR the split produces, because which of the two lines is the created
  one depends on where the break is: at a line START the content moves down and the created line is
  AT the split index; at a line END it is AFTER it. Predicting the index was the second mistake, and
  the `O` case in the new fixture caught it immediately.
- Only a DROPPED marker is a defect. A marker the host ADDS is its own structural treatment: if the
  source line had one, the pair must still have one; if it did not, anything goes.

Pinned by `/larkmodel?lmkrnew&clean`: an unmarked first line and a host that hands a non-empty
`getLineAttributes().toMap()` to `insertLineMarker`, so a break at the end of line 0 creates a
MARKED line - the shape that failed live. The same fixture pins `O` at a line start.

The fixture also had to stop lying: `setLines` now resets the marker set (a replaced document has no
history) and the marker character is stripped from EVERY marked line, not just line 0 - the stale
set put a literal `*` into the document (`**bbb`) on the second edit. The `?leak` mode is
unaffected on purpose: a literal `*` on an UNMARKED line is content, and that is the defect it
exists to catch.

Test count 239 / 0.

**0.7.0 engine / 0.16.0 lark: an atom cell is a caret, and a write must land in BOTH places.**

Two things that make the harness unusable for daily driving rather than merely limited. Both were
named by Edward on 2026-12-12 as feature-breaking, and only one of them needed a live run.

**1. A write the screen does not show is not a write.** Live 01:59:24: `dd` on the whole draft emptied
the MODEL (`"*\n"`) while the document kept `This / '' / is / a / test.`, and from that press on EVERY
command refused - the composer was dead until it was reloaded. The host had accepted the change in its
model and never repainted it; our read then preferred the view, so the two rulers disagreed forever.

`settleWrite` now runs after every model write and judges the pair, not the model alone:

- both sides show the edit -> done (the normal case, unchanged);
- the view has it and the model does not -> repair the model silently (`reseedModel`, the host's own
  `setText`), the user sees the edit either way;
- the model has it but the view is still showing the document as it was BEFORE -> the host refused to
  repaint. Put the model back on what the user can see, report `write-reverted`, and refuse the edit.
  A dropped edit is recoverable; a split pair is not.

Pinned by `/larkmodel?splitwrite&clean`: the host accepts the next edit and does not repaint it, then
behaves normally again. The test asserts the write is refused, the document is unchanged,
`healed:true`, and that the VERY NEXT command works - which is the property that was broken.

**2. An atom cell is a caret, not a selection (Edward's rule).** Lark will not let an @mention be
edited character by character: when the caret enters the cell the host selects the WHOLE cell. Our
engine reads any host selection as visual mode, so every cursor step across a mention entered visual
and the next command broke.

The rule, as given: a selection that is EXACTLY one atom cell is the caret; a selection LARGER than
that is the user's own and still goes visual. Implemented as `atomCovering(el, from, to)` on the
driver - tested against the DOM's own atom span, BEFORE any model/marker/chrome arithmetic, because
"is this exactly one cell" is a question about the DOM and its answer is exact there. Both drivers
implement it (`dom.atomicSpans` gains `[data-meta-block-props]`, which is how editor-kit marks a
mention cell: `s.setAttribute("data-meta-block-props", "mentionBlock")`).

Two details that matter:

- the caret is placed at the atom's FIRST buffer position, and the selection is deliberately NOT
  written back: the host already has that cell selected, and answering its own selection with another
  one is the loop that cost 0.10.8. The range is recorded as expected instead, so the echo is a no-op.
- the broader "the model holds placeholder cells where the view holds a name" divergence is NOT fixed
  by this. Motions across a mention are still arithmetic between two rulers; the map now reports a
  line's own leaves (`leaves:[{n,t}]`, first two lines) and re-reports itself whenever the field holds
  an atom, so the shape arrives from ordinary use instead of a special run.

Also: `tools/check-fixture-literals.mjs`, wired into `test:ce` and `test:all`. The fixture host is one
template literal, so a backtick inside a comment there ends the string and the rest of the comment is
parsed as code - four times in one day, each arriving as `SyntaxError: Unexpected identifier 'dd'`
after a build stamp. The guard names the truncation line in one second.

Test count 247 / 0.

**0.17.0: an atom is ONE character — and that is why `dd` failed everywhere (live, 2026-12-13 00:33).**

Edward: "dd doesn't work anywhere, not only the last line." The beacons answered with the bytes:

```
view : test @Lifu Tang test        (od: t e s t _ @ L i f u ... )
model: test   test                 (od: t e s t SP SP SP t e s t)
```

**A mention is ONE model cell** - ten rendered characters are one cell. So the model and the view do not
differ by a prefix (that was the quote); they differ INSIDE the document, once per atom, and every
offset after a mention was wrong. The rulers then disagreed about the whole document, `readBoth` chose
the view, `applyRange` found `!ruler.model` and refused:

```
00:33:19  edit-refused  from 0 to 15   (a `dd` on LINE 1, with the mention on line 2)
          lark-range    why model-refused
```

Every edit in that field was refused, whatever line it was on. The earlier "dd poisons the composer"
and this "dd doesn't work anywhere" are the same document-wide disagreement seen from two sides; the
0.16.0 pair check turned the poison into a refusal, which was correct and not enough.

The fix is a mapping, not a rule:

- **the DOM side of every comparison collapses an atom to ONE character** (`textOfBlock(..., {atomsAs})`,
  `zoneDomText`), because that is what the model has;
- **`measureAtoms` builds the piecewise buffer <-> root map**, in both directions, refreshed by every
  read next to the chrome: an atom is `[start, start+1)` in the buffer whatever its rendered width, and
  a position inside an atom belongs to the atom's start;
- every DOM-facing call goes through it: `cursor`, `place` (the caret hint), `offsetAt` (a click),
  `project`, `caretRect`, `rangeRects`, and `atomCovering` (Edward's visual-mode rule, now in the same
  space).

Two consequences worth stating:

- `snapRange` / `snapInsert` become IDENTITY on this driver: with an atom at one buffer character, no
  range boundary can fall inside one, so there is nothing to snap. They stay total because the engine
  calls them.
- the buffer shows one space where the user sees a name, so `w`/`e` treat a mention as a single
  word-ish character. That is the honest model: the mention is one thing, and an edit on its one
  character is the host's own whole-cell edit.

Pinned by `/larkmodel?atom&clean`, which is the live shape: `test @Lifu Tang test ` rendered against
`test   test ` in the model. The suite asserts the document reads `test   test \nsecond` (19
characters, one of them the whole mention), the rulers agree, **`dd` lands on a line in a draft that
contains a mention**, `x` on the cell deletes exactly the cell, and the caret round-trips across the
atom in both directions.

Test count 256 / 0.

**0.17.1: the refresh window came from the document AFTER the write, and a late revert had no healer.**

Two defects behind "the first `dd` deleted the line but the host rejected it, then `dd` never worked
again" (live 2026-12-13 01:08:52, on 0.17.0):

- **The refresh window was computed POST-edit.** `refreshLines` re-read the model AFTER the change and
  mapped the caller's PRE-edit offsets through the new ruler. For a `dd` that is meaningless: the
  document is shorter, the line indexes have moved, and with markers the mapping is off by one per
  line - so the host was asked to rebuild the wrong lines, the view kept the deleted line, and the
  model dropped it:
  `edit-reverted {from:4,to:8}  prev "aaa\nbbb\nccc"  actual "aaa\nbbb\nccc"` while the model held
  `"aaa\n*ccc\n"`. The window now comes from the PRE-edit text (`lineWindow`) - a line index counts the
  same in every ruler, so it needs nothing from the host and cannot go stale, with or without markers -
  and only the CLAMP comes from the document as it is now.
- **A late revert had nobody to heal it.** `settleWrite` judges the pair immediately after a write. A
  host that repaints and THEN puts its own document back reverts asynchronously, and the only witness
  is the adapter's 80 ms / 1200 ms verify. That path adopted the host's text into the buffer and left
  the MODEL holding the edit - the split pair, which refuses every later command. The adapter now
  calls `driver.reconcile`, which re-seeds the model from the document the user is looking at
  (the same `reseedModel` the immediate path uses), so the very next command works.

Pinned by `/larkmodel?clean` + `makeStale()` + `reconcile`: the model that kept an edit the screen
dropped is healed, the rulers agree, the next delete lands, and the beacon says `reconciled healed:true`.
Also pinned: the driver exposes `reconcile`.

Test count 262 / 0.

**0.17.2: the atom collapse only worked when the host exposed a line list.**

Edward: "when the input box contains an at-mention, any deletion is broken - dd, dw, even a single x".
The beacon had it in one press:

```
lark-range {"why":"stale-model","from":3,"to":4,"len":1,
            "model":"Thtestis is a test   \n",        <- one cell for the mention
            "dom":"Thtestis is a test @Lifu Tang ",   <- the rendered name
            "own":null}                               <- NO LINE LIST
```

`own: null` is the whole story. 0.17.0 collapsed an atom to one character only in `zoneDomText`, which
reads `zone.getNode()` - the host's own line list. This composer does not expose one, so the DOM side
fell back to `getFlatText(el)`, which still carried the whole rendered name: the rulers disagreed by
nine characters, `readBoth` chose the view, `applyRange` found `!ruler.model` and refused EVERYTHING -
`x`, `dw`, `dd`, nothing to do with which line or how big the range was.

- **The collapse is now available on the root flat text too** (`getFlatText(el, { atomsAs })`), and
  every comparison uses the model's view of an atom: `readBoth`, `zoneOf`, `settleWrite`,
  `insertParagraphAt`, and the map's `dom` field.
- **`measureAtoms` runs whenever there is a zone, not only when `ownDom !== null`**: chrome and atoms
  are properties of the COMPOSER, not of whether this build exposes a line list. Measured only inside
  that branch, a host without `getNode()` also lost the buffer<->root map, so the caret and every click
  in a draft with a mention were arithmetic between two rulers again.

Pinned by `/larkmodel?atom&nonode&clean` - the live shape: no line list, a mention in the draft, the
document reads `test   test \nsecond`, the rulers agree, `x` deletes exactly the cell, `dd` lands.

Also, the fixture guard grew a second rule after that same evening: **an escape inside a fixture
COMMENT is code**, because the template is evaluated before the browser sees it. A `\n` written in a
comment becomes a real newline, ends the comment, and the rest of the line is parsed as JavaScript -
a syntax error in a file that parses perfectly as source. That is the same hazard as a backtick, and
`tools/check-fixture-literals.mjs` now names the line for both.

**0.17.3: an atom is one character, and it is NOT BLANK.** (live, 2026-12-13 02:02)

Edward: "any deletion removes the at-mention block, but at least all editing operations continue
working." The second half is the atom collapse from 0.17.2 doing its job. The first half is the model's
own cell: a mention's cell reads as a SPACE (`"test   test "`), so a buffer built from the model alone
makes a mention look like a gap - and every motion that treats whitespace as a boundary (`dw`, `dW`,
`db`, `dap`...) deletes straight through it. The engine was not deleting the mention; it was deleting
what it believed was empty space between two words.

The buffer now shows each atom as **U+FFFC** (object replacement): one column, not blank, the standard
character for a plain-text projection of an object.

- the DOM side collapses an atom to the same character (`ATOM_VIEW`), so the rulers still agree;
- the MODEL side is stamped BY POSITION (`stampAtoms`) at the offsets `measureAtoms` already
  measured - one character either way, so **not a single offset changes** and the write path needs
  nothing;
- `agreesWith`, `readBoth`, `settleWrite` and the stale report all speak that one character.

Pinned by `/larkmodel?atom&clean`: the document reads `test <FFFC> test`, a five-character delete at
the start of the line removes exactly five characters and leaves the cell, and `x` on the cell still
deletes the whole mention (which is the host's own whole-cell edit, and correct).

Test count 277 / 0.

**0.17.4: never write the buffer back over a mention.**

Edward, after 0.17.3: "at-mention becomes ￼ this time." My own stamp leaked into the WRITE path.

The heal (`reseedModel`, called by `settleWrite` and by the adapter's late-revert `reconcile`) puts the
model back on what the user sees by calling the host's own `setText`. The text it was given is
`driver.read`, which now shows an atom as U+FFFC - and the host's model keeps a CELL for a mention, which
no string can express. So a heal on a document containing a mention wrote a literal ￼ into the user's
draft: the mention was destroyed, by us, while "repairing" it.

The rule now: **`reseedModel` refuses when the composer holds atoms**, reports `atom-document`, and never
touches the host. Losing a heal is recoverable (the edit is dropped and the next read still works off the
host's own document); writing a placeholder into somebody's message is not.

This is the second time one character has had two meanings in this driver - `ATOM_CHAR` in the buffer is
a READING, and the model's own cell is the WRITING. Keeping them apart is now stated where the write
happens, not just where the read does.

Pinned by `/larkmodel?atom&clean`: `driver.reconcile` on a draft with a mention returns false, reports
`atom-document`, leaves the host's document free of U+FFFC, and leaves the mention element in place.

**0.17.5: the root can hold the document TWICE — o/O was refusing on a replaced render.**

At-mention and `dw` were confirmed working, and `o`/`O` was the last blocker. The beacon showed why:

```
model : "is a test\n*aaa   test\n*cc\n*"
dom   : "is a test\naaa ￼ test\ncc\n\nis a test\naaa ￼ test\ncc\n￼"     own: null
lark-break {"fixed":"no-agreement", ...}
```

The document is in the DOM TWICE. A host that replaces its rendered tree leaves the old one in place, so
with no line list (`own: null`) the DOM side came from the ROOT, which returned both copies; the rulers
could never agree and every `o`/`O` refused.

- **`looksDoubled(own, dom)`: if the DOM holds our document and then our document again, the model is
  still the document** - a user cannot produce that shape, because then the model would hold it twice
  too. `agreesWith` and `readBoth` accept it (`dom-doubled` in the beacon) and edit the model.
- **`zoneDomText` falls back to the host's per-line nodes** (`line._node`) before it gives up and reads
  the root: each line points at the node rendering it, which is exact and immune to a leftover render.

I tried trusting the model whenever the zone was container-resolved and REVERTED it: a stale zone can
render into the same element (that is the 0.12.1 bug), and the fixture's three-zone document caught it
immediately. The detector has to be about the SHAPE of the disagreement, not about who is asking.

Pinned by `/larkmodel?doubled&clean`: the root renders the document twice, the document we edit is the
model's once, the rulers agree, and `o` lands with `dom-doubled` in the beacon.

Test count 287 / 0.

**0.17.6: the buffer's placeholder must never be WRITTEN — anywhere.**

Edward: "ggdG gives me ￼". The beacon:

```
edit-reverted {"from":0,"to":14,"prev":"a\n￼ \ntest\n\naaa","next":"","actual":"￼"}
lark-range    {"why":"reconciled","healed":true,"len":1}
```

The 0.17.4 guard was not enough, and the beacon shows exactly why: it refused when the DOM still held an
atom, but a `ggdG` makes LARK DELETE THE CHIP while the buffer keeps reading U+FFFC. The measured atom map
was empty, the re-seed's text still contained the placeholder, and it was written into the draft as
content (`actual:"￼"`, then the heal reported success).

Two rules, both about the same asymmetry:

- **a re-seed is refused when its TEXT contains `ATOM_CHAR`**, not only when the composer still holds an
  atom - after a delete-everything the map is empty and the text is the only witness;
- **an insert is refused when its text contains `ATOM_CHAR`** (`hasAtomChar`), because `p` after yanking a
  line that held a mention carries the placeholder in the register and typing it would put a ￼ in the
  draft.

A buffer character is a READING. It may never become a WRITE. That is now enforced at all three write
sites (`reseedModel`, `insertTextAt`, `insertWithBreaks`), and each refusal reports why.

Test count 292 / 0.

**0.17.7: a literal U+FFFC in the document is CONTENT, not our stamp.**

After 0.17.6 the field went dead in one draft. The beacon:

```
stale-model {"model":"aaa\n\n￼   \nccc\n\n\n","dom":"aaa\n\n￼   \nccc\n\n￼"}
reconciled  {"why":"atom-document","healed":false,"len":16}   ... then every edit refused
```

That draft carries LITERAL U+FFFC characters - damage from the 0.17.5 build, when the heal wrote the
placeholder into it - and the model had lost a trailing mention besides. The document itself is damaged;
no code can infer what those characters were. But the guards made it worse: they refused every re-seed
whose text contained U+FFFC, so a document that legitimately holds one (damaged, or pasted) could never
be edited again.

`writesStamp(node, text)` tells the two apart by asking the MODEL: at each position where the text holds
U+FFFC, the host's own text either holds the same character (content - safe to write) or does not (our
stamp - never write it). It gates both the re-seed and the inserts.

So the rule from 0.17.6 survives - a buffer character may never become a write - without making a
damaged draft uneditable. The corrupted characters still have to be removed by hand: that is text now.

Test count 295 / 0.

**engine 0.7.1 / lark 0.17.8: when the host throws the composer away, let go of it.**

Edward: "clearing the edit window still damages the whole widget. Lark creates a new one." and then
"sometimes 'the editor refused to edit', then duplicate a new widget."

That is the duplicated-edit-box failure this codebase has known about for a while, finally reached in the
composer people use all day: Lark REPLACES the composer element when the input is cleared (and around
some refusals). Our adapter stayed alive on the discarded node, because the only test it had was
`isContentEditable` - which a DETACHED node still reports. So the badge stayed on the ghost, our key and
selection hooks kept answering for a tree nobody renders, and the host then grew a second widget beside
the one we were still driving.

Two rules, one at each layer:

- **the adapter lets go when its element leaves the document** (`_isOurs()`: `isContentEditable &&
  isConnected`), checked before anything else in `_onSelectionChange` and `_onKeydown`. A hook that keeps
  answering on a dead node is half of the duplicate;
- **the harness sweeps its handles on every attach** (`sweepDetached()`): any field no longer in the
  document is destroyed and dropped from `active`, so the new composer is attached cleanly by the normal
  focusin path instead of competing with a ghost.

Deliberately NOT done: guessing the host's teardown from timers or mutation observers. A replacement
always ends with focus going into the new element, and that is the signal we already have.

Pinned on the shared fixture: a live field reports `_isOurs()`, removing it and firing the selection
event destroys the adapter, and `_isOurs()` then says no.

Test count 298 / 0.

**engine 0.7.2 / lark 0.17.9: "disposed" is not "detached" — ask the host.**

Edward: "ggdG still puts me into a disposed text area." The 0.7.1 fix used `isConnected`, which is the
wrong test for this host: **Lark disposes the composer by dropping its zone from the content state and
leaving the element in the page**. Still connected, still `contentEditable`, and completely dead - so the
adapter held on and the user typed into a corpse.

Only the host knows, so the driver answers: `isLive(el)` walks the content state and asks whether any zone
still has this element for a container.

- `isLive` is part of the driver surface: the plain driver returns `isConnected`, the Lark driver asks the
  zone state. `_isOurs()` uses it after the cheap checks.
- **A host with no zones is NOT a disposed composer** - it is a build that exposes `insertData` and no
  addressable model (the shared fixture is exactly that, and it caught this on the first run). Only a host
  that HAS zones, none of them this element, has thrown the field away.

Pinned twice: on the shared fixture a live field reports `_isOurs()` and dropping the element makes it
die; on the Lark fixture `driver.isLive()` is true, and after the host drops the zone (element still
attached) it is false.

**engine 0.7.3 / lark 0.17.10: `:q` scrubs, and a break may not eat a mention.**

Edward, on the poisoned draft: "scrubbing the broken widget is a good idea. But I don't want a separate
command. Could :q do it?" Then: "using `o` on the very last line breaks the whole widget; other lines are
fine. `O` is always OK."

- **`:q` scrubs on the way out.** Releasing a field with our buffer's placeholder in it is not releasing,
  it is abandoning: the user is left with characters nobody can edit. `releaseField` calls
  `driver.scrub(el)`, which removes U+FFFC and reports — through the host's `setText` when the zone is
  alive, on the dead box itself when the host has already disposed it (and then it says `disposed`, so
  nobody believes a repair happened). Removing the placeholder can cost a real mention its cell; that is
  the price of a document that was already damaged, and the report carries `removed`.
- **A break must not eat a mention.** `o` at the END of a line holding a mention lost the cell in the model
  while the view kept the chip (`model "aaa\n*\n"` against `dom "aaa\n￼"`) — and that disagreement is what
  leaves the widget unusable. The verdict now counts atoms across the break and refuses when the count
  changes, and the mismatch repair refuses to `setText` over a document that holds one at all.

Still open, and asking rather than guessing: `o` on the last line is reported failing while `O` never
fails. `O` always breaks at a line START (always expressible); `o` on the last line breaks at the END of
the document, which is the one position the host's clamp cannot express. That is the next shape to chase,
and it is worth knowing whether the failing line held a mention or not.

**0.17.11: `o` on the last line — the host needs its own APPLY TYPE.**

Edward: "in my previous test I didn't test mention cell at all. I simply test 'aaa', then 'o'. Opening a
new line on a single line text breaks the whole widget." and then, correctly: "The host definitely allows
empty line at the end."

My refusal was the wrong answer, and the cause was in our own write. The app's Return handler is
`content.apply(changeset, {type:"doReturnKey"})` — the TYPE is part of the contract, not decoration: it is
how the editor knows a line it did not have before is a paragraph break the user asked for, including the
trailing line that `o` on the LAST line creates. We called `content.apply(cs)` bare, so the content landed
and the host later judged its own model inconsistent and threw the composer away.

`applyStructuralBreak` now applies with `{type:"doReturnKey"}` (falling back to a bare apply if this build
rejects the option), the end-of-document refusal is gone, and the beacon reports `atEnd` so the two shapes
are distinguishable in the field.

The verdict also gained an atom-count claim this round: a break that loses a mention cell is a mismatch,
and the mismatch repair refuses to `setText` over a document that holds one (a text repair destroys the
cell).

Pinned by `/larkmodel?lmkrnew&clean`: `o` at the end of a one-line draft returns true, the HOST's model
grows the trailing marked line (`"aaa\n*\n"`), the buffer still reads one line, and the fixture records
`apply-type:doReturnKey`.

Test count 309 / 0.

**engine 0.7.4 / lark 0.17.12: the empty-state hint is not an atom (and `:q` works).**

Edward: "Even `0d$` wedges the widget. But the good news is, `:q` works." Two threads in one line.

- **The hint was being counted as an atom.** When a composer is emptied, Lark renders its hint through a
  node that is not editable either - and our atom detection took that for an @mention cell, so the field
  read as a single `U+FFFC` (`dG` on "aaa" left `actual:"￼"`). That manufactured the very ￼ we have been
  chasing, and it then made the rulers disagree and every later edit refuse. `atomicSpans` now skips a
  candidate whose text IS the container's `data-placeholder` value - the hint's own text is the test.
- **The break verdict counts MENTIONS, not every indivisible node** (`[data-meta-block-props],
  [data-mention]`). Counting the hint made a correct `o` at the end report `atomsKept:false` on a draft
  with no mention in it, so the gesture refused itself.
- **`harness-sweep`** is reported whenever a handle is released because its field left the document, with
  the number still live and what has focus: a replacement is the shape that used to leave a ghost, and
  "did the harness notice in time" is the only thing worth knowing about it.

Still open and honest: `o` at the end of the last line, `dG` and `0d$` all END AT THE DOCUMENT END, and
the host still disposes the composer for some of them. `o` no longer wedges it - it is refused when the
verdict cannot confirm the result - and `:q` now hands a damaged field back clean. The next step is to
read the harness-sweep/lark-focus pair after one `dG` and see whether Lark built a replacement that never
received focus.

Test count 309 / 0.

**engine 0.7.5 / lark 0.17.13: content-less is not content.**

`dG` still wedged the widget after the hint was excluded, and the beacon said why:

```
edit-reverted {"from":0,"to":4,"prev":"this","next":"","actual":"￼"}
```

`actual` is what `read` returned - one U+FFFC - so an "atom" with no text was still being collapsed. It is
the **padding an empty composer gets**: a non-editable wrapper holding a real `<br>`. `textOfBlock` and
`atomicSpans` now require an atom to CONTRIBUTE something (`atomContributes`: an `img`, or non-empty text),
so layout padding is layout in both rulers and an empty field reads as empty.

This is the third time one character has been manufactured rather than observed in this driver: our stamp,
the host's hint, and now its padding. The rule they share is worth keeping: **a reading may not invent a
character that has no content behind it.**

Pinned by `/larkmodel?padempty&clean`: an empty field padded with a non-editable wrapper reads as `""` and
the rulers agree.


## One engine: a Rust core shared by jsbarevi and OpenCode (2026-12-21)

**Decision.** The engine is the Rust crate `crates/vim-core` in this repo, compiled to wasm
(`crates/vim-core-wasm`) for jsbarevi and used directly by OpenCode's composer Vim layer.
`src/engine/engine.js` is a thin JS facade over the wasm engine (UTF-16 <-> UTF-8 offset
conversion, host callbacks, host-facing `:e`/`:w`/`:q`/`:version`/`:file` ex hook); the old
JS engine implementation (`ex.js`, `registers.js`, `cursor.js`'s role in the engine) is
retired. `src/engine/buffer.js` stays as the adapters' host-mapping helper.

**Why.** Two engines drifted (the replace-mode caret fix landed twice, in JS and Rust).
One crate means one set of semantics, one conformance suite and one place to review
changes. The crate is MIT and lives in this repository so the open-source project is
self-contained; OpenCode's personal branch references it with a sibling path dependency
(`../../../jsbarevi/crates/vim-core`).

**How offsets cross the boundary.** jsbarevi's adapters use UTF-16 code-unit offsets; the
engine works in UTF-8 bytes. `crates/vim-core-wasm` converts at every entry/exit and in both
directions for `metrics`/`hscroll` callbacks; shared conformance fixtures pin multibyte
cursors and replace-mode edits.

**Shared conformance fixtures.** `crates/vim-core/conformance/*.json` are run by both the
Rust conformance test (`cargo test -p vim-core`) and the JS/wasm harness
(`test/run-engine-tests.mjs`); they include the replace-mode cases `THIS IS A TEST.` ->
`R` -> `this is a test.`, 15 Backspaces restore at caret 0, and multibyte replacement.
No replace-mode semantics changed in this migration; oracle disagreements stay parked for
the replace-mode decision pass.

**Host CSP matrix (measured 2026-12-21, Chrome 143 for Testing probe).**
`WebAssembly.instantiate`/`WebAssembly.Module` need `'wasm-unsafe-eval'` or `'unsafe-eval'`
in `script-src`.
- Chrome MV3 extension content script: allowed with manifest
  `content_security_policy.extension_pages: "script-src 'self' 'wasm-unsafe-eval'; ..."`;
  the extension e2e suite (83 assertions) passes with the embedded wasm module.
- OpenCode web: allowed (`packages/cli/src/services/web-ui.ts` CSP includes
  `'wasm-unsafe-eval'`); the PWA Playwright Vim suite passes.
- Claude Code webview: **blocked** (`script-src 'nonce-{{NONCE}}'` has no wasm token).
- Codex webview: **blocked** (`script-src <cspSource>` has no wasm token).
- Lark: **allowed** (live probe 2026-12-21 on Lark 8.0.18 / Chrome 147: the
  messenger-chat shell reported `module: ok`, `instantiate: ok`; the page permits
  WebAssembly even though `new Function` is refused).

Decision (2026-12-21): Claude and Codex webviews get the single narrow
`'wasm-unsafe-eval'` token added to the generated webview `script-src` template via
`../bin/chat-webview-ext-patch` (Claude `extension.js` chat-panel CSP, Codex
`out/extension.js` `Vle` CSP builder). The patch is integrity-marked, backed up,
verified and restorable; it does not enable `eval`/`new Function`. Fixture probes with
the exact patched policies report `module: ok`, `instantiate: ok`; the unpatched
policies report blocked. The old JS engine is not kept as a second implementation.

Devin Desktop uses the same wasm engine through `tools/devin-payload.mjs`; the Devin
payload's Slate gate is `[data-slate-editor]` with `.monaco-editor`/`.inputarea` refused
(see `test/devin-payload.mjs`).


## Replace mode decisions (2026-12-21)

Replace mode has its own decision pass because vim 9.2, nvi 1.81.6, and busybox 1.38.0
disagree on Enter, cursor movement, and deletion past the typed run. Every behavior below is
deliberate and pinned by oracle, conformance, or unit tests; the GitHub issue is
`edyfox/jsbarevi#1`.

### Enter replaces the character under the cursor (deliberate divergence from vim and nvi)

**Decision.** In replace mode Enter is a typed character: a mid-line Enter replaces the
character under the cursor with a newline (`\n` consumes one snapshot character); at EOL or
on an empty line it appends a newline; the cursor lands at the start of the new line;
Backspace after Enter un-types the newline and restores the replaced character (or removes
the appended newline). Two Enters replace two characters.

**Why.** Replace mode's contract is that each typed character replaces one character. vim
and nvi instead insert a newline and keep the character (measured on nvi 1.81.6, which is
vim-like), while busybox replaces the character. This is a deliberate break from the
vim/nvi majority, recorded here as our decision, not a bug. The snapshot reconstruction
already represented `\n` as a typed character; `apply_host_edit` now compares host views so
the extra line terminator from `from_field` no longer turns an EOL Enter into a foreign
rewrite.

**Test.** `oracle/cases/replace.json` busybox-only case, `replace-mode.json` Enter cases
(mid-line, EOL, Enter then typing, Enter then Backspace, two Enters), unit test for EOL
Enter through a real adapter-shaped host edit.

### Wrapping across line boundaries: h/l stop; arrows, BS, Space, and C-w/C-u cross

**Decision.**
- `h` and `l` never wrap in normal, visual, or operator forms.
- `<Left>` and `<Right>` wrap across hard line boundaries in normal/visual/operator forms.
  They use `CaretLeft`/`CaretRight` tokens so the adapter key map no longer collapses them
  to `h`/`l`; counts continue across the boundary.
- `<BS>` wraps left in normal/visual/operator forms (matching vim's default `whichwrap=b,s`).
- `<Space>` wraps right in normal/visual/operator forms (matching `whichwrap=s`).
- Empty lines are landing spots: the first press lands on the empty line, the next continues
  over it.
- Insert-mode arrows wrap natively in the host; replace-mode arrow moves count as cursor
  movement and finalize the current replace run.
- Insert-mode `C-w`/`C-u` cross line boundaries: at column 1 they delete only the newline
  (join the previous line and land at its end; trailing spaces on the previous line stay).
  A second `C-w` deletes the previous word; a second `C-u` clears the previous line. The
  insert-start wall while typed text remains is unchanged.
- Cross-line operator and visual ranges use ordinary charwise semantics: backward exclusive
  includes the wrapped target, visual inclusive includes both endpoints (recorded in
  `wrapping.json`).

**Why.** Native insert-mode arrow keys and Backspace already cross lines in the host, so
keeping every motion line-local produced two caret models. `h`/`l` have no native
counterpart and remain vi-pure; arrows/BS/Space/C-w/C-u follow their own wrapping rules.
Keeping `h`/`l` non-wrapping cost only two extra motion arms and a token-table change.

**Test.** `oracle/cases/wrap.json` (h/l stop and BS/Space wrap against vim),
`oracle/cases/backspace.json` (BS column-1 wrap), `oracle/cases/insert-backspace.json` (C-w
and C-u line crossing), `conformance/wrapping.json` (arrows, counts, empty lines, visual and
operator forms), unit tests for token mapping and shift motions.

### Cursor movement finalizes the replace run and starts a fresh one

**Decision.** Any actual caret position change in replace mode finalizes the current
`ReplaceSession` and starts a new one at the new caret over the current text. The old
snapshot is dropped: Backspace cannot recover characters replaced before the move. Applies
to arrow keys (including cross-line wrap), Home/End/PageUp/PageDown, Ctrl+arrow, mouse
click or tap, right-click caret moves, and host edits. Failed or no-op motions, selection
echoes, our own projection writes, and IME composition caret churn do not finalize. The
engine exposes `hostCaretMoved(text, offset)` for adapters and adapters track
compositionstart/compositionend so host caret syncs during IME do not split a run.

**Why.** Follows measured vim: `RXY<Left>Q<BS>` gives `XYcd` (Backspace restores the `Y` the
new run overwrote, not the original `b`), `RXY<Left><Right><BS>` gives `XYcd` (moving away
and back already finalized), and a failed motion (`RX<Up><BS>` on one line) still restores
`a`. Current-engine defects fixed: host caret sync used `setText` and left a stale session
so the next typed character inserted instead of replacing; visual entry left the session
alive.

**Test.** `replace-mode.json` cursor-move cases, conformance undo-split cases, unit tests
for `hostCaretMoved`, no-op update, and moving before typing.

### Undo grouping follows vim

**Decision.** A straight replace run is one undo step. A real cursor movement closes the
current undo block and the new run opens a new one. A failed or no-op motion does not split
undo. No custom grouping beyond vim's measured behavior.

**Why.** Measured: `RXY<Right>Z<Esc>u` gives `XYcd`, `uu` gives `abcd`; `RX<Up>Q<Esc>u`
restores `abcd` in one step.

**Test.** `replace-mode.json` undo-split cases; unit test checking two undo steps after a
host caret move.

### Replace-mode BS, C-w, and C-u past the typed run are wrapping cursor movement

**Decision.** Once the typed run is empty, `BS`/`C-w`/`C-u` become cursor movement and
never delete untouched text:
- `BS`: one insertion position left; from line start it wraps to the end of the previous
  line.
- `C-w`: reverse word/blank boundary (the boundary deletion would leave); from line start
  to the end of the previous line, then to the start of the previous word.
- `C-u`: line start; from line start to the end of the previous line, then to the start of
  the previous line.
- Line 1 column 1 is a no-op for all three. Movement without changing text is consumed by
  the engine so the host default never deletes untouched text (the old engine deleted
  characters back from the run start).

**Why.** Measured vim replace behavior: `jR<BS>Z` on `one\ntwo` gives `oneZ\ntwo`,
`jR<BS><BS>Z` gives `onZ\ntwo`, `jRXY<BS><BS><BS>Z` gives `oneZ\ntwo`,
`jR<C-w><C-w>Z` gives `one Zwo\nthree four`, `jR<C-u><C-u>Z` gives
`Zne two\nthree four`; line 1 column 1 cases are no-ops. This supersedes the old
"inert" divergence.

**Test.** `replace-mode.json` and `oracle/cases/replace.json` vim-only cases; unit tests
for typed-then-past-start Backspace and C-w/C-u wrapping.

### Visual mode entered from replace

**Decision.** Entering visual from replace (drag, Shift+arrow, Ctrl+A, double-click, host
selection) finalizes the current replace run, clears the replace session (badge shows
VISUAL), and remembers the replace origin. Leaving visual:
- Esc, bare click collapse, and host-native edits that finish the selection return to
  REPLACE with a fresh `ReplaceSession` at the resulting cursor over the current text
  (pre-visual snapshot is not recoverable).
- Visual change commands `c`/`s`/`C`/`S` enter plain INSERT and drop replace (vim behavior).
- Other engine visual commands follow vim's resulting mode (`d`/`x`/`y`/`r`/`~`/`p` return
  to NORMAL, dropping replace).
- Blur while visual keeps the existing rule: returns NORMAL.

**Why.** Visual mode is a temporary selection on top of replace; the origin restore keeps
replace as the mode you were in, while change commands remain explicit insert commands.
Adapters route selection return, `_afterHostEdit`, mouseup collapse, and selectionchange
through the engine's `visualReplaceOrigin` / `restoreReplaceFromVisual` helpers instead of
assigning `mode` directly.

**Test.** Unit tests for Esc restore, fresh-run typing, `c` to insert, `d` to normal, and
`restoreReplaceFromVisual`; adapter selection/click paths covered by the unit surface and
the conformance harness.

Test count: see the suite output at the end of the change (oracle differential 535 match,
0 differ; conformance fixtures 39 cases; unit 346 passed).

## Cursor host retired (2026-12-23)

**Decision.** Remove Cursor as a patched host from jsbarevi: delete `tools/cursor-payload.mjs` and
`test/cursor-host-payload.mjs`, drop the `cursor:payload` and `test:cursor` scripts and the Cursor
payload from `ship.mjs`, and stop building or listing it. The root repo deletes `bin/cursor-ext-patch`,
`config/cursor.json`, `docs/ext-injection/cursor.md` and its tests, and drops Cursor from the sweep
and from the chat-webview host selector.

**Why.** The company ended the Cursor subscription, so no active user can use the host. Its old
`Cursor — IDE + Agent` entry stayed in `ext-patch-sweep` as `NEEDS PATCH` and its payload/test/patch
chain was maintenance surface for an app nobody runs. History entries above that mention Cursor
are left as dated records; current tooling, config, tests and active docs no longer reference it.
