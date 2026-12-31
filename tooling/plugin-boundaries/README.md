# plugin boundaries

Two checks over the same question — does this module import what its owner exposes? — live here.

1. An import that crosses into another plugin's files instead of the specifier its package publishes.
2. A CLI command module in `apps/cli` that imports one plugin's operations and nothing of the CLI's own: that command
   belongs in the plugin (A1).

## 1. Plugin imports

A plugin is a package. Its `exports` map is its contract: everything under `src/` that the map does not publish is
internal, and no other plugin may import it. This check reads every plugin source in the workspace and reports an import
that crosses into another plugin's files instead of the specifier its package publishes.

### What counts

1. `unexported-subpath`: `import { x } from '@notrecode/usage/src/usage-store.ts'`, when that package's
   `exports` publishes `@notrecode/usage` and `@notrecode/usage/contracts` but not that subpath.
2. `relative-into-another-plugin`: `import { x } from '../../observability/src/usage-store.ts'`, a relative path whose
   target lands inside another plugin's directory.

A plugin's own files are its business, `packages/*` libraries are not plugins, and another plugin's published specifier is
the way in. Test files are skipped on purpose: a test drives another plugin's real implementation rather than a mock.

### The list

`allow.json` holds the reviewed crossings kept on purpose, each with the file, the specifier and a reason. An entry
matches that exact pair, so an edited path or specifier stops matching and the crossing fails again.

It is empty: no plugin source reaches into another plugin's internals today. The crossings that exist are test files
(`plugins/web-auth/test/guests.test.ts` imports `../../members/src/plugin.ts`, and its neighbours), which the check skips
by design.

## 2. CLI command modules

Golden rule 1 puts a capability where its plugin is: the plugin that owns the operations ships the command, and the CLI
keeps only the wiring no plugin owns. A command that calls one plugin's operations and nothing else is a command that
never had to live in `apps/cli` — every channel (CLI, MCP, web palette, another plugin) already reaches those operations
through the plugin itself.

### What counts

`tooling/plugin-boundaries/cli-commands.ts` reads every `apps/cli/src/commands/*.ts` with the same parser as the import
check, and reports each plugin named by a module's `@notrecode/<plugin>/contracts` imports, even when it imports CLI-core
modules. A command naming several plugins is marked split so each part can move into its plugin.

- CLI-core modules are the allowlist `CliCommands.core` in `cli-commands.ts`, each entry with its reason: `runtime.ts`,
  `served.ts`, and the core commands `serve*`, `setup*`, `lkg`, `upgrade`. A command that boots the kernel, supervises
  the served server, provisions the home directory, moves the installation between builds or upgrades it is the CLI's
  business; its own file is exempt by path for the same reason.
- `@notrecode/<package>/contracts` where the package is a `packages/*` library (`@notrecode/runtime-contracts`) is not a
  plugin, and an implementation subpath is the import check's business, not this one's.

### The ratchet

`cli-commands.json` lists today's offenders, by command module and plugin. It may only shrink: a new one fails, and a row
whose command has moved into its plugin fails too, asking to be dropped. Regenerate it after a move instead of editing
it:

```sh
node tooling/plugin-boundaries/cli-commands.ts --write
```

The same command without `--write` prints what the file is missing and what it should drop, which is what a landing
reads.

## Running them

Both checks are unit tests and run in `node --run lint` as `lint:boundaries`, together with the tests of
`tooling/tree-rules` and on two workers ([why](../tree-rules/parse.ts)). On their own:

```sh
pnpm exec vitest run --project unit tooling/plugin-boundaries/test
```

The import check reads and parses about 900 files, so it sets its own budget.
