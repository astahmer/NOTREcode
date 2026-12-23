import { Option, Schema } from 'effect'

/**
 * The warm-session lines that move a message: a result names the messages it answered (`user_message_uuids`; a
 * background task's wake names none), and `command_lifecycle` says one of them started (claude 2.1.332, recorded).
 */
const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal('result'), user_message_uuids: Schema.optionalKey(Schema.Array(Schema.String)) }),
      Schema.Struct({ type: Schema.Literal('command_lifecycle'), command_uuid: Schema.String, state: Schema.String }),
      Schema.Struct({ type: Schema.Literal('assistant'), parent_tool_use_id: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      Schema.Struct({
        type: Schema.Literal('system'),
        subtype: Schema.String,
        task_id: Schema.optionalKey(Schema.String),
        tasks: Schema.optionalKey(Schema.Array(Schema.Struct({ task_id: Schema.String }))),
        /** A command a subagent started (`local_bash`): its end is the subagent's to read, never the session's turn. */
        owned_by_subagent: Schema.optionalKey(Schema.Boolean),
      }),
    ]),
  ),
)

/** The one reader of a warm session's JSON lines: which line it is, and the messages that line names. */
export class SessionLines {
  /** The line a text is, or `none` when the CLI wrote a shape this build does not read. */
  static readonly decode = decodeLine

  /** The messages a warm-session line names: the one a `command_lifecycle` moves, or the ones a result answered. */
  static readonly uuidsNamed = (text: string): ReadonlyArray<string> => {
    const line = decodeLine(text)
    if (Option.isNone(line)) return []
    if (line.value.type === 'command_lifecycle') return [line.value.command_uuid]
    if (line.value.type === 'result') return line.value.user_message_uuids ?? []
    return []
  }
}
