# @notrecode/cli-plugin

The public API a plugin's `notre` command is written against. A plugin declares its commands in its own manifest (`notrecode.cli`), the CLI generates one lazy loader per row, and the module itself is imported only when a person runs that command — so `notre --help` never boots a plugin ([plan 13](../../plans/13-cli.md)).

`apps/cli` holds only the bootstrap: the entry point, the parsers, the shell, and the commands that must run before any plugin loads (`node --run commands:check`, backed by `tooling/cli-commands/commands.ts`, names each one and why).

## Declaring a command

```ts
// plugins/budgets/src/cli/budgets.ts, exported as `@notrecode/budgets/cli/budgets`
import { defineCliCommand, Output } from '@notrecode/cli-plugin'
import { Effect, Schema } from 'effect'

export const list = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Ended budgets too.' })) }),
  run: ({ flags }) => Effect.flatMap(Output, out => out.line(flags.all === true ? 'every budget' : 'live budgets')),
})
```

and one row in `package.json`:

```json
{
  "path": ["budgets", "list"],
  "summary": "Spent, remaining and forecast per budget, fullest first.",
  "module": "./cli/budgets",
  "export": "list",
  "operations": ["budgets.list"],
  "capabilities": [],
  "json": "Budget[]",
  "replaces": ["budgets.list"]
}
```

- `path`, `summary`, `json`, `complete`, `alias`, `repl`, `remote` and `featured` are what help, completion and the typo guard read — from the manifest, without loading the module.
- `operations` is what replaces a generated command for those operations (`replaces`), and what the boot narrows to for a one-shot query.
- `capabilities`: `[]` boots the core profile (no model provider, no tools, no agent loop); **omitted** boots every capability, which a command needs when a turn may call any tool. One capability boots only its own set.
- `remote`: omitted takes `--remote` like a generated command; `{ "localOnly": "<why>" }` stays in this process; `{ "url": "<why>" }` takes `--url` for work only a running server can do.
- `repl: false` for a command that streams or owns a process.
- The flag and argument descriptions live in the module's Schema (`annotate({ description })`), because the generated syntax table is what `--help` prints.

`node --run regen` rewrites the generated tables (`apps/cli/src/contributed*.gen.ts`) from the manifests: never hand-edit them, and commit them with the move.

## What a command gets

| Service       | What it is                                                                                                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Caller`      | The operation calls: this process's kernel, or the installation's `notre serve` (`remote: false`/`true`). `invoke`, `invokeTyped`, `invokeEncoded`, `stream`, `streamEncoded`.                                                                                      |
| `Output`      | `write`, `line`, `status`, `diagnostic` — the one place a command writes, so `--json`, `--quiet` and a pipe behave the same everywhere. `render(value, human)` prints the bare value with `--json`, the command's human form otherwise, and nothing when `--quiet`. |
| `Confirm`     | Ask a person a question on the terminal (`ConfirmOptions`), with the CLI's own approval rules.                                                                                                                                                                      |
| `Server`      | The installation's running `notre serve`, for a row that declared `remote.url`.                                                                                                                                                                                     |
| `CliSettings` | `--json`, `--quiet`, `--verbose`, colour, width and the two terminal answers, decided once from argv.                                                                                                                                                               |
| `CliVersion`  | The `notre` build's own version, for a command that names a release asset.                                                                                                                                                                                          |
| `CliKernel`   | This process's kernel, project and participant — for a command that serves another program on its own stdin/stdout.                                                                                                                                                 |
| `Scope.Scope` | The command's own lifetime: what `prepare` acquires is released when `run` returns.                                                                                                                                                                                 |
| Platform      | `FileSystem`, `Path`, `ChildProcessSpawner`, `Stdio`, `Terminal`, provided once by the entry point.                                                                                                                                                                 |

Everything else a command reads about the installation is an operation (`config.resolve`, `runtime.info`), so the same code serves the CLI, the server, an agent turn and a peer.

## Before the profile boots

`prepare` runs in the CLI's own process, before any kernel exists, and returns what `run` needs from there:

- `plugins`: kernel plugins the command contributes to the profile it boots (a session guard, a delivery queue).
- `pluginLoad`: `'watch'`, `'once'`, `'off'`, or `'config'` — the installation's own `plugins.load` (default `watch`), which a long-running command wants so its turns see the plugin files the rest of the installation runs.
- `boot: 'none'`: boot no profile at all — a worker process that dials out and owns its own process. Reaching `Caller` or `Server` then fails with the reason.
- `environment`: variables the boot reads ahead of the environment (`NOTRECODE_HOME` for a throwaway installation).
- `value`: handed back to `run` as `prepared`.

## In this process only

A command that serves a program over its own stdin and stdout (`notre acp`, `notre mcp serve`) posts its calls from that program's loop, so it needs the profile this process booted, not a caller that may point at another machine:

```ts
run: () =>
  Effect.flatMap(cliKernel, ({ kernel, project }) =>
    Effect.flatMap(
      Effect.promise(() => import('@notrecode/acp')),
      acp => acp.serveStdio({ kernel, project }),
    ),
  )
```

`CliKernel` has no value by default, is provided only where a profile booted here, and reading it on `--remote` fails with "this command runs only in this process — drop --remote". A command that never reads it is unaffected.

## Subpaths

- `@notrecode/cli-plugin` — everything above.
- `@notrecode/cli-plugin/presentation` — the vocabulary human output is drawn with (a key/value block, a status word, an empty state, an age), pure text in and out; `--json` never comes from here.
- `@notrecode/cli-plugin/tui` — the contract a plugin's `./tui/<screen>` module implements, loaded by the TUI only when its screen first opens.
