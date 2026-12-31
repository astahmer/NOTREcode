# Compose profiles

A user profile is one person's settings and plugin switches, saved under a name: `~/.notrecode/profiles/<name>.json` for
you, `<project>/.notrecode/profiles/<name>.json` for everyone who clones the repository (shared settings only, never
accounts). `notre --profile <name> <command>` uses one for that invocation; `notre profile use <name>` makes it the default.
What a profile holds, where it sits in `defaults → installation → profile → project → thread`, and how a home and a
project profile of the same name stack are in the [config README](../../plugins/config/README.md).

This page is the other half: putting one profile together **out of others**, and seeing what the result does. Every
snippet below is a document this build decodes and the `mine` example at the end is composed by the build's own resolver,
so the shapes here are the shapes that work (`plugins/config/test/compose.test.ts` reads this page and checks it).

## One profile

A profile is a JSON document with an envelope (`format`, `version`, `name`), an optional `description`, and the settings
it sets. Write it by hand or let `notre profiles create <name>` write the envelope for you:

```json
{
  "format": "notrecode.profile",
  "version": 1,
  "name": "web",
  "description": "The plugins I keep on while working on the web app, and edits without asking.",
  "config": {
    "plugins": { "builtin": { "backlog": { "enabled": true } } },
    "approvals": { "mode": "auto-edit" }
  }
}
```

`config` is the same `plugins` + `approvals` block a project's `.notrecode/config.json` accepts, and nothing else: a
`builtin.<id>.enabled` switches that plugin on or off, `builtin.<id>.config` holds that plugin's own settings (the keys
`notre config schema --plugin <id>` lists), and `approvals.mode` is `ask`, `auto-edit` or `full-access`. Any other key is
refused where the file is read (`Expected no excess property at ["config"][…]`), never silently ignored. `notre profiles
show web` says where the file is and what it changes against the defaults:

```text
$ notre profiles show web
web · home · <home>/profiles/web.json
The plugins I keep on while working on the web app, and edits without asking.
  1. web	home	<home>/profiles/web.json	plugins,approvals,accounts	via web
differs from the defaults:
  approvals.mode = "auto-edit"  [was "ask" · default]
  backlog.enabled = true  [was false · default]
```

A profile is a layer, not a whole config: every key it does not name keeps coming from the installation, the project or
the defaults, in that order. That holds inside one plugin too: a profile that sets `web.threadMarks` keeps the theme your
installation chose. `differs from the defaults` is the whole delta, so nothing is hidden behind an empty key.

## Several profiles: `use`

`use` names the profiles this one is composed from, in the order they apply. The document's own values still win over all
of them, and it is the only entry you have to read to know what the profile is made of:

```json
{
  "format": "notrecode.profile",
  "version": 1,
  "name": "mine",
  "description": "Every first-party plugin, my web switches and edits without asking.",
  "use": ["full[plugins]", "web"]
}
```

1. Entries apply left to right, so a **later entry wins** where two of them set the same key.
2. The document applies last: each setting it names overrides the one it composed, and the others stay.
3. `extends` keeps its one-parent meaning and reads as `use: ["full"]`; a document that sets both is refused rather than
   guessed at.
4. A profile named twice applies once, where it first appears, so a diamond in the composition is not counted twice.

`notre profiles show` prints the chain nearest first, with the alias spelled out when the document used `extends`:

```text
$ notre profiles show mine
mine · home · <home>/profiles/mine.json · extends web → full
Every first-party plugin, my web switches and edits without asking.
  1. full	builtin	plugins	via full[plugins]
  2. web	home	<home>/profiles/web.json	plugins,approvals,accounts	via web
  3. mine	home	<home>/profiles/mine.json	plugins,approvals,accounts	via mine
```

Each row is what one document contributed: `plugins`, `approvals`, `accounts`, all three when it applied whole. The
`via` column says which entry pulled it in, and `profiles.list` shows the same composition in one line
(`from full[plugins] + web`), so a profile built out of four others stays readable at a glance.

## Parts of one profile, all of another: `[plugins]`

A bracketed entry takes one **part** of a profile instead of the whole thing. The three parts are `plugins` (the switches
and their settings), `approvals` (the approval mode) and `accounts` (the account declarations, references only).

`"use": ["full[plugins]", "web"]` therefore means: every plugin switch `full` turns on, then all of `web` — its switches
**and** its approval mode. That is how you keep a strict teammate's plugin set without inheriting their approval mode:

```text
$ notre profiles diff mine --against web
mine vs web: 7 difference(s)
  tracing.enabled = true  [was false · default]
  budgets.enabled = true  [was false · default]
  task-collab.enabled = true  [was false · default]
  prompt-stash.enabled = true  [was false · default]
  policies.enabled = true  [was false · default]
  references.enabled = true  [was false · default]
  agent-plan.enabled = true  [was false · default]
```

Seven switches came from `full[plugins]`, and nothing about `full` besides its plugins: it never set an approval mode, so
`web`'s `auto-edit` is the one that applies. Read the other way, a bracketed entry narrows everything it reaches: taking
`plugins` from a profile also takes only `plugins` from what **that** profile composes, so no further approval mode comes
back in through two levels. `approvals` and `accounts` work the same way (`full[accounts]` keeps its declarations and
drops its switches).

Two refusals are worth knowing before you write one: an unknown part (`full[nope]`) and a part the named profile never
sets (`web[approvals]` where `web` only switches plugins) both fail as `ProfileOverlayIncomplete` — an empty overlay is
reported, never silently applied as "nothing".

## What differs from what you run now

Three commands answer the same question at different widths, and none of them writes anything:

| Command                    | Answers                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `notre profiles list`      | Every profile, the active one, and each row's switches in one line       |
| `notre profiles diff mine` | Setting by setting against the defaults; `--against web` picks another   |
| `notre profiles show mine` | The same diff, plus the file, the chain and each document's contribution |

The result is not a claim in a document: it is the layer the runtime applies. `notre config get` names it as the source of
a value, with the file and the chain that produced it:

```text
$ notre config get approvals.mode
approvals.mode = auto-edit
  source   profile
  default  ask
  applies  live, without a restart; scopes installation, project, thread
  profile      auto-edit  (<home>/profiles/mine.json (extends web → full))
  When agents ask before acting: ask, auto-edit or full-access. The stricter of all layers wins, so a project cannot loosen it.
```

Settings › Profiles › Compare answers the same before a switch, as GitHub's compare does: both profiles named above a
grouped diff, and Use under it.

## Selecting one: `notre profile use`

```text
$ notre profile use mine
profile.default = mine
mine applies from now on; `notre profiles use --clear` returns to the defaults.
```

1. `notre profile use <name>` makes it the installation's default (`profile.default`), and applies it live: no restart.
2. `notre profile use <name> --this-project` records the choice for this project only, in the installation file, never in
   the repository. `notre profile use --clear` goes back to the defaults.
3. `notre --profile <name> <command>` or `NOTRECODE_PROFILE=<name>` uses one for that invocation without changing anything;
   the flag is read only before the command, so `notre dsh import --profile` keeps meaning a DSH profile.
4. A profile that changes the approval mode is switched only by a person: an agent can list and read profiles, and
   selecting one is your click or your command.

`notre profiles list` marks the active one with `✓` and says how it was chosen (`installation`, `home`, `project`,
`invocation`):

```text
$ notre profiles list
active: mine (installation, home)
base: standard	packages/runtime/distribution.json	everything sets over it
  full	builtin	+tracing,budgets,backlog,task-collab,prompt-stash,policies,references,agent-plan	Every first-party plugin that makes sense for one person: tracing, budgets, the
✓ mine	home	+tracing,budgets,backlog,task-collab,prompt-stash,policies,references,agent-plan	approvals auto-edit	from full[plugins] + web	Every first-party plugin, my web switches and edits without asking.
  minimal	builtin	The defaults: only what every installation runs (threads, runs, the inbox, MCP,
  web	home	+backlog	approvals auto-edit	The plugins I keep on while working on the web app, and edits without asking.
```

## When a composition is refused

Every refusal names the fix, so a profile that cannot be composed never becomes a broken boot:

| Refused                                     | Error                       | The hint says                                           |
| ------------------------------------------- | --------------------------- | ------------------------------------------------------- |
| a profile that does not exist               | `ProfileMissing`            | create it, or pick one from `notre profiles list`       |
| a loop, or a chain deeper than 8            | `ProfileCycle`              | which entry closes the loop, in the file that closes it |
| an unknown part (`full[nope]`)              | `ProfileOverlayIncomplete`  | the parts a profile has: `plugins, approvals, accounts` |
| a part the profile never sets               | `ProfileOverlayIncomplete`  | keep only what it defines, or drop the brackets         |
| a `format`/`version` this build cannot read | `ProfileVersionUnsupported` | `notre update`, or a version 1 `notre profiles export` |
| both `extends` and `use`                    | `ProfileOverlayIncomplete`  | one parent aliases `use: ["full"]`; keep one spelling   |

```text
$ notre profiles show mine
error: mine composes web, which does not exist
hint: Create it (`notre profiles create web`), or use one of full, mine, minimal (`notre profiles list`).
```

A refusal is local to the profile: `profiles list` prints `cannot be read` on that row, with the command that says why,
and the rest of the installation keeps booting on the profile it had.

## Where to go next

1. [Configuration](../../plugins/config/README.md): the document, the layers, where profiles live, and the nine
   `profiles.*` operations the CLI, the web app, agents and MCP all call.
2. [The profile builder](/builder/): the same composition in the browser, starting from the defaults or a built-in, with
   the diff and a `notre profiles import` string to copy.
3. [What you can do](what-you-can-do.md): the same tasks without the detail, one command per step.
4. [Configuration reference](../reference/config.md): every setting a profile can set, with its type, default and scopes.

Recorded sessions: [`artifacts/profiles-compose.txt`](artifacts/profiles-compose.txt) and
[`artifacts/profiles-use.txt`](artifacts/profiles-use.txt).
