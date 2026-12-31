import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { decisionsRecent } from '@notrecode/decisions/contracts'
import { runKind, runsGet, runsStart } from '@notrecode/runs'
import { type Runtime, runtimeInfo, type Secrets } from '@notrecode/runtime'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Logger, Option, Path, Ref, Schema, type Scope, Stdio, Stream, Terminal } from 'effect'
import { capabilities } from '../src/capabilities.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { callGenerated } from '../src/exposed/call.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { type Contributors, manifestFile } from '../src/exposed/manifest-file.ts'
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

  live('a contribution whose name holds a slash is still recorded under its plugin', dirs =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { 'workstream-github': { enabled: true } } } }))
      yield* writeManifest
      const contributors = Option.getOrThrow(yield* manifestFile.currentContributors({ bundled: false, first: 'manifest' }))
      const others = contributors['outside-sync.sources'] ?? []
      assert.include([...others], 'workstream-github', 'the backend registered as `github:<owner>/<repo>` takes part in outside-sync.sources')
    }),
  )

  live('a boot set is read against the contributors of the table it came from, and a stale manifest names none', dirs =>
    Effect.gen(function* () {
      yield* writeManifest
      const of = (first: 'snapshot' | 'manifest') =>
        Effect.map(manifestFile.currentContributors({ bundled: true, first }), found => Option.getOrThrow(found)['threads.list'] ?? [])
      const own = yield* bootSetOf('threads.list')
      // The snapshot is a shared home's: read against it, this solo home's own set lacked members and every list ran twice.
      assert.include(yield* of('snapshot'), 'members')
      assert.includeMembers([...(own ?? [])], [...(yield* of('manifest'))], "the manifest's set holds everyone the manifest names")
      const shipped = yield* manifestFile.currentBootSets(true)
      assert.includeMembers([...(shipped?.find(each => each.operation === 'threads.list')?.builtins ?? [])], [...(yield* of('snapshot'))])

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { tracing: { enabled: true } } } }))
      for (const first of ['snapshot', 'manifest'] as const)
        assert.isTrue(Option.isNone(yield* manifestFile.currentContributors({ bundled: true, first })), `${first}: no table is current`)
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
        contributors: {},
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
        contributors: {},
        use,
      })
      assert.deepStrictEqual(answered, expected)
      assert.strictEqual(yield* Ref.get(setups), 2, 'one narrowed boot, then one full boot')
    }),
  )

  live('a read whose nested call lacks a contributor, or reaches one nobody can name, reruns on every built-in; with none lacking it boots once', () =>
    Effect.gen(function* () {
      const setups = yield* Ref.make(0)
      const outer = defineOperation({
        id: 'fixture.outer',
        kind: 'query',
        description: 'fixture: a query whose implementation lists the threads, then answers or fails',
        input: Schema.Struct({ fail: Schema.Boolean }),
        output: Schema.Number,
      })
      const plugin = definePlugin({
        id: 'fixture-outer',
        version: '1.0.0',
        operations: [outer],
        setup: Effect.as(
          Ref.update(setups, count => count + 1),
          [
            contribute(outer).impl({
              name: 'outer',
              run: ({ fail }) =>
                Effect.gen(function* () {
                  const listed = yield* Effect.orDie((yield* Kernel).invoke(threadsList, {}))
                  if (fail) return yield* Effect.die('fixture: failed after the nested call')

                  return listed.threads.length
                }),
            }),
          ],
        ),
      })
      const boots = (options: { readonly contributors: Contributors; readonly fail: boolean }) =>
        Effect.gen(function* () {
          yield* Ref.set(setups, 0)
          yield* Effect.exit(
            withNarrowedRuntime({
              only: ['threads', 'runs', 'plugin-manager'],
              runtime: { capabilities: [], plugins: [plugin] },
              command: 'fixture outer',
              operations: [outer.id],
              contributors: options.contributors,
              use: kernel => Effect.orDie(kernel.invokeEncoded(outer.id, { fail: options.fail })),
            }),
          )
          return yield* Ref.get(setups)
        })
      assert.strictEqual(yield* boots({ contributors: { 'threads.list': ['runs'] }, fail: false }), 1, 'every contributor is up')
      assert.strictEqual(yield* boots({ contributors: { 'threads.create': ['participants'] }, fail: false }), 1, 'an operation it never called lacks one')
      assert.strictEqual(yield* boots({ contributors: { 'threads.list': ['participants'] }, fail: false }), 2, 'the nested call lacks participants')
      assert.strictEqual(yield* boots({ contributors: { 'threads.list': null }, fail: false }), 2, 'unknown is not equal')
      assert.strictEqual(yield* boots({ contributors: { 'threads.list': ['participants'] }, fail: true }), 2, 'the failure may come from what was left out')
    }),
  )

  live('the recorded contributors make models.list start the accounts plugin that completes it', () =>
    Effect.gen(function* () {
      const { contributors } = yield* withCliRuntime(({ kernel }) => exposedManifest.record(kernel))
      assert.include(contributors['models.list'] ?? [], 'ai-accounts')
      const booted = yield* withNarrowedRuntime({
        only: ['models', 'runs', 'plugin-manager'],
        runtime: { submitOnly: true },
        command: 'models list',
        operations: ['models.list'],
        contributors,
        use: kernel => Effect.orDie(Effect.andThen(kernel.invokeEncoded('models.list', {}), builtinIds(kernel))),
      })
      assert.include(booted, 'ai-accounts')
    }),
  )

  for (const handled of ['option', 'exit'] as const)
    live(`a query that answers without a built-in left out (${handled}) reruns on every built-in, named operations and plugins that are off aside`, () =>
      Effect.gen(function* () {
        const setups = yield* Ref.make(0)
        const probing = (id: string, looksUp: string, names: ReadonlyArray<string>) =>
          defineOperation({
            id,
            kind: 'query',
            description: `fixture: says whether ${looksUp} is there, and handles its absence itself`,
            input: Schema.Struct({}),
            output: Schema.Boolean,
            ...(names.length === 0 ? {} : { callsOthersById: names }),
          })
        const quiet = probing('fixture.quiet', decisionsRecent.id, [])
        const named = probing('fixture.named', 'fixture.gone', ['fixture.gone'])
        const plugin = definePlugin({
          id: 'fixture-quiet',
          version: '1.0.0',
          operations: [quiet, named],
          setup: Effect.gen(function* () {
            yield* Ref.update(setups, count => count + 1)
            const has = (id: string) =>
              Effect.flatMap(Kernel, kernel =>
                handled === 'option'
                  ? Effect.map(Effect.option(kernel.operation(id)), Option.isSome)
                  : Effect.map(Effect.exit(kernel.operation(id)), exit => exit._tag === 'Success'),
              )

            return [
              contribute(quiet).impl({ name: 'quiet', run: () => has(decisionsRecent.id) }),
              contribute(named).impl({ name: 'named', run: () => has('fixture.gone') }),
            ]
          }),
        })
        const ask = (operation: string) =>
          withNarrowedRuntime({
            only: ['threads', 'runs', 'plugin-manager'],
            runtime: { capabilities: [], plugins: [plugin] },
            command: operation,
            operations: [operation],
            contributors: {},
            use: kernel => Effect.orDie(kernel.invokeEncoded(operation, {})),
          })
        assert.strictEqual(yield* ask(quiet.id), true, 'the answer of the full boot, not of the one that left decisions out')
        assert.strictEqual(yield* Ref.get(setups), 2, 'one narrowed boot, then one full boot')
        yield* Ref.set(setups, 0)
        assert.strictEqual(yield* ask(named.id), false, 'a named operation this installation lacks is an ordinary absence')
        assert.strictEqual(yield* Ref.get(setups), 1, 'nothing was left out: one boot')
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
        contributors: {},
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

  // `exit`: the implementation catches even the stop, writes again and answers. The command still fails, and still ran once.
  for (const { handled, steps } of [
    { handled: 'option', steps: ['before'] },
    { handled: 'exit', steps: ['before', 'after'] },
  ] as const)
    live(`a write that names what it calls and already changed something stops at a name it left out and never runs twice (${handled})`, () =>
      Effect.gen(function* () {
        const setups = yield* Ref.make(0)
        const writes = yield* Ref.make<ReadonlyArray<string>>([])
        const write = defineOperation({
          id: 'fixture.listed',
          kind: 'mutation',
          description: 'fixture: writes, handles the absence of the decisions built-in itself, then writes again',
          input: Schema.Struct({}),
          output: Schema.Boolean,
          callsOthersById: ['threads.list'],
        })
        const note = (step: string) => Ref.update(writes, steps => [...steps, step])
        const writer = definePlugin({
          id: 'fixture-listed',
          version: '1.0.0',
          operations: [write],
          setup: Effect.as(
            Ref.update(setups, count => count + 1),
            [
              contribute(write).impl({
                name: 'write',
                run: () =>
                  Effect.gen(function* () {
                    const kernel = yield* Kernel
                    yield* note('before')
                    const lookup = kernel.operation(decisionsRecent.id)
                    const found = handled === 'option' ? Option.isSome(yield* Effect.option(lookup)) : (yield* Effect.exit(lookup))._tag === 'Success'
                    yield* note('after')

                    return found
                  }),
              }),
            ],
          ),
        })
        const failed = yield* Effect.flip(
          withNarrowedRuntime({
            only: ['threads', 'runs', 'plugin-manager'],
            runtime: { capabilities: [], plugins: [writer] },
            command: 'fixture listed',
            operations: [write.id],
            contributors: {},
            use: kernel => Effect.mapError(kernel.invokeEncoded(write.id, {}), cliErrors.renderError),
          }),
        )
        assert.include(failed.message, 'it needs decisions.recent (plugin decisions)')
        assert.deepStrictEqual(yield* Ref.get(writes), [...steps], 'the write was not run a second time')
        assert.strictEqual(yield* Ref.get(setups), 1, 'no second boot was made for it')
      }),
    )

  live('a write whose own entry was left out runs once on every built-in', () =>
    Effect.gen(function* () {
      const created = yield* withNarrowedRuntime({
        only: ['runs', 'plugin-manager'],
        runtime: { capabilities: [] },
        command: 'threads new',
        operations: [threadsCreate.id],
        contributors: {},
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

  live('a compared read narrows; a write, a write that may start a run, a source checkout, an open fan-out and a query about the runtime itself never do', () =>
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
      assert.isFalse(yield* narrowsAt('threads.create', true), 'a write nobody compared boots everything')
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
            contributors: {},
            use: kernel => Effect.orDie(builtinIds(kernel)),
          }).pipe(Effect.provideService(SharedRuntime, { services, context, drivesRuns: false }))
          assert.include(all, 'participants')
          assert.deepStrictEqual(seen, all)
        }),
      )
    }),
  )
})

/**
 * Commands that start without a plugin taking part in them, on purpose: operation → why its answer stays right. A command
 * that is not here names every optional plugin it needs in its exposure's `cli.capabilities`, or names none and starts all.
 */
const startsWithout = new Map([
  ['vcs.snapshot.release', 'code-intel only stops the language servers of its own process, and a one-shot command has started none'],
])

describe('the optional plugins a command names', () => {
  /** What takes part in each of `operations`, as this boot planned it. */
  const participants = (operations: ReadonlyArray<string>) => (services: { readonly kernel: KernelShape }) =>
    Effect.map(
      Effect.forEach(operations, id =>
        services.kernel.operation(id).pipe(
          Effect.flatMap(operation => services.kernel.explain(operation)),
          Effect.map(plan => [id, [plan.impl.winner, ...plan.steps.map(step => step.contribution)]] as const),
          Effect.orElseSucceed(() => [id, []] as const),
        ),
      ),
      entries => new Map<string, ReadonlyArray<string>>(entries),
    )

  live('cover every plugin that takes part in it, so a quick start never answers or records less', () =>
    Effect.gen(function* () {
      const claims = new Map<string, Array<string>>()
      for (const { operation, cli } of builtinOperations) {
        const claimed = cli?.capabilities
        if (claimed !== undefined) claims.set(claimed.join(), [...(claims.get(claimed.join()) ?? []), operation])
      }
      const whole = yield* withCliRuntime(participants([...claims.values()].flat()))

      const lost: Record<string, ReadonlyArray<string>> = {}
      const needless = new Set(startsWithout.keys())
      for (const [claim, operations] of claims) {
        const named = claim.split(',')
        const quick = yield* withCliRuntime(participants(operations), { capabilities: capabilities.filter(each => named.includes(each)) })
        for (const operation of operations) {
          const missing = (whole.get(operation) ?? []).filter(each => !(quick.get(operation) ?? []).includes(each))
          if (missing.length === 0) continue
          if (!startsWithout.has(operation)) lost[operation] = missing
          else needless.delete(operation)
        }
      }

      assert.deepStrictEqual(lost, {}, 'these commands start without a plugin that takes part in them: name it in `cli.capabilities` of their exposure')
      assert.deepStrictEqual([...needless], [], 'these exceptions are no longer needed')
    }),
  )
})
