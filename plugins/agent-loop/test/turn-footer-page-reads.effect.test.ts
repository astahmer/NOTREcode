// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { type TurnSummary, turnsSummary } from '../src/turn-summary-contracts.ts'
import { TurnFooter } from '../src/ui/turn-footer.ts'

const turn = (runId: string, state: TurnSummary['state'] = 'completed'): TurnSummary => ({
  runId,
  threadId: 't-1',
  state,
  startedAt: 1_796_490_000_000,
  durationMs: 4_000,
  activeMs: 4_000,
  waitingMs: 0,
  line: `ran ${runId}`,
  source: 'counts',
  counts: { commands: 1, failedCommands: 0, edited: [], read: [], searches: 0, otherCalls: 0, failedCalls: 0 },
})

const Asked = Schema.Struct({ runId: Schema.optionalKey(Schema.String), runIds: Schema.optionalKey(Schema.Array(Schema.String)) })

/** Answers `turns.summary` for the runs it is asked about and records each call's input. */
const recording = (asked: Array<typeof Asked.Type>, stateOf: (runId: string) => TurnSummary['state'] = () => 'completed') =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) =>
      Effect.suspend(() => {
        if (operation.id !== turnsSummary.id) return Effect.die(`no ${operation.id} in this test`)
        const request = Schema.decodeUnknownSync(Asked)(input)
        asked.push(request)
        const runs = request.runIds ?? (request.runId === undefined ? [] : [request.runId])
        return Schema.decodeUnknownEffect(operation.output)({ turns: runs.map(runId => turn(runId, stateOf(runId))) }).pipe(Effect.orDie)
      }),
    invokeById: operation => Effect.die(`no ${operation} in this test`),
    stream: operation => Stream.die(`no ${operation.id} in this test`),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const drawPage = Effect.fn('a page of footers drawn')(function* (options: {
  readonly client: KernelClient['Service']
  readonly element: Element
  readonly runs: ReadonlyArray<string>
}) {
  yield* Effect.forEach(
    options.runs,
    runId => {
      const host = options.element.appendChild(document.createElement('div'))
      const footer = TurnFooter.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ threadId: 't-1', runId }))]))
      // The shell hands each slot item its own copy of the page's client (`plugin-island.ts`): the copies share one read.
      const own = Connection.derived({ base: options.client, derived: { ...options.client } })
      return BrowserHost.mountEffect(footer, {}, host, { head: false }).pipe(Effect.provideService(KernelClient, own))
    },
    { discard: true },
  )
})

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('a page of turn footers', () => {
  // 2026-12-20: reloading a busy thread, every drawn turn's footer asked `turns.summary` for its own run, and each answer
  // walked the thread's last 500 messages: 165 reads in one minute of scrolling, the biggest share of the server's queue.
  it.live('reads its turns once, and each footer draws its own', () =>
    Effect.gen(function* () {
      const asked: Array<typeof Asked.Type> = []
      const client = recording(asked)
      const runs = Array.from({ length: 50 }, (_, index) => `r-${String(index).padStart(2, '0')}`)
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* drawPage({ client, element, runs })
      yield* settled(element, () => element.querySelectorAll('[data-turn-summary="counts"]').length === runs.length)

      assert.strictEqual(asked.length, 1, `one turns.summary for the page, not ${asked.length}`)
      assert.deepStrictEqual(asked[0]?.runIds, runs)
      assert.deepStrictEqual(
        [...element.querySelectorAll('[data-turn-summary="counts"]')].map(line => line.textContent),
        runs.map(runId => `ran ${runId}`),
      )
    }).pipe(Effect.scoped),
  )

  // 2026-12-24: each scroll step drew footers that had been drawn before and read their turns again.
  it.live('drawn again, a completed turn reads nothing and one that failed is read again', () =>
    Effect.gen(function* () {
      const asked: Array<typeof Asked.Type> = []
      const client = recording(asked, runId => (runId === 'r-failed' ? 'failed' : 'completed'))
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const runs = ['r-1', 'r-2', 'r-failed']
      const drawn = (count: number) => settled(element, () => element.querySelectorAll('[data-turn-summary="counts"]').length === count)
      yield* drawPage({ client, element, runs })
      yield* drawn(3)
      yield* drawPage({ client, element, runs })
      yield* drawn(6)

      assert.deepStrictEqual(
        asked.map(request => request.runIds),
        [runs, ['r-failed']],
      )
    }).pipe(Effect.scoped),
  )
})
