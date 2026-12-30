import { expect, it } from '@effect/vitest'
import { Effect, Option, Queue, Stream } from 'effect'
import { type LiveView, makeLiveViews } from '../src/live.ts'
import type { BrowserFrame, VideoCodec } from '../src/protocol.ts'

const threadId = 'thread'
const picture = (data: string, key: boolean): BrowserFrame => ({ codec: 'av1', key, data, width: 640, height: 400, colours: 'jpeg', held: false })

/** A thread's open browser, what its sidecar was told last, and viewers that say themselves how far they are. */
const opened = Effect.gen(function* () {
  const views = makeLiveViews()
  let asked = views.looking(threadId)
  const changed = Effect.sync(() => {
    asked = views.looking(threadId)
  })
  yield* views.opened(threadId, 'chromium')
  const viewer = (name: string, codecs: ReadonlyArray<VideoCodec>) =>
    Effect.gen(function* () {
      const seen = yield* Queue.unbounded<LiveView>()
      yield* views.view(threadId, { name, codecs }, changed).pipe(
        Stream.runForEach(each => Queue.offer(seen, each)),
        Effect.forkScoped,
      )
      // It is there once it was told how the browser stands.
      yield* Queue.take(seen)

      return {
        next: Effect.map(Queue.take(seen), each => (each._tag === 'Picture' ? each.data : each._tag)),
        waits: Effect.map(Queue.poll(seen), Option.isNone),
        drew: (number: number, size: number) => views.drawn(threadId, { name, number, size, sharp: false }, changed),
      }
    })

  return {
    viewer,
    asked: () => asked,
    close: views.closed(threadId),
    show: (data: string, key = false) => views.tell(threadId, { event: 'frame', frame: picture(data, key) }, changed),
  }
})

it.effect('gives the browser as much credit as the fastest viewer has room, and picks the best codec all of them show', () =>
  Effect.gen(function* () {
    const { viewer, asked, show } = yield* opened
    const fast = yield* viewer('fast', ['av1', 'vp9'])
    expect(asked()).toMatchObject({ on: true, codec: 'av1', upTo: 4, keys: 1 })
    yield* show('k', true)
    yield* fast.drew(1, 6)
    expect(asked()).toMatchObject({ upTo: 7 })
    const other = yield* viewer('other', ['vp9'])
    expect(asked()).toMatchObject({ codec: 'vp9', keys: 2 })
    yield* viewer('old', [])
    expect(asked().codec).toBe('jpeg')
    yield* fast.drew(1, 0)
    yield* other.drew(0, 0)
    expect(asked()).toMatchObject({ on: true, upTo: 5 })
  }).pipe(Effect.scoped),
)

it.effect('never shows a viewer what builds on a picture they missed: they wait for one that stands by itself, and it is asked for', () =>
  Effect.gen(function* () {
    const { viewer, asked, show } = yield* opened
    const fast = yield* viewer('fast', ['av1'])
    const slow = yield* viewer('slow', ['av1'])
    yield* slow.drew(0, 1)
    yield* show('k1', true)
    yield* show('d2')
    yield* show('d3')
    for (const data of ['k1', 'd2', 'd3']) expect(yield* fast.next).toBe(data)
    expect(yield* slow.next).toBe('k1')
    expect(asked().keys).toBe(1)
    yield* slow.drew(1, 1)
    expect(asked().keys).toBe(2)
    yield* fast.drew(3, 4)
    yield* show('d4')
    yield* show('k5', true)
    for (const data of ['d4', 'k5']) expect(yield* fast.next).toBe(data)
    expect(yield* slow.next).toBe('k5')
  }).pipe(Effect.scoped),
)

it.effect('tells a viewer that the browser closed after its last picture, never before it', () =>
  Effect.gen(function* () {
    const { viewer, show, close } = yield* opened
    const one = yield* viewer('one', ['av1'])
    yield* show('k1', true)
    yield* show('d2')
    yield* close
    for (const said of ['k1', 'd2', 'State']) expect(yield* one.next).toBe(said)
  }).pipe(Effect.scoped),
)
