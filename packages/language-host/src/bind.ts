import { type Contribution, type ObserveEvent, Verdict } from '@notrecode/kernel/contribution'
import { OperationDenied, ProposedChange } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { exposeTools, type Exposure, InternalExposure } from '@notrecode/runtime-contracts/exposure'
import { asPluginService, type CallAs, Codec, matchesOperation } from '@notrecode/plugin-host'
import { Cause, type Duration, Effect, Exit, FiberSet, JsonSchema, Match, Option, Schema, SchemaRepresentation, type Scope } from 'effect'
import type { CallbackReply, CallExit, ContributionSpec, Hello, InvocationInfo, LanguageGrant, OperationSpec } from './protocol.ts'

type Json = Schema.Json

/** A defect raised on behalf of a foreign-language plugin: it crashed, timed out, broke its contract or reported a fault. */
export class LanguagePluginFault extends Schema.TaggedError<LanguagePluginFault>()('LanguagePluginFault', {
  plugin: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message() {
    return `plugin ${this.plugin}: ${this.reason}. ${this.hint}`
  }
}

/** Answers one kernel callback the plugin makes while a call runs. */
export type Callbacks = (request: { readonly operation: string; readonly input: Json }) => Effect.Effect<CallbackReply>

/**
 * How a plugin's code answers a callback on its own thread: as a fiber of the call, so the callback inherits the call's
 * context (spans, `CurrentInvocation`) and is interrupted when the call is.
 */
export interface CallRuntime {
  /** Answers a callback that may wait: interrupting the call interrupts the answer. */
  readonly promise: <A>(effect: Effect.Effect<A>) => Promise<A>
  /** Answers a callback that must not wait (a Wasm plugin on the main thread): same context, run to the end. */
  readonly syncExit: <A>(effect: Effect.Effect<A>) => Exit.Exit<A>
}

/** One way to reach a plugin's code: a process over stdio, an Extism module or a Lua VM. */
export interface Transport {
  readonly call: (request: {
    readonly contribution: ContributionSpec
    readonly payload: Json
    readonly invocation: InvocationInfo
    readonly callbacks: Callbacks
    readonly runtime: CallRuntime
  }) => Effect.Effect<CallExit>
  /**
   * A second reading of a value the contract rejected: Lua has one table type, so an empty list arrives as `{}`. Tried
   * only after the first decode failed, so a correct value never pays for it.
   */
  readonly repair?: (value: Json) => Json
}

const defaultHint = (plugin: string) => `Fix ${plugin} or revert it (plugins.history, plugins.revert); its calls keep failing until it reloads.`

const faultOf = (plugin: string, reason: string, hint = defaultHint(plugin)) => new LanguagePluginFault({ plugin, reason, hint })

/** Patterns are not applied: a regular expression from plugin data could block the host; the plugin validates its own side. */
const schemaOf = (document: Readonly<Record<string, Json>>) =>
  Schema.make<Schema.Codec<unknown, unknown>>(
    SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(document), { patterns: 'ignore' }).ast,
  )

/** The plugin's own operations, typed from its JSON Schemas so every channel validates and describes them. */
const operationsOf = (plugin: string, specs: ReadonlyArray<OperationSpec>) =>
  Effect.forEach(specs, spec =>
    Effect.try({
      try: (): AnyOperation =>
        defineOperation({
          id: spec.id,
          kind: spec.kind,
          description: spec.description,
          input: schemaOf(spec.input),
          output: schemaOf(spec.output),
          ...(spec.error === undefined ? {} : { error: schemaOf(spec.error) }),
          ...(spec.version === undefined ? {} : { version: spec.version }),
        }),
      catch: error =>
        faultOf(
          plugin,
          `the JSON Schema of ${spec.id} cannot become a contract: ${error instanceof Error ? error.message : String(error)}`,
          'Use the JSON Schema draft 2020-12 subset Effect imports (types, properties, required, items, enum of scalars, local $defs).',
        ),
    }),
  )

/** The exposure marks of the plugin's operations; an operation without `expose` stays unclassified, which conformance reports. */
const exposuresOf = (specs: ReadonlyArray<OperationSpec>): ReadonlyArray<Exposure> =>
  specs.flatMap((spec): ReadonlyArray<Exposure> => {
    const expose = spec.expose
    if (expose === undefined) return []
    if ('internal' in expose) return [InternalExposure.make({ operation: spec.id, reason: expose.internal })]
    return [
      {
        _tag: 'Tool',
        operation: spec.id,
        ...(expose.title === undefined ? {} : { title: expose.title }),
        ...(expose.readOnly === undefined ? {} : { readOnly: expose.readOnly }),
        ...(expose.destructive === undefined ? {} : { destructive: expose.destructive }),
      },
    ]
  })

/**
 * Kernel callbacks for one call: the grant decides, then whose call it is (`callAs`, M73: a notification kind the
 * plugin declared is published as its own service), then the kernel runs it, on the runtime the call hands the plugin.
 */
const callbacksFor =
  (options: { readonly plugin: string; readonly grant: LanguageGrant; readonly kernel: KernelShape; readonly callAs: CallAs | undefined }): Callbacks =>
  request =>
    Effect.gen(function* () {
      if (!options.grant.operations.some(pattern => matchesOperation(pattern, request.operation))) {
        const denied = new OperationDenied({
          operationId: request.operation,
          reason: `${options.plugin} runs confined and its grant does not list ${request.operation}`,
          by: `language-host/${options.plugin}`,
          hint: `Add "${request.operation}" to capabilities.access.operations in ${options.plugin}'s notrecode.plugin.json, then grant it: notre plugins enable ${options.plugin} --grant operation:${request.operation}`,
        })
        return { error: yield* Codec.encodeFailure(undefined, denied) } satisfies CallbackReply
      }
      const as = options.callAs?.({ operationId: request.operation, input: request.input }) ?? { _tag: 'AsCaller' }
      if (as._tag === 'Refused') {
        const denied = new OperationDenied({ operationId: request.operation, reason: as.reason, by: `language-host/${options.plugin}`, hint: as.hint })
        return { error: yield* Codec.encodeFailure(undefined, denied) } satisfies CallbackReply
      }
      const invoked = options.kernel.invokeEncoded(request.operation, request.input)
      const exit = yield* Effect.exit(as._tag === 'AsPlugin' ? asPluginService(options.plugin)(invoked) : invoked)
      if (Exit.isSuccess(exit)) return { ok: yield* Codec.encodeValue(undefined, exit.value).pipe(Effect.orElseSucceed(() => null)) } satisfies CallbackReply

      const wire = Cause.findErrorOption(exit.cause)
      if (Option.isNone(wire)) return { error: { _tag: 'Defect', message: String(Cause.squash(exit.cause)) } } satisfies CallbackReply
      const error = wire.value._tag === 'OperationFailed' ? wire.value.error : wire.value
      return { error: yield* Codec.encodeFailure(undefined, error) } satisfies CallbackReply
    }).pipe(Effect.catchCause(cause => Effect.succeed<CallbackReply>({ error: { _tag: 'Defect', message: String(Cause.squash(cause)) } })))

/**
 * The runtime one call hands its plugin: `promise` answers on fibers the call's scope owns, so interrupting the call
 * interrupts a callback still waiting on the kernel; `syncExit` runs with the same context for callbacks that cannot
 * wait.
 */
const callRuntime: Effect.Effect<CallRuntime, never, Scope.Scope> = Effect.gen(function* () {
  const context = yield* Effect.context<never>()
  const runPromise = yield* FiberSet.makeRuntimePromise()

  return {
    promise: effect => runPromise(effect),
    syncExit: effect => Effect.runSyncExitWith(context)(effect),
  } satisfies CallRuntime
})

const decodeVerdict = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.TaggedStruct('Allow', {}),
    Schema.TaggedStruct('Defer', {}),
    Schema.TaggedStruct('Ask', { reason: Schema.String, change: Schema.optionalKey(ProposedChange) }),
    Schema.TaggedStruct('Deny', { reason: Schema.String }),
  ]),
)

const encodeEvent = Effect.fn('event encode')(function* (operation: AnyOperation, event: ObserveEvent<unknown, unknown, unknown>) {
  const input = yield* Codec.encodeValue(operation.input, event.input)
  // `Denied` and `Asked` share one member, so their tag alone cannot narrow it out of the union.
  if ('reason' in event) return { _tag: event._tag, input, reason: event.reason, by: event.by }
  return yield* Match.valueTags(event, {
    Succeeded: event => Effect.map(Codec.encodeValue(operation.output, event.output), output => ({ _tag: event._tag, input, output })),
    Element: event => Effect.map(Codec.encodeValue(operation.output, event.output), output => ({ _tag: event._tag, input, output })),
    Failed: event => Effect.map(Codec.encodeFailure(operation.error, event.error), error => ({ _tag: event._tag, input, error })),
    Completed: event => Effect.succeed({ _tag: event._tag, input, elements: event.elements }),
    Started: event => Effect.succeed({ _tag: event._tag, input }),
  })
})

const kernelTags = new Set(['OperationDenied', 'ApprovalRequired', 'ResolutionError', 'InvalidInput', 'PlanDrift'])

const isKernelError = (json: Json) => typeof json === 'object' && json !== null && '_tag' in json && kernelTags.has(String(json._tag))

/**
 * Turns a plugin's hello into kernel contributions. Every value crosses in the operation's canonical JSON form: the host
 * encodes inputs and decodes outputs and errors with the operation's own Schemas, so a plugin that breaks its contract
 * is a defect of that plugin, never a malformed value reaching a caller.
 */
const bindHello = (options: {
  readonly hello: Hello
  readonly own: ReadonlyArray<AnyOperation>
  readonly transport: Transport
  readonly grant: LanguageGrant
  readonly callTimeout: Duration.Input
  /** Whose call each kernel callback is; absent, every one is the caller's. */
  readonly callAs?: CallAs | undefined
}): ReadonlyArray<Contribution> => {
  const plugin = options.hello.plugin.id
  const own = new Map(options.own.map(operation => [operation.id, operation]))
  const definitionOf = (operationId: string) =>
    Option.match(Option.fromNullishOr(own.get(operationId)), {
      onSome: Effect.succeed,
      onNone: () => Effect.flatMap(Kernel, kernel => Effect.orDie(kernel.operation(operationId))),
    })

  const call = (contribution: ContributionSpec, payload: Json) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const runtime = yield* callRuntime
      return yield* options.transport
        .call({
          contribution,
          payload,
          invocation: {
            participant: { id: invocation.participant.id, kind: invocation.participant.kind },
            correlationId: invocation.correlationId,
          },
          callbacks: callbacksFor({ plugin, grant: options.grant, kernel, callAs: options.callAs }),
          runtime,
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: options.callTimeout,
            orElse: () =>
              Effect.succeed<CallExit>({
                _tag: 'Fault',
                message: `${contribution.name} did not answer within ${String(options.callTimeout)}`,
                hint: `Make ${plugin} answer sooner; its other calls keep being served.`,
              }),
          }),
        )
    }).pipe(Effect.scoped)

  const fault = (exit: Extract<CallExit, { _tag: 'Fault' }>) => Effect.die(faultOf(plugin, exit.message, exit.hint))

  const decodeRepaired = (schema: Schema.Top, value: Json) =>
    Codec.decodeValue(schema, value).pipe(
      Effect.catch(issue =>
        options.transport.repair === undefined ? Effect.fail(issue) : Effect.mapError(Codec.decodeValue(schema, options.transport.repair(value)), () => issue),
      ),
    )

  const settle = (exit: CallExit, operation: AnyOperation, schema: Schema.Top) => {
    if (exit._tag === 'Fault') return fault(exit)
    if (exit._tag === 'Success') {
      return decodeRepaired(schema, exit.value).pipe(
        Effect.catch(issue => Effect.die(faultOf(plugin, `it returned a value its contract rejects: ${issue.message}`))),
      )
    }
    if (isKernelError(exit.error)) return Effect.flatMap(Codec.decodeFailure(undefined, exit.error), Effect.fail)
    if (operation.error === undefined)
      return Effect.die(faultOf(plugin, `${operation.id} has no typed error, yet it failed with ${JSON.stringify(exit.error)}`))
    return decodeRepaired(operation.error, exit.error).pipe(
      Effect.catch(issue => Effect.die(faultOf(plugin, `it failed with an error its contract rejects: ${issue.message}`))),
      Effect.flatMap(Effect.fail),
    )
  }

  const encode = <A>(schema: Schema.Top, value: A) =>
    Codec.encodeValue(schema, value).pipe(Effect.catch(issue => Effect.die(faultOf(plugin, `a value could not be encoded for it: ${issue.message}`))))

  const proxy = (spec: ContributionSpec): Contribution => {
    const meta = { name: spec.name }
    const ordered = {
      ...meta,
      ...(spec.band === undefined ? {} : { band: spec.band }),
      ...(spec.before === undefined ? {} : { before: spec.before }),
      ...(spec.after === undefined ? {} : { after: spec.after }),
    }
    const bind = (body: Contribution['spec']): Contribution => ({ operationId: spec.operation, spec: body })
    switch (spec.phase) {
      case 'admit':
        return bind({
          ...meta,
          phase: 'admit',
          guard: input =>
            Effect.gen(function* () {
              const operation = yield* definitionOf(spec.operation)
              const exit = yield* call(spec, yield* encode(operation.input, input))
              if (exit._tag === 'Fault') return yield* fault(exit)
              if (exit._tag === 'Failure') return Verdict.deny(`${plugin}: ${JSON.stringify(exit.error)}`)
              return yield* decodeVerdict(exit.value).pipe(Effect.catch(() => Effect.die(faultOf(plugin, 'its guard returned something other than a verdict'))))
            }),
        })
      case 'prepare':
        return bind({
          ...ordered,
          phase: 'prepare',
          map: input =>
            Effect.gen(function* () {
              const operation = yield* definitionOf(spec.operation)
              return yield* settle(yield* call(spec, yield* encode(operation.input, input)), operation, operation.input)
            }),
        })
      case 'impl':
        return bind({
          ...meta,
          phase: 'impl',
          ...(spec.strength === undefined ? {} : { strength: spec.strength }),
          ...(spec.overrides === undefined ? {} : { overrides: spec.overrides }),
          run: input =>
            Effect.gen(function* () {
              const operation = yield* definitionOf(spec.operation)
              return yield* settle(yield* call(spec, yield* encode(operation.input, input)), operation, operation.output)
            }),
        })
      case 'finalize':
        return bind({
          ...ordered,
          phase: 'finalize',
          map: (output, input) =>
            Effect.gen(function* () {
              const operation = yield* definitionOf(spec.operation)
              const payload = { input: yield* encode(operation.input, input), output: yield* encode(operation.output, output) }
              return yield* settle(yield* call(spec, payload), operation, operation.output)
            }),
        })
      case 'observe':
        return bind({
          ...meta,
          phase: 'observe',
          tap: (event: ObserveEvent<unknown, unknown, unknown>) =>
            Effect.gen(function* () {
              const operation = yield* definitionOf(spec.operation)
              const exit = yield* call(spec, yield* Effect.orDie(encodeEvent(operation, event)))
              if (exit._tag === 'Fault') return yield* fault(exit)
            }),
        })
    }
  }

  return options.hello.contributions.map(proxy)
}

/** Every contribution the hello declares, plus the exposure marks of its own operations. */
const contributionsOf = (options: Parameters<typeof bindHello>[0]): ReadonlyArray<Contribution> => {
  const exposures = exposuresOf(options.hello.operations)
  const bound = bindHello(options)
  return exposures.length === 0 ? bound : [...bound, exposeTools({ name: options.hello.plugin.id, entries: exposures })]
}

/** Faults, typed operations and contributions built from a plugin's hello. */
export class Bind {
  static readonly fault = faultOf
  static readonly operations = operationsOf
  static readonly contributions = contributionsOf
}
