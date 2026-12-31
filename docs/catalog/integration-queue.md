---
readme: plugins/integration-queue/README.md
---

A queue that lands thread workspaces one at a time per target, on by default: each entry rebases the thread onto the current base, runs the project's checks on the rebased tree, then lands it — or is left not landed and posts what to do next into the thread. A Land arrives through `landing.enqueue`, which this plugin implements, so an installation without it could not land anything; `notre plugins disable integration-queue` disables it. Without the queue's path, `workspaces.integrate` rebases and moves the base in one call, so two threads landing at once race and nothing checks the result.

## Use cases

1. **Land two threads without a race**: enqueue both; the second rebases onto the first's landing and its checks see the first's files.
2. **Catch a break before the base moves**: a failing declared check refuses the landing and leaves the base untouched, with the receipt id in the recovery message.
3. **A conflict is not a dead end**: a conflicted rebase leaves the entry not landed and the thread gets the resolve, snapshot, re-enqueue steps; the other entries keep landing.
4. **Wake the thread to fix it**: an entry that is not landed also publishes `integration.parked` on `events.watch` (source `plugin:integration-queue`), so one trigger — `source: { type: 'event', config: { sources: ['plugin:integration-queue'], types: ['integration.parked'] } }`, `where: [{ path: 'data.data.status', in: ['refused', 'conflicted'] }]`, a `Wake` action on `{{event.data.data.threadId}}` — posts the entry id, the status and the first line of the note into the thread and runs its agent to fix it, snapshot and enqueue again. `maxAttempts` and the trigger's 30-per-hour rate limit bound the loop, and the recipe is not created for you: a wake spends model tokens. See the recipe in the plugin README.

## Key settings

1. `integration-queue.requireChecks`: `true` refuses to land a project that declares no checks; the default `false` lands it with a note.
2. `integration-queue.checks`: the check ids run before landing; default every check the project declares.
3. `integration-queue.paused`: holds the queue, so entries stay `queued` and nothing is claimed.
