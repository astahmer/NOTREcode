# @notrecode/instructions

Instruction-file discovery (plan 11, G1): which `AGENTS.md`, `CLAUDE.md` and rule files apply to work in a folder and to the files touched so far, in a fixed order, with the reason each one loaded. There was no PoC; the design ports opencode's `instruction-discovery` / `config/plugin/instruction.ts` walk and Claude Code's memory rules (imports, path-scoped rules), against notrecode contracts.

## Provides

1. Operations (contracts in `@notrecode/instructions/contracts`, re-exported from `.`):
   1. `instructions.resolve` (query): `{ cwd, paths?, workspaceRoot?, model?, files? }` → `{ workspaceRoot, documents }`. Each document is `{ path, scope: global | project | directory, content, reason, hash, applyTo?, matched?, tools? }`. `files: false` answers only the documents plugins add and touches no file: a CLI turn asks that way, since the CLI reads its instruction files itself. `tools` names the operations a contributed text asks its reader to call; an agent that cannot call them is not given the document.
   2. `instructions.list` (query): same input → `{ workspaceRoot, entries, diagnostics }`. Every file considered, without content, with status `Loaded`, `NotApplicable` (an `applyTo` rule nothing matched) or `Skipped { problem, recovery }`, plus frontmatter, hash, size and `fromCache`.
   3. `instructions.init` (mutation): `{ threadId, overwrite? }` → `{ threadId, path, status: 'started' | 'preview', runId?, messageId?, hint? }`. Starts a turn on the thread with the `/init` prompt (adapted from OpenAI Codex's, Apache-2.0) that inspects the project and writes `AGENTS.md` at its workspace root. When `AGENTS.md` already exists it starts no turn and returns the preview; only `overwrite: true` starts the turn that rewrites it. Exposed on every channel and bound as `/init` in the TUI and the REPL.
   4. Error `InstructionsError { message, hint }` for a relative or missing `cwd`, a `cwd` outside `workspaceRoot`, or a thread with no folder.
2. Plugin: `instructionsPlugin(options?)`, implementing the operations. Its setup needs `FileSystem` and `Path` (provide `NodeServices.layer` at the entry point).
3. Helper: `describeReason(document)`, one line saying why a document loaded, for `explain`-style views.

## Usage

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { describeReason, instructionsPlugin, instructionsResolve } from '@notrecode/instructions'
import { Effect } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([instructionsPlugin()])
  const resolved = yield* kernel.invoke(instructionsResolve, { cwd: '/repo/packages/web', paths: ['src/api/users.ts'] })
  for (const document of resolved.documents) console.log(document.path, '—', describeReason(document))
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
```

## Options (all optional)

| Option             | Default                                         | Meaning                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `globalRoots`      | this installation's config folder               | Folders searched for `fileNames` before the project: the OS one by default (`$XDG_CONFIG_HOME/notrecode`, `~/Library/Application Support/notrecode`, `%APPDATA%\notrecode`); set your own, and `~/` expands to `home`. |
| `globalRules`      | `~/.agents/AGENTS.md`                           | The shared rules file every agent reads, between the global roots and the project; another path moves it, `~/` expands to `home`, and `false` turns it off.                                                            |
| `fileNames`        | `['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md']` | Checked in each folder, in this order.                                                                                                                                                                                 |
| `ruleDirectories`  | `['.claude/rules']`                             | Relative to each project folder; every `.md` inside (recursively) is a rule.                                                                                                                                           |
| `workspaceMarkers` | `['.jj', '.git']`                               | The nearest ancestor of `cwd` holding one is the workspace root; none found means `cwd`.                                                                                                                               |
| `maxImportDepth`   | `4`                                             | Import hops below a discovered document (Claude Code's limit).                                                                                                                                                         |
| `externalImports`  | `'deny'`                                        | Whether project/folder documents may import outside the workspace and the global roots: `'deny'`, `'allow'`, or `'trusted'` for the runtime's trust floor.                                                             |
| `maxBytes`         | 1 MiB                                           | Larger files are skipped with a recovery hint.                                                                                                                                                                         |
| `cacheCapacity`    | `512`                                           | Parsed files kept (least recently used evicted).                                                                                                                                                                       |
| `racyWindowMillis` | `2000`                                          | See caching below.                                                                                                                                                                                                     |
| `home`             | `HOME` from the Effect `Config`                 | Expands `~/`.                                                                                                                                                                                                          |
| `nativeRules`      | `true`                                          | Native turns also read the global rules file of the harness whose model they run on (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`); `false` turns that off.                             |
| `environment`      | `false`                                         | Every turn also carries the environment block (below): the model, the provider, the reasoning effort and the thread's workspace root, in at most five lines. Off because it adds text to every turn.                   |

## Design decisions

1. **Order is outermost first, deterministic.** Global roots in configured order; then the workspace root down to `cwd` (`project`); then folders between the workspace root and each touched path that are not on that chain (`directory`), sorted by depth, then path. Within a folder: `fileNames` order, then rules sorted by path. Imports follow their importer depth-first. Later documents are more specific, as in Claude Code.
2. **One document per real path.** A `CLAUDE.md` symlinked to `AGENTS.md`, a file imported twice, or a global root inside the workspace loads once, at its first position.
3. **Imports are separate documents**, not inlined, so each keeps its own `path` and `reason` (`Imported { by, depth }`) and an `explain` view can show the chain. The `@path` text stays in the importer's content. Parsing follows Claude Code: relative to the importing file, `~/` allowed, `\ ` escapes a space, code spans and fenced blocks are literal; an `@` must start a word, so `user@host` is not an import; trailing sentence punctuation is dropped. Cycles are cut (reported in `list` diagnostics); missing imports are `Skipped` with a fix.
4. **External imports are denied by default** for project and folder documents (a cloned repo cannot pull in `~/.ssh/...`); global documents are the person's own and may import anything. `externalImports: 'trusted'` makes that a project-trust decision rather than a static one: the operation impl asks the runtime's own `trust.status` about the project it runs in — the repository a human trusted, not `cwd`, which is usually a subdirectory whose `.notrecode/` holds nothing and would read as trusted — and discovery asks that verdict at most once, only when an import actually leaves the workspace, so a resolve with no imports stays free of trust reads. Trusted loads the file; untrusted, changed since the grant, or a store that cannot be read skips it with the row that names `notre trust grant`. A kernel with no `trust.status` (a plugin test, an embedding) has no trust model and trusts nothing. Discovery itself takes no kernel: the plugin closes over its own and passes the verdict in.
5. **`applyTo` filtering.** Frontmatter `applyTo` (Copilot/DSH; string, comma list or YAML list) and `paths` (Claude Code) merge. Patterns are gitignore-style globs relative to the folder owning the file (the folder holding `.claude/rules` for a rule, the workspace root for a global file). A rule loads when a touched path matches; `alwaysApply: true`, an empty filter, or a match-all pattern (`**`, `**/*`) loads it regardless. A header that does not decode is ignored and the body loads unfiltered, with a diagnostic. Frontmatter is stripped from `content`.
6. **Caching by mtime and size, with the "racy git" rule.** Each call stats every candidate (so edits, deletions and new files show up on the next call without a watcher), and reuses the parsed file only if mtime and size are unchanged and the file was already `racyWindowMillis` old when it was read. An edit in the same mtime tick as the read therefore cannot hide behind an unchanged timestamp. The cache lives in the plugin's generation, so a hot reload starts from fresh parses. `hash` is a fast non-cryptographic content hash for callers' change detection.
7. **Failures never fail the whole resolve.** An unreadable, oversized or missing-import file becomes a `Skipped` entry with a recovery path; only bad input fails.
8. **No glob or YAML dependency.** A ~100-line glob compiler (`**`, `*`, `?`, `{a,b}`, `[…]`) and a YAML subset (scalars, inline and block lists) cover instruction frontmatter.
9. **The environment block is a contributed document, not a second prompt.** With `environment` on, the plugin adds one `Contributed` document (`notrecode:environment`) through `contribute(instructionsResolve).finalize`, the same seam every other plugin uses, so the kernel and every caller stay unchanged. Its text is built from the facts alone — the resolution's own workspace root, and the `model` and `reasoningEffort` the caller named — with no time, counter, quota or run id in it: two turns on the same model, effort and workspace send the same bytes, and the frozen prompt prefix of a native thread or a CLI's own session keeps them. A fact nobody knows is left out rather than guessed: the provider is named only where the model's prefix is a built-in CLI runtime (`claude-code/opus` → `claude-code CLI`), and the sign-in kind is never named, because a CLI takes its provider's subscription or an API key alike (`plugins/ai-accounts/src/drivers.ts` reads both). Never an account's name, id, e-mail or profile folder; an `anthropic/…` id says nothing because the same id runs on a key or on a CLI that takes pairs. Off, the plugin contributes nothing at all, so the documents are byte for byte what they are without the setting.

## Tests

`pnpm exec vitest run plugins/instructions/test`

## Open

1. Rule folders in global roots (`~/.claude/rules`) are not scanned; only `fileNames` there.
2. Block-level HTML comments are not stripped (Claude Code strips them).
3. No `claude-md-or-agents-md` exclusivity setting: every configured file name loads.
4. No push notifications on change: callers re-run `resolve` per turn (cheap with the cache). A `subscription` operation fed by a file watcher fits once the harness has a watcher service.
5. External imports have no interactive approval of their own: `externalImports: 'trusted'` follows the project-trust floor (`notre trust grant`, G9), and the other values stay static. Approving one import at the point of use, the way Claude Code asks once per project, is not implemented.
6. Per-file size truncation for on-demand files (Claude Code's 40k-char cut) is not implemented; oversized files are skipped whole.
7. Remote (URL) instructions from config, as opencode supports, are not implemented.
8. Six oxlint warnings remain (`no-conditional-empty-object-spread` for optional schema keys, `no-known-value-widening` in the YAML subset); no errors.
