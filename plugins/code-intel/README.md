# @notrecode/code-intel

Code intelligence as decorations, never forks: format-on-write and language-server diagnostics arrive in the result of
the file mutation that caused them, so the agent sees the errors it just introduced without a separate typecheck.
Preview-first rename and code actions apply the server's edit through `fs.applyPatch`, so an approved rename is an
ordinary file change with the same approvals, checkpoints and diff. Four query and mutation pairs expose the same
machinery to any caller.

## What it provides

### Operations (`@notrecode/code-intel`)

| Operation            | Kind     | What it does                                                                                                                                                                                                                                              |
| -------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code.diagnostics`   | query    | Language-server diagnostics for workspace files: starts the matching server lazily, opens the files, changes nothing and waits a bounded time per file. Sorted errors first, capped; `unchecked` says which files no server answered for and why.         |
| `code.symbols`       | query    | Workspace symbol search through the server (`workspace/symbol`): `{ name, kind, file, line, col, container }`, 1-based, capped. `servers` names the servers asked; `note` explains an empty result (usually no server for the configured language).       |
| `code.renamePreview` | query    | `textDocument/rename` for the symbol at a 1-based line/col (UTF-16 `col`), answered as a per-file diff with an `editHash` and `refused` instead of writing. Changes nothing.                                                                              |
| `code.rename`        | mutation | Applies the previewed rename through `fs.applyPatch`, passing the preview's `editHash`; a drifted workspace is refused as `stale`, a deletion needs `allowDelete: true`.                                                                                  |
| `code.actions`       | query    | `textDocument/codeAction` for a position (or a selection), optionally filtered by `only` kinds, each action with its preview or the reason it cannot run. Changes nothing.                                                                                |
| `code.applyAction`   | mutation | Applies one listed action by `title` through `fs.applyPatch`, with that action's `editHash`; same refusals as `code.rename`.                                                                                                                              |
| `code.definition`    | query    | `textDocument/definition` for a 1-based line/col in one side of a source (`source`, `side`, repository-relative `path`), run in the `vcs.snapshot` folder of that commit: `locations`, each relative to the repository or absolute with `external: true`. |
| `code.references`    | query    | `textDocument/references` at the same position: `files` grouped per file (the asked file first) with a one-line `preview` per reference, `total`, and `truncated` past `limit` (500).                                                                     |
| `code.hover`         | query    | `textDocument/hover` as one Markdown text and its 1-based `range`; null when the server has nothing to say.                                                                                                                                               |
| `code.outline`       | query    | `textDocument/documentSymbol` for one file as a symbol tree (`name`, `kind`, `detail`, `line`, `col`, `endLine`, `children`); a flat server answer is nested by range.                                                                                    |

### Plugin

`codeIntelPlugin(options?)` contributes:

1. `finalize` on `fs.write`, `fs.edit` and `fs.applyPatch` that runs the project's formatter on the changed files and
   reports `formatted: true` (or `formatError`) on the tool result. A formatter failure never fails the edit.
2. `finalize` on the same three mutations that appends `diagnostics: [{ file, line, col, severity, message }]`, errors
   first and capped, so the model sees what it just broke. Formatting runs first (band `innermost`), diagnostics read
   the formatted file (band `default`).
3. The six operations above, on the same lazy server pool. Formatting and diagnostics are the two query operations the
   README used to name; rename and code actions are the four refactor operations.

Setup needs `FileSystem`, `Path` and `ChildProcessSpawner` (all in `NodeServices.layer`), provided once at the entry
point. Servers are started lazily, kept per workspace root and plugin scope, and stopped when that scope closes.

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { codeIntelPlugin } from '@notrecode/code-intel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, Layer } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([
    toolsCorePlugin(),
    codeIntelPlugin({
      formatting: { formatters: [{ extensions: ['.md'], command: ['prettier', '--write', '$FILE'] }] },
      diagnostics: { timeoutMs: 3_000 },
      // Keep the TypeScript defaults but point them at a specific binary:
      servers: [{ language: 'typescript', command: ['/opt/ts/bin/tsrs', '--lsp', '--stdio'] }],
    }),
  ])
  // fs.write result now carries `formatted` and, for a TypeScript file, `diagnostics`.
  return kernel
})

program.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Workspace.layer(process.cwd()), ShellJobs.layer)))
```

## Formatting

Off for no language: configured formatters first, then detection. Detection reads `package.json` and project config
files between the edited file and the workspace root (once per write, so a new `biome.json` is picked up immediately):

| Detected | Trigger                                                                 | Command                                    |
| -------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| oxfmt    | `oxfmt` in any `package.json`                                           | `<local bin or PATH> $FILE`                |
| prettier | `prettier` in any `package.json`                                        | `<local bin or PATH> --write $FILE`        |
| biome    | `@biomejs/biome` dependency or `biome.json` / `biome.jsonc`             | `<local bin or PATH> format --write $FILE` |
| gofmt    | `go.mod`                                                                | `gofmt -w $FILE`                           |
| rustfmt  | `Cargo.toml`                                                            | `rustfmt --edition 2021 $FILE`             |
| ruff     | `ruff.toml` / `.ruff.toml`, or `pyproject.toml` with `[tool.ruff]`/ruff | `ruff format $FILE`                        |

A configured formatter (`formatting.formatters`) wins over a detected one for the same extension. `$FILE` is replaced
with the file's absolute path; commands are spawned directly (no shell). The first formatter that exits 0 wins;
`formatted: true` means one ran successfully, whether or not it changed bytes. Every failure (non-zero exit, missing
binary, timeout) becomes `formatError` with the exit code and a stderr tail; the edit still succeeds. `detect: false`
turns detection off without dropping configured formatters.

## Language servers

Defaults: `typescript-language-server --stdio`, then `tsgo --lsp --stdio`, then `tsrs --lsp --stdio`, preferring a
binary in the workspace's `node_modules/.bin` and falling back to `typescript-language-server` from `PATH`. Only files
`.ts .tsx .mts .cts .js .jsx .mjs .cjs` start a server, and only on the first edit that matches: a minimal profile
pays nothing until a TypeScript file changes.

Both LSP diagnostic modes are supported: servers that publish (`publishDiagnostics`) are awaited through a per-uri
waiter, servers that advertise `diagnosticProvider` (`tsgo`, `tsrs`, recent `typescript-language-server`) are asked
with `textDocument/diagnostic`. The client declares the matching capabilities either way. `textDocument/diagnostic`
is bounded by `diagnostics.timeoutMs`; a wait that expires leaves the tool result without a `diagnostics` field, never
with a misleading empty list.

Configuration:

```ts
codeIntelPlugin({
  formatting: { enabled: true, detect: true, timeoutMs: 10_000, formatters: [] },
  diagnostics: { enabled: true, timeoutMs: 3_000, startTimeoutMs: 5_000, limit: 20, maxFiles: 5 },
  // Replaces the default for the same language; other languages need both command and extensions.
  servers: [{ language: 'python', extensions: ['.py'], command: ['pylsp'] }],
  symbolsLanguage: 'typescript',
})
```

- `diagnostics.timeoutMs` (default 3 s) bounds one file's diagnostic wait, pull or push.
- `diagnostics.startTimeoutMs` (default 5 s) bounds `initialize`.
- `diagnostics.limit` (20) caps each tool result; `maxFiles` (5) bounds how many files one patch is checked for.
- `fileMutations: false` loads no `finalize` contribution; every operation still works when called directly.
- `diagnostics.timeoutMs` also bounds the diagnostics a `code.actions` call pulls for quickfix context, and
  `refactorTimeoutMs` (10 s) bounds one rename, code-action or resolve request.
- `diffLines` (200) caps each file's diff in a preview; the rest is cut with `… N more lines`.

## Navigation at a commit

`code.definition`, `code.references`, `code.hover` and `code.outline` read code as a commit holds it, not only the live
workspace, so the code viewer can navigate a pull request's head or a change's base. Every call:

1. Invokes `vcs.snapshot` with `{ source, side, owner: { thread, by: 'code-intel' } }`; the answer names the folder,
   its `commitId`, whether it is the `live` clean checkout, whether its dependency folders differ (`partial`) and
   whether its code is `trusted`. No `vcs.snapshot` operation (the workspace plugin off) is a note, not a failure.
2. Refuses to start a server on an untrusted head (a fork's pull request): the answer carries a note and the hint
   `notre vcs source trust --source '<source>' --confirm`. A project the runtime's `trust.status` does not trust gets the
   same treatment with `notre trust grant`; no `trust.status` operation trusts all, a failed read refuses.
3. Opens the file in the server for its language inside the snapshot folder and asks one request, bounded by
   `navigation.timeoutMs` (or the call's `timeoutMs`). A missing server, a server without the feature (no
   `hoverProvider`, say) or a request that timed out is a `note` with a `hint`; only a source that does not resolve
   fails, with `vcs.snapshot`'s typed error.
4. Maps every uri back: inside the snapshot (and not under `node_modules`, `target` or `.venv`) it is a
   repository-relative path, anything else an absolute path with `external: true`. Nothing is dropped.

Each request leaves one span, `language-server definition|references|hover|outline`.

Snapshot servers run in a second pool, separate from the live one the diagnostics and refactors use, so reading a
review never stops the server a thread is editing with. A `live` snapshot reuses the live pool. The snapshot pool keeps
at most `navigation.maxServers` (2) servers whose resident memory, children included, stays under
`navigation.maxMemoryMb` (4096): before a start it stops servers while either cap is reached, the base sides (cold)
first, then the least recently used head sides (warm). Memory is read through host-monitor's `host.processes`; without
host-monitor only the count is capped. A server idle for `navigation.idleTimeoutMs` (10 min) stops, and the idle sweep
also stops the servers of a snapshot folder that vanished.

Snapshot ownership: code-intel holds its owner on an export only while one of its servers runs there. When the last
server of a folder stops (evicted, idle, forgotten) it calls `vcs.snapshot.release` for that owner, and an answer that
started no server releases it at once. When `vcs.snapshot.release` removes an export, an `observe` contribution stops
the servers in it.

```ts
codeIntelPlugin({
  navigation: { enabled: true, maxServers: 2, maxMemoryMb: 4_096, idleTimeoutMs: 600_000, timeoutMs: 5_000 },
})
```

`navigation.enabled: false` answers every navigation call with a note and exports nothing.

## Rename and code actions

A refactor previews first and applies through a tool. `code.renamePreview` and `code.actions` change nothing: they ask
the server, plan the answer into per-file changes, prove the patch reproduces each file byte for byte and answer a diff
with an `editHash`. `code.rename` and `code.applyAction` re-run the same flow with the caller's `editHash` and write
through `fs.applyPatch`, so the approval mode, checkpoints, the format and diagnostics finalizers, read receipts and
the workspace diff all see one ordinary file change.

1. **Positions are 1-based** `line` and `col`, and `col` counts UTF-16 units, so it equals the JavaScript string index
   - 1. The operations convert them to the server's 0-based positions; the LSP engine reads ranges as a server sends
        them.
2. **Three stale guards, because a server answers about the text it has.** The target document and every file the
   answer names are synced with the current disk text (`didOpen`/`didChange`); when the answer names files that were
   not open, they are synced and the request is repeated **once** (a measured tsrs rename named an unopened `b.ts`),
   and a file still unsynced after that is refused. A `TextDocumentEdit` whose `version` differs from the one notrecode
   sent is refused. `editHash` is the sha256 of the planned changes including every file's **before** text, so an apply
   refuses a workspace that moved on as `stale` instead of writing a plan computed for other text.
3. **Resource operations become patch hunks**: `create` is `*** Add File`, `rename` is `*** Update File` + `*** Move
   to`, `delete` is `*** Delete File` and needs `allowDelete: true` (an explicit field with no default). Deleting a
   directory, renaming onto an existing file, a file renamed and then recreated, a path outside the workspace and a
   file over 1 MiB are refused with a reason.
4. **Exactness is checked locally.** The generated patch runs through tools-core's own `parsePatch` and `applyChunks`;
   a file that does not come back byte-equal is regenerated as one full-file chunk and checked again, and a file that
   still differs (CRLF line endings, no final newline) is refused with the hint to use `fs.edit` instead. Any refusal
   makes the whole edit unappliable (`editHash: null`): a partial rename would break code.
5. **Actions that cannot be applied are listed, never run**: a bare `Command`, an action with both `edit` and `command`
   ("runs a server command notrecode does not execute"), a `disabled.reason`, or no edit after `codeAction/resolve`.
6. **Server-initiated `workspace/applyEdit` is refused** with `{ applied: false, failureReason }`: edits come back to
   the caller, never to the server.
7. **The approval bridge is a grant for the exact patch.** With the `approvals` plugin in `ask` mode, the nested
   `fs.applyPatch` call asks, code-intel re-raises it as `ApprovalRequired` on `code.rename` (or `code.applyAction`),
   the agent loop approves the outer call and re-runs it, and code-intel mints a grant for exactly that
   `fs.applyPatch` input. That needs `'code-intel'` in the kernel's `approvalIssuers`; without it the re-run asks
   again, which the tests prove.
8. **The server is told what changed.** After a successful apply, `workspace/didChangeWatchedFiles` reports the add,
   update and delete (a move is a delete plus an add), so the next answer is computed against the disk.

```ts
// Preview, review the diff, then apply the hash.
const preview = await kernel.invoke(codeRenamePreview, { path: 'src/a.ts', line: 1, col: 14, newName: 'hello' })
// preview.preview.files[0].diff: --- a/src/a.ts / +++ b/src/a.ts / -const a = greet / +const a = hello
const applied = await kernel.invoke(codeRename, {
  path: 'src/a.ts',
  line: 1,
  col: 14,
  newName: 'hello',
  editHash: preview.preview.editHash ?? '',
})
```

## Design decisions

1. **Extras live in the tool contract, not in a side channel.** `finalize` must return the operation's output type, and
   `invokeEncoded` (the agent loop, CLI transport) encodes through it. Tools-core therefore declares the optional
   `formatted`, `formatError` and `diagnostics` fields on the three mutation outputs; code-intel fills them. The test
   suite proves the values survive `invokeEncoded`, not only the typed `invoke` path.
2. **Bands order the two finalizers, not load order.** Formatting sits in `innermost`, diagnostics in `default`;
   finalizers apply from the innermost band outward, so the server is shown the formatted file.
3. **A formatter changes the file after tools-core records its read receipt.** The formatting finalizer reads the
   formatted file back with `fs.read` (one line), so the thread's receipt matches what is on disk and its next edit is
   not rejected as `changed-since-read`.
4. **Lazy servers, one per workspace root and language, in the plugin scope.** A failed start is forgotten so the next
   edit retries; an unload closes the scope, kills the process group and waits for exit. The CLI, the web UI and agents
   all reach the same pool through the two operations.
5. **No `node:*` imports.** Processes are `effect/process` children, files and paths are `FileSystem`/`Path`, JSON from
   external servers is decoded once with Effect Schema. The one host read is `globalThis.process.env` (PATH) and
   `globalThis.process.pid`, both needed to start a server.
6. **The configuration is a Schema**, so bad options fail the plugin setup with a diagnostic instead of half-working.
7. **Provenance.** The formatter detection order and `$FILE` command shape follow opencode `packages/core/src/formatter/builtins.ts`
   (MIT), reimplemented on Effect platform services. The LSP client is written against the LSP 3.17 base protocol and
   the `typescript-language-server`, `tsgo` and `tsrs` behaviours observed in this checkout.

## Tests

- `test/protocol.test.ts`: `Content-Length` framing, UTF-8 byte counts, every split point, several frames per chunk,
  header case, resynchronization after a bad header, malformed bodies, severity mapping.
- `test/format.test.ts`: format-on-write on `fs.write`, `fs.edit` and `fs.applyPatch` (add, update, move, delete),
  failure and timeout reported in `formatError` with the edit kept, disabled formatting, extension filtering,
  detection end-to-end from `package.json` + `node_modules/.bin`, and the detection order for all six formatters.
- `test/servers.test.ts`: default resolution local → `PATH`, candidate priority, configured override, disabled
  language, missing command reported.
- `test/receipt.test.ts`: a formatted write still lets the same thread edit the file (receipt refreshed).
- `test/encoded.test.ts`: `formatted`, `formatError` and `diagnostics` survive `kernel.invokeEncoded`.
- `test/lsp.system.test.ts`: the real JSON-RPC client against a tiny fake LSP server process: initialize, id-matched
  responses, out-of-order responses, request timeout, push diagnostics (cached for unchanged text, freshly pulled for
  changed text), pull diagnostics when `diagnosticProvider` is advertised, rename and code-action features decoded from
  `initialize`, `sync` versions and `versionOf`, the raw diagnostics JSON a quickfix needs, initialize timeout, shutdown
  killing the child on scope close.
- `test/diagnostics.system.test.ts`: diagnostics in `fs.write` / `fs.applyPatch` results (errors first, 1-based,
  workspace-relative), empty answer vs no answer, `code.diagnostics` checked/unchecked/caps/timeouts, `code.symbols`
  mapping and caps, the symbol search with no server.
- `test/workspace-edit.test.ts`: the pure edit engine: 0-based LSP positions on LF, CRLF and past-the-end ranges,
  overlapping edits, `changes` vs `documentChanges` planning (create, rename, delete, rename onto an existing file,
  stale version, outside the root), hunks with two distant runs, the full-file fallback, a CRLF refusal, and the hash
  changing with one before text.
- `test/refactor.system.test.ts`: rename and code actions against the fake server: preview diff and hash with the disk
  untouched, apply through `fs.applyPatch` with a read receipt, a file the server names but never opened, a stale hash,
  a stale document version, a null answer, the action list (applicable, command, disabled, edit-and-command),
  `code.applyAction` create/rename/delete, `allowDelete`, an unknown title, the approval ask and the granted re-run, the
  same flow with no trusted issuer, a CRLF file and a path outside the workspace.
- `test/tsrs.system.test.ts`: optional, real `tsrs --lsp` from this checkout: a type error introduced by the edit comes
  back as a diagnostic. Skips when the binary is absent.
- `test/tsrs-refactor.system.test.ts`: optional, real `tsrs --lsp`: a rename across three files, including one the
  client never opened, and `source.organizeImports` listed and applied. Skips when the binary is absent.
- `test/navigation.test.ts`: the navigation decoders (`Location`, `Location[]`, `LocationLink`; every hover shape;
  nested `DocumentSymbol` vs flat `SymbolInformation`), uri → path with `external`, reference grouping and the limit,
  and the snapshot pool's eviction choice under the count and memory caps.
- `test/navigation.system.test.ts`: the four operations against the fake server in a stand-in `vcs.snapshot` folder,
  each naming its commit and `partial`; an untrusted snapshot starts no server; a server without hover answers with a
  note; a snapshot server never stops the live one; a released export stops its server.
- `test/typescript-server.system.test.ts`: optional, real `typescript-language-server`; skips when not installed.

## Open

1. The formatting finalizer refreshes read receipts by invoking `fs.read`; a cleaner contract would let a finalizer
   update the receipt it invalidated. That belongs in tools-core, not here.
2. Diagnostics for a cold server can miss the first edit when the project needs longer than `diagnostics.timeoutMs` to
   load. A background warm-up on workspace open would fix it; it must stay opt-in because it spends machine time.
3. The pull-diagnostics path ignores `relatedDocuments` and `previousResultId`, and drops `code`/`source` from the
   reported diagnostic (the tools-core `Diagnostic` contract has five fields). Extending that contract is a tools-core
   change.
4. Detection walks only up to the workspace root: a monorepo package above the root's parent is not consulted.
5. Formatting runs every matching file of a patch sequentially; a large generated patch can add one process per file.
   Capping formatting per patch is a deliberate non-goal for now.
6. Rename and code actions are covered, with these remaining gaps: server `Command`s and server-initiated
   `workspace/applyEdit` are refused rather than executed, the client never sends `didClose`, and a file the hunk form
   cannot reproduce is refused rather than written as one full-file chunk outside the preview's own fallback. A rename
   does ask the server what is under the caret first: `textDocument/prepareRename` is sent when the server's
   `renameProvider` carries `prepareProvider`, its null answer is the "no symbol to rename here" refusal a caller reads,
   and the range it returns is where the rename is asked ([`test/prepare-rename.test.ts`](test/prepare-rename.test.ts)).
