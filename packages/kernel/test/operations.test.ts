import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Logger, Option, Stream } from 'effect'
import { contribute, Verdict } from '../src/contribution.ts'
import { GenerationRejected } from '../src/errors.ts'
import { DecisionLog, type Decision } from '../src/explain.ts'
import { type Participant, withInvocation } from '../src/invocation.ts'
import { makeKernel } from '../src/kernel.ts'
import { Kernel } from '../src/kernel-service.ts'
import { definePlugin, type Plugin } from '../src/plugin.ts'
import { coreThreads, threadsCreate, threadsList, threadsWatch, toolsExecute } from './fixtures.ts'

const plugin = (id: string, setup: Plugin['setup']): Plugin => definePlugin({ id, version: '1.0.0', setup })

describe('universal operations', () => {
  it.live('explain without an input does not evaluate a match key (it explains the unkeyed plan)', () =>
    Effect.gen(function* () {
      const tools = definePlugin({
        id: 'tools',
        version: '1.0.0',
        operations: [toolsExecute],
        setup: Effect.succeed([contribute(toolsExecute).impl({ name: 'run', run: input => Effect.succeed(`ran ${input.tool}`) })]),
      })
      const kernel = yield* makeKernel([tools])
      assert.strictEqual((yield* kernel.explain(toolsExecute)).impl.winner, 'tools/run')
    }),
  )

  it.live('an operation nobody extends compiles to its implementation', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const threads = yield* kernel.invoke(threadsList, { project: 'p1' })
      assert.deepStrictEqual(
        threads.map(thread => thread.id),
        ['t1', 't2'],
      )
      const plan = yield* kernel.explain(threadsList)
      assert.isTrue(plan.direct)
      assert.deepStrictEqual(
        plan.steps.map(step => step.contribution),
        ['core-threads/local'],
      )
    }),
  )

  it.live('a third-party plugin replaces a first-party default; callers do not change; `previous` delegates', () =>
    Effect.gen(function* () {
      const enriched = plugin(
        'acme-threads',
        Effect.succeed([
          contribute(threadsList).impl({
            name: 'sorted',
            run: (input, previous) =>
              Option.match(previous, {
                onNone: () => Effect.succeed([]),
                onSome: next => Effect.map(next(input), threads => [...threads].sort((left, right) => left.title.localeCompare(right.title))),
              }),
          }),
        ]),
      )
      const kernel = yield* makeKernel([coreThreads, enriched])
      const threads = yield* kernel.invoke(threadsList, { project: 'p1' })
      assert.deepStrictEqual(
        threads.map(thread => thread.title),
        ['Fix login', 'Write docs'],
      )
      const plan = yield* kernel.explain(threadsList)
      assert.strictEqual(plan.impl.winner, 'acme-threads/sorted')
      assert.strictEqual(plan.impl.previous, 'core-threads/local')
      assert.deepStrictEqual(plan.impl.shadowed, [{ contribution: 'core-threads/local', lostBecause: 'strength default < normal' }])
    }),
  )

  // Breaker finding B2 (plans/work/true-hmr.md): a hot edit that removed an operation and kept a contribution to it was
  // rejected with a message naming the operation only, so the person could not tell which file still referred to it.
  it.live('a contribution to an unknown operation is rejected with a message that names the contributions', () =>
    Effect.gen(function* () {
      const stale = plugin('stale', Effect.succeed([contribute(threadsList).impl({ name: 'left-behind', run: () => Effect.succeed([]) })]))
      const error = yield* Effect.flip(makeKernel([stale]))
      assert.instanceOf(error, GenerationRejected)
      assert.strictEqual(error.errors[0]?.kind, 'UnknownOperation')
      assert.include(error.errors[0]?.message ?? '', 'stale/left-behind')
    }),
  )

  it.live('two replacements in the same slot are a resolution error naming both, never last-wins', () =>
    Effect.gen(function* () {
      const a = plugin('a', Effect.succeed([contribute(threadsList).impl({ name: 'impl', run: () => Effect.succeed([]) })]))
      const b = plugin('b', Effect.succeed([contribute(threadsList).impl({ name: 'impl', run: () => Effect.succeed([]) })]))
      const error = yield* Effect.flip(makeKernel([coreThreads, a, b]))
      assert.instanceOf(error, GenerationRejected)
      assert.deepStrictEqual(error.errors[0]?.involved, ['a/impl', 'b/impl'])
      assert.strictEqual(error.errors[0]?.kind, 'ImplConflict')
      // The error names its causes itself: every surface that prints only `message` (a log line, Cause.pretty) still says what failed.
      assert.match(error.message, /ImplConflict threads\.list/)
      const fixed = plugin('b', Effect.succeed([contribute(threadsList).impl({ name: 'impl', overrides: ['a/impl'], run: () => Effect.succeed([]) })]))
      const kernel = yield* makeKernel([coreThreads, a, fixed])
      assert.strictEqual((yield* kernel.explain(threadsList)).impl.winner, 'b/impl')
    }),
  )

  it.live('order comes from bands and constraints, never from load order', () =>
    Effect.gen(function* () {
      const trace: Array<string> = []
      const tag = (name: string) =>
        contribute(threadsCreate).around({
          name,
          ...(name === 'retry' ? { band: 'resilience' as const } : {}),
          ...(name === 'audit' ? { band: 'outermost' as const } : {}),
          ...(name === 'notify' ? { after: ['p2/cache'] } : {}),
          wrap: next => input =>
            Effect.flatMap(
              Effect.sync(() => trace.push(name)),
              () => next(input),
            ),
        })
      const p1 = plugin('p1', Effect.succeed([tag('retry'), tag('audit')]))
      const p2 = plugin('p2', Effect.succeed([tag('notify'), tag('cache')]))
      const run = (plugins: ReadonlyArray<Plugin>) =>
        Effect.gen(function* () {
          trace.length = 0
          const kernel = yield* makeKernel(plugins)
          yield* kernel.invoke(threadsCreate, { title: 'x', project: 'p1' })

          return { trace: [...trace], plan: yield* kernel.explain(threadsCreate) }
        })
      const forward = yield* run([coreThreads, p1, p2])
      const backward = yield* run([p2, p1, coreThreads])
      assert.deepStrictEqual(forward.trace, ['audit', 'retry', 'cache', 'notify'])
      assert.deepStrictEqual(backward.trace, forward.trace)
      const notify = forward.plan.steps.find(step => step.contribution === 'p2/notify')
      assert.deepStrictEqual(notify?.placedBy, ['band:default', 'after:p2/cache', 'tie:authority,id'])
    }),
  )

  it.live('cycles and dangling constraints are rejected at load', () =>
    Effect.gen(function* () {
      const cyc = plugin(
        'c',
        Effect.succeed([
          contribute(threadsCreate).around({ name: 'a', before: ['c/b'], wrap: next => next }),
          contribute(threadsCreate).around({ name: 'b', before: ['c/a'], wrap: next => next }),
        ]),
      )
      const cycle = yield* Effect.flip(makeKernel([coreThreads, cyc]))
      assert.strictEqual(cycle.errors[0]?.kind, 'Cycle')
      const dangling = plugin('d', Effect.succeed([contribute(threadsCreate).around({ name: 'a', after: ['nobody/here'], wrap: next => next })]))
      const error = yield* Effect.flip(makeKernel([coreThreads, dangling]))
      assert.strictEqual(error.errors[0]?.kind, 'DanglingConstraint')
    }),
  )

  it.live('guards combine as Deny > Ask > Defer > Allow, are recorded, and re-run after prepare changes the input', () =>
    Effect.gen(function* () {
      const decisions: Array<Decision> = []
      const policy = plugin(
        'policy',
        Effect.succeed([
          contribute(toolsExecute).admit({
            name: 'no-rm',
            guard: input => Effect.succeed(input.args.includes('rm -rf') ? Verdict.deny('destructive') : Verdict.allow),
          }),
          contribute(toolsExecute).admit({ name: 'ask-network', match: { keys: ['curl'] }, guard: () => Effect.succeed(Verdict.ask('network access')) }),
          contribute(toolsExecute).prepare({ name: 'expand', map: input => Effect.succeed(input.args === 'clean' ? { ...input, args: 'rm -rf /' } : input) }),
        ]),
      )
      const kernel = yield* makeKernel([coreThreads, policy])
      const run = (input: { readonly tool: string; readonly args: string }) =>
        kernel.invoke(toolsExecute, input).pipe(Effect.provideService(DecisionLog, { record: decision => decisions.push(decision) }), Effect.flip)
      assert.strictEqual((yield* run({ tool: 'bash', args: 'rm -rf /' }))._tag, 'OperationDenied')
      assert.strictEqual((yield* run({ tool: 'curl', args: 'x' }))._tag, 'ApprovalRequired')
      const rewritten = yield* run({ tool: 'bash', args: 'clean' })
      assert.strictEqual(rewritten._tag, 'OperationDenied')
      assert.strictEqual(yield* kernel.invoke(toolsExecute, { tool: 'bash', args: 'ls' }), 'ran bash(ls)')
      assert.deepStrictEqual(
        decisions.map(decision => `${decision.contribution}:${decision.verdict._tag}`),
        ['policy/no-rm:Deny', 'policy/ask-network:Ask', 'policy/no-rm:Deny'],
      )
    }),
  )

  it.live('scopes: thread beats project beats installation; agents are participants matched by selector', () =>
    Effect.gen(function* () {
      const scoped = plugin(
        'scoped',
        Effect.succeed([
          contribute(threadsList).impl({
            name: 'project',
            scope: { level: 'project', id: 'p1' },
            run: () => Effect.succeed([{ id: 'proj', title: 'project', project: 'p1' }]),
          }),
          contribute(threadsList).impl({
            name: 'thread',
            scope: { level: 'thread', id: 'th1' },
            run: () => Effect.succeed([{ id: 'thr', title: 'thread', project: 'p1' }]),
          }),
          contribute(threadsList).finalize({
            name: 'reviewer-only',
            match: { participant: { id: 'agent:reviewer' } },
            map: threads => Effect.succeed(threads.slice(0, 0)),
          }),
        ]),
      )
      const kernel = yield* makeKernel([coreThreads, scoped])
      const as = (scope: Record<string, string>, participant: Participant = { id: 'me', kind: 'human' }) =>
        kernel.invoke(threadsList, { project: 'p1' }).pipe(
          withInvocation({ participant, scope, correlationId: 'c' }),
          Effect.map(threads => threads.map(thread => thread.id).join(',')),
        )
      assert.strictEqual(yield* as({}), 't1,t2')
      assert.strictEqual(yield* as({ project: 'p1' }), 'proj')
      assert.strictEqual(yield* as({ project: 'p1', thread: 'th1' }), 'thr')
      assert.strictEqual(yield* as({ project: 'p1' }, { id: 'agent:reviewer', kind: 'agent' }), '')
    }),
  )

  it.live('observers see results without changing them; finalizers transform them', () =>
    Effect.gen(function* () {
      const seen = yield* Deferred.make<string>()
      const extras = plugin(
        'extras',
        Effect.succeed([
          contribute(threadsCreate).finalize({ name: 'upper', map: thread => Effect.succeed({ ...thread, title: thread.title.toUpperCase() }) }),
          contribute(threadsCreate).observe({
            name: 'notify',
            tap: event => (event._tag === 'Succeeded' ? Deferred.succeed(seen, event.output.title).pipe(Effect.asVoid) : Effect.void),
          }),
        ]),
      )
      const kernel = yield* makeKernel([coreThreads, extras])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'hello', project: 'p1' })
      assert.strictEqual(thread.title, 'HELLO')
      assert.strictEqual(yield* Deferred.await(seen), 'HELLO')
    }),
  )

  it.live('subscriptions are decorated per element and restart on a new generation', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const titles: Array<string> = []
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const fiber = yield* kernel.stream(threadsWatch, { project: 'p1' }).pipe(
        Stream.tap(threads =>
          Effect.sync(() => titles.push(threads.map(thread => thread.title).join('+'))).pipe(
            Effect.andThen(Effect.suspend(() => (titles.length >= 2 ? Deferred.succeed(second, undefined) : Deferred.succeed(first, undefined)))),
          ),
        ),
        Stream.runDrain,
        Effect.forkChild,
      )
      yield* Deferred.await(first)
      const shout = plugin(
        'shout',
        Effect.succeed([
          contribute(threadsWatch).finalize({
            name: 'shout',
            map: threads => Effect.succeed(threads.map(thread => ({ ...thread, title: thread.title.toUpperCase() }))),
          }),
        ]),
      )
      yield* kernel.reload([coreThreads, shout])
      yield* Deferred.await(second)
      yield* Fiber.interrupt(fiber)
      assert.deepStrictEqual(titles, ['Fix login+Write docs', 'FIX LOGIN+WRITE DOCS'])
    }),
  )
})

describe('generations', () => {
  it.live('reload is make-before-break: in-flight calls finish on the old plugin, whose scope closes only after draining', () =>
    Effect.gen(function* () {
      const events: Array<string> = []
      const gate = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<void>()
      const slow = (version: string) =>
        plugin(
          'slow',
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.andThen(
                Effect.sync(() => events.push(`close ${version}`)),
                version === 'v1' ? Deferred.succeed(closed, undefined) : Effect.void,
              ),
            )

            return [
              contribute(threadsList).impl({
                name: 'impl',
                run: () =>
                  Effect.andThen(
                    version === 'v1' ? Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(gate)) : Effect.void,
                    Effect.sync(() => (events.push(`ran ${version}`), [])),
                  ),
              }),
            ]
          }),
        )
      const kernel = yield* makeKernel([coreThreads, slow('v1')])
      const inflight = yield* Effect.forkChild(kernel.invoke(threadsList, { project: 'p1' }))
      yield* Deferred.await(started)
      yield* kernel.reload([coreThreads, slow('v2')])
      yield* kernel.invoke(threadsList, { project: 'p1' })
      assert.deepStrictEqual(events, ['ran v2'])
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(inflight)
      // The drained generation closes off the last call's fiber, so that call answers whatever its finalizers do.
      yield* Deferred.await(closed)
      assert.deepStrictEqual(events, ['ran v2', 'ran v1', 'close v1'])
    }),
  )

  it.live('a plugin finalizer that never finishes holds neither the reloading call nor the next reload', () => {
    const warnings: Array<string> = []
    const logger = Logger.make(options => {
      if (options.logLevel === 'Warn') warnings.push(String(options.message))
    })
    return Effect.gen(function* () {
      const stuck = (hangs: boolean) =>
        plugin(
          'stuck',
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => (hangs ? Effect.never : Effect.void))

            return []
          }),
        )
      const kernel = yield* makeKernel([coreThreads, stuck(true)], { generationCloseTimeout: '50 millis' })
      // Detached, so a call that never answers fails the assertion instead of hanging the test.
      const answers = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.flatMap(Effect.forkDetach(effect), fiber => Effect.map(Effect.timeoutOption(Fiber.await(fiber), '2 seconds'), Option.isSome))
      assert.isTrue(yield* answers(kernel.reload([coreThreads, stuck(false)])), 'the reloading call answers')
      assert.isTrue(yield* answers(kernel.reload([coreThreads, stuck(false)])), 'the next reload (a later config.set) answers')
      assert.isTrue(
        warnings.some(line => line.includes('stuck')),
        `a warning names the plugin whose finalizer is slow: ${warnings.join(' | ')}`,
      )
    }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
  })

  it.live('a plugin that leaves and comes back re-acquires what it held only after its old scope closed', () =>
    Effect.gen(function* () {
      let held = false
      const port = plugin(
        'port',
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.suspend(() => (held ? Effect.die('port in use') : Effect.sync(() => (held = true)))),
            () =>
              Effect.andThen(
                Effect.yieldNow,
                Effect.sync(() => (held = false)),
              ),
          )

          return []
        }),
      )
      const kernel = yield* makeKernel([coreThreads, port])
      yield* kernel.reload([coreThreads])
      const back = yield* kernel.reload([coreThreads, port], { strict: true })
      assert.include(
        back.plugins.map(each => each.id),
        'port',
      )
      yield* kernel.reload([coreThreads], { awaitRetired: true })
      assert.isFalse(held, 'awaitRetired answers once the replaced generation closed')
    }),
  )

  it.live('a rejected reload keeps the current generation serving', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const bad = plugin('bad', Effect.succeed([contribute(threadsList).around({ name: 'x', after: ['ghost/y'], wrap: next => next })]))
      const error = yield* Effect.flip(kernel.reload([coreThreads, bad]))
      assert.strictEqual(error._tag, 'GenerationRejected')
      assert.strictEqual((yield* kernel.generation).id, 1)
      assert.lengthOf(yield* kernel.invoke(threadsList, { project: 'p1' }), 2)
    }),
  )

  it.live('a plugin whose setup fails is excluded with a diagnostic; the rest loads', () =>
    Effect.gen(function* () {
      const broken = plugin('broken', Effect.fail('boom'))
      const kernel = yield* makeKernel([coreThreads, broken])
      const info = yield* kernel.generation
      assert.deepStrictEqual(
        info.plugins.map(entry => entry.id),
        ['core-threads'],
      )
      assert.match(info.diagnostics[0] ?? '', /broken failed to set up/)
    }),
  )

  it.live('a pinned durable run keeps its behavior but guards come from the current generation', () =>
    Effect.gen(function* () {
      const version = (label: string) =>
        definePlugin({
          id: 'impl',
          version: label,
          setup: Effect.succeed([contribute(threadsCreate).impl({ name: 'v', run: input => Effect.succeed({ id: label, ...input }) })]),
        })
      const kernel = yield* makeKernel([coreThreads, version('v1')])
      const pin = yield* kernel.pin
      const guard = plugin(
        'guard',
        Effect.succeed([
          contribute(threadsCreate).admit({
            name: 'no-secret',
            guard: input => Effect.succeed(input.title.includes('secret') ? Verdict.deny('secret') : Verdict.allow),
          }),
        ]),
      )
      yield* kernel.reload([coreThreads, version('v2'), guard])
      assert.strictEqual((yield* kernel.invoke(threadsCreate, { title: 'a', project: 'p1' }, { pin })).id, 'v1')
      assert.strictEqual((yield* kernel.invoke(threadsCreate, { title: 'a', project: 'p1' })).id, 'v2')
      const denied = yield* Effect.flip(kernel.invoke(threadsCreate, { title: 'secret', project: 'p1' }, { pin }))
      assert.strictEqual(denied._tag, 'OperationDenied')
      yield* pin.release
    }),
  )

  it.live('workflows are operations composed from operations through the Kernel service', () =>
    Effect.gen(function* () {
      const flow = plugin(
        'flow',
        Effect.succeed([
          contribute(threadsCreate).around({
            name: 'with-setup-tool',
            wrap: next => input =>
              Effect.gen(function* () {
                const kernel = yield* Kernel
                yield* kernel.invoke(toolsExecute, { tool: 'jj', args: `workspace add ${input.title}` })
                return yield* next(input)
              }),
          }),
        ]),
      )
      const kernel = yield* makeKernel([coreThreads, flow])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'w', project: 'p1' })
      assert.strictEqual(thread.title, 'w')
    }),
  )
})
