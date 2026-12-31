import { defineOperation } from '@notrecode/kernel/operation'
import { ParticipantRef } from '@notrecode/threads/contracts'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { FlakeAdvice } from './flake-advice.ts'
import { FleetSettings, OwnAuthors } from './landing-config.ts'
import * as Store from './landing-store-model.ts'
import { RefusalAdvice } from './refusal-advice.ts'

/**
 * An opt-in queue that lands thread workspaces one at a time per target: each entry is a durable run that rebases the
 * thread onto the current base, runs the project checks on the rebased tree, then lands it, or parks the entry with a
 * recovery message in the thread. `workspaces.integrate` alone rebases and advances the base in one call, so two threads
 * integrating at once race and nothing runs the checks on the rebased result ([plans/14-gap-audit.md] row 5.6).
 */

export const IntegrationStatus = Schema.Literals(['queued', 'running', 'landed', 'conflicted', 'refused', 'skipped', 'failed', 'cancelled'])
export type IntegrationStatus = typeof IntegrationStatus.Type

/** Every status a run leaves behind: `queued` and `running` are the only ones still in flight. */
const settledStatuses: ReadonlyArray<IntegrationStatus> = ['landed', 'conflicted', 'refused', 'skipped', 'failed', 'cancelled']

export const isSettled = (status: IntegrationStatus) => settledStatuses.includes(status)

/** Whether a cancel still has something to call off: an entry past `queued` and `running` is a record. */
export const isCancellable = (status: IntegrationStatus) => !isSettled(status)

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The phases a landing spends, in order: queue wait, rebase onto the base, the gates on it, then the landing. */
export const IntegrationPhase = Schema.Literals(['queued', 'rebase', 'gates', 'push'])
export type IntegrationPhase = typeof IntegrationPhase.Type

/**
 * What one entry spent in each phase of its landing, in ms: the answer to "what takes the time from enqueued to
 * landed". A phase the entry never reached stays absent, so `push: 0` is a fast landing and no `push` at all is a
 * landing that never got there. Written once, with the entry's own settle. Durations measure work, never evidence of it:
 * `push` times the landing attempt and says nothing about a remote, which is why a landing that publishes and one that
 * does not both record it (see the README's “what `phases.push` measures”).
 */
export const IntegrationPhases = Schema.Struct({
  /** Enqueued to claimed: the queue wait, including the wait after a requeue. */
  queued: Schema.optionalKey(Millis),
  /** The stack (or the alone rebase) that put this entry on its base. */
  rebase: Schema.optionalKey(Millis),
  /**
   * Gate runs this entry was part of, keyed by the run's journaled step (`gate:2`): a batch of four shares the gates
   * that covered it, and a bisected one counts each prefix gate it sat in.
   */
  gates: Schema.optionalKey(Schema.Record(Schema.String, Millis)),
  /**
   * The landing attempt that advanced the base, any configured publication included: the `workspaces.stackLand` or
   * `workspaces.integrate` call that moves the base, with the push it makes when `remote.push` is on. A duration, not a
   * receipt: it is recorded whether or not anything was configured to publish, and a published landing is proven by the
   * remote's tip, never by this field.
   */
  push: Schema.optionalKey(Millis),
  /** The phase a parked entry stopped in: the rebase that conflicted, the gate that refused it, the landing that failed. */
  parkedIn: Schema.optionalKey(IntegrationPhase),
})
export type IntegrationPhases = typeof IntegrationPhases.Type

/** One queued integration: the thread, its target (`project#base`), where it stands and what it produced. */
export const IntegrationEntry = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  project: Schema.String,
  base: Schema.String,
  /** `${project}#${base}`: the base one landing at a time is serialized on. */
  target: Schema.String,
  status: IntegrationStatus,
  /**
   * How many attempts this entry has used: 1 once the queue first works it, one more each time it is claimed again
   * after its base moved. Bounded by `maxAttempts`: at the bound the entry settles `failed` for a person.
   */
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The durable run that works this entry (`integrations.entry`). */
  runId: Schema.NullOr(Schema.String),
  /**
   * Given to the revisions the rebase and the landing describe: the enqueue's `description`, else the thread title.
   */
  description: Schema.NullOr(Schema.String),
  /** Who asked for the landing: the person the result is reported to. */
  requestedBy: ParticipantRef,
  enqueuedAt: Millis,
  startedAt: Schema.NullOr(Millis),
  settledAt: Schema.NullOr(Millis),
  /** The `checks.run` receipt the landing was decided on, when checks ran. */
  checkRunId: Schema.NullOr(Schema.String),
  /** `changeId description` for each revision the rebase left conflicted. */
  conflicts: Schema.Array(Schema.String),
  /**
   * The required checks that failed last: the batch's failures, or the ones an isolated rerun still reported. A check id
   * here that the receipt passed is a flake the landing accepted, and the note says so.
   */
  failedChecks: Schema.Array(Schema.String),
  /** What happened, or how to recover when the entry parked. */
  note: Schema.NullOr(Schema.String),
  /**
   * How long each phase took, and where a parked entry stopped: what the queue spent between the enqueue and the
   * landing, next to `attempts`. Absent on an entry that settled before any phase was measured.
   */
  phases: Schema.optionalKey(IntegrationPhases),
  /**
   * The full commit id of the thread's working copy that a person reviewed, when the enqueue pinned one. The stack
   * compares it against the working copy itself right before it rewrites that unit: a source that moved parks the entry
   * without a gate. Never refreshed from the workspace, and absent on an entry nobody pinned.
   */
  expectedSourceCommit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The entry's place in its target's line: its enqueue time until a person moves it (`integrations.move`), then the
   * key the move gave it. Lower lands first. Absent on an entry built outside the store.
   */
  order: Schema.optionalKey(Schema.Number),
})
export type IntegrationEntry = typeof IntegrationEntry.Type

export class IntegrationNotFound extends Schema.TaggedError<IntegrationNotFound>()('IntegrationNotFound', {
  id: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class IntegrationStorageFailure extends Schema.TaggedError<IntegrationStorageFailure>()('IntegrationStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class IntegrationWorkspaceUnavailable extends Schema.TaggedError<IntegrationWorkspaceUnavailable>()('IntegrationWorkspaceUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class IntegrationNotCancellable extends Schema.TaggedError<IntegrationNotCancellable>()('IntegrationNotCancellable', {
  id: Schema.String,
  status: IntegrationStatus,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id itself cannot name one entry: too short to be safe, or a prefix several entries share. Every entry id command
 * accepts the first 8+ characters `integrations.list` prints, so a person never has to recover the full uuid.
 */
export class IntegrationIdInvalid extends Schema.TaggedError<IntegrationIdInvalid>()('IntegrationIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The entries the prefix matches, in queue order; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * A thread already has an entry in flight whose reviewed source is not the one this call names: landing one of the two
 * would land a candidate nobody agreed on, so the second enqueue is refused and the caller picks.
 */
export class IntegrationSourcePinConflict extends Schema.TaggedError<IntegrationSourcePinConflict>()('IntegrationSourcePinConflict', {
  thread: Schema.String,
  /** The entry already queued or running: the one a `cancel` or an `integrations list` names. */
  id: Schema.String,
  /** The reviewed source this call asked for; null when it named none. */
  expectedSourceCommit: Schema.NullOr(Schema.String),
  /** The reviewed source the queued entry pins; null when that enqueue named none. */
  activeExpectedSourceCommit: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `integrations.retry` or `integrations.move` asked of an entry whose status does not allow it. */
export class IntegrationNotActionable extends Schema.TaggedError<IntegrationNotActionable>()('IntegrationNotActionable', {
  id: Schema.String,
  status: IntegrationStatus,
  action: Schema.Literals(['retry', 'move']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A pull request a landing line names is not ready to land, or a close cannot be done safely. */
export class LandingPullRequestRefused extends Schema.TaggedError<LandingPullRequestRefused>()('LandingPullRequestRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const IntegrationError = Schema.Union([
  IntegrationNotFound,
  IntegrationStorageFailure,
  IntegrationWorkspaceUnavailable,
  IntegrationNotCancellable,
  IntegrationIdInvalid,
  IntegrationSourcePinConflict,
  IntegrationNotActionable,
  LandingPullRequestRefused,
])

/**
 * The fleet's landing queue (`landing.*`): the two files the lead's scripts already own (`land-queue.txt`, the queue's
 * `ledger.tsv`), read and, from slice 2, edited under the same `<queue folder>/.qadd.lock`. This plugin is one landing
 * queue; these operations are its view of the one the shell consumer runs, never a second queue of its own.
 */
export const LandingStatus = Schema.Literals(['queued', 'held', 'running', 'pushed', 'refused', 'host-failed', 'cancelled'])
export type LandingStatus = typeof LandingStatus.Type

/** The states a ledger event can settle an entry with: what `landing.history` lists, newest first. */
export const LandingVerdict = Schema.Literals(['pushed', 'refused', 'host-failed', 'cancelled'])
export type LandingVerdict = typeof LandingVerdict.Type

/**
 * Whether a refusal still asks for attention, and the words a Recent row says when it does not. The queue's own reads
 * decide it (`landing-refusals.ts`), so every surface that shows a refusal agrees with the count beside Needs attention.
 */
export const LandingAttention = Schema.Struct({
  /** True while somebody could still act on it: a newer attempt answered it, main holds it, origin lost it, or time did. */
  needsAttention: Schema.Boolean,
  /** Why it no longer does, in words (`replaced by 3099`, `on main`, `gone from origin`, `untouched for 24 h`); null while it does. */
  reason: Schema.NullOr(Schema.String),
})
export type LandingAttention = typeof LandingAttention.Type

/** One line of `land-queue.txt` with the last thing the ledger said about it. */
export const LandingQueueEntry = Schema.Struct({
  /** Its place in the file, 1 first: the order the consumer pops in. */
  position: Schema.Int,
  /** The 12-hex commit id the line names; empty for a line the ledger alone holds (queued by branch). */
  id: Schema.String,
  /** The fleet branch the lander gates and the queue host then pushes. */
  bookmark: Schema.String,
  /** The last event's state; `queued` when the ledger never saw the line. */
  status: LandingStatus,
  /** The last event's time (`YYYY-MM-DD HH:MM:SS`, the ledger's own), null when it never saw the line. */
  since: Schema.NullOr(Schema.String),
  /** `since` as epoch milliseconds, read in this machine's time zone as the ledger writes it; null with it. */
  sinceAt: Schema.NullOr(Schema.Number),
  /** The ledger seq of its newest `queued` event, the number `landq.sh enqueue` printed and `landq.sh wait` takes. */
  seq: Schema.NullOr(Schema.Int),
  /** The last event's detail: a refusal's reason, a batch's size, who queued it. */
  detail: Schema.NullOr(Schema.String),
  /** The gate lane it runs in, when its last event is `running`: 1 or 2. */
  lane: Schema.NullOr(Schema.Int),
  /** The lander its last `running` event names, when it is running. */
  lander: Schema.NullOr(Schema.String),
  /** The gate a refusal names (`gate=tests`), null on any other state or when the ledger names none. */
  gate: Schema.NullOr(Schema.String),
  /** The first failing test a refusal names, null when it refused on something else (a conflict). */
  firstRed: Schema.NullOr(Schema.String),
  /** The commit a pushed event names (`(git batch of 2) 8f3a2c1`), null on any other state. */
  sha: Schema.NullOr(Schema.String),
  /** Every gate a refusal names red (`reds=lint,tests`), empty on any other state. */
  reds: Schema.Array(Schema.String),
  /** Who last queued the line (`by=thread-6d23…`, `by=lead`): the agent thread or person that owns it; null when unnamed. */
  by: Schema.NullOr(Schema.String),
  /** A refusal's answer to whether it still needs attention; null on every state that is not a refusal. */
  attention: Schema.NullOr(LandingAttention),
})
export type LandingQueueEntry = typeof LandingQueueEntry.Type

/** One commit of a stopped line that main does not have. */
export const OpenCommit = Schema.Struct({
  sha: Schema.String,
  title: Schema.String,
  /** The queued or running line that carries the same change now, by its seq; null when none does. */
  carriedBy: Schema.NullOr(Schema.Int),
})
export type OpenCommit = typeof OpenCommit.Type

/** A cancelled, refused or failed line with commits main does not have, no later line carries and nobody dropped with a reason. */
export const OpenLandingLine = Schema.Struct({
  seq: Schema.Int,
  bookmark: Schema.String,
  state: Schema.Literals(['cancelled', 'refused', 'host-failed']),
  /** When it stopped, as the ledger writes it. */
  stoppedAt: Schema.String,
  /** What the ledger says stopped it. */
  reason: Schema.String,
  /** Who queued it (`by=thread-6d23…`), null when unnamed. */
  by: Schema.NullOr(Schema.String),
  /** The full id of the thread `by` names, null when it names none. */
  thread: Schema.NullOr(Schema.String),
  /** Empty when no branch or kept ref names its commits any more. */
  commits: Schema.Array(OpenCommit),
})
export type OpenLandingLine = typeof OpenLandingLine.Type

/** The queue and the stopped lines whose work main does not have. */
export const LandingQueueView = Schema.Struct({ entries: Schema.Array(LandingQueueEntry), open: Schema.Array(OpenLandingLine) })
export type LandingQueueView = typeof LandingQueueView.Type

/** One settled verdict of the ledger, with what explains it. */
export const LandingHistoryRow = Schema.Struct({
  /** The ledger's own sequence number, the field the scripts print; null when it could not be read. */
  n: Schema.NullOr(Schema.Int),
  /** When the verdict was written, as the ledger writes it. */
  at: Schema.String,
  bookmark: Schema.String,
  verdict: LandingVerdict,
  /** The gate lane the batch ran in, when the ledger named one before settling. */
  lane: Schema.NullOr(Schema.Int),
  /** The lander the batch ran on, when the ledger named one before settling. */
  lander: Schema.NullOr(Schema.String),
  /** How long the gate took, in seconds, from the `gate 3m00s` a pushed row carries. */
  gateSeconds: Schema.NullOr(Schema.Int),
  /** The same time as the ledger writes it (`3m00s`), so a channel prints one word for it. */
  gateText: Schema.NullOr(Schema.String),
  /** The gate a refusal names (`gate=tests`), null on a verdict that did not refuse or named none. */
  gate: Schema.NullOr(Schema.String),
  /** The commit a pushed verdict names (`(git batch of 1) 8f3a2c1`), null on any other verdict. */
  sha: Schema.NullOr(Schema.String),
  /** The first failing test a refusal names (`first new: …`), null when it refused on something else (a conflict). */
  firstRed: Schema.NullOr(Schema.String),
  /** Every gate a refusal names red (`reds=lint,tests`), empty on any other verdict. */
  reds: Schema.Array(Schema.String),
  /** Who queued the attempt this verdict settled (`by=thread-6d23…`): the agent thread or person that owns the line. */
  by: Schema.NullOr(Schema.String),
  /** The verdict's whole detail, what the panel folds behind “Why”. */
  detail: Schema.String,
  /** A refusal's answer to whether it still needs attention; null on every verdict that is not a refusal. */
  attention: Schema.NullOr(LandingAttention),
})
export type LandingHistoryRow = typeof LandingHistoryRow.Type

/** `landing.history`: the verdicts, newest first, plus how many the ledger holds. */
const LandingHistory = Schema.Struct({
  rows: Schema.Array(LandingHistoryRow),
  total: Schema.Int,
  /** Refused lines main@origin already holds under other commits (same patch or same titles): landed elsewhere. */
  landed: Schema.Array(Schema.String),
})
type LandingHistory = typeof LandingHistory.Type

/** `landing.entry`: one ledger number (`land:1702`) and what became of its attempt. */
const LandingEntry = Schema.Struct({
  n: Schema.Int,
  bookmark: Schema.String,
  /** The attempt's verdict when it settled, else the last state the ledger gave it. */
  status: LandingStatus,
  at: Schema.String,
  /** Who queued it (`by=` on its queued line), null when the line names nobody. */
  by: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(LandingHistoryRow),
})
export type LandingEntry = typeof LandingEntry.Type

/** One configured fleet lander host and what it is doing now, from `landq.conf` and the ledger. */
const LandingLander = Schema.Struct({
  name: Schema.String,
  ssh: Schema.String,
  config: Schema.String,
  command: Schema.String,
  /** Listed in `never=`: the consumer skips it as a landing candidate. */
  never: Schema.Boolean,
  /** `running` when the ledger's last event for a line names this lander, else `idle`. */
  state: Schema.Literals(['idle', 'running']),
  /** The running line's ledger number, null while idle. */
  seq: Schema.NullOr(Schema.Int),
  /** The running line's fleet bookmark, null while idle. */
  bookmark: Schema.NullOr(Schema.String),
  /** The lane the running line holds, null while idle or when the event names none. */
  lane: Schema.NullOr(Schema.Int),
  /** When the running event was written, as the ledger writes it; null while idle. */
  since: Schema.NullOr(Schema.String),
  /** The running event's whole detail; null while idle. */
  detail: Schema.NullOr(Schema.String),
})
export type LandingLander = typeof LandingLander.Type

/** Verdict counts over the newest settled rows, with the median gate time of the rows that name one. */
const LandingStats = Schema.Struct({
  /** How many verdicts were counted: the newest `limit`, or every one the ledger holds when fewer. */
  total: Schema.Int,
  pushed: Schema.Int,
  refused: Schema.Int,
  hostFailed: Schema.Int,
  cancelled: Schema.Int,
  /** Median `gate 3m00s` time among the counted verdicts, in seconds; null when none names one. */
  medianGateSeconds: Schema.NullOr(Schema.Number),
  /** The same median as the ledger writes it (`3m00s`), so a channel prints one word for it; null with it. */
  medianGateText: Schema.NullOr(Schema.String),
})
export type LandingStats = typeof LandingStats.Type

/** Whether main is red, from the queue's own record of its newest landed commit. */
const LandingMain = Schema.Struct({
  /** The commit the newest landing pushed; null when the ledger holds no landing. */
  sha: Schema.NullOr(Schema.String),
  /** `green` only when every check ran on that commit; `unknown` while it has no whole check and nothing red was seen. */
  status: Schema.Literals(['red', 'green', 'unknown']),
  /** The failing tests and static findings recorded on it. */
  reds: Schema.Array(Schema.String),
  /** When the record was last written, in ms; null without one. */
  checkedAt: Schema.NullOr(Schema.Number),
})
export type LandingMain = typeof LandingMain.Type

/** What `landing.wait` answers: a settled verdict, or `pending` while the line has none. */
const LandingWait = Schema.Struct({
  /** The settled verdict state, else `pending`. */
  status: Schema.Literals(['pending', 'pushed', 'refused', 'host-failed', 'cancelled']),
  /** `landq.sh wait`'s exit code: 0 pushed, 1 refused, 2 anything else (pending, host-failed, cancelled, unknown). */
  exitCode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  /** False when the ledger holds no such seq or bookmark; the line is still `pending` with exitCode 2. */
  known: Schema.Boolean,
  /** The ledger number asked for or the line's newest queued seq, null when unknown. */
  seq: Schema.NullOr(Schema.Int),
  /** The fleet bookmark asked for or the seq's bookmark, null when unknown. */
  bookmark: Schema.NullOr(Schema.String),
  /** The settled verdict row, with gate time, first failing test, lane and lander; null while pending. */
  verdict: Schema.NullOr(LandingHistoryRow),
})
export type LandingWait = typeof LandingWait.Type

/** What `landing.place` answers: where a change stands, whatever line it landed or waits in. */
const LandingPlace = Schema.Struct({
  /** The commit the name stands for in the queue's checkout; null when it knows neither a branch, a commit nor a change id of that name. */
  commit: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  /** The commit of main that holds the change; null while main does not. */
  main: Schema.NullOr(Schema.String),
  /** The open landing lines that hold the change together; empty when none does. */
  lines: Schema.Array(Schema.String),
})
export type LandingPlace = typeof LandingPlace.Type

/** The queue files are not pointed at, or one of them is gone: the plugin's fleet view is off until they are. */
export class LandingQueueUnavailable extends Schema.TaggedError<LandingQueueUnavailable>()('LandingQueueUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Another writer holds the queue's lock (the lead's scripts pop and append under the same one). */
export class LandingQueueBusy extends Schema.TaggedError<LandingQueueBusy>()('LandingQueueBusy', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A write named a bookmark the queue file does not hold, or a `before` that is not in it. */
export class LandingNotFound extends Schema.TaggedError<LandingNotFound>()('LandingNotFound', {
  bookmark: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A write could not reach the file (permissions, a folder that went away): nothing was changed. */
export class LandingWriteFailed extends Schema.TaggedError<LandingWriteFailed>()('LandingWriteFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A landing request named no source, named both, or missed a field its source needs. */
export class LandingSourceInvalid extends Schema.TaggedError<LandingSourceInvalid>()('LandingSourceInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const LandingError = Schema.Union([
  LandingQueueUnavailable,
  LandingQueueBusy,
  LandingNotFound,
  LandingWriteFailed,
  LandingSourceInvalid,
  LandingPullRequestRefused,
])

/**
 * The fleet's queue as the lead's scripts keep it (`tooling/land-queue/README.md`): `queue` and `ledger` are absolute
 * paths this host can read, `repo` the jj checkout the enqueue resolves the commit in, and the optional `hosts`,
 * `lanes` and `budgets` are typed plugin settings read before landq.conf and LANDQ_*. Off by default: no path, no
 * fleet view, and the shell consumer keeps going.
 */
export const LandingFleet = Schema.Struct({
  queue: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
    description: 'Absolute path of the fleet’s `land-queue.txt`, one `<id12> <bookmark>` line per entry, top first.',
  }),
  ledger: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
    description: 'Absolute path of the queue’s `ledger.tsv` (one event per line: n, time, bookmark, state, detail).',
  }),
  repo: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
      description: 'The jj checkout the enqueue resolves the commit in and checks its stack against. Required to enqueue.',
    }),
  ),
  ...FleetSettings.fields,
  settleSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 3_600 })).annotate({
      description: 'How often a thread landed through the fleet re-reads its verdict, besides each ledger change. Default 60.',
    }),
  ),
  refusedStaysFor: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31_536_000 })).annotate({
      description:
        'Seconds a refused line asks for attention before it steps out on its own, with `untouched for 24 h` beside it in Recent. Default 86 400 (24 h); 0 keeps every refusal until something else answers it.',
    }),
  ),
  state: Schema.optionalKey(
    Schema.Literals(['files', 'storage']).annotate({
      description:
        'Where the queue’s writers keep the ledger: `files` (default) appends to `ledger.tsv` alone; `storage` writes each event into plugin storage and exports the same line to `ledger.tsv` in one transaction. Switched at the cutover, while the queue is idle.',
    }),
  ),
  leases: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('local'),
      Schema.Struct({
        url: Schema.String.check(
          Schema.isPattern(/^https:\/\/\S+\/queues\/[a-z0-9][a-z0-9-]{0,62}$/u, { message: 'a store queue is https://<worker>/queues/<name>' }),
        ).annotate({ description: 'One queue on the shared store, e.g. https://notrecode-landing-store.<account>.workers.dev/queues/notrecode.' }),
        // runtime-contracts' SecretReference, inlined: this hub is loaded by most unit test files, and importing it put
        // secret-reference.ts past the G15 fan-in limit (1118 of 2857 unit files against 1105).
        token: Schema.String.check(
          Schema.isPattern(/^secret:[A-Za-z0-9_]+$/u, { message: 'expected a secret reference such as "secret:CLI_TOKEN" (letters, digits, underscores)' }),
        ).annotate({
          format: 'secret-ref',
          [settingKindKey]: 'secret',
          description: 'The store’s LANDING_STORE_TOKEN as a secret reference, resolved on each machine from its secrets store.',
          default: 'secret:LANDING_STORE_TOKEN',
        }),
      }),
    ]).annotate({
      description:
        'Where fleet machines take landing leases (`landing.claim`): `local` keeps them in `leases.json` beside the ledger; `{url, token}` uses the shared Cloudflare store. Absent: claims are refused and the central consumer alone lands.',
    }),
  ),
})
export type LandingFleet = typeof LandingFleet.Type

/** A name a person types after `--queue`: the key of one entry of `integration-queue.queues`. */
const LandingQueueName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u, { message: 'a queue name is lower-case letters, digits, dots and dashes, e.g. my-app' }),
)

/**
 * The landing queue of another repository: its own `landq.conf`, ledger and consumer (`landq.sh run`), on any of the
 * fleet's hosts. It keeps its ledger in files and holds no `land-queue.txt` of its own.
 */
export const LandingRepository = Schema.Struct({
  ledger: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
    description: 'Absolute path of that queue’s `ledger.tsv`; its `landq.conf` is beside it or one folder up.',
  }),
  repo: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
    description: 'A jj checkout of the repository. A thread whose workspace has the same origin lands through this queue.',
  }),
  settleSeconds: LandingFleet.fields.settleSeconds,
  refusedStaysFor: LandingFleet.fields.refusedStaysFor,
})
export type LandingRepository = typeof LandingRepository.Type

/** `plugins.builtin.integration-queue.config`; everything optional, and off is the builtin's default. */
export const IntegrationQueueOptions = Schema.Struct({
  /** E-mail addresses whose commits are the queue’s own, beside the checkout’s own address; letter case is ignored. */
  ownAuthors: OwnAuthors,
  /** Default false: with no declared checks the queue lands with a note instead of refusing every entry. */
  requireChecks: Schema.optionalKey(Schema.Boolean.annotate({ description: 'true: refuse to land a thread whose project declares no checks. Default false.' })),
  /** Check ids passed to `checks.run`; default every declared check. */
  checks: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(64)))
      .check(Schema.isMaxLength(32))
      .annotate({
        description: 'Check ids to run before landing; default all of the project’s declared checks.',
      }),
  ),
  /** Default true: park notifications go to the thread and to the person who asked. */
  notify: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Post the recovery to the thread and notify the requester. Default true.', default: true }),
  ),
  /** Default false: the queue holds every entry without working them. */
  paused: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'true: hold the queue (entries stay queued). With fleet.state storage it also holds the server’s fleet consumer: running gates finish, no new one starts. Default false.',
    }),
  ),
  /**
   * Default 2: the attempts one entry gets when the base moves between its rebase and its landing. The first attempt
   * plus one more is enough for a losing race with another landing; a base that keeps moving parks for a person.
   */
  maxAttempts: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).annotate({
      description: 'Attempts one entry gets when the base moves under it; default 2 (the first attempt and one requeue).',
    }),
  ),
  /**
   * Default 4: how many queued entries of one target the queue stacks and gates together. One gate run lands the whole
   * stack; a batch that fails is bisected, so the culprit costs O(log N) gate runs and every other entry still lands.
   * 1 is the old behavior, one entry at a time.
   */
  batchSize: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })).annotate({
      description: 'Queued entries stacked and gated together per target; default 4, and 1 lands one entry at a time.',
    }),
  ),
  /**
   * Ask a judge (`decide.ask`) whether a flake the gate accepted was really a flake: `decide` puts the question for a
   * single entry's flake and records the verdict on the entry it settles, `off` never asks. The gate's verdict stands
   * either way: the advice is a note, never a second gate. Default `off`, because it spends model tokens per flake.
   */
  flakeAdvice: Schema.optionalKey(Schema.Literals(FlakeAdvice.modes)).annotate({
    description:
      'Ask a judge (`decide.ask`) whether a flake the gate accepted was really a flake: `decide` records the verdict on the settled entry, `off` never asks. The gate’s verdict stands either way. Default `off`, because it spends model tokens per accepted flake.',
  }),
  /**
   * Ask a judge (`decide.ask`) whether a refused entry's failing check was caused by its change or is unrelated (a known
   * baseline, a flake): `decide` records the verdict on the refused entry, `off` never asks. The refusal stands either
   * way: the advice never requeues or lands. Default `off`, because it spends model tokens per refusal.
   */
  refusalAdvice: Schema.optionalKey(Schema.Literals(RefusalAdvice.modes)).annotate({
    description:
      'Ask a judge (`decide.ask`) whether a refused entry’s failure was caused by its change or is unrelated (a known baseline or a flake): `decide` records the verdict on the refused entry, `off` never asks. The refusal stands either way. Default `off`, because it spends model tokens per refusal.',
  }),
  /**
   * An absolute path on this host's local filesystem that serializes every landing on the machine, across targets and
   * across installations: an exclusive `flock` on it is held from the first staging step to the scratch drop. The
   * operator provisions the file and its parent (one same path for every installation that lands here) and makes sure
   * `flock` is installed. Off by default, and never a `TMPDIR` or project-supplied path.
   */
  hostLockPath: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*$/u)).annotate({
      description:
        'Absolute path of the machine lock file, one same path per machine across participating installations: held across staging, gates, publish and scratch drop. Off by default, and never inside the workspace or TMPDIR.',
    }),
  ),
  /**
   * The remote the base comes from and goes back to. Off by default: a queue that fetched and pushed would need a
   * network and a writable remote, which an installation without one does not have.
   */
  remote: Schema.optionalKey(
    Schema.Struct({
      /** The remote to fetch the base from and push it to; `origin` by default. */
      name: Schema.optionalKey(Schema.NonEmptyString),
      /** Default true when `remote` is set: fetch the base before the first stack of a batch. */
      fetch: Schema.optionalKey(Schema.Boolean),
      /** Default true when `remote` is set: push the landed base, retrying while the remote moved. */
      push: Schema.optionalKey(Schema.Boolean),
    }).annotate({
      description:
        'Off by default. `{ name: "origin", fetch: true, push: true }` when set: fetch the base before stacking, push the landed base with three tries.',
    }),
  ),
  /**
   * The fleet's landing queue files, when this installation should show the one the lead's scripts run. Off by default:
   * without it `landing.*` refuses and the panel says how to point it at them, and the shell consumer is unaffected.
   */
  fleet: Schema.optionalKey(LandingFleet).annotate({
    description:
      'The fleet landing queue this installation shows in the Fleet panel: the absolute `queue` and `ledger` paths, optionally `repo`, and the typed `hosts`, `lanes` and `budgets` settings that win over landq.conf and LANDQ_*. Off by default; without it the `landing.*` operations refuse and say how to point it at the files.',
  }),
  /**
   * The landing queues of other repositories, by name. None by default. The names are a check on the record: a checked key
   * schema would leave out an entry with another name without a word.
   */
  queues: Schema.optionalKey(Schema.Record(Schema.String, LandingRepository).check(Schema.isPropertyNames(LandingQueueName))).annotate({
    description:
      'The landing queues of other repositories, by name (e.g. `my-app`): each names the absolute path of its `ledger` and of a jj checkout of its `repo`. A thread of that repository lands through it, and `landing.*` reads and changes it with `queue: "my-app"`. None by default.',
  }),
})
export type IntegrationQueueOptions = typeof IntegrationQueueOptions.Type

const EnqueueDescription = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000)).annotate({
    description: 'Given to the revisions being landed that have no description yet. Default: the thread title.',
  }),
)

/** A full commit id: 40 hex characters of a SHA-1 repository, 64 of a SHA-256 one. An abbreviation pins nothing. */
const EnqueueExpectedSourceCommit = Schema.optionalKey(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/u)).annotate({
    description:
      'The full commit id of the thread’s working copy that was reviewed and is what this landing may stage: a working copy found elsewhere leaves the entry not landed without running the checks on it. Default: no pin.',
  }),
)

const EnqueueThread = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
  description: 'Thread id, as `notre threads list` prints it.',
})

/** The commit a revision source lands: exactly 12 lowercase hex characters. */
const RevisionId12 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{12}$/u))

/**
 * A fleet bookmark the landing files are named for (`refused/<bookmark>.txt`, `gate-logs/<ts>-<bookmark>`): jj's own
 * `intake/pr-36` slashes are kept, so each slash-separated part starts with a letter or digit, which also refuses `..`
 * and an empty part before the name reaches a path.
 */
const FleetBookmark = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u),
)

/** What a landing request names: its thread workspace (`thread`) or its fleet revision (`revision`). */
const LandingSource = Schema.Literals(['thread', 'revision'])

export const integrationsEnqueue = defineOperation({
  id: 'integrations.enqueue',
  kind: 'mutation',
  asksAs: 'queues a workspace for landing',
  exposure: ['admin'],
  description:
    'Queues a thread workspace for integration onto its base: the queue stacks up to `integration-queue.batchSize` queued entries of a target on one scratch bookmark, runs the project checks once on the stack, then lands the whole stack, one batch at a time per target; a red batch is bisected so the culprit costs O(log N) checks runs and every other entry still lands. `expectedSourceCommit` pins the source a person reviewed: the working copy is compared against it right before the stack rewrites it, and one that moved leaves the entry not landed without a gate, without a push and without the pin being refreshed. A conflict or a failing check leaves the entry not landed and posts the recovery to the thread; a base that moved under the landing requeues the entry while its attempts last. A thread of the fleet repository (same origin as `integration-queue.fleet.repo`) skips this pump: its tip is pushed to `t-<thread8>` and queued in the fleet ledger, which gates and lands it, and the entry settles from the verdict of that seq. Idempotent: a thread already queued or running returns that entry, and refuses with `IntegrationSourcePinConflict` when the queued one pins another commit. Runs only when the person asked.',
  input: Schema.Struct({
    thread: EnqueueThread,
    description: EnqueueDescription,
    expectedSourceCommit: EnqueueExpectedSourceCommit,
  }),
  output: IntegrationEntry,
  error: IntegrationError,
})

export const integrationsList = defineOperation({
  id: 'integrations.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'Queued and settled integrations in queue order (`enqueued_at`, then insertion order), filtered by thread, target or status. Read-only.',
  input: Schema.Struct({
    id: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({ description: 'Only the entries whose id starts with this.' }),
    ),
    thread: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: 'Only the entries of this thread, as `notre threads list` prints it.',
      }),
    ),
    target: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
        description: 'Only the entries whose target is this `<project>#<base>`, as each entry prints it.',
      }),
    ),
    status: Schema.optionalKey(Schema.Array(IntegrationStatus).check(Schema.isMaxLength(8))),
    dismissed: Schema.optionalKey(
      Schema.Boolean.annotate({ description: '`false`: only entries nobody dismissed (`integrations.dismiss`); `true`: only dismissed ones.' }),
    ),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Array(IntegrationEntry),
  error: IntegrationStorageFailure,
})

export const integrationsCancel = defineOperation({
  id: 'integrations.cancel',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Removes one queued integration or stops a running one, by full id or by any unique prefix of at least 8 characters (the id `integrations.list` prints): a queued entry is removed at once, a running one through `runs.cancel` and settles `cancelled` at its next step boundary. A finished entry cannot be removed; enqueue the thread again instead. An ambiguous prefix is refused and names its candidates. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
      description: 'The integration id `integrations.list` prints, or a unique prefix of at least 8 characters.',
    }),
  }),
  output: IntegrationEntry,
  error: IntegrationError,
})

export const integrationsWatch = defineOperation({
  id: 'integrations.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description: 'The matching integrations now, then each change (a new entry, a status move). Read-only.',
  input: Schema.Struct({
    thread: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: 'Only the entries of this thread, as `notre threads list` prints it.',
      }),
    ),
    target: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
        description: 'Only the entries whose target is this `<project>#<base>`, as each entry prints it.',
      }),
    ),
  }),
  output: IntegrationEntry,
  error: IntegrationStorageFailure,
})

export const integrationsRetry = defineOperation({
  id: 'integrations.retry',
  kind: 'mutation',
  asksAs: 'queues a workspace for landing',
  exposure: ['admin'],
  description:
    'Queues an integration that is not landed or was cancelled again (by full id or a unique prefix of at least 8 characters): a new entry for the same thread, with the same description and reviewed-source pin, at the back of its line. A landed entry or one still in flight is refused. Idempotent like `integrations.enqueue`: a thread already queued returns that entry. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
      description: 'The integration id `integrations.list` prints, or a unique prefix of at least 8 characters.',
    }),
  }),
  output: IntegrationEntry,
  error: IntegrationError,
})

export const integrationsMove = defineOperation({
  id: 'integrations.move',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Moves one queued integration within its target’s line: in front of the queued entry `before` names, or to the back when `before` is absent. Only queued entries move; one already landing keeps its batch. Answers the line in its new order. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
      description: 'The entry to move: its id or a unique 8+ character prefix.',
    }),
    before: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
        description: 'The queued entry of the same target to put it in front of; absent moves it to the back of the line.',
      }),
    ),
  }),
  output: Schema.Array(IntegrationEntry),
  error: IntegrationError,
})

export const integrationsDismiss = defineOperation({
  id: 'integrations.dismiss',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Dismisses the settled integrations of one thread (a failed, refused or conflicted landing the thread’s Landing card keeps showing): each stays in `integrations.list` and the queue history, only out of the card. A new enqueue of the thread dismisses them too. Answers the entries it dismissed. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
  }),
  output: Schema.Array(IntegrationEntry),
  error: IntegrationStorageFailure,
})

const ReadDefaults = { limit: 20, statsLimit: 120 } as const

/** Which queue a `landing.*` operation is about; every one of them takes it. */
const onQueue = {
  queue: Schema.optionalKey(LandingQueueName).annotate({
    description: 'The landing queue of another repository, by its name in `integration-queue.queues`. Default: the fleet’s own.',
  }),
}

export const landingQueue = defineOperation({
  id: 'landing.queue',
  kind: 'query',
  description:
    'The fleet landing queue: `entries` in pop order and `open`, the stopped lines whose work is not on main. `entries` has one row per line of the configured `land-queue.txt`, then every line the ledger alone holds open (what `landq.sh enqueue` queued), with its 12-hex id (empty for a ledger-only line), its fleet bookmark, its place 1 first, who queued it, and the last thing the queue’s ledger said about it (state, time, detail, red gates, and the lane and lander when it is running). A cancelled, refused or failed line stays in `open`, with each commit left, until main has its commits, a later line carries them, or `landing.drop` closes it with a reason. Read-only; the shell consumer still owns the queue.',
  input: Schema.Struct(onQueue),
  output: LandingQueueView,
  error: LandingError,
})

export const landingHistory = defineOperation({
  id: 'landing.history',
  kind: 'query',
  description:
    'The fleet landing queue’s verdicts, newest first: what the ledger settled (pushed, refused, host-failed, cancelled), each with the gate time it spent, the first failing test a refusal names, the lane it ran in and the lander it ran on. Read-only.',
  input: Schema.Struct({
    ...onQueue,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({ description: `How many verdicts to answer. Default ${ReadDefaults.limit}.` }),
    ),
    bookmark: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Count and return verdicts for only this fleet bookmark.' }),
  }),
  output: LandingHistory,
  error: LandingError,
})

export const landingEntry = defineOperation({
  id: 'landing.entry',
  kind: 'query',
  description:
    'One landing by its ledger number (the number `landq.sh enqueue` prints, written `land:1702` in messages): its fleet bookmark, who queued it, its state now and, once settled, its verdict with gate time, commit and first failing test. Null when the ledger holds no such number. Read-only.',
  input: Schema.Struct({ ...onQueue, n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The ledger number.' }) }),
  output: Schema.NullOr(LandingEntry),
  error: LandingError,
})

/**
 * One landing request, in the one public shape: `source` names what lands. A `thread` source queues that thread
 * workspace in the integration store; a `revision` source queues commit `id` on fleet bookmark `bookmark` in the ledger
 * `landq.sh` drains. The compatibility `{ id, bookmark }` input without `source` is the revision source, and a thread
 * input without `source` is the thread source.
 */
const LandingEnqueueInput = Schema.Struct({
  source: Schema.optionalKey(LandingSource).annotate({
    description: 'What lands: `thread` (a thread workspace) or `revision` (commit `id` on fleet bookmark `bookmark`). Omitted, the fields name it.',
  }),
  thread: Schema.optionalKey(EnqueueThread).annotate({
    description: 'Thread id, as `notre threads list` prints it. Required for a thread source, refused for a revision source.',
  }),
  description: EnqueueDescription,
  expectedSourceCommit: EnqueueExpectedSourceCommit,
  id: Schema.optionalKey(RevisionId12).annotate({
    description: 'The commit to land, exactly 12 lowercase hex characters. Required for a revision source, refused for a thread source.',
  }),
  bookmark: Schema.optionalKey(FleetBookmark).annotate({
    description: 'The fleet branch to queue a revision as, e.g. `l-r115-landq`. Required for a revision source, refused for a thread source.',
  }),
  queue: onQueue.queue.annotate({
    description:
      'The landing queue of another repository a revision lands through, by its name in `integration-queue.queues`. Default: the fleet’s own. Refused for a thread source, whose repository names its queue.',
  }),
}).check(
  Schema.makeFilter(input => {
    const threadFields = input.thread !== undefined || input.description !== undefined || input.expectedSourceCommit !== undefined
    const revisionFields = input.id !== undefined || input.bookmark !== undefined
    const sourceOf = (): 'thread' | 'revision' | undefined => {
      if (input.source !== undefined) return input.source
      if (threadFields && revisionFields) return undefined
      if (threadFields) return 'thread'
      if (revisionFields) return 'revision'
      return undefined
    }
    const kind = sourceOf()
    if (kind === undefined) {
      if (threadFields && revisionFields) return 'name one source: thread fields or revision fields, not both'
      return 'name a source: thread, or a revision with id and bookmark'
    }
    if (kind === 'thread') {
      if (input.thread === undefined) return 'a thread source needs thread'
      if (revisionFields) return 'a thread source takes no id or bookmark'
      if (input.queue !== undefined) return 'a thread source takes no queue: the origin of its workspace names it'
      return true
    }
    if (input.id === undefined) return 'a revision source needs id'
    if (input.bookmark === undefined) return 'a revision source needs bookmark'
    if (input.thread !== undefined) return 'a revision source takes no thread'
    if (input.description !== undefined || input.expectedSourceCommit !== undefined) return 'a revision source takes no description or expectedSourceCommit'
    return true
  }),
)

/** The validated source of one landing request: a thread workspace or a fleet revision. */
const LandingThreadRequest = Schema.Struct({
  source: Schema.Literal('thread'),
  thread: EnqueueThread,
  description: EnqueueDescription,
  expectedSourceCommit: EnqueueExpectedSourceCommit,
})

const LandingRevisionRequest = Schema.Struct({
  ...onQueue,
  source: Schema.Literal('revision'),
  id: RevisionId12,
  bookmark: FleetBookmark,
})

export const LandingRequest = Schema.Union([LandingThreadRequest, LandingRevisionRequest])
export type LandingRequest = typeof LandingRequest.Type

/** What `landing.enqueue` answers for either source: the entry it queued. The rest of the queue is `landing.queue`'s to answer. */
const LandingEnqueueOutput = Schema.Struct({
  integration: Schema.NullOr(IntegrationEntry).annotate({
    description: 'The integration entry a thread source queued; null for a revision source.',
  }),
  entry: Schema.NullOr(LandingQueueEntry).annotate({
    description: 'The fleet queue line a revision source queued, with its `position` and `seq`; null for a thread source.',
  }),
  queueLength: Schema.NullOr(Schema.Int).annotate({
    description: 'How many lines the fleet landing queue holds with this one; `landing.queue` lists them. Null for a thread source.',
  }),
  workItems: Schema.Array(Schema.String).annotate({
    description: 'The `Work-Item` ids the lander stamps on each revision of the line that names no work; empty when none is stamped.',
  }),
  warning: Schema.NullOr(Schema.String).annotate({ description: 'Set when the line lands attributed to no work: what to link and how.' }),
})

const LandingEnqueueError = Schema.Union([LandingError, IntegrationSourcePinConflict, IntegrationWorkspaceUnavailable, IntegrationStorageFailure])

export const landingEnqueue = defineOperation({
  id: 'landing.enqueue',
  kind: 'mutation',
  asksAs: 'queues work for landing',
  // The write the page's Land runs, and the one `integrations.enqueue` stood for before it: a peer reaches it only when
  // `server.expose` lists `@admin`, as every write that changes the line does.
  exposure: ['admin'],
  description:
    'One landing request for a thread workspace or a fleet revision: `source: thread` (or `thread` alone) queues the thread in the integration queue, and `source: revision` (or the compatibility `{ id, bookmark }`) queues the commit `id` on fleet bookmark `bookmark` in the ledger `landq.sh` drains, as `landq.sh enqueue` does (a bookmark already queued keeps its entry), owned by the calling thread (`by=thread-<id>`, which `landing.history` shows) so a red reaches it. It answers the line it queued and how many the queue holds; `landing.queue` lists them all. A thread source is idempotent: a thread already queued or running returns that entry, and refuses with `IntegrationSourcePinConflict` when the queued one pins another commit; `expectedSourceCommit` pins the reviewed source. A revision of the line that names no `Work-Item`/`Work-Done` is stamped at landing with the work the calling thread is linked to (`workItems`); when neither the revisions nor the thread name any work, it still queues and `warning` says how to link it. A revision is refused and nothing queued for an unmergeable commit, a bookmark origin does not have, or a red preflight stamp. Runs only when the person asked.',
  input: LandingEnqueueInput,
  output: LandingEnqueueOutput,
  error: LandingEnqueueError,
})

export const landingReorder = defineOperation({
  id: 'landing.reorder',
  kind: 'mutation',
  description:
    'Moves one queued line of the fleet landing queue in front of another (or to the top, when `before` is absent), under the same lock the scripts pop with, and answers the queue in its new order. A line the ledger alone holds (what `landing.enqueue` queues) moves by a `moved order=` ledger event the consumer takes it by; a running line cannot move. Runs only when the person asked.',
  input: Schema.Struct({
    ...onQueue,
    bookmark: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({ description: 'The queued line to move, by its bookmark.' }),
    before: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
        description: 'The bookmark of the line to move it in front of; absent puts it first.',
      }),
    ),
  }),
  output: Schema.Array(LandingQueueEntry),
  error: LandingError,
})

/**
 * Why a running line is withdrawn (lead, 2026-12-24). `hold`: it is wrong or unproven, so a green gate must not push it,
 * and a gate with no other line in it is stopped.
 * `replaced`: a corrected version is queued, so it may still land when its gate is green.
 */
export const withdrawWords = ['hold', 'replaced'] as const
export type WithdrawWord = (typeof withdrawWords)[number]

export const landingDrop = defineOperation({
  id: 'landing.drop',
  kind: 'mutation',
  description:
    'Removes one line from the fleet landing queue under the same lock the scripts pop with, and answers the queue that remains (a live gate is never pulled from under a line the consumer already popped). The line is also cancelled in the ledger, as `landq.sh cancel` does, so it is not listed again as a ledger-only line; a running one is withdrawn: no later gate takes it, a green gate lands it only when `withdraw` is `replaced`, and otherwise a gate with no other line in it is stopped, unless its push may have begun. Its commits stay listed as stopped and not on main (`landing.queue`, `open`) until main has them; `reason` gives them up instead. On a line its gate refused or a machine failed, there is only the work to give up, so `reason` is required. Runs only when the person asked.',
  input: Schema.Struct({
    ...onQueue,
    bookmark: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({ description: 'The line to drop, by its bookmark.' }),
    reason: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(400)).annotate({
        description: 'Why the work is given up. With it the line leaves the list; without it the line stays listed until main has its commits.',
      }),
    ),
    commit: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u)).annotate({
        description: 'With `reason`: close only this commit of a line that already stopped, and leave its other commits listed.',
      }),
    ),
    withdraw: Schema.optionalKey(
      Schema.Literals(withdrawWords).annotate({
        description:
          'For a line whose gate runs: `hold` (the default: it is wrong or unproven, so a green gate does not land it) or `replaced` (a corrected version is queued, so a green gate still lands it).',
      }),
    ),
  }),
  output: Schema.Array(LandingQueueEntry),
  error: LandingError,
})

const CloseCommit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u)).annotate({
  description: 'A commit id of the pull request, or of the commit on the base that holds it: 7 to 40 lowercase hex characters.',
})

/** How one commit of a pull request is covered when it is closed. */
const LandingCloseCommit = Schema.Struct({
  commit: Schema.String,
  coveredBy: Schema.Literals(['same-patch', 'merge', 'landedAs', 'leftOut']),
  as: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})

/** What `landing.closePullRequest` answers: the preview or the close, with each commit of the pull request and its coverage. */
const LandingClosePullRequestAnswer = Schema.Struct({
  number: Schema.Int,
  head: Schema.String,
  /** `preview` changes nothing; `closed` closed the pull request. */
  action: Schema.Literals(['preview', 'closed']),
  commits: Schema.Array(LandingCloseCommit),
})
export type LandingClosePullRequestAnswer = typeof LandingClosePullRequestAnswer.Type

export const landingClosePullRequest = defineOperation({
  id: 'landing.closePullRequest',
  kind: 'mutation',
  asksAs: { does: 'closes a pull request', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    'Closes a GitHub pull request only once nothing of it can be lost: it reads the pull request, fetches `refs/pull/<number>/head` into a private ref of the queue repository and reads its commits with `git log`, and requires every commit to be on the base (itself or the same patch), to be named in `landedAs` with a commit on the base that carries the mark of this pull request, or to be named in `leftOut` with a non-blank reason. A merge of the base into the branch counts as covered only when `git merge-tree --write-tree` of its parents gives the same tree. It refuses a draft, one already closed or merged, one GitHub does not answer for, a `landedAs` or `leftOut` commit that is not in the pull request, a `landedAs` commit not on the base or without the mark, and a pull request with a commit in none of the three, which it names. Without `confirm: true` it answers what it would do (a preview), changes nothing and asks nobody. With it, an agent’s call first asks a person, since the contributor sees the close on GitHub; then the pull request is read once more and, still ready with the same head, closed with `gh pr close`; it writes no comment. Runs only when the person asked.',
  input: Schema.Struct({
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The GitHub pull request number.' }),
    landedAs: Schema.optionalKey(
      Schema.Array(Schema.Struct({ commit: CloseCommit, as: CloseCommit }))
        .check(Schema.isMaxLength(200))
        .annotate({ description: 'Commits of the pull request that landed as another commit on the base, which carries this pull request’s mark.' }),
    ),
    leftOut: Schema.optionalKey(
      Schema.Array(Schema.Struct({ commit: CloseCommit, reason: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(400)) }))
        .check(Schema.isMaxLength(200))
        .annotate({ description: 'Commits of the pull request left out on purpose, each with a non-blank reason.' }),
    ),
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Must be true to close it; without it the answer is a preview and nothing changes.' })),
  }),
  output: LandingClosePullRequestAnswer,
  error: LandingError,
})

export const landingRequeue = defineOperation({
  id: 'landing.requeue',
  kind: 'mutation',
  asksAs: 'queues work for landing',
  description:
    'Queues a fleet line again by its bookmark, as `landq.sh enqueue` does: a new queued event in the ledger, owned by whoever queued the line last, so the consumer gates the branch’s current tip at the back of the line. A line already queued or running keeps its entry. Answers the queue as it now reads. Runs only when the person asked.',
  input: Schema.Struct({
    ...onQueue,
    bookmark: FleetBookmark.annotate({ description: 'The fleet branch to queue again, e.g. `l-r115-landq`.' }),
  }),
  output: Schema.Array(LandingQueueEntry),
  error: LandingError,
})

export const landingFleetSetup = defineOperation({
  id: 'landing.fleetSetup',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The fleet landing queue paths the setup form starts from: the `land-queue.txt` and `ledger.tsv` a detected landq.conf names (or the known defaults that exist beside the detected fleet folder), empty for either path nothing named; and the names of the other repositories’ queues (`integration-queue.queues`). Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ queue: Schema.String, ledger: Schema.String, queues: Schema.Array(Schema.String) }),
})

const LandingLogFile = Schema.Struct({
  /** The log file's name inside the gate's log directory (`lint.log`, `tests.log`…). */
  name: Schema.String,
  /** The end of the file, at most 4 000 characters. */
  text: Schema.String,
})

/** The refusal note and gate log a refused fleet line left on this host. */
export const LandingLogResult = Schema.Struct({
  note: Schema.String,
  gateDir: Schema.NullOr(Schema.String),
  files: Schema.Array(LandingLogFile),
  truncated: Schema.Boolean,
})
export type LandingLogResult = typeof LandingLogResult.Type

export const landingLog = defineOperation({
  id: 'landing.log',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The refusal note and gate log a refused fleet line left on this machine: the `refused/<bookmark>.txt` note beside the configured ledger, the `gate-logs/<ts>-<bookmark>` folder the note names, and the last 4 000 characters of the `.log` files it holds, the failed gate’s own log first. Read-only.',
  input: Schema.Struct({
    ...onQueue,
    bookmark: FleetBookmark.annotate({ description: 'The fleet bookmark the refusal note and gate log are named for, e.g. `intake/pr-36`.' }),
    gate: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/u)).annotate({
        description: 'The gate that failed (`lint`, `tests`, `fmt`…): its `<gate>.log` comes first when the folder holds it.',
      }),
    ),
  }),
  output: LandingLogResult,
  error: LandingError,
})

export const landingRefused = defineOperation({
  id: 'landing.refused',
  kind: 'query',
  description:
    'The fleet lines that are stuck refused: each bookmark with a refusal note in `refused/<bookmark>.txt` beside the configured queue, sorted, with the note’s path. Enqueuing the bookmark again, or its push, clears the note; `landing.log` reads one note and its gate log. Read-only.',
  input: Schema.Struct(onQueue),
  output: Schema.Array(Schema.Struct({ bookmark: Schema.String, note: Schema.String })),
  error: LandingError,
})

export const landingUnlock = defineOperation({
  id: 'landing.unlock',
  kind: 'mutation',
  asksAs: 'removes the lock of the landing queue',
  description:
    'Removes the fleet consumer lock (`consumer.lock`) when its owner is gone, unreachable or silent past the expiry limit, so the next consumer can take the lease; a live owner’s lock is left alone and named. Runs only when the person asked.',
  input: Schema.Struct(onQueue),
  output: Schema.Union([Schema.TaggedStruct('Unlocked', {}), Schema.TaggedStruct('Alive', { owner: Schema.String })]),
  error: LandingError,
})

/** One script the landing queue runs outside its checkout, and whether it is the versioned one. */
const LandingScript = Schema.Struct({
  /** The lander the copy is on; null for the launcher beside landq.conf, on this host. */
  host: Schema.NullOr(Schema.String),
  script: Schema.String,
  path: Schema.String,
  /** `own`: the host's land command runs a script this repository does not version, so nothing compares it. `unknown`: not read. */
  state: Schema.Literals(['current', 'outdated', 'missing', 'unreachable', 'unknown', 'own']),
  detail: Schema.NullOr(Schema.String),
})
export type LandingScript = typeof LandingScript.Type

export const landingScripts = defineOperation({
  id: 'landing.scripts',
  kind: 'query',
  description:
    'Each script the landing queue runs outside its checkout, compared by hash with the versioned one: the land script on every lander that may land, and the copy of `landq.sh` beside `landq.conf`. Says which machine is out of date; asks the landers over ssh, so it can take some seconds. Read-only.',
  input: Schema.Struct(onQueue),
  output: Schema.Array(LandingScript),
  error: LandingError,
})

const LandingScriptsInstalled = Schema.Struct({
  /** The scripts that were replaced or put in place: `host` is null for the launcher on this host. */
  installed: Schema.Array(Schema.Struct({ host: Schema.NullOr(Schema.String), path: Schema.String })),
  /** The out-of-date scripts left as they were, each with the reason. */
  skipped: Schema.Array(Schema.Struct({ host: Schema.NullOr(Schema.String), why: Schema.String })),
})
export type LandingScriptsInstalled = typeof LandingScriptsInstalled.Type

export const landingInstallScripts = defineOperation({
  id: 'landing.installScripts',
  kind: 'mutation',
  asksAs: 'installs the landing scripts',
  description:
    'Installs the versioned landing scripts wherever `landing.scripts` finds an old or missing copy, keeping each replaced file beside the new one as `.bak-<time>`. A lander with a gate running is left alone and named. The queue does the same by itself before each landing. Runs only when the person asked.',
  input: Schema.Struct({
    ...onQueue,
    hosts: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))).annotate({
        description: 'Only these landers, by their name in `landq.conf`. Default: every lander, and the launcher on this machine.',
      }),
    ),
  }),
  output: LandingScriptsInstalled,
  error: LandingError,
})

export const landingLanders = defineOperation({
  id: 'landing.landers',
  kind: 'query',
  description:
    'The configured fleet landers from `landq.conf`, in candidate order, each with its machine transport and what the ledger says it is doing now: `idle`, or `running` with the seq, bookmark and lane it holds. Read-only.',
  input: Schema.Struct(onQueue),
  output: Schema.Array(LandingLander),
  error: LandingError,
})

export const landingStats = defineOperation({
  id: 'landing.stats',
  kind: 'query',
  description:
    'Verdict counts over the newest settled verdicts of the fleet ledger (default 120): pushed, refused, host-failed and cancelled, plus the median gate time when the detail names one. Read-only.',
  input: Schema.Struct({
    ...onQueue,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
        description: `How many newest verdicts to count. Default ${ReadDefaults.statsLimit}.`,
      }),
    ),
  }),
  output: LandingStats,
  error: LandingError,
})

export const landingMain = defineOperation({
  id: 'landing.main',
  kind: 'query',
  description:
    'Whether main is red: the newest landed commit, `red` with its failing tests and static findings, `green` when every check ran on it, or `unknown` while no whole check has. Reads the queue machine’s own records; runs nothing. Read-only.',
  input: Schema.Struct(onQueue),
  output: LandingMain,
  error: LandingError,
})

export const landingWait = defineOperation({
  id: 'landing.wait',
  kind: 'query',
  description:
    'One fleet line’s settled verdict, by ledger number or bookmark, without blocking: the verdict row when it settled, else `pending` (with `known: false` when the ledger holds no such line), and the `landq.sh wait` exit code as `exitCode`: 0 pushed, 1 refused, 2 anything else. Read-only.',
  input: Schema.Struct({
    ...onQueue,
    seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The ledger number `landq.sh enqueue` printed.' })),
    bookmark: Schema.optionalKey(FleetBookmark.annotate({ description: 'The fleet bookmark of the line.' })),
  }).check(Schema.makeFilter(input => (input.seq === undefined) !== (input.bookmark === undefined) || 'name either seq or bookmark')),
  output: LandingWait,
  error: LandingError,
})

export const landingPlace = defineOperation({
  id: 'landing.place',
  kind: 'query',
  description:
    'Where a change stands in landing, by its branch, commit or change id: the commit on main that holds it, or the open landing lines that do, also when the lead landed it under another name (same patch or same titles). `commit` is null when the queue’s checkout knows no such name. Read-only.',
  input: Schema.Struct({
    ...onQueue,
    name: FleetBookmark.annotate({ description: 'A branch, a commit id or a jj change id.' }),
    commit: Schema.optionalKey(FleetBookmark).annotate({ description: 'The commit to follow once `name` is gone.' }),
  }),
  output: LandingPlace,
  error: LandingError,
})

const leaseNote =
  'A shared-store landing worker runs it (plans/work/shared-landing-store.md); refused unless the fleet setting `leases` is set. Runs only when the person or a landing worker asked.'

export const landingClaim = defineOperation({
  id: 'landing.claim',
  kind: 'mutation',
  description: `Claims up to \`max\` queued lines of the fleet landing queue for one machine on a lease that lasts \`leaseMillis\` from the store's clock, marking them running in the ledger. With \`seqs\`, exactly the lines among them still queued, in queue order, never topped up. An expired lease's lines are queued again first. ${leaseNote}`,
  input: Store.ClaimInput,
  output: Store.ClaimResult,
  error: LandingError,
})

export const landingRenew = defineOperation({
  id: 'landing.renew',
  kind: 'mutation',
  description: `Extends a live lease by \`leaseMillis\` from now; \`Lost\` once it expired and its lines went back to the queue. ${leaseNote}`,
  input: Store.RenewInput,
  output: Store.RenewResult,
  error: LandingError,
})

export const landingPushTurn = defineOperation({
  id: 'landing.pushTurn',
  kind: 'mutation',
  description: `Takes the one push turn for a live lease, answering the fence its settle must carry; \`Busy\` names the lease holding it. ${leaseNote}`,
  input: Store.PushTurnInput,
  output: Store.PushTurnResult,
  error: LandingError,
})

export const landingSettle = defineOperation({
  id: 'landing.settle',
  kind: 'mutation',
  description: `Ends a lease with the ledger rows of its lines, so a split batch can push some and refuse others: a line's last row decides it. \`pushed\` (needs the current fence) and \`refused\` end a line, \`host-failed\` queues it again, and so does a line without a row. \`Fenced\` or \`Lost\` means another lease owns the push now: do not report the push as this machine's. ${leaseNote}`,
  input: Store.SettleInput,
  output: Store.SettleResult,
  error: LandingError,
})

export const operations = [
  integrationsEnqueue,
  integrationsList,
  integrationsCancel,
  integrationsWatch,
  integrationsRetry,
  integrationsMove,
  integrationsDismiss,
  landingQueue,
  landingHistory,
  landingEntry,
  landingEnqueue,
  landingReorder,
  landingDrop,
  landingClosePullRequest,
  landingRequeue,
  landingFleetSetup,
  landingLog,
  landingLanders,
  landingScripts,
  landingInstallScripts,
  landingStats,
  landingMain,
  landingWait,
  landingPlace,
  landingRefused,
  landingUnlock,
  landingClaim,
  landingRenew,
  landingPushTurn,
  landingSettle,
] as const
