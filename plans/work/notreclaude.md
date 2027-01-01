---
work: plan
id: ncrdpk7x
workstream: rcjhw814
short: NOTREclaude
audience: internal
---

# NOTREclaude: a NOTREcode distribution that works and looks as close as possible to Claude Code

Owner, 2026-12-30 (ask `xfa1h7bz`): "lets do a NOTREclaude like [NOTREt3] but for Claude Code
(https://github.com/anthropics/claude-code)". Same recipe as [notret3](notret3.md): a pack, custom plugins for what is
missing, a plan first, then executors. Status tags as in [plans/README.md](../README.md).

**Resume here** — 2026-12-31: phases 0–4 done as one linear line on keep/notrecodex-import (permission rules zmsuppqw → pack → themes → claude-sources → mcp-json → output-styles → hooks → keep/notreclaude-integration uzllmnow → keep/notreclaude-settings xvvqmtsm, whole typecheck exit 0 on both tips); keep/notreclaude-slash sits lower, on keep/notrecodex-disable, under NOTREcodex's slash data; the old merge is kept at keep/notreclaude-premerge. keep/notreclaude-settings sets `web.theme` notreclaude-dark and `approvals.cycle` in Claude Code's order and maps defaultMode `auto` onto `auto-review`. This host has no fleet and no landing queue: nothing leaves it until the supervisor relays the owner's answer. Phase 5 visual council round 1 ran 2026-12-31 (`.tmp/notreclaude/2026-12-31/council-r1/`, references are frames of Claude Code's public demo.gif with source and date in SOURCES.md): Opus 4/10 (terminal 3, web 6.4); the Flash seat saw no pixels twice (the executor's fs.read returns BinaryFile for images) and no Astra route exists on this host, so `council:check` refuses the round as single-provider. Next: the owner's answer to review 1d7db29c and question fafcfa44, then the terminal look and the web polish below, then Shift+Tab once NOTREt3's key remap exists. Earlier: Phase 0 reported 2026-12-30 (`.tmp/notreclaude/2026-12-30/gap-audit.md`: 85 rows, 18 ✓, 52 ◐, 14 ✗,
1 ?).

Reference: `anthropics/claude-code` `705f5bd` (2026-12-30), shallow clone in `.tmp/notreclaude/2026-12-30/claude-code`.
That repository holds no source: `CHANGELOG.md` (14k lines, the best feature list), `examples/` (settings, hooks, MDM,
gateway), `plugins/README.md`, `mods/`. The product itself: `claude` 2.1.355 installed on this machine, and the public
docs at code.claude.com/docs.

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| C1 | Mechanism | `DECIDED` (_lead_, as notret3 N1) | A schema 2 pack `packs/notreclaude/notrecode.pack.json`: it enables the plugins Claude Code has an equivalent of, disables the NOTREcode-only extras and sets their options. A configuration, never a fork; no plugin asks "is this NOTREclaude?". Every difference is a setting with a Schema whose default is today's behaviour. |
| C2 | Name | `DECIDED` (owner) | Shown as **NOTREclaude**; the pack id is `notreclaude` (`PackName` is lowercase). |
| C3 | Licence and branding | `DECIDED` (_lead_, from the repository's `LICENSE.md`) | Unlike t3code, the reference is not open source ("© Anthropic PBC. All rights reserved", Commercial Terms). Nothing is copied from it: no code, no `mods/` content, no images, no colour values, spinner words or strings lifted from the binary. The pack copies behaviour, layout, key bindings and the public file formats (`CLAUDE.md`, `.claude/settings.json`, hooks, `SKILL.md`, `.claude/agents/*.md`, `.mcp.json`), which interoperability needs. No Claude logo, mascot or wordmark. "Claude" is an Anthropic trademark: the README says the pack is unofficial and not affiliated with or endorsed by Anthropic; publishing it outside this repository, and the name then, is an owner call. |
| C4 | Subscriptions | `DECIDED` (golden rule 7) | Claude runs through the official `claude` CLI (`agent-runtimes`' claude-code protocol), one profile per account, or an Anthropic API key. Never a token taken from Claude Code's own store. |
| C5 | Main surface | `DECIDED` (_lead_) | Claude Code is terminal first, so the pack's primary surface is the REPL (`cli-repl`, `tui`): prompt box, tool-call rendering, status line, permission prompts. The web UI follows its desktop and web app layout second. |
| C6 | Missing features | `DECIDED` (_lead_, as notret3 N4) | Each gap gets a plugin `plugins/notreclaude-<topic>` (built-in, public API, off unless the pack turns it on), or a setting on the plugin that already owns the concept (golden rule 15). |
| C7 | Project compatibility | `CANDIDATE` | A Claude Code user's repository works as is: `instructions` (CLAUDE.md, imports, path rules: built), `skills` (`.claude/skills`: import built), `external-hooks` (`.claude/settings.json` hooks: built, a source setting), `agent-presets` (`.claude/agents/*.md`: ?), `.claude/commands/*.md` slash commands (?), `.mcp.json` (?), `permissions.allow/deny` → `policies` (?). The pack turns each source on; untrusted project hooks keep waiting for approval. Confirm per row in Phase 0. |
| C8 | Themes | `DECIDED` (_lead_) | `plugins/notreclaude-themes`: the six schemes Claude Code's `/theme` offers (dark, light, colour-blind dark and light, ANSI dark and light) as `Theme` contributions like `plugins/themes`, ids `notreclaude-dark`, `-light`, `-daltonized-dark`, `-daltonized-light`, `-ansi-dark`, `-ansi-light`. Colour values are our own, picked to read like it (warm accent, quiet greys), not taken from the product (C3). The pack picks `notreclaude-dark`. |
| C9 | Permission modes | `CANDIDATE` | Claude Code's modes (default, accept edits, plan, auto, bypass) and Shift+Tab cycling map onto NOTREcode's approval modes; a missing mode becomes a `policies`/`agent-loop` setting. |
| C10 | Slash commands and keys | `CANDIDATE` | `/model`, `/effort`, `/compact`, `/clear`, `/resume`, `/rewind`, `/context`, `/usage`, `/mcp`, `/agents`, `/hooks`, `/permissions`, `/memory`, `/init`, `/review`, `/theme`… as REPL aliases of the operations that already do it, set by the pack; Esc Esc rewinds (`checkpoints`), Ctrl+R history, `!` shell, `#` memory, `@` mention. A missing seam becomes a `cli-repl` option, not a NOTREclaude special case. |
| C11 | Status line, output styles | `CANDIDATE` | `statusLine` (a command fed session JSON on stdin) and output styles as `cli-repl` settings or a `notreclaude-statusline` plugin. Confirm in Phase 0. |
| C12 | Claude Code plugins and marketplaces | `OPEN` | Loading `.claude-plugin/plugin.json` plugins unmodified (commands, agents, hooks, MCP servers, skills), like `dsh-compat` does for DSH. Large; decide after Phase 0 whether it is a `notreclaude-plugins` compat plugin or out of scope. |
| C13 | A slim build | `DEFERRED` | A `packages/runtime/profiles/notreclaude.json` surface with only the pack's plugins. After the pack works; recorded in [31](../31-deferred.md). |

## Shared owners across packs (supervisor, 2026-12-30)

NOTREt3 (thread a42399f4) owns the key remap and the theme infrastructure; NOTREcodex (thread 9af79252) owns permission
modes (auto, retry), the status line, voice and vim. NOTREclaude owns `.claude/agents` and `.claude/commands` loading and
the allow/ask/deny rules from `.claude/settings.json`. Claude Code's keys, modes and themes ship as data on those shared
pieces: C8 themes are data on the `Theme` contribution, C9's Shift+Tab cycle and C11's status line wait on NOTREcodex,
C10's keys become a data table for NOTREt3's keymap.

Agreed with NOTREcodex (2026-12-30, ids proposed until its revision lands): Claude Code `defaultMode` default → `ask`,
acceptEdits → `auto-edit`, plan → `plan` (agent-plan step), auto → `auto-review` (new), bypassPermissions →
`full-access`; dontAsk is no mode but `ask` plus a deny-unless-allowed rule in `policies`. The pack declares Shift+Tab →
`approvals.cycleMode` in its keymap data (the TUI default stays focus cycling) and sets `statusLine.command`.

## Phase 0 findings (2026-12-30)

Full matrix with evidence: `.tmp/notreclaude/2026-12-30/gap-audit.md`. Ranked gaps for someone switching from Claude Code:

1. ✗ `.claude/agents/*.md` and `.claude/commands/*.md` do not load (`agent-presets` reads only its JSON locations; no
   commands reader). C7, Phase 3.
2. ◐ Permission rules: `policies` is deny only and off by default; no allow/ask, no `Tool(specifier)` syntax, no reading
   of `.claude/settings.json` `permissions`. Modes are `ask`, `auto-edit`, `full-auto`; plan is separate; no Shift+Tab
   cycle. C9, Phase 3.
3. ◐ Slash commands and keys: many Claude Code commands missing in the line REPL (`/clear`, `/resume`, `/effort`,
   `/permissions`, `/hooks`, `/agents`, `/theme`, `/export`…); keys hard-coded, no `keybindings.json`. C10, Phase 3.
4. ✗ Status line command, output styles, terminal themes (the TUI is fixed `dark`/`mono`). C8, C11, Phase 2 and 4.
5. ◐ Project hooks and `.mcp.json` not as is: the pack sets `external-hooks` sources; trusted `.mcp.json` does not load
   by itself. Phase 1 and 4.
6. ◐ Auto mode classifier (`decide` judge exists, off). Phase 4. Fast mode: the audit cites an owner decision to keep it off; unverified, check plans/09 before Phase 4.
7. ◐ Background agent view, subagent forks, MCP prompts, resources and transports. Phase 4.
8. ◐ Headless flags (`--max-budget-usd`, `--system-prompt`, stream input), SDK `query()` shape, `/ship`-like
   workflows. Phase 4.

Disable list: 113 plugins have no Claude Code counterpart (audit §3). Keep `agent-runtimes`, `secret-stores`, `triggers`
(goals, delegation and workflows need it), `pairing`, `processes`, `prompt-stash`, `docklayout`; `themes` is replaced by
`notreclaude-themes`. Each disable still has to pass golden rule 1 on a scratch boot before the pack ships it.

## Initial gap map (superseded by the audit, kept for the owners column)

| Claude Code area | NOTREcode owner | State |
| --- | --- | --- |
| Terminal REPL: prompt box, tool rendering, spinner, interrupt, queued messages | `cli-repl`, `tui`, `agent-loop` | ◐ ? |
| Headless `-p`, `--output-format stream-json`, `-c` / `--resume` | `cli-headless`, `cli-repl`, `sessions` | ◐ ? |
| CLAUDE.md memory, imports, `#` to add memory, `/memory` | `instructions`, `memory` | ◐ (instructions built) |
| Settings hierarchy (user, project, local, managed) | `config`, `policies` | ? |
| Permission modes and rules, sandbox | `policies`, `guards`, `approved-command` | ? (C9) |
| Hooks | `external-hooks` | ✓ ? |
| Skills | `skills` | ✓ ? |
| Subagents (`.claude/agents`), background agents | `agent-presets`, `delegation` | ◐ ? |
| Custom slash commands (`.claude/commands`) | `prompt-stash`? `starters`? | ? (C10) |
| MCP servers, `.mcp.json` | `mcp` | ◐ ? |
| Checkpoints and rewind (Esc Esc) | `checkpoints` | ✓ ? |
| Compaction, `/context`, `/usage`, `/cost` | `agent-loop`, `usage`, `budgets` | ◐ ? |
| Models, effort, fast mode | `models`, `agent-runtimes` | ◐ ? |
| Plan mode, to-do list | `agent-plan`, `goals` | ◐ ? |
| Themes `/theme` | `themes`, `tui` | ✗ (C8) |
| Status line, output styles | `cli-repl` | ? (C11) |
| Plugins and marketplaces | `plugin-manager` | ✗ ? (C12) |
| IDE integrations, desktop and web app, remote sessions | `cloud-sessions`, `paired-servers`, `web-app` | ? |
| Workflows, scheduled tasks | `workflows`, `triggers` | ◐ ? |
| GitHub `@claude`, code review | `pr-steward`, `reviews` | ◐ ? |

## Phases

| # | Work | Who | State |
| - | ---- | --- | ----- |
| 0 | Gap audit: every user-visible feature from the public docs, `claude --help`, `examples/` and the changelog's last year, one row each with the owning NOTREcode plugin or operation, ✓/◐/✗/? and evidence (file:line or a command run); the plugins Claude Code has no equivalent of (the pack disables them); the REPL's default layout, slash commands and keys. Output `.tmp/notreclaude/2026-12-30/gap-audit.md`, then folded into this plan. | executor | done 2026-12-30 |
| 1 | Pack skeleton: `packs/notreclaude/notrecode.pack.json` + README (unofficial notice, what it changes, how to leave it), a test that it decodes and plans on a scratch home, and that install then remove puts settings back. | executor | done 2026-12-31 (qruvksow; test 1 passed) |
| 2 | `plugins/notreclaude-themes` (C8) with its test, `features.json`, screenshots desktop and phone; the pack enables it and picks `notreclaude-dark`. | executor | done 2026-12-31 (ymxsqvxm, keep/notreclaude-themes; test 5 passed) |
| 3 | Project compatibility (C7), permission modes (C9), slash commands and keys (C10), from the audit. | executors | done 2026-12-31: 3a uqwqmytl (keep/notreclaude-claude-sources, 23 tests), 3b sllwmqox (keep/notreclaude-permission-rules, 48 tests), 3c zqxrxrqn (keep/notreclaude-slash, 33 tests); merged and turned on in the pack by wsmqrllt (keep/notreclaude-integration, pack test 1 passed) |
| 4 | The ✗ rows the audit ranks highest (status line C11, plugins C12, …), one plugin or setting each. | executors | done 2026-12-31: 4a trusted `.mcp.json` (keep/notreclaude-mcp-json), 4b `output-styles` plugin (keep/notreclaude-output-styles), 4c user `~/.claude` hooks plus PreCompact, SubagentStop, Notification (keep/notreclaude-hooks); 48 scoped tests, merged by qxqpxxsw, typecheck fix tlkqnqut; linearized onto keep/notrecodex-import 2026-12-31; theme pick and mode cycle in keep/notreclaude-settings (pack + policies tests 12 passed); Shift+Tab waits on NOTREt3's key remap; no status line by default, like Claude Code |
| 5 | Visual review: the same REPL session in NOTREclaude and Claude Code side by side (recorded terminal), plus web desktop and phone, through `questions.ask` `review` (AGENTS baseline 16) and the `replicate-best` visual council. | lead | started 2026-12-31: web before/after desktop and phone in `.tmp/notreclaude/2026-12-31/phase5/` (before-after.html), visual review question 1d7db29c open; mode cycle checked on a scratch thread (ask → auto-edit → plan → ask). Left: the terminal side by side with Claude Code and the `replicate-best` visual council |

## Open work

- [x] Phase 3: project compatibility (C7), permission modes (C9), slash commands and keys (C10); waits on the gap audit; starts when phase 0 reports (ask `xfa1h7bz`) ^ncrd3gpx
- [x] Phase 4: the highest-ranked ✗ rows, one plugin or setting each; waits on the gap audit (ask `xfa1h7bz`) ^ncrd4vwr
- [x] Phase 5: side-by-side review with Claude Code, terminal recording and web desktop and phone; waits on phases 2–4 (ask `xfa1h7bz`) — done 2026-12-31: visual council rounds 1 and 2 (`notreclaude-visual`, .tmp/notreclaude/2026-12-31/council-r1, council-r2), review 1d7db29c and 33ad3c7d ^ncrd5rvw
- [x] NOTREclaude terminal look: a single-column transcript with an inline `>` prompt between two thin rules, a welcome block (own mark, name, version, model, cwd), theme colours in the TUI, tool-call lines (`● Tool(args)`, result branch, a working line with esc to interrupt), no raw ids in the REPL; visual council r1 scored the terminal 3/10 (Opus); waits on the owner's answer to review 1d7db29c and on NOTREt3's TUI theme seam (thread a42399f4); starts when both are in (ask `xfa1h7bz`) — ^r7wq2kzm

REPL part done 2026-12-31 in xlzpptyk (`cli-repl.look: transcript`); `notre tui` keeps its panes, see w8b3kq2d; vitest cli-repl, turn-render → 94 + 19 passed
- [x] NOTREclaude web polish from council r1 (web 6.4/10): monochrome rail icons with the accent on the active one, a warm user bubble instead of teal, one 1 px composer border, Context panel collapsed when empty, phone message column aligned with the composer; waits on review 1d7db29c; starts with its answer (ask `xfa1h7bz`) — done 2026-12-31 in llqynkwp (quiet themes, `web.contextColumnStartsFolded`) and xlzpptyk (pack settings); the folded column is a device setting, not "collapsed when ^v3hn8dxc

empty", to keep the no-layout-jump rule; vitest theme, catalog, shell-read, notreclaude-pack → green
- [x] A second visual council seat that sees pixels on this host (Flash through the executor reads images as BinaryFile, no Codex for Astra); waits on an image route for the OpenCode seat or a fleet host; starts the r2 council of the two items above (ask `xfa1h7bz`) — done 2026-12-31: round 2 seats Opus and Sonnet through `claude -p`, both Claude, reason written in council-r2/round.json (no Codex account, Flash cannot see pixels); council:check refuses one provider, recorded with that ^b4tc9ejy

refusal
- [ ] Shift+Tab bound to `approvals.cycleMode` in the NOTREclaude TUI; waits on NOTREt3's key remap (thread a42399f4); starts when that remap lands (ask `xfa1h7bz`) ^ncrdk7tb
- [ ] NOTREclaude round 2 findings (median 5.45/10, Opus 5.9, Sonnet 5): rules above and below the REPL `>` with a dim footer (folder, approval mode), tool results that say what happened (`Read 46 lines`), tool names as verbs (`Read(…)` not `fs.read`), a captured working state, a lighter unboxed welcome with the real model and a `~` path, colour in the capture; web: fewer rail items, grey Auto-retry chip, PR badge not coral, a web capture with tool calls; waits on the owner's review ^p5n2rv7k

33ad3c7d; starts with its answer (ask `xfa1h7bz`)
- [ ] The full-screen TUI (`notre tui`) in Claude Code's look (one transcript column, theme colours); waits on NOTREt3's TUI theme seam (thread a42399f4); starts when it lands (ask `xfa1h7bz`) ^w8b3kq2d
- [ ] Open the NOTREclaude pull request from the rls606 fork; waits on NOTREcodex (thread 9af79252) pushing its line, which this line builds on (pack settings by key, the permission cycle); starts when its branch is on the fork: rebase onto it and open the stacked PR (ask `xfa1h7bz`, supervisor 704c6e42) ^h4c9tm2e
- [x] A strict 1:1 NOTREclaude pack: every plugin left on names the Claude Code feature it matches (doc URL, read 2026-12-31) in the README table, every other built-in off, settings the reference lacks gone, `notre packs preview` on a scratch home in the PR, a test that fails on an enabled plugin with no row (owner ask `sxmhdz8f`: "anything that doesnt fit shouldnt be there… a 1:1 matching distributions") — done 2026-12-31 in mpqlykmn: 35 on, 8 kept for the boot and web, 116 off; enabled on ^s7r4ct2x

a scratch home 90 → 42; preview and REPL turn in .tmp/notreclaude/2026-12-31/strict; vitest notreclaude-pack (fails with a README row removed), boundary, catalog → green
- [ ] Two degradations the strict pack shows with its plugins off: the phone nav bar still offers PRs with `pr-cockpit` off, and `workspace` logs "the auto landing watch stopped" when `integration-queue` is off; waits on the PR landing (other owners' code, golden rule 1); starts when the PR is open: file both on the plans/17 debt list or fix them in their plugins (ask `sxmhdz8f`) ^n9pv3wd6
- [x] Side-by-side captures of the real `claude` 2.1.358 and NOTREclaude in one 100x32 pty (startup, tool call with permission, /model, Shift+Tab), kept in `.tmp/notreclaude/2026-12-31/cmp/pairs/` with the gap list `gaps.md`; they caught the bracketed banner on the first REPL after an install, fixed in `fix(cli-repl): draw the pack's look on the first REPL after an install` (asks `njc1gxe6`, `sxmhdz8f`) ^c7mp4r2s
- [ ] Claude Code's look in the full-screen TUI (`apps/tui`), not a second REPL (supervisor 282e63b2: one concern, one system): a `tui.look` preset as data (one transcript column, no boxes, the composer between two rules with a `❯` prompt, the dim mode footer, a welcome block), the approval as a "Bash command" panel with a numbered menu, tool rows as verbs with a `Ran N…` summary, `/model` through the existing picker, Shift+Tab flipping the footer; seams it lacks go in `apps/tui` generic ^r3pk9gap

and data-driven, NOTREcodex mailed about each; the PR waits until the TUI captures beside the real `claude` frames read as near-indistinguishable (asks `njc1gxe6`, `sxmhdz8f`)
- [ ] The web look: the owner's review 33ad3c7d answer says desktop "clearly not looking enough like claude; i dont think they have these icons & features" and phone "not ok"; rebuild against Claude Code's desktop and web app (claude.ai/code, read from its docs and public screenshots, never the owner's signed-in session) after the TUI look (asks `wa3rf11z`, `092hpfz0`) ^w3bk9k7c
- [ ] Ship the TUI look and the web look together in the one NOTREclaude PR, done by one Opus 5.5 subagent with the whole gap list: TUI pairs near-indistinguishable from real `claude` 2.1.358, web desktop and phone pairs beside Anthropic's public Claude screenshots, each cited; rebase on the NOTREcodex tip (PR 209) and main@upstream, then the PR and a new visual review (owner ask `6pe10jmp`: "each PRs should rly be 1:1 mirrors of the original distribution; we dont want to do it with later ^q6vm9k2t

PRs we want it now")
