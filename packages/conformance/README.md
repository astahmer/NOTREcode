# @notrecode/conformance

The suite every plugin and adapter runs to prove it behaves like a notrecode plugin: the same checks for first- and
third-party code, reusable from any test (gap rows I13 / B10 / X4 in [plans/14-gap-audit.md](../../plans/14-gap-audit.md)).
It reports and never fixes: each finding names the operation, what is wrong and the fix.

## Plugins: `runConformance(plugin, options)`

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assertConformance } from '@notrecode/conformance'
import { Effect } from 'effect'
import notes from '../src/plugin.ts'

it.effect('notes is a conforming plugin', () =>
  assertConformance(notes, {
    sources: { directory: new URL('../src', import.meta.url).pathname },
    smoke: [{ operation: 'notes.list', input: {} }],
  }).pipe(Effect.provide(NodeServices.layer)),
)
```

`runConformance` returns a `ConformanceReport` (`{ plugin, version, operations, checks: [{ check, status, findings, note? }] }`,
an Effect Schema) and never fails; `assertConformance` fails with `ConformanceFailed` (the formatted report, the failed
check ids and a hint) when any check failed; `formatReport` prints one. `R`, what the plugin's setup needs, is provided
by the caller, plus `FileSystem`, `Path` and `ChildProcessSpawner` (`NodeServices.layer`).

| Check                 | Fails when                                                                                                                                                                                                                                                      | Rule                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `contracts-serialize` | an input, output or error codec has no JSON form (a `Schema.declare` without a JSON codec, which encodes as "Expected JSON value" at the transport), its JSON Schema does not survive a round trip, the id is not `<group>.<verb>`, or the description is empty | AGENTS.md architecture 5 |
| `writes-say-when`     | a mutation (not marked `readOnly`) does not say "runs only when …"                                                                                                                                                                                              | writing plugins 2        |
| `destructive-confirm` | an operation marked `destructive` takes no required `confirm: true` and does not name, in `asksAs.onlyWith`, the Boolean fields without a default that alone make it ask; a destructive-sounding verb without one is a warning                                  | writing plugins 2        |
| `errors-hint`         | a tagged error in an operation's error schema has no `hint` field                                                                                                                                                                                               | writing plugins 4        |
| `exposure-classified` | an operation is neither a `Tool`, a `Resource` read/watch nor an `Internal` with a reason — in the plugin's own `exposeTools` marks or the `exposures` passed in                                                                                                | golden rule 3            |
| `isolated-setup`      | the plugin does not load in a fresh kernel with only `requires` and the caller's services (an undeclared requirement: `UnknownOperation`, a failed setup), or a smoke call fails; an operation nobody implements is a warning                                   | golden rule 6, plans 02  |
| `isolated-grants`     | given `isolation: { directory, entry, grant }`, the plugin host's untrusted path (a generated shim, a `node --permission` child with exactly the grant) does not load it, register its operations or serve the smoke calls                                      | P-1 isolation            |
| `no-node-imports`     | given `sources: { directory, allow? }`, a source file imports a Node built-in (`node:` or bare `fs`, `child_process`…), statically, dynamically, with `require` or inside a child-script string                                                                 | AGENTS.md Effect 5       |
| `hot-reload`          | unloading and loading again twice (make-before-break `kernel.reload`) is rejected, leaves the setup scope open, leaves its operations resolvable, does not re-run setup, or a smoke call fails after a reload                                                   | architecture 6           |

`companions: [...]` are plugins shipped with the target (one built-in entry): loaded and unloaded together with it, so
`hot-reload` does not unload a plugin while a sibling still contributes to its operations. `skip: [...]` turns a check
off with the reason in your test. `isolated-grants` and `no-node-imports` are skipped
(with a note) when their option is missing: built-ins run in-process, so they have no grant to test.

## Adapters: `@notrecode/conformance/adapters`

Implementations of one contract must behave the same. Each suite runs every case on a fresh instance of every
implementation; a case fails on a contract breach and otherwise returns an observation that all implementations must
share. `adapterFailures(report)` lists each diverging case with what every implementation observed.

| Suite                                                  | Contract                                                                              | Cases                                                                                                                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `configStoreConformance({ project, implementations })` | `ConfigStore` (`@notrecode/runtime-contracts/services`)                               | missing reads none; round trip; a write replaces, never merges; installation / project / thread targets separate; a write is announced on `changes`; distinct locations                        |
| `artifactStoreConformance({ implementations })`        | `ArtifactStore` (`@notrecode/artifacts`)                                              | missing reads none; all 256 byte values round-trip; idempotent writes; empty blob is not missing; remove (and remove missing); keys independent                                                |
| `busTransportConformance({ implementations })`         | `BusTransport` (`@notrecode/events-bus`), as `{ forBus }` handles over one shared log | fresh head 0; increasing offsets read back in order; cursor and limit; a second handle sees the same records; a bus on one handle delivers another bus's publishes; prune keeps recent records |
| `sqlStorageConformance({ implementations })`           | the `SqlClient` behind `@notrecode/storage/platform-sqlite`                           | migrations apply once; integer / real / unicode / blob / null round trip; a failed transaction rolls back; `INSERT … RETURNING`; foreign keys enforced                                         |

`runAdapterSuite({ suite, cases, implementations })` runs any other contract the same way.

## Results on the built-ins (2026-11-25)

`packages/conformance/test/builtins.system.test.ts` runs every built-in plugin (the runtime's entries and the CLI's
capabilities, ~50 plugins) with the classification the MCP plugin serves, and `no-node-imports` over every
`plugins/*/src`. Each plugin loads beside the other plugins of its built-in entry (`companions`: models with its
providers, tools-core with the context-env decorator) and the entries its manifest lists in `requires.plugins`.
[artifacts/builtins.md](artifacts/builtins.md) is the report by plugin; `test/builtins-baseline.json` holds the failing
checks, so a new failure fails the test and a fix asks for the baseline to shrink (`NOTRECODE_CONFORMANCE_UPDATE=1`
rewrites both; run `pnpm run fmt` after).

The baseline is empty again since 2026-12-23: every built-in passes every runnable check. 28 plugins and two source
folders had drifted while landings rarely selected this file, and were fixed at the source. The Node adapters it allows are the
reviewed list of `tooling/tree-rules/node-adapters.ts`, not a copy. The first run (2026-11-24) failed 20 plugins; they
were fixed the same way:

1. **Undeclared requirements** (`isolated-setup`, `hot-reload`): `requires.plugins` on the CLI entries `workspace`
   (threads, tools), `checkpoints` (runs, threads), `code-intel` (tools), `agent-loop` (runs, threads, models),
   `codemode` (models) and `watchtower` (runs); the model providers and `cli-context-env` needed only their entry
   siblings, which the suite now loads as companions.
2. **Destructive without opt-in:** `backlog.remove` previews the selected items unless confirmed.
   `prompts.remove`, `memory.forget`, `workspaces.remove`,
   `checkpoints.rewind` and `processes.shutdown` take `confirm: Schema.Literal(true)`; a call without it is the kernel's
   `InvalidInput`, so the plugins' own "not confirmed" errors were deleted.
3. **Errors without hint:** `RunSuspended` (a constructor-default hint), `ModelError` (a `hint` per reason, next to the
   message), `InstructionsError` (`recovery` renamed `hint`).
4. **Write without consent line:** `compositions.propose`, fixed by its owner.

The one warning left is `runs.body` having no implementation when runs loads alone: a contract run kinds implement.

`notre plugins conformance <id>` (`plugins.conformance` in the plugin manager, every channel) runs the same suite on an
installed plugin: a built-in in a scratch runtime on a temporary home, an installed or hot plugin from the operations
it serves plus `isolated-grants` with exactly what its manifest requests.

## Design decisions

1. **Runtime checks, not a second linter.** `pnpm run audit` reads syntax; this suite loads the plugin: contracts as
   the kernel sees them, exposure as `tools.exposed` resolves it, setup and reloads in a real kernel. A third-party
   plugin gets the same verdict without our repository's tooling.
2. **Exposure is read from the plugin's own marks** (a base `tools.exposed` implementation is loaded beside it) plus any
   catalog the caller passes, so a plugin classified elsewhere (the agent CLI catalog) is not a false failure.
3. **Isolation means two things.** `isolated-setup` loads the plugin with only its declared requirements (what
   `requires.plugins` promises); `isolated-grants` runs it as an untrusted installed plugin through the plugin host's
   generated-shim path, the same code `plugins.install` uses.
4. **Adapters are compared, not only asserted.** Each case returns an observation; implementations that pass every
   assertion but observe different values still diverge (a store that merges on write, a transport whose head starts
   elsewhere).
5. **Bun and Durable Object drivers** run the same `sqlStorageCases` from their own test environment (workerd, `bun
   test`); this package's tests run on Node only.

## Tests

`pnpm exec vitest run packages/conformance`:

1. `test/plugin-checks.test.ts`: a conforming fixture passes every runnable check; a fixture with one breach per rule
   fails exactly that operation (silent write, destructive without opt-in, error without hint, unclassified, opaque
   schema); state kept outside setup fails `hot-reload` at load 2; an undeclared requirement fails `isolated-setup` and
   passes once declared; `no-node-imports` reports file:line and honours `allow`; `assertConformance` fails with the report.
2. `test/adapters.test.ts`: the four suites on the shipped implementations agree; a divergent and a broken
   implementation are reported with each observation.
3. `test/builtins.system.test.ts`: the built-in run above, against the baseline.
4. `docs/test/hello-plugin.system.test.ts`: `isolated-grants` passes for the guide's plugin in a real isolated child.
