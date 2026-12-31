import { type WireError } from '@notrecode/kernel/errors'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { renderedFromFormatter, type Rendered, type RenderedLine, renderOutput, TableLayout } from '@notrecode/runtime-contracts/render'
import { RenderFormatterOutput } from '@notrecode/runtime-contracts/render-formatter-output'
import type { QueryRouteReason } from '@notrecode/runtime-contracts/cli-settings'
import { Clock, Config, Effect, Option, Schema, Stdio } from 'effect'
import * as Terminal from 'effect/Terminal'
import { capabilities } from '../capabilities.ts'
import { confirm } from '../confirm.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { formats } from '../format.ts'
import { Output, render } from '../output.ts'
import type { RemoteTarget } from '../remote-flags.ts'
import { onServer, ownedCall } from '../on-server.ts'
import type { CliEnvironment, CliRequirements, CliRuntimeOptions } from '../runtime.ts'
import { CliSettings } from '../settings.ts'
import { readInput } from '../stdin.ts'
import { narrowedBuiltins, withNarrowedRuntime } from './narrow.ts'
import { unlessWidened } from './widened.ts'
import { type ExposedOperation, manifestFile } from './manifest-file.ts'
import type { GeneratedCommand } from './plan.ts'
import { fieldForms } from '@notrecode/runtime-contracts/field-forms'
import type { FieldSpec } from '@notrecode/runtime-contracts/schema-fields'

const InputObject = Schema.Record(Schema.String, Schema.Unknown)
type InputObject = typeof InputObject.Type

/** What a Formatter spec's operation is called with: the call it renders, answered output included. */
interface FormatterInput {
  readonly operation: string
  readonly input: InputObject
  readonly output: unknown
}

const decodeObject = (value: unknown): InputObject | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(InputObject)(value))

/** `{a: {b: 1}}` with `['a', 'c']` set to 2 is `{a: {b: 1, c: 2}}`; nothing is mutated. */
const setAt = (target: InputObject, key: ReadonlyArray<string>, value: unknown): InputObject => {
  const [head, ...rest] = key
  if (head === undefined) return target
  return { ...target, [head]: rest.length === 0 ? value : setAt(decodeObject(target[head]) ?? {}, rest, value) }
}

/** The value stored at `key`, typed as the value type of the input object this file builds and reads. */
const getAt = (target: InputObject, key: ReadonlyArray<string>): InputObject[string] => {
  const [head, ...rest] = key
  if (head === undefined) return target
  const value = target[head]
  return rest.length === 0 ? value : getAt(decodeObject(value) ?? {}, rest)
}

const parseJson = (options: { readonly text: string; readonly what: string; readonly operationId: string }) =>
  formats
    .parseJsonPayload(options.text)
    .pipe(
      Effect.mapError(error =>
        cliErrors.failure(
          `${options.what} is not JSON: ${error.message}`,
          `Pass JSON (quote it for the shell), or see the schema with \`notre ops describe ${options.operationId}\`.`,
          'invalid_value',
        ),
      ),
    )

/** `--input`: one JSON object (or `-` for stdin) the flags are applied on top of. */
const baseInput = Effect.fn('base input')(function* (options: { readonly input: string | undefined; readonly operationId: string }) {
  if (options.input === undefined) return {}
  const text = yield* readInput(options.input)
  const parsed = yield* parseJson({ text: text.trim().length === 0 ? '{}' : text, what: '--input', operationId: options.operationId })
  const object = decodeObject(parsed)
  if (object === undefined)
    return yield* cliErrors.failure('--input must be a JSON object', `Pass '{"key": "value"}', or use the flags \`--help\` lists.`, 'invalid_value')

  return object
})

/**
 * A positional argument arrives as text; an `integer`, `number` or `boolean` field gets the value its JSON Schema
 * expects (`notre pr-steward watch owner/repo 42` sends `number: 42`), so the kernel's decode sees the same input as a flag.
 */
const positionalValue = Effect.fn('positional value')(function* (options: { readonly field: FieldSpec; readonly text: string; readonly usage: string }) {
  const field = options.field
  if (field.type === 'integer' || field.type === 'number') {
    const value = options.text.trim() === '' ? Number.NaN : Number(options.text)
    if (Number.isFinite(value) && (field.type === 'number' || Number.isInteger(value))) return value
    return yield* cliErrors.failure(
      `<${field.flag}> must be ${field.type === 'integer' ? 'a whole number' : 'a number'}, not "${options.text}"`,
      `Pass a ${field.type === 'integer' ? 'whole number' : 'number'}: \`${options.usage} … <${field.flag}>\`; \`${options.usage} --help\` describes it.`,
      'invalid_value',
    )
  }
  if (field.type === 'boolean') {
    if (options.text === 'true' || options.text === 'false') return options.text === 'true'
    return yield* cliErrors.failure(
      `<${field.flag}> must be true or false, not "${options.text}"`,
      `Pass true or false; \`${options.usage} --help\` describes it.`,
      'invalid_value',
    )
  }
  const refused = fieldForms.refused(field.forms, [options.text])
  if (refused !== undefined) return yield* cliErrors.failure(`<${field.flag}> does not take "${refused.value}"`, refused.hint, 'invalid_value')

  return options.text
})

/**
 * A flag's value as the input wants it: a `json` field's text parsed, and a number or boolean field's text (a REPL slash
 * line's words arrive as text, where the command line's own parser already typed them) converted like a positional.
 */
const valueOf = (options: { readonly field: FieldSpec; readonly raw: unknown; readonly operationId: string; readonly usage: string }) => {
  const refused = fieldForms.refused(
    options.field.forms,
    [options.raw].flat().filter(each => typeof each === 'string'),
  )
  if (refused !== undefined) return Effect.fail(cliErrors.failure(`--${options.field.flag} does not take "${refused.value}"`, refused.hint, 'invalid_value'))
  if (typeof options.raw !== 'string') return Effect.succeed<unknown>(options.raw)
  // `--started-by @me`: a word the list's entries accept as it stands, sent as the list of that one entry.
  if (options.field.type === 'json' && options.field.words?.includes(options.raw) === true) return Effect.succeed<unknown>([options.raw])
  if (options.field.type === 'json') return parseJson({ text: options.raw, what: `--${options.field.flag}`, operationId: options.operationId })
  if (options.field.type === 'integer' || options.field.type === 'number' || options.field.type === 'boolean')
    return positionalValue({ field: options.field, text: options.raw, usage: options.usage })
  return Effect.succeed<unknown>(options.raw)
}

/** The input a generated command sends: `--input`, then the flags, then the positional arguments (or their variables). */
export const generatedInput = Effect.fn('generated input')(function* (options: {
  readonly command: GeneratedCommand
  readonly values: ReadonlyArray<unknown>
  readonly positionals: ReadonlyArray<string | ReadonlyArray<string> | undefined>
  readonly input: string | undefined
}) {
  const command = options.command
  const operationId = command.exposed.operation
  const usage = `notre ${command.path.join(' ')}`
  const base = yield* baseInput({ input: options.input, operationId })
  const withFlags = yield* Effect.reduce(
    command.fields.map((field, index) => ({ field, raw: options.values[index] })),
    (): InputObject => base,
    (input, { field, raw }) =>
      raw === undefined ? Effect.succeed(input) : Effect.map(valueOf({ field, raw, operationId, usage }), value => setAt(input, field.key, value)),
  )
  return yield* Effect.reduce(
    command.positionals.map((positional, index) => ({ positional, given: options.positionals[index] })),
    (): InputObject => withFlags,
    (current, { positional, given }) =>
      Effect.gen(function* () {
        const convert = (text: string) => positionalValue({ field: positional.field, text, usage })
        // An argument wins over the flag; the environment fills only what neither set (`NOTRE_THREAD_ID` in a turn).
        if (given !== undefined)
          return setAt(
            current,
            positional.field.key,
            typeof given === 'string' ? (positional.variadic ? [yield* convert(given)] : yield* convert(given)) : yield* Effect.forEach(given, convert),
          )
        if (positional.env === undefined || getAt(current, positional.field.key) !== undefined) return current
        const fromEnv = yield* Config.option(Config.String(positional.env)).pipe(Effect.orElseSucceed(() => Option.none<string>()))

        return Option.isNone(fromEnv) ? current : setAt(current, positional.field.key, yield* convert(fromEnv.value))
      }),
  )
})

/** A mutation with a boolean `wait` field the caller left unset: its default depends on who keeps the work alive. */
const waitIsDefaulted = (command: GeneratedCommand, input: InputObject) =>
  !command.exposed.readOnly && input['wait'] === undefined && command.fields.some(field => field.type === 'boolean' && field.key.join('.') === 'wait')

/**
 * A one-shot `notre` exits once the call returns, and work a mutation forked into the process dies with it: `notre backlog
 * start` answered a run id that was never recorded. In-process, such a mutation therefore waits unless the caller passes
 * `--no-wait`. With `--remote` the server keeps the run alive, so the call returns at once (see `readWatchHint`).
 */
const waitByDefault = (command: GeneratedCommand, input: InputObject, remote: boolean): InputObject =>
  !remote && waitIsDefaulted(command, input) ? { ...input, wait: true } : input

const RunIdOutput = Schema.Struct({ runId: Schema.String })

/** What a queue mutation answers: the entry it recorded, and the note that says who will land it. */
const QueuedEntry = Schema.Struct({ status: Schema.String, note: Schema.NullOr(Schema.String) })

const decodeRequestList = Schema.decodeUnknownOption(Schema.Struct({ requests: Schema.Array(Schema.Unknown) }))

/** The line a `--remote` call that did not wait prints, so the caller can follow what the server keeps running. */
const readWatchHint = (output: unknown) =>
  Option.getOrUndefined(
    Option.map(
      Schema.decodeUnknownOption(RunIdOutput)(output),
      started => `the server keeps run ${started.runId} going: follow it with \`notre runs watch ${started.runId}\``,
    ),
  )

/**
 * How a generated call reaches the kernel: this process's own runtime, the installation's running `notre serve`, or a shared
 * server a thin client is already attached to, which carries its own address and token (a thin client must not boot a
 * runtime to read them).
 */
export type CallTarget = RemoteTarget | { readonly _tag: 'Remote'; readonly url: string; readonly token: string }

/**
 * Runs `use` in this process's runtime. Imported on demand for the same reason as `onServer`: the profile and the runtime
 * layer are exactly what a thin client must not load, and a generated command reached from a shared server never runs here.
 * A call run from the bundle boots only the built-ins its plan names (`./narrow.ts`).
 */
const locally = Effect.fn('cli locally')(function* <A>(options: {
  readonly command: GeneratedCommand
  readonly use: (kernel: KernelShape) => Effect.Effect<A, CliFailure, CliEnvironment>
}): Effect.fn.Return<A, CliFailure, CliRequirements> {
  const wanted = options.command.exposed.cli?.capabilities
  const selected = wanted === undefined ? undefined : capabilities.filter(known => wanted.includes(known))
  // A generated call is one process that exits when it answers: the queue records what it was asked to do and leaves the
  // pumping to the installation's long-lived runtime (`ownerTarget` sends it there when one is live).
  const runtimeOptions: CliRuntimeOptions =
    selected === undefined ? { submitOnly: true } : { capabilities: selected, readOnly: options.command.exposed.kind === 'query', submitOnly: true }
  const operations = [options.command.exposed.operation]
  const only = yield* unlessWidened({
    operations,
    only: narrowedBuiltins({ exposed: options.command.exposed, bundled: globalThis.NOTRE_BUILD_ID !== undefined }),
  })
  // No current table of contributors: nobody could tell an answer that lacks a plugin, so the call boots everything.
  const contributors = Option.isNone(only)
    ? Option.none()
    : yield* manifestFile.currentContributors({ bundled: manifestFile.bundledBuild(), first: 'manifest' })
  if (Option.isSome(only) && Option.isSome(contributors))
    return yield* withNarrowedRuntime({
      only: only.value,
      runtime: runtimeOptions,
      command: options.command.path.join(' '),
      operations,
      contributors: contributors.value,
      use: options.use,
    })
  const runtime = yield* Effect.promise(() => import('../runtime.ts'))
  return yield* runtime.withCliRuntime(({ kernel }) => options.use(kernel), runtimeOptions)
})

/**
 * Where a queue mutation runs. This installation's `notre serve` owns the pump, so when one answers for this home the call
 * goes there through the path `--remote` already uses: the same authenticated target, the same address resolution, the
 * same refusals. An explicit target always wins, and an uncertain call is never retried in this process — a landing the
 * served installation started is reported, never duplicated here. With no owner the call runs locally, where the queue
 * records the entry durably and starts no pump (`submitOnly`).
 */
const ownerTarget = Effect.fn('call owner target')(function* (options: {
  readonly target: CallTarget
  readonly exposed: ExposedOperation
  readonly input: InputObject
}) {
  if (options.target._tag !== 'Local' || !ownedCall({ route: options.exposed.cli?.server, input: options.input })) return options.target
  // No live `notre serve` is no owner, and the local queue takes the call. One that stays busy fails the call instead.
  const live = yield* Effect.promise(() => import('../served.ts')).pipe(Effect.flatMap(module => module.served.liveHere))

  return Option.match(live, {
    onNone: (): CallTarget => options.target,
    onSome: (url): CallTarget => ({ _tag: 'Remote', url }),
  })
})

/**
 * Where a local query runs (`cli.queriesViaDaemon`, on by default): the running shared daemon of this build, home and
 * secret set, found from its slot files without a runtime (`../shared-server/query-target.ts`), this home's `notre serve` for
 * a read that declares it (`cli.server.orHere`), or in-process with the
 * reason `notre doctor` reports. A mutation never goes, and an explicit target always wins (`undefined`: nothing to record).
 */
const queryRouteOf = Effect.fn('call query route')(function* (options: { readonly target: CallTarget; readonly command: GeneratedCommand }) {
  if (options.target._tag !== 'Local' || options.command.exposed.kind !== 'query') return undefined
  return yield* Effect.flatMap(
    Effect.promise(() => import('../shared-server/query-target.ts')),
    module => module.readRoute(options.command.exposed.cli?.server),
  )
})

/** Records where the last local query ran, for `notre doctor`; loaded on demand like the route itself, and never fails the call. */
const recordRoute = (record: { readonly operation: string; readonly route: QueryRouteReason }) =>
  Effect.flatMap(
    Effect.promise(() => import('../shared-server/query-target.ts')),
    module => Effect.flatMap(Clock.currentTimeMillis, at => module.recordQueryRoute({ ...record, at })),
  )

/** The terminal's width in columns, or the `80` a pipe has: a table is laid out even where nothing can report a width. */
const terminalWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns

  return columns > 0 ? columns : 80
})

/** One generated call: the command, its parsed flags and arguments, `--input` and `--yes`. */
export interface GeneratedCall {
  readonly command: GeneratedCommand
  readonly values: ReadonlyArray<unknown>
  /** One per `command.positionals`: a string, every remaining argument (variadic), or nothing. */
  readonly positionals: ReadonlyArray<string | ReadonlyArray<string> | undefined>
  readonly input: string | undefined
  readonly yes: boolean
  /** `--brief`: the exposure's compact rendering instead of its full one. */
  readonly brief?: boolean
}

/**
 * One generated command: the input from `--input`, the positional id and the flags; required fields checked with the
 * flag that sets them; destructive calls confirmed (`--yes`, or a y/n on a terminal); then one `invokeEncoded`, so the
 * kernel validates the input against the operation's Schema exactly as for MCP and agents.
 * It answers the operation's output, which a REPL reads further (a plugin `/` command's `opens`).
 */
export const callGenerated = Effect.fn('call generated')(function* (options: GeneratedCall & { readonly target?: CallTarget }) {
  const command = options.command
  const operationId = command.exposed.operation
  const usage = `notre ${command.path.join(' ')}`
  const given = yield* generatedInput(options)
  const owned = yield* ownerTarget({ target: options.target ?? { _tag: 'Local' }, exposed: command.exposed, input: given })
  const route = yield* queryRouteOf({ target: owned, command })
  const running = route === undefined || route._tag === 'InProcess' ? undefined : { url: route.url, token: route.token }
  const target: CallTarget = running === undefined ? owned : { _tag: 'Remote', ...running }
  // A one-shot boot submits queue mutations and pumps nothing: the queue's pump belongs to the installation's server.
  const input = waitByDefault(command, given, target._tag === 'Remote')
  // The call did not wait only when the input sent says so: then the server owns the run and the caller is told how to follow it.
  const returnsAtOnce = target._tag === 'Remote' && waitIsDefaulted(command, input)
  const missing = command.fields.filter(field => field.required && getAt(input, field.key) === undefined)
  if (missing.length > 0) {
    const argumentOf = (field: FieldSpec) => command.positionals.find(each => each.field.flag === field.flag)
    const spelled = (field: FieldSpec) => {
      const positional = argumentOf(field)
      return positional === undefined ? `--${field.flag}` : `<${field.flag}${positional.variadic ? '…' : ''}>`
    }
    const arguments_ = command.positionals.map(each => `<${each.field.flag}${each.variadic ? '…' : ''}>`).join(' ')
    const flags = missing.filter(field => argumentOf(field) === undefined).map(field => `--${field.flag} <${field.type}>`)
    return yield* cliErrors.failure(
      `${usage} needs ${missing.map(spelled).join(', ')}`,
      `Run \`${`${usage} ${arguments_}`.trim()}${flags.length === 0 ? '' : ` ${flags.join(' ')}`}\`, or pass the whole input with --input; \`${usage} --help\` lists every flag.`,
      'missing_required',
    )
  }
  // An optional opt-in off a terminal (a pipe, `--json`): the call without it is the preview, answered and rendered as
  // any call is, and it exits 0 because nothing changed (golden rule 17). A terminal still previews, then asks.
  const previewOnly =
    command.previewFirst && !options.yes && ((yield* CliSettings).json || !(yield* Effect.flatMap(Stdio.Stdio, stdio => stdio.stdinIsTerminal)))
  if (command.destructive && !previewOnly) {
    // An optional opt-in: the call without it changes nothing and answers what the confirmed one would do.
    const preview =
      command.previewFirst && !options.yes
        ? target._tag === 'Remote'
          ? yield* onServer(target, server =>
              Effect.flatMap(
                Effect.promise(() => import('../server-call.ts')),
                remote => remote.invokeServer(server, { id: operationId, output: Schema.Unknown }, input),
              ),
            )
          : yield* locally({
              command,
              use: kernel => kernel.invokeEncoded(operationId, input).pipe(Effect.mapError(cliErrors.renderCommandError)),
            })
        : undefined
    const previewSpec = command.exposed.render
    const previewText = previewSpec?._tag === 'Text' && preview !== undefined ? renderOutput({ spec: previewSpec, output: preview, input }) : undefined
    if (previewText !== undefined && previewText.table === undefined)
      yield* Effect.flatMap(Output, out => Effect.forEach(previewText.lines, line => out.line(line.text), { discard: true }))
    else if (preview !== undefined) yield* Effect.flatMap(formats.prettyJson(preview), text => Effect.flatMap(Output, out => out.line(text)))
    const accepted = yield* confirm({
      yes: options.yes,
      question: preview === undefined ? `${operationId} ${JSON.stringify(input)}: ${command.exposed.description}` : `${operationId}: apply the preview above?`,
      unattended: { message: `${usage} is destructive and needs a confirmation`, hint: `Re-run with --yes once you are sure: \`${usage} … --yes\`.` },
    })
    if (!accepted) return yield* cliErrors.failure(`${operationId} was not called`, 'Nothing changed. Re-run with --yes to confirm.', 'not_applied')
  }
  const final = command.confirmKey === undefined || previewOnly ? input : setAt(input, [command.confirmKey], true)
  /**
   * `notre web sign-in` must name the address the running `notre serve` bound: a link minted from config alone can point at a
   * port nothing listens on. The preflight is loaded on demand, so a generated command never pulls it (or its HTTP client).
   */
  const sent =
    target._tag === 'Local' && operationId === 'web.signIn' && final['origin'] === undefined
      ? yield* Effect.promise(() => import('../served.ts')).pipe(
          Effect.flatMap(module => module.served.requireOrigin),
          Effect.map(value => setAt(final, ['origin'], value)),
        )
      : final
  const spec = options.brief === true ? (command.exposed.brief ?? command.exposed.render) : command.exposed.render
  const settings = yield* CliSettings
  /**
   * `format` calls a Formatter spec's operation where the call itself ran, so both render the same text. A formatter is
   * presentation only: `--json` wants the encoded output and `--quiet` prints no human success at all, so neither calls
   * it (an operation that spends a call, or fails, must not run for text nobody prints).
   */
  const formatOutput = (
    output: unknown,
    format: (formatter: string, formatterInput: FormatterInput) => Effect.Effect<typeof RenderFormatterOutput.Type, CliFailure>,
  ) =>
    Effect.gen(function* () {
      if (spec === undefined || settings.json || settings.quiet) return { output, rendered: undefined }
      if (spec._tag !== 'Formatter') return { output, rendered: renderOutput({ spec, output, input: final }) }
      return { output, rendered: renderedFromFormatter(yield* format(spec.operation, { operation: operationId, input: final, output })) }
    })
  const inProcess = locally({
    command,
    use: kernel =>
      Effect.flatMap(kernel.invokeEncoded(operationId, sent).pipe(Effect.mapError(cliErrors.renderCommandError)), output =>
        formatOutput(output, (formatter, formatterInput) =>
          kernel
            .invokeEncoded(formatter, formatterInput)
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(RenderFormatterOutput)), Effect.mapError(cliErrors.renderError)),
        ),
      ),
  })
  // What the server answered as the operation's own failure is the answer; anything else (it is gone, refused the
  // project, or runs another shape) means the read runs here instead, as if no server had been found.
  const answeredByServer = new WeakSet<CliFailure>()
  let fellBack = false
  const renderServerError = (error: WireError) => {
    const failure = cliErrors.renderCommandError(error)
    answeredByServer.add(failure)
    return failure
  }
  const { output, rendered } =
    target._tag === 'Remote'
      ? yield* onServer(target, server =>
          Effect.flatMap(
            Effect.promise(() => import('../server-call.ts')),
            remote =>
              Effect.flatMap(remote.invokeServer(server, { id: operationId, output: Schema.Unknown }, final, { renderError: renderServerError }), output =>
                formatOutput(output, (formatter, formatterInput) =>
                  remote.invokeServer(server, { id: formatter, output: RenderFormatterOutput }, formatterInput, { renderError: renderServerError }),
                ),
              ),
          ),
        ).pipe(
          Effect.catchIf(
            failure => running !== undefined && !answeredByServer.has(failure),
            () =>
              Effect.suspend(() => {
                fellBack = true
                return inProcess
              }),
          ),
        )
      : yield* inProcess
  if (route !== undefined) {
    const server = route._tag === 'Daemon' ? 'daemon' : 'serve'
    const reached = fellBack ? 'fallback' : server
    yield* recordRoute({ operation: operationId, route: route._tag === 'InProcess' ? route.reason : reached })
  }
  const out = yield* Output
  /**
   * A rendered table is laid out here, where the terminal is: the server that answered a `--remote` call has no width
   * to lend, and a pipe has none either (`80` is what a page hint and a CI log are readable at). Piped, a table whose
   * prose 80 columns would squeeze to a letter or two prints one block per row instead (`TableLayout.piped`).
   */
  const humanLines = (value: Rendered): Effect.Effect<ReadonlyArray<RenderedLine>, never, Terminal.Terminal | Stdio.Stdio> =>
    Effect.gen(function* () {
      const table = value.table
      if (table === undefined) return value.lines
      const width = yield* terminalWidth
      const terminal = yield* Effect.flatMap(Stdio.Stdio, stdio => stdio.stdoutIsTerminal)

      return terminal ? TableLayout.lines({ table, after: value.after, width }) : TableLayout.piped({ table, after: value.after, width })
    })
  yield* render(
    output,
    rendered !== undefined
      ? Effect.flatMap(humanLines(rendered), lines =>
          Effect.forEach(lines, line => (line.status ? out.status(line.text) : out.line(line.text)), { discard: true }),
        )
      : typeof output === 'string'
        ? out.line(output)
        : Effect.flatMap(formats.prettyJson(output), text => out.line(text)),
  )
  const hint = returnsAtOnce ? readWatchHint(output) : undefined
  if (hint !== undefined) yield* out.status(hint)
  // A queue mutation that recorded an entry instead of starting it says so: its note names `notre serve`, the command that
  // owns the pump. A landing that started needs no line — `readWatchHint` covers a run a server keeps.
  const queued =
    hint !== undefined || settings.json || settings.quiet
      ? Option.none<string>()
      : Option.flatMap(Schema.decodeUnknownOption(QueuedEntry)(output), entry =>
          entry.status === 'queued' && entry.note !== null && entry.note.includes('notre serve') ? Option.some(entry.note) : Option.none<string>(),
        )
  if (Option.isSome(queued)) yield* out.status(queued.value)
  // A command whose output is a verdict exits non-zero on the failing value: the report is already on stdout, so a
  // script or a CI step that ran `notre doctor` fails with the installation instead of passing on it.
  const verdict = command.verdict
  const reported = verdict === undefined ? undefined : getAt(decodeObject(output) ?? {}, verdict.field.split('.'))
  if (verdict !== undefined && reported !== undefined && verdict.fail.includes(String(reported))) {
    return yield* cliErrors.failure(
      `${usage} reported ${verdict.field} ${String(reported)}`,
      verdict.hint ?? 'Fix each failing entry above: its own hint says what to change, and running it again is the check.',
    )
  }
  // An empty sign-in list says which installation it read: the page's server may run under another `NOTRECODE_HOME`.
  if (
    target._tag === 'Local' &&
    operationId === 'web.accessRequests' &&
    !settings.json &&
    Option.exists(decodeRequestList(output), listed => listed.requests.length === 0)
  )
    yield* Effect.promise(() => import('../served.ts')).pipe(
      Effect.flatMap(module => module.served.whereRequestsWait),
      Effect.flatMap(line => out.status(line)),
    )

  return output
})
