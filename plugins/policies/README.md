# @notrecode/policies

Deny policies: a call that matches a rule is refused, whatever the approval mode says. Approval modes decide whether a call may run or must ask; a policy decides it never runs. Ported from [`@dshfiles/policies`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/policies) 0.1.0 (MIT) ([plans/22-dsh-ports.md](../../plans/22-dsh-ports.md) #1).

## Operations

| Operation         | Kind                  | CLI (generated)                                                                       | What it does                                                                                                                            |
| ----------------- | --------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `policies.list`   | query                 | `notre policies list`                                                                 | Every rule: covered operation/tool, input pattern, reason, on/off, `config` or `saved`.                                                 |
| `policies.check`  | query                 | `notre policies check <tool> [--arguments <json>]`                                    | Dry run: would a call of this operation (or agent tool name) with this input be denied, by which rule.                                  |
| `policies.save`   | mutation              | `notre policies save <name> --tool <glob> [--match <regex>] [--reason …] [--enabled]` | Adds or replaces a saved rule. **Only a person**: an agent call fails `PolicyChangeDenied`. A pattern that does not compile is refused. |
| `policies.remove` | mutation, destructive | `notre policies remove <name> --confirm`                                              | Deletes a saved rule (person only).                                                                                                     |

Each is an agent tool, an MCP tool, a `notre` command and a palette action from one `exposeTools` declaration. Recorded output: [plugins/policies/artifacts/policies-check.txt](../../apps/cli/artifacts/) (`dsh-ports-enable`, `policies-save`, `policies-list`, `policies-check`).

## Rules

| Field     | Meaning                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | Shown in the refusal (“no force push”); a saved rule's key.                                                                                          |
| `tool`    | Operation id or agent tool name; `*` matches any run of characters (`shell.run`, `shell_*`, `mcp.*`, `*`). `demo.*` also covers the tool `demo_run`. |
| `match`   | Regular expression over the call's input as JSON (`git push.*--force`); empty denies every call of the tool.                                         |
| `reason`  | Why; the agent reads it in the refusal.                                                                                                              |
| `enabled` | Off keeps the rule without applying it.                                                                                                              |

## Configuration (`plugins.builtin.policies.config`)

| Key      | Default     | Meaning                                                                                          |
| -------- | ----------- | ------------------------------------------------------------------------------------------------ |
| `rules`  | `[]`        | Installation rules (read-only through operations: change them in the configuration).             |
| `exempt` | `['human']` | Participant kinds policies do not bind: a person running a command is the one who sets policies. |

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
| that `admit` inside a span, as `policies` wraps it  | 19 248      |
| `policies` enabled, person at the keyboard (exempt) | 12 952      |
| `policies` enabled, agent caller, no rules          | 29 825      |
| `policies` enabled, agent caller, five rules        | 32 904      |
| `PRAGMA data_version` on its own                    | 7 388       |

So an **agent** call pays ~30–33 µs with the plugin on against ~1.9 µs bare: 15× the call path, not a rounding error.
The two pieces the design named are there and cost about what they look like — the `admit` guard is ~4.7 µs over the bare
call, and the `PRAGMA data_version` that decides whether another process saved a rule is 7.4–11 µs on its own, a SQLite
round trip inside every guarded call. Together they are ~40 % of the agent path. The rest is the
`Effect.withSpan('policies check')` the guard wraps itself in, which allocates a span per call to make a refusal visible
in `notre traces`; the row that isolates it was the noisiest of the run (14.2 µs once, 19.2 µs the next), so read it as
"a span per call, several µs" rather than a constant. The five-rule scan adds ~3 µs. A **person** is exempt and stops
before the SQL at ~13 µs: that is what the default `exempt: ['human']` buys, and the reason a `notre` command a person
types is cheaper than the same operation called by an agent.

The numbers move with the machine: a second run at load average 8.6 measured 2 475 / 6 953 / 14 197 / 20 969 / 31 027 /
37 233 / 11 206 ns, averaging ~20 % higher with no row stable to better than that. Read the ratio inside one run.

## Design decisions and deltas from upstream

1. **One `admit` on every operation** (`contributeEach`, all operations but `policies.list` / `policies.check`), not a hook on "tool calls": notrecode has no separate tool-call seam, and an admit covers agent tools, MCP callers, generated commands and code-mode inner calls alike. Verdicts combine Deny > Ask > Allow, so no approval lets a denied call through (DSH's "monotonic guard").
2. **Fail closed**, as upstream: a configured pattern that does not compile denies every call of its tool. Saved patterns are checked at save time instead (`PolicyPatternInvalid` with the fix).
3. **Rules a person can edit from every channel.** Upstream had no write tool ("a rule the agent could lift would not bind it") and edited the settings page. Here `policies.save` / `policies.remove` exist on every channel but refuse non-person callers; configuration rules stay read-only.
4. **Cross-process**: saved rules are cached and reloaded when SQLite's `PRAGMA data_version` changes, so a `notre policies save` in another process applies to the running server's next call (tested with two kernels on one file).
5. Rules name **notrecode** operation ids or tool names; DSH names (`bash`, `apply_patch`) do not exist here: write `shell.run`, `fs.applyPatch`.
6. Refusal text points at `notre policies list` instead of DSH Settings, and keeps upstream's "no approval or retry can allow this call".

## Design: the panel

A rule reads as a sentence, "When `demo.*` runs · input matches `/push/`", then a Deny or Off chip and its source
(Cloudflare's custom rules, GitHub's ruleset status). Testing a call picks the operation from a quick-open list grouped
by namespace (Tailscale's policy preview) and fills its input with the palette's Schema form, never JSON text; the
deciding rule's row is marked. Rules are not created from the panel: a policy binds the agent only while a person holds
it, so `policies.save` refuses agents.

## Tests

`pnpm exec vitest run --project unit plugins/policies` (4): a matching agent call is `OperationDenied` even under an approval `Ask`, a non-matching one still asks, a person is exempt, `policies.check` by operation id and by tool name, disabled rules ignored; fail-closed pattern; person-only save/remove, invalid pattern refused, a rule saved by a second kernel on the same file applies in the first; tool-schema shape. Mutation check: with the guard's `select` returning false, 3 of 4 tests fail (`expected 'ApprovalRequired' to equal 'OperationDenied'`). The compat coexistence test ([plugins/dsh-compat/test/native-ports.test.ts](../dsh-compat/test/native-ports.test.ts)) shows a native rule binding the imported `dsh-policies.*` tools.

## Provenance

`src/rules.ts` ports `src/policies.ts` (glob, pattern cache, fail-closed match, refusal); `src/contracts.ts` ports the rule fields of `src/settings.ts` and the two API methods of `src/api.ts`. MIT, `@dshfiles/policies` 0.1.0, astahmer/dshfiles. The same package still imports unmodified through [dsh-compat](../dsh-compat/README.md) as `dsh-policies.*`.
