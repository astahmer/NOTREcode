# D2 — split the two hot plugin registries by domain

Owner: D2 (conflicts, the source half). Read `lead-tools/briefs/00-rules.md` first; it wins.
Workspace: your own `agent-web-ux-<name>`.

Why: of the 75 conflict rows since 12-11, 19 touch `plugins/*/src/plugin.ts` (14 rows are *only* that file). In 453
commits the repo wrote `plugins/agent-runtimes/src/plugin.ts` 10 times and `plugins/agent-loop/src/plugin.ts` 7, both
around 1 000 lines where every feature adds one more `contribute(...).impl(...)` in the same import tail. A file every
feature edits at the same place refuses at the same rate as `VISION.md`. Splitting it by domain is the composition fix:
a new contribution touches a new (or another domain's) file, and `plugin.ts` goes back to composition and wiring.

## Scope

Split each of the two files by **domain**, not one file per operation (Astra: don't manufacture a barrel per author;
grouping by domain keeps the file count small and the review readable):

- `plugins/agent-runtimes/src/plugin.ts` (1 098 lines) → `contributions/turns.ts`, `contributions/sessions.ts`,
  `contributions/approvals.ts`, `contributions/tools.ts`, `contributions/warm.ts`, … one file per coherent group of
  contributes already separated by comment blocks; each exports a `const <domain>Contributions = [...]` (or a function
  returning them, when the group needs `options`/`extra`).
- `plugins/agent-loop/src/plugin.ts` (977 lines) → same shape (`contributions/turns.ts`, `contributions/tools.ts`,
  `contributions/settings.ts`, …).
- `plugin.ts` keeps `definePlugin`, the option decoding, capability/health wiring, and **discovers the domain modules by
  scanning `contributions/` at runtime** (sorted by file name; no generated barrel — a barrel is one more derived file
  every contribution touches, Opus's call). Where explicit order matters, an exported `order` number per module decides
  it, and a test proves the composed order equals today's. Order is preserved exactly.

No behavior change, no renamed public export, no moved test, no changed registration order.

## Validators (the half that makes a clean merge safe)

- A test that the composed contribution list is **identical before and after** (snapshot the operation ids, phases,
  bands and `before`/`after` order the plugin registers, using the kernel registry, not a source scan).
- `node tooling/plugin-contracts` / `plugin-surfaces` / `plugin-islands` generated outputs must be unchanged
  (`regen --check`), so a duplicate operation id or a lost surface shows up immediately.
- `node --run lint:unused` must pass: the split must not add unused exports (each domain list is imported by `plugin.ts`)
  and must not exceed a knip cap. Never raise a cap; if one is exceeded, the split is wrong (an export nobody imports).

## Files

Create: `plugins/agent-runtimes/src/contributions/*.ts`, `plugins/agent-loop/src/contributions/*.ts`.
Edit: the two `plugin.ts` files only.
Do not touch: other plugins, `VISION.md`/`vision/**`, `plans/**`, `tooling/land-line/**`, lander scripts,
`~/.notrecode`, the landers. Do not rename an export another file imports.

## Done check

1. The "same registration" snapshot test passes on the split tree and its expected value was captured on `main@origin`
   **before** the split (failing-first: the test must fail if the split drops one contribution — prove it by deleting
   one line locally and seeing it fail, then restore).
2. `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> pnpm exec vitest run plugins/agent-runtimes plugins/agent-loop`
3. `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> pnpm exec vitest run plugins/integration-queue apps/cli/test/core-commands.test.ts`
   (the consumers of the registered operations).
4. `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> node --run typecheck`
5. `node --run lint:unused` and `node --run lint` (the unused-code gate and duplicate-name guards are the validators
   here), `node --run fmt:check -- plugins/agent-runtimes plugins/agent-loop`.
6. `node tooling/composition/guards.ts` → 0 grown, 0 stale.
7. `node --run docs:check` → 0.
8. Size evidence for the report: `wc -l` per new file and the two `plugin.ts` before/after (the point is that no file is
   the single place every feature must edit; say the largest remaining one and why).

Queue only after a green `bash precheck.sh <bookmark>...`; the lead queues.

## Report

`Verified: …`; `Unverified: …`. Numbers: files, lines before/after, registration count before/after (must be equal),
largest remaining file. Do not claim a conflict-rate change; the cohort measures it.
