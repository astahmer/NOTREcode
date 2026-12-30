# @notrecode/project-scripts

A project's run actions (Dev, Test, Storybook), as t3code's project scripts: the thread header's ▶ menu, the palette rows
`Run Dev server`, the CLI (`notre scripts list`, `notre scripts run dev`, `notre scripts stop dev`), MCP tools and agents reach
the same three operations. A run is a `processes.start` named `script:<id>` in the thread's workspace, so pressing Dev
twice keeps one dev server, its output is in `notre processes logs script:dev`, and it survives a harness restart.

## Operations

| Operation             | Kind     | What it answers                                                           |
| --------------------- | -------- | ------------------------------------------------------------------------- |
| `projectScripts.list` | query    | the scripts the project declares, each with the process name its run uses |
| `projectScripts.run`  | mutation | starts one in a thread's workspace, or returns the one already running    |
| `projectScripts.stop` | mutation | stops one, keeping its log                                                |

## Settings

`plugins.builtin.project-scripts.config.sources`: where the scripts come from, in precedence order. `notrecode` (the
default) reads this plugin's `scripts` setting; `t3json` reads the repository-root `t3.json`'s `scripts`. The first source
naming an id owns it.

`plugins.builtin.project-scripts.config.scripts`: up to twenty `{ id, name, command, previewUrl? }`. Set them for the
installation, or for one project in its `.notrecode/` settings (`notre config set --project`): a project's list replaces the
installation's, and only a trusted project's loads, so a cloned repository cannot run anything on its own. A script with a
`previewUrl` opens the thread's preview on it once it runs.

## t3.json (`t3json` source)

Put `t3json` in `project-scripts.sources` (for example `["notrecode", "t3json"]`, so the plugin's own scripts win)
and a trusted project's repository-root `t3.json` contributes its `scripts` as project actions: the same ▶ menu, palette
rows, `notre scripts list`, `projectScripts.run` and agents. Each script's id comes from its trimmed name (`Tests` →
`tests`, two names giving one id get `-2`); `name`, `command` and `previewUrl` are applied, while t3code's `icon`,
`runOnWorktreeCreate`, `async`, `runOnSettle`, `stopOnSettle` and `autoOpenPreview` are decoded and not acted on yet. Only
the project folder's `t3.json` is read (a nested repository's is ignored), and only when the runtime reports the project
trusted; an untrusted project's file is ignored. A missing file means no scripts; a malformed file fails with
`T3JsonInvalid`, naming the file and the setting that turns the source off: `notre config set project-scripts.sources notrecode`.
`worktreeLayout`, `ignoreRepositories`, `iconPath`, `defaultThreadEnvMode`, `worktreeSubmodules` and
`worktreeSparsePatternsPath` are decoded but not yet applied.

Left for later ([plans/31-deferred.md](../../plans/31-deferred.md)): a key per script, running a script when a workspace
is created or settles, and one list per project on a server that serves several.
