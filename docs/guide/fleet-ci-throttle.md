# Run the CircleCI throttle on the coordinator

`main` is tested by one CircleCI pipeline at a time, started on purpose rather than by a push. Until this page's change a
cron `node tooling/ci-circleci/throttle.ts --once` did it from a shell; the coordinator now owns the same decision as a
typed operation, `ciThrottle.tick`, on a durable timer. The policy is unchanged:
[tooling/ci-circleci/throttle.ts](../../tooling/ci-circleci/throttle.ts) still holds the lock, the in-flight marker, the
credits read and the UTC budget ledger, and the tick runs exactly that file, so `--once` and the timer can never
disagree about what was spent.

| Piece                   | What it does                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ciThrottle.tick`       | One decision: hold the state lock, read this period's credits, start at most one pipeline, answer the receipt or a hold.      |
| the timer trigger       | The durable clock: one `timer` source firing every 15 minutes, whose whole action is `Invoke ciThrottle.tick`.                |
| the state file          | The ledger: `~/.cache/notrecode/ci-throttle.json` unless you point `stateFile` elsewhere. It is the same file `--once` wrote. |
| `secret:CIRCLECI_TOKEN` | The credential, resolved host-side at each tick from the runner's environment, the home's secrets directory or a backend.     |
| the policy              | At most one dispatch an hour, a 15-minute debounce on a young `main`, and the day's run count against the month's credits.    |

The tick refuses a caller that is not the owner, before the credential is resolved or the network is touched: an agent, a
guest, a paired device and a peer are turned away with the command the owner runs instead. A timer is checked against the
trigger store — created by a human, enabled, a `timer` at the configured cadence, invoking `ciThrottle.tick` with no
input — so a second timer, a five-minute one, or one whose action was edited is held rather than obeyed.

## 1. Store the token

```sh
notre secrets set CIRCLECI_TOKEN
```

The tick asks for `secret:CIRCLECI_TOKEN`, so the value never appears in configuration, in the trigger's input or in a
command line. A tick without it holds:

    held: secret:CIRCLECI_TOKEN is not set, so this tick cannot read the period's credits or start a pipeline
    next: Run `notre secrets set CIRCLECI_TOKEN` (or export the variable the alias maps to); the next timer tick picks it up.

## 2. Load the plugin for this project

The plugin lives in this checkout, so the project's own plugin directory is where it loads from, in-process, with the
config below. With the project's `.notrecode/` trusted (`notre trust`), add `.notrecode/plugins/ci-throttle.plugin.ts`:

```ts
import { ciThrottlePlugin } from '../../tooling/ci-circleci/notre-throttle.ts'

// Every value here is installation config, read once per generation: no operation input can point the tick at another
// repository, another CircleCI project or another endpoint.
export default ciThrottlePlugin({
  repo: process.cwd(),
  stateFile: `${process.env.HOME}/.cache/notrecode/ci-throttle.json`,
  apiBase: 'https://circleci.com',
})
```

`notre plugins list` shows `ci-throttle` once it is loaded, and `notre ci-throttle tick --yes` is the owner's manual spelling
of the same call (the CLI asks before it spends). Unset fields take the defaults in
[tooling/ci-circleci/notre-throttle.ts](../../tooling/ci-circleci/notre-throttle.ts); set `apiBase` only to point a rehearsal
at a loopback server, never in production.

## 3. Transfer the state before flipping the timer

The ledger is what keeps a flip from spending twice. Do it in this order, and never run both schedulers against the live
project:

1. **Stop the shell loop first.** Remove the cron entry, launchd job or `auto-import.sh` line that runs
   `throttle.ts --once` — whichever ran it — so only one scheduler exists at any moment.
2. **Keep the same state file.** The tick defaults to `~/.cache/notrecode/ci-throttle.json`, the file `--once` wrote; if
   you point `stateFile` somewhere else, copy the old file there first (`cp ~/.cache/notrecode/ci-throttle.json <new>`),
   never start from an empty ledger: a reset forgets the runs this hour and this day already paid for.
3. **Run one tick by hand** and read the receipt before trusting the timer:
   `node tooling/ci-circleci/throttle.ts --once` (the shell command, unchanged) and then `notre ci-throttle tick --yes`;
   both read the same file. `nothing new`, `too soon` or a budget line means the flip is safe; `started pipeline #…`
   means it spent, which is a decision and not an error.
4. **Create the one timer.** Its action is the capability the tick accepts; any other cadence is held:

   ```sh
   notre triggers create \
     --name 'ci throttle tick' \
     --source.type timer \
     --source.config '{"every":"15 minutes"}' \
     --action '{"_tag":"Invoke","operation":"ciThrottle.tick","input":{}}'
   ```

5. **Watch one fire** in `notre triggers history <id>`: `fired` with the tick's receipt is the migration done. The receipt
   records the decision, the observed `origin/main` tip and the accepted pipeline id; the revision CircleCI actually
   checked out is a later read of that pipeline, not the observed tip.

Rolling back is the same file and the same order in reverse: disable the timer (step 4 undone) before re-enabling the
shell loop. Never reset the ledger while rolling back; the `inFlight` marker or the day's count is what stops the next
scheduler from spending on work the previous one already paid for.

## 4. What a hold means

| Receipt                                 | What happened                                                      | Next step                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `held: … is not set`                    | No `secret:CIRCLECI_TOKEN`; nothing ran.                           | `notre secrets set CIRCLECI_TOKEN`, then let the next tick run.                                           |
| `held: unread budget …`                 | Insights did not answer; the tick did not assume the whole plan.   | None: the read is retryable, the next tick asks again.                                                    |
| `held: … unconfirmed`                   | A POST's acceptance is unknown; the ledger stopped a second spend. | Reconcile: `throttle.ts --reconcile-pipeline <id>` with the id from `https://app.circleci.com/pipelines`. |
| `held: the timer … is disabled`         | The capability was revoked; the trigger runs nothing.              | `notre triggers enable <id>` when the owner wants it back.                                                |
| `held: … not the approved cadence`      | A timer other than the configured one asked for a tick.            | Disable that timer; only the 15-minute one is the capability.                                             |
| `OperationDenied` / `CiThrottleRefused` | The caller is not the owner (an agent, a guest, a paired device).  | The owner runs `notre ci-throttle tick --yes`, or the timer does.                                         |

A hold is a finished tick, not an error: it records the reason, the tip it observed and the recovery, and spends nothing.

## 5. Turn it off

```sh
notre triggers disable <id>      # stop the clock, keep the record and the ledger
notre triggers remove <id> --yes # delete the timer; its history stays in notre triggers history
```

The ledger stays where it is either way. That is deliberate: re-enabling the timer later resumes the hour and the day the
last tick left off, instead of buying a fresh pipeline because the clock was off.
