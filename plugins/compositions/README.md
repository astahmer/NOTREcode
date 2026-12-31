# @notrecode/compositions

Configuring how operations compose is itself an operation (plan 01 §Product consequences 3, plan 08 floor 6): enable or disable a contribution, move it (band, `before`, `after`), change an implementation's strength, `overrides` or scope, and set per-operation options, all as data validated against the live registry. Compositions are versioned (history, diff, rollback), can be written as JSON/YAML files, and agents propose them for a person to approve.

Recorded CLI sessions: [`compositions-configure.txt`](../../plugins/compositions/artifacts/compositions-configure.txt), [`compositions-configure-invalid.txt`](../../plugins/compositions/artifacts/compositions-configure-invalid.txt), [`compositions-history.txt`](../../plugins/compositions/artifacts/compositions-history.txt), [`compositions-diff.txt`](../../plugins/compositions/artifacts/compositions-diff.txt), [`compositions-resolve.txt`](../../plugins/compositions/artifacts/compositions-resolve.txt), [`compositions-proposals.txt`](../../plugins/compositions/artifacts/compositions-proposals.txt), [`compositions-approve.txt`](../../plugins/compositions/artifacts/compositions-approve.txt), [`compositions-rollback.txt`](../../plugins/compositions/artifacts/compositions-rollback.txt).

```console
$ notre operations configure --changes '[{"contribution":"reviews/review-comments","band":"policy"},{"contribution":"inbox/mentions","enabled":false,"reason":"quiet week"}]'
composition v1 · generation 3
  contributions.inbox/mentions@*.enabled: null → false
  contributions.reviews/review-comments@*.band: null → "policy"
messages.send
  prepare  reviews/review-comments  (arranged:composition store v1, band:policy, tie:authority,id)
  prepare  artifacts/store-attachments  (band:default, tie:authority,id)
  …
  skipped  inbox/mentions: disabled by composition store v1: quiet week
```

## How it works

1. **Kernel seam.** `arrangeContributions(spec)` (`@notrecode/kernel`) lets a plugin named in `KernelOptions.arrangers` rearrange the generation being built. The runtime names only `compositions` (`contributionArrangers`). Each generation build runs this plugin's setup, which reads every layer and hands the kernel one layout; the kernel applies it after every setup ran, validates the result like any generation (a cycle, a dangling constraint or an impl conflict rejects it and the previous generation keeps serving), puts the layout's identity into the pin identity, and reports it in `explain` (`placedBy: ["arranged:composition store v3", …]`, disabled contributions in `skipped` with the reason).
2. **A change is a refresh.** `operations.configure` validates the changes against the registry, previews each touched operation's plan with the next layout (`kernel.explain(op, …, { arrangement })`, nothing swaps), appends a version, then `kernel.refresh({ strict: true })`: make-before-break. A rejected generation drops the version again and fails with why.
3. **Layers and provenance.** In order, later wins per field: the stored version (`store vN`), installation files `<home>/compositions/*.{json,yaml,yml}`, then the trusted project's `.notrecode/compositions/*` (untrusted: listed with `notre trust grant`, not loaded). `compositions.resolve` lists every layer (loaded or why not) and every resolved value with the layer that set it; `operations.options` returns an operation's options the same way.

## Format (`notrecode.composition`, version 1)

```yaml
format: notrecode.composition
version: 1
description: quieter review flow
contributions:
  - contribution: reviews/review-comments # <plugin>/<name>, as operations.explain lists it
    band: policy # prepare / around / finalize only; also before: [...], after: [...]
  - contribution: inbox/mentions
    operation: messages.send # optional: only on this operation (default: wherever it is registered)
    enabled: false
    reason: quiet week
  - contribution: alt/impl
    strength: normal # impl only; also overrides: [...]
    scope: { level: project, id: p1 } # or null: installation-wide
operations:
  models.invoke:
    options: { maxRetries: 2 } # read by contributions through operations.options
use: # building blocks other plugins offer (notre compositions blocks)
  - block: external-hooks/command
    name: no-drop
    operation: shell.run
    phase: admit
    with: { command: /bin/sh /path/guard.sh }
```

A `use` entry becomes the contribution `compositions/<name>`, so it is ordered, explained and disabled like any other. Blocks shipped: `compositions/deny` and `compositions/ask` (`with: { reason }`, admit) and `external-hooks/command` (a Claude Code style hook command at any of admit, prepare, finalize, observe).

## Operations

| Operation                                                                                        | Kind     | Who                                              |
| ------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------ |
| `operations.configure { changes, message?, dryRun? }`                                            | mutation | a person; an agent's call asks first             |
| `operations.options { operation }`                                                               | query    | anyone                                           |
| `compositions.resolve`                                                                           | query    | anyone                                           |
| `compositions.history { limit? }`, `compositions.get { at? }`, `compositions.diff { from, to? }` | query    | anyone                                           |
| `compositions.rollback { to, confirm: true }`                                                    | mutation | a person; an agent's call asks first             |
| `compositions.propose { reason, changes \| document }`                                           | mutation | anyone (agents use this)                         |
| `compositions.proposals { status? }`                                                             | query    | anyone                                           |
| `compositions.approve { id, confirm: true }`, `compositions.reject { id, reason? }`              | mutation | a person only (`Deny` for any other participant) |
| `compositions.blocks`                                                                            | query    | anyone                                           |

Every one is exposed (`exposeTools`, applied only when the mcp plugin's `tools.exposed` is loaded): an agent tool, an MCP tool, a generated `notre operations configure` / `notre compositions <verb>` command with text rendering, and a web palette action.

## Design decisions

1. **Build.** No reference harness composes contributions as data with provenance; Claude Code and Codex configure hooks, not plans.
2. **The kernel applies, a plugin decides.** The layout is applied by the kernel (so `explain`, validation and pin identity see it) but only a plugin the composition root trusts may offer one, the same pattern as approval issuers. A plugin not in `arrangers` gets `false` from `arrangeContributions`.
3. **Append-only history.** A rollback is a new version (`rollback to v2`); a version whose generation was rejected is dropped, so the history only holds compositions that served.
4. **Agents propose, people approve.** `operations.configure` and `compositions.rollback` answer an agent with `Ask` (the agent loop's approval path); `compositions.propose` stores a pending proposal with each touched operation's plan before and after; `compositions.approve` re-applies the changes to the version active at approval time and is `Deny` for anyone but a person.
5. **Guards accumulate.** A project layer cannot disable an `admit` contribution and cannot set `strength: force` (the warning says so); only installation layers can.
6. **Files never break a boot.** A file that does not decode is listed as not loaded with the reason; the rest applies.

## Design: the operations graph

An operation's plan as columns in call order, one card per contribution, only phases that have one (GitHub Actions'
run graph). The guard column carries its combine rule (`Deny > Ask > Defer > Allow`) under its header; the winner has an
accent border and `wins`, shadowed contributions fold behind `+N shadowed`, struck through with why they lost (Chrome
DevTools' Styles); wrappers are numbered outermost first, as a trace waterfall draws them. One tab stop with arrow keys,
a vertical flow below 520 px of panel width, and a card opens its plugin. The Table or Graph choice is per operation in
the frame, which has no address bar of its own.

## Tests

`pnpm exec vitest run plugins/compositions`

## Proof

The Operations panel, opened from the group menu (`page.layout.open`, the agent's own path) at 1280 and 390:

| ![](../../plugins/compositions/artifacts/compositions-desktop-01-operations.png) | ![](../../plugins/compositions/artifacts/compositions-phone-01-operations.png) |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |

The panel is an Effect UI island (`src/ui/operations.ts`) that reads the live registry through `operations.list` and,
when a row opens, `operations.explain`; what it lists and how a plan becomes lanes is `src/operations-view.ts`. Its
scenes are in `ui/scenes.ts`. The screenshots above predate the island (they show the former sandboxed frame).

## Open

1. **Option Schemas.** `operations.options` values are JSON checked as an object; an operation cannot declare a Schema for them yet.
2. **No web view.** The palette runs every operation; a dedicated Settings › Compositions view (before/after plans side by side) is not built.
3. **Another process's change** applies there at its next generation build (`notre serve` rebuilds on a config apply or refresh), not live.
