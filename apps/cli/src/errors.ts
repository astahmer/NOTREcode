import { GenerationRejected, InvalidInput, WireError } from '@notrecode/kernel/errors'
import { errorHint } from '@notrecode/runtime-contracts/error-hints'
import { Cause, Match, Option, Schema } from 'effect'
import { replacedOperations } from './replaced-operations.ts'

import { CliFailure, type ErrorCode, errorCodes, failure } from '@notrecode/cli-plugin'
export { CliFailure, type ErrorCode, errorCodes } from '@notrecode/cli-plugin'

const inputHint = (error: InvalidInput): string => {
  const replaced = replacedOperations.get(error.operationId)
  const description = `\`notre ops describe ${error.operationId}\` prints the exact input.`
  if (replaced === undefined) return `Run ${description}`
  return `Run \`notre ${replaced} --help\` for the flags it takes; ${description}`
}

/** Typed operation errors cross the kernel boundary as `OperationFailed`; their hint and message are plain fields. */
const ErrorDetail = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  /** What the link points at: an `OperationFailed`'s payload, or a thrown error's own `cause`. */
  error: Schema.optionalKey(Schema.Unknown),
  cause: Schema.optionalKey(Schema.Unknown),
})
type ErrorDetail = typeof ErrorDetail.Type

const decodeDetail = (value: unknown): ErrorDetail | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(ErrorDetail)(value))

const readHint = (value: unknown): string | undefined => decodeDetail(value)?.hint

const ScalarFields = Schema.Record(Schema.String, Schema.Unknown)

/**
 * A failure says its thing once, on one line: a message that reached the CLI as a cause dump (`Cause.pretty` of three
 * nested failures that all say the same) or as a Schema issue with its own indented lines is the same sentence with
 * line breaks in it, and a person reads one sentence.
 */
const oneSentence = (text: string): string => {
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  const distinct = lines.filter((line, index) => lines.indexOf(line) === index)
  return distinct.length === 0 ? text.trim() : distinct.join(' — ')
}

/**
 * The chain a failure carries its causes on: an Effect `Cause` collapsed to the failure it holds, an `OperationFailed`'s
 * `error`, a thrown error's `cause`. A renderer that reads the whole chain prints each distinct sentence once, where
 * reading only the outermost link used to print the same message three times (TRACKER G6).
 */
const readChain = (value: unknown): ReadonlyArray<unknown> => {
  const chain: Array<unknown> = []
  let current: unknown = Cause.isCause(value) ? Option.getOrElse(Cause.findErrorOption(value), () => Cause.squash(value)) : value
  while (current !== undefined && current !== null && chain.length < 8 && !chain.includes(current)) {
    chain.push(current)
    current = decodeDetail(current)?.error ?? decodeDetail(current)?.cause
  }
  return chain
}

/** `effect` names every decode failure `SchemaError` (`ParseError` before it was renamed). */
const isParseTag = (tag: string | undefined): boolean => tag === 'SchemaError' || tag === 'ParseError'

/** A decode failure anywhere in the chain: the call got an answer, and this generation cannot read it. */
const isParseFailure = (chain: ReadonlyArray<unknown>): boolean => chain.some(link => isParseTag(decodeDetail(link)?._tag))

/**
 * The plugin that serves one operation, as the exposed manifest's `origin` records it. The operation id is no source for
 * it: `agent.tools` belongs to the `agent-loop` plugin, and `notre plugins update agent` names nothing.
 */
interface OperationOrigin {
  readonly plugin: string
  readonly kind: 'builtin' | 'installed' | 'hot'
}

/** Every owner one exposed table records, keyed by operation id. */
type OperationOwners = ReadonlyMap<string, OperationOrigin>

/** The owners an exposed table declares, for the arming below: the one place a plugin field is read off a manifest. */
const ownersOf = (operations: ReadonlyArray<{ readonly operation: string; readonly origin?: OperationOrigin }>): OperationOwners =>
  new Map(operations.flatMap(entry => (entry.origin === undefined ? [] : [[entry.operation, entry.origin] as const])))

/** The sentence for an answer nobody can decode: it names the operation, never the schema node that rejected it. */
const unreadable = (operationId?: string): string =>
  operationId === undefined ? 'the answer could not be read' : `${operationId} got an answer it could not read`

/**
 * A shape the CLI could not read is a version disagreement between two programs, said as such. The recovery path names
 * the plugin the manifest says serves the operation — `notre upgrade` for one of NOTREcode's own, `notre plugins update` for an
 * installed one — and, when this invocation read no manifest, only `notre doctor`, which is true whatever the answer was.
 */
const unreadableHint = (operationId: string | undefined): string => {
  const owner = operationId === undefined ? undefined : invocation.owners?.get(operationId)
  if (operationId === undefined || owner === undefined) {
    return operationId === undefined
      ? 'Run `notre doctor` to see which plugin versions this installation reads, then retry the command.'
      : `Run \`notre doctor\` to see which plugin serves ${operationId} and which versions this installation reads, then retry the command.`
  }
  return owner.kind === 'builtin'
    ? `Update NOTREcode (\`notre upgrade\`): ${operationId} comes from its built-in ${owner.plugin} plugin. If that does not change it, \`notre doctor\` says which versions answered.`
    : `Update the plugin that serves ${operationId} (\`notre plugins update ${owner.plugin}\`); if that does not change it, \`notre doctor\` says which versions answered.`
}

/**
 * One diagnostic line per link of the chain — `tag:` for the failure itself, `cause:` for each level under it. What a
 * maintainer needs and a person must never read unasked: `--verbose` is the only way here.
 */
const formatChainLines = (value: unknown): ReadonlyArray<string> => {
  const lines: Array<string> = []
  // The frame is the kernel's, the failure inside it is the operation's own typed error, and that is what a maintainer needs the tag of.
  const frame = decodeDetail(value)
  const root = frame?._tag === 'OperationFailed' && frame.error !== undefined ? frame.error : value
  for (const [depth, link] of readChain(root).entries()) {
    const detail = decodeDetail(link)
    const tag = detail?._tag ?? (link instanceof Error ? link.name : undefined)
    if (tag === undefined) continue
    const said = detail?.message === undefined ? '' : oneSentence(detail.message)
    lines.push(lines.length === 0 && depth === 0 ? `tag: ${tag}` : `cause: ${tag}${said.length === 0 ? '' : `: ${said}`}`)
  }
  return lines
}

/** What decides how a failure prints: the CLI's own `--verbose` setting, and the owners this invocation read. */
interface RenderOptions {
  readonly verbose?: boolean | undefined
  /** `undefined` clears what an earlier arming recorded, which is what a test of the quiet path wants. */
  readonly owners?: OperationOwners | undefined
  /** The built-ins this invocation's boot found its build does not ship (`ActivePlugins.notInstalled`). */
  readonly notInstalled?: ReadonlySet<string> | undefined
}

/**
 * How this invocation prints its failures. The renderer runs where the failure happens — a command maps its failure
 * through `cliErrors.renderError` before the printer ever holds it — so neither can be passed at the printing site alone:
 * `runMain` reads `CliSettings.verbose` once and `runCli` hands over the owners of the manifest it read, both before the
 * command runs, and every render of the process then prints the same shape. An option a caller passes still wins.
 */
let invocation: RenderOptions = {}

const armInvocation = (options: RenderOptions): void => {
  invocation = { ...options }
}

const printing = (options: RenderOptions = {}): RenderOptions => ({ ...invocation, ...options })

/** Arms how this invocation prints its failures; the failure printer calls it once, before the command runs. */
const printWith = (options: RenderOptions): void => {
  invocation = { ...invocation, ...options }
}

/** The one place the internals are added, under the recovery path, so every failure stays plain by default. */
const withDetail = (error: CliFailure, lines: ReadonlyArray<string>, options: RenderOptions): CliFailure =>
  options.verbose !== true || lines.length === 0 ? error : failure(error.message, `${error.hint}\n${lines.join('\n')}`, error.code)

/**
 * A field a tagged error's sentence can name: one scalar, or the list of ids such an error carries. The list is the
 * subject of every `…NotFound` an operation raises (`InboxItemNotFound`, and the write verbs that take several), so
 * dropping it printed a tag and nothing a reader could act on.
 */
const NamedScalar = Schema.Union([Schema.String, Schema.Number])
/** The ids a `…NotFound` names, in one field: `InboxItemNotFound`'s `ids`. */
const NamedList = Schema.Array(NamedScalar)

/** A list of ids on one line: three, then how many more. */
const namedList = (values: ReadonlyArray<string | number>): string =>
  values.length > 3 ? `${values.slice(0, 3).map(String).join(', ')} and ${values.length - 3} more` : values.map(String).join(', ')

/** `ThreadNotFound (thread nope)`: a tagged error without a `message` says what went wrong through its tag and fields. */
const formatTagged = (tag: string, value: unknown): string => {
  const fields = Option.getOrElse(Schema.decodeUnknownOption(ScalarFields)(value), () => ({}))
  const parts = Object.entries(fields).flatMap(([name, raw]) => {
    if (name === '_tag' || name === 'hint') return []
    const text = Option.match(Schema.decodeUnknownOption(NamedList)(raw), {
      onSome: namedList,
      onNone: () => Option.getOrElse(Schema.decodeUnknownOption(NamedScalar)(raw), () => undefined)?.toString(),
    })
    return text === undefined ? [] : [`${name} ${text}`]
  })
  return parts.length === 0 ? tag : `${tag} (${parts.join(', ')})`
}

/**
 * A tag with no message still has to read as a sentence. `UnknownOperation` is the kernel's kind for an operation this
 * generation never registered — a plugin that is off, or whose file did not load — while `formatTagged` keeps the shape
 * a command already names a missing target with (`ThreadNotFound (thread nope)`).
 */
const UnknownOperationFields = Schema.Struct({ operationId: Schema.String })

const formatPlainTag = (tag: string, value: unknown): string => {
  if (tag !== 'UnknownOperation') return formatTagged(tag, value)
  return Option.match(Schema.decodeUnknownOption(UnknownOperationFields)(value), {
    onSome: fields => `${fields.operationId} is not an operation this installation provides`,
    onNone: () => 'that operation is not provided by this installation',
  })
}

/** A value nothing named prints as its own JSON rather than `[object Object]`; a cycle prints as the tag it lacks. */
const formatJson = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return 'an unreadable value'
  }
}

/** A tagged error without a `message` field still has the empty `Error.message`; its fields then say what went wrong. */
const formatMessage = (value: unknown): string => {
  const chain = readChain(value)
  for (const link of chain) {
    const message = decodeDetail(link)?.message
    if (message !== undefined && oneSentence(message).length > 0) return oneSentence(message)
  }
  for (const link of chain) {
    const tag = decodeDetail(link)?._tag
    if (tag !== undefined) return formatPlainTag(tag, link)
  }
  if (value instanceof Error) return oneSentence(value.message).length > 0 ? oneSentence(value.message) : value.name
  return typeof value === 'string' ? oneSentence(value) : oneSentence(formatJson(value))
}

/** Domain errors name themselves: `ThreadNotFound`, `RunNotFound`, `AgentNotFound` are a missing target (exit 4). */
const codeOfTag = (tag: string | undefined): ErrorCode => {
  if (tag === undefined) return 'operation_failed'
  if (tag.endsWith('NotFound')) return 'not_found'
  if (tag === 'InvalidConfig' || tag === 'PluginConfigInvalid') return 'config_invalid'
  if (tag === 'GenerationRejected') return 'not_applied'
  return 'operation_failed'
}

/**
 * An operation this generation never registered is usually a plugin that is disabled or whose file did not load, so the
 * hint names that plugin and the two commands that bring it back. The plugin is the one this invocation's manifest records
 * (`integrations.watch` belongs to `integration-queue`); the operation's first segment is only the fallback, and it is no
 * plugin id wherever a group and a plugin differ (`agent.tools` → `agent`).
 */
const unknownOperationHint = (operationId: string): string => {
  const at = operationId.indexOf('.')
  const plugin = invocation.owners?.get(operationId)?.plugin ?? (at > 0 ? operationId.slice(0, at) : undefined)
  return plugin === undefined
    ? 'Run `notre ops` to list the operations this installation provides.'
    : `Enable the plugin that serves ${operationId} (notre plugins enable ${plugin}); if it is on already, notre plugins history says what its file did and notre plugins update ${plugin} reinstalls it. \`notre ops\` lists what this installation provides.`
}

/** The built-in plugin serving `operationId` when this build does not ship it: no switch brings it back, an install does. */
const notInstalledOwner = (operationId: string): string | undefined => {
  const owner = invocation.owners?.get(operationId)
  return owner?.kind === 'builtin' && invocation.notInstalled?.has(owner.plugin) === true ? owner.plugin : undefined
}

/** What to do about a plugin this build does not ship: `notre plugins enable` cannot load a package that is not there. */
const notInstalledHint =
  'Install a build that ships it (the release binary, or `node apps/cli/build.ts` in a checkout); `notre plugins list` shows what this one serves.'

/**
 * The recovery path is `errorHint`'s, the one table every channel reads (the operation's own hint, then the wire hint,
 * then a `notre` command). The CLI keeps its own wording only where this invocation knows more: the plugin its manifest
 * says serves an unknown operation, the command that replaces an operation at the boundary, an answer this generation
 * cannot decode.
 */
const renderWireError = (error: WireError): CliFailure =>
  Match.valueTags(error, {
    OperationDenied: denied =>
      failure(oneSentence(`${denied.operationId} was refused by ${denied.by}: ${denied.reason}`), errorHint({ error: denied, channel: 'cli' })),
    ApprovalRequired: required =>
      failure(oneSentence(`${required.operationId} needs permission from ${required.by}: ${required.reason}`), errorHint({ error: required, channel: 'cli' })),
    ResolutionError: unresolved => {
      const missing = unresolved.kind === 'UnknownOperation' ? notInstalledOwner(unresolved.operationId) : undefined
      if (missing !== undefined)
        return failure(`the ${missing} plugin is not installed in this build of notre, so ${unresolved.operationId} cannot run`, notInstalledHint, 'not_found')
      return failure(
        oneSentence(`${unresolved.operationId}: ${unresolved.kind} — ${unresolved.message}`),
        unresolved.kind === 'UnknownOperation' ? unknownOperationHint(unresolved.operationId) : errorHint({ error: unresolved, channel: 'cli' }),
        unresolved.kind === 'UnknownOperation' ? 'not_found' : 'operation_failed',
      )
    },
    InvalidInput: invalid =>
      failure(
        oneSentence(`invalid input for ${invalid.operationId}: ${invalid.message}`),
        invalid.message.includes('streamEncoded')
          ? `Use \`notre ops watch ${invalid.operationId} [json]\` for a streaming operation.`
          : invalid.by === 'boundary' || invalid.hint === undefined
            ? inputHint(invalid)
            : invalid.hint,
        'invalid_value',
      ),
    PlanDrift: drift =>
      failure(`the run was pinned on different plugins (expected ${drift.expected}, found ${drift.actual})`, errorHint({ error: drift, channel: 'cli' })),
    OperationFailed: failed =>
      isParseFailure(readChain(failed.error))
        ? failure(unreadable(failed.operationId), unreadableHint(failed.operationId), codeOfTag(decodeDetail(failed.error)?._tag))
        : failure(
            oneSentence(`${failed.operationId} failed: ${formatMessage(failed.error)}`),
            errorHint({ error: failed, channel: 'cli' }),
            codeOfTag(decodeDetail(failed.error)?._tag),
          ),
  })

/**
 * A rejected plugin generation is the whole `errors` list, and its promise is that each entry carries its own hint: a
 * reader who sees only `GenerationRejected` cannot fix anything, so both the message and the hint enumerate them.
 */
const renderRejected = (error: GenerationRejected): CliFailure =>
  failure(
    error.errors.length === 0 ? 'the plugin generation was rejected' : error.message,
    [...error.errors.map(each => `${each.operationId}: ${each.hint ?? each.message}`), error.hint ?? 'Fix each resolution error above, then retry.'].join('\n'),
    'not_applied',
  )

/**
 * A command that names its operation (generated ones, `notre <group> <verb>`) says what failed without repeating the
 * operation id: `ThreadNotFound (thread nope)`, as the hand-written commands it replaced did. `ops run` keeps the id. A
 * decode failure still names the operation, because "an answer it could not read" says nothing without the caller.
 */
const renderCommandError = (error: WireError): CliFailure =>
  error._tag === 'OperationFailed'
    ? isParseFailure(readChain(error.error))
      ? failure(unreadable(error.operationId), unreadableHint(error.operationId), codeOfTag(decodeDetail(error.error)?._tag))
      : failure(oneSentence(formatMessage(error.error)), errorHint({ error, channel: 'cli' }), codeOfTag(decodeDetail(error.error)?._tag))
    : renderWireError(error)

/** Narrow an unknown thrown value for main's last-resort renderer. */
const isCliFailure = Schema.is(CliFailure)

const isWireError = Schema.is(WireError)

/** The last-resort recovery path for a failure that carries none of its own. */
const genericHint = 'Run the command with `--help`, or `notre ops` to see what is available.'

/**
 * Renders any call failure: a kernel wire error, an operation's own typed error (every contract error carries a
 * `hint`), or whatever else escaped. The CLI never prints a bare stack for an expected failure, and never an internal
 * name: one sentence says what went wrong, the hint says what to do next, and only `--verbose` adds the tag and the
 * cause chain under the recovery path.
 */
const renderError = (error: unknown, options: RenderOptions = {}): CliFailure => {
  if (isCliFailure(error)) return error
  const print = printing(options)
  const internals = print.verbose === true ? formatChainLines(error) : []
  if (Schema.is(GenerationRejected)(error)) return withDetail(renderRejected(error), internals, print)
  if (isWireError(error)) return withDetail(renderWireError(error), internals, print)
  const hint = readHint(error)
  const code = codeOfTag(decodeDetail(error)?._tag)
  if (isParseFailure(readChain(error))) return withDetail(failure(unreadable(), unreadableHint(undefined), code), internals, print)
  if (hint !== undefined) return withDetail(failure(formatMessage(error), hint, code), internals, print)
  return withDetail(failure(formatMessage(error), genericHint, code), internals, print)
}

/**
 * What one failure or defect of a log record's cause says in one sentence, with its own hint when it carries one: no
 * generic fallback, because a warning already names its recovery and a made-up `--help` hint under it would be noise.
 */
const summarize = (reason: Cause.Fail<unknown> | Cause.Die) => {
  const value = Cause.isFailReason(reason) ? reason.error : reason.defect
  const hint = readHint(value)
  return hint === undefined ? formatMessage(value) : `${formatMessage(value)}. ${hint}`
}

const exitCodeOf = (error: CliFailure): number => errorCodes[error.code]

/** The `--json` failure document (plan 13 decision 2): written to stderr, so stdout only ever holds a result. */
const envelope = (error: CliFailure) => ({ schemaVersion: 1, ok: false, error: { code: error.code, message: error.message, hint: error.hint } })

/** One export for the boundary: build, detect, render and classify command failures. */
export const cliErrors = {
  armInvocation,
  envelope,
  exitCodeOf,
  failure,
  isCliFailure,
  notInstalledHint,
  ownersOf,
  printWith,
  renderCommandError,
  renderError,
  renderWireError,
  summarize,
}
