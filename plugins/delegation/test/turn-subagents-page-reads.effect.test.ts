// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import type { TurnChild } from '../src/contracts.ts'
import { TurnSubagents } from '../src/ui/turn-subagents.ts'

const child = (runId: string): TurnChild => ({
  source: 'notrecode',
  id: `child-of-${runId}`,
  name: `apples ${runId}`,
  task: 'Count the apples',
  state: 'finished',
  result: 'apples: 3',
  detail: null,
  current: null,
  steps: [],
  model: null,
  startedAt: 1_000,
  finishedAt: 9_000,
  threadId: `thread-of-${runId}`,
  callId: null,
  retryBlockedBy: null,
  parent: null,
  depth: 0,
  turnRunId: runId,
})

const Asked = Schema.Struct({ runId: Schema.optionalKey(Schema.String), runIds: Schema.optionalKey(Schema.Array(Schema.String)) })

/** Answers a turn's subagents, one per run asked about, by turn or by page, and records each call's input. */
const recording = (asked: Array<typeof Asked.Type>) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) =>
      Effect.suspend(() => {
        const request = Schema.decodeUnknownSync(Asked)(input)
        if (operation.id === 'delegation.turnChildren') {
          asked.push(request)
          return Schema.decodeUnknownEffect(operation.output)([child(request.runId ?? '')]).pipe(Effect.orDie)
        }
        if (operation.id === 'delegation.pageTurnChildren') {
          asked.push(request)
          return Schema.decodeUnknownEffect(operation.output)((request.runIds ?? []).map(child)).pipe(Effect.orDie)
        }
        return Effect.die(`no ${operation.id} in this test`)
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

describe("a page of turns' subagents", () => {
  // 2026-12-20: reloading a busy thread, every drawn turn's footer asked `delegation.turnChildren` for its own run, and
  // each answer walked the thread's messages again: one read per turn on the page, queued behind the server's other work.
  it.live('reads its turns once, and each turn draws its own', () =>
    Effect.gen(function* () {
      const asked: Array<typeof Asked.Type> = []
      const client = recording(asked)
      const runs = Array.from({ length: 50 }, (_, index) => `r-${String(index).padStart(2, '0')}`)
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* Effect.forEach(
        runs,
        runId => {
          const host = element.appendChild(document.createElement('div'))
          const footer = TurnSubagents.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ threadId: 't-1', runId }))]))
          // The shell hands each slot item its own copy of the page's client (`plugin-island.ts`): the copies share one read.
          const own = Connection.derived({ base: client, derived: { ...client } })
          return BrowserHost.mountEffect(footer, {}, host, { head: false }).pipe(Effect.provideService(KernelClient, own))
        },
        { discard: true },
      )
      const drawn = () => [...element.querySelectorAll('[data-turn-subagents-run]')].map(list => list.getAttribute('data-turn-subagents-run'))
      yield* settled(element, () => drawn().length === runs.length)

      assert.strictEqual(asked.length, 1, `one read of the subagents for the page, not ${asked.length}`)
      assert.deepStrictEqual(asked[0]?.runIds, runs)
      assert.deepStrictEqual(drawn(), runs)
      assert.deepStrictEqual(
        [...element.querySelectorAll('[data-turn-subagents-run]')].map(list => list.getAttribute('data-turn-subagents')),
        runs.map(() => '1'),
      )
    }).pipe(Effect.scoped),
  )
})
