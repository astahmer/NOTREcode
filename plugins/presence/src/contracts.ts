import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Presence: who is watching a thread now. A client that shows a thread sends `presence.watch` every `heartbeatMillis`;
 * each heartbeat renews one lease row that expires after `ttlMillis`. Nothing runs on a timer: an expired lease is
 * dropped by the next read or heartbeat. Agent runs active in the thread are listed from `runs.list`, without a write.
 *
 * `presence.get` (threads plugin) is a different, per-process signal: the open `messages.watch` subscriptions, which
 * the inbox uses to stay quiet. This plugin's leases are shared by every process on one database and every peer.
 */

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const ThreadRef = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
  description: 'The thread id. Omit inside a thread (an agent turn) to use the current one.',
})

/** What a watcher is: a person, a paired device, an agent turn, another installation, or a service (bot, webhook, …). */
export const WatcherKind = Schema.Literals(['human', 'device', 'agent', 'peer', 'service'])
export type WatcherKind = typeof WatcherKind.Type

/** How it watches: the client that sends the heartbeat. */
export const WatchVia = Schema.Literals(['web', 'cli', 'tui', 'mcp', 'agent', 'peer', 'other'])
export type WatchVia = typeof WatchVia.Type

const Session = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100))
const DisplayName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))

/**
 * Where an agent comes from (owner round 41): the machine that runs it and the person whose installation it works for.
 * Both are facts presence already holds — the host facts of the process that recorded the watcher, and the participant
 * whose chain the agent acts in (`onBehalfOf`, or the run's own `user`) — and both are words, never an id: a person
 * nobody could name leaves `owner` null rather than printing a raw id.
 */
const WatcherOrigin = Schema.Struct({
  /** The machine's own name as the OS reports it (`mac-1`), or the fleet worker a run was bound to; null when unknown. */
  machine: Schema.NullOr(Schema.String),
  /** The person whose installation it runs on, by name; `you` when that person is the one reading presence. */
  owner: Schema.NullOr(Schema.String),
})

/**
 * Where a watcher is inside the thread its lease watches: the panel kind and the message or tool call it is on. Scoped
 * to that thread, so the thread's read right is the one gate (D1); non-thread panels publish nothing in M1.
 */
const Focus = Schema.Struct({
  panel: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(40)).annotate({
    description:
      "The panel kind: `thread`, `plans`, `files`, `replay` while the thread replays (the anchor is the playhead's marker), or `tool` for an agent run's tool call (the anchor is the call id).",
  }),
  anchor: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))).annotate({
    description: 'The message or tool-call id the watcher is on; null when it is only in the panel.',
  }),
})

/**
 * Who an agent watcher is (D47): its agent's id, configured name, glyph (`''` for none, which draws the name's initials)
 * and tone slot (`null`: the reader picks one from the id). Read from the run's turn input and `agents.get`; an agent the
 * directory cannot answer keeps its id as its name, never a generic "Agent".
 */
export const AgentFace = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  glyph: Schema.String,
  tone: Schema.NullOr(Schema.Int),
  /**
   * The identity its face is (M35): `agent:<handle>@<installation did>`, as the participants plugin answers it (M33), so
   * a page can tell it is the agent its thread rows and mention chips draw. Absent when no participants plugin answers.
   */
  identity: Schema.optionalKey(Schema.String),
  /**
   * The agent a subagent run was started by (M35, its run's `parentRunId`): the face wears that agent's glyph, tone and
   * identity, and its tip says "<name> via <parent>". Absent for a top-level run or a child running as its parent.
   */
  via: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type AgentFace = typeof AgentFace.Type

export const Watcher = Schema.Struct({
  /** The participant id the kernel saw for the heartbeat (never taken from the input), or `run:<id>` for a run. */
  participant: Schema.String,
  kind: WatcherKind,
  via: WatchVia,
  /** One participant watching from two tabs or devices has two sessions; `watching` counts the participant once. */
  session: Schema.String,
  name: Schema.NullOr(Schema.String),
  /** The agent an `agent` watcher is, when its run or participant names one; null for people and other runs. */
  agent: Schema.NullOr(AgentFace),
  /** The agent run holding the thread, for `agent` watchers. */
  runId: Schema.NullOr(Schema.String),
  /** Where the watcher is in this thread; null when it publishes none or hid it (`presence.setVisibility`). */
  focus: Schema.NullOr(Focus),
  /** `lease`: a heartbeat; `subscription`: an open `messages.watch` in this process (threads plugin); `run`: an active run. */
  source: Schema.Literals(['lease', 'subscription', 'run']),
  since: Millis,
  seenAt: Millis,
  /** Milliseconds since the last heartbeat (since the run's last update for `run`). */
  ageMillis: Millis,
  /** Not seen for `staleAfterMillis`: listed until its lease expires, shown dimmed. */
  stale: Schema.Boolean,
  /**
   * What an agent run is doing now (owner round 40 council): `running`, or `waiting-approval` while a person must answer
   * it. Null for people, and for an agent whose run the reader cannot see.
   */
  activity: Schema.NullOr(Schema.Literals(['running', 'waiting-approval'])),
  /** Who this watcher's tab follows (a participant, or `run:<id>`), so the person followed can be told; null for nobody. */
  following: Schema.NullOr(Schema.String),
  /** Which machine and whose installation an agent runs on; null for people, and for an agent nothing could name. */
  origin: Schema.NullOr(WatcherOrigin),
  /**
   * This tab presents (M12, spotlight): everyone else on the thread is offered to follow it, never made to (D7). False for
   * a participant that hides where it is: hiding where ends presenting.
   */
  presenting: Schema.Boolean,
})
export type Watcher = typeof Watcher.Type

export const PresenceView = Schema.Struct({
  thread: Schema.String,
  /** `attended` when at least one person (not stale) watches; agents and services alone leave it `unattended`. */
  state: Schema.Literals(['attended', 'unattended']),
  /** Distinct participants watching, stale ones included. */
  watching: Count,
  watchers: Schema.Array(Watcher),
  /** The interval a client should heartbeat at, and how long one heartbeat counts. */
  heartbeatMillis: Millis,
  ttlMillis: Millis,
})
export type PresenceView = typeof PresenceView.Type

/** A heartbeat's answer: the view, whether it started a lease, and the caller's own lease. */
export const WatchAnswer = Schema.Struct({
  ...PresenceView.fields,
  /** True when this heartbeat started a lease (first one, or after the previous one expired). */
  joined: Schema.Boolean,
  /**
   * The caller's own lease, so a client can leave it out or mark it, and whether it presents: a tab that asked to present
   * and reads false was refused (a guest, hiding where, someone else presents) or lost it (taken over, hidden elsewhere).
   */
  self: Schema.Struct({ participant: Schema.String, session: Schema.String, presenting: Schema.Boolean }),
})
export type WatchAnswer = typeof WatchAnswer.Type

export class PresenceDenied extends Schema.TaggedError<PresenceDenied>()('PresenceDenied', {
  thread: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {}

export class PresenceInputInvalid extends Schema.TaggedError<PresenceInputInvalid>()('PresenceInputInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PresenceStorageFailure extends Schema.TaggedError<PresenceStorageFailure>()('PresenceStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const PresenceError = Schema.Union([PresenceDenied, PresenceInputInvalid, PresenceStorageFailure])

export const presenceWatch = defineOperation({
  id: 'presence.watch',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Heartbeat: mark the caller as watching a thread for `ttlMillis`, then return who watches it now. A client showing the thread sends it every `heartbeatMillis` of the answer. The caller is the authenticated participant, never a field. `session` tells two tabs or devices apart, `runId` names the agent run holding the thread. Readers of the thread only. Runs only when the user asked (opening the thread counts).',
  input: Schema.Struct({
    thread: Schema.optionalKey(ThreadRef),
    via: Schema.optionalKey(WatchVia),
    session: Schema.optionalKey(Session),
    name: Schema.optionalKey(DisplayName),
    runId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))),
    /** Where the caller is in this thread; omit to keep the last focus, null to clear it. A change announces itself. */
    focus: Schema.optionalKey(Schema.NullOr(Focus)),
    /** Who the caller's tab follows; omit to keep it, null for nobody. A change announces itself ("Bea is following you"). */
    following: Schema.optionalKey(
      Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))).annotate({
        description: 'Who the caller’s tab follows (a participant or `run:<id>`), so that person is told; omit to keep it, null for nobody.',
      }),
    ),
    /** Whether the caller's tab presents (M12); omit to keep it. A change announces itself; only a person sharing where presents. */
    presenting: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Whether the caller’s tab presents, so everyone else on the thread is offered to follow it; omit to keep it. Ignored (false) for an agent, a service or a guest, while the caller hides where it is, and while someone else presents on the thread unless `takeOver`.',
      }),
    ),
    /** With `presenting: true`, ends anyone else's presentation on the thread (one presenter at a time, M12). */
    takeOver: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'With `presenting: true`: take over from whoever else presents on the thread, whose presentation ends. Only after the person confirmed it.',
      }),
    ),
  }),
  output: WatchAnswer,
  error: PresenceError,
})

export const presenceList = defineOperation({
  id: 'presence.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    "Who is watching a thread now, and whether it is attended (a person watches) or unattended: heartbeat leases from every process and peer, this process's open thread views (`messages.watch`) and active agent runs, each with how, since when, the age of its last heartbeat and whether it is stale. Expired leases are left out (and deleted). Readers of the thread only. Read-only for the caller.",
  input: Schema.Struct({ thread: Schema.optionalKey(ThreadRef) }),
  output: PresenceView,
  error: PresenceError,
})

export const presenceLeave = defineOperation({
  id: 'presence.leave',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Stop watching a thread now instead of waiting for the lease to expire: removes the caller's lease for `session` (default session when omitted). Runs only when the user asked or closed the thread. Readers of the thread only.",
  input: Schema.Struct({ thread: Schema.optionalKey(ThreadRef), session: Schema.optionalKey(Session) }),
  output: Schema.Struct({ thread: Schema.String, left: Schema.Boolean }),
  error: PresenceError,
})

export const presenceChanged = defineOperation({
  id: 'presence.changed',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'Follow who watches a thread: the current view first, then a new view each time a watcher joins, leaves, expires or moves (its focus changes). Ends with PresenceDenied when the caller loses read access. Readers of the thread only.',
  input: Schema.Struct({ thread: ThreadRef }),
  output: PresenceView,
  error: PresenceError,
  onGenerationChange: 'restart',
})

const WhereShared = Schema.Boolean.annotate({ description: 'False hides where the caller is in every thread it watches; the caller still shows as watching.' })

/**
 * How agents show to the caller (M21): `grouped` (the default) folds two or more agents in "Here now" into one row,
 * `all` lists each agent on its own row, `hidden` leaves agents out of every presence answer the caller reads, except
 * an agent waiting for approval.
 */
export const AgentsChoice = Schema.Literals(['grouped', 'all', 'hidden']).annotate({
  description:
    'How agents show to the caller: grouped (two or more fold into one "N agents running" row), all (one row each), or hidden (left out of presence, except an agent waiting for the caller\'s approval).',
})
export type AgentsChoice = typeof AgentsChoice.Type

const Visibility = Schema.Struct({ where: WhereShared, agents: AgentsChoice })
const VisibilityInput = Schema.Struct({ where: Schema.optionalKey(WhereShared), agents: Schema.optionalKey(AgentsChoice) })

export const presenceSetVisibility = defineOperation({
  id: 'presence.setVisibility',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Show or hide where the caller is in the threads it watches: with `where: false` everyone else still sees it watching, but not the panel, message or tool call it is on. `agents` sets how agents show to the caller (grouped, all, or hidden except one waiting for approval); a field left out keeps its value. Stored per participant on the server, so it holds across tabs and devices. Runs only when the user asked.',
  input: VisibilityInput,
  output: Visibility,
  error: PresenceError,
})

export const presenceVisibility = defineOperation({
  id: 'presence.visibility',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: 'Whether the caller shares where it is in a thread (sharing is the default), and how agents show to it (grouped is the default). Read-only.',
  input: Schema.Struct({}),
  output: Visibility,
  error: PresenceError,
})

/** Where a followed participant is: the thread and focus of its latest move the caller may read, or nowhere. */
export const Whereabouts = Schema.Struct({
  participant: Schema.String,
  thread: Schema.NullOr(Schema.String),
  focus: Schema.NullOr(Focus),
})
export type Whereabouts = typeof Whereabouts.Type

export const presenceWhereabouts = defineOperation({
  id: 'presence.whereabouts',
  kind: 'subscription',
  exposure: ['default'],
  description:
    'Follow where one participant is (a person; an agent by its identity `agent:<handle>@<did>`, whichever of its runs is live, each tool call a move to that call; or `run:<id>` for one run): its latest move first, then each new one, across the threads the caller can read. A move in a thread the caller cannot read is skipped and never named; a participant that hides where it is, or watches nothing, is nowhere (`thread: null`); so is another installation’s agent, unless that installation shares a thread with the caller and answers where its agent is. Read-only.',
  input: Schema.Struct({
    participant: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
      description: 'The participant id to follow, an agent identity `agent:<handle>[@<did>]`, or `run:<id>`.',
    }),
    /**
     * Where an agent was followed from (M38): its runs in this thread are the ones followed, the next one included, so
     * following it from one thread never jumps to its work in another. Ignored for a person or a `run:<id>`.
     */
    thread: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: 'For an agent: follow only its runs in this thread.' }),
    ),
  }),
  output: Whereabouts,
  error: PresenceError,
  onGenerationChange: 'restart',
})

/** One face on a thread row: who, what it is (a person's circle, an agent's square, D45) and the name to show. */
export const RowWatcher = Schema.Struct({
  participant: Schema.String,
  kind: WatcherKind,
  /** The profile name, else the name its lease carries; null when nothing names it (the row shows the id's initials). */
  name: Schema.NullOr(Schema.String),
  /** The agent an `agent` watcher is (D47); null for people. */
  agent: Schema.NullOr(AgentFace),
  /** Where it is in the thread, as its lease says ("Here now" words it); null when it publishes none. */
  focus: Schema.optionalKey(Schema.NullOr(Focus)),
  /** The agent run an `agent` lease names, which a follow takes as `run:<id>` (D46); null otherwise. */
  runId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What that run is doing now, when the reader may see it; null for people and unread runs. */
  activity: Schema.optionalKey(Schema.NullOr(Schema.Literals(['running', 'waiting-approval']))),
  /** Present and true while this person types in the thread's composer (`presence.typing`): the row's typing dot. */
  typing: Schema.optionalKey(Schema.Boolean),
})
export type RowWatcher = typeof RowWatcher.Type

/** Who else is on one thread now, for its row in the thread list: at most `rowFaces` faces, and how many in all. */
export const ThreadPresence = Schema.Struct({
  thread: Schema.String,
  /** The thread's title as `threads.get` answers the caller; absent without a threads plugin. */
  title: Schema.optionalKey(Schema.String),
  /** Distinct participants on the thread besides the caller; past the faces listed, the row reads "+N". */
  watching: Count,
  watchers: Schema.Array(RowWatcher),
  /** How many of them type in its composer now (`presence.typing`); absent while nobody does. The typists are listed first. */
  typing: Schema.optionalKey(Count),
})
export type ThreadPresence = typeof ThreadPresence.Type

export const PresenceOverview = Schema.Struct({
  threads: Schema.Array(ThreadPresence),
  /** How agents show to the caller (`presence.setVisibility`): "Here now" folds them when grouped. */
  agents: Schema.optionalKey(AgentsChoice),
})
export type PresenceOverview = typeof PresenceOverview.Type

/** The faces one row shows at most (D42's three, then "+N"): the row is the quietest place presence draws. */
export const rowFaces = 3

export const presenceOverview = defineOperation({
  id: 'presence.overview',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'Follow who else is on each thread, for the thread list: every thread with a fresh lease the caller can read, most recently seen first, each with up to three faces and the count. Never the caller, never a thread the caller cannot read or this installation does not hold (it is not named), never a participant that hides where it is (`presence.setVisibility`), and no agent when the caller hides agents (unless it waits for approval): on a row, the thread is where one is. A new overview follows each join, leave, move or visibility change. Read-only.',
  input: Schema.Struct({}),
  output: PresenceOverview,
  error: PresenceError,
  onGenerationChange: 'restart',
})

/** One person or agent in "Here now": who, on which thread, and where in it, in words. */
export const HereEntry = Schema.Struct({
  participant: Schema.String,
  kind: WatcherKind,
  /** The name to show: the profile's or the agent's, else the participant id. */
  name: Schema.String,
  agent: Schema.NullOr(AgentFace),
  thread: Schema.String,
  /** The thread's title; its id without a threads plugin. */
  title: Schema.String,
  /** `reading`, `replaying`, `running a tool`, `waiting for approval`, a panel's name: where it is, as a reader says it. */
  place: Schema.String,
  /** Who a follow takes: the participant, or `run:<id>` for an agent's run (D46). */
  follow: Schema.String,
})
export type HereEntry = typeof HereEntry.Type

export const HereNow = Schema.Struct({ here: Schema.Array(HereEntry) })
export type HereNow = typeof HereNow.Type

export const presenceHere = defineOperation({
  id: 'presence.here',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who else is where now (the sidebar\'s "Here now"): each person, then each agent, with a fresh lease on a thread the caller can read, the thread\'s title and where in it they are. Never the caller, never a thread the caller cannot read or this installation does not hold, never a participant that hides where it is (`presence.setVisibility`), and no agent when the caller hides agents (unless it waits for approval). Read-only.',
  input: Schema.Struct({}),
  output: HereNow,
  error: PresenceError,
})

/** Who is typing (M18): the composer's keystrokes, never the text. */
export const presenceTyping = defineOperation({
  id: 'presence.typing',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Say the caller is typing in a thread's composer (`typing: true`, renewed while keys are pressed; it lapses `typingMillis` after the last one) or has stopped (`typing: false`, on send). `presence.overview` carries it to everyone else's row of the thread, never to the caller, and never for a participant that hides where it is. An agent is never typing: its call records nothing and answers `typing: false`. Readers of the thread only. Runs only as the user types.",
  input: Schema.Struct({ thread: Schema.optionalKey(ThreadRef), typing: Schema.Boolean }),
  output: Schema.Struct({
    thread: Schema.String,
    typing: Schema.Boolean.annotate({ description: 'Whether the caller now reads as typing; false for an agent.' }),
    typingMillis: Schema.Number.annotate({ description: 'How long one `typing: true` lasts without another.' }),
  }),
  error: PresenceError,
})

export const operations = [
  presenceWatch,
  presenceList,
  presenceLeave,
  presenceChanged,
  presenceSetVisibility,
  presenceVisibility,
  presenceWhereabouts,
  presenceOverview,
  presenceHere,
  presenceTyping,
]
