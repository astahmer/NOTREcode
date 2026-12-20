# M3 — a static step refuses only on a diagnostic the base does not show

Owner: M3 (static half). Read `lead-tools/briefs/00-rules.md` first; it wins.
Workspace: your own `agent-web-ux-<name>`.

Why: 44 of 290 refusals (15 %) are static errors the author could catch; a further slice of the 55 main-reds are static
steps that fail for a diagnostic main already has (lint 26, fmt 8, typecheck 5, features 5 in the classifier). Both
council seats asked for the same rule: refuse only on a **new** diagnostic, keyed by file + rule + message with no line
numbers, and treat "the base's set is unknown" as unknown rather than green.

## Scope

Build the comparison once, as a module with a CLI, and let the gate call it. Do not rewrite the step runners and do not
change any lint/typecheck rule.

1. `tooling/land-queue/static-diff.ts`
   - `fingerprintsOf(step, outputText) → ReadonlyArray<{ file, rule, message }>` for the steps we run: `lint`
     (oxlint JSON + antislop findings), `typecheck` (`tsrs`/`tsc` `path(line,col): error TSxxxx: msg`), `fmt`
     (`oxfmt --check` file list, rule `format`), `features` (`verification/src/features` output), `regen`
     (`regen --check` stale file list, rule `stale`), `map` (stale test map entries).
   - Normalize: strip `(l,c)`, strip the workspace root to `<ws>/`, drop rows under `node_modules/`, `dist/`,
     `.tmp/`, collapse runs of whitespace, keep the message tail (the text after the rule/code), sort by
     `file|rule|message` by code point.
   - `newOnly(base, line) → { new: Fingerprint[], resolved: Fingerprint[], same: number }`.
   - Decision: `refuse` only when `new.length > 0`; `pass` when `new` is empty; `unknown` when the base set for that
     step is unavailable (no record, different step set), and `unknown` falls back to today's behavior (refuse on the
     step's red), with a log line saying why.
2. Read the base's diagnostics from the per-sha base-status record (C1, `plugins/integration-queue/src/base-status.ts`
   + `base-status-main.ts`): `static diagnostics as "file rule message"` already exist there. If the record has no
   diagnostics for the step, that is `unknown` for this decision (do not compare against an empty set).
3. CLI for the shell gate: `node tooling/land-queue/static-diff-main.ts --step <name> --base <sha> --output <file>
   --emit <json|text>` prints the decision and the list. The lead wires it into `land-git.sh`'s static verdict step;
   you do not edit that script.

## Files

Create: `tooling/land-queue/static-diff.ts`, `tooling/land-queue/static-diff-main.ts`,
`tooling/land-queue/test/static-diff.test.ts`, fixtures under `tooling/land-queue/test/fixtures/static-diff/`
(one captured output per step, plus a base set and a line set for each interesting case).
Edit: `tooling/land-queue/README.md` (the decision table and the CLI), and only if a test needs it, the base-status
reader import (no change to C1's file).
Do not touch: `VISION.md`/`vision/**`, `plugins/integration-queue/**` (C1/M1/M2 own it), `tooling/land-line/**`,
lander scripts, `~/.notrecode`, the landers.

## Falsifiable cases (one test each)

1. A diagnostic on both sides, only its line/column moved → `pass` (`new` empty).
2. A diagnostic on the line side only → `refuse`, and the report names `file rule message`.
3. A diagnostic on the base only (main fixed it) → `pass`, listed under `resolved`.
4. Same file + same rule, different message → `refuse` (a new message is a new finding).
5. Base set missing for the step → `unknown`, and the decision is today's behavior, logged.
6. `fmt` file list and `regen` stale list are compared as sets by path, not by message.
7. Absolute paths, spaces and unicode in file names normalize to the same fingerprint as the repo-relative form.
8. Order independence: shuffling either side's output does not change the decision; sorting is code-point stable across
   `LC_ALL=C` and `LC_ALL=fr_FR.UTF-8`.

## Done check

1. `./node_modules/.bin/vitest run tooling/land-queue/test/static-diff.test.ts`.
2. `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> pnpm exec vitest run tooling/land-queue`
3. `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> node --run typecheck`
4. `node --run fmt:check -- tooling/land-queue` ; `node tooling/composition/guards.ts` → 0 grown, 0 stale.
5. One end-to-end CLI use on a scratch home: a real `lint` output captured from this workspace, compared against the
   same output with one finding removed, prints `refuse` then `pass`. Never run it against the live queue state.

Queue only after a green `bash precheck.sh <bookmark>...`; the lead queues.

## Report

`Verified: …` per line; `Unverified: …` (the lander wiring, and any step whose parser could not be built from a real
captured output — name it). Numbers: cases passing, and which steps' parsers are real captures vs synthetic.
