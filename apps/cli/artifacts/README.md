# Recorded CLI output (golden rule 9)

Every user-visible feature ships with proof. For the CLI that proof is a plain-text transcript in this directory: the
command a person types, and exactly what `notre` printed beneath it. The transcripts are the evidence the plans, READMEs
and the feature map
([`.agents/skills/verify-notrecode/references/feature-map.md`](../../../.agents/skills/verify-notrecode/references/feature-map.md))
link to.

## Format

One file per feature or case: `<feature>.txt` or `<feature>-<case>.txt`. Inside, one or more recordings separated by a
blank line:

```text
$ notre threads digest <thread>
# Write notes.md

`<thread>` · project <project> · created <time> · updated <time>
…

$ notre runs storage --json
{
  "runs": 1,
  "settled": 1,
  …
}
```

1. The `$ ` line is the command, with a `#` comment when the scenario needs one. Flags and pipelines you actually ran
   stay in the line (`… | jq -c '…'`, `… | head -4`), so a reader can reproduce it.
2. The output follows verbatim. A failure keeps the `error:` and `hint:` lines the binary renders; exit codes are not
   written unless the scenario is about them.
3. Long enumerations may be cut with a line of `…` or by recording a `| head -n` pipeline; never edit the lines you do
   keep.
4. A trailing `#` paragraph may explain a known gap or what the recording proves. It is not output.

## Placeholders

Ids, paths and times change every run, so they become placeholders before the file is written
([`test/scrub.ts`](../test/scrub.ts) applies them, after the scenario's own replacements):

`<scratch>` (a scratch `NOTRECODE_HOME` or project), `<repo>`, `<project>`, `<thread>`, `<run>`, `<entry>` (an
integration queue entry), `<share>`, `<message>`, `<change>`, `<time>` (an ISO timestamp), `<ms>` (an epoch-millisecond
count or a measured age), `<port>`, `<home>`, `<root>`, `<hash>`.

A value the scenario cannot know — a UUID, a `trg_…` / `ckp_…` id, a note hash — becomes a numbered placeholder
`<id-1>`, `<trg-1>`, `<note-1>`: numbered by first appearance, so the same id mentioned twice keeps one placeholder and
two recordings of one session differ only when the session did. A temp root becomes `<tmp>`. When a scrubbed token was
the width of a table's column, the column padding is recomputed, so a narrower placeholder never shifts the next column.

Never a real account, token, cookie or secret value: a reference stays `secret:ALIAS`, and where the scenario needs a
value to exist it is written `<not-a-real-key>`. Nothing here may leak a credential.

## Scratch homes, always

Every recording runs on a fresh scratch `NOTRECODE_HOME` (and `NOTRECODE_PROJECT`), never `~/.notrecode`: `notre` boots, applies
its migrations and may write runs, threads and settings. Tests get theirs from `scratch` in
[`test/harness.ts`](../test/harness.ts); a by-hand recording uses `mktemp -d`.

## How a transcript is written and kept true

There are two producers, and both only write when `NOTRECODE_SCREENSHOTS=1`; a normal `pnpm test` run compares, never
rewrites, so drift goes red.

1. **Recorded by a test** with `recordOutput` from [`test/harness.ts`](../test/harness.ts). The test drives the real CLI
   in-process and hands the transcript to `recordOutput`, which applies the replacements above. Most files here
   (`threads-*`, `sessions-*`, `lkg.txt`, `page-cli.txt`, `tool-context-*`, `render-parity/`) come from their own test.
2. **Hand-recorded, compared by a test.** The models evidence, `presence-session`, `runs-storage` and the `notre page`
   refusal were recorded by hand on a scratch home and are now regenerated and compared line for line by
   [`test/artifacts.test.ts`](../test/artifacts.test.ts). A new hand-recorded file belongs in that test, or it will age
   silently.

Refresh one family:

```sh
NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/cli/test/artifacts.test.ts
NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/cli/test/tool-context.system.test.ts
NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/cli/test/page-cli.system.test.ts
NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run plugins/config/test/config-cli.test.ts
```

`render-parity/` is separate: its files are baselines recorded from commands before they became generated commands,
written with `NOTRECODE_RENDER_BASELINE=1` and compared by `test/render-parity.test.ts`. Refresh them only when the
plugin set or a renderer legitimately changed.

## What is legitimately hand-recorded

Only output that needs something the test harness cannot own yet: a real browser session, a real gateway, a device, or a
recording made before the test existed. Those files must be wired into `test/artifacts.test.ts` (or their own test) as
soon as the scenario is testable; until then a refresh is manual and a reviewer must check it against the running
product.

## Drift

Counts and token estimates in `tools-surface.txt` and `tool-context-*.txt` move whenever a plugin exposes a tool, and
the run pin in `render-parity/runs-show*.txt` names every loaded plugin. Expect those to need a refresh when a wave of
plugins lands; the transcript tests above make that visible instead of silent.
