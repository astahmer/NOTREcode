import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { ownCleanup } from '@notrecode/runtime-contracts/force-stop'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { makeJournal } from '../src/journal.ts'
import { runsStop, runsFence, runsGet, runsLease, runsPlugin, runsStart } from '../src/index.ts'
import { crashPoints, linesPlugin, platform, scratch, type Services } from './fixtures.ts'

/** One server on the journal whose crash point hangs the run's activity before line `B`, under a live drive. */
const server = (db: string) =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>()
    const crash = crashPoints({
      emit: event => (event.type === 'paused' ? Effect.asVoid(Deferred.succeed(paused, undefined)) : Effect.void),
      pauseBefore: 'B',
    })
    const context = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const plugins: ReadonlyArray<Plugin<Services>> = [runsPlugin(), linesPlugin(), crash]
    const kernel = yield* makeKernel(plugins).pipe(Effect.provideContext(context))
    const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void }).pipe(Effect.provideContext(context))

    return { kernel, journal, paused: Deferred.await(paused) }
  })

describe('a force stop', () => {
  it.effect('settles a run whose live drive never reaches an activity boundary, and fences that drive out', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const { kernel, journal, paused } = yield* server(db)
      const drive = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'hung' }))
      yield* paused
      const held = yield* kernel.invoke(runsLease, { runId: 'hung' })

      // The plain cancel only records the signal: the hung drive never reaches the boundary that applies it.
      yield* kernel.invoke(runsStop, { runId: 'hung' }).pipe(withInvocation(human('alice')))
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'hung' })).state, 'running')

      const forced = yield* kernel.invoke(runsStop, { runId: 'hung', force: true }).pipe(withInvocation(human('alice')))
      assert.strictEqual(forced.run.state, 'cancelled')
      const run = yield* kernel.invoke(runsGet, { runId: 'hung' })
      assert.strictEqual(run.state, 'cancelled')
      assert.deepStrictEqual(run.stoppedBy, { id: 'alice', as: 'person' })
      const after = yield* kernel.invoke(runsLease, { runId: 'hung' })
      assert.isAbove(after.epoch, held.epoch)
      assert.isNull(after.owner, 'the force stop released its claim')

      // The superseded drive ends instead of holding the run's lock forever, and its writes are refused by epoch.
      assert.strictEqual((yield* Fiber.join(drive)).state, 'cancelled')
      assert.isFalse(yield* journal.heartbeat({ runId: 'hung', epoch: held.epoch, leaseMillis: 15_000 }))
      assert.isFalse((yield* kernel.invoke(runsFence, { runId: 'hung', epoch: held.epoch })).held)
      const commit = yield* Effect.flip(journal.commitActivity({ runId: 'hung', epoch: held.epoch, name: 'line:B', idempotencyKey: 'k', result: '{}' }))
      assert.strictEqual(commit._tag, 'StaleEpoch')
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'hung' })).state, 'cancelled')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('is refused to an agent and to a guest, whatever thread they call from, and the run goes on', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const { kernel, paused } = yield* server(db)
      const input = { path: file, lines: ['A', 'B'] }
      const drive = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.lines', input, runId: 'hung', threadId: 'its-own' }))
      yield* paused
      const agent = { id: 'agent:default', kind: 'agent' } as const
      const guest = { id: 'guest:inv_s:1', kind: 'human' } as const
      const callers = {
        'an agent in another thread': { ...agent, onBehalfOf: { id: 'alice', kind: 'human' } },
        'an agent CLI': { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: { id: 'alice', kind: 'human' } },
        'an agent that acts for a guest': { ...agent, onBehalfOf: guest },
        'an agent of another server': { ...agent, installation: 'did:key:other' },
        'a person someone else acts for': { id: 'bob', kind: 'human', onBehalfOf: agent },
        'a guest': guest,
      } satisfies Record<string, Participant>
      for (const [who, participant] of Object.entries(callers)) {
        const as = withInvocation({ participant, scope: { thread: 'another' }, correlationId: who })
        const asked = yield* Effect.exit(kernel.invoke(runsStop, { runId: 'hung', force: true }).pipe(as))
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'hung' })).state, 'running', `${who} ended a run of a thread it is not in`)
        assert.isTrue(Exit.isFailure(asked), who)
        assert.include(JSON.stringify(asked), 'without `force`', `${who} is told what to do instead`)
      }

      // A plain cancel stays open to them: it records the wish, and the run applies it at its next boundary.
      const plain = withInvocation({ participant: callers['an agent in another thread'], scope: { thread: 'another' }, correlationId: 'plain' })
      assert.isTrue((yield* kernel.invoke(runsStop, { runId: 'hung', force: false }).pipe(plain)).recorded)

      // What a plugin started itself and undoes may be forced, whoever it works for.
      assert.strictEqual((yield* kernel.invoke(runsStop, { runId: 'hung', force: true }).pipe(plain, ownCleanup)).run.state, 'cancelled')
      yield* Fiber.join(drive)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('on a parked or settled run is a plain cancel', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const { kernel } = yield* server(db)
      yield* kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'parked' })
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'parked' })).state, 'waitingApproval')
      const parked = yield* kernel.invoke(runsStop, { runId: 'parked', force: true }).pipe(withInvocation(human('alice')))
      assert.isTrue(parked.recorded)
      assert.strictEqual(parked.run.state, 'cancelled')
      assert.deepStrictEqual((yield* kernel.invoke(runsGet, { runId: 'parked' })).stoppedBy, { id: 'alice', as: 'person' })

      yield* kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'done' })
      const settled = yield* kernel.invoke(runsStop, { runId: 'done', force: true })
      assert.isFalse(settled.recorded)
      assert.strictEqual(settled.run.state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
