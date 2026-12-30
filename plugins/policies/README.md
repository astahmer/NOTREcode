# @notrecode/policies

Permission policies: a call matching a rule is denied, asked, or allowed without the approval prompt, and a rule set may be checked before a rule exists. Rules come from the configuration, from `policies.save`, and — behind the `claudeSettings` setting — from Claude Code's own `.claude/settings*.json` files. Approval modes decide whether a call that no rule decided may run or must ask. Ported from [`@dshfiles/policies`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/policies) 0.1.0 (MIT) ([plans/22-dsh-ports.md](../../plans/22-dsh-ports.md) #1).

## Operations

| Operation         | Kind                  | CLI (generated)                                                                                                  | What it does                                                                                                                                                                                                 |
| ----------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `policies.list`   | query                 | `notre policies list`                                                                                            | Every rule: covered operation/tool, effect (`deny`, `ask`, `allow`), input pattern, reason, on/off, and where it comes from (`config`, `saved`, `claude-user`, `claude-project`, `claude-local`). Also reports Claude rules whose tool NOTREcode lacks and the Claude settings read while `claudeSettings` is on. |
| `policies.check`  | query                 | `notre policies check <tool> [--arguments <json>]`                                                               | Dry run: whether a call of this operation (or agent tool name) with this input would be denied, asked or allowed, and by which rule (`verdict`, `denied`, `rule`, `reason`). |
| `policies.save`   | mutation              | `notre policies save <name> --tool <glob> [--match <regex>] [--effect deny\|ask\|allow] [--reason …] [--enabled]` | Adds or replaces a saved rule (default effect `deny`). **Only a person**: an agent call fails `PolicyChangeDenied`. A pattern that does not compile is refused. |
| `policies.remove` | mutation, destructive | `notre policies remove <name> --confirm`                                                                         | Deletes a saved rule (person only).                                                                                                                                                                         |

Each is an agent tool, an MCP tool, a `notre` command and a palette action from one `exposeTools` declaration. Recorded output: [plugins/policies/artifacts/policies-check.txt](artifacts/policies-check.txt) (`dsh-ports-enable`, `policies-save`, `policies-list`, `policies-check`).

## Rules and precedence

| Field     | Meaning                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | Shown in the refusal or prompt (“no force push”); a saved rule's key.                                                                                |
| `tool`    | Operation id or agent tool name; `*` matches any run of characters (`shell.run`, `shell_*`, `mcp.*`, `*`). `demo.*` also covers the tool `demo_run`. |
| `match`   | Regular expression over the call's input as JSON (`git push.*--force`); empty matches every call of the tool.                                        |
| `reason`  | Why; the agent reads it in the refusal or the prompt.                                                                                                |
| `enabled` | Off keeps the rule without applying it.                                                                                                              |
| `effect`  | `deny` refuses the call, `ask` prompts a person, `allow` lets it run without the approval prompt. Default `deny`.                                   |

**Precedence is deny > ask > allow**, whatever a rule's order or specificity: a broad deny blocks a call a narrower allow
also matches, and a matching ask prompts even when an allow rule matches too. Within one effect the first matching rule
decides. A call no rule matches falls through to the approval mode (`tools-core` `approvals`); an explicit `allow` rule
lets `approvals` skip its prompt for that call, while `ask` forces a prompt even in `full-access` and `deny` refuses even
in `full-access`. A rule whose pattern does not compile fails closed for `deny` and `ask`, and matches nothing for `allow`.

A denial carries its rule's reason and a recovery hint: the agent is told the policy is fixed by the user, names
`notre policies list`, and is asked to choose another approach or ask the user to change the policy.

## Claude Code permission rules

With `claudeSettings` on (default **off**; the NOTREclaude pack turns it on), the plugin reads:

1. `~/.claude/settings.json` (user; `CLAUDE_CONFIG_DIR` is honoured), always.
2. A **trusted** project's `.claude/settings.json` and `.claude/settings.local.json`. An untrusted project's files are
   ignored and listed in `policies.list`'s `claude.skipped` with the `notre trust` hint; trust is the runtime's
   `PluginControl.projectTrusted`, the same fingerprint-gated trust as `packages/runtime/src/trust.ts`. `.claude` files
   are read when the plugin generation is built; a trust or config change that rebuilds the generation reads them again.

The `permissions.allow`, `ask` and `deny` arrays use Claude Code's `Tool` and `Tool(specifier)` syntax and keep Claude
Code's deny > ask > allow precedence. Rules map onto NOTREcode operation ids:

| Claude rule | NOTREcode tool(s) | Specifier |
| ----------- | ----------------- | --------- |
| `Bash` / `Bash(cmd)` / `Bash(prefix *)` / `Bash(prefix:*)` | `shell.run` | The command text: `*` matches any text; a trailing ` *` or trailing `:*` also matches the bare command. Compound commands are matched as the whole string (no shell parsing yet). |
| `Read` / `Read(path)` | `fs.read` | A path pattern: `//` filesystem root, `~/` home, `/` the settings source (project root; `~/.claude` for user settings), `./` or bare relative (a bare filename matches at any depth), `**`, `*`, `?`. |
| `Edit` / `Edit(path)`, `Write` / `Write(path)` | `fs.edit`, `fs.write` (bare also `fs.applyPatch`) | Path pattern; a specifier covers `fs.edit` and `fs.write`, not `fs.applyPatch`. |
| `Glob`, `Grep` (bare) | `fs.glob`, `fs.grep` | A path specifier is reported as unmapped (Claude Code itself does not match those either). |
| `WebFetch` / `WebFetch(domain:host)` | `web.fetch` | Hostname, case-insensitive, `*.` for subdomains, `*` for one label (or every host), trailing dot ignored. |
| `WebSearch` (bare) | `web.search` | — |
| `mcp__server__tool`, `mcp__server__*`, `mcp__server`, `mcp__*` | `mcp.<server>.<tool>`, `mcp.<server>.*`, `mcp.*` | MCP parameter rules (`mcp__server__tool(param:value)`) are reported as unmapped. |

A rule naming a tool NOTREcode lacks (for example `TodoWrite` or `Agent`), a path negation (`!`), or a specifier without a
mapping is **reported in `policies.list` `unmapped`** with the file it came from, never silently dropped. Two other
differences from Claude Code are deliberate: `Read(path)` deny covers `fs.read` only (not Grep/Glob or shell reads), and
a Bash rule is matched against the whole command string rather than parsed subcommands.

### `permissions.defaultMode`

The highest-priority file (`settings.local.json` > `.claude/settings.json` > `~/.claude/settings.json`) that sets
`permissions.defaultMode` is mapped onto the approval modes on main now and reported in `policies.list`'s `claude` field:

| Claude `defaultMode` | NOTREcode | Notes |
| --- | --- | --- |
| `default` (`manual` alias) | `ask` | `claude.mode: "ask"` |
| `acceptEdits` | `auto-edit` | `claude.mode: "auto-edit"` |
| `bypassPermissions` | `full-access` | `claude.mode: "full-access"` |
| `dontAsk` | `ask` + policy denial | Not an approval mode: implemented in `policies` as ask mode plus a rule that denies every call that would otherwise prompt unless an allow rule matches it; reads still run. An `ask` rule denies under `dontAsk` too. |
| `plan` | none yet | `claude.pending` says it waits on NOTREcodex, which adds the plan mode. |
| `auto` | none yet | `claude.pending` says it waits on NOTREcodex (`auto-review`). |

Reading these files never changes the approval mode by itself: a person's `approvals.mode` (or the settings importer)
decides that. The mapping is reported so a person or the importer can apply it.

## Configuration (`plugins.builtin.policies.config`)

| Key              | Default     | Meaning                                                                                                       |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `rules`          | `[]`        | Installation rules (read-only through operations: change them in the configuration), each with an optional `effect` (default `deny`). |
| `exempt`         | `['human']` | Participant kinds policies do not bind: a person running a command is the one who sets policies.              |
| `claudeSettings` | `false`     | Read Claude Code's `~/.claude/settings.json` and a trusted project's `.claude/settings.json` and `.claude/settings.local.json`: `permissions.allow/ask/deny` and `defaultMode`. Off by default. |

The built-in entry is **off by default** (`notre plugins enable policies`): an `admit` guard on every operation means no operation compiles to its bare implementation while it is on (AGENTS.md "the fast path stays fast"), and nothing should pay that before it has a rule.

## Cost per call

`node plugins/policies/bench/noop.ts [iterations=200000] [runs=3]` calls one operation whose impl is `Effect.succeed`
through the kernel, with and without the plugin, and times the pieces between them. Median ns per call of three runs of
100 000 calls on an AMD Ryzen 7 3800X (8 cores, 16 threads), 25 GB RAM, WSL2 on Linux 6.18.58.1, Node 24.22.3, load
average 6.7:

| Variant                                             | ns per call |
| --------------------------------------------------- | ----------- |
| `kernel.invoke`, no contributions                   | 1 929       |
| one `admit` that allows                             | 6 607       |
| that `admit` inside a span, as `policies` did then  | 19 248      |
| `policies` enabled, person at the keyboard (exempt) | 12 952      |
| `policies` enabled, agent caller, no rules          | 29 825      |
| `policies` enabled, agent caller, five rules        | 32 904      |
| `PRAGMA data_version` on its own                    | 7 388       |

So an **agent** call pays ~30–33 µs with the plugin on against ~1.9 µs bare: 15× the call path, not a rounding error.
The two pieces the design named are there and cost about what they look like — the `admit` guard is ~4.7 µs over the bare
call, and the `PRAGMA data_version` that decides whether another process saved a rule is 7.4–11 µs on its own, a SQLite
round trip inside every guarded call. Together they are ~40 % of the agent path. The rest was the
`Effect.withSpan('policies check')` the guard wrapped itself in. Since 2026-12-24 only a check that refused, or took 20 ms
or more, leaves that span in `notre traces`, and these numbers were not measured again; the row that isolates it was the noisiest of the run (14.2 µs once, 19.2 µs the next), so read it as
"a span per call, several µs" rather than a constant. The five-rule scan adds ~3 µs. A **person** is exempt and stops
before the SQL at ~13 µs: that is what the default `exempt: ['human']` buys, and the reason a `notre` command a person
types is cheaper than the same operation called by an agent.

The numbers move with the machine: a second run at load average 8.6 measured 2 475 / 6 953 / 14 197 / 20 969 / 31 027 /
37 233 / 11 206 ns, averaging ~20 % higher with no row stable to better than that. Read the ratio inside one run.

## Design decisions and deltas from upstream

1. **One `admit` on every operation** (`contributeEach`, all operations but `policies.list` / `policies.check`), not a hook on "tool calls": notrecode has no separate tool-call seam, and an admit covers agent tools, MCP callers, generated commands and code-mode inner calls alike. Verdicts combine Deny > Ask > Allow, so no approval lets a denied call through (DSH's "monotonic guard"). An allow rule lets `approvals` skip its prompt by asking the optional `policies.check` seam; a plain `allow` with no matching rule leaves the mode alone.
2. **Fail closed**, as upstream: a configured pattern that does not compile matches every call of its tool for deny and ask; saved patterns are checked at save time instead (`PolicyPatternInvalid` with the fix).
3. **Rules a person can edit from every channel.** Upstream had no write tool ("a rule the agent could lift would not bind it") and edited the settings page. Here `policies.save` / `policies.remove` exist on every channel but refuse non-person callers; configuration rules stay read-only.
4. **Cross-process**: saved rules are cached and reloaded when SQLite's `PRAGMA data_version` changes, so a `notre policies save` in another process applies to the running server's next call (tested with two kernels on one file).
5. Rules name **notrecode** operation ids or tool names; DSH names (`bash`, `apply_patch`) do not exist here: write `shell.run`, `fs.applyPatch`.
6. Refusal text points at `notre policies list` instead of DSH Settings, and keeps upstream's "no approval or retry can allow this call".

## Design: the panel

A rule reads as a sentence, "When `demo.*` runs · input matches `/push/`", then a Deny, Ask, Allow or Off chip and its
source (Cloudflare's custom rules, GitHub's ruleset status). Testing a call picks the operation from a quick-open list
grouped by namespace (Tailscale's policy preview) and fills its input with the palette's Schema form, never JSON text;
the deciding rule's row is marked. Rules are not created from the panel: a policy binds the agent only while a person
holds it, so `policies.save` refuses agents; configuration and Claude Code rules are locked notes that name where to
change them.

## Tests

`pnpm exec vitest run --project unit plugins/policies`

## Provenance

`src/rules.ts` ports `src/policies.ts` (glob, pattern cache, fail-closed match, refusal); `src/contracts.ts` ports the rule fields of `src/settings.ts` and the two API methods of `src/api.ts`. MIT, `@dshfiles/policies` 0.1.0, astahmer/dshfiles. `src/claude.ts` reimplements against the public Claude Code settings format and permission-rule behaviour documented at code.claude.com/docs (no text or code copied; see plans/work/notreclaude.md C3).
