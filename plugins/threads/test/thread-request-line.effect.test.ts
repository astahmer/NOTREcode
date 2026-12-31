// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { ThreadViewMessage, ThreadViewModel, ThreadViewPart } from '../src/ui/thread-view-part.ts'

// Keep the turn live while the panel already has a request. No dock notification or parked tool can hide Working for us.
const timeline = (asks: boolean) =>
  Html.component({ name: 'RequestLine', model: ThreadViewModel, message: ThreadViewMessage }).make({
    init: $ =>
      $.set({
        ...ThreadViewPart.init().model,
        threadId: 'request-line',
        runId: 'run-1',
        busy: true,
        live: { runId: 'run-1', step: 1, text: '', reasoning: 'Reading the tests', calls: [] },
      }),
    update: ($, message) => $.set(ThreadViewPart.update($.model, message).model),
    view: (h, model) => {
      const line = { asks, open: false, version: '0', id: 'line', controls: 'status', onTold: () => ThreadViewMessage.FindClosed() }
      return h.div.children(
        ThreadViewPart.view(h, model, { part: 'timeline', panel: asks ? 'with-request' : 'without-request', line, wrap: message => message }),
      )
    },
  })

// The request arrives before any band or card read answers.
const pending = KernelClient.of({
  participant: { id: 'local', kind: 'human' },
  invoke: () => Effect.never,
  invokeById: () => Effect.never,
  stream: () => Stream.empty,
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

// A Scene stops at the Timeline child. Play mounts its ThreadLine too.
const mounted = (asks: boolean) => HtmlPlay.make(timeline(asks), {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, pending))

it.effect('the folded timeline hides Working when the panel shows a request on the message box', () =>
  Effect.gen(function* () {
    const row = Locator.attr('data-part', 'working')
    const working = Locator.attr('data-part', 'line-working')
    const running = yield* mounted(false)
    yield* running.expect(row).toExist()
    yield* running.expect(working).toExist()
    const asking = yield* mounted(true)
    yield* asking.expect(Locator.attr('data-timeline-island', '')).toExist()
    yield* asking.expect(row).toExist()
    yield* asking.expect(working).toBeAbsent()
  }),
)
