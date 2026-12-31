# A real Claude Code project's hooks, copied verbatim

Source: <https://github.com/Donchitos/Claude-Code-Game-Studios>, branch `main`, commit
`abc0de79d6ceb0b5d7aa693945849b3937afbe6a` (the commit `HEAD` named on 2026-11-29), copied on 2026-11-29.
License: MIT, copyright (c) 2026 Donchitos — the full text is in [LICENSE](LICENSE).

The project is a game studio operating layer for Claude Code: rules, agents and a set of shell hooks under
`.claude/hooks/`, registered from `.claude/settings.json`. The proof test ([../../claude-project.test.ts](../../claude-project.test.ts))
copies this fixture into a scratch project and checks that the hooks run unmodified: discovered, gated on a
person's `hooks.approve`, then firing on the matching operation with the documented stdin JSON.

## What is copied

| Path                               | Copied                    | Why                                                                                                                                         |
| ---------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `.claude/settings.json`            | whole file, byte for byte | it is the fixture: every hook group the project registers                                                                                   |
| `.claude/hooks/validate-commit.sh` | byte for byte             | the `PreToolUse` `Bash\|PowerShell` hook the test approves and exercises (it blocks a commit that stages invalid JSON under `assets/data/`) |
| `.claude/hooks/validate-assets.sh` | byte for byte             | the `PostToolUse` `Write\|Edit` hook the test approves and exercises (it reports an edited asset file that is not valid JSON)               |

`settings.json` also registers fifteen other hooks (`session-start.sh`, `validate-read.sh`, `notify.sh`, …). Their
scripts are **not** copied: they belong to `SessionStart`, `Read`, `Notification`, `PreCompact`, `Stop` and
`Subagent*` groups, which this fixture never exercises. They stay listed in `hooks.list` — `pending`, or `unsupported` for an event without a seam such as `SubagentStart` — which is
the point of the copy — an unapproved hook does not run — and they fail open if anyone approves one, exactly as they do
in the source project.

The settings file is unchanged, including the project's Windows shim around each command
(`echo \`# <#\` >/dev/null; bash "…"; exit $? #> ; exit 0`): it is what a Claude Code project on a machine without Git
Bash actually ships, and `/bin/sh` runs it as written.

## What the two copied hooks need

Both scripts are `bash`; `validate-commit.sh` parses through `jq` when present and falls back to `grep`/`sed`, and
both ask `python3` (or `python`/`py`) to validate the JSON, failing open with an `UNCHECKED` warning when no
interpreter answers. The test therefore needs `git`, `bash` and `python3` on `PATH` — the toolchain of the project
this file came from, not extra packages for notrecode.

Do not reformat these files: they are a verbatim copy, and the test asserts their behaviour, not their style.
