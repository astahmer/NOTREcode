# Hand a completion back to a person

A finished agent run is a **hand-back**, not a landing. This page is the opt-in recipe that makes one bounded fleet batch
say so: one `run` trigger, watching the exact run ids of that batch, whose whole action is `notifications.send` to the
owner. It never enqueues, never wakes an agent and never touches a branch. A person reads the review, then asks for the
landing themselves.

`plugins/triggers/test/fleet-completion.system.test.ts` is this page run for real: a served runtime on a scratch trigger
store, the two lanes below, a failed run, a completed run of another thread, and a restart of the runtime.

## What a completion means

Two lanes finish a batch, and neither one asks for a landing:

| Lane                             | The run ends as | The notification says                         |
| -------------------------------- | --------------- | --------------------------------------------- |
| the work needs a person's review | `waiting`       | a candidate is not landed, waiting for review |
| the work needs no review         | `completed`     | a candidate is ready; read it and decide      |

A **failed** run is out of scope on purpose. A failure is a person's to read in the thread, and a notification on it
would turn "the build broke" into "the fleet wants this landed". Leave `failed` out of `states` and a broken run
asks for nothing.

## Set it up

Configuration is the owner's: creating the trigger records who made it, and `notifications.send` records the row in the
owner's own inbox. Pick the run ids with `notre runs list` (a batch has one run per order), then create the pilot:

```sh
notre triggers create \
  --name 'candidate ready to review' \
  --source.type run \
  --source.config '{"runIds":["run-review"],"states":["waiting","completed"]}' \
  --where '[{"path":"data.threadId","in":["thread-123"]}]' \
  --action '{"_tag":"Invoke","operation":"notifications.send","input":{
    "participant":{"id":"owner","kind":"human","installation":null},
    "title":"Candidate ready to review: {{event.data.kind}}",
    "body":"Run {{event.data.runId}} in thread {{event.data.threadId}} reached {{event.data.state}}. Read the review; landing is a separate call.",
    "thread":"{{event.data.threadId}}",
    "source":{"kind":"run","id":"{{event.data.runId}}"}}}'
```

Four settings carry the whole guarantee:

1. **`runIds`** — the allowlist. The source watches those runs and no others, so a run of a second thread that finishes
   while the pilot is up asks for nothing. Never scope by a title, a branch prefix or a `gm*` pattern.
2. **`states: ["waiting", "completed"]`** — the two lanes above. The default list is the terminal states, which includes
   `failed`: say it explicitly.
3. **`where` on `data.threadId`** — the second fence. The event's own thread must be one the batch listed, so a run id
   reused on another thread still asks for nothing.
4. **the action is one `notifications.send`** — no `StartRun`, no `Invoke` of `integrations.enqueue`, no `Steps`. The
   notification is the entire outcome.

`triggers.create` checks every `{{event.…}}` path against the payload the `run` source declares (`event.data.runId`,
`kind`, `threadId`, `state`, `reason`, `output`), so a misspelled path is refused with the paths that exist instead of
rendering empty. Keep model output out of the templates: the fields above are the run's own record, never text an agent
wrote.

## What the owner sees

One row per landing in the owner's inbox, correlated to what it is about: `thread` is the run's thread, so the thread's
unread badge counts it, and `source` is `{ kind: "run", id: <runId> }`, so the row always names the run that finished.
The row's kind is `notification`, not a permission request: it is a cue to read the review, and `needsYou` stays false.
Read it with `notre inbox list`, or click it in the web inbox.

Delivery beyond the inbox (desktop, web push, the terminal) is whatever the owner configured for notifications: it is best
effort and never changes whether the row was recorded.

Nothing else happens when it runs. No entry appears in `notre integrations list` for the batch's threads, the thread gets no
message, and no run starts. That is the difference between a hand-back and a landing, and it is what the system test pins:
wide the `states` list to include failures, or drop `runIds` and the `where` fence together, and it goes red.

## Read, then land separately

Landing is the owner's own call, made after reading the candidate:

```sh
notre integrations list                       # whatever the pilot's batch queued: nothing, by design
notre integrations enqueue --thread <thread>  # the owner's separate decision, per candidate worth landing
```

`notre integrations enqueue` needs the `integration-queue` plugin enabled (`notre plugins enable integration-queue`); the
notification recipe does not, because it only invokes `notifications.send`.

## Duplicates and restarts

Each completion's dedup key is the run's own `run:<runId>:<state>` (the `dedupKey` of each row from
`notre triggers history <id> --json`): a delivery the trigger already acted on is recorded as `deduped` rather than notified
twice. A restart of `notre serve` re-reads the trigger
store on the same database, so a run that already reached `waiting` or `completed` does not run again — the notification
stays one row, the trigger run stays one history entry, and the batch is not re-announced after every deploy or crash.

## Disable it

The pilot is one trigger, so it stops the way any trigger does:

```sh
notre triggers disable <id>                    # stop firing, keep the record
notre triggers remove <id> --yes               # delete it; its history stays (notre triggers history <id>)
```
