# @notrecode/reviews

Review gates and approval envelopes. A run that is configured to be reviewed ends in **review** instead of `completed`: it shows what changed (the thread workspace diff, the files touched, the commands and tests it ran, the agent's summary) and waits for a human, or a reviewer agent, to **accept** (the run completes, optionally integrating the workspace), **request changes** (the text and the line comments go to the agent and its turn continues) or **reject** (the turn ends, nothing is integrated). Separately, an **approval envelope** lets a human approve a scope once for a thread or a run; calls inside it that would ask are admitted, calls outside still ask.

Provenance ([plans/15-inspiration.md](../../plans/15-inspiration.md)): Paperclip PC2 (review stages enforced at completion), Symphony SY3 (autonomous work lands in review, never silently done), Vibe Kanban VK2 (diff-line comments ride the next message), peons PE2 (`verifyQuotes`: every quote of a review verdict is an exact substring of the cited file), Mischief MI1 (one approval envelope per run). Gap rows G10, G11 ([plans/14-gap-audit.md](../../plans/14-gap-audit.md)). Built, not ported: none of those projects' code fits notrecode's operation model.

## What it provides

| Export                                            | What                                                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviewsPlugin(options?)`                         | The gate (`reviews@0.1.0`): `reviews.*`, a `prepare`/`finalize` pair on `messages.send` for line comments, and the review card message.           |
| `envelopesPlugin`                                 | Approval envelopes (`envelopes@0.1.0`): `envelopes.*`. Its plugin id is in the runtime's `approvalIssuers`, so its setup holds the kernel issuer. |
| `ReviewsSettings` (`@notrecode/reviews/settings`) | The config Schema; the runtime built-in `reviews` decodes it from `plugins.builtin.reviews.config`.                                               |
| `parseGitPatch`, `anchorExists`                   | `--git` patch → files, hunks, numbered lines; whether a `file:line` is a line the diff shows.                                                     |
| `EnvelopeScopes`                                  | Scope matching: operation patterns (`fs.*`, `!fs.applyPatch`), path globs (`src/**`) and command globs (`pnpm test*`) over a call's input.        |
| contracts (`@notrecode/reviews/contracts`)        | Every operation, `Review`, `ReviewComment`, `ChangeSet`, `Envelope`, errors (each with a `hint`).                                                 |

### Operations

| Id                                 | Kind     | Exposed | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviews.list`                     | query    | yes     | Reviews newest first; `status`, `threadId`, `runId`, `project` filters. Each row carries the project, added/removed lines and test commands the review opened with (null on older reviews), plus `decidedAt` and `decidedBy`.                                                                                                                                                                                                                                                                       |
| `reviews.waiting`                  | query    | yes     | The thread's newest review waiting for a decision (`{ review }`, `null` when none): the query of the Review context card (`src/ui-metadata.ts`), whose actions are `page.reviews.{accept,changes,reject}`. The web column and the TUI's thread card (ctrl+1..3) draw it.                                                                                                                                                                                                                            |
| `reviews.get`                      | query    | yes     | One review: changes (files, hunks), commands, summary, comments, verdict, decision, integration.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `reviews.accept`                   | mutation | yes     | Human only. The held run completes; `integrate: true` (or `integrateOnAccept`) queues the landing first (`landing.enqueue`) and records the queued entry; `notre serve` lands it.                                                                                                                                                                                                                                                                                                                   |
| `reviews.requestChanges`           | mutation | yes     | Human only. Posts `text` plus the undelivered comments to the thread as the caller; the held turn continues and stops in a new review (round + 1).                                                                                                                                                                                                                                                                                                                                                  |
| `reviews.reject`                   | mutation | yes     | Human only. The held turn ends with stop reason `rejected`.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `reviews.comment`                  | mutation | yes     | Human only. A comment on `file:line` (`side: "old"` for a deleted line); refused unless the line is in the diff (or, without hunks, the file was touched).                                                                                                                                                                                                                                                                                                                                          |
| `reviews.submit`                   | mutation | yes     | The assigned reviewer agent only, from its review thread: decision, summary, comments with `quote`s. A quote not found in the file refuses the whole verdict.                                                                                                                                                                                                                                                                                                                                       |
| `reviews.threadDiff`               | query    | yes     | All of a thread's changes against the base its workspace branched from: every file with its hunks, added/removed lines, renames and binary markers, the totals (`stats`), the member repositories and a `note` when the thread has no workspace. `notre threads changes <thread>` (`notre review diff`).                                                                                                                                                                                            |
| `reviews.markViewed`               | mutation | yes     | Marks files of a thread's changes viewed (or not) at the version `reviews.threadDiff` showed: each file carries a `hunkHash` of its change and `viewed`. A file the agent changes again is a new hunkHash and reads as not viewed (GitHub's Viewed checkbox, dshfiles `diff-viewed`).                                                                                                                                                                                                               |
| `reviews.open`                     | mutation | no      | The seam a run body calls when its agent stops: resolves the mode and records the review. Internal (a body calls it; nobody else should).                                                                                                                                                                                                                                                                                                                                                           |
| `reviews.mode`                     | query    | no      | The mode a stopped run gets: the default impl applies the rules below; a plugin raises it for its own threads with a `finalize` (the backlog gates item runs this way).                                                                                                                                                                                                                                                                                                                             |
| `reviews.decision`                 | query    | no      | The stored status; the held body reads it after each wake. Internal.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `reviews.changes`                  | query    | no      | The changes of a run. Default impl (`strength: 'default'`): `workspaces.diff` of the thread's workspace — every member repository of a multi-repo project, its files prefixed with the repository name so line comments and quote checks still resolve — else the diff since the checkpoint recorded at this run's turn (`checkpoints.diff`, `source: 'checkpoint'`), else the files the run's tool calls wrote. Replace it for another VCS (the web dev app reviews its demo journal this way).    |
| `envelopes.create`                 | mutation | yes     | Human only. `{ threadId, runId?, scope: { operations, paths?, commands?, maxCalls?, budget? }, maxDuration? }` (default 1 hour, at most 24).                                                                                                                                                                                                                                                                                                                                                        |
| `envelopes.get` / `envelopes.list` | query    | yes     | One envelope with its uses / envelopes newest first (`active: true` drops expired and revoked).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `envelopes.revoke`                 | mutation | yes     | Human only. Later calls ask again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `envelopes.invoke`                 | mutation | no      | Internal: the agent loop offers a call that asked to it; inside an active envelope it runs the call as the caller under a grant minted by the kernel issuer. A call that sets up a command (`wake.me` on `poll`) is inside only when that command is.                                                                                                                                                                                                                                               |

Channels: every exposed operation is an agent tool and an MCP tool (`exposeTools`), a `notre review …` / `notre envelopes …` command, and part of the web client's `@default` exposure (the review card). "Human only" is an admit guard that denies `agent`, `automation`, `bot`, `webhook` and `worker` participants; MCP callers pass through the MCP server's own approval.

## Configuration

`plugins.builtin.reviews.config` (all optional, every gate off by default):

```json
{
  "mode": "off",
  "agents": { "coder": "human" },
  "projects": { "/Users/me/dev/app": "agent-then-human" },
  "triggers": { "*": "human", "trg_nightly": "agent" },
  "delegated": "human",
  "reviewer": "reviewer",
  "integrateOnAccept": false,
  "maxPatchBytes": 60000
}
```

Mode resolution, first match wins: the thread's own `reviews.mode` (`notre config set reviews.mode human --thread <id>`), the trigger that started the run (`trigger:<id>` participant, or `*`), `delegated` for runs another agent started, the agent, the project, then `mode`. Modes: `off`, `human`, `agent` (the reviewer agent decides), `agent-then-human` (a reviewer's accept or reject waits for a human; its request for changes goes straight back).

The reviewer agent is a normal `agents` entry of the agent loop with `reviews.submit` and `fs.read` in its `tools`. Its review runs in its own thread (never gated itself). Its prompt carries the project's `REVIEW.md` files, as Claude Code's `/code-review` follows them: the workspace root's, then one per folder above a changed file (old paths too), root first and the closest folder last, each cut at 8 000 characters. `reviews.get` lists them under `guidelines`, so a person deciding the review sees the same rules.

## Design decisions

1. **The gate is a seam, not a new run state.** The agent loop calls `reviews.open` (by id, only when registered) when its model stops with nothing pending; a gated turn parks with `awaitEvent('review:<id>')`, so the run is `waiting`, durable across restarts, and `runs.*` needs no new state. A review whose changes were read and hold no files is never opened: `reviews.open` answers `Off` and the run completes (a failed changes read still fails, never `Off`). Its decision is read from the store, never from the event: anyone may signal the event (a forged wake finds the review open and waits again). Before each wait and every 5 minutes the turn reads the stored decision, so a wake lost while the run was not parked yet costs a delay, not a stuck run.
2. **Announce after parking.** The review card, the inbox row and the reviewer agent's turn start only once `runs.watch` shows the run parked on the review event, so no decision can arrive before the run listens for it.
3. **Request changes is a message.** The text and the comments are posted to the thread as the person (or reviewer) who asked; the loop rebuilds its prompt from the thread, so the next model call answers them. Review comments not sent yet also ride any message a person posts to the thread (`messages.send` `prepare`), marked delivered in `finalize` once the message exists (VK2). A comment on the thread's change set outside a review (the Review panel's line input) is an annotation draft (`annotations.add` with `path`, `startLine`, `side`), the one system for line comments.
4. **Quote verification is exact.** A reviewer's comment must cite a substring of the file it names, read from the reviewed thread's workspace (`workspace.root`, refusing paths that leave it). One bad quote refuses the whole verdict with `QuoteNotFound` and nothing is recorded; the agent reads the error and retries (PE2).
5. **Envelopes mint grants only in their own plugin.** `envelopes` is in the runtime's `approvalIssuers`; the kernel ignores any grant its issuer did not mint, so a plugin that overrides `envelopes.invoke` or hand-builds a grant cannot run an asking call. An admitted call keeps its caller (the agent) as participant; the kernel decision log records `approvedBy: envelope:<id>` and the envelope lists every use. A use is recorded in the same transaction that checks expiry, revocation and `maxCalls`.
6. **Scope matching is conservative.** Paths are every top-level path-like field (`path`, `paths`, `cwd`, `file`, …, plus a Codex patch's file headers); an absolute path or one with `..` is outside. Commands are matched whole against `*` globs. `budget` is recorded for the record; enforcing spend is the budgets plugin's job.
7. **Integration happens before the decision is stored**, outside the store transaction (JJ can take seconds); a failed integration is reported in `integration.note` and the run still completes: the decision is the human's, the integration a follow-up they can retry with `notre landing enqueue --thread <thread>`. For a multi-repo project the same call lands every repository and `integration.repos` reports each one's outcome.

## Design: the Review panel

After GitHub's "Files changed", Graphite and Gerrit's keys: stacked files whose heads stick under a sticky one-line
summary bar (fold, status, `+n −n` with five squares, path; a rename reads `old → new`), a compacted name-only tree with
status letters that sticks too, VS Code's tints. Each open file's code is the shared CodeMirror renderer
(`@notrecode/web-plugin/code-view`, the code viewer's): it reads both sides of the file from `vcs.file` at the pinned
base and head (falling back to the text the hunks give), folds unchanged runs, colours off the page's thread, and
`n`/`N` walk its changes. `c` (or the file's Comment button) opens a line comment at the placed line. A comment keeps
its line's content hash; after a rewrite it re-anchors to the line with that content ("Pending · line 12 (was 9)")
or reads Outdated when the line is gone (GitHub's label). Viewed marks are keyed by `hunkHash`, a hash of the file's
hunks.
Viewed folds a file; `reviews.markViewedOnScroll` (off by default, GitHub marks only by the checkbox) marks a file
viewed once its end scrolls above the lane and keeps it open, so the lines being read never jump.

A changed PNG, JPEG, WebP or GIF is drawn before and after with the size of each, side by side from a 480 px pane and
stacked below it; an added one has only after, a deleted one only before. Both sides are `fs.readImage`: the workspace's
file, and with `revision` the file at the base commit of the changes (at its old path for a rename). A workspace of several
repositories names no single base, so its before side says so instead.

## Tests

`pnpm exec vitest run plugins/reviews`

In-process with a scripted provider on the local runtime profile, plus suites that spawn `jj` for the diff, the line
comments and integrate. Each claim was checked to fail with its code removed (gate seam, envelope seam, quote check,
the kernel's issuer check). Recorded proof: [artifacts/review.txt](artifacts/review.txt) and the review-card
pictures `artifacts/{desktop,phone}-review-0{1,2,3}-*.png`, which predate the card moving out of the shell; the
`reviews-card*` scenes refresh them.

## Open

1. `agent-then-human` with a reviewer that never submits leaves the review `reviewing`; a human can still decide it.
2. Announcing (card, inbox, reviewer start) is a fiber of the process that opened the review; if that process dies before the run parks, decide it with `notre review` (the review is listed) or resume the run.
3. The tool-calls fallback lists touched files without hunks; line comments then anchor to any line of a touched file.
4. Only the native agent loop calls the gate. A custom run kind can call `reviews.open` and wait the same way; external runtimes (Claude Code, Codex) do not yet.
5. The web card shows the thread's newest review and reloads when a review card message reaches the thread; a decision made elsewhere (`page.reviews.*`, the CLI) shows on the card at the next such message or reload.
