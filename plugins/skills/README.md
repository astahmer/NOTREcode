# @notrecode/skills

Skills: a folder with a `SKILL.md` (front matter `name` and `description`, then the instructions) and the files it refers to. An agent sees them only when it needs them: it finds one with `skills.list` or `tools.search` ("skill …") and reads it with `skills.get`, so an installed skill costs no context until a task matches its description.

A runtime built-in (`skills`, on by default, imported lazily; nothing is read until a call). Packs install skills through `skills.add` and remove them through `skills.remove` ([plugin-manager](../plugin-manager/README.md#packs)). `skills.importable` and `skills.import` bring the skills another agent CLI already keeps (Claude Code, Codex, opencode, pi and the shared `~/.agents`) over, by copy or by link.

## Operations

| Operation           | Kind     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.list`       | query    | `{ query? }`: every skill with `name`, `description`, `origin` (`installed` or `project`), `path`, `files` and the `pack` that added it.                                                                                                                                                                                                                                                                                                                                                              |
| `skills.get`        | query    | `{ name, files? }`: the SKILL.md body without front matter (`instructions`) and the file list; `files: true` adds every file's text (`contents`).                                                                                                                                                                                                                                                                                                                                                     |
| `skills.add`        | mutation | `{ name, files, pack?, replace? }`: writes `<home>/skills/<name>/` (staged beside it, renamed in). An existing name is `SkillConflict` unless `replace`.                                                                                                                                                                                                                                                                                                                                              |
| `skills.remove`     | mutation | `{ name, confirm: true }`: deletes an installed skill (a linked one: its link only). Project skills are project files and stay (`SkillNotFound`).                                                                                                                                                                                                                                                                                                                                                     |
| `skills.importable` | query    | `{ source? }`: the skills Claude Code, Codex, opencode, pi and `~/.agents` keep, with `path`, `files` and `status` (`new`, `installed`, `differs`, `invalid` + `reason`).                                                                                                                                                                                                                                                                                                                             |
| `skills.import`     | mutation | `{ source, names, mode: 'copy' \| 'link', replace? }`: installs those skills under `<home>/skills`, returning their summaries.                                                                                                                                                                                                                                                                                                                                                                        |
| `skills.history`    | query    | `{ name, limit? }`: the commits that changed one skill, newest first, read through `vcs.log` from the checkout its folder lives in; else from the repository its pack declares (`repository` in `notrecode.pack.json`, recorded in the skill's marker `source` at install, read by a throwaway partial clone over https/ssh only, `remoteProtocols` option); with neither, `source: unknown` with the reason, never an empty list. The drawer's History section lists the commits and opens one diff. |
| `skills.diff`       | query    | `{ name, commit }`: the patch one commit made to that skill's files (`truncated` when cut).                                                                                                                                                                                                                                                                                                                                                                                                           |

All eight are marked as tools (agents, MCP, `notre tool`); `skills.remove` is destructive. `skills.list` and `skills.get` are in the `@default` client exposure (the web Plugins page); the writes run only when the person asked. CLI: `notre skills list [query]`, `notre skills show <name> [--files]`, `notre skills history <name>`, `notre skills diff <name> <commit>`, `notre skills importable`, `notre skills import <names…> --mode copy|link`.

The Skills panel lists the skills; a row opens a drawer with the skill's facts, its SKILL.md body rendered as Markdown, its history and Remove. The body sits in a framed page with the skill's files as tabs along its top; a tab shows that file there, Markdown rendered and anything else as text, with no thread or Files panel needed.

The composer offers skills in both menus by default. Set `plugins.builtin.skills.config.menus` to `/`, `@`, `both` or `off`. This changes suggestions only. The thread’s project supplies the project folders for both suggestions and loading.

## Where skills come from

1. `<home>/skills/<name>/SKILL.md`: installed (by a pack, or `skills.add`). A `.notrecode-skill.json` beside the files records the pack (`import:<source>` for a copied skill, `link:<target>` for a linked one).
2. `<project>/.agents/skills/<name>/SKILL.md`, then `<project>/.claude/skills/<name>/SKILL.md` (config `plugins.builtin.skills.config.projectRoots`). Read like AGENTS.md: no trust check, because a skill is instructions the agent reads on request, not code.

3. The `notrecode-skills` pack NOTREcode ships (`packs/notrecode-skills/skills/`), read from the source tree during development and included beside the CLI chunks in a build. It sits after `<home>/skills` and before the project folders, so an installed skill of the same name replaces it on purpose, and `notre doctor` (finding `skills`) names every folder that hides or replaces a pack skill. `notre skills remove <name>` on the installed copy brings the shipped one back. This repository's `.agents/skills` is a link to the same folder: one source of truth.

The first root holding a name wins: an installed skill shadows a project skill of the same name (a pack preview warns about it).

### Claude Code custom commands

`plugins.builtin.skills.config.claudeCommands` (default `false`: nothing is read) turns on Claude Code custom commands:
every Markdown file under `~/.claude/commands` (honoring `CLAUDE_CONFIG_DIR`) and a trusted project's
`<project>/.claude/commands` becomes a human `/name` command, with subfolders namespaced as `/folder:name`. A project's
commands load only while the project is trusted (`notre trust grant`), like hooks; an untrusted project contributes
nothing.

Commands reuse the skill path and the slash loader (`slash.ts`), not a second command system: `skills.list`
(`origin: installed` for the user home, `origin: project` for the project) lists them, `skills.get` returns the body, and a person's `/name` message loads it as a
`skill-loaded` context entry. Front matter reads `description`, `argument-hint`, `allowed-tools` and `model`; the body
substitutes `$ARGUMENTS` with the whole text after `/name` and `$1`, `$2`… with its (quote-aware) words. The command runs
in the thread's own agent and model, so `allowed-tools` and `model` are shown with the command as metadata and do not
change the agent's tool policy or model. Claude Code commands are files of the user or the project, so `skills.remove`
never deletes them.

## Design decisions

1. **On demand, not in the system prompt.** The agent loop already defers its tool catalog behind `tools.search`; a skill catalog in every prompt would spend tokens on every turn. `skills.get` is a query tool the agent calls when a description matches (adopted from Claude Code skills and the DSH skill tool).
2. **A skill is files, validated as a whole.** `files` is a record of relative paths: no `..`, no backslash, no absolute path, at most 64 files of 256 KiB each, and a `SKILL.md`. The keys are checked by one filter over the record, because a key Schema on a `Schema.Record` silently drops keys that fail instead of refusing them.
3. **Front matter parsing is shared narrowly.** `@notrecode/skills/frontmatter` (`Frontmatter.parse/text/list`) reads the YAML subset SKILL.md, Claude Code agents and commands use; the plugin manager's Claude Code adapter imports it instead of a copy.
4. **Import is copy or link, and a link is a link.** `copy` writes the files (a snapshot: a later edit in the other agent CLI does not show here); `link` makes a symbolic link to the source folder (an edit there shows here, and the skill costs no duplication). `skills.remove` reads the link first and removes it without recursing, so the other agent CLI's folder always survives; `pack` says `link:<target>` so the result is visible from `skills.list`. A copy refuses a folder whose files exceed a skill's limits (64 files, 256 KiB, UTF-8) with a hint to use `link`, which needs only `SKILL.md`.

## Tests

`pnpm exec vitest run plugins/skills`

## Open

1. No `skills.update` from a source: a pack update replaces the folder.
2. Skills are not versioned or content-hashed like plugins; the pack record holds the previous files for `packs.remove`.
3. A linked skill is the other agent CLI's folder: deleting it in that agent CLI leaves a dangling link, which `skills.list` skips (no `SKILL.md` through it) and `skills.remove` reports as `SkillNotFound`.
4. Import reads `~/.claude/skills`, `<CODEX_HOME>/skills`, `<XDG_CONFIG_HOME>/opencode/{skills,skill}`, `~/.pi/agent/skills` and `~/.agents/skills`; an agent CLI that moves its folder needs `harnessHome` set on the plugin (no per-source override yet). `~/.agents/skills` is linked, never copied, in the UI and TUI, because Nix owns and rewrites it.
