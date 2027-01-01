import { defineOperation } from '@notrecode/kernel/operation'
import { Option, Schema } from 'effect'

/**
 * Leftover state an owner contributes per kind: `<kind>:<key>` names one item, and the owner is the plugin whose
 * operations list, inspect and remove it. Two operations, never one with a mode: `leftovers.scan` is a read (an agent
 * calling `leftovers.list` must never hit a mutation guard) and `leftovers.reap` is the write.
 */

/** `<kind>:<key>`, the kind being a short lowercase word a plugin contributes under (`run`, `artifact`, `jj-workspace`). */
export const LeftoverId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*:.+$/))
export type LeftoverId = typeof LeftoverId.Type

/**
 * Who started a thing an owner records, so a leftover can name its owner and say when that owner is gone: the thread
 * whose work it serves, the participant that asked for it, whether a test run started it, and when. Every field is
 * recorded where the thing is started, never guessed later: the owner is written by the plugin that creates the record
 * (a supervisor start, a thread workspace), and a record that predates ownership carries `owner: null`.
 */
export const LeftoverOwner = Schema.Struct({
  /** The thread whose work it serves; null when it serves no thread (an installation-wide daemon). */
  thread: Schema.NullOr(Schema.String),
  /** The participant that ordered it (a person, an agent, a bot), or null when the record names only its thread. */
  by: Schema.NullOr(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  /** True when a test run started it: no person, agent or provider is waiting for it. */
  test: Schema.Boolean,
  /** The pid of the process that owns it (a test run, a person's CLI), or null when the owner is not a process. */
  pid: Schema.NullOr(Schema.Int),
  /** Epoch milliseconds the owner was recorded. */
  since: Schema.Int,
})
export type LeftoverOwner = typeof LeftoverOwner.Type

/** What a thread's cleanup does with one row, in the words the Clean-up card draws. */
const LeftoverPlan = Schema.Struct({
  verb: Schema.Literals(['keep', 'run', 'turn-off', 'stop', 'delete']),
  /** The verb as a label: Keep, Run, Turn off, Stop, Delete. */
  label: Schema.String,
  /** Why it is kept, the call a step makes, what turning it off means, or what makes deleting it safe; null when the title says enough. */
  why: Schema.NullOr(Schema.String),
  /** How loud the verb reads: only a delete is `danger`, and what stays because it may hold work is `warning`. */
  tone: Schema.Literals(['danger', 'plain', 'warning']),
  /** Who started it, or null when the record names only its thread. */
  by: Schema.NullOr(Schema.String),
  /** `started by <name>` when the rows have several starters; null when one started all that name one (`plan.by` of the whole). */
  credit: Schema.NullOr(Schema.String),
})
export type LeftoverPlan = typeof LeftoverPlan.Type

/** One thing an owner lists as no longer useful, with what removing it does and why it cannot be removed yet. */
export const Leftover = Schema.Struct({
  /** `<kind>:<key>`; the key is the owner's own identity (a run id, a workspace path, a process name). */
  id: LeftoverId,
  /** The kind an owner contributes under, the same key `leftovers.scan` dispatched on. */
  kind: Schema.String,
  title: Schema.String,
  /** What it is and what removing it does, in one sentence. */
  detail: Schema.String,
  /** Epoch milliseconds it became a leftover, or null when the owner has no age. */
  since: Schema.NullOr(Schema.Int),
  /** False with a `blocker`: the owner refuses to remove it until the blocker is resolved. */
  removable: Schema.Boolean,
  /** Why it cannot be removed, and what to do: listed, never removed. */
  blocker: Schema.NullOr(Schema.String),
  /** Who started it, as the owner recorded it; null when the record predates ownership or names no owner. */
  owner: Schema.NullOr(LeftoverOwner),
  /**
   * True when the owner the record names is provably gone (its thread no longer exists or is archived, its pid is dead):
   * the leftover nobody will come back for, and the first thing to remove. `leftovers.list` judges it from
   * `leftovers.ownerGone`, so a scan answers `false` and a doubt is never reported as gone.
   */
  ownerGone: Schema.Boolean,
  /**
   * Every reason this leftover needs a decision, in precedence order: `in-use` > `unlanded` > `ignored-files` >
   * `pictures` > `unreadable`. Empty means safe. A row can be several at once, and `safe` is never a reason here: it is the absence
   * of one, so "select all safe" cannot sweep a copy that still holds work.
   */
  reasons: Schema.optionalKey(Schema.Array(Schema.Literals(['in-use', 'unlanded', 'ignored-files', 'pictures', 'unreadable']))).annotate({
    description: 'Every reason this leftover needs a decision; empty means safe. Derived by `leftovers.list`, never by an owner.',
  }),
  /** True when its checkout is already gone and its folder holds no file that lies nowhere else: removing it loses nothing. */
  gone: Schema.optionalKey(Schema.Boolean),
  /** The project the leftover belongs to (its absolute path), when its owner knows one. */
  project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The folder it owns, when it has one: the row's path, and the identity the Storage panel joins on. */
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** How many commits it holds that nothing durable keeps (`leftovers.inspect` lists them). */
  commits: Schema.optionalKey(Schema.Int),
  /** How many ignored files a delete would destroy. */
  ignoredFiles: Schema.optionalKey(Schema.Int),
  /**
   * Files it holds that no commit carries but that lie, byte for byte, in a folder outside it too: a save, or the project.
   * They keep nothing from being removed; `places` are those folders, saves first. Read again when it is removed.
   */
  saved: Schema.optionalKey(Schema.Struct({ count: Schema.Int, places: Schema.Array(Schema.String) })),
  /** How many pictures, recordings, pages, reports, patches and data files a delete would destroy. Left out once a person reviewed them long enough ago. */
  pictures: Schema.optionalKey(Schema.Int),
  /** What holds it right now (a turn, a supervised process), or null: fail-closed, an unknown holder is never null. */
  inUse: Schema.optionalKey(Schema.NullOr(Schema.Struct({ by: Schema.String, pid: Schema.NullOr(Schema.Int) }))),
  /** Why it cannot be decided yet, each with the one action that unblocks it. */
  blockers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        action: Schema.NullOr(Schema.Literals(['land', 'abandon', 'rescue', 'wait'])),
      }),
    ),
  ),
  /**
   * What it costs on disk, when known: a folder's walk (the Storage panel's answer) or a blob's own bytes. Null draws
   * `?`, never 0.
   */
  sizeBytes: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /**
   * For a row blocked only because its thread is still open: why it would stay even once that thread is archived, or null
   * when the cleanup would take it. Its owner says it; absent, `blocker` is the whole answer.
   */
  keptAfter: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What removing it does, in its owner's words, when its owner says it: the tool call a clean-up step makes. */
  action: Schema.optionalKey(Schema.String),
  /** The same in a few words, for a card's line: "no commit beyond main", "calls pr.close"; for a kept folder, the files that keep it. */
  brief: Schema.optionalKey(Schema.String),
  /** What the cleanup of its thread does with it, said by `leftovers.list` when it is narrowed to a thread. */
  plan: Schema.optionalKey(LeftoverPlan),
})
export type Leftover = typeof Leftover.Type

/** What every scan narrows by: a grace period, and one project when the caller named one. */
const Criteria = Schema.Struct({
  /** A leftover younger than this many days is left alone: the caller just stopped using it. */
  olderThanDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The project to scan, or null for every project this installation knows. */
  project: Schema.NullOr(Schema.String),
  /**
   * Only what this thread owns, at any age: the plan of that thread's cleanup. A row of a thread that is not gone is
   * listed and blocked, never removed. Absent or null scans every owner, behind the grace period.
   */
  thread: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/**
 * What an owner's scan or reap reports when its own operation failed: the seam carries one failure type, so
 * `leftovers.list` can name the kind that failed without hiding the others.
 */
export class LeftoverFailure extends Schema.TaggedError<LeftoverFailure>()('LeftoverFailure', {
  message: Schema.String,
  hint: Schema.optional(Schema.String),
}) {}

const FailureDetails = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  stderr: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeFailureDetails = Schema.decodeUnknownOption(FailureDetails)

/**
 * The message and recovery hint of any failure, as a `LeftoverFailure` an owner's contribution may fail with. A tagged
 * error without a `message` field (a failed git or jj command, a workspace in use) reads as an empty one, so its
 * command output or its tag names it instead.
 */
export const leftoverFailure = (error: unknown): LeftoverFailure => {
  const details: typeof FailureDetails.Type = Option.getOrElse(decodeFailureDetails(error), () => ({}))
  const message = [details.message, details.stderr?.trim(), details._tag].find(text => text !== undefined && text.length > 0) ?? String(error)
  return new LeftoverFailure(details.hint === undefined ? { message } : { message, hint: details.hint })
}

/** The outcome of asking to remove one id; `removed: false` always says why, and what to do next. */
export const Outcome = Schema.Struct({
  id: LeftoverId,
  removed: Schema.Boolean,
  message: Schema.String,
})
export type Outcome = typeof Outcome.Type

/**
 * The read half of the seam. Each owner contributes an `impl` matched on the kind key and lists only its own leftover
 * state; the operation is internal (`@notrecode` plugins call it, `leftovers.list` fans out over it).
 */
export const leftoversScan = defineOperation({
  id: 'leftovers.scan',
  kind: 'query',
  description:
    'Internal seam: lists the leftovers one kind of owner holds (processes, thread workspaces, parked runs, expired artifacts), narrowed by the same criteria leftovers.list passes. Owners contribute an implementation matched on the kind; leftovers.list fans out over the configured kinds. Read-only.',
  seam: true,
  input: Schema.Struct({ kind: Schema.String, ...Criteria.fields }),
  output: Schema.Array(Leftover),
  error: LeftoverFailure,
  matchKey: input => input.kind,
})

/**
 * The write half. An owner re-scans with the same criteria and removes only the ids that fresh scan still lists with
 * `removable: true`; a process is stopped through `processes.stop`, never by pid. Anything else is reported back, not
 * touched, so `leftovers.remove` can never be handed a guessed or stale id.
 */
export const leftoversReap = defineOperation({
  id: 'leftovers.reap',
  kind: 'mutation',
  description:
    'Internal seam: removes the ids of one leftover kind that a fresh scan with the same criteria still lists as removable. Every other id answers `{ removed: false, message }`; nothing is touched. Removal runs through each owner’s own operations (a process is stopped through processes.stop, never by pid). Runs only when the person asked.',
  seam: true,
  input: Schema.Struct({ kind: Schema.String, ids: Schema.Array(LeftoverId), ...Criteria.fields }),
  output: Schema.Array(Outcome),
  error: LeftoverFailure,
  matchKey: input => input.kind,
})
