# 29 — Install-less sharing: helping with a folder from a browser link

Status: `DEFERRED` (2026-11-26). Research and decision from the night's plan (`.tmp/plans/instant.md`, unversioned);
kept here because the three pieces it produced are versioned and reusable, and because the alternatives had to be
settled with licenses in hand.

Resume here: nobody is building W4–W6. Revisit only when a concrete user asks for "edit a folder from a browser with
nothing installed"; then read §7 (alternatives) and §8 (the shim question) before writing code.

## 1. Decision

A link can cover one folder in desktop Chromium: no shell, no installs, no access outside the folder. It does not
serve the main use case (setting up or fixing someone's machine), which `notre assist` / `notre get-help` cover — see
[the help-session verdict](../plugins/assist/README.md) and plan 17's AS rows. The pieces that already landed stay:
they are reusable. W4–W6 (in-memory device store, the page, the end-to-end test) are not built.

Code-in-the-browser is `REJECTED` for now: WebContainers needs a commercial StackBlitz license for for-profit
production use, and the free alternatives below are licensed but experimental, so nobody should pay or depend on
either until a user asks.

## 2. What a link-only host can and cannot do

Instant help = a browser host runtime for help-link's `get-help`, not a new protocol: the helper runs
`notre assist invite --browser`, the host opens a page whose fragment carries the invite, picks **one** folder, and the
helper's agent reads and edits it while the tab stays open.

| Can (instant link)                                                                               | Cannot (needs `notre get-help`, an install)                                                |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| read / search / edit / create / delete files in the picked folder (`fs.*` tools)                 | any shell on the real OS: `git`, `npm`, `make`, compilers, the project's own test suite    |
| run JS/wasm in a sandbox on a copy of the files (v2: WebContainer/Nodebox; v3: Linux VM in wasm) | install software, touch files outside the folder, see processes, ports, env vars, `~/.ssh` |
| keep working while the tab is open (Chrome may keep the grant per visit)                         | survive tab close, sleep, or run unattended                                                |
| Chrome / Edge / Opera **desktop** for a real folder                                              | Safari, Firefox, any phone browser for a real folder (read-only fallback only)             |

Useful scenarios: review and fix a project folder or a config; help a non-developer edit docs, a site's content, a
CSV or a theme; a teacher fixing a student's exercise folder; v2, run a pure-JS project's scripts or tests in a
sandbox copy and write the fixes back. Not covered: "my build fails", anything that needs the host's toolchain,
Docker, databases or native modules — the page offers the install path (`notre get-help`) as its recovery hint.

## 3. Research (measured 2026-11-26)

1. **Folder access = File System Access API, Chromium-only.** `showDirectoryPicker({ mode: 'readwrite' })`:
   Chrome/Edge 105+, Opera 91+; Safari, Firefox, Chrome Android and iOS do not support it (~31 % global usage),
   Mozilla's position is "harmful" ([caniuse](https://caniuse.com/native-filesystem-api)). It needs a user gesture and
   a secure context, and the browser refuses "too sensitive" directories ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker)).
   Writes go through a swap file and Safe Browsing checks; grants last until the origin's last tab closes, or
   "Allow on every visit" since Chrome 122 when the handle is stored in IndexedDB
   ([Chrome blog](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api)). No
   symlinks, no exec bit, no chmod.
2. **OPFS** is Baseline everywhere but private to the origin and invisible to the user — scratch space for a
   sandbox copy, and the test stand-in, because `navigator.storage.getDirectory()` returns the same
   `FileSystemDirectoryHandle` type the picker returns ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)).
3. **Node in the browser.** WebContainers: Chromium full, Firefox/Safari partial; needs `SharedArrayBuffer` and
   cross-origin isolation ([support](https://webcontainers.io/guides/browser-support)); for-profit production use
   needs a StackBlitz license ([licensing](https://webcontainers.io/enterprise)); only Node + wasm run (no native
   addons). Nodebox (CodeSandbox): cross-browser, Node-_compatible_ (no N-API, no sync spawn, no external sockets),
   runtime iframe served from CodeSandbox by default; its license is CodeSandbox's own Sustainable Use License, not
   an open-source one (§7). Bun/Deno ship no browser build (§7).
4. **Linux in the browser.** container2wasm: Apache-2.0 converter (images bundle GPL kernel/Bochs/QEMU),
   "experimental", network via a fetch/WebSocket proxy. CheerpX: x86 JIT, free for personal/non-commercial only.
   v86: emulated hardware, whole image upfront, BSD-2-Clause. All run a separate VM, never the host's OS: a "shell"
   there is a toy copy. PGlite (Postgres in wasm, Apache-2.0/PostgreSQL) only helps as a sandbox database.
5. **Transports from a tab:** WebSocket (works today through the relay), WebRTC data channels (needs a WebRTC stack
   in the CLI plus STUN/TURN), WebTransport (needs an HTTP/3 server; the Durable Object relay has none). iroh in
   browsers is relay-only; LAN direct from an `https` page to `ws://192.168…` is blocked (mixed content and Private
   Network Access). Decision: the existing relay WebSocket only, with the same end-to-end handshake already proven in
   Chromium (`plugins/relay/src/web/pairing.ts`, `plugins/relay/test/pair-browser.system.test.ts`).
6. **notrecode already fits.** The kernel is browser-safe (`packages/sdk/test/browser-entry.test.ts` allow-lists
   `@notrecode/kernel` and `effect/crypto`; `deploy/src/kernel-probe.ts` ran unchanged in Node and workerd). The fs
   tools need only `FileSystem`, `Path` and `Glob` and use ten methods; Effect 4.1 ships no browser FileSystem, so we
   wrote one over `FileSystemDirectoryHandle` (§4).
7. **Blockers found, now partly fixed.** (a) `@notrecode/transport`'s root re-exported `node-server.ts`, so a browser
   host bundle pulled `node:http` — fixed by the `./server` subpath (§4). (b) `tools-core/src/plugin.ts` always built
   `shellContributions`, which needs `ChildProcessSpawner` — fixed by the fs-only plugin (§4). (c) `DeviceStore` is a
   `SqlClient` store; a tab has no SQLite, hence W4's in-memory store (not built). (d) There is no vitest browser mode;
   Playwright plus `packages/web-testing` is the browser harness.

## 4. What already landed

1. **Browser FileSystem layer** — `apps/web/src/web/instant/file-system.ts`: `layer(root: FileSystemDirectoryHandle)`
   over `FileSystem.makeNoop`, implementing the ten methods the fs tools use. Paths are absolute posix paths relative
   to the picked handle; `..` above the root is a `BadArgument`, a missing file a `NotFound` that
   `fs-errors.ts:isNotFound` recognizes, `readLink` is refused (no links), `stat` maps `size`/`mtime`, writes use
   `createWritable()` + `close()`. Proof: `apps/web/test/instant-fs.system.test.ts` seeds OPFS through the layer.
2. **fs-only tools-core plugin** — `plugins/tools-core/src/fs-plugin.ts` (id `tools-core-fs`, exported as
   `@notrecode/tools-core/fs`): the same `fs.*` and `workspace.root` operations without `shellContributions`, no
   `@notrecode/host`, no `@effect/platform-node`. Proof: `plugins/tools-core/test/fs-plugin.test.ts` (write then read,
   `shell.run` absent) and the import-graph assertion.
3. **Browser-safe transport entry** — `packages/transport/src/server-entry.ts` (exported as
   `@notrecode/transport/server`) re-exports `makeTransportApp`, `serveSocket`, `TransportOptions`, `Authenticate`,
   `layerStaticTokens` and the authenticated/unauthenticated types, without `node-server.ts`. Proof:
   `packages/transport/test/browser-safe-server.test.ts` walks the import graph for `node:` and
   `@effect/platform-node`.

What still rides on help-link and is **not** part of this plan's residue: the relay's pairing, SAS, carriers, the
pairing plugin and `notre assist` / `notre get-help` all landed (see plan 17's AS rows for what remains unproven there).

## 5. Design (unchanged, deferred)

1. Helper runs `notre assist invite --browser` → prints/QRs `https://<page origin>/instant#<invite fields>` (fragment
   only, never sent to a server, like the pairing links).
2. Host page (`apps/web/src/web/instant/file-system.ts`, Foldkit, phone-width safe): feature-detect `showDirectoryPicker` → consent
   screen (helper name/did, relay host, scope verbs, minutes, "only the folder you pick; no programs run on your
   computer") → **Choose folder** (user gesture) → boot an in-tab kernel: `toolsCoreFsPlugin` over the browser
   FileSystem layer rooted at the handle, the `assistPlugin` guard, an ephemeral Ed25519 `KeyIdentity`, an in-memory
   device store, `runRelayHost` → deliver the offer to the helper → both screens show the SAS → host confirms →
   live log; **Stop** revokes, closes the socket and drops the handle.
3. Scope is `files` only (`read` optional). No `shell.*` or `processes.*` is registered at all.
4. **Write guard (new, `files` scope):** writes under `.git/` and edits to files that run code later (`package.json`
   scripts, `.envrc`, `Makefile`, `*.sh`, a VS Code tasks file, `.github/workflows/*`, `.husky/*`) are always asked,
   never covered by "always": the helper could plant a hook the host's real shell runs later.
5. **Page origin** (`OPEN`): the page code holds the folder handle and enforces approval, so a helper-hosted page
   protects the host only from the helper's agent, not from the helper's own deploy. Recommended: one canonical
   static build of `apps/web` published from the notrecode repo, relay URL as fragment data, `connect-src wss:`; the
   helper's own `appUrl` as an explicit choice. A separate origin keeps app credentials out of its storage.
6. Later: v2 sandbox run (WebContainer or Nodebox as an `OFF`-by-default plugin `compute-webcontainer`: copy the folder,
   `shell.run` inside the sandbox, diff back as a asked `fs.applyPatch`); v3 Linux VM (container2wasm/CheerpX,
   `DEFERRED`); Firefox/Safari read-only fallback (`<input type=file webkitdirectory>` snapshot, edits back as a
   downloadable patch); IndexedDB handle persistence for "resume this session" (`DEFERRED`).

Rows (2026-11-26 sweep; source `.tmp/plans/instant.md`, unversioned):

| Item                                                              | Status    | Why                                                                                                | Source     | Date       |
| ----------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------- | ---------- | ---------- |
| Page origin (canonical static build vs the helper's own `appUrl`) | OPEN      | the page enforces approval, so a helper-hosted page only protects the host from the helper's agent | instant.md | 2026-11-26 |
| v2 sandbox run (`compute-webcontainer`, `OFF` by default)         | CANDIDATE | needs COOP/COEP and a StackBlitz license decision; Nodebox is the cross-browser alternative        | instant.md | 2026-11-26 |
| v3 Linux VM (container2wasm/CheerpX)                              | DEFERRED  | heavy downloads, a license, and still not the host's own OS                                        | instant.md | 2026-11-26 |
| Firefox/Safari read-only fallback                                 | CANDIDATE | `<input type=file webkitdirectory>` snapshot, read only, edits back as a downloadable patch        | instant.md | 2026-11-26 |
| IndexedDB handle storage for "resume this session"                | DEFERRED  | persistence carries more risk; Chromium 122+ only                                                  | instant.md | 2026-11-26 |

## 6. Security model

1. The browser sandbox is the hard boundary: one picked folder, readwrite only after the browser's own prompt, gone
   when the tab closes; no process, no OS API, no other folder. Chromium refuses system/home-root picks.
2. The notrecode layer (page code) adds: SAS confirm before any call; every mutation asked (`y` / `a` / `n`, 120 s then
   deny); §5.4 risky paths always asked; reads auto-allowed and logged; a live log on screen; Stop revokes.
3. Secrets live only in the URL fragment; the invite is single-use with a TTL; the channel is end-to-end and the relay
   sees ciphertext plus IPs.
4. Residual risks: page-origin trust (§5.5); phishing ("open this and pick your Documents") — the consent screen names
   the folder that will be shared and recommends a project folder, and the docs say "only from someone you are talking
   to right now". Rolling back is dropping the handle; there is no cleanup to do on the host machine.

## 7. Alternatives to WebContainers

Licenses were checked in each repository on 2026-11-26, not from a blog post.

| Option                                                      | What it is                                                                                                                                                               | License (from the repo)                                                                                                                                                                                     | Verdict here                                                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| StackBlitz **WebContainers**                                | A Node-compatible runtime in the browser, service-worker networking, `SharedArrayBuffer` + COOP/COEP                                                                     | Proprietary; for-profit production use needs a paid StackBlitz license ([licensing](https://webcontainers.io/enterprise))                                                                                   | `REJECTED` as a default-on feature; a user's own license could back a plugin later                                                                |
| CodeSandbox **Nodebox** (`Sandpack/nodebox-runtime`)        | Node-_compatible_ runtime, cross-browser, no N-API, no sync spawn, no external sockets                                                                                   | **Sustainable Use License 1.0**, CodeSandBox B.V. (`packages/nodebox/LICENSE`): internal business or non-commercial/personal use only, redistribution only free of charge and non-commercial                | `REJECTED` for a product path; same license class as WebContainers. (The repo formerly read MIT-ish in some mirrors; the checked LICENSE is SUL.) |
| **almostnode** (`macaly/almostnode`)                        | Browser-native Node.js 20 API emulation: in-memory VFS, 40+ shims, npm package install, CLI `bin` stubs, Vite/Next dev servers, service-worker requests, esbuild-wasm TS | **MIT** (`LICENSE`); README calls itself experimental                                                                                                                                                       | **The only open-source candidate that runs real npm packages.** Still experimental; good enough only behind a user opt-in                         |
| **Wasmer JS / WASIX** (`wasmerio/wasmer-js`, `@wasmer/sdk`) | WASIX (a WASI superset with threads/sockets) in the browser through Wasmer's JS SDK, package registry and runner                                                         | Runtime **MIT**; `wasmer-js` **Modified MIT** (free, but products over 1M MAU or $1M monthly revenue must show "Wasmer" in the UI); WASIX libc is a separate "other" license (NOASSERTION in repo metadata) | Viable for a _wasm-first_ toolchain, not for arbitrary Node projects: each tool must be compiled to WASIX                                         |
| **container2wasm**                                          | Docker image → wasm image running a Linux VM (QEMU/Bochs)                                                                                                                | **Apache-2.0** (generated images bundle GPL kernel/Bochs/QEMU)                                                                                                                                              | `DEFERRED` for v3; heavy download, still not the host's OS                                                                                        |
| **v86**                                                     | x86 PC emulator in JS/wasm, whole disk image upfront                                                                                                                     | **BSD-2-Clause** (`LICENSE`, no endorsement clause)                                                                                                                                                         | `DEFERRED`; same class as container2wasm, coarser                                                                                                 |
| **Pyodide**                                                 | CPython compiled to wasm, numpy/pandas wheels                                                                                                                            | **MPL-2.0**                                                                                                                                                                                                 | Useful only for a Python-shaped sandbox; irrelevant to helping with a Node project                                                                |
| **CheerpX**                                                 | x86 JIT Linux in the browser, streams disk images                                                                                                                        | Free for personal/non-commercial only (docs)                                                                                                                                                                | `REJECTED` on the same ground as WebContainers                                                                                                    |
| **Bun**                                                     | JS runtime; `bun build --compile` targets native binaries                                                                                                                | MIT                                                                                                                                                                                                         | No browser/wasm build exists; Bun is a _host_ runtime, not a browser one                                                                          |
| **Deno**                                                    | JS/TS runtime; `deno compile` targets native binaries; `deno run` runs wasm modules                                                                                      | MIT                                                                                                                                                                                                         | No browser/wasm build of Deno exists either; "Deno in wasm in the browser" is still a discussion, not a release (denoland/deno#12970)             |

Bottom line: the only license-clean way to run real Node packages in the tab today is **almostnode (MIT)**, and it is
experimental; everything production-grade is either paid or a Linux VM. So the sandbox stays a later, opt-in plugin.

## 8. Could we build a minimal Node-API shim on effect platform?

Plain answer: **we could build a small Node-_shaped_ runtime, but it would not run "the project".** Say no for v1.

1. What a shim actually needs, beyond `fs`/`path`: CommonJS and ESM resolution over a virtual FS, `process` and env,
   `Buffer`, `crypto`, `stream`, `events`, timers, `node:http` on a service worker, `worker_threads` (needs
   `SharedArrayBuffer` and cross-origin isolation), `child_process` (impossible without reimplementing a process model),
   and native addons (impossible). Each piece is a compatibility decision; almostnode's 40+ shims are the measured size
   of that work.
2. What Effect gives us is the _adapter_ side, not the runtime side: a browser `FileSystem` layer (landed), `Path`
   (posix, pure), `ChildProcessSpawner` (no browser implementation), `HttpClient` (fetch), `Crypto` (WebCrypto). A shim
   would be a second, parallel implementation of Node's module system that we would then have to keep honest.
3. The cheapest honest version is a **capability shim**, not a Node shim: expose `fs`, `path` and a `run(script)` over
   our own operations so a helper can run a _tiny_ project's script. That is what the landed fs plugin already enables
   minus evaluation; adding evaluation means a sandbox (almostnode) or a VM (v86/container2wasm), not a hand-written
   `require`.
4. Effort/benefit: weeks for a subset that fails on the first real `npm install`; almostnode already does the hard part
   under MIT. So if code-in-the-browser ever ships, **adopt almostnode behind an opt-in plugin and contribute fixes
   upstream**, rather than build a shim on Effect.

## 9. When to revisit

1. A user asks in their own words for "edit a folder from a browser with nothing installed" (not "help me fix my
   machine"), or a support conversation needs it twice.
2. A Chromium-only limitation becomes acceptable to that user (or Safari/Firefox ship the picker).
3. almostnode reaches a stable release, or a license-clean Nodebox/WebContainers alternative appears — then v2 is a
   plugin, `OFF` by default, with the folder copy as its only input.
4. The canonical static page origin (§5.5) exists, because without it the approval layer trusts whoever serves the page.

Until then nothing in this plan blocks anything: the three landed pieces are used by tests and stay exported.
