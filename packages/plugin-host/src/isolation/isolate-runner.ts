/**
 * The isolated plugin child. The host starts it as `node --permission --allow-fs-read=<runtime roots, plugin root,
 * granted paths> [--allow-fs-write=…] [--allow-child-process] <this file>` with an empty environment, sends `init`,
 * and from then on talks to it only through the frames of `protocol.ts` on stdin/stdout. Nothing in the host imports
 * this file.
 *
 * The plugin's setup runs here with a capability-scoped `Kernel` (invoke asks the host, which checks the grant), a
 * `Secrets` that resolves granted aliases through the host, a `PluginControl` that answers the plugin's own config,
 * and the Node platform services, limited by the permission model.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { claimProcessName, titleProcess } from '@notrecode/host'
import { type Contribution, type EachContribution, type ObserveEvent } from '@notrecode/kernel/contribution'
import { OperationDenied, ApprovalRequired, InvalidInput, PlanDrift, ResolutionError, WireError } from '@notrecode/kernel/errors'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { type Plugin } from '@notrecode/kernel/plugin'
import { Cause, Context, Deferred, Effect, Exit, FiberMap, Match, Option, Queue, Redacted, Schema, Scope, Stdio, Stream } from 'effect'
import { Codec } from './codec.ts'
import { PluginApiChildModules, pluginApiRegistry } from '../plugin-api.ts'
import {
  type AskRequest,
  BridgeFault,
  type ChildFrame,
  type ContributionMeta,
  decodeHostFrame,
  encodeChildFrame,
  type HostFrame,
  type OperationMeta,
  type RemoteExit,
  type RunCall,
} from './protocol.ts'

type Json = typeof Schema.Json.Type
type Spec = Contribution['spec']

/** Same keys as `@notrecode/runtime`'s services: a context entry is found by its key, so the plugin's own import resolves to these. */
const Secrets = Context.Service<{ readonly resolve: (ref: string) => Effect.Effect<Redacted.Redacted<string>, unknown> }>('notrecode/runtime/Secrets')
const PluginControl = Context.Service<{ readonly settingsOf: (id: string) => Effect.Effect<Json | undefined> }>('notrecode/runtime/PluginControl')

// Frames own stdout: anything a plugin prints goes to stderr, where the host keeps the tail for crash reports.
for (const level of ['log', 'info', 'debug'] as const) Reflect.set(globalThis.console, level, globalThis.console.error)

const InvokeError = Schema.Union([OperationDenied, ApprovalRequired, ResolutionError, InvalidInput, PlanDrift])

const isPlugin = (value: unknown): value is Plugin<unknown> =>
  typeof value === 'object' && value !== null && 'id' in value && 'version' in value && 'setup' in value && Effect.isEffect(value.setup)

const isEach = (value: Contribution | EachContribution): value is EachContribution => 'select' in value

const isOperation = (value: unknown): value is AnyOperation =>
  typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'kind' in value && 'input' in value && 'output' in value

const messageOf = (cause: Cause.Cause<unknown>) => {
  const squashed = Cause.squash(cause)
  return squashed instanceof Error ? `${squashed.name}: ${squashed.message}` : String(squashed)
}

const metaOf = (index: number, contribution: Contribution): ContributionMeta => {
  const spec = contribution.spec
  return {
    index,
    operationId: contribution.operationId,
    phase: spec.phase,
    name: spec.name,
    ...(spec.scope === undefined ? {} : { scope: spec.scope }),
    ...(spec.match === undefined ? {} : { match: spec.match }),
    ...('band' in spec && spec.band !== undefined ? { band: spec.band } : {}),
    ...('before' in spec && spec.before !== undefined ? { before: spec.before } : {}),
    ...('after' in spec && spec.after !== undefined ? { after: spec.after } : {}),
    ...('strength' in spec && spec.strength !== undefined ? { strength: spec.strength } : {}),
    ...('overrides' in spec && spec.overrides !== undefined ? { overrides: spec.overrides } : {}),
  }
}

const decodeJsonRecordEffect = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))
const decodeJsonRecordOption = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** A codec's JSON Schema with its `$defs` at the root, for the host to publish; nothing when the Schema has no JSON form. */
const jsonSchemaOf = (codec: Schema.Top) =>
  Effect.try(() => {
    const document = Schema.toJsonSchemaDocument(codec)
    return Object.keys(document.definitions).length === 0 ? document.schema : { ...document.schema, $defs: document.definitions }
  }).pipe(Effect.flatMap(decodeJsonRecordEffect), Effect.option)

/** The host proxies only unary `around` and `impl` (streaming ones are refused when the plugin loads). */
const unaryOf = <A, E, R>(result: Effect.Effect<A, E, R> | Stream.Stream<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.isEffect(result) ? result : Effect.die(new BridgeFault({ reason: 'a streaming contribution was called through the isolation bridge' }))

const unsupported = (what: string) =>
  Effect.die(new BridgeFault({ reason: `${what} is not available to an isolated plugin; ask the person to grant it "trusted" to run in-process` }))

/**
 * The plugin API this child provides: the host names each module's file, and a shim next to the plugin reads this
 * registry, so the plugin's `import '@notrecode/kernel'` gets the very kernel the bridge speaks. Lazy on purpose: a
 * module loads only when the plugin imports the shim that asks for it, so an isolated child pays for what it uses.
 */
const registerPluginApi = Effect.fn('plugin api register')(function* (args: ReadonlyArray<string>) {
  const arg = args[0]
  if (arg === undefined) return
  const modules = yield* Effect.orDie(Schema.decodeUnknownEffect(PluginApiChildModules)(arg))
  const registry = pluginApiRegistry()
  for (const module of modules) {
    const url = module.url
    if (url === undefined) continue
    // A checkout names each package's own file. A bundle names one file that answers every specifier (`load`), because it
    // inlined the packages and has no per-package file to point at.
    registry[module.specifier] = async () => {
      const loaded = await import(url)
      // A bundled file answers every specifier itself; a checkout's module file is the module.
      if ('load' in loaded && typeof loaded.load === 'function') return loaded.load(module.specifier)
      return loaded
    }
  }
})

/** What a rejected `import` says, with the code Node attached (`ERR_MODULE_NOT_FOUND`, `ERR_ACCESS_DENIED`). */
const describeImportError = (error: unknown) => {
  if (!(error instanceof Error)) return String(error)
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  const missing = code === undefined ? undefined : missingModule(code, error.message)
  if (missing !== undefined)
    return `it imports ${missing}, ${isPath(missing) ? 'which is not in the plugin' : 'which the host does not provide'} (${code}): ${error.message}`
  return `${code === undefined ? '' : `${code}: `}${error.message}`
}

/** Node names a missing file of the plugin's own by its absolute path or URL: the plugin's mistake, not the host's. */
const isPath = (module: string) => module.startsWith('/') || module.startsWith('file:') || /^[A-Za-z]:[\\/]/.test(module)

/**
 * The module a failed import named, as the plugin wrote it. Node names a missing package as written, but a part of a
 * package that is not exported only by its subpath and the package's manifest path.
 */
const missingModule = (code: string, message: string) => {
  if (code === 'ERR_MODULE_NOT_FOUND') return /^Cannot find (?:package|module) '([^']+)'/.exec(message)?.[1]
  if (code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') return undefined
  const subpath = /subpath '\.\/([^']+)'/.exec(message)?.[1]
  const manifest = /node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json/.exec(message)?.[1]
  return subpath === undefined || manifest === undefined ? undefined : `${manifest}/${subpath}`
}

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  yield* registerPluginApi(yield* stdio.args)
  // audit-justified unbounded-queue: frames are written as fast as stdout drains; the host bounds calls by its timeouts
  const outbox = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(outbox).pipe(
    Stream.map(line => `${line}\n`),
    Stream.run(stdio.stdout({ endOnDone: false })),
    Effect.ignore,
    Effect.forkScoped,
  )
  const send = (frame: ChildFrame) => Queue.offer(outbox, encodeChildFrame(frame))
  const asks = new Map<number, Deferred.Deferred<RemoteExit>>()
  let askCount = 0
  const ask = (run: number, request: AskRequest) =>
    Effect.suspend(() => {
      const id = ++askCount
      return Effect.gen(function* () {
        const answer = yield* Deferred.make<RemoteExit>()
        asks.set(id, answer)
        yield* send({ t: 'ask', id, run, request })
        return yield* Deferred.await(answer)
      }).pipe(Effect.ensuring(Effect.sync(() => asks.delete(id))))
    })

  const definitions = new Map<string, AnyOperation>()
  const contributions: Array<Spec> = []
  const operationIds: Array<string> = []
  let pluginId = ''

  /** Turns the host's answer into what the plugin expects: a decoded value, its typed failure, or a defect. */
  const settle = (exit: RemoteExit, output: Schema.Top | undefined, error: Schema.Top | undefined) => {
    if (exit._tag === 'Success') return Effect.orDie(Codec.decodeValue(output, exit.value))
    if (exit._tag === 'Failure') return Effect.flatMap(Codec.decodeFailure(error, exit.error), Effect.fail)
    return Effect.die(new BridgeFault({ reason: exit.message }))
  }

  /**
   * Another plugin's operation, as far as this plugin may call it: the host answers whether it serves it to this plugin's
   * grant (`Lookup`), and the definition is JSON in and out, since the child never has the other plugin's Schemas. A
   * caller that holds the real definition (`NotificationKinds.publish` holds `notifyPublish`) invokes with that one.
   */
  const foreignOperation = (run: number, operationId: string): Effect.Effect<AnyOperation, ResolutionError> =>
    Effect.flatMap(ask(run, { _tag: 'Lookup', operationId }), exit => {
      const kind = exit._tag === 'Success' && typeof exit.value === 'object' && exit.value !== null && 'kind' in exit.value ? exit.value.kind : undefined
      if (kind === 'query' || kind === 'mutation' || kind === 'stream' || kind === 'subscription') {
        // SAFETY: the kind is one of the four checked above, and the Json schemas accept any value the wire carries; the
        // host decodes the input and output against the real definition, so this one only names the operation for the call.
        const named = defineOperation({ id: operationId, kind, input: Schema.Json, output: Schema.Json, error: Schema.Json }) as AnyOperation

        return Effect.succeed(named)
      }
      return Effect.fail(
        new ResolutionError({
          operationId,
          kind: 'UnknownOperation',
          involved: [pluginId],
          message: `${pluginId} runs isolated, and the host serves it no ${operationId}`,
          hint: `Grant ${pluginId} the operation (notre plugins enable ${pluginId} --grant operation:${operationId}) and load the plugin that provides it.`,
        }),
      )
    })

  const kernelFor = (run: number): KernelShape => ({
    invoke: (operation, input) =>
      Effect.gen(function* () {
        const encoded = yield* Effect.orDie(Codec.encodeValue(operation.input, input))
        const exit = yield* ask(run, { _tag: 'Invoke', operationId: operation.id, input: encoded })
        if (exit._tag === 'Success') return yield* Effect.orDie(Schema.decodeUnknownEffect(Schema.toCodecJson(operation.output))(exit.value))
        if (exit._tag === 'Defect') return yield* Effect.die(new BridgeFault({ reason: exit.message }))
        const kernelError = Schema.decodeUnknownOption(Schema.toCodecJson(InvokeError))(exit.error)
        if (Option.isSome(kernelError)) return yield* Effect.fail(kernelError.value)
        if (operation.error === undefined) return yield* Effect.die(new BridgeFault({ reason: `${operation.id} failed: ${JSON.stringify(exit.error)}` }))
        return yield* Effect.fail(yield* Effect.orDie(Schema.decodeUnknownEffect(Schema.toCodecJson(operation.error))(exit.error)))
      }),
    stream: () => Stream.unwrap(unsupported('Kernel.stream')),
    invokeEncoded: (operationId, input) =>
      Effect.gen(function* () {
        const exit = yield* ask(run, { _tag: 'Invoke', operationId, input: yield* Effect.orDie(Codec.encodeValue(undefined, input)) })
        if (exit._tag === 'Success') return exit.value
        if (exit._tag === 'Defect') return yield* Effect.die(new BridgeFault({ reason: exit.message }))
        return yield* Effect.fail(yield* Effect.orDie(Schema.decodeUnknownEffect(Schema.toCodecJson(WireError))(exit.error)))
      }),
    streamEncoded: () => Stream.unwrap(unsupported('Kernel.streamEncoded')),
    streamEncodedElements: () => Stream.unwrap(unsupported('Kernel.streamEncodedElements')),
    explain: () => unsupported('Kernel.explain'),
    judge: () => unsupported('Kernel.judge'),
    operations: Effect.sync(() => [...definitions.values()]),
    operation: operationId =>
      Option.match(Option.fromNullishOr(definitions.get(operationId)), {
        onSome: Effect.succeed,
        onNone: () => foreignOperation(run, operationId),
      }),
    generation: unsupported('Kernel.generation'),
    generations: Stream.unwrap(unsupported('Kernel.generations')),
    planCache: unsupported('Kernel.planCache'),
    reload: () => unsupported('Kernel.reload'),
    refresh: () => unsupported('Kernel.refresh'),
    pin: unsupported('Kernel.pin'),
  })

  const services = (run: number) =>
    Context.make(Kernel, kernelFor(run)).pipe(
      Context.add(KernelHandle, {
        current: Effect.succeed(kernelFor(run)),
        ready: Effect.succeed(kernelFor(run)),
        own: unsupported('KernelHandle.own'),
        retired: Effect.never,
      }),
      Context.add(Secrets, {
        resolve: (ref: string) =>
          Effect.flatMap(ask(run, { _tag: 'Secret', ref }), exit =>
            exit._tag === 'Success' && typeof exit.value === 'string'
              ? Effect.succeed(Redacted.make(exit.value))
              : exit._tag === 'Failure'
                ? Effect.flatMap(Codec.decodeFailure(undefined, exit.error), Effect.fail)
                : Effect.die(new BridgeFault({ reason: exit._tag === 'Defect' ? exit.message : 'the host answered a secret with a non-string' })),
          ),
      }),
      Context.add(PluginControl, {
        settingsOf: (id: string) =>
          id !== pluginId
            ? unsupported(`the settings of ${id}`)
            : Effect.flatMap(ask(run, { _tag: 'Settings' }), exit =>
                exit._tag === 'Success'
                  ? Effect.succeed(exit.value === null ? undefined : exit.value)
                  : Effect.die(new BridgeFault({ reason: 'the host could not read the settings' })),
              ),
      }),
    )

  const definitionOf = (operationId: string) => definitions.get(operationId)

  const remoteNext =
    (run: number, operationId: string) =>
    <A>(input: A) => {
      const operation = definitionOf(operationId)
      return Effect.gen(function* () {
        const encoded = yield* Effect.orDie(Codec.encodeValue(operation?.input, input))
        return yield* settle(yield* ask(run, { _tag: 'Next', input: encoded }), operation?.output, operation?.error)
      })
    }

  const observed = (operation: AnyOperation | undefined, json: Json) =>
    Effect.gen(function* () {
      const event = Option.getOrElse(decodeJsonRecordOption(json), (): Record<string, Json> => ({}))
      const input = yield* Effect.orDie(Codec.decodeValue(operation?.input, event['input'] ?? null))
      const tag = event['_tag']
      if (tag === 'Succeeded' || tag === 'Element')
        return { _tag: tag, input, output: yield* Effect.orDie(Codec.decodeValue(operation?.output, event['output'] ?? null)) } satisfies ObserveEvent<
          unknown,
          unknown,
          unknown
        >
      if (tag === 'Failed')
        return { _tag: 'Failed', input, error: yield* Codec.decodeFailure(operation?.error, event['error'] ?? null) } satisfies ObserveEvent<
          unknown,
          unknown,
          unknown
        >

      if (tag === 'Completed') return { _tag: 'Completed', input, elements: Number(event['elements'] ?? 0) } satisfies ObserveEvent<unknown, unknown, unknown>
      if (tag === 'Denied' || tag === 'Asked')
        return { _tag: tag, input, reason: String(event['reason'] ?? ''), by: String(event['by'] ?? '') } satisfies ObserveEvent<unknown, unknown, unknown>
      return { _tag: 'Started', input } satisfies ObserveEvent<unknown, unknown, unknown>
    })

  /** Runs one phase call of contribution `index` and encodes what it returned. */
  const execute = (run: number, index: number, call: RunCall): Effect.Effect<Json, unknown> =>
    Effect.gen(function* () {
      const spec = contributions[index]
      const operationId = operationIds[index] ?? ''
      if (spec === undefined) return yield* Effect.die(new BridgeFault({ reason: `no contribution ${index}` }))
      const operation = definitionOf(operationId)
      const decodeInput = (json: Json) => Effect.orDie(Codec.decodeValue(operation?.input, json))
      const output = <A>(value: A) => Effect.orDie(Codec.encodeValue(operation?.output, value))
      const mismatch = Effect.die(new BridgeFault({ reason: `contribution ${index} is a ${spec.phase}, not a ${call._tag}` }))
      const handled = Match.valueTags(call, {
        Guard: guard =>
          spec.phase !== 'admit'
            ? mismatch
            : Effect.gen(function* () {
                return yield* Effect.orDie(Codec.encodeValue(undefined, yield* spec.guard(yield* decodeInput(guard.input))))
              }),
        Prepare: prepare =>
          spec.phase !== 'prepare'
            ? mismatch
            : Effect.gen(function* () {
                return yield* Effect.orDie(Codec.encodeValue(operation?.input, yield* spec.map(yield* decodeInput(prepare.input))))
              }),
        Around: around =>
          spec.phase !== 'around'
            ? mismatch
            : Effect.gen(function* () {
                return yield* output(yield* unaryOf(spec.wrap(remoteNext(run, operationId))(yield* decodeInput(around.input))))
              }),
        Impl: impl =>
          spec.phase !== 'impl'
            ? mismatch
            : Effect.gen(function* () {
                return yield* output(
                  yield* unaryOf(spec.run(yield* decodeInput(impl.input), impl.previous ? Option.some(remoteNext(run, operationId)) : Option.none())),
                )
              }),
        Finalize: finalize =>
          spec.phase !== 'finalize'
            ? mismatch
            : Effect.gen(function* () {
                return yield* output(
                  yield* spec.map(yield* Effect.orDie(Codec.decodeValue(operation?.output, finalize.output)), yield* decodeInput(finalize.input)),
                )
              }),
        Observe: observe =>
          spec.phase !== 'observe'
            ? mismatch
            : Effect.gen(function* () {
                yield* spec.tap(yield* observed(operation, observe.event))

                return null
              }),
      })
      return yield* handled
    }).pipe(Effect.provideContext(services(run)))

  const exitOf = (index: number, exit: Exit.Exit<Json, unknown>) =>
    Effect.gen(function* () {
      if (Exit.isSuccess(exit)) return { _tag: 'Success', value: exit.value } satisfies RemoteExit
      const failure = Cause.findErrorOption(exit.cause)
      if (Option.isSome(failure))
        return { _tag: 'Failure', error: yield* Codec.encodeFailure(definitionOf(operationIds[index] ?? '')?.error, failure.value) } satisfies RemoteExit

      return { _tag: 'Defect', message: messageOf(exit.cause) } satisfies RemoteExit
    })

  const runs = yield* FiberMap.make<number>()
  const setupScope = yield* Scope.make()

  const init = (frame: Extract<HostFrame, { t: 'init' }>) =>
    Effect.gen(function* () {
      pluginId = frame.id
      // `node --permission <runner>` names nothing in a process list: the plugin it runs does, and its id is the one the
      // host registered (`notre plugins list`).
      titleProcess(`notre plugin ${frame.id}`)
      // `unknown` from a rejected import is all a person gets: name the error and its message, the file, and the node flags
      // the host chose, because a denied read and a missing package read the same through `Effect.tryPromise`.
      const module: { readonly default?: unknown; readonly contracts?: unknown } = yield* Effect.tryPromise({
        try: () => import(frame.entry),
        catch: error => new BridgeFault({ reason: `${frame.entry}: ${describeImportError(error)}` }),
      })
      const plugin = module.default
      if (!isPlugin(plugin)) return yield* Effect.fail(new BridgeFault({ reason: `${frame.entry}: the default export must be a plugin (definePlugin)` }))
      const contracts = Array.isArray(module.contracts) ? module.contracts.filter(isOperation) : []
      for (const operation of [...contracts, ...(plugin.operations ?? [])]) definitions.set(operation.id, operation)
      // `definePlugin` erases what setup requires; this context is everything an isolated plugin may use, and a missing
      // service fails the setup with its name, which the host reports.
      // SAFETY: `definePlugin` erased the setup's requirements to `unknown`; the context provided above is everything an
      // isolated plugin may use, and a service it still lacks fails the setup by name instead of type-checking here.
      const setup = Effect.provideContext(plugin.setup, Context.merge(yield* Effect.context<never>(), services(0))) as Effect.Effect<
        ReadonlyArray<Contribution | EachContribution>,
        unknown,
        Scope.Scope
      >
      const made = yield* Scope.provide(setup, setupScope)
      const metas: Array<ContributionMeta> = []
      const declare = (contribution: Contribution, conditional: boolean) => {
        metas.push({ ...metaOf(contributions.length, contribution), ...(conditional ? { conditional } : {}) })
        contributions.push(contribution.spec)
        operationIds.push(contribution.operationId)
      }
      for (const contribution of made) {
        if (!isEach(contribution)) {
          declare(contribution, false)
          continue
        }
        // `select` cannot cross the bridge: it runs here against every operation the plugin knows, and the host keeps
        // each match conditional, so the generation skips it when that operation is not loaded.
        const targets = [...definitions.values()].filter(operation => contribution.select(operation))
        if (targets.length === 0)
          return yield* Effect.fail(
            new BridgeFault({
              reason: 'a whenLoaded or contributeEach contribution matches none of the operations the plugin knows',
              hint: 'Export the operations it targets from the plugin entry as `contracts` (export const contracts = [toolsExposed]).',
            }),
          )
        for (const operation of targets) declare({ operationId: operation.id, spec: contribution.build(operation) }, true)
      }
      const operations: ReadonlyArray<OperationMeta> = yield* Effect.forEach(plugin.operations ?? [], operation =>
        Effect.gen(function* () {
          const inputSchema = yield* jsonSchemaOf(operation.input)
          const outputSchema = yield* jsonSchemaOf(operation.output)

          return {
            id: operation.id,
            kind: operation.kind,
            ...(operation.description === undefined ? {} : { description: operation.description }),
            ...(operation.version === undefined ? {} : { version: operation.version }),
            ...(Option.isNone(inputSchema) ? {} : { inputSchema: inputSchema.value }),
            ...(Option.isNone(outputSchema) ? {} : { outputSchema: outputSchema.value }),
          }
        }),
      )
      yield* send({ t: 'ready', operations, contributions: metas })
    }).pipe(Effect.catchCause(cause => send({ t: 'setup-failed', message: messageOf(cause) })))

  const handle = (frame: HostFrame) => {
    switch (frame.t) {
      case 'init':
        // Forked: a setup that asks the host (its settings, a secret) needs this loop to read the answer.
        return Effect.asVoid(Effect.forkScoped(init(frame)))
      case 'run':
        return Effect.asVoid(
          FiberMap.run(
            runs,
            frame.id,
            Effect.exit(execute(frame.id, frame.contribution, frame.call)).pipe(
              Effect.flatMap(exit => exitOf(frame.contribution, exit)),
              Effect.flatMap(exit => send({ t: 'done', id: frame.id, exit })),
            ),
          ),
        )
      case 'answer':
        return Effect.asVoid(
          Option.match(Option.fromNullishOr(asks.get(frame.id)), { onNone: () => Effect.void, onSome: answer => Deferred.succeed(answer, frame.exit) }),
        )
      case 'cancel':
        return FiberMap.remove(runs, frame.id)
    }
  }

  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line =>
      Effect.flatMap(decodeHostFrame(line), handle).pipe(Effect.catch(error => Effect.logError(`isolate: bad frame: ${error.message}`))),
    ),
  )
})

// The host spawns this file as the child's own entry (`node --permission … <this file>`), so its name is this process's
// to set; `init` names it once the plugin's id arrives.
claimProcessName()
NodeRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(NodeServices.layer)))
