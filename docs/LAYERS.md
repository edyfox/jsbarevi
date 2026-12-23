# Layers: where the engine stops and the harness starts

Written 2026-12-11, because "engine" and "harness" were both in use for two different
cuts of this tree (`README.md` § Layout calls all of `src/` the engine; `docs/ENGINE.md`
§ 1 uses those words for Input Vim's layers). This file is the answer for **our** tree.

## The four layers

| # | layer | files | may know about | must NOT know about |
|---|---|---|---|---|
| 1 | **Engine** | `src/engine/` — `engine`, `buffer`, `cursor`, `registers`, `ex` | text, cursor, modes, undo, registers, options | the DOM, a host, a browser, the extension |
| 2 | **Host bridge** | `src/adapters/` — `textarea`, `contenteditable`, `contenteditable-dom`, `contenteditable-driver`, `caret`, `keys`, `clipboard`, `theme`, `highlight`, `session`, `focus-mode` | the DOM, the engine's public state | when it is loaded, who injected it, settings |
| 3 | **Attach + UI** | `src/entry.js` — `attach()`, badge, status line, `:` line, theme sheet | layers 1–2, one element | the host's identity, settings storage |
| 4 | **Delivery** | `extension/` (content script, `escape-blocker`, `background`, `popup`, `sites`) + `tools/build-extension.mjs` | everything above, settings, injection seams | the engine's internals |

The line that matters is **1 vs 2**. The line that is allowed to churn is **2, 3, 4**.

## The rules

1. **The engine never touches a node.** Verified by grep, not by policy: no `document.`,
   `window.`, `globalThis.`, `navigator.`, `getSelection`, `execCommand` anywhere under
   `src/engine/`. It imports only from `src/engine/`.
2. **The engine never writes to the host.** It exposes `text`, `hostText` and `cursor`; the
   adapter diffs and applies. Anything host-shaped is a capability the host passes IN:
   `clipboard`, `viewport`, `metrics`, `hscroll`, `session`, `describeBuffer`, `onStatus`,
   `onScroll`.
3. **The adapter decides how, the engine decides what.** A host that needs a different way
   to make an edit supplies a **driver** (`src/adapters/contenteditable-driver.js`); it does
   not get an `if` in the engine, and it does not get a rewrite of the diff/verify policy.
4. **Delivery decides when and where.** Which fields, on which pages, after which injection
   seam, under which settings — all layer 4. If something in layer 4 needs a change in
   layer 1 to work, the seam is wrong; say so before writing the code.
5. **A host knob is either an option or a driver capability.** Never an ambient global read
   from the hot path. Host-specific glue belongs outside this repository; the public
   engine exposes only options and driver capabilities.

## Where an intrusive host harness lands

A host that wants to be less of a guest — applying edits through its own transaction
pipeline instead of `execCommand`, or a pre-load hook that owns the composer instance — is
**layer 2 (a driver) + layer 4 (delivery)**. The engine needs no change, and the
diff/verify/snapshot policy above the driver keeps working, because it only ever asks
"is the document's text what we said it should be".

The order that keeps this true: extract the seam as a pure refactor with every existing
test green, and only then write the host driver against a real consumer. Host-specific
drivers and their payloads live outside this repository.

## Test coverage per layer

| layer | what pins it |
|---|---|
| Engine | `test/unit.mjs`, `test/run-engine-tests.mjs`, `test/differential.mjs` (against real vim/nvi/busybox), `test/registers-matrix.mjs`, `oracle/` |
| Host bridge | `test/contenteditable-e2e.mjs` (real Chrome, incl. driver seam cases), `test/e2e-cdp.mjs` |
| Attach + UI | `test/extension-e2e.mjs` (the PACKAGED artifact) |
| Delivery | `test/extension-e2e.mjs`, `test/duplicate-injection.mjs`, `test/sites.mjs` |

## Layer 4: one entry point per harness

Delivery is not one bundle with switches. The extension has its own entry:

| entry | composes | ships as |
|---|---|---|
| `src/harness/glue.js` (`installHarness(env)`) | the shared half: eligibility, attach lifecycle, escape guard, key dispatch, `:q`, diagnostics | imported by the extension entry |
| `extension/src/content.js` | glue + `chrome.storage` settings + site deny list + service-worker `:e` + popup protocol + `domDriver` | the Chrome extension |

The rule that keeps layer 4 honest: **shared code contains no host-name check.** A difference
between harnesses is expressed by which modules the entry composes, or by data passed once
(`policy`, `drivers`, `attachOptions`). Host-specific entries live outside this repository and
compose the shared engine and glue.
