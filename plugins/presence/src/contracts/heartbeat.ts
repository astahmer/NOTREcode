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

/**
 * Who presence says a participant is (PR #82 review 2, point 3; D186, PROPOSED): this installation's participant by its
 * id, another installation's (the kernel's `installation`, set by federation) by `JSON.stringify([installation, id])`,
 * as the inbox keys a peer's recipient and the kernel a peer's idempotency. Each status, lease (its focus, whom its tab
 * follows, when it was last seen) and typing flag is stored under it, and each answer names the person by it, so another
 * installation's `alice` is never this installation's `alice`.
 */
export const presenceIdOf = (who: { readonly id: string; readonly installation?: string | null | undefined }): string =>
  who.installation === undefined || who.installation === null ? who.id : JSON.stringify([who.installation, who.id])

const decodePeerKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))

/** Reading a `presenceIdOf` key back. */
export class PresenceKey {
  /** The installation and id a key names, or undefined for this installation's participant (or a run). */
  static readonly peerOf = (participant: string): { readonly installation: string; readonly id: string } | undefined => {
    if (!participant.startsWith('[')) return undefined
    const decoded = decodePeerKey(participant)
    return decoded._tag === 'Some' ? { installation: decoded.value[0], id: decoded.value[1] } : undefined
  }

  /**
   * The id `participants.resolve` names a watcher by: its own, or another installation's person's id when it is a
   * `did:`, the same person everywhere. Another installation's other ids name nobody here: its `alice` is not ours.
   */
  static readonly profileIdOf = (participant: string): string | undefined => {
    const peer = PresenceKey.peerOf(participant)
    if (peer === undefined) return participant
    return peer.id.startsWith('did:') ? peer.id : undefined
  }
}

/** Shared with `views.ts`; the `contracts` barrel does not re-export it. */
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const ThreadRef = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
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
export const Focus = Schema.Struct({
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
  /**
   * The participant the kernel saw for the heartbeat (never taken from the input), as `presenceIdOf` names it: another
   * installation's by `JSON.stringify([installation, id])`. `run:<id>` for a run.
   */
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
  /**
   * Set on the reader's own watchers only, while it is Invisible (M75): nobody else reads them at all, so the reader's page
   * marks itself and keeps its composer to itself. Absent for every other watcher.
   */
  invisible: Schema.optionalKey(Schema.Boolean),
  /**
   * This person chose "Don't show when I'm idle" (M75): its `stale` reads false and its `ageMillis` 0 for everyone else,
   * so a client never fades it nor ages it out. Absent for everyone else, and on the person's own watchers.
   */
  hidesIdle: Schema.optionalKey(Schema.Boolean),
})
export type Watcher = typeof Watcher.Type

export const PresenceView = Schema.Struct({
  thread: Schema.String,
  /** `attended` when at least one person (not stale) watches; agents and services alone leave it `unattended`. */
  state: Schema.Literals(['attended', 'unattended']),
  /** Distinct participants watching, stale ones included. */
  watching: Count,
  watchers: Schema.Array(Watcher),
  /**
   * The caller as `watchers` names it (`presenceIdOf`): on a thread another installation hosts, the page's person is that
   * installation's key for them, never their bare id, so a page finds its own entry by this. Absent from an older server.
   */
  you: Schema.optionalKey(Schema.String),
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

export const PresenceError = Schema.Union([PresenceDenied, PresenceInputInvalid, PresenceStorageFailure])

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
    /**
     * This lease shows to its holder only (M75): another installation forwarding a heartbeat for a person who chose
     * Invisible there. A person's own Invisible needs no flag: the server stores it (`presence.setStatus`).
     */
    invisible: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'True when this heartbeat must show to nobody but the caller (an installation forwarding for an Invisible person); omit for a normal lease. Each heartbeat sets it again.',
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
