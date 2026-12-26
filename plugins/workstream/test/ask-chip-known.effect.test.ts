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
import { Effect, Layer, Queue, Ref, Stream, SubscriptionRef } from 'effect'
import { WorkstreamFailure, workstreamAsksGet, workstreamAsksWatch } from '../src/contracts.ts'
import { AskChip } from '../src/ui/ask-chip.ts'

/**
 * The chip is offered every eight-letter id a message names, and most are commits, mails and changes: asking the server
 * for each was 3,922 refused reads of 4,377 in twelve hours (2026-12-25). The page knows every ask's id already.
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

/** One page's connection to a server that holds what `save` gave it; `asked` holds each id the server was asked for. */
const page = Effect.gen(function* () {
  const asked: Array<string> = []
  /** What the next reads answer instead of an ask. */
  const failing = yield* Ref.make(false)
  /** Each id the server refused. */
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
              if (ask !== undefined && !(yield* Ref.get(failing))) return ask
              yield* Queue.offer(refused, input.id)

              return yield* new WorkstreamFailure({ message: 'the work files could not be read', hint: 'retry' })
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
  /** The chip as the page draws it, in the document. */
  const showChip = (askId: string) =>
    Effect.gen(function* () {
      // Each chip is an island with its own copy of the page's client, as the shell hands them out.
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

  return { asked, failing, refused, showChip, save }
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
  subject: null,
  reason: null,
  questions: [],
  claimed: false,
  path: 'plans/work/asks.md',
  line: 8,
  canonical: null,
  answerMessage: null,
  commits: [],
  threads: [],
}

const drawn = (element: Element) => until(element, () => element.querySelector('[data-ask-chip]') !== null)

describe('the ids a message names', () => {
  it.effect('only the one that is an ask is asked for, the others stay text', () =>
    Effect.gen(function* () {
      const { asked, showChip, save } = yield* page
      yield* save(ask)
      const others = yield* Effect.forEach(['6a666b69', 'e39a1e88', '4f1dcd5c'], id =>
        Effect.tap(showChip(id), element => until(element, () => element.textContent === id)),
      )
      const element = yield* showChip(ask.id)
      yield* drawn(element)
      assert.include(element.textContent, ask.title)
      assert.deepStrictEqual(
        others.map(other => other.textContent),
        ['6a666b69', 'e39a1e88', '4f1dcd5c'],
      )
      assert.deepStrictEqual(asked, [ask.id])
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )

  it.effect('one that is no ask becomes the ask on screen the moment it is saved, and a chip drawn later finds it too', () =>
    Effect.gen(function* () {
      const { asked, showChip, save } = yield* page
      const element = yield* showChip(ask.id)
      yield* until(element, () => element.textContent === ask.id)
      yield* save(ask)
      yield* drawn(element)
      assert.include(element.textContent, ask.title)
      yield* drawn(yield* showChip(ask.id))
      assert.deepStrictEqual(asked, [ask.id, ask.id])
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )

  it.effect('an ask whose read failed is read again when the asks change', () =>
    Effect.gen(function* () {
      const { failing, refused, showChip, save } = yield* page
      yield* Ref.set(failing, true)
      yield* save(ask)
      const element = yield* showChip(ask.id)
      assert.strictEqual(yield* Queue.take(refused), ask.id)
      assert.strictEqual(element.textContent, ask.id)
      yield* Ref.set(failing, false)
      yield* save({ ...ask, id: 'zzzz4000' })
      yield* drawn(element)
      assert.include(element.textContent, ask.title)
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )
})
