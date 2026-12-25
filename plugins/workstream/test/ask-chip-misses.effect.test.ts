// @vitest-environment happy-dom
import { Component, Query, Renderer } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { IslandParams } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Queue, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { WorkstreamFailure, workstreamAsksGet, workstreamAsksWatch } from '../src/contracts.ts'
import { AskChip, Resolve } from '../src/ui/ask-chip.ts'

/**
 * A chip is drawn again whenever its message comes back on screen, and each time it asked the server for its ask. An
 * answer that says "no such ask" was never kept: 249 of 260 lookups in an hour, each reading every work file (2026-12-24).
 */
const alice = human('alice')

type AskView = typeof workstreamAsksGet.output.Type

/** What a command may read from the page's framework; a lookup uses none of it. */
const nowhere = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }
const framework = Layer.mergeAll(
  Query.layer(),
  Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
  Layer.succeed(Html.Host, {
    focus: () => undefined,
    blur: () => undefined,
    scrollIntoView: () => undefined,
    measure: () => nowhere,
    select: () => undefined,
    requestSubmit: () => false,
    showPicker: () => false,
  }),
)

/** One page's connection to a server where no id is an ask until `save`; `asked` holds each id the server was asked for. */
const page = (failure: WorkstreamFailure) =>
  Effect.gen(function* () {
    const asked: Array<string> = []
    /** Each id the server had no ask for, as it says so. */
    const refused = yield* Queue.unbounded<string>()
    const saved = yield* SubscriptionRef.make<ReadonlyMap<string, AskView>>(new Map())
    const kernel = yield* makeKernel([
      definePlugin({
        id: 'asks',
        version: '1.0.0',
        operations: [workstreamAsksGet, workstreamAsksWatch],
        setup: Effect.succeed([
          contribute(workstreamAsksGet).impl({
            name: 'none',
            run: input =>
              Effect.gen(function* () {
                asked.push(input.id)
                const ask = (yield* SubscriptionRef.get(saved)).get(input.id)

                if (ask !== undefined) return ask
                yield* Queue.offer(refused, input.id)

                return yield* failure
              }),
          }),
          contribute(workstreamAsksWatch).impl({
            name: 'none',
            run: () => SubscriptionRef.changes(saved).pipe(Stream.map(asks => ({ ids: [...asks.keys()] }))),
          }),
        ]),
      }),
    ])
    const client = KernelClient.of({
      participant: alice.participant,
      invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
      invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
      stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
      generations: Stream.empty,
      status: Stream.empty,
      nextAttempt: Stream.empty,
      retryNow: Effect.void,
      protocol: Effect.succeed(2),
      backlog: Effect.succeed({ streams: 0, queued: 0 }),
    })
    // Each chip is an island with its own copy of the page's client, as the shell hands them out.
    const drawChip = (askId: string) =>
      Resolve.use(resolve => resolve({ askId })).pipe(
        Effect.provide(Resolve.layer, { local: true }),
        Effect.provideService(KernelClient, Connection.derived({ base: client, derived: { ...client } })),
      )

    /** The chip as the page draws it, in the document. */
    const showChip = (askId: string) =>
      Effect.gen(function* () {
        const element = document.createElement('div')
        document.body.append(element)
        yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
        const island = Component.provide([
          Layer.succeed(KernelClient, Connection.derived({ base: client, derived: { ...client } })),
          Layer.succeed(IslandParams, { value: askId }),
        ])(AskChip)
        yield* BrowserHost.mountEffect(island, {}, element, { head: false })

        return element
      })
    const save = (ask: AskView) => SubscriptionRef.update(saved, asks => new Map(asks).set(ask.id, ask))

    return { asked, refused, drawChip, showChip, save }
  })

/** Resolves once `holds` is true of the element: the chip's reads answer on their own fiber. */
const until = (element: Element, holds: () => boolean) =>
  Effect.callback<void>(resume => {
    if (holds()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!holds()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const ask: AskView = {
  id: 'zzzz3000',
  text: 'Make the terminal start faster',
  title: 'Make the terminal start faster',
  state: 'open',
  seen: null,
  answer: null,
  revs: [],
  owner: null,
  dupe: null,
  reason: null,
  questions: [],
  claimed: false,
  path: 'plans/work/asks.md',
  line: 8,
  canonical: null,
  answerMessage: null,
  commits: [],
  threads: [],
  writtenIn: [],
}

describe('an id no ask answers, drawn again on one page', () => {
  it.effect('becomes the ask on screen the moment the ask is saved, with no wait and no reload', () =>
    Effect.gen(function* () {
      const { refused, drawChip, showChip, save } = yield* page(new WorkstreamFailure({ message: 'no ask', hint: 'capture it', reason: 'no-ask' }))
      const element = yield* showChip(ask.id)
      assert.strictEqual(yield* Queue.take(refused), ask.id)
      assert.strictEqual(element.textContent, ask.id)

      yield* save(ask)
      yield* until(element, () => element.querySelector('[data-ask-chip]') !== null)
      assert.include(element.textContent, ask.title)
      assert.strictEqual((yield* drawChip(ask.id))._tag, 'Resolved', 'a chip drawn later finds it too')
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )

  it.effect('is asked for once, and again after ten minutes: the ask may have been written since', () =>
    Effect.gen(function* () {
      const { asked, drawChip } = yield* page(new WorkstreamFailure({ message: 'no ask', hint: 'capture it', reason: 'no-ask' }))
      for (const askId of ['zzzz1000', 'zzzz1000', 'zzzz2000', 'zzzz1000']) assert.strictEqual((yield* drawChip(askId))._tag, 'Missing')
      assert.deepStrictEqual(asked, ['zzzz1000', 'zzzz2000'])

      yield* TestClock.adjust('10 minutes')
      yield* drawChip('zzzz1000')
      assert.deepStrictEqual(asked, ['zzzz1000', 'zzzz2000', 'zzzz1000'])
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )

  it.effect('is asked for again when the read itself failed: nobody said there is no such ask', () =>
    Effect.gen(function* () {
      const { asked, drawChip } = yield* page(new WorkstreamFailure({ message: 'the work files could not be read', hint: 'retry' }))
      yield* drawChip('zzzz1000')
      yield* drawChip('zzzz1000')
      assert.deepStrictEqual(asked, ['zzzz1000', 'zzzz1000'])
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )
})
