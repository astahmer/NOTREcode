import { FieldPath, fieldOf } from '@notrecode/runtime-contracts/ui'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { Option, Record, Result, Schema } from 'effect'

const OperationRun = Schema.TaggedStruct('Operation', { operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json) })

/**
 * A composer `/` command a plugin contributes (`ComposerCommand` in `ui.contributions`), as a terminal reads it: its
 * operation is `run` when that is one, else `terminal` (a page command drives the web page and has no terminal meaning),
 * and `opens` names the answer's field holding the thread the terminal moves to. Decoded here so the REPL and the TUI read
 * the declaration the web composer reads without importing the UI contracts.
 */
const Declared = Schema.Struct({
  _tag: Schema.Literal('ComposerCommand'),
  plugin: Schema.String,
  id: Schema.String,
  slash: Schema.String,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  run: Schema.Union([OperationRun, Schema.TaggedStruct('Page', { command: Schema.String })]),
  terminal: Schema.optionalKey(OperationRun),
  opens: Schema.optionalKey(FieldPath),
  needsThread: Schema.optionalKey(Schema.Boolean),
})

export interface ContributedSlash {
  readonly plugin: string
  readonly slash: string
  readonly title: string
  readonly description: string | undefined
  readonly operation: string
  readonly input: Record.ReadonlyRecord<string, Schema.Json>
  readonly opens: string | undefined
  readonly needsThread: boolean
}

/** The answer did not hold a thread id where the command's `opens` says, so the terminal stays where it is. */
class ComposerOpensMissing extends Schema.TaggedError<ComposerOpensMissing>()('ComposerOpensMissing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))
const decodeOne = Schema.decodeUnknownOption(Declared)

const terminalOf = (declared: typeof Declared.Type): ReadonlyArray<ContributedSlash> => {
  const run = declared.run._tag === 'Operation' ? declared.run : declared.terminal
  if (run === undefined) return []
  return [
    {
      plugin: declared.plugin,
      slash: declared.slash,
      title: declared.title,
      description: declared.description,
      operation: run.operation,
      input: run.input,
      opens: declared.opens,
      needsThread: declared.needsThread === true || Object.values(run.input).includes('{threadId}'),
    },
  ]
}

/** The terminal-runnable composer commands of a `ui.contributions` answer, in declared order; anything else is skipped. */
const read = (contributions: unknown): ReadonlyArray<ContributedSlash> =>
  Option.match(decodeList(contributions), {
    onNone: () => [],
    onSome: items => items.flatMap(item => Option.match(decodeOne(item), { onNone: () => [], onSome: terminalOf })),
  })

/** The operation input with `{threadId}` filled; `null` while the command needs a thread and none is open. */
const input = (command: ContributedSlash, threadId: string | null): Record.ReadonlyRecord<string, Schema.Json> | null => {
  if (threadId === null && command.needsThread) return null
  return Record.map(command.input, value => (value === '{threadId}' ? threadId : value))
}

/** The thread the answer names at `opens`: none when the command opens nothing, a typed failure when the field is not a thread id. */
const opened = (command: ContributedSlash, answer: Schema.Json): Result.Result<string | undefined, ComposerOpensMissing> => {
  if (command.opens === undefined) return Result.succeed(undefined)
  const value = command.opens.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  if (typeof value === 'string' && value.length > 0) return Result.succeed(value)
  return Result.fail(
    new ComposerOpensMissing({
      message: `/${command.slash} ran ${command.operation}, but its answer has no thread at ${command.opens}`,
      hint: `You are still on this thread; \`notre threads list\` shows where ${command.operation} went. The ${command.plugin} plugin's /${command.slash} should name the answer's thread field in \`opens\`.`,
    }),
  )
}

/**
 * The dotted input fields the terminal fills itself (`threadId` from `{threadId}`): the positionals typed words skip. A
 * declared constant (`status: 'unread'`) is a default a typed word overrides (`/inbox all`).
 */
const preset = (command: ContributedSlash): ReadonlySet<string> => {
  const paths = (value: Schema.Json, prefix: string): ReadonlyArray<string> =>
    isJsonObject(value)
      ? Object.entries(value).flatMap(([key, nested]) => paths(nested, `${prefix}${key}.`))
      : value === '{threadId}'
        ? [prefix.slice(0, -1)]
        : []
  return new Set(paths(command.input, ''))
}

/**
 * The positionals typed words fill after the name, in order: the operation's `cli.positional` fields its declared input
 * leaves open (`/fork <at-seq>`, `/handoff <agent>`, `/rewind <checkpoint-id>`, `/inbox <status>`).
 */
const argumentsOf = (command: ContributedSlash, positional: ReadonlyArray<string | { readonly field: string }>): ReadonlyArray<string> => {
  const set = preset(command)
  return positional.map(entry => (typeof entry === 'string' ? entry : entry.field)).filter(field => !set.has(field))
}

/** `/fork [at-seq]`: the name and its open positionals, as help and the slash menu show it. */
const usage = (command: ContributedSlash, positional: ReadonlyArray<string | { readonly field: string }>): string =>
  [`/${command.slash}`, ...argumentsOf(command, positional).map(field => `[${kebab(field.slice(field.lastIndexOf('.') + 1))}]`)].join(' ')

/** The plugins' composer `/` commands as a terminal reads and runs them. */
export class ComposerCommands {
  static readonly read = read
  static readonly input = input
  static readonly opened = opened
  static readonly preset = preset
  static readonly arguments = argumentsOf
  static readonly usage = usage
}
