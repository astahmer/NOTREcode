# @notrecode/config

Settings as operations (golden rules 2 and 5): a registry of every setting with its Schema, default, description and
scopes; where each effective value comes from; what differs from the defaults; validated writes; and a versioned,
shareable export that never carries a secret. The CLI (`notre config …`), the web Settings › General tab, agents and MCP
call the same `config.*` operations.

![Settings › General on a desktop](../../plugins/config/artifacts/config-desktop-01-general.png)

| Phone: Modified filter, a refused value                          | Phone: Settings › Export and import, an import preview            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------- |
| ![](../../plugins/config/artifacts/config-phone-02-modified.png) | ![](../../plugins/config/artifacts/portable-phone-03-preview.png) |

Recorded CLI sessions: [`plugins/config/artifacts/config-session.txt`](../../plugins/config/artifacts/config-session.txt), and [`plugins/config/artifacts/config-live.txt`](../../plugins/config/artifacts/config-live.txt) (a running `notre serve` applying `notre config set` from another shell, without a restart).

## Operations

| Operation                                                                            | Kind         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.schema` `{ plugin?, key? }`                                                  | query        | Every plugin's settings: key, description, JSON Schema, default (or `hasDefault: false` when the plugin computes it), scopes, `apply` (`live` / `reconnect` / `restart`), `secret`, the env variable that overrides it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `config.get` `{ key?, plugin?, project?, thread? }`                                  | query        | Effective values with `source` (`default`, `installation`, `project`, `thread`, `env`), every layer that sets it (with its file and whether it loads), `modified`, and a `note` when a merge rule decided (stricter approval, concatenated directories, a project config replacing a plugin config whole, an untrusted project, an env override).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `config.set` / `config.unset` `{ key, value?, scope?, thread? }`                     | mutation     | Writes one key at `installation` (default), `project` or `thread`. The whole resulting file is validated first (file Schema with unknown keys rejected, project-only restrictions, known built-in ids, the built-in's own config Schema); nothing is written when it fails. Returns the previous value, the new effective value, `restartRequired`, and `live`: what the running runtime did (`generation`, `pendingRestart`, or `failed` with a hint when it kept its previous settings). `--thread <id>` alone means the thread scope. A key one level or more inside an object setting (`web.theme.mode`) writes that field into the value in effect and validates the whole setting; a field the setting's Schema does not name fails with its real fields. `approvals.mode` and `trust.*` change only for a human caller. `unset` removes the key and every object it leaves empty. |
| `config.diff` `{ plugins?, thread? }`                                                | query        | Registered settings that differ from their defaults and pending untrusted ones, grouped by plugin, with value, default and source; an installed plugin's own config is `notre plugins info <id>`, its grants `notre plugins permissions <id>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `config.search` `{ query, modified?, limit? }`                                       | query        | Every word must match the key, plugin or description (case and accents ignored, key matches rank first); `@modified` in the query or `modified: true` keeps non-defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `config.export` `{ plugins?, keys?, scopes?, includePlugins?, full?, project? }`     | query        | `{ document, share, bytes, redacted }`: the versioned document below, plus a `notre1.` share string when it fits `config.shareMaxBytes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config.import` `{ document \| share, plugins?, mode?, apply?, confirm?, project? }` | mutation     | Without `apply`: a preview (the changes, unknown plugins with install hints, secrets this side cannot resolve) and nothing written. `apply: true` needs `confirm: true` (no default). `merge` (default) keeps local settings the document does not name; `replace` unsets them within the selected plugins and scopes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `config.write` `{ document, scope?, dryRun? }`                                       | mutation     | Replaces a whole scope file after validating it (the `notre config edit` flow); reports the keys that changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `config.location` `{ scope? }`                                                       | query        | Where a scope is stored and its raw document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `config.changes`                                                                     | subscription | Every write this process makes, as it is made; the web view reloads on it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Keys and scopes

1. Runtime settings keep their file path: `server.port`, `approvals.mode`, `trust.default`, `plugins.load`, … (`plugin: "runtime"`).
2. Each built-in gets `<id>.enabled` (`plugins.builtin.<id>.enabled`) and one key per top-level field of its config Schema: `runs.pollIntervalMillis` is `plugins.builtin.runs.config.pollIntervalMillis`. `BuiltinPlugin.configSchema` (runtime) carries the Schema; a field's `description`/`default` annotations win over the registry's notes for built-ins that predate it.
3. Scopes mirror `mergeConfig`: installation-only keys (identity, storage, server, secrets, trust, fleet, federation) refuse `project`; built-in keys take installation and project. The thread scope is declared per key: `approvals.mode` (runtime) and each built-in's `threadSettings` (`agent-loop.agent`, which only a thread may set, `agent-loop.modelRoute`, `agent-loop.deferred`, `agent-loop.compaction`, `codemode.toolMode`, `workspace.autoWorkspace`). A thread's own value wins for that thread whatever the merge rule (`note` says so); every other thread keeps the project and installation value.
4. `apply` comes from the runtime (`runtimeSettings`): every built-in key, `approvals.mode`, `trust.*`, `server.tokens`, `server.expose`, `secrets`, `plugins.directories` and `federation.*` are `live` (the runtime rebuilds the next generation); `server.host`, `server.port` and `fleet.*` are `reconnect` (the server rebinds, clients reconnect); only `dataDir`, `sqlite`, `planCacheCapacity`, `participant`, `plugins.load` and `plugins.probation` are `restart`, each with its reason in `runtime.info.pendingRestart`. Thread values are read per call by their consumers through `config.resolve` (runtime).

### The export document

```json
{
  "format": "notrecode.config",
  "version": 1,
  "exportedAt": "2026-11-24T09:35:00.099Z",
  "selection": { "plugins": null, "keys": null },
  "settings": [{ "key": "server.port", "scope": "installation", "value": 8080 }],
  "plugins": { "builtin": [{ "id": "tracing", "enabled": true, "enabledByDefault": false }], "directories": [], "installed": null },
  "secrets": ["CLI_TOKEN"]
}
```

1. `settings` holds what the installation and project files set (thread values stay local). Credentials are config values only as `secret:ALIAS` references (Schema-enforced); `secrets` lists the aliases the importer must provide (`NOTRECODE_SECRET_<ALIAS>`). As a backstop, a string that looks like a credential (provider key prefixes, JWTs, long opaque strings, or any non-reference under a `token`/`secret`/`password`/`apiKey` field) is replaced by `secret:REDACTED_<FIELD>` and listed in `redacted`.
2. By default `plugins.builtin` lists only switches that differ from their default and `plugins.installed` only `plugins.list` rows that are not built-in (installed and hot plugins), so a share string stays under `config.shareMaxBytes`; `full: true` (`notre config export --full`) lists every built-in and every row. The importer lists ids it does not have, with the source named in the document (directory, git URL or `npm:<package>`).
3. The share string is `notre1.` + base64url(gzip(JSON)), compressed with the web platform's `CompressionStream`, so the same code runs on Node, Bun, workerd and in the browser. An unknown `version` is refused with the upgrade hint.

## Named user profiles (`profiles.*`)

A profile is one person's shareable set of settings and plugin switches, with a name: start from the minimal
defaults, switch to `full`, or make your own (`mine`), and let each collaborator on a repository add theirs next to it.
Recorded session: [`plugins/config/artifacts/profiles-session.txt`](../../plugins/config/artifacts/profiles-session.txt).

**Not the runtime's profiles.** `local`, `server` and `worker` (`packages/runtime/src/profiles.ts`, `runtime.info.profile`)
are deployment profiles: how a process is assembled. User profiles decide what a person turns on. The names stay apart in
code (`UserProfiles`, `UserProfileFile`, `config.profile` vs the runtime's `Profile`); `profile` alone in this plugin and
the CLI means a user profile.

### Layering

`defaults → installation → profile → project → thread`, by the same rules a project applies over an installation: a
built-in's `enabled` wins per layer and its `config` replaces the weaker layer's whole, plugin directories add up, and
the environment still overrides every file. Approval mode: a profile a person chose (flag, environment, installation)
replaces the installation's mode; one a repository suggested may only tighten it; a project may tighten either. The
runtime applies this at boot and on every live reload (`ConfigLayers.load` overlays the profile on the installation
document before `mergeConfig`), and `config.get` names `profile` as the source with the profile file (and its `extends`
chain) as the location; `config.resolve` (runtime) reports the same `profile` source.

A home profile and a project profile of the same name **stack** instead of one hiding the other: the committed one is
the shared base, the home one is the person's layer over it. A collaborator clones a repository and gets its `mine`;
their `~/.notrecode/profiles/mine.json` adds their accounts, theme and overrides, and every setting the home file is
silent about still comes from the committed one. `profiles.get` reports the layers base-first (`layers`, one `{ source, file }`
per document), and `profiles.list` shows the project row as `(base under the home profile)`. An account never lives in the
committed copy: the runtime refuses a project profile that carries one, with the home path as the fix ([what a shared
profile may carry](#what-a-shared-profile-may-carry)). The active
profile's `accounts` block is references only, and `@notrecode/ai-accounts` reconciles it into the account store on first
use (`accounts.declare`): a declaration matching an unused official CLI login adopts it, one with none gets its own
profile directory to sign in to, and `notre doctor` names any declaration still missing with the command that creates it.

### Selecting one

Strongest first:

1. `notre --profile <name> <command>` or `NOTRECODE_PROFILE=<name>`: this invocation only. The flag is read only before
   the command, so `notre dsh import --profile` keeps meaning a DSH profile.
2. The installation's choice for this project: `profile.projects[<absolute path>]` (`notre profiles use <name> --this-project`),
   stored in the installation file, never in the repository.
3. The installation default: `profile.default` (`notre profiles use <name>`).
4. The project's suggestion: `profile.default` in `.notrecode/config.json` (committed). Anyone's own choice beats it.
5. None: the defaults (`minimal`).

A name nobody has fails the command when it was asked for (1), with the available names; a stale default (2–4) is
reported as `source: missing` and nothing is layered, so one deleted file never stops every boot.

### Where profiles live

| Place    | File                                        | Who                                                                                    |
| -------- | ------------------------------------------- | -------------------------------------------------------------------------------------- |
| built-in | —                                           | `minimal` (the defaults) and `full` (below); reserved names                            |
| project  | `<project>/.notrecode/profiles/<name>.json` | committed: shared settings only, never accounts; read only once the project is trusted |
| home     | `<home>/profiles/<name>.json`               | personal; layers over the project profile of the same name (accounts belong here)      |

They go through the `ConfigStore` (target `{ scope: 'profile', name, project }`), so the SQLite and memory stores keep
them too (`listProfiles`, `remove`). The document (`UserProfileFile` in `@notrecode/runtime`):

```json
{
  "format": "notrecode.profile",
  "version": 1,
  "name": "mine",
  "description": "…",
  "extends": "full",
  "use": ["team", "strict[plugins]"],
  "config": { "plugins": { "builtin": { "backlog": { "enabled": true } } }, "approvals": { "mode": "full-access" } },
  "packs": ["coding-default"],
  "layout": "focus",
  "theme": "light",
  "accounts": [{ "provider": "claude", "name": "claude-work" }],
  "notes": ["…"]
}
```

### What a shared profile may carry

A profile committed at `<project>/.notrecode/profiles/<name>.json` is shared with everyone who clones the repository, so it
holds plugins and general settings and nothing that belongs to one person or one machine. The runtime checks it at boot
and `profiles.import` checks it again before writing, with one rule (`sharedProfileProblem` in `@notrecode/runtime`); the
first offending setting is named, and the hint points at the same-named `<home>/profiles/<name>.json`, which layers over
the committed file and may carry all four:

| Refused            | What counts                                                                                                                                                                                                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts`         | any entry: the committed file names no account                                                                                                                                                                                                                    |
| a secret reference | any `secret:ALIAS` string: an alias names one person's secret                                                                                                                                                                                                     |
| a model choice     | any value under `config.plugins.builtin.models.config` (accounts, default model, routes, prices), and any object key `model` or `defaultModel` anywhere under `config.plugins.builtin.agent-loop.config` (`defaultModel`, `agents.<n>.model`, `compaction.model`) |
| a machine path     | any string under `config` that starts with `/`, `~/` or a drive (`C:\`, `C:/`), unless it is the project root or sits inside it: a path in the repository is shared by everyone who has it                                                                        |

A command is a name, never one machine's file: `/bin/sh` counts as a machine path. Only the project profile is checked;
the installation config and a home profile belong to one person and may name their models, their files and their
secrets.

### Composition

A profile can start from more than one: `use` names the profiles it is composed from, in the order they apply, and its own
values still win over all of them. `extends` keeps its one-parent meaning and reads as `use: ["full"]`; a document that
sets both is refused rather than guessed at. The walk-through, one shape at a time with each one's resolved output, is
[Compose profiles](../../docs/guide/profiles.md):

| Shape                             | What it applies                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `"extends": "full"`               | all of `full` (unchanged, the one-parent spelling)                                 |
| `"use": ["full", "web"]`          | all of `full`, then all of `web`: a later entry wins where both set the same key   |
| `"use": ["full[plugins]"]`        | only `full`'s plugin switches and configs: its approval mode and accounts stay out |
| `"use": ["full[plugins]", "web"]` | `full`'s switches, then all of `web`: `web`'s approval mode applies, not `full`'s  |

A part is one of `plugins`, `approvals` or `accounts`, and a bracketed entry narrows everything it reaches: taking
`plugins` from a profile takes only `plugins` from what that profile composes too, so no further approval mode comes back
in. A profile named twice applies once, where it first appears. What each document gave is readable: `profiles.get`
returns `contributions` (one row per document: `profile`, `source`, `file`, `parts`, `via`, `order`), and `profiles.list`
shows the composition in one line (`full + web[plugins]`). `profiles.create --use <entry>` (repeatable) writes one, and
`profiles.diff`/`profiles.get` show what the composition changes against the defaults.

Anything a reader cannot honour fails with its own error and a next step, never a raw Schema message:

| Refused                                     | Error tag                   | The hint says                                                   |
| ------------------------------------------- | --------------------------- | --------------------------------------------------------------- |
| a loop, or a chain deeper than 8            | `ProfileCycle`              | which entry closes the loop, in the file that closes it         |
| a profile that does not exist               | `ProfileMissing`            | create it, or pick one from `notre profiles list`               |
| a `format`/`version` this build cannot read | `ProfileVersionUnsupported` | `notre upgrade`, or ask for a version 1 `notre profiles export` |
| an unknown part (`full[nope]`)              | `ProfileOverlayIncomplete`  | the parts a profile has: `plugins, approvals, accounts`         |
| a part the named profile never sets         | `ProfileOverlayIncomplete`  | keep only what it defines, or drop the brackets                 |
| `extends` and `use` on one document         | `ProfileOverlayIncomplete`  | `extends` for one parent, `use` for several                     |

At boot these fold into one `InvalidConfig` (`config_invalid`) with the same message and hint, so `notre doctor` and a failed
`notre` command name the same fix; `profiles.*` reports them in its own error family. The plan and its resolved order are in
[plans/09-decisions.md](../../plans/09-decisions.md).

`config` takes what a project may set (plugin switches, plugin configs, plugin directories, `load`, the approval mode);
installation-only keys (server, secrets, trust, fleet…) are refused. Accounts are references only (an account id and the
provider's official CLI; an API key only as `secret:ALIAS`), and only a home profile may carry them: the repository copy
is shared, the personal copy is not. A built-in id the running entry point does not ship is skipped at boot, so one
profile serves the CLI, the web app and a worker.

A hand-edited profile file applies live: the file store watches `<home>/profiles` and `<project>/.notrecode/profiles` next
to `config.json`, so a save reaches the running runtime without a write through notrecode (the next generation keeps the
previous one serving if the edit is rejected). Recorded: [`apps/cli/artifacts/profile-live.txt`](../../apps/cli/artifacts/profile-live.txt).

`full` turns on tracing, budgets, backlog, task-collab, prompt-stash, policies, references and agent-plan. Left out on
purpose: plugins that open the installation to others or the network (relay, members, discovery, pools, drafts), run
foreign code (external-hooks, dsh-compat), act on remote services by themselves (pr-steward, watchtower), read other
tools' files (sessions), and the capability built-ins every `notre` command already turns on when it needs them (models,
tools, agent-loop…): forcing those on would slow every one-shot command.

### Operations

| Operation                                                                                                                              | Kind     | What                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `profiles.list` `{ project? }`                                                                                                         | query    | Every profile (built-in, home, project; a hidden project copy marked `shadowed`), what each turns on and off, the active one and how it was chosen, and `chosen` (the setup check).                                                                                                                                      |
| `profiles.get` `{ name }` (`notre profiles show`)                                                                                      | query    | The document, where it lives, what it is composed from, what each composed document contributed (`contributions`), the effective settings and every setting it changes against the defaults.                                                                                                                             |
| `profiles.diff` `{ name, against? }`                                                                                                   | query    | Setting by setting against the defaults or another profile.                                                                                                                                                                                                                                                              |
| `profiles.create` `{ name, place?, extends?, use?, fromCurrent?, enable?, disable?, packs?, approvals?, layout?, theme?, overwrite? }` | mutation | Writes a profile (default: the project when there is one). `extends` starts from one profile, `use` from several (`"full"`, `"strict[plugins]"`); `fromCurrent` snapshots the plugin switches and approval mode the files set now; `packs` turns on the built-in plugins of `packs.list` packs. Validated as boot would. |
| `profiles.use` `{ name? \| clear, thisProject? }`                                                                                      | mutation | Sets `profile.default` (or this project's entry) in the installation file and applies it live. A profile carrying an approval mode is switched only by a person.                                                                                                                                                         |
| `profiles.update` `{ name, project?, rename?, description?, use?, enable?, disable?, inherit?, approvals?, place? }`                   | mutation | Edits a stored user profile where it lives (home or project); only the fields given change, and `rename` moves every installation choice that named it. Built-in profiles are refused.                                                                                                                                   |
| `profiles.export` `{ name, resolved? }`                                                                                                | query    | The document and a `notreprofile1.` share string; `resolved` flattens `extends`.                                                                                                                                                                                                                                         |
| `profiles.import` `{ document \| share, name?, place?, apply?, confirm? }`                                                             | mutation | Preview (diff, built-ins this side lacks, whether it replaces one), then `apply` + `confirm` writes it.                                                                                                                                                                                                                  |
| `profiles.remove` `{ name, place?, confirm: true }`                                                                                    | mutation | Deletes a stored profile and clears the installation's choice of it.                                                                                                                                                                                                                                                     |

All nine are exposed (`profileExposures`): agent tools, MCP tools, `notre profiles …` and palette actions. `notre profile
use <name>` and `notre profile list` are aliases of `profiles.use` and `profiles.list`, unlisted in help so one spelling
is documented. `notre setup` offers two steps from the `config` built-in: **Pick a profile** (`profiles.use`, choices
from `profiles.list`) and **Make your own profile** (`profiles.create --from-current`, left for the user in an unattended
setup).

### Switching, in each channel

| Channel | Where                                                                                                                                                                                          |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI     | `notre profile use <name>` (installation default, `--this-project` for this project only), `notre profile use --clear`, `notre profile list` (the active one and where every row comes from).  |
| Web     | Settings › Profiles: the same list, one button per profile, applied through `profiles.use`.                                                                                                    |
| TUI     | The palette's **Open Profiles** row and `/profiles` (`src/tui/profiles.ts`): rows from `profiles.list`, `u` switches the selected one, `d` returns to the defaults.                            |
| Service | `notre serve install --profile <name>` writes `--profile <name>` into the systemd unit's `ExecStart`, so an installed server starts on it. On a Mac the guard keeps the last server's profile. |

Every switch applies **live** in the running process: `profiles.use` writes `profile.default` and applies the next
plugin generation make-before-break, so enabled and disabled plugins, their settings and the server's routes change
without a restart, open threads keep running, and a run in flight keeps the plan it was pinned to. Only a setting whose
`apply` is `restart` (the database file, `dataDir`) waits, and `runtime.info.pendingRestart` names it. A generation the
runtime refuses keeps the previous plugins serving and fails the call with the plugin's own message, which is the only
refusal: a plugin that cannot be rebuilt is reported, never silently half-applied.

### The shipped default profile

[`packages/runtime/profiles/standard.json`](../../packages/runtime/profiles/standard.json) is the profile a release ships
(`standard`): the base layer under every installation, user profile and project, and the record whose order a boot
follows. It is mostly minimal — the daily core (threads, runs, the inbox and OS notifications, the web app and its
panels, plans, reviews, skills, artifacts, backup, doctor, the landing queue) — and it keeps off what needs an account,
another machine or a second person: `presence`, `tunnel`, `vision`, the fleet, `swarm`, `evals`, the chat bridges, relay,
Tailscale and the secret-sharing plugins. The `backlog` and `project-checks` are off too. Any of them comes back with
`notre plugins enable <id>`, which writes the installation's own layer over the default. `members`, `invites` and
`comments` turn on with the first Share. A repository that wants a shared base commits `.notrecode/profiles/<name>.json`; its accounts never live there (the runtime
refuses a committed profile that carries one) and each person layers their same-named home profile over it. This
repository commits none: `minimal`, `full` and the shipped `standard` are the profiles an installation starts from.

## Storage (golden rule 6)

`ConfigStore` (in `@notrecode/runtime-contracts/services`; its implementations live in `@notrecode/runtime`) is a `Context.Service` with `read(target)`, `write(target, document)`, `location(target)` and `changes` over raw JSON documents (`target`: installation, a project, a thread); the registry validates, so a store never needs a Schema. The runtime boots and live-reloads from the same store, and this plugin writes through it, so a write applies at once. Shipped: `ConfigStores.file` (default: `<home>/config.json`, `<project>/.notrecode/config.json`, `<dataDir>/config/threads/<thread>.json`, `<home>/profiles/<name>.json` and `<project>/.notrecode/profiles/<name>.json`, written through a temporary file and a rename; `changes` also watches the installation and project directories and both profile directories for edits made in an editor), `ConfigStores.memory` (tests, previews) and `sqliteConfigStore` (table `config_documents`, one row per target, migrated with `@notrecode/storage`'s `migrate`; `local({ configStore: sqliteConfigStore.pipe(Layer.provide(node({ filename }))) })` boots with no config file at all). A Durable Object's `storage` implements the same four members. `configPlugin({ builtins, store })` still takes another `Layer<ConfigStore>`; writes through it are saved but not applied.

## Wiring

`withConfigBuiltin(list, { enabledByDefault })` (`@notrecode/config/builtin`) appends the `config` built-in; its registry covers every entry in `list` and itself. The CLI adds it as the `config` capability (`apps/cli/src/profile.ts`), the web dev app always (`apps/web/src/server/profile.ts`, with `config.*` in its `server.expose`), and `@notrecode/sdk`'s `localConnection({ config: true })` for a full local client (the TUI, whose palette switches profiles). The plugin module is imported only when the entry is enabled, and the registry and service are built on the first `config.*` call, so a boot that never touches configuration pays for neither.

## Design decisions

1. **Build, after dshfiles' settings shell.** Port: the provenance labels (`Modified · <source>`, `Default`, `computed by the plugin` where dshfiles says "Source unknown"), the VS Code `@modified` filter, a bar on modified rows with Reset, `applies: live | restart`, search over key and description where every word must match. Not ported: schemastery and React; contracts are Effect Schema and the view is Foldkit. Beyond it: per-project and per-thread scopes with the runtime's real merge rules, env provenance, a diff operation, and export/import with a preview.
2. **One resolver, the runtime's rules.** `resolveSetting` re-states `mergeConfig` per key (override, stricter, concat, builtin-config) instead of merging whole files, so it can name the layer that won and explain the rule in `note`; the tests pin each rule against the runtime's documented behavior.
3. **Validation is the boot's.** A write decodes the resulting file exactly as boot would (unknown keys, project-only keys, unknown built-ins, the built-in's Schema), so `config.set` can never produce a file the next boot rejects.
4. **Import is two steps.** The preview is the default and writes nothing; `apply` needs an explicit `confirm` (no default) and the CLI asks once (or `--yes`), the web view only offers Apply after a preview.
5. **Live by default, restart only with a reason.** A write through the runtime's store calls `LiveConfig.apply` and returns what it did; an editor's save reaches the same apply through the store's `changes`. Restart-only keys are few and each says why (storage open for the process's life, the plugin host fixed at start, entry points that stamped the identity on their calls).

## Design: the change history

After VS Code's Timeline and Settings Sync activity, and Figma's version history: changes newest first by day, each
with its key, the old value struck through and the new one, the layer (and profile) it wrote, who made it and how (set,
unset, reverted, undone, imported; a person or an agent). Revert is per change and adds a new change, as Figma's
restore does; a row whose value moved on shows the value there now instead of Revert. Key text and layer filters live
in the URL. Chrome's all-or-nothing reset is what this avoids.

## Tests

`pnpm exec vitest run plugins/config` (unit):

1. Registry: runtime keys with defaults, scopes and JSON Schemas; built-in switches and fields with their file paths; secret settings; annotation defaults and a `live` setting.
2. Provenance: default, installation (with its file), project, an untrusted project (listed, not loaded, with the `notre trust` note), `NOTRECODE_TRUST_ALL` as the env layer; merge rules: stricter approval with the overruled layer named, concatenated directories, a project's empty plugin config shadowing the installation's, a thread layer.
3. Writes: validated before writing (range, type: file unchanged), project scope refused for installation keys, unknown key with a suggestion, unset prunes empty objects; the same service over the in-memory store.
4. Diff grouped by plugin, `diff { plugins }`, search by words and `@modified`.
5. Export/import round trip: secrets as references (`secrets: ["CLI_TOKEN"]`), the share string decoded, the preview writes nothing and names the missing secret, `apply` without `confirm` refused, apply then re-export equal; per-plugin export, `replace` unsetting only the selected plugin's keys, an unknown plugin with its install hint, a newer `version` and a garbled share string refused; credential redaction; `config.write` dry run, unknown and project-only keys refused.
6. In a runtime (`local` with `builtins: withConfigBuiltin`): the operations through the kernel, the env layer read from the runtime's provider, a `config.set` that swaps a generation (`live.generation`) and shows the built-in in `runtime.info` without a restart, a `config.changes` subscriber seeing a write, `invokeEncoded('config.diff')`.
7. Thread scope: a looser thread value wins for that thread only (with its `note`); an agent is refused when it changes `approvals.mode`.

`pnpm exec vitest run plugins/config/test/profiles.test.ts` (user profiles): selection order; the five layers at boot and
in `config.get` provenance; approvals (a chosen profile loosens, a suggested one only tightens, a project tightens
either); `NOTRECODE_PROFILE` over the default, a typo failing with the names, a stale default as `missing`; an untrusted
project's profiles never read; a collaborator's profile not leaking into another's and a same-named home profile layering
over the project one (accounts only in the home copy); a project profile with accounts refused; `extends` chains and
cycles; create/use/diff/remove (an agent refused a profile carrying an approval mode); export → import round trip (a
project import with accounts refused); a `local` boot switching built-ins and skipping an id it does not ship; a safe boot
ignoring the profile and the project document; `config.resolve` naming `profile` as the source; a profile file edited on
disk applying through the watcher. Breaking the suggested-approvals rule or the unknown-id tolerance fails the matching
test. `plugins/config/test/profiles.test.ts` records
the CLI session and validates a committed profile against the CLI's built-in Schemas.

Also: `plugins/config/test/config.test.ts` (recorded session), `apps/cli/test/config-thread.test.ts` (thread values reach the approvals guard, the agent loop's model and code mode's tool mode, other threads unchanged; code mode enabled live), `plugins/config/test/config-live.system.test.ts` (a real `notre serve` applies `notre config set` from another process; records `config-live.txt`), `plugins/config/test/config.system.test.ts` (desktop and phone, screenshots above).

## Open

0. **Profiles**: every channel has the picker now (CLI, web Settings, TUI palette, the service unit's `--profile`); the
   SDK's local runtime reaches `profiles.*` only with `config: true`; `config.resolve` reports a profile-set value as
   `profile`, like `config.get`, and a profile file edited in an editor applies live through the file store's watchers.
1. **A SQLite store sees another process's writes at the next apply**: its `changes` carry the writes made through it. Polling `config_documents.updated_at` would make a second writer live too.
2. **The web thread header does not set thread values yet**; `notre config set --thread`, `config.set` from an agent or MCP, and the Settings page with a thread id do.
3. **Built-in field descriptions** for the CLI capability built-ins live in `builtinFieldNotes` (registry) because their Schemas carry them as comments; annotating those Schemas (`description`, `default`) would retire the table.
4. **The web form edits one key at a time**; nested objects and arrays use a JSON field (validated on change). The `secret` settings show their references; no secret value ever reaches the page.
