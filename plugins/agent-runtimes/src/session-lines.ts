import { Option, Schema } from 'effect'

/**
 * The warm-session lines that move a message: a result names the messages it answered (`user_message_uuids`; a
 * background task's wake names none), and `command_lifecycle` says one of them started (claude 2.1.332, recorded).
 */
const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal('result'),
        user_message_uuids: Schema.optionalKey(Schema.Array(Schema.String)),
        /** Why the turn ended: `aborted_tools` or `aborted_streaming` for one an interrupt cut. */
        terminal_reason: Schema.optionalKey(Schema.String),
      }),
      Schema.Struct({ type: Schema.Literal('command_lifecycle'), command_uuid: Schema.String, state: Schema.String }),
      Schema.Struct({
        type: Schema.Literal('control_response'),
        response: Schema.Struct({
          subtype: Schema.String,
          request_id: Schema.String,
          error: Schema.optionalKey(Schema.String),
          response: Schema.optionalKey(Schema.Struct({ cancelled: Schema.optionalKey(Schema.Boolean), message_uuid: Schema.optionalKey(Schema.String) })),
        }),
      }),
      Schema.Struct({ type: Schema.Literal('assistant'), parent_tool_use_id: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      Schema.Struct({
        type: Schema.Literal('system'),
        subtype: Schema.String,
        task_id: Schema.optionalKey(Schema.String),
        /** What a started task is, in the few words its caller gave it (`Run the unit tests`). */
        description: Schema.optionalKey(Schema.String),
        task_type: Schema.optionalKey(Schema.String),
        tasks: Schema.optionalKey(
          Schema.Array(Schema.Struct({ task_id: Schema.String, description: Schema.optionalKey(Schema.String), task_type: Schema.optionalKey(Schema.String) })),
        ),
        /** A command a subagent started (`local_bash`): its end is the subagent's to read, never the session's turn. */
        owned_by_subagent: Schema.optionalKey(Schema.Boolean),
        /** The call that started a task. */
        tool_use_id: Schema.optionalKey(Schema.String),
        /** How a task ended (`task_notification`): `completed`, `failed` or `stopped`. */
        status: Schema.optionalKey(Schema.NullOr(Schema.String)),
        summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
        /** What a `task_updated` changes: a command that moved to the background says so here. */
        patch: Schema.optionalKey(Schema.Struct({ is_backgrounded: Schema.optionalKey(Schema.Boolean) })),
      }),
    ]),
  ),
)

/** Where a UUID says its version: `4` for every thread message, `8` (RFC 9562, free for its maker) once it is taken now. */
const versionAt = 14
const versioned = (uuid: string, version: string) => `${uuid.slice(0, versionAt)}${version}${uuid.slice(versionAt + 1)}`
/** The versions a message's names carry, in the order they are used: its own, then one more for each time it is sent again. */
const nameVersions = ['4', '8', '7', '6', '5', '3', '2', '1']

/**
 * The second name a message goes to the CLI under when a person takes it now: a withdrawn message sent again under its
 * own name is dropped (`interrupt-with-second-same-uuid`, claude 2.1.332 and 2.1.346). It is made from the message's own
 * id, so any reader, one started after a restart included, knows the message without a table.
 */
const takenNow = (uuid: string) => versioned(uuid, '8')
const ownId = (uuid: string) => (uuid.length === 36 && uuid.charAt(13) === '-' && nameVersions.includes(uuid.charAt(versionAt)) ? versioned(uuid, '4') : uuid)

/** Whether a result ends a turn that an interrupt cut. */
const aborted = (line: { readonly terminal_reason?: string }) => line.terminal_reason?.startsWith('aborted') === true

/** A line with each message it names under the thread's own id. */
const decodeOwn = (text: string) =>
  Option.map(decodeLine(text), line => {
    if (line.type === 'command_lifecycle') return { ...line, command_uuid: ownId(line.command_uuid) }
    if (line.type === 'result' && line.user_message_uuids !== undefined) return { ...line, user_message_uuids: line.user_message_uuids.map(ownId) }
    return line
  })

/** What a warm session's line says, as this build reads it. */
export type SessionLine = Option.Option.Value<ReturnType<typeof decodeOwn>>

/** The messages a line names: the one a `command_lifecycle` moves, or the ones a result answered. */
const named = (line: SessionLine): ReadonlyArray<string> => {
  if (line.type === 'command_lifecycle') return [line.command_uuid]
  if (line.type === 'result') return line.user_message_uuids ?? []
  return []
}

/** The message a line gives back to the server (`cancel_async_message`). */
const givenBack = (line: SessionLine): string | undefined =>
  line.type === 'control_response' && line.response.response?.cancelled === true ? line.response.response.message_uuid : undefined

/** The one reader of a warm session's JSON lines: which line it is, and the messages that line names. */
export class SessionLines {
  /** The line a text is, or `none` when the CLI wrote a shape this build does not read. */
  static readonly decode = decodeOwn

  /** Whether the CLI only said it is still there: claude prints one about every half minute with nothing to do. */
  static readonly keepsAlive = (text: string): boolean => /^\s*\{\s*"type"\s*:\s*"keep_alive"/.test(text)

  /** The name a message is sent again under when it is taken now. */
  static readonly takenNow = takenNow

  /** The messages a warm-session line names, read from its text. */
  static readonly uuidsNamed = (text: string): ReadonlyArray<string> => Option.match(decodeOwn(text), { onNone: () => [], onSome: named })

  /** `uuidsNamed` of a line already decoded. */
  static readonly named = named

  static readonly givenBack = givenBack

  /** The thread's own id of a message, from any of its names. */
  static readonly ownId = ownId

  /** Whether a result ends a turn that an interrupt cut. */
  static readonly aborted = aborted

  /** The names a message may be sent under, its own first: claude drops a line whose name it already read. */
  static readonly names = (uuid: string): ReadonlyArray<string> => nameVersions.map(version => versioned(uuid, version))

  /** What every name of a message ends with. */
  static readonly nameEnd = (uuid: string): string => uuid.slice(versionAt + 1)
}
