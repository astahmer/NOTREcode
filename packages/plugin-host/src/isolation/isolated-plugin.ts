import { type Contribution, type EachContribution, type ObserveEvent } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerGrant, CallerOwner, CallerSession, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation } from '@notrecode/kernel/operation'
import { type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Cause, type Context, Deferred, type Duration, Effect, Exit, Match, Option, Queue, Ref, Schema, Scope, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Codec } from './codec.ts'
import { PluginApiChildModules, type PluginApiChildModule } from '../plugin-api.ts'
import {
  type AskRequest,
  type ChildFrame,
  type ContributionMeta,
  decodeChildFrame,
  decodeVerdict,
  encodeHostFrame,
  type HostFrame,
  type IsolatedSpec,
  type IsolationGrant,
  matchesOperation,
  type OperationMeta,
  type RemoteExit,
  type RunCall,
} from './protocol.ts'

type Json = typeof Schema.Json.Type

/** A defect raised on behalf of an isolated plugin: its child crashed, timed out or broke the protocol. */
export class IsolatedPluginFault extends Schema.TaggedError<IsolatedPluginFault>()('IsolatedPluginFault', {
  plugin: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message() {
    return `isolated plugin ${this.plugin}: ${this.reason}. ${this.hint}`
  }
}

export interface IsolationSettings {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly node: string
  readonly runner: string
  /** notrecode's own code and dependencies: what the child must read to import the kernel and Effect. */
  readonly runtimeRoots: ReadonlyArray<string>
  readonly callTimeout: Duration.Input
  readonly readyTimeout: Duration.Input
  readonly maxMemoryMb: number
  /** Resolves a granted `secret:ALIAS` host-side; absent means no secret resolves. */
  readonly resolveSecret: (ref: string) => Effect.Effect<string, unknown>
  /** The plugin's own config (`PluginControl.settingsOf`). */
  readonly settingsOf: (id: string) => Effect.Effect<Json | undefined, unknown>
  readonly network: NetworkDenial
}

/** How a child not granted `net` loses the network, which Node's permission model cannot take away. */
export type NetworkDenial =
  | { readonly _tag: 'Wrapped'; readonly prefix: readonly [string, ...Array<string>] }
  /** No wrapper here; `allowUnenforced` runs the child with the network anyway, otherwise it is refused. */
  | { readonly _tag: 'Unavailable'; readonly reason: string; readonly hint?: string; readonly allowUnenforced: boolean }

/**
 * Whose call one of an isolated plugin's kernel calls is (M73). `AsCaller`, every call but a few: it runs as whoever
 * called the plugin's operation, with their grant, as before. `AsPlugin`: it runs as the plugin's own service
 * (`service:<plugin>`, on behalf of that caller), the identity a producer publishes its notification kinds under, which
 * the plugin's code cannot claim from its own process. `Refused`: the host says why, as a denied operation.
 */
export type BridgedCall =
  | { readonly _tag: 'AsCaller' }
  | { readonly _tag: 'AsPlugin' }
  | { readonly _tag: 'Refused'; readonly reason: string; readonly hint: string }

/** Decides `BridgedCall` for one call the plugin makes, after its grant allowed the operation. */
export type CallAs = (request: { readonly operationId: string; readonly input: Json }) => BridgedCall

/**
 * Runs one call as `plugin`'s own service, on behalf of whoever called it (`BridgedCall`'s `AsPlugin`). The caller's
 * grant, session and owner standing do not carry over, as for a trusted producer publishing from its own process; the
 * caller stays named in `onBehalfOf`, so an audience that follows it (`Caller`) still reaches that person.
 */
export const asPluginService =
  (plugin: string) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const caller = yield* CurrentInvocation
      return yield* call.pipe(
        Effect.provideService(CurrentInvocation, {
          participant: { id: plugin, kind: 'service', onBehalfOf: caller.participant },
          scope: caller.scope,
          correlationId: caller.correlationId,
        }),
        Effect.provideService(CallerGrant, undefined),
        Effect.provideService(CallerSession, undefined),
        Effect.provideService(CallerOwner, false),
      )
    })

interface RunContext {
  /** `around`'s `next` or `impl`'s `previous`, encoded in and out. */
  readonly next: Option.Option<(input: Json) => Effect.Effect<RemoteExit>>
  readonly kernel: KernelShape
  readonly context: Context.Context<never>
}

const keepTail = (limit: number) => {
  let text = ''
  return {
    push: (chunk: string) => {
      text = (text + chunk).slice(-limit)
    },
    text: () => text.trim(),
  }
}

/**
 * `around`'s `next` / `impl`'s `previous` as the kernel hands them over: the next an erased `wrap` receives and returns,
 * unary here, since streaming ones are refused at load.
 */
type NextRun = ReturnType<Extract<Contribution['spec'], { readonly phase: 'around' }>['wrap']>

const isStreamingKind = (kind: string) => kind === 'stream' || kind === 'subscription'

/** The node flags that confine one isolated plugin to its grant. */
const permissionArgs = (options: { readonly settings: IsolationSettings; readonly root: string; readonly grant: IsolationGrant }) => [
  '--permission',
  ...[...options.settings.runtimeRoots, options.root, ...options.grant.read].map(path => `--allow-fs-read=${path}`),
  ...options.grant.write.map(path => `--allow-fs-write=${path}`),
  ...(options.grant.childProcess ? ['--allow-child-process'] : []),
  '--no-warnings',
  `--max-old-space-size=${options.settings.maxMemoryMb}`,
  options.settings.runner,
]

/**
 * The command one isolated child runs: `node` with its permission flags, under the network-deny wrapper unless the
 * grant includes `net`. Fails closed: no wrapper and no explicit `allowUnenforced` means the plugin does not start.
 */
const commandFor = Effect.fn('command for')(function* (options: {
  readonly settings: IsolationSettings
  readonly root: string
  readonly grant: IsolationGrant
  readonly plugin: string
}) {
  const node = { command: options.settings.node, args: permissionArgs(options), network: options.grant.net ? 'granted' : 'unenforced' }
  if (options.grant.net) return node
  const denial = options.settings.network
  if (denial._tag === 'Wrapped') {
    const [program, ...prefix] = denial.prefix
    return { command: program, args: [...prefix, node.command, ...node.args], network: 'denied' }
  }
  if (denial.allowUnenforced) {
    yield* Effect.logWarning(`isolated plugin ${options.plugin} runs with network access it was not granted: ${denial.reason}`)
    return node
  }
  return yield* new IsolatedPluginFault({
    plugin: options.plugin,
    reason: `it is not granted network access and this host cannot take it away: ${denial.reason}`,
    hint:
      denial.hint ??
      `Grant it the network (notre plugins enable ${options.plugin} --grant net), run it in-process instead (notre plugins enable ${options.plugin} --grant trusted), install the platform's sandbox (sandbox-exec on macOS, unshare on Linux) or set plugins.isolationNetwork.denyWrapper to a command prefix that denies the network; to run such plugins with the network anyway, set plugins.isolationNetwork.allowUnenforced to true.`,
  })
})

/** Any JSON on the host side, described by the child's real JSON Schema when it sent one (the child validates). */
const describedJson = (jsonSchema: OperationMeta['inputSchema']) =>
  jsonSchema === undefined ? Schema.Json : Schema.Json.check(Schema.makeFilter(() => true, { toJsonSchema: () => jsonSchema }))

/** Operations an isolated plugin defines: JSON contracts on the host side; the child validates with the real Schemas. */
const operationOf = (meta: OperationMeta): AnyOperation =>
  defineOperation({
    id: meta.id,
    kind: meta.kind,
    input: describedJson(meta.inputSchema),
    output: describedJson(meta.outputSchema),
    error: Schema.Json,
    ...(meta.description === undefined ? {} : { description: meta.description }),
    ...(meta.version === undefined ? {} : { version: meta.version }),
  })

/** A child that answered `ready`. */
interface Started {
  readonly operations: ReadonlyArray<AnyOperation>
  /** The proxies of one generation. */
  readonly contributions: Effect.Effect<ReadonlyArray<Contribution | EachContribution>, IsolatedPluginFault>
  /** Whether another generation may use it: not after a crash, nor when its setup read more of the host than its settings. */
  readonly reusable: () => boolean
}

/** One child and the generations that hold it: the last one to close stops it. */
interface Running {
  readonly scope: Scope.Closeable
  /** The plugin's settings when it started, encoded; its setup may have read them. */
  readonly settings: Option.Option<string>
  users: number
  started: Started | undefined
}

/**
 * A plugin whose code runs in its own `node --permission` child. Its setup starts the child, waits for the contributions
 * the plugin declares and registers a proxy for each; every phase call crosses the bridge. A later generation with this
 * same plugin (its code, version and grant are fixed here) keeps the child instead of starting another, unless what its
 * setup read may have changed: its settings differ, or it asked the host for a secret or an operation.
 */
export const makeIsolatedPlugin = (options: {
  readonly spec: IsolatedSpec
  /** Version-stamped, like every hot plugin. */
  readonly version: string
  /** Absolute file URL of the entry module. */
  readonly entryUrl: string
  /** The plugin's content directory: readable by the child. */
  readonly root: string
  readonly settings: IsolationSettings
  /** What the child registers as its plugin API, so the plugin resolves the modules this process runs. */
  readonly api: ReadonlyArray<PluginApiChildModule>
  /** Whose call each kernel call is; absent, every one is the caller's. */
  readonly callAs?: CallAs
}): Plugin<unknown> => {
  const { spec, settings } = options
  const plugin = spec.id
  const grant = spec.grant
  let operations: ReadonlyArray<AnyOperation> = []

  const fault = (reason: string, hint = `Fix ${plugin} or revert it (plugins.history, plugins.revert); its other calls keep failing until it reloads.`) =>
    new IsolatedPluginFault({ plugin, reason, hint })

  const start = Effect.gen(function* () {
    const command = yield* commandFor({ settings, root: options.root, grant, plugin })
    yield* Effect.annotateCurrentSpan('network', command.network)
    const wrapperHint = command.network === 'denied' ? '; if the network-deny wrapper is what fails, see plugins.isolationNetwork' : ''
    const args =
      options.api.length === 0
        ? command.args
        : [
            ...command.args,
            Schema.encodeSync(PluginApiChildModules)(options.api.map(({ specifier, url }) => (url === undefined ? { specifier } : { specifier, url }))),
          ]
    const handle = yield* settings.spawner
      .spawn(ChildProcess.make(command.command, args, { env: {}, extendEnv: false, forceKillAfter: '1 second' }))
      .pipe(
        Effect.mapError(error =>
          fault(`its process (${command.command}) could not start: ${error.message}`, `Check the Node binary the host uses${wrapperHint}.`),
        ),
      )
    // audit-justified unbounded-queue: one frame per call the kernel routes to this plugin, bounded by the callers
    const outbox = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(outbox).pipe(
      Stream.map(line => `${line}\n`),
      Stream.encodeText,
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkScoped,
    )
    const send = (frame: HostFrame) => Queue.offer(outbox, encodeHostFrame(frame))
    const stderr = keepTail(4_000)
    yield* handle.stderr.pipe(
      Stream.decodeText,
      Stream.runForEach(chunk => Effect.sync(() => stderr.push(chunk))),
      Effect.ignore,
      Effect.forkScoped,
    )

    const ready = yield* Deferred.make<Extract<ChildFrame, { t: 'ready' }>, IsolatedPluginFault>()
    const crashed = yield* Ref.make<Option.Option<IsolatedPluginFault>>(Option.none())
    const pending = new Map<number, Deferred.Deferred<RemoteExit, IsolatedPluginFault>>()
    const runs = new Map<number, RunContext>()
    let runCount = 0
    let isReady = false
    let setupReadHost = false
    const handleRef = yield* KernelHandle

    const allowed = (operationId: string) => grant.operations.some(pattern => matchesOperation(pattern, operationId))

    const denied = (request: { readonly operationId: string; readonly reason: string; readonly hint: string }) =>
      Effect.map(
        Codec.encodeFailure(
          undefined,
          new OperationDenied({ operationId: request.operationId, reason: request.reason, by: `isolation/${plugin}`, hint: request.hint }),
        ),
        (error): RemoteExit => ({ _tag: 'Failure', error }),
      )

    /** Encodes what a host-side call (an invoke, a `next`) ended with, for the child. */
    const remoteOf = <A>(exit: Exit.Exit<A, unknown>, encode: (value: A) => Effect.Effect<Json, unknown>, error: Schema.Top | undefined) =>
      Effect.gen(function* () {
        if (Exit.isSuccess(exit))
          return yield* encode(exit.value).pipe(
            Effect.map((value): RemoteExit => ({ _tag: 'Success', value })),
            Effect.orElseSucceed((): RemoteExit => ({ _tag: 'Defect', message: 'the host could not encode a value for the plugin' })),
          )
        const failure = Cause.findErrorOption(exit.cause)
        if (Option.isSome(failure)) return { _tag: 'Failure', error: yield* Codec.encodeFailure(error, failure.value) } satisfies RemoteExit

        return { _tag: 'Defect', message: String(Cause.squash(exit.cause)) } satisfies RemoteExit
      })

    const answer = (run: number, request: AskRequest): Effect.Effect<RemoteExit> =>
      Effect.gen(function* () {
        const context = runs.get(run)
        if (!isReady && request._tag !== 'Settings') setupReadHost = true
        return yield* Match.valueTags(request, {
          Invoke: request =>
            Effect.gen(function* () {
              if (!allowed(request.operationId))
                return yield* denied({
                  operationId: request.operationId,
                  reason: `${plugin} runs isolated and its grant does not list ${request.operationId}`,
                  hint: `Add "${request.operationId}" to capabilities.access.operations in ${plugin}'s notrecode.plugin.json, then grant it: notre plugins enable ${plugin} --grant operation:${request.operationId}`,
                })
              const as = options.callAs?.(request) ?? { _tag: 'AsCaller' }
              if (as._tag === 'Refused') return yield* denied({ operationId: request.operationId, reason: as.reason, hint: as.hint })
              const kernel = context?.kernel ?? Option.getOrUndefined(yield* Effect.option(handleRef.current))
              if (kernel === undefined)
                return { _tag: 'Defect', message: 'the kernel is not ready yet; invoke from a contribution, not during setup' } satisfies RemoteExit
              // The plugin's identity is provided inside the caller's context, which would otherwise set the caller's back.
              const invoked = kernel.invokeEncoded(request.operationId, request.input)
              const call = as._tag === 'AsPlugin' ? asPluginService(plugin)(invoked) : invoked
              const exit = yield* Effect.exit(context === undefined ? call : Effect.provideContext(call, context.context))
              if (Exit.isSuccess(exit))
                return { _tag: 'Success', value: yield* Codec.encodeValue(undefined, exit.value).pipe(Effect.orElseSucceed(() => null)) } satisfies RemoteExit
              const wire = Cause.findErrorOption(exit.cause)
              if (Option.isNone(wire)) return { _tag: 'Defect', message: String(Cause.squash(exit.cause)) } satisfies RemoteExit
              // An operation's own failure crosses in its encoded form, as the child's definition decodes it.
              if (wire.value._tag === 'OperationFailed')
                return { _tag: 'Failure', error: yield* Codec.encodeFailure(undefined, wire.value.error) } satisfies RemoteExit

              return { _tag: 'Failure', error: yield* Codec.encodeFailure(undefined, wire.value) } satisfies RemoteExit
            }),
          Next: request =>
            Option.match(
              Option.flatMap(Option.fromNullishOr(context), each => each.next),
              {
                onNone: () => Effect.succeed<RemoteExit>({ _tag: 'Defect', message: `run ${run} has no next to call` }),
                onSome: next => next(request.input),
              },
            ),
          Secret: request =>
            Effect.gen(function* () {
              const alias = request.ref.startsWith('secret:') ? request.ref.slice('secret:'.length) : request.ref
              if (!grant.secrets.includes(alias))
                return yield* denied({
                  operationId: 'secrets.resolve',
                  reason: `${plugin} runs isolated and its grant does not list the secret ${alias}`,
                  hint: `Add "${alias}" to capabilities.access.secrets in ${plugin}'s notrecode.plugin.json, then grant it: notre plugins enable ${plugin} --grant secret:${alias}`,
                })
              const value = yield* Effect.exit(settings.resolveSecret(`secret:${alias}`))
              return yield* remoteOf(value, text => Effect.succeed(text), undefined)
            }),
          Lookup: request =>
            Effect.gen(function* () {
              const kernel = context?.kernel ?? Option.getOrUndefined(yield* Effect.option(handleRef.current))
              const found = !allowed(request.operationId) || kernel === undefined ? Option.none() : yield* Effect.option(kernel.operation(request.operationId))

              // An operation the grant does not list reads as absent, the same answer as one no plugin serves.
              return Option.match(found, {
                onNone: (): RemoteExit => ({ _tag: 'Failure', error: null }),
                onSome: (operation): RemoteExit => ({ _tag: 'Success', value: { id: operation.id, kind: operation.kind } }),
              })
            }),
          Settings: () =>
            Effect.flatMap(Effect.exit(settings.settingsOf(plugin)), exit => remoteOf(exit, value => Codec.encodeValue(undefined, value ?? null), undefined)),
        })
      }).pipe(Effect.catchCause(cause => Effect.succeed<RemoteExit>({ _tag: 'Defect', message: String(Cause.squash(cause)) })))

    const onFrame = (frame: ChildFrame): Effect.Effect<void, never, Scope.Scope> => {
      switch (frame.t) {
        case 'ready':
          isReady = true
          return Effect.asVoid(Deferred.succeed(ready, frame))
        case 'setup-failed': {
          // The child's own stderr names what a JSON frame cannot (an import error, a denied path): without it the person
          // reads "An error occurred in Effect.tryPromise" and has nothing to act on.
          const log = stderr.text()
          return Effect.asVoid(
            Deferred.fail(
              ready,
              fault(
                `its setup failed in isolation: ${frame.message}${log === '' ? '' : `\n${log}`}`,
                `Fix ${plugin}'s setup; isolated plugins get Kernel, Secrets, PluginControl.settingsOf and the Node platform services, limited by their grant.`,
              ),
            ),
          )
        }
        case 'done':
          return Effect.asVoid(
            Option.match(Option.fromNullishOr(pending.get(frame.id)), { onNone: () => Effect.void, onSome: each => Deferred.succeed(each, frame.exit) }),
          )
        case 'ask':
          return Effect.asVoid(Effect.forkScoped(Effect.flatMap(answer(frame.run, frame.request), exit => send({ t: 'answer', id: frame.id, exit }))))
      }
    }

    yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line =>
        decodeChildFrame(line).pipe(
          Effect.flatMap(onFrame),
          Effect.catch(error => Effect.logWarning(`isolated plugin ${plugin} sent an invalid frame: ${error.message}`)),
        ),
      ),
      Effect.ignore,
      Effect.andThen(
        Effect.gen(function* () {
          const exitCode = yield* Effect.option(handle.exitCode)
          const crash = fault(
            `its process exited${Option.isSome(exitCode) ? ` with code ${exitCode.value}` : ''}: ${stderr.text().split('\n').slice(-6).join(' | ') || 'no output'}`,
          )
          yield* Ref.set(crashed, Option.some(crash))
          yield* Deferred.fail(ready, crash)
          for (const each of pending.values()) yield* Deferred.fail(each, crash)
        }),
      ),
      Effect.forkScoped,
    )

    yield* send({ t: 'init', id: plugin, entry: options.entryUrl })
    const declared = yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: settings.readyTimeout,
        orElse: () =>
          Effect.fail(
            fault(
              `its setup did not answer within ${String(settings.readyTimeout)}${stderr.text() === '' ? '' : `: ${stderr.text().split('\n').slice(-6).join(' | ')}`}`,
              `Make ${plugin}'s setup return sooner.`,
            ),
          ),
      }),
    )

    /** Sends one phase call and waits for its exit, the call timeout, a crash or an interruption (then the child cancels it). */
    const call = (index: number, run: RunCall, next: RunContext['next']) =>
      Effect.gen(function* () {
        const crash = yield* Ref.get(crashed)
        if (Option.isSome(crash)) return yield* Effect.die(crash.value)
        const id = ++runCount
        const done = yield* Deferred.make<RemoteExit, IsolatedPluginFault>()
        pending.set(id, done)
        runs.set(id, { next, kernel: yield* Kernel, context: yield* Effect.context<never>() })
        yield* send({ t: 'run', id, contribution: index, call: run })
        const exit = yield* Deferred.await(done).pipe(
          Effect.timeoutOrElse({
            duration: settings.callTimeout,
            orElse: () => Effect.andThen(send({ t: 'cancel', id }), Effect.fail(fault(`a call did not finish within ${String(settings.callTimeout)}`))),
          }),
          Effect.onInterrupt(() => send({ t: 'cancel', id })),
          Effect.ensuring(Effect.sync(() => (pending.delete(id), runs.delete(id)))),
          Effect.orDie,
        )

        return exit
      })

    const definitionOf = (operationId: string) => Effect.map(Kernel, kernel => kernel.operation(operationId)).pipe(Effect.flatten, Effect.orDie)

    /** A value the child returned, as the caller expects it; a typed failure as a failure; anything else a defect of the plugin. */
    const settle = (exit: RemoteExit, schema: Schema.Top, error: Schema.Top | undefined) => {
      if (exit._tag === 'Success')
        return Codec.decodeValue(schema, exit.value).pipe(
          Effect.mapError(issue => fault(`it returned an invalid value: ${issue.message}`)),
          Effect.orDie,
        )
      if (exit._tag === 'Failure') return Effect.flatMap(Codec.decodeFailure(error, exit.error), Effect.fail)
      return Effect.die(fault(exit.message))
    }

    const nextOf = (operation: AnyOperation, next: NextRun) =>
      Effect.map(Effect.context<Kernel>(), context =>
        Option.some((json: Json) =>
          Effect.gen(function* () {
            const input = yield* Effect.orDie(Codec.decodeValue(operation.input, json))
            const result = next(input)
            if (!Effect.isEffect(result)) return { _tag: 'Defect', message: 'a streaming next crossed the isolation bridge' } satisfies RemoteExit
            return yield* remoteOf(yield* Effect.exit(result), value => Codec.encodeValue(operation.output, value), operation.error)
          }).pipe(Effect.provideContext(context)),
        ),
      )

    const encodeEvent = (operation: AnyOperation, event: ObserveEvent<unknown, unknown, unknown>) =>
      Effect.gen(function* () {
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
      }).pipe(Effect.orDie)

    const unary = <A, E>(meta: ContributionMeta, run: (operation: AnyOperation) => Effect.Effect<A, E, Kernel>) =>
      Effect.flatMap(definitionOf(meta.operationId), run)

    const own = new Map(declared.operations.map(meta => [meta.id, meta]))
    const kindOf = (operationId: string) =>
      Effect.gen(function* () {
        const mine = own.get(operationId)
        if (mine !== undefined) return mine.kind
        const kernelNow = Option.getOrUndefined(yield* Effect.option(handleRef.current))
        if (kernelNow === undefined) return 'query'
        const known = yield* Effect.option(kernelNow.operation(operationId))

        return Option.match(known, { onNone: () => 'query', onSome: operation => operation.kind })
      })

    const proxy = (meta: ContributionMeta): Effect.Effect<Contribution, IsolatedPluginFault> =>
      Effect.gen(function* () {
        const base = {
          name: meta.name,
          ...(meta.scope === undefined ? {} : { scope: meta.scope }),
          ...(meta.match === undefined ? {} : { match: meta.match }),
        }
        const ordered = {
          ...base,
          ...(meta.band === undefined ? {} : { band: meta.band }),
          ...(meta.before === undefined ? {} : { before: meta.before }),
          ...(meta.after === undefined ? {} : { after: meta.after }),
        }
        if ((meta.phase === 'impl' || meta.phase === 'around') && isStreamingKind(yield* kindOf(meta.operationId)))
          return yield* fault(
            `it contributes ${meta.phase} ${meta.name} to the streaming operation ${meta.operationId}, which the isolation bridge does not carry yet`,
            `Ask the person to grant ${plugin} "trusted" to run it in-process, or drop that contribution.`,
          )
        const index = meta.index
        const operationId = meta.operationId
        const bind = (spec: Contribution['spec']): Contribution => ({ operationId, spec })
        switch (meta.phase) {
          case 'admit':
            return bind({
              ...base,
              phase: 'admit',
              guard: input =>
                unary(meta, operation =>
                  Effect.gen(function* () {
                    const exit = yield* call(index, { _tag: 'Guard', input: yield* Effect.orDie(Codec.encodeValue(operation.input, input)) }, Option.none())
                    if (exit._tag !== 'Success') return yield* Effect.die(fault(exit._tag === 'Defect' ? exit.message : 'its guard failed'))
                    return yield* decodeVerdict(exit.value).pipe(
                      Effect.mapError(() => fault('its guard returned something other than a verdict')),
                      Effect.orDie,
                    )
                  }),
                ).pipe(Effect.orDie),
            })
          case 'prepare':
            return bind({
              ...ordered,
              phase: 'prepare',
              map: input =>
                unary(meta, operation =>
                  Effect.flatMap(Effect.orDie(Codec.encodeValue(operation.input, input)), json =>
                    Effect.flatMap(call(index, { _tag: 'Prepare', input: json }, Option.none()), exit => settle(exit, operation.input, operation.error)),
                  ),
                ),
            })
          case 'around':
            return bind({
              ...ordered,
              phase: 'around',
              wrap: (next: NextRun) => input =>
                unary(meta, operation =>
                  Effect.gen(function* () {
                    const json = yield* Effect.orDie(Codec.encodeValue(operation.input, input))
                    return yield* settle(yield* call(index, { _tag: 'Around', input: json }, yield* nextOf(operation, next)), operation.output, operation.error)
                  }),
                ),
            })
          case 'impl':
            return bind({
              ...base,
              phase: 'impl',
              ...(meta.strength === undefined ? {} : { strength: meta.strength }),
              ...(meta.overrides === undefined ? {} : { overrides: meta.overrides }),
              run: (input, previous: Option.Option<NextRun>) =>
                unary(meta, operation =>
                  Effect.gen(function* () {
                    const json = yield* Effect.orDie(Codec.encodeValue(operation.input, input))
                    const next = Option.isSome(previous) ? yield* nextOf(operation, previous.value) : Option.none()
                    return yield* settle(
                      yield* call(index, { _tag: 'Impl', input: json, previous: Option.isSome(previous) }, next),
                      operation.output,
                      operation.error,
                    )
                  }),
                ),
            })
          case 'finalize':
            return bind({
              ...ordered,
              phase: 'finalize',
              map: (output, input) =>
                unary(meta, operation =>
                  Effect.gen(function* () {
                    const encoded = {
                      output: yield* Effect.orDie(Codec.encodeValue(operation.output, output)),
                      input: yield* Effect.orDie(Codec.encodeValue(operation.input, input)),
                    }
                    return yield* settle(yield* call(index, { _tag: 'Finalize', ...encoded }, Option.none()), operation.output, operation.error)
                  }),
                ),
            })
          case 'observe':
            return bind({
              ...base,
              phase: 'observe',
              tap: (event: ObserveEvent<unknown, unknown, unknown>) =>
                unary(meta, operation =>
                  Effect.gen(function* () {
                    const exit = yield* call(index, { _tag: 'Observe', event: yield* encodeEvent(operation, event) }, Option.none())
                    if (exit._tag === 'Defect') return yield* Effect.die(fault(exit.message))
                  }),
                ).pipe(Effect.orDie),
            })
        }
      })

    /** Per generation: whether an operation streams is asked of the kernel serving now. */
    const contributions = Effect.forEach(declared.contributions, meta =>
      Effect.map(proxy(meta), contribution => (meta.conditional === true ? whenLoaded(contribution) : contribution)),
    )

    return {
      operations: declared.operations.map(operationOf),
      contributions,
      reusable: () => !setupReadHost && Option.isNone(Ref.getUnsafe(crashed)),
    } satisfies Started
  }).pipe(Effect.withSpan('isolated plugin start', { attributes: { plugin } }))

  /** Every ready child some generation still uses; more than one only while a change of settings swaps in. */
  const children = new Set<Running>()

  /**
   * The child and its fibers live in their own scope, closed in the background when its last generation closes: a kernel
   * swap closes the previous generation inline, and stopping a child (SIGTERM, up to a second, SIGKILL) must not hold
   * a reload. A child whose host died exits on its own: its stdin ends.
   */
  const release = (running: Running) =>
    Effect.suspend(() => {
      running.users--
      if (running.users > 0) return Effect.void
      children.delete(running)
      return Effect.asVoid(Effect.forkDetach(Scope.close(running.scope, Exit.void)))
    })

  const setup = Effect.gen(function* () {
    const config = yield* settings.settingsOf(plugin).pipe(
      Effect.map(value => JSON.stringify(value ?? null)),
      Effect.option,
    )
    // Chosen and counted in one step, so a child is never picked while its last generation lets go of it. Settings that
    // cannot be read match no child, so the plugin starts again.
    const running = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const kept = [...children].find(each => each.started?.reusable() === true && Option.isSome(config) && Option.contains(each.settings, config.value))
        const chosen: Running = kept ?? { scope: Scope.makeUnsafe(), settings: config, users: 0, started: undefined }
        chosen.users++
        return chosen
      }),
      release,
    )
    const started = running.started ?? (yield* Scope.provide(start, running.scope))
    running.started = started
    children.add(running)
    operations = started.operations
    return yield* started.contributions
  })

  return {
    id: plugin,
    version: options.version,
    get operations() {
      return operations
    },
    setup,
  }
}
