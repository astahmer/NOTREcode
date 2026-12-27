import { defineOperation } from '@notrecode/kernel/operation'
import { StatusRows } from '@notrecode/runtime-contracts/status-items'
import { Schema } from 'effect'
import { ReadError, StartedByInput } from './follow-contracts.ts'

/**
 * What a thread list row says about each thread, read for a whole page at once (DSH's thread list): the threads plugin
 * answers `unread` from the caller's place (`threads.seen`), and the plugins that own the other facts fill theirs in a
 * `finalize` of this operation — the agent loop the state and what it is doing, the inbox how many notices it holds for
 * the caller, processes its running jobs, delegation its subagents. A fact nobody fills keeps its default.
 */

const ThreadState = Schema.Literals(['idle', 'working', 'waiting', 'failed'])

/** What will wake a thread that runs nothing now: the words a row says, and when, for a clock. */
export const ThreadWake = Schema.Struct({
  /** What it waits for, in the armed trigger's own words (`PR acme/app#12 merged`). */
  on: Schema.String,
  /** When a clock fires it, epoch milliseconds; `null` for a wake on an event. */
  at: Schema.NullOr(Schema.Number),
  /** Why the wake it armed will never come (`the run it waited for ended without waking it`): only a message starts the thread again. Absent while one can come. */
  dead: Schema.optionalKey(Schema.String),
  /** The command it watches, for the details only: `on` says it in words. Absent for a wake on anything else. */
  detail: Schema.optionalKey(Schema.String),
})
export type ThreadWake = typeof ThreadWake.Type

export const ThreadFacts = Schema.Struct({
  thread: Schema.String,
  /** Someone else posted after the caller last read it. */
  unread: Schema.Boolean,
  /** `working` while a turn runs, `waiting` while one waits on a person, a timer, its background jobs or a free slot, `failed` when the last turn failed. */
  state: ThreadState,
  /** What the running turn is doing now, in a few words (`Thinking`, `Using fs.read`); `''` when nothing runs. */
  activity: Schema.String,
  /** The caller's unread inbox notices about the thread. */
  notified: Schema.Number,
  /** Background jobs the thread started that still run. */
  jobs: Schema.Number,
  /** Background CLI jobs the thread's latest run still waits on (`*.background` run in its named background wait); `0` when none. */
  backgroundJobs: Schema.Number,
  /**
   * What the run the thread waits on says it waits for (`Run the unit tests and 2 more background jobs`); `''` when no run
   * waits or it gave no reason.
   */
  waitReason: Schema.String,
  /** Subagents the thread delegated to. */
  subagents: Schema.Number,
  /** The caller pinned it (`threads.mark`). */
  pinned: Schema.Boolean,
  /** The caller marked it done, and nobody else posted since. */
  done: Schema.Boolean,
  /** The caller snoozed it until then; `null` when not snoozed or the time has passed. */
  snoozedUntil: Schema.NullOr(Schema.Number),
  /**
   * No write for the settle delay (`threads.settleAfterHours`, the delay `threads.housekeeping` reads), and not pinned:
   * the list draws it under Done without anyone marking it. A new message un-settles it.
   */
  settled: Schema.Boolean,
  /** The thread it was made from (`threads.link`: a subagent's, a handoff's), so the list nests it there. */
  parent: Schema.NullOr(Schema.String),
  /**
   * The parent is in another project than the thread, or only one of the two has a project; absent otherwise and from an
   * older server. A Boolean on purpose: the parent's project path never reaches a reader who cannot read the parent.
   */
  parentElsewhere: Schema.optionalKey(Schema.Literal(true)),
  /** No message yet: a draft the list groups apart. */
  empty: Schema.Boolean,
  /** The fleet worker its last turn was bound to; `''` when it ran here. */
  host: Schema.String,
  /**
   * The tool a run on the thread waits on the person for (`question`, `fs.write`), or `quota` while its turn waits for a
   * spent plan's reset (`resumesAt`): the list groups the row under Needs you. `''` when no run waits on either.
   */
  waitingOn: Schema.String,
  /** Its turn waits for a free slot (`runs.maxRunningTurns`) and nothing else of it works: `activity` says its place. */
  inLine: Schema.Boolean,
  /** When a turn blocked on quota (`waitingOn: 'quota'`) runs again on its own: the reset it waits for; `null` otherwise. */
  resumesAt: Schema.NullOr(Schema.Number),
  /**
   * The wake a subagent's thread is parked on (`waiting`, nothing running): the triggers plugin fills it. `null` when no
   * wake is armed, or a turn or its background jobs already say what the thread does.
   */
  wake: Schema.NullOr(ThreadWake),
  /**
   * When its latest work began: its latest turn's start, or for a thread that mirrors a CLI subagent the subagent's.
   * `null` when none is on record.
   */
  startedAt: Schema.NullOr(Schema.Number),
  /** When that work ended; `null` while it still runs, or when none is on record. */
  endedAt: Schema.NullOr(Schema.Number),
  /** The model the last turn ran, as `<provider>/<name>`; `''` while unknown. */
  model: Schema.String,
  /** The display name of the account the last turn was routed to; `''` when none. */
  account: Schema.String,
})
export type ThreadFacts = typeof ThreadFacts.Type

export const threadsFacts = defineOperation({
  id: 'threads.facts',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A thread list row's facts for up to 100 threads at once: unread for the caller, state and activity, the caller's notices, running jobs and subagents. Read-only.",
  input: Schema.Struct({ threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({ facts: Schema.Array(ThreadFacts) }),
  error: ReadError,
})

/**
 * How many threads each of the thread list's presets and sections holds for the caller, over every thread (not one
 * page). `working`, `answered` and the sections are counted from the one reading of `threads.placementFacts`; the agent
 * loop fills `attention` in a finalize. Pinned wins over done, so a thread is counted in one of them.
 */
export const ThreadCounts = Schema.Struct({
  all: Schema.Number,
  archived: Schema.Number,
  pinned: Schema.Number,
  done: Schema.Number,
  unread: Schema.Number,
  /** Unread threads where nothing runs any more: a finished turn's reply the caller has not read (a rail's badge). */
  answered: Schema.Number,
  /** The Needs you group's threads: `sections['needs-you'] + sections.failed`, the one number the tile and the phone bar show. */
  needsYou: Schema.Number,
  /** Threads whose state is `working`, at any depth: the Running filter's rows and `runs.statusLines`' "N running". A waiting thread is not working. This server's alone, as `inLine` and `waiting` are: other servers' are in `elsewhere`. */
  working: Schema.Number,
  /** Threads whose turn only waits for a free slot (`runs.maxRunningTurns`), at any depth. */
  inLine: Schema.Number,
  /** Threads that wait on anything else, at any depth: a person, a timer, their own background jobs. */
  waiting: Schema.Number,
  /** The same three for each paired server or sharing installation the other counts include, by name; one with none is left out. */
  elsewhere: Schema.Array(Schema.Struct({ name: Schema.String, working: Schema.Number, inLine: Schema.Number, waiting: Schema.Number })),
  /** Threads blocked on the caller: a turn waiting for an approval or a question waiting for an answer (Discord's mentions). */
  attention: Schema.Number,
  /**
   * The settle delay in milliseconds (`threads.settleAfterHours`): the list settles a row whose last write is older
   * between two reads, also a paired server's row its own server did not say settled.
   */
  settleAfter: Schema.Number,
  /** How long a wait lasts before its row leaves Running for Waiting, in milliseconds (`threads.waitingAfterMinutes`): the list moves it between two reads. */
  waitingAfter: Schema.Number,
  /**
   * Each section's rows over every unarchived thread, placed by the list's own rules (`thread-sections.ts`): subagents
   * nested under their parent and empty drafts are in no section.
   */
  sections: Schema.Struct({
    'needs-you': Schema.Number,
    pinned: Schema.Number,
    active: Schema.Number,
    waiting: Schema.Number,
    failed: Schema.Number,
    idle: Schema.Number,
    done: Schema.Number,
  }),
  /**
   * The subagents a turn works or waits on, at any depth, with their ancestors root first (at most 100, the ones that work
   * first): the list draws them under Active, where a folded or unloaded parent hid them.
   */
  activeSubagents: Schema.Array(Schema.Struct({ thread: Schema.String, ancestors: Schema.Array(Schema.String) })),
  /**
   * The threads `working` and `elsewhere` count as running, by name with their ancestors root first (at most 100): the
   * Running filter draws each of them, also one that stalled or sits on a page not loaded yet.
   */
  runningThreads: Schema.Array(Schema.Struct({ thread: Schema.String, ancestors: Schema.Array(Schema.String) })),
  /**
   * What each parent's subagents do, for the parents with one that moves: `working` and `asks` (for the person) below it
   * at any depth, and of its own subagents those `inLine` for a slot and those `waiting` on their own.
   */
  subagents: Schema.Array(Schema.Struct({ thread: Schema.String, working: Schema.Number, inLine: Schema.Number, waiting: Schema.Number, asks: Schema.Number })),
  /**
   * Set when `startedBy` was read: a server from before that field counts every creator's threads and says nothing, so
   * the one that asked leaves its counts out instead of adding threads nobody asked for.
   */
  narrowed: Schema.optionalKey(Schema.Literal(true)),
})
export type ThreadCounts = typeof ThreadCounts.Type

const countsLocalOnly = Schema.optionalKey(Schema.Boolean).annotate({
  description: "Only the threads this server holds: a paired server's and the ones shared from another installation are left out, as in `threads.list`.",
})

const CountsInput = Schema.Struct({
  project: Schema.optionalKey(Schema.String).annotate({ description: "A project's path; `''` counts the threads with no project." }),
  open: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Threads the caller has open: an empty one is drawn as a row of its section, not as a draft.',
  }),
  startedBy: Schema.optionalKey(StartedByInput),
  localOnly: countsLocalOnly,
})

export const threadsCounts = defineOperation({
  id: 'threads.counts',
  kind: 'query',
  exposure: ['ui'],
  description:
    "How many threads the caller's thread list holds per preset and section: all unarchived, archived, pinned, done (marked done, or settled: no write for the settle delay; never pinned), unread, answered (unread and nothing running: a reply the caller has not read), needsYou (the Needs you group: the waiting-on-the-caller and failed sections), working (a turn or its work runs now; a thread that waits is not counted), inLine (its turn waits for a free slot), waiting (on anything else), attention (waiting on the caller: an approval or a question), and each section's rows as the list places them (`sections`: subagents and empty drafts in none), and the subagents a turn works on at any depth with their ancestors (`activeSubagents`), the running threads by name (`runningThreads`, at most 100) and per parent (`subagents`). `project` counts that project's threads only, `startedBy` the threads those participants started, as `threads.list` reads it. With no `project`, the threads the list adds from paired servers and other installations' shares count too, unless `localOnly`; working, inLine and waiting stay this server's, with the others' by name in `elsewhere`. Read-only.",
  input: CountsInput,
  output: ThreadCounts,
  error: ReadError,
})

export const threadsCountsWatch = defineOperation({
  id: 'threads.countsWatch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    '`threads.counts` for the caller, then again after each burst of changes that can move it (a thread written, joined, archived, marked or read by the caller; a run starting, parking or settling), sent only when the counts moved. Read-only.',
  input: CountsInput,
  output: ThreadCounts,
  error: ReadError,
})

/**
 * A thread's derived facts moved for a reason outside its own rows (a review opened or was decided), so every open
 * list reads the drawn rows' facts again. Internal: the reviews plugin calls it, never the other way round.
 */
export const threadsFactsNotify = defineOperation({
  id: 'threads.factsNotify',
  kind: 'mutation',
  description:
    "Internal: tells every open list that a thread's derived facts moved (a review opened or was decided), so it reads them again. Nothing a person starts.",
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({}),
})

/** One event per thread whose facts moved, naming its id; empty after a lag, so every row reads again. */
export const threadsFactsChanges = defineOperation({
  id: 'threads.factsChanges',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    "Internal to the thread list: one event per thread whose derived facts moved for a reason outside the thread's own writes (empty `threadId` after a lag: read every row again). `threads.facts` is the read.",
  input: Schema.Struct({}),
  output: Schema.Struct({ threadId: Schema.String }),
  onGenerationChange: 'restart',
})

export const threadsCountsChanges = defineOperation({
  id: 'threads.countsChanges',
  kind: 'subscription',
  description:
    "Internal to `threads.countsWatch`: one element per change that can move the caller's counts; a plugin whose state the counts read (the agent loop's runs) merges its own changes in. Not exposed.",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  error: ReadError,
})

/**
 * A plugin's own question can hold a turn that goes on running (an agent waits for a yes on the owner's browser): no run
 * says so, and a thread list would go on reading the turn as working.
 */
export const threadsPersonWaits = defineOperation({
  id: 'threads.personWaits',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Each thread whose running turn waits for a person on a question of a plugin: the ones that wait when it opens, then one element as each starts or stops waiting. A thread list follows it to move the row at once. The threads plugin knows none; a plugin that asks merges its own in. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ threadId: Schema.String, waits: Schema.Boolean }),
  onGenerationChange: 'restart',
  error: ReadError,
})

/** Puts the caller's place at the end of every thread they have unread (the Unread preset's Mark all read); others' places stay. */
export const threadsMarkAllRead = defineOperation({
  id: 'threads.markAllRead',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Marks every thread the caller has unread as read, as the thread list's Mark all read does: the caller's own places, another reader's stay. `project` marks that project's threads only; without it the owner's paired servers mark theirs too, unless `localOnly`. Runs only when the user asked.",
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({ description: "A project's path; `''` marks the threads with no project." }),
    localOnly: Schema.optionalKey(Schema.Boolean).annotate({ description: "Only the threads this server holds, never a paired server's." }),
  }),
  output: Schema.Struct({ marked: Schema.Number }),
  error: ReadError,
})

/**
 * The facts the thread list places a row by (`thread-sections.ts`), for every unarchived thread at once: the threads
 * plugin answers its marks, parent, settle and messages in one read; the agent loop fills `state`, `waitingOn`, `inLine`, `empty`
 * and the turn's times from its runs, triggers the armed `wake`, delegation a mirrored CLI subagent's state, each in one
 * `finalize`. The one reading of a thread's state: `threads.counts` counts from it and delegation's subagent rows read it.
 */
export const PlacementFacts = ThreadFacts.mapFields(fields => ({
  thread: fields.thread,
  state: fields.state,
  pinned: fields.pinned,
  done: fields.done,
  snoozedUntil: fields.snoozedUntil,
  settled: fields.settled,
  parent: fields.parent,
  parentElsewhere: fields.parentElsewhere,
  empty: fields.empty,
  waitingOn: fields.waitingOn,
  inLine: fields.inLine,
  wake: fields.wake,
  backgroundJobs: fields.backgroundJobs,
  waitReason: fields.waitReason,
  startedAt: fields.startedAt,
  endedAt: fields.endedAt,
  /** The number of the thread's newest stored message, `0` when it has none: messages are only added, so the same number means the same messages. */
  newestSeq: Schema.Number,
}))
export type PlacementFacts = typeof PlacementFacts.Type

export const threadsPlacementFacts = defineOperation({
  id: 'threads.placementFacts',
  kind: 'query',
  description:
    "Internal to `threads.counts` and the subagent rows: every unarchived thread's placement facts (state, marks, settled, parent, empty, what it waits for, its latest turn's times), or only `project`'s, `startedBy`'s or `threads`' own, in one read per plugin. Not exposed. Read-only.",
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String),
    startedBy: Schema.optionalKey(StartedByInput),
    threads: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(1000))),
  }),
  output: Schema.Struct({ facts: Schema.Array(PlacementFacts) }),
  error: ReadError,
})

/** The threads among `threads` the caller may read: a count over the stored threads leaves the others out. */
export const threadsReadable = defineOperation({
  id: 'threads.readable',
  kind: 'query',
  description:
    'Internal to the counts of threads: of these thread ids, the ones the caller may read, in the same order. The threads plugin answers all of them; a plugin that decides who reads a thread takes the others out in a finalize. Not exposed.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String) }),
  output: Schema.Struct({ threads: Schema.Array(Schema.String) }),
  error: ReadError,
})

export const threadsAtWork = defineOperation({
  id: 'threads.atWork',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The threads that work or wait on this server now, for the status bar's list: those asking for the person first, then working, in line for a slot and waiting, each by its title with what it does or waits for, since when, its model and account, a subagent under its parent when both are in one group; last the runs that belong to no thread. With `includeFailed`, the threads whose last turn failed and nobody answered yet come too, in a `failed` group of their own, since a folded sidebar has no thread list to say so. The same threads `threads.counts` counts as working, inLine and waiting. Read-only.",
  input: Schema.Struct({
    includeFailed: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Add the threads whose last turn failed, and nobody marked done or answered since, in a `failed` group.',
    }),
  }),
  output: StatusRows,
  error: ReadError,
})

/** A fact with nothing known yet: what each contributing plugin starts from. */
export const emptyFacts = (thread: string): ThreadFacts => ({
  thread,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  resumesAt: null,
  wake: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/**
 * Sets the caller's own marks on a thread (DSH's Pin, Done, Snooze): each field given changes, the others stay. Done holds
 * until someone else posts in the thread; a snooze hides it from the active sections until the time. Marks are the
 * caller's: another reader's list is untouched.
 */
export const threadsMark = defineOperation({
  id: 'threads.mark',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Pins or unpins a thread, marks it done or not, snoozes it until a time (`snoozedUntil`, epoch ms; `null` wakes it) or marks it unread (`unread: true`) — the caller's own marks, as the thread list's row menu does. Runs only when the user asked.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    pinned: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Pin the thread (`true`) or unpin it (`false`).' }),
    done: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Mark the thread done (`true`) or not (`false`).' }),
    snoozedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)).annotate({
      description: 'Snooze the thread until this epoch time in ms; `null` wakes it.',
    }),
    /**
     * `true` moves the caller's place back before the newest message someone else posted (DSH's Mark unread); `false` does
     * nothing. A Boolean, not `true`-only: a generated command read that as the confirm, so `--yes` marked a thread unread.
     */
    unread: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Mark the thread unread for the caller.' }),
  }),
  output: Schema.Struct({ thread: Schema.String, pinned: Schema.Boolean, done: Schema.Boolean, snoozedUntil: Schema.NullOr(Schema.Number) }),
  error: ReadError,
})
