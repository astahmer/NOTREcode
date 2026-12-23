# catch-up

Open a thread where you stopped reading, not at its end, and see in one row of Status what happened since. Borrowed from
Discord's new-messages line, Zulip's landing on the first unread message, and Slack Catch
Up's one-line summary.

On by default: it spends no tokens or money. Turn it off with `notre plugins disable catch-up` (or Settings → Plugins);
the thread still opens on its "Since you left" line, without the row.

## What it adds

1. `catchUp.recap { threadId, after? }` (query; agent tool, MCP tool, `notre catch-up recap <thread>`, palette): turns,
   tool calls, edited files, how the newest turn ended (`done`, `failed`, `needs-you`, `running`) and the first line of
   the last answer, after the caller's place (`threads.seen`) or `after`. Counted from the messages, no model; past
   10 000 new messages the counts are a floor (`complete: false`, shown `N+`) and the status and answer stay the newest.
2. A row of Status (`thread.composer.dock`, `folds`, `@notrecode/catch-up/ui/bar`): when a thread opens on its "Since you
   left" line (the thread view lands there itself, plugin or not), the row holds the recap, and **Show** (J) goes back to
   the line and closes Status. Nothing lies over the messages (plans/work/web-thread-ux.md RM-10). It reads the recap
   again when new messages arrive while the window is visible and focused, and keeps what it drew while the server is away.

3. `catchUp.installation { full?, threadId? }` (query; agent tool, MCP tool, `notre catch-up installation`): the regular
   check of an installation in one call. It says what changed since the caller last asked: the landing queue and its last
   landings, main (red, green or not fully checked), each machine's load and free disk, account quota, the thread's live
   subagents, and the owner's asks nobody started or that wait for a decision. Levels decide a change, not raw numbers
   (load `fine`/`busy`/`overloaded`, free disk under 50 GB `low`, quota under 20% `low`). A source that fails or takes over
   1.5 s is listed as unknown, and the check does not wait for it to stop. This machine is read through `host.status`, which
   lists no process, and the asks through one read, so the check stays usable on a busy machine. The last check is kept in memory: after a restart the first one lists everything.

## How it plugs in

The reader's place is the threads plugin's (`threads.seen` / `threads.see`); the "Since you left" line is the timeline's
own, carries the place it marks (`data-seq`), and the thread view opens on it (`apps/web/test/since-line.system.test.ts`). A page
that keeps the thread in view never draws it: the place follows what the page shows through a cut `threads.see` (a
restart, a handoff), and only an absence of two minutes or more that no other tab or device read through gets the line
(`plugins/threads/test/since-you-left-present.system.test.ts`). This plugin adds no table. Each panel's island watches only its own
pane; the dock keeps one tab per thread (`instanceKey: 'threadId'`), so two panels never show the same thread.

Proof: `test/fold.test.ts` (the recap fold), `test/installation.test.ts` (the regular check: unchanged, changed, a source down), `test/installation-cli.test.ts` (its command, recorded in `artifacts/installation.txt`), `test/recap.test.ts` (520 new messages, archived, purged, forked),
`test/bar.effect.test.ts` (reconnect, Show, floors), `test/catch-up.system.test.ts` (three unseen turns, landing,
the row in Status, Show, J; nothing new, a reply read live, replies missed while hidden, 50 turns away, a phone with a long answer; the
turn rail's card over Status; the line with this plugin off); screenshots in `apps/web/artifacts/poc-2026-12-05/catch-up/`.
Landing on the "Since you left" line is the thread view's own behaviour for every reader; this plugin adds the recap
row and Show (J). Open: J as a typed panel command.
