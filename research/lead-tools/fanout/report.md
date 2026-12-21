# Fan-in investigation (2026-12-13, fanout-guard-c)

Workspace `/Users/astahmer/dev/notrecode-threads/agent-web-ux-fanout`, line `l-fanout-guard`. Static graph = `tooling/fan-in/graph.ts` on the tree at main 4b2e8d74 + this line: unit test files 2313, modules 6594, mean closure 511.7 modules per unit file. Edits = revisions on `::main@origin` in the last 30 days that touched the file (`jj log`, 8,372 revisions).

## What landed in this line

1. Composition guard G15 (`tooling/composition/guards.ts`, `tooling/fan-in/{graph,guard}.ts`, frozen list `tooling/composition/test/fan-in.allow.json`, registered in `plugins/project-checks/src/tree-guards.ts`). Static reverse-import graph from source on every run (oxc-parser; relative imports, workspace `exports` incl. `*` patterns, literal lazy imports; `import type`/`export type` erased). Per-module share of the unit suite, frozen above the hub share; mean closure per unit file as the total budget. Fails on growth past a cap (+2 points drift), an uncapped module crossing the hub share, or the mean rising > 2 %; prints the chain through the widest importer. A proven move (old path gone, same package, count within cap) carries its cap; `--write` never freezes a new hub or raises a cap. Excluded: `tooling/vitest/reset-url.ts` only (`setupFiles`, loaded by every unit file by construction).
2. Hub share N = 37 % (856 of 2,313 today). Why: histogram of per-module fan-in `HIST 0-100:724 100-200:547 200-300:218 300-400:183 400-500:16 500-600:831 600-700:325 700-800:144 800-900:22 900-1000:57 1000-1200:16 1200-1500:17 1500-1800:0 1800-2400:30 2400-∞:0`. The 500–600 plateau (831 modules) is every builtin plugin module behind `packages/runtime/src/builtins.ts` (580); 600–800 are plugin-wide clusters; 800–900 is the first sparse band (22 modules). 37 % sits in it: a builtin plugin module keeps ~12 points of headroom, and what crosses is a module joining kernel-level reach.
3. `notrecode/no-barrel` (error, `packages/*/src`, `plugins/*/src`): forwards values from ≥ 2 modules, or any value `export *`. oxlint's `oxc/no-barrel-file` only counts `export *` and misses the kernel's named re-exports (checked on oxlint 1.96.0: 0 findings on packages/kernel/src/index.ts at threshold 0). 133 offenders frozen with reasons in `tooling/antislop/notrecode/no-barrel.allow.json`; `tooling/antislop/test/no-barrel.test.ts` fails on a stale entry (shrink-only).
4. `notrecode/no-kernel-root-import` (warn, capped 1,739) and one kernel subpath export per `src/*.ts` (28); the rule is deleted again in line 2 with the root.

## Line 2: kernel root deleted (owner, 2026-12-13)

1. Line 1 (`l-fanout-guard`) landed 17:04 as main `31407a3a5124` (G15 + no-barrel + subpath exports).
2. Line 2 tip `442303cf` (on main `d275938c634b`, not queued: lead pushes it): `tooling/codemods/kernel-subpaths.ts --write` rewrote every root import (1,820 files + 23 relative `src/index.ts` imports + 3 `.tmpl` fixtures), plugin-host registry per subpath (28), lent table `@notrecode/kernel/operation`, packages/kernel/src/index.ts and `"."` export deleted, `./package.json` exported for the scaffold linker, `no-kernel-root-import` deleted (dead once the root is gone).
3. Kernel fan-in after the deletion (static, 2,313 unit files): `kernel-service.ts` 1,672, `invocation.ts` 1,622, `errors.ts`/`hints.ts` 1,614, `contribution.ts` 1,487, `codecs.ts` 1,450, `plugin.ts` 1,340, `hash.ts` 1,290, `kernel.ts` 1,147, `id-prefix.ts` 1,028, `notices.ts` 683 (was 1,841–1,843 for all). Mean closure 512.7 → 504.2.
4. Next split: `packages/runtime-contracts/src/ui.ts` (1,311 × 77 edits, 199 direct importers) and `plugins/threads/src/contracts.ts` (frozen barrel, 1,223 × 42). packages/agent-runtime-contracts/src/contracts.ts (638, 51 edits) belongs to another chunk.

## Top 30 by static fan-in (before the root deletion)

All 30 are the kernel block (the root barrel's signature): 1,841–1,843 of 2,313. Kinds: `entry` = a package `exports` target, `barrel` = frozen no-barrel offender, `behind-barrel` = one importer (the barrel), `internal` = other.

| #   | module                                   | fan-in | kind          | direct importers | edits 30 d |
| --- | ---------------------------------------- | ------ | ------------- | ---------------- | ---------- |
| 1   | `tooling/vitest/reset-url.ts`            | 2313   | internal      | 0                | 1          |
| 2   | `packages/kernel/src/hash.ts`            | 1843   | entry         | 22               | 1          |
| 3   | `packages/kernel/src/codecs.ts`          | 1842   | entry         | 3                | 1          |
| 4   | `packages/kernel/src/id-prefix.ts`       | 1842   | entry         | 2                | 3          |
| 5   | `packages/kernel/src/operation.ts`       | 1842   | entry         | 3                | 12         |
| 6   | `packages/kernel/src/plan-cache.ts`      | 1842   | entry         | 3                | 3          |
| 7   | `packages/kernel/src/approval-claim.ts`  | 1841   | entry         | 2                | 2          |
| 8   | `packages/kernel/src/approval.ts`        | 1841   | entry         | 3                | 4          |
| 9   | `packages/kernel/src/arrangement.ts`     | 1841   | entry         | 2                | 2          |
| 10  | `packages/kernel/src/boot-trace.ts`      | 1841   | entry         | 2                | 6          |
| 11  | `packages/kernel/src/boundary.ts`        | 1841   | behind-barrel | 1                | 4          |
| 12  | `packages/kernel/src/contribution.ts`    | 1841   | entry         | 3                | 3          |
| 13  | `packages/kernel/src/delegation.ts`      | 1841   | entry         | 1                | 1          |
| 14  | `packages/kernel/src/erase.ts`           | 1841   | internal      | 5                | 2          |
| 15  | `packages/kernel/src/errors.ts`          | 1841   | entry         | 4                | 8          |
| 16  | `packages/kernel/src/explain.ts`         | 1841   | entry         | 3                | 6          |
| 17  | `packages/kernel/src/hints.ts`           | 1841   | entry         | 5                | 1          |
| 18  | `packages/kernel/src/idempotency-key.ts` | 1841   | entry         | 1                | 1          |
| 19  | `packages/kernel/src/idempotency.ts`     | 1841   | behind-barrel | 1                | 1          |
| 20  | packages/kernel/src/index.ts             | 1841   | barrel        | 1684             | 25         |
| 21  | `packages/kernel/src/invocation.ts`      | 1841   | entry         | 3                | 11         |
| 22  | `packages/kernel/src/kernel-service.ts`  | 1841   | entry         | 2                | 15         |
| 23  | `packages/kernel/src/kernel.ts`          | 1841   | entry         | 1                | 31         |
| 24  | `packages/kernel/src/notices.ts`         | 1841   | entry         | 1                | 3          |
| 25  | `packages/kernel/src/operation-kind.ts`  | 1841   | entry         | 3                | 1          |
| 26  | `packages/kernel/src/pin.ts`             | 1841   | entry         | 2                | 2          |
| 27  | `packages/kernel/src/plan.ts`            | 1841   | entry         | 1                | 11         |
| 28  | `packages/kernel/src/plugin.ts`          | 1841   | entry         | 1                | 4          |
| 29  | `packages/kernel/src/vocabulary.ts`      | 1841   | entry         | 4                | 3          |
| 30  | `packages/kernel/src/when-loaded.ts`     | 1841   | entry         | 1                | 1          |

## Top 30 outside the kernel (before the root deletion)

| #   | module                                                | fan-in | kind          | direct importers | edits 30 d |
| --- | ----------------------------------------------------- | ------ | ------------- | ---------------- | ---------- |
| 1   | `packages/runtime-contracts/src/text.ts`              | 1476   | entry         | 142              | 18         |
| 2   | `packages/runtime-contracts/src/settings-category.ts` | 1344   | entry         | 10               | 1          |
| 3   | `packages/runtime-contracts/src/status-items.ts`      | 1315   | entry         | 9                | 2          |
| 4   | `packages/runtime-contracts/src/approval-buttons.ts`  | 1313   | entry         | 5                | 3          |
| 5   | `packages/runtime-contracts/src/context-cards.ts`     | 1313   | entry         | 9                | 23         |
| 6   | `packages/runtime-contracts/src/setting-controls.ts`  | 1311   | entry         | 2                | 2          |
| 7   | `packages/runtime-contracts/src/ui.ts`                | 1311   | entry         | 199              | 77         |
| 8   | `packages/storage/src/index.ts`                       | 1241   | entry         | 119              | 4          |
| 9   | `plugins/threads/src/contracts.ts`                    | 1223   | barrel        | 535              | 42         |
| 10  | `plugins/threads/src/interrupts.ts`                   | 1223   | behind-barrel | 1                | 3          |
| 11  | `plugins/threads/src/model-changes.ts`                | 1223   | internal      | 3                | 4          |
| 12  | `plugins/threads/src/quotes.ts`                       | 1223   | internal      | 2                | 3          |
| 13  | `plugins/threads/src/remote-stalls.ts`                | 1223   | behind-barrel | 1                | 2          |
| 14  | `plugins/threads/src/titles.ts`                       | 1223   | behind-barrel | 1                | 2          |
| 15  | `plugins/threads/src/tool-content-redaction.ts`       | 1223   | behind-barrel | 1                | 2          |
| 16  | `packages/runtime-contracts/src/settings.ts`          | 1215   | entry         | 34               | 23         |
| 17  | `packages/runtime-contracts/src/wall-clock.ts`        | 1204   | entry         | 100              | 1          |
| 18  | `plugins/runs/src/approval.ts`                        | 1131   | internal      | 7                | 2          |
| 19  | `plugins/runs/src/contracts.ts`                       | 1131   | entry         | 148              | 57         |
| 20  | `plugins/runs/src/run-schemas.ts`                     | 1131   | internal      | 5                | 10         |
| 21  | `packages/runtime-contracts/src/render.ts`            | 1118   | entry         | 29               | 10         |
| 22  | packages/runtime-contracts/src/cli-naming.ts          | 1090   | entry         | 2                | 7          |
| 23  | `plugins/mcp/src/contracts.ts`                        | 1090   | entry         | 215              | 26         |
| 24  | `packages/runtime-contracts/src/notifications.ts`     | 1070   | entry         | 65               | 14         |
| 25  | `packages/transport/src/sha256.ts`                    | 1067   | entry         | 5                | 5          |
| 26  | `packages/transport/src/contract-documents.ts`        | 1062   | behind-barrel | 1                | 1          |
| 27  | `packages/transport/src/contracts.ts`                 | 1062   | entry         | 5                | 7          |
| 28  | `packages/design/src/tokens.ts`                       | 1058   | entry         | 9                | 13         |
| 29  | `packages/transport/src/protocol.ts`                  | 1058   | internal      | 17               | 15         |
| 30  | `packages/transport/src/errors.ts`                    | 1056   | internal      | 6                | 7          |

## Split candidates: edit frequency × fan-in

Score = fan-in × edits in 30 days (unit-test reloads caused by editing it, as an upper bound).

| #   | module                                              | fan-in | edits 30 d | score  | kind          |
| --- | --------------------------------------------------- | ------ | ---------- | ------ | ------------- |
| 1   | `packages/runtime-contracts/src/exposure-groups.ts` | 583    | 207        | 120681 | internal      |
| 2   | `packages/runtime-contracts/src/ui.ts`              | 1311   | 77         | 100947 | entry         |
| 3   | `plugins/runs/src/runs-plugin.ts`                   | 940    | 82         | 77080  | behind-barrel |
| 4   | plugins/mcp/src/harness-exposures.ts                | 600    | 121        | 72600  | internal      |
| 5   | `apps/cli/src/exposed/builtin-operations.gen.ts`    | 197    | 347        | 68359  | internal      |
| 6   | `plugins/runs/src/contracts.ts`                     | 1131   | 57         | 64467  | entry         |
| 7   | `packages/runtime/src/builtins.ts`                  | 580    | 111        | 64380  | internal      |
| 8   | `packages/kernel/src/kernel.ts`                     | 1841   | 31         | 57071  | entry         |
| 9   | `plugins/threads/src/contracts.ts`                  | 1223   | 42         | 51366  | barrel        |
| 10  | packages/kernel/src/index.ts                        | 1841   | 25         | 46025  | barrel        |
| 11  | `plugins/agent-loop/src/plugin.ts`                  | 591    | 68         | 40188  | behind-barrel |
| 12  | `packages/runtime/src/profiles.ts`                  | 573    | 69         | 39537  | behind-barrel |
| 13  | `plugins/models/src/contracts.ts`                   | 944    | 37         | 34928  | entry         |
| 14  | `plugins/agent-loop/src/contracts.ts`               | 827    | 42         | 34734  | entry         |
| 15  | `plugins/runs/src/journal.ts`                       | 940    | 36         | 33840  | internal      |

Reading: `packages/runtime-contracts/src/exposure-groups.ts` (207 edits) and plugins/mcp/src/harness-exposures.ts (121) are generated-table hot spots (G8 already freezes their op-id literals); `packages/runtime-contracts/src/ui.ts` (1,311 × 77) is the best manual split: 199 direct importers, one file. `plugins/threads/src/contracts.ts` is a frozen barrel (1,223 × 42).

## Recorded map (advisory only)

The m1-perso recorded map (2,281 files) gave 1,779–1,781 for the kernel block; the static graph gives 1,841–1,843: static is the conservative upper bound (counts never-run lazy imports and files the record missed). Per Opus/Astra, the record stays a selector and an advisory comparison; nothing gates on it. `.d.ts`-surface pruning not implemented (brief).
