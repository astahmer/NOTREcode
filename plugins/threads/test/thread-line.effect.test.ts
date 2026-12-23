// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Component, Subscription } from '@effect/ui'
import { describe, it } from '@effect/vitest'
import type { ThreadBandView } from '@notrecode/runtime-contracts/thread-bands'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Stream } from 'effect'
import { ThreadLine, ThreadLineEvents, ThreadLineMessage } from '../src/ui/thread-line.ts'

/**
 * The one line the bands above the composer fold into (owner 2026-12-22, plans/work/web-thread-ux.md RM-2, RM-3): the
 * facts at the left, the counts of what is quiet at the right, and a press that shows the bands again.
 */

const none: KernelClient['Service'] = {
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
}
const Line = ThreadLine.pipe(Component.provide(Layer.succeed(KernelClient, KernelClient.of(none))))

const line = Locator.attr('data-part', 'thread-line')
const wide = Locator.attr('data-facts', '2')
const narrow = Locator.attr('data-facts', '1')
const band = (id: string, state: ThreadBandView['state'], text: string): ThreadBandView => ({ id, title: id, state, text })

const views = [
  band('goals.goal', 'quiet', '1 goal paused'),
  band('triggers.automations', 'quiet', '2 automations'),
  band('processes.processes', 'live', '1 process running'),
  band('checks.checks', 'needs', 'Checks failed'),
  band('agent-loop.queue', 'quiet', '3 queued'),
]

/** Each case is its own thread: the page remembers a thread's last answer. */
const scene = (threadId: string, open = false) => HtmlScene.make(Line, { threadId, version: '0', open, id: 'line', controls: 'status' })

const answered = (threadId: string, said: ReadonlyArray<ThreadBandView>, open = false) =>
  Effect.gen(function* () {
    const s = yield* scene(threadId, open)

    s.subscription(Subscription.keyOf('read', [threadId, '0', 0] as const), ThreadLineMessage.Read({ threadId, views: said }))
    return s
  })

describe("the thread's one line", () => {
  it.effect('draws nothing while no band has something to say', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-none', [])

      s.expect(line).toBeAbsent()
    }),
  )

  it.effect('says two facts, one where it is narrow, and counts what is quiet with the queue kept longest', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-facts', views)

      s.expect(line).toHaveAttribute('aria-expanded', 'false')
      s.expect(line).toHaveAttribute('aria-controls', 'status')
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, 1 process running, 1 goal paused, 2 automations, 3 queued')
      s.expect(wide).toHaveText('Checks failed1 process running')
      s.expect(narrow).toHaveText('Checks failed1 more')
      // First in the DOM is last on the line and the last to go when it is too narrow (RM-3).
      s.expect(Locator.attr('data-part', 'line-counts')).toHaveText('3 queued2 automations1 goal paused')
    }),
  )

  it.effect('a press asks for the bands; Escape folds them only while they show', () =>
    Effect.gen(function* () {
      const folded = yield* answered('t-press', views)

      folded.click(line).emitted(ThreadLineEvents.Pressed())
      const open = yield* answered('t-press', views, true)

      open.expect(line).toHaveAttribute('aria-expanded', 'true')
      open.keydown(line, 'Escape').emitted(ThreadLineEvents.Left())
    }),
  )

  it.effect('stays while its bands show though nothing is left to say, so they can be folded', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-open', [], true)

      s.expect(line).toExist()
    }),
  )

  it.effect('draws what it last said at once when its thread is opened again', () =>
    Effect.gen(function* () {
      yield* answered('t-again', views)
      const s = yield* scene('t-again')

      s.expect(line).toExist()
    }),
  )
})
