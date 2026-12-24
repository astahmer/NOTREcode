import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { DrivingSettings, HostLifetime } from '@notrecode/runtime-contracts/services'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Ref, Schedule, Schema } from 'effect'
import { runKind } from '../src/authoring.ts'
import { recoverRuns, runsGet, runsPlugin, runsStart } from '../src/index.ts'
import { platform, scratch } from './fixtures.ts'

/** Four real folders (a thread records one that exists): of the sender, of the recipient, and two a server may not drive. */
const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const folder = (name: string) => Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: `notrecode-${name}-` }), made => fs.realPath(made))

  return { sender: yield* folder('sender'), recipient: yield* folder('recipient'), strict: yield* folder('strict'), unreadable: yield* folder('unreadable') }
})
type Folders = Effect.Success<typeof folders>

/** What the server says of a folder's settings: `strict` asks before a tool, `unreadable` cannot be checked, the rest are its own. */
const drivingFor = (made: Folders): typeof DrivingSettings.Service => ({
  project: made.recipient,
  applied: Effect.succeed('full-access'),
  differs: ({ project }) =>
    Effect.succeed(
      project === made.unreadable
        ? { why: 'its settings could not be read', unread: true }
        : project === made.strict
          ? { why: 'its approvals are ask (approvals.mode)', unread: false }
          : undefined,
    ),
})

/** Two kinds with one body: `fixture.in-thread` says that it works in its thread, `fixture.in-caller` does not. */
const kinds = (body: Effect.Effect<void>) =>
  definePlugin({
    id: 'fixture-works-in-thread',
    version: '1.0.0',
    setup: Effect.succeed(
      [true, false].flatMap(worksInThread =>
        runKind({
          kind: worksInThread ? 'fixture.in-thread' : 'fixture.in-caller',
          description: 'Runs the body the test gave.',
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          startOperation: null,
          worksInThread,
          run: () => Effect.as(body, {}),
        }),
      ),
    ),
  })

const server = (options: { readonly db: string; readonly made: Folders; readonly body: Effect.Effect<void> }) =>
  Effect.gen(function* () {
    const storage = yield* Layer.build(SqlitePlatform.node({ filename: options.db }))

    return yield* makeKernelWithBus([runsPlugin(), threadsPlugin, kinds(options.body)]).pipe(
      Effect.provideService(HostLifetime, { recoverRuns: true, takesRuns: true }),
      Effect.provideService(DrivingSettings, drivingFor(options.made)),
      Effect.provideContext(storage),
    )
  })

/** An agent that works on its own thread, in `project`: what a mail, a wake or a background job of it carries. */
const actingFrom = (project: string) => withInvocation(agent('sender', { scope: { project, thread: 'thread-of-the-sender' }, correlationId: 'mail' }))

const start = (kernel: KernelShape, options: { readonly kind: string; readonly threadId: string; readonly from: string }) =>
  kernel
    .invoke(runsStart, { kind: options.kind, input: {}, runId: 'run-1', threadId: options.threadId, deferDrive: true })
    .pipe(Effect.andThen(kernel.invoke(runsStart, { kind: options.kind, input: {}, runId: 'run-1', threadId: options.threadId })), actingFrom(options.from))

/** The run once it is written down as held. */
const heldRun = (kernel: KernelShape) =>
  Effect.option(kernel.invoke(runsGet, { runId: 'run-1' })).pipe(
    Effect.repeat({ until: run => Option.isSome(run) && run.value.reason !== null, schedule: Schedule.spaced('10 millis') }),
    Effect.flatMap(Effect.fromOption),
    Effect.timeout('8 seconds'),
  )

const recover = (kernel: KernelShape, project: string) =>
  recoverRuns().pipe(
    Effect.provideService(Kernel, kernel),
    withInvocation(agent('server', { scope: { project }, correlationId: `recover:${project}` })),
    Effect.map(report => report.resumed.map(run => run.state)),
  )

describe('a run that works in its thread belongs to the folder of that thread', () => {
  it.live("a sender's folder whose settings cannot be read does not hold the recipient's run", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const made = yield* folders
      const ran = yield* Ref.make(0)
      const kernel = yield* server({ db, made, body: Ref.update(ran, count => count + 1) })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'recipient', project: made.recipient })
      const run = yield* start(kernel, { kind: 'fixture.in-thread', threadId: thread.id, from: made.unreadable })
      assert.strictEqual(run.state, 'completed')
      assert.strictEqual(yield* Ref.get(ran), 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('nor that of a chat without a folder, as when a person writes there', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const made = yield* folders
      const kernel = yield* server({ db, made, body: Effect.void })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'plain chat' })
      assert.strictEqual((yield* start(kernel, { kind: 'fixture.in-thread', threadId: thread.id, from: made.unreadable })).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const folder of ['strict', 'unreadable'] as const)
    it.live(`the recipient's own ${folder} settings still hold its run, whoever sent it`, () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const made = yield* folders
        const ran = yield* Ref.make(0)
        const kernel = yield* server({ db, made, body: Ref.update(ran, count => count + 1) })
        const thread = yield* kernel.invoke(threadsCreate, { title: 'recipient', project: made[folder] })
        // A start whose settings cannot be read waits for them, so it is not awaited here.
        yield* Effect.forkScoped(Effect.exit(start(kernel, { kind: 'fixture.in-thread', threadId: thread.id, from: made.sender })))
        const held = yield* heldRun(kernel)
        assert.strictEqual(held.state, 'queued')
        assert.include(held.reason ?? '', made[folder])
        assert.strictEqual(yield* Ref.get(ran), 0)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live("a kind that does not say so works in its caller's folder, whose settings still hold it", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const made = yield* folders
      const ran = yield* Ref.make(0)
      const kernel = yield* server({ db, made, body: Ref.update(ran, count => count + 1) })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'recipient', project: made.recipient })
      yield* Effect.exit(start(kernel, { kind: 'fixture.in-caller', threadId: thread.id, from: made.strict }))
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'run-1' })).state, 'queued')
      assert.strictEqual(yield* Ref.get(ran), 0)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live("after a crash the recipient's project takes the run up, and the sender's does not", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const made = yield* folders
      const reached = yield* Deferred.make<void>()
      const threadId = yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* server({ db, made, body: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never) })
          const thread = yield* first.invoke(threadsCreate, { title: 'recipient', project: made.recipient })
          const driving = yield* Effect.forkChild(start(first, { kind: 'fixture.in-thread', threadId: thread.id, from: made.sender }))
          yield* Deferred.await(reached)
          yield* Fiber.interrupt(driving)

          return thread.id
        }),
      )
      const next = yield* server({ db, made, body: Effect.void })
      assert.deepStrictEqual(yield* recover(next, made.sender), [])
      assert.strictEqual((yield* next.invoke(runsGet, { runId: 'run-1' })).threadId, threadId)
      assert.deepStrictEqual(yield* recover(next, made.recipient), ['completed'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
