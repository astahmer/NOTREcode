import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { decisionsRecent } from '@notrecode/observability/decisions'
import { runKind, runsGet, runsStart } from '@notrecode/runs'
import { type Runtime, runtimeInfo, type Secrets } from '@notrecode/runtime'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Logger, Option, Path, Ref, Schema, type Scope, Stdio, Stream, Terminal } from 'effect'
import { callGenerated } from '../src/exposed/call.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { narrowedBuiltins, withNarrowedRuntime } from '../src/exposed/narrow.ts'
import { unlessWidened } from '../src/exposed/widened.ts'
import { cliErrors } from '../src/errors.ts'
import { stdioOutput } from '../src/output.ts'
import { type CliRequirements, withCliRuntime } from '../src/runtime.ts'
import { SharedRuntime } from '../src/shared-runtime.ts'

/** What `start.ts` provides a command, over a fresh home and project. */
const environment = (dirs: { readonly home: string; readonly project: string }) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Effect.die('not a terminal'),
        display: () => Effect.void,
      }),
    ),
  )

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-narrow-' })
  const dirs = { home: path.join(root, 'home'), project: path.join(root, 'project') }
  yield* fs.makeDirectory(dirs.home, { recursive: true })
  yield* fs.makeDirectory(dirs.project, { recursive: true })

  return dirs
})

/** Boots the full runtime once and writes the command manifest, as `notre --help` does on a stale manifest. */
const writeManifest = withCliRuntime(({ kernel }) => exposedManifest.write(kernel))

const builtinIds = (kernel: KernelShape) => Effect.map(kernel.invoke(runtimeInfo, {}), info => info.plugins.builtin)

/** The entries the current manifest records for `operation`, as the generated command sees them. */
const listed = (mode: 'cached' | 'fresh') => exposedManifest.load({ mode, boot: () => Effect.succeed([]) })
const bootSetOf = (operation: string) => Effect.map(listed('fresh'), operations => operations.find(each => each.operation === operation)?.builtins)

// Each test boots the whole CLI runtime in-process (and some twice): seconds of real work on a loaded machine.
const live = (name: string, test: (dirs: { readonly home: string; readonly project: string }) => Effect.Effect<void, unknown, CliRequirements | Scope.Scope>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* test(dirs).pipe(Effect.provide(environment(dirs)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

describe('narrowed one-shot query boot', () => {
  live('threads.list boots only the built-ins its plan names, the core and their requirements, with the full plan', () =>
    Effect.gen(function* () {
      yield* writeManifest
      const only = yield* bootSetOf('threads.list')
      assert.isDefined(only, 'the manifest records the entries of threads.list')
      assert.includeMembers([...(only ?? [])], ['threads', 'runs', 'plugin-manager'])
      // A fresh home is solo (multiplayer M34): no member can open a thread, so the list never boots members.
      assert.notInclude(only ?? [], 'members')
      // `notre threads list` boots no capability (its exposure says `capabilities: []`).
      const observe = ({ kernel }: { readonly kernel: KernelShape }) =>
        Effect.all({ ids: builtinIds(kernel), plan: Effect.flatMap(kernel.operation(threadsList.id), operation => kernel.explain(operation)) })
      const full = yield* withCliRuntime(observe, { capabilities: [] })
      const narrowed = yield* withCliRuntime(observe, { capabilities: [], onlyBuiltins: only ?? [] })
      assert.isBelow(narrowed.ids.length, full.ids.length)
      assert.notInclude(narrowed.ids, 'participants', 'an entry threads.list does not name stays down')
      assert.include(full.ids, 'participants')
      assert.strictEqual(narrowed.plan.planHash, full.plan.planHash, 'the narrowed boot serves threads.list with the full plan')
    }),
  )

  live('a contribution whose name holds a slash still boots its plugin', dirs =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { 'workstream-github': { enabled: true } } } }))
      yield* writeManifest
      const only = yield* bootSetOf('workstream.backends')
      assert.include([...(only ?? [])], 'workstream-github', 'the backend registered as `github:<owner>/<repo>` is in the plan of workstream.backends')
    }),
  )

  live('a query whose exposure names no capability still boots only its plan', () =>
    Effect.gen(function* () {
      yield* writeManifest
      const only = yield* bootSetOf('threads.list')
      assert.isDefined(only)
      // What `callGenerated` passes for an exposure without `cli.capabilities`: every capability, one-shot.
      const runtime = { submitOnly: true }
      const narrowed = yield* withNarrowedRuntime({
        only: only ?? [],
        runtime,
        command: 'threads list',
        operations: ['threads.list'],
        use: kernel => Effect.orDie(builtinIds(kernel)),
      })
      const full = yield* withCliRuntime(({ kernel }) => builtinIds(kernel), runtime)
      assert.isBelow(narrowed.length, full.length, 'the plugin host a run pins is not a reason to boot every built-in for a read')
      assert.notInclude(narrowed, 'participants')
    }),
  )

  live('a query reaching a built-in left out reruns once on every built-in and answers like the full boot', () =>
    Effect.gen(function* () {
      const setups = yield* Ref.make(0)
      const peek = defineOperation({
        id: 'fixture.peek',
        kind: 'query',
        description: 'fixture: a query whose implementation reads the decisions built-in',
        input: decisionsRecent.input,
        output: decisionsRecent.output,
      })
      const peekPlugin = definePlugin({
        id: 'fixture-peek',
        version: '1.0.0',
        operations: [peek],
        setup: Effect.as(
          Ref.update(setups, count => count + 1),
          [contribute(peek).impl({ name: 'peek', run: input => Effect.flatMap(Kernel, kernel => kernel.invoke(decisionsRecent, input)) })],
        ),
      })
      const runtime = { capabilities: [], plugins: [peekPlugin] }
      const use = (kernel: KernelShape) => Effect.orDie(kernel.invokeEncoded(peek.id, {}))
      const expected = yield* withCliRuntime(({ kernel }) => use(kernel), runtime)
      yield* Ref.set(setups, 0)
      const answered = yield* withNarrowedRuntime({
        only: ['threads', 'runs', 'plugin-manager'],
        runtime,
        command: 'fixture peek',
        operations: [peek.id],
        use,
      })
      assert.deepStrictEqual(answered, expected)
      assert.strictEqual(yield* Ref.get(setups), 2, 'one narrowed boot, then one full boot')
    }),
  )

  live('a write reaching a built-in left out after it began stops once, names the plugin, and boots whole next time', () =>
    Effect.gen(function* () {
      const writes = yield* Ref.make(0)
      const write = defineOperation({
        id: 'fixture.write',
        kind: 'mutation',
        description: 'fixture: a write that changes something, then reads the decisions built-in',
        input: decisionsRecent.input,
        output: decisionsRecent.output,
      })
      const writer = definePlugin({
        id: 'fixture-write',
        version: '1.0.0',
        operations: [write],
        setup: Effect.succeed([
          contribute(write).impl({
            name: 'write',
            run: input =>
              Effect.andThen(
                Ref.update(writes, count => count + 1),
                Effect.flatMap(Kernel, kernel => kernel.invoke(decisionsRecent, input)),
              ),
          }),
        ]),
      })
      const only = ['threads', 'runs', 'plugin-manager']
      const narrowed = withNarrowedRuntime({
        only,
        runtime: { capabilities: [], plugins: [writer] },
        command: 'fixture write',
        operations: [write.id],
        use: kernel => Effect.mapError(kernel.invokeEncoded(write.id, {}), cliErrors.renderError),
      })
      const failed = yield* Effect.flip(narrowed)
      assert.strictEqual(yield* Ref.get(writes), 1, 'the write ran once: it was not run again on every built-in')
      assert.include(failed.message, 'decisions.recent')
      assert.include(failed.message, 'plugin decisions')
      assert.include(failed.hint, 'notre fixture write')
      // Recorded: the next call of this write boots every built-in instead of narrowing and stopping again.
      assert.isTrue(Option.isNone(yield* unlessWidened({ operations: [write.id], only: Option.some(only) })))
      assert.isTrue(Option.isSome(yield* unlessWidened({ operations: ['threads.list'], only: Option.some(only) })), 'only that operation widens')
    }),
  )

  live('a write whose own entry was left out runs once on every built-in', () =>
    Effect.gen(function* () {
      const created = yield* withNarrowedRuntime({
        only: ['runs', 'plugin-manager'],
        runtime: { capabilities: [] },
        command: 'threads new',
        operations: [threadsCreate.id],
        use: kernel => Effect.mapError(kernel.invokeEncoded(threadsCreate.id, { title: 'once' }), cliErrors.renderError),
      })
      assert.isDefined(created)
      const threads = yield* withCliRuntime(({ kernel }) => kernel.invoke(threadsList, {}), { capabilities: [] })
      assert.deepStrictEqual(
        threads.threads.map(thread => thread.title),
        ['once'],
        'the narrowed boot never reached the write, so the full boot made it once',
      )
    }),
  )

  live('a write its plan bounds narrows; a write that may start a run, a source checkout, an open fan-out and a query about the runtime itself never do', () =>
    Effect.gen(function* () {
      yield* writeManifest
      const narrowsAt = (operation: string, bundled: boolean, mode: 'cached' | 'fresh' = 'fresh') =>
        Effect.map(
          Effect.flatMap(listed(mode), operations => Effect.fromNullishOr(operations.find(each => each.operation === operation))),
          exposed => Option.isSome(narrowedBuiltins({ exposed, bundled })),
        )
      assert.isTrue(yield* narrowsAt('threads.list', true))
      assert.isFalse(yield* narrowsAt('threads.list', false), 'from sources the recorded plan may be stale')
      assert.isFalse(yield* narrowsAt('threads.list', true, 'cached'), 'a list not checked against the signature may be stale')
      assert.isTrue(yield* narrowsAt('threads.create', true), 'a write boots its plan')
      assert.isFalse(yield* narrowsAt('plans.start', true), 'a write that starts a run pins every built-in')
      assert.isFalse(yield* narrowsAt('plugins.enable', true), 'a write that changes the generation boots everything')
      assert.isFalse(yield* narrowsAt('leftovers.list', true), 'its fan-out reports a contributor left out as unavailable')
      assert.isFalse(yield* narrowsAt('plugins.list', true), 'it answers what is loaded')
      assert.isFalse(yield* narrowsAt('runtime.info', true), 'it answers what is loaded')
    }),
  )

  live('a capability-scoped accounts read leaves a stranded run for the next recovery-enabled boot', () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const fixture = (park: boolean) =>
        definePlugin({
          id: 'fixture-strand',
          version: '1.0.0',
          setup: Effect.succeed(
            runKind({
              kind: 'fixture.strand',
              description: 'A real run that can strand before it returns.',
              input: Schema.Struct({}),
              output: Schema.String,
              run: () => (park ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)) : Effect.succeed('recovered')),
            }),
          ),
        })
      const options = { capabilities: ['ai-accounts'], pluginLoad: 'off' } as const
      const runId = 'scoped-read-recovery'
      const state = (kernel: KernelShape) => Effect.map(kernel.invoke(runsGet, { runId }), run => run.state)
      yield* writeManifest
      const accounts = (yield* listed('fresh')).find(operation => operation.operation === 'accounts.list')
      assert.isDefined(accounts)
      const command = exposedPlan.commands({ operations: accounts === undefined ? [] : [accounts] })[0]
      assert.isDefined(command)
      if (command === undefined) return
      yield* withCliRuntime(
        ({ kernel }) =>
          Effect.gen(function* () {
            const driving = yield* Effect.forkChild(kernel.invoke(runsStart, { runId, kind: 'fixture.strand', input: {} }))
            yield* Deferred.await(reached)
            yield* Fiber.interrupt(driving)
            assert.strictEqual(yield* state(kernel), 'running')
          }),
        { ...options, plugins: [fixture(true)] },
      )
      const warnings: Array<string> = []
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === 'Warn' || logLevel === 'Error' || logLevel === 'Fatal') warnings.push(String(message))
      })
      yield* callGenerated({ command, values: command.fields.map(() => undefined), positionals: [], input: undefined, yes: false }).pipe(
        Effect.provide(Logger.layer([logger])),
      )
      assert.deepStrictEqual(warnings, [], 'the read emits no recovery warning')
      yield* withCliRuntime(
        ({ kernel, runtime }) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* state(kernel), 'running')
            assert.isTrue(Option.isNone(yield* runtime.recovery), 'the read did not attempt recovery')
          }),
        { ...options, plugins: [fixture(false)], readOnly: true },
      )
      yield* withCliRuntime(
        ({ kernel }) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* state(kernel), 'completed', 'the next full boot recovered the run')
          }),
        { ...options, plugins: [fixture(false)] },
      )
    }),
  )

  live('inside the REPL a narrowed call runs on the REPL runtime, which boots every built-in', () =>
    Effect.gen(function* () {
      yield* writeManifest
      const only = (yield* bootSetOf('threads.list')) ?? []
      yield* withCliRuntime(services =>
        Effect.gen(function* () {
          const all = yield* builtinIds(services.kernel)
          const context = yield* Effect.context<Kernel | Runtime | Secrets>()
          const seen = yield* withNarrowedRuntime({
            only,
            runtime: {},
            command: 'threads list',
            operations: ['threads.list'],
            use: kernel => Effect.orDie(builtinIds(kernel)),
          }).pipe(Effect.provideService(SharedRuntime, { services, context }))
          assert.include(all, 'participants')
          assert.deepStrictEqual(seen, all)
        }),
      )
    }),
  )
})
