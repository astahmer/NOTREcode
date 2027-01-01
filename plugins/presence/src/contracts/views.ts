import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { AgentFace, Count, Focus, PresenceError, PresenceView, presenceLeave, presenceList, presenceWatch, ThreadRef, WatcherKind } from './heartbeat.ts'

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

/**
 * Who sees the caller at all (M75): `visible` (the default), `hide-where` (seen watching, never where: the same choice as
 * `where: false`), or `invisible` (in no presence read anyone else makes; the caller still sees everyone, and what it does
 * stays authored as it).
 */
export const PresenceStatus = Schema.Literals(['visible', 'hide-where', 'invisible']).annotate({
  description:
    'visible (others see you watching and where), hide-where (others see you watching, never where), or invisible (others see no presence of you at all: no avatar, no reading mark, no typing, not in Here now, cannot be followed).',
})
export type PresenceStatus = typeof PresenceStatus.Type

const ShowIdle = Schema.Boolean.annotate({
  description: 'False keeps the caller present for others but never faded nor "away N min" while it is idle; true (the default) shows idle as before.',
})

const Visibility = Schema.Struct({
  /** Whether others see where the caller is: false while `hide-where` or `invisible`. */
  where: WhereShared,
  agents: AgentsChoice,
  status: PresenceStatus,
  showIdle: ShowIdle,
})
export type Visibility = typeof Visibility.Type
const VisibilityInput = Schema.Struct({ where: Schema.optionalKey(WhereShared), agents: Schema.optionalKey(AgentsChoice) })

export const presenceSetVisibility = defineOperation({
  id: 'presence.setVisibility',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Show or hide where the caller is in the threads it watches: with `where: false` everyone else still sees it watching, but not the panel, message or tool call it is on. `agents` sets how agents show to the caller (grouped, all, or hidden except one waiting for approval); a field left out keeps its value. Stored per participant on the server, so it holds across tabs and devices. Runs only when the person asked.',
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

export const presenceSetStatus = defineOperation({
  id: 'presence.setStatus',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Set who sees the caller: `visible`, `hide-where` (seen watching, never where) or `invisible` (no avatar, reading mark, typing flag, Here now entry or follow anywhere, for anyone else, including other installations; the caller still sees everyone). `showIdle: false` keeps the caller present but never idle for others. A field left out keeps its value; stored per participant on the server, so it holds across tabs, devices and terminals. Runs only when the person asked.',
  input: Schema.Struct({ status: Schema.optionalKey(PresenceStatus), showIdle: Schema.optionalKey(ShowIdle) }),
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
      description:
        'The participant to follow as presence names it (another installation’s person is `["<installation>","<id>"]`), an agent identity `agent:<handle>[@<did>]`, or `run:<id>`.',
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
    "Say the caller is typing in a thread's composer (`typing: true`, renewed while keys are pressed; it lapses `typingMillis` after the last one) or has stopped (`typing: false`, on send). `presence.overview` carries it to everyone else's row of the thread, never to the caller, and never for a participant that hides where it is. An agent is never typing, nor is a page a program drives: the call records nothing and answers `typing: false`. Readers of the thread only. Runs only when the person types or stops.",
  input: Schema.Struct({ thread: Schema.optionalKey(ThreadRef), typing: Schema.Boolean }),
  output: Schema.Struct({
    thread: Schema.String,
    typing: Schema.Boolean.annotate({ description: 'Whether the caller now reads as typing; false for an agent and for a page a program drives.' }),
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
  presenceSetStatus,
  presenceWhereabouts,
  presenceOverview,
  presenceHere,
  presenceTyping,
]
