import { Option, Schema } from 'effect'

const SkillRead = Schema.Struct({
  type: Schema.Literal('tool_call'),
  callId: Schema.String,
  operationId: Schema.Literal('skills.get'),
  input: Schema.Struct({ name: Schema.String }),
})
const decodeSkillRead = Schema.decodeUnknownOption(Schema.fromJsonString(SkillRead))
// The wire spells it `is_error`, as Claude Code's stream-json does.
const ToolResult = Schema.Struct({ type: Schema.Literal('tool_result'), callId: Schema.String, is_error: Schema.Boolean })
const decodeToolResult = Schema.decodeUnknownOption(Schema.fromJsonString(ToolResult))

/**
 * The skills a turn loaded with `skills.get`, from its `tool_call` lines, in order, each once. A call whose
 * `tool_result` is an error (no such skill) loaded nothing; a call the turn ended before answering counts as asked.
 */
export const skillsLoadedOf = (lines: ReadonlyArray<string>) => {
  const failed = new Set(lines.flatMap(line => Option.toArray(Option.filter(decodeToolResult(line), result => result.is_error))).map(result => result.callId))
  const reads = lines.flatMap(line => Option.toArray(decodeSkillRead(line)))
  return [...new Set(reads.filter(read => !failed.has(read.callId)).map(read => read.input.name))]
}
