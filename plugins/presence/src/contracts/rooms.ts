import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PresenceStorageFailure, PresenceDenied, PresenceInputInvalid } from './heartbeat.ts'

/**
 * Presence rooms (plan 36, slice P1a): one channel that shows who is in a room and the value each one sends (a caret,
 * a point on a board, a selected card). A value is never stored: it lives in memory while its connection is in the room
 * and leaves with the connection. The room kind's Schema checks each value; an undeclared kind takes a point or null.
 */

const Part = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Session = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100))

export const Room = Schema.Struct({
  scope: Part.annotate({ description: 'What kind of surface the room is, such as `thread`, `panel` or `draft`.' }),
  owner: Part.annotate({ description: 'The thread whose read right gates the room: a caller who may not read it is refused.' }),
  kind: Part.annotate({
    description: 'The room kind. A plugin declares it with its value Schema (`presence.room.kinds`); an undeclared kind takes a point {x, y} or null.',
  }),
  id: Part.annotate({ description: 'Which room of that kind this is.' }),
})
export type Room = typeof Room.Type

/** One connection in a room: a participant's tab (`session`) and the value it sends, null when it sends none. */
export const RoomPerson = Schema.Struct({
  participant: Schema.String,
  kind: Schema.optionalKey(Schema.Literal('agent')),
  name: Schema.optionalKey(Schema.String),
  session: Schema.String,
  value: Schema.NullOr(Schema.Json),
})
export type RoomPerson = typeof RoomPerson.Type

export const RoomState = Schema.Struct({ room: Room, people: Schema.Array(RoomPerson) })
export type RoomState = typeof RoomState.Type

const SessionField = Schema.optionalKey(Session).annotate({
  description: 'Tells tabs and devices of one participant apart; omit for the default session.',
})

export class PresenceValueRefused extends Schema.TaggedError<PresenceValueRefused>()('PresenceValueRefused', {
  kind: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const RoomError = Schema.Union([PresenceStorageFailure, PresenceDenied, PresenceInputInvalid, PresenceValueRefused])

export const presenceRoomJoin = defineOperation({
  id: 'presence.room.join',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Join a presence room: the caller shows in it with `value` (omit for none) until it leaves. The value is never stored. Readers of the room's owner only. Runs only when the person asked (opening the surface counts).",
  input: Schema.Struct({
    room: Room,
    session: SessionField,
    value: Schema.optionalKey(Schema.Json).annotate({ description: 'What the caller shows now, checked by the room kind; omit for none.' }),
  }),
  output: RoomState,
  error: RoomError,
})

export const presenceRoomSet = defineOperation({
  id: 'presence.room.set',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Replace the caller's value in a room it joined, whole. Sends are coalesced: one pending value per connection, at most the room kind's `maxPerSecond` (the last value always goes out). Refused when the value does not match its room kind. Readers of the room's owner only. Runs only when the person acts in the room.",
  input: Schema.Struct({ room: Room, session: SessionField, value: Schema.Json }),
  output: RoomState,
  error: RoomError,
})

export const presenceRoomLeave = defineOperation({
  id: 'presence.room.leave',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Leave a presence room: the caller's value goes with it, and everyone else watching the room sees it at once. Readers of the room's owner only. Runs only when the person leaves or closes the surface.",
  input: Schema.Struct({ room: Room, session: SessionField }),
  output: RoomState,
  error: RoomError,
})

export const presenceRoomBroadcast = defineOperation({
  id: 'presence.room.broadcast',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Send a short JSON event to other connections watching a joined room. Only readers of the owner may send. Runs only when the person asked.',
  input: Schema.Struct({ room: Room, session: SessionField, event: Schema.Json }),
  output: Schema.Void,
  error: RoomError,
})

export const RoomUpdate = Schema.Struct({
  ...RoomState.fields,
  event: Schema.optionalKey(Schema.Struct({ participant: Schema.String, session: Session, payload: Schema.Json })),
})
export type RoomUpdate = typeof RoomUpdate.Type

export const presenceRoomWatch = defineOperation({
  id: 'presence.room.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    "Follow a presence room: who is in it now and each one's value, first, then a new list each time someone joins, leaves or changes a value. Live updates also carry events from other sessions, without replay. Ends with PresenceDenied when the caller loses read access to the room's owner. Read-only.",
  input: Schema.Struct({ room: Room, session: SessionField }),
  output: RoomUpdate,
  error: RoomError,
  onGenerationChange: 'restart',
})

const RoomKind = Schema.Struct({
  kind: Part,
  /** The id of the plugin that declares it. */
  plugin: Schema.NonEmptyString,
  /** What a value of this kind is, in words, for the refusal to name. */
  expects: Schema.NonEmptyString,
  maxPerSecond: Schema.Int.check(Schema.isGreaterThan(0)),
})

export const presenceRoomKinds = defineOperation({
  id: 'presence.room.kinds',
  kind: 'query',
  exposure: ['default'],
  description: 'Lists the room kinds plugins declare: the plugin that owns each, what its values are and how fast each may send. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(RoomKind),
})

/**
 * Asks the plugin that declares a room kind whether a value fits it. Internal: the room operations call it, nobody else
 * does. A value left out (`undefined`) is taken as it is: a join without one.
 */
export const presenceRoomCheck = defineOperation({
  id: 'presence.room.check',
  kind: 'query',
  description: 'Says whether a value fits its room kind, what it takes in words and how fast the kind may send. Read-only.',
  input: Schema.Struct({ kind: Part, event: Schema.optionalKey(Schema.Json), value: Schema.optionalKey(Schema.Json) }),
  output: Schema.Struct({
    accepted: Schema.Boolean,
    expects: Schema.String,
    maxPerSecond: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  matchKey: input => input.kind,
})

/** The room operations, for the plugin's list of operations. */
export const roomOperations = [
  presenceRoomBroadcast,
  presenceRoomJoin,
  presenceRoomSet,
  presenceRoomLeave,
  presenceRoomWatch,
  presenceRoomKinds,
  presenceRoomCheck,
] as const
