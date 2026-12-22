import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Effect, Option, Schema, Stream } from 'effect'
import { type ApprovalIssuerShape, withApproval } from '../src/approval.ts'
import { claimApprovalIssuer } from '../src/approval-claim.ts'
import { contribute, Verdict } from '../src/contribution.ts'
import { DecisionLog } from '../src/explain.ts'
import { makeKernel } from '../src/kernel.ts'
import { Kernel } from '../src/kernel-service.ts'
import { defineOperation } from '../src/operation.ts'
import { definePlugin } from '../src/plugin.ts'
import { coreThreads, threadsCreate, threadsList } from './fixtures.ts'

class Greeting extends Context.Service<Greeting, { readonly word: string }>()('test/Greeting') {}

class NotFound extends Schema.TaggedError<NotFound>()('NotFound', { id: Schema.String }) {}

const threadsGet = defineOperation({
  id: 'threads.get',
  kind: 'query',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String }),
  error: NotFound,
})

const getPlugin = definePlugin({
  id: 'get',
  version: '1.0.0',
  operations: [threadsGet],
  setup: Effect.succeed([
    contribute(threadsGet).impl({
      name: 'impl',
      run: input => (input.id === 't1' ? Effect.succeed({ id: 't1', title: 'Fix login' }) : Effect.fail(new NotFound({ id: input.id }))),
    }),
    contribute(threadsGet).admit({ name: 'no-secret', guard: input => Effect.succeed(input.id === 'secret' ? Verdict.deny('secret thread') : Verdict.allow) }),
  ]),
})

const versioned = (version: string) =>
  definePlugin({
    id: 'titles',
    version,
    setup: Effect.succeed([
      contribute(threadsCreate).finalize({ name: 'tag', map: thread => Effect.succeed({ ...thread, title: `${thread.title} (${version})` }) }),
    ]),
  })

describe('plugin services', () => {
  it.live('a plugin setup can require services; the entry point provides them once for every generation', () =>
    Effect.gen(function* () {
      const greeter = definePlugin({
        id: 'greeter',
        version: '1.0.0',
        setup: Effect.gen(function* () {
          const greeting = yield* Greeting

          return [
            contribute(threadsCreate).finalize({ name: 'greet', map: thread => Effect.succeed({ ...thread, title: `${greeting.word} ${thread.title}` }) }),
          ]
        }),
      })
      const kernel = yield* makeKernel([coreThreads, greeter]).pipe(Effect.provideService(Greeting, { word: 'hello' }))
      assert.strictEqual((yield* kernel.invoke(threadsCreate, { title: 'x', project: 'p1' })).title, 'hello x')
      yield* kernel.reload([coreThreads, greeter])
      assert.strictEqual(
        (yield* kernel.invoke(threadsCreate, { title: 'y', project: 'p1' })).title,
        'hello y',
        'the reloaded generation gets the same services',
      )
    }),
  )

  it.live('a reloaded plugin needing a service the kernel was not given is excluded with a diagnostic', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const needy = definePlugin({ id: 'needy', version: '1.0.0', setup: Effect.map(Effect.service(Greeting), () => []) })
      const info = yield* kernel.reload([coreThreads, needy])
      assert.deepStrictEqual(
        info.plugins.map(plugin => plugin.id),
        ['core-threads'],
      )
      assert.match(info.diagnostics[0] ?? '', /needy failed to set up/)
    }),
  )
})

const stamp = defineOperation({
  id: 'clock.stamp',
  kind: 'query',
  input: Schema.Struct({ at: Schema.Date }),
  output: Schema.Struct({ next: Schema.Date }),
})

/** A subscription whose output carries its own resume cursor, so a transport must know it without decoding. */
const counted = defineOperation({
  id: 'test.counted',
  kind: 'subscription',
  input: Schema.Struct({ upTo: Schema.Int }),
  output: Schema.Struct({ seq: Schema.Int }),
  resume: { cursor: output => String(output.seq), from: (input, cursor) => ({ ...input, upTo: input.upTo + Number(cursor) }) },
})

const countedPlugin = definePlugin({
  id: 'counted',
  version: '1.0.0',
  operations: [counted],
  setup: Effect.succeed([
    contribute(counted).impl({
      name: 'impl',
      run: input => Stream.fromIterable(Array.from({ length: input.upTo }, (_, index) => ({ seq: index + 1 }))),
    }),
  ]),
})

describe('encoded boundary', () => {
  it.live('a schema max-length failure reports the actual length beside the limit', () =>
    Effect.gen(function* () {
      const bounded = defineOperation({
        id: 'test.bounded',
        kind: 'query',
        input: Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(5)) }),
        output: Schema.Boolean,
      })
      const plugin = definePlugin({
        id: 'bounded',
        version: '1.0.0',
        operations: [bounded],
        setup: Effect.succeed([contribute(bounded).impl({ name: 'ok', run: () => Effect.succeed(true) })]),
      })
      const kernel = yield* makeKernel([plugin])
      const invalid = yield* Effect.flip(kernel.invokeEncoded('test.bounded', { name: 'abcdefgh' }))
      assert.strictEqual(invalid._tag, 'InvalidInput')
      assert.include(invalid._tag === 'InvalidInput' ? invalid.message : '', 'got 8 characters, limit 5')
      assert.deepStrictEqual(invalid._tag === 'InvalidInput' ? invalid.path : undefined, ['name'])
    }),
  )

  it.live('values cross as JSON: a Date arrives and leaves as an ISO string', () =>
    Effect.gen(function* () {
      const clock = definePlugin({
        id: 'clock',
        version: '1.0.0',
        operations: [stamp],
        setup: Effect.succeed([contribute(stamp).impl({ name: 'impl', run: input => Effect.succeed({ next: new Date(input.at.getTime() + 1000) }) })]),
      })
      const kernel = yield* makeKernel([clock])
      assert.deepStrictEqual(yield* kernel.invokeEncoded('clock.stamp', { at: '2026-11-23T00:00:00.000Z' }), { next: '2026-11-23T00:00:01.000Z' })
    }),
  )

  it.live('invokeEncoded finds by id, decodes input, encodes output, and returns wire errors', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, getPlugin])
      assert.deepStrictEqual(yield* kernel.invokeEncoded('threads.get', { id: 't1' }), { id: 't1', title: 'Fix login' })
      const typed = yield* Effect.flip(kernel.invokeEncoded('threads.get', { id: 'nope' }))
      assert.strictEqual(typed._tag, 'OperationFailed')
      assert.deepStrictEqual(typed._tag === 'OperationFailed' ? typed.error : undefined, { _tag: 'NotFound', id: 'nope' })
      const badType = yield* Effect.flip(kernel.invokeEncoded('threads.get', { id: 42 }))
      assert.strictEqual(badType._tag, 'InvalidInput')
      assert.deepStrictEqual(badType._tag === 'InvalidInput' ? badType.path : undefined, ['id'])
      assert.include(badType._tag === 'InvalidInput' ? badType.message : '', 'id')
      const missing = yield* Effect.flip(kernel.invokeEncoded('threads.get', {}))
      assert.deepStrictEqual(missing._tag === 'InvalidInput' ? missing.path : undefined, ['id'], 'a missing argument is named too')
      const refused = yield* Effect.flip(kernel.invokeEncoded('threads.get', { id: 'secret' }))
      assert.deepStrictEqual(refused._tag === 'InvalidInput' ? refused.path : undefined, undefined, 'a refusal carries no argument path')
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('threads.get', { id: 'secret' })))._tag, 'OperationDenied')
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('threads.nope', {})))._tag, 'ResolutionError')
      assert.strictEqual(
        (yield* Effect.flip(kernel.invokeEncoded('threads.watch', { project: 'p1' })))._tag,
        'ResolutionError',
        'a subscription is not callable as unary',
      )
      const watched = yield* Stream.runCollect(Stream.take(kernel.streamEncoded('threads.watch', { project: 'p1' }), 1))
      const first = Array.from(watched)[0]
      assert.ok(Array.isArray(first), 'a subscription call is a stream of events')
      assert.lengthOf(first, 2)
    }),
  )

  it.live('a streamed element carries the resume cursor its operation declares, taken from the typed value', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([countedPlugin])
      const elements = Array.from(yield* Stream.runCollect(kernel.streamEncodedElements('test.counted', { upTo: 3 })))
      assert.deepStrictEqual(elements, [
        { output: { seq: 1 }, cursor: '1' },
        { output: { seq: 2 }, cursor: '2' },
        { output: { seq: 3 }, cursor: '3' },
      ])
      // The plain encoded stream is the same elements without the cursor: one encode either way.
      const outputs = Array.from(yield* Stream.runCollect(kernel.streamEncoded('test.counted', { upTo: 3 })))
      assert.deepStrictEqual(
        outputs,
        elements.map(element => element.output),
      )
    }),
  )

  it.live('an operation with no resume contract reports no cursor; the transport falls back to the element field', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const elements = Array.from(yield* Stream.runCollect(kernel.streamEncodedElements('threads.watch', { project: 'p1' })))
      assert.deepStrictEqual(
        elements.map(element => element.cursor),
        elements.map(() => undefined),
      )
    }),
  )
})

describe('plan identity and pins', () => {
  it.live('the same plugins give the same identity in a fresh kernel; generations report what changed', () =>
    Effect.gen(function* () {
      const first = yield* makeKernel([coreThreads, versioned('v1')])
      const second = yield* makeKernel([versioned('v1'), coreThreads])
      assert.strictEqual((yield* first.generation).identity, (yield* second.generation).identity)
      const info = yield* first.reload([coreThreads, versioned('v2'), getPlugin])
      assert.notStrictEqual(info.identity, (yield* second.generation).identity)
      assert.deepStrictEqual(info.changes, { added: ['get'], removed: [], changed: ['titles'] })
    }),
  )

  it.live('a pin whose behavior is gone fails with PlanDrift instead of silently running current behavior', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, versioned('v1')])
      const pin = yield* kernel.pin
      yield* kernel.reload([coreThreads, versioned('v2')])
      assert.strictEqual((yield* kernel.invoke(threadsCreate, { title: 'a', project: 'p1' }, { pin })).title, 'a (v1)', 'a retained generation serves its pin')
      yield* pin.release
      const drift = yield* Effect.flip(kernel.invoke(threadsCreate, { title: 'a', project: 'p1' }, { pin }))
      assert.strictEqual(drift._tag, 'PlanDrift')
      assert.deepStrictEqual(drift._tag === 'PlanDrift' ? [drift.added, drift.removed] : [], [['titles@v2'], ['titles@v1']])
    }),
  )

  it.live('a stored pin resumes in a new process when the same plugins are loaded', () =>
    Effect.gen(function* () {
      const before = yield* makeKernel([coreThreads, versioned('v1')])
      const { identity, plugins } = yield* before.pin
      const stored = JSON.parse(JSON.stringify({ identity, plugins }))
      const restarted = yield* makeKernel([coreThreads, versioned('v1')])
      assert.strictEqual((yield* restarted.invoke(threadsCreate, { title: 'b', project: 'p1' }, { pin: stored })).title, 'b (v1)')
    }),
  )

  it.live("a pinned run's stored input still decodes after a reload changed the operation's input Schema", () =>
    Effect.gen(function* () {
      const renameV1 = defineOperation({
        id: 'notes.rename',
        kind: 'mutation',
        version: '1',
        input: Schema.Struct({ title: Schema.String }),
        output: Schema.String,
      })
      const renameV2 = defineOperation({
        id: 'notes.rename',
        kind: 'mutation',
        version: '2',
        input: Schema.Struct({ name: Schema.String, at: Schema.DateTimeUtcFromString }),
        output: Schema.String,
      })
      const notesV1 = definePlugin({
        id: 'notes',
        version: '1',
        operations: [renameV1],
        setup: Effect.succeed([contribute(renameV1).impl({ name: 'impl', run: input => Effect.succeed(`v1:${input.title}`) })]),
      })
      const notesV2 = definePlugin({
        id: 'notes',
        version: '2',
        operations: [renameV2],
        setup: Effect.succeed([contribute(renameV2).impl({ name: 'impl', run: input => Effect.succeed(`v2:${input.name}`) })]),
      })
      const kernel = yield* makeKernel([notesV1])
      const pin = yield* kernel.pin
      const stored: unknown = JSON.parse(JSON.stringify({ title: 'draft' }))
      yield* kernel.reload([notesV2])
      assert.strictEqual(yield* kernel.invokeEncoded('notes.rename', stored, { pin }), 'v1:draft')
      assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('notes.rename', stored)))._tag, 'InvalidInput', 'the current contract rejects it')
      yield* pin.release
    }),
  )

  it.live('nested calls of a pinned call stay on the pinned behavior', () =>
    Effect.gen(function* () {
      const nested = definePlugin({
        id: 'nested',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsList).impl({
            name: 'via-create',
            run: input =>
              Effect.flatMap(Effect.service(Kernel), kernel =>
                Effect.map(kernel.invoke(threadsCreate, { title: 'n', project: input.project }), thread => [thread]),
              ),
          }),
        ]),
      })
      const kernel = yield* makeKernel([coreThreads, nested, versioned('v1')])
      const pin = yield* kernel.pin
      yield* kernel.reload([coreThreads, nested, versioned('v2')])
      const [pinned] = yield* kernel.invoke(threadsList, { project: 'p1' }, { pin })
      const [current] = yield* kernel.invoke(threadsList, { project: 'p1' })
      assert.strictEqual(pinned?.title, 'n (v1)')
      assert.strictEqual(current?.title, 'n (v2)')
      yield* pin.release
    }),
  )
})

class Farewell extends Context.Service<Farewell, { readonly word: string }>()('test/Farewell') {}

describe('plugin service inference', () => {
  it.live('plugins needing different services load together and the kernel requires all of them', () =>
    Effect.gen(function* () {
      const hello = definePlugin({ id: 'hello', version: '1', setup: Effect.map(Effect.service(Greeting), () => []) })
      const bye = definePlugin({ id: 'bye', version: '1', setup: Effect.map(Effect.service(Farewell), () => []) })
      const kernel = yield* makeKernel([coreThreads, hello, bye]).pipe(
        Effect.provideService(Greeting, { word: 'hi' }),
        Effect.provideService(Farewell, { word: 'bye' }),
      )
      assert.deepStrictEqual(
        (yield* kernel.generation).plugins.map(plugin => plugin.id),
        ['core-threads', 'hello', 'bye'],
      )
    }),
  )
})

const ticks = defineOperation({
  id: 'ticks.watch',
  kind: 'subscription',
  input: Schema.Struct({ after: Schema.Number }),
  output: Schema.Struct({ n: Schema.Number, by: Schema.String }),
  onGenerationChange: 'restart',
  resume: { cursor: output => String(output.n), from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

const ticker = (label: string) =>
  definePlugin({
    id: 'ticker',
    version: label,
    operations: [ticks],
    // Emits 1, 2, 3 after `after`, then stays open: a live feed.
    setup: Effect.succeed([
      contribute(ticks).impl({
        name: 'impl',
        run: input => Stream.concat(Stream.fromIterable([1, 2, 3].map(step => ({ n: input.after + step, by: label }))), Stream.never),
      }),
    ]),
  })

describe('resumable subscriptions', () => {
  it.live('a restart on a new generation resumes after the last delivered element instead of replaying', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([ticker('v1')])
      const seen: Array<string> = []
      const done = yield* Deferred.make<void>()
      const third = yield* Deferred.make<void>()
      yield* kernel.stream(ticks, { after: 0 }).pipe(
        Stream.runForEach(item =>
          Effect.sync(() => seen.push(`${item.n}:${item.by}`)).pipe(
            Effect.andThen(Effect.suspend(() => (seen.length === 3 ? Deferred.succeed(third, undefined) : Effect.void))),
            Effect.andThen(Effect.suspend(() => (seen.length === 6 ? Deferred.succeed(done, undefined) : Effect.void))),
          ),
        ),
        Effect.forkChild,
      )
      yield* Deferred.await(third)
      yield* kernel.reload([ticker('v2')])
      yield* Deferred.await(done)
      assert.deepStrictEqual(seen, ['1:v1', '2:v1', '3:v1', '4:v2', '5:v2', '6:v2'])
    }),
  )
})

describe('strict reload', () => {
  it.live('a strict reload rejects the generation when a plugin setup fails, keeping the current one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads])
      const broken = definePlugin({ id: 'broken', version: '1', setup: Effect.fail('boom') })
      const rejected = yield* Effect.flip(kernel.reload([coreThreads, broken], { strict: true }))
      assert.strictEqual(rejected.errors[0]?.kind, 'SetupFailed')
      assert.strictEqual((yield* kernel.generation).id, 1)
      const lenient = yield* kernel.reload([coreThreads, broken])
      assert.match(lenient.diagnostics[0] ?? '', /broken failed to set up/)
    }),
  )

  it.live('a plugin already failing in the serving generation does not block a strict reload; losing a serving one does', () =>
    Effect.gen(function* () {
      const broken = definePlugin({ id: 'broken', version: '1', setup: Effect.fail('boom') })
      const kernel = yield* makeKernel([coreThreads, broken])
      const added = definePlugin({ id: 'added', version: '1', setup: Effect.succeed([]) })
      const info = yield* kernel.reload([coreThreads, broken, added], { strict: true })
      assert.deepStrictEqual(info.changes.added, ['added'])
      assert.match(info.diagnostics[0] ?? '', /broken failed to set up/)
      const lost = definePlugin({ id: 'added', version: '2', setup: Effect.fail('boom') })
      const rejected = yield* Effect.flip(kernel.reload([coreThreads, broken, lost], { strict: true }))
      assert.deepStrictEqual(
        rejected.errors.map(error => error.involved),
        [['added']],
      )
      assert.strictEqual((yield* kernel.generation).id, info.id)
    }),
  )
})

describe('pin identity scope', () => {
  it.live('adding a guard-only or observer-only plugin does not change the pinned identity', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, versioned('v1')])
      const before = (yield* kernel.generation).identity
      const guard = definePlugin({
        id: 'guard',
        version: '1',
        setup: Effect.succeed([contribute(threadsCreate).admit({ name: 'g', guard: () => Effect.succeed(Verdict.allow) })]),
      })
      const watcher = definePlugin({
        id: 'watcher',
        version: '1',
        setup: Effect.succeed([contribute(threadsCreate).observe({ name: 'o', tap: () => Effect.void })]),
      })
      assert.strictEqual((yield* kernel.reload([coreThreads, versioned('v1'), guard, watcher])).identity, before)
      assert.notStrictEqual((yield* kernel.reload([coreThreads, versioned('v2'), guard])).identity, before)
    }),
  )
})

describe('approval grants', () => {
  it.live('a grant admits an Ask for the exact approved input only; Deny still wins', () =>
    Effect.gen(function* () {
      const asking = definePlugin({
        id: 'asking',
        version: '1',
        setup: Effect.succeed([
          contribute(threadsCreate).admit({ name: 'ask', guard: () => Effect.succeed(Verdict.ask('confirm')) }),
          contribute(threadsCreate).admit({ name: 'deny-x', guard: input => Effect.succeed(input.title === 'x' ? Verdict.deny('no x') : Verdict.allow) }),
        ]),
      })
      const issuer = yield* Deferred.make<ApprovalIssuerShape>()
      const approver = definePlugin({
        id: 'approver',
        version: '1',
        setup: Effect.gen(function* () {
          const claimed = yield* claimApprovalIssuer
          if (Option.isSome(claimed)) yield* Deferred.succeed(issuer, claimed.value)

          return []
        }),
      })
      const kernel = yield* makeKernel([coreThreads, asking, approver], { approvalIssuers: ['approver'] })
      const approved = { title: 'ok', project: 'p1' }
      const issue = (yield* Deferred.await(issuer)).issue
      const grant = issue({ operationId: 'threads.create', input: approved, by: 'human:me' })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsCreate, approved)))._tag, 'ApprovalRequired')
      assert.strictEqual((yield* kernel.invoke(threadsCreate, approved).pipe(withApproval(grant))).title, 'ok')
      assert.strictEqual(
        (yield* Effect.flip(kernel.invoke(threadsCreate, { title: 'other', project: 'p1' }).pipe(withApproval(grant))))._tag,
        'ApprovalRequired',
      )
      const xGrant = issue({ operationId: 'threads.create', input: { title: 'x', project: 'p1' }, by: 'human:me' })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsCreate, { title: 'x', project: 'p1' }).pipe(withApproval(xGrant))))._tag, 'OperationDenied')
    }),
  )

  it.live('guard decisions reach the log the kernel was built with when the caller sets none', () =>
    Effect.gen(function* () {
      const decisions: Array<string> = []
      const denying = definePlugin({
        id: 'denying',
        version: '1',
        setup: Effect.succeed([contribute(threadsCreate).admit({ name: 'no', guard: () => Effect.succeed(Verdict.deny('never')) })]),
      })
      const kernel = yield* makeKernel([coreThreads, denying]).pipe(
        Effect.provideService(DecisionLog, { record: decision => decisions.push(decision.contribution) }),
      )
      yield* Effect.flip(kernel.invoke(threadsCreate, { title: 'a', project: 'p1' }))
      assert.deepStrictEqual(decisions, ['denying/no'])
    }),
  )
})

describe('finite restart subscriptions', () => {
  it.live('a restart subscription whose stream ends on its own completes', () =>
    Effect.gen(function* () {
      const finite = defineOperation({
        id: 'finite.watch',
        kind: 'subscription',
        input: Schema.Struct({}),
        output: Schema.Number,
        onGenerationChange: 'restart',
      })
      const plugin = definePlugin({
        id: 'finite',
        version: '1',
        operations: [finite],
        setup: Effect.succeed([contribute(finite).impl({ name: 'impl', run: () => Stream.fromIterable([1, 2]) })]),
      })
      const kernel = yield* makeKernel([plugin])
      assert.deepStrictEqual(Array.from(yield* Stream.runCollect(kernel.stream(finite, {}))), [1, 2])
    }),
  )
})
