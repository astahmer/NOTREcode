# @notrecode/sdk

Drive notrecode from code. The SDK is one more channel beside the `notre` CLI, the MCP server, the web UI and agent tools: it calls the same kernel operations, under the same participants, guards, approvals and exposure rules, with one typed client over two connections.

1. `connectLocal(options?)` boots the runtime in this process, lazily (on the first call), with the runtime's built-ins plus models, the agent loop, instructions and memory.
2. `connect(url, { token })` dials a server (`notre serve`) over [`@notrecode/transport`](../transport/README.md). Browser-safe from `@notrecode/sdk/client`.

Both return the same `NotrecodeClient`.

## Examples

A local script (Node 24 runs it as is):

```ts
import { connectLocal, errorHint } from '@notrecode/sdk'

await using NOTREcode = connectLocal({ project: process.cwd() })
try {
  const result = await notrecode.chat('new', 'Summarize the open TODOs in this repo', {
    onEvent: event => {
      if (event._tag === 'TextDelta') process.stdout.write(event.delta)
    },
  })
  console.log('\n', result.state, result.threadId)
} catch (error) {
  console.error(error, '\n→', errorHint({ error, channel: 'sdk' }))
}
```

A remote server (token from `server.tokens` in its `config.json`; the operations used must be in its `server.expose`, e.g. `["@default", "agent.run", "agent.events", "tools.list"]`):

```ts
import { connect } from '@notrecode/sdk'

const notrecode = await connect('http://127.0.0.1:7340', { token: process.env.NOTRECODE_TOKEN ?? '' })
const thread = await notrecode.threads.create({ title: 'Nightly triage' })
for await (const event of notrecode.messages.watch({ thread: thread.id })) {
  if (event._tag === 'Delta') console.log(event.message.parts)
}
```

A browser (no Node module is imported; the global `WebSocket` is used):

```ts
import { connect } from '@notrecode/sdk/client'

const notrecode = await connect('wss://notrecode.example.com', { token })
const { threads } = await notrecode.threads.list({})
```

The initial browser chunk is 221 466 B minified, 69 803 B gzip (Rolldown, 2026-11-27). The JSON Schema compiler loads only when a call needs a local contract fingerprint. [The bundle test](test/browser-bundle-size.test.ts) keeps the initial download under 73 000 B gzip and checks every chunk for XState.

Effect programs use `client.effect` (or `localConnection` / `remoteConnection`): the same calls as `Effect` and `Stream` with the operation's typed error, plus `chatEffect`.

### Bundled local mode: `@notrecode/sdk/bundled`

`pnpm --filter @notrecode/sdk run build` writes `dist/index.mjs`: the Promise API (`connectLocal`, `connect`, `errorHint`, the error classes) as one self-contained Node bundle, Effect included. A script's first `connectLocal()` call retires ~1.9 G instructions from it against ~8.8 G from the sources (2026-11-25, Apple M4, [plans/20-build.md](../../plans/20-build.md)); keeping `effect` as an import would leave ~6.5 G, because most of the startup is Effect's module graph, not type stripping. Because the bundle carries its own Effect, its `connectLocal` takes no Effect values (`platform`, `plugins`, `builtins`), and `client.effect` values belong to that copy: Effect programs import `@notrecode/sdk`. In the workspace, types come from `src/bundled.ts`. The build also writes `dist/index.d.mts` (`build-types.ts`, oxc isolated declarations of that file and the generated registry), so a project outside the repository types a script with `dist/` alone: `call` and `stream` by operation id, `close`, `errorHint` and the error classes. The namespaced calls and `chat` work at runtime but are not declared yet. Build before running, as `dist/` is not checked in.

## API

| Member                                    | What                                                                                                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call(operation, input?)`                 | One unary call with a contract object (`threadsCreate` from `@notrecode/threads/contracts`): decoded input and output types.                                                                 |
| `call('<id>', input?)`                    | By id, with JSON values. Ids in `OperationRegistry` (generated, below) are typed; any other id takes and returns `Schema.Json`.                                                              |
| `stream(operation \| '<id>', input?)`     | A stream or subscription as an `AsyncIterable`; leaving the loop cancels it on the server.                                                                                                   |
| `threads.*`, `messages.*`, `presence.get` | `create get list search watch rename archive unarchive fork export import`; `send list watch`.                                                                                               |
| `agent.*`, `agents.*`                     | `run steer interrupt events context tools compact`; `list get`.                                                                                                                              |
| `runs.*`                                  | `start get list watch approve reject cancel pause resume retry kinds`.                                                                                                                       |
| `tools.list/search`, `events.*`           | What is exposed (with JSON Schemas); the event hub (`watch recent publish`).                                                                                                                 |
| `chat(threadId \| 'new', text, options?)` | Posts the text, runs the agent (`agent.run { wait: true }`) and resolves `{ threadId, runId, state, text, messages }`. `onEvent` gets live agent events and every stored reply as `Message`. |
| `participant()`, `channel`, `close()`     | Who calls run as; `'local'` or `'remote'`; closes the runtime or the socket (`await using` works).                                                                                           |
| `errorHint({ error, channel })`           | The recovery path for any rejection: the error's own `hint`, or what to change for kernel/transport errors (expose the operation, fix the token, enable the plugin…).                        |

`LocalOptions`: `home` (`NOTRECODE_HOME`), `project` (default: cwd; `null` for none), `env` (config variables such as `NOTRECODE_SECRET_<ALIAS>`, layered over the process environment), `profile: 'server'` (also binds the transport; its address is in `runtime.info`), `server`, `pluginLoad` (default `off`), `capabilities` (subset of `models`, `agent-loop`, `instructions`, `memory`), `scripted` (scripted model turns, made the default model), `builtins`, `plugins`, `platform`. The capability ids are `notre`'s, so one `config.json` (`plugins.builtin.<id>`) configures both.

### Errors

A call rejects with the error value itself, not a wrapper:

1. A contract call (`call(op)`, the namespaces) fails with the operation's own class (`ThreadNotFound`, `AgentNotFound`…), locally and remotely alike: the transport decodes it with the operation's error Schema.
2. A call by id fails with `OperationFailed { operationId, error }`, `error` being the encoded body, like the kernel's encoded boundary.
3. Kernel and transport errors: `OperationDenied` (a guard, or `by: 'transport'` for an operation the server does not expose), `ApprovalRequired`, `ResolutionError` (not loaded), `InvalidInput`, `PlanDrift`, `Unauthenticated`, `Disconnected`, `ProtocolError`. A local boot failure (`InvalidConfig`, `SecretNotFound`) rejects the first call.

## Typed access to every exposed operation: `pnpm run sdk:gen`

`src/generated/operations.ts` types every operation `tools.list` exposes (input and output as JSON, from their JSON Schemas), so `call('<id>', …)` is checked. The generator boots a fresh installation with the first-party built-ins, sorts by id and hoists object shapes used more than once (named after the property, or the `_tag`, that holds them), so the file is small (about 15 KB for 28 operations) and byte-stable. It also exports `exposedOperationIds`, the ids `--augment` must skip. `--check` fails when the file is stale; a test does the same through the generator.

A plugin author types their own operations without touching the SDK:

```sh
# against an installation that loads the plugin (or --url ws://… with the token in $NOTRECODE_TOKEN)
pnpm run sdk:gen --home ~/.notrecode --project . --augment --out src/notrecode-operations.ts
# narrower: only the plugin's own ids, when the installation exposes more than you want typed
pnpm run sdk:gen --home ~/.notrecode --project . --only 'notes.*' --augment --out src/notrecode-operations.ts
```

The `--augment` file adds the operations to `OperationRegistry` (`declare module '@notrecode/sdk/registry'`), so `client.call('notes.list', …)` is typed in that project. Ids the SDK's own generated registry already declares are skipped — re-declaring one would fail the consumer compile with `TS2430` — and both the file's header and the command's output list them (`skipped N operation ids that @notrecode/sdk already exposes: …`), so a stale SDK or an unexpected id is visible instead of silently missing.

## Design decisions

1. **One core, two channels.** `Connection` (Effect) has `invoke`/`stream` with contract objects and `invokeEncoded`/`streamEncoded` by id. Locally they run `kernel.invoke` / `invokeEncoded` inside a `ManagedRuntime`; remotely the transport client (a by-id call uses a JSON stand-in contract, and the server still decodes with the real one). The Promise client is built once over that interface, so both channels share every method.
2. **Lazy local boot.** `ManagedRuntime` builds the profile layer on the first call; boot recovery is awaited before any call (as `notre` does), and every call runs as the configured participant scoped to the project, with a fresh correlation id.
3. **Promise first, Effect underneath**, like the opencode SDK; rejections are `Cause.squash` of the failure, so `instanceof` works. Streams are `AsyncIterable` (Claude Agent SDK, Codex SDK style); `chat` is the `query()` / `thread.run()` equivalent.
4. **`chat` results come from the thread, not from live events.** Live `agent.events` are in-process and best effort over a socket; the result and the `Message` events come from `messages.list` and the resumable `messages.watch`, so nothing stored is missed. After the run returns, live events get `drain` (default 2 s) to arrive.
5. **No new operation, no exposure bypass.** The SDK only calls operations; what a remote token reaches is `server.expose`.
6. **Generated file is formatted by the generator**, not oxfmt (`packages/sdk/src/generated/**` is in `.oxfmtrc.json`'s ignore list), so `fmt` cannot make it stale.

## Tests

`pnpm exec vitest run packages/sdk`:

1. `test/local.test.ts`: a lazily booted local client creates a thread and runs scripted chats (`'new'` and an existing thread) with text deltas, `TurnFinished` and every reply streamed to `onEvent`; a call by id typed from the registry; typed errors (`ThreadNotFound` by contract, `OperationFailed` by id, `ResolutionError` for an unloaded operation) with hints; a broken `config.json` rejects the first call with its hint; compile-time checks of the typed overloads.
2. `test/remote.system.test.ts` (loopback sockets): a server-profile runtime with a configured token; a refused token is `Unauthenticated` with its hint; the remote client's participant and thread provenance come from the token; a scripted chat over the socket; a `messages.watch` loop exits cleanly; `ThreadNotFound` decodes to the same class; an unexposed operation is `OperationDenied` with the `server.expose` hint.
3. `test/codegen.test.ts`: sorting, hoisting, optional keys and quoting; augment mode and the skipped-ids header note; the checked-in registry equals the generator's output from a fresh installation, twice in a row.
4. `test/augment-compile.system.test.ts`: an `--augment` file generated **without `--only`** compiles in a temp consumer project with tsrs and types `client.call('notes.list', …)` while the ids the SDK already exposes are skipped (a re-declaration would be `TS2430`); a wrong input fails the compile.
5. `test/browser-entry.test.ts`: the `/client` entry's import graph (walked with `oxc-parser`) has no `node:` specifier, no Node-only package and no Node global, and every bare import is on the reviewed browser-safe list. XState is not on it: a contract that reaches a state machine fails here. `pnpm run verify:periodic --only sdk/browser-bundle` bundles the same entry with rolldown for the browser.
6. `test/browser-bundle-size.test.ts`: the `/client` entry bundled and minified by rolldown for the browser is one initial chunk under 73 000 B gzip. Contract compilation and the insecure-context SHA-256 fallback load on demand. No chunk includes `xstate` or `run-machine.ts`.
7. `test/bundle.system.test.ts`: `build.ts --out-dir` writes `@notrecode/sdk/bundled`; no chunk imports `effect`, `@effect/*` or `@notrecode/*`, and a script run from a temp directory with no `node_modules` creates and lists a thread through it. Leaving `effect` external fails it.
8. `test/bundled-types.system.test.ts`: `build-types.ts` emits declarations that import nothing outside `dist/`; a consumer in a temp directory with no `node_modules` compiles against them, and a wrong input to a registered id fails the compile. Before the façade was annotated, the emit failed with `TS9007`.

## Open

1. The capability built-ins (`models`, `agent-loop`, `instructions`, `memory`) duplicate a subset of `apps/cli/src/profile.ts`; moving that list into `@notrecode/runtime` (or a shared package) would let the CLI, the SDK and tests share one composition. Tools (`fs.*`, `shell.*`) are not included: pass them through `builtins`.
2. `chat` has no approval loop: a turn that parks (`state: 'waiting'`) resolves with that state and an `ApprovalNeeded` event; approve with `runs.approve` and wait on `runs.watch`.
3. Promise rejections lose the error type at compile time; the Effect surface keeps it.
4. The generated registry covers unary exposed operations (what `tools.list` lists); streams are typed through contract objects only.
5. `--augment` skips the ids the SDK's generated registry already declares and lists them in the file and the command output; its consumer-project compile is `test/augment-compile.system.test.ts`.
