import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import { annotationsAdd, annotationsWatch, type Annotation } from '@notrecode/annotations/contracts'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { DraftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import { Effect, Fiber, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { CallDrafts, DraftsMessage } from '../src/ui/drafts-view.ts'
import { LayerMessage, WriteDraft } from '../src/ui/layer.ts'
import { type DraftsFeed, LocalDrafts } from '../src/ui/local-drafts.ts'

/**
 * The list the timeline layer, the composer's chip and the panel share: the server's drafts, plus the ones this page
 * wrote and the server has not listed, minus the ones a message is taking.
 */

const annotation = (key: string, index: number): Annotation => ({
  id: `alice:${key}`,
  index,
  text: `passage ${key}`,
  comment: '',
  path: '',
  startLine: 0,
  endLine: 0,
  side: 'new',
  revision: '',
  lineHash: '',
  messageId: 'm1',
  createdAt: index,
})

const drafts = (...annotations: ReadonlyArray<Annotation>) => ({ _tag: 'Drafts' as const, annotations })

/** A server that answers `annotations.watch` with each of `watches` in turn (the last one again after that) and `annotations.add` with `adds`. */
const server = (input: {
  readonly watches: ReadonlyArray<Stream.Stream<unknown, unknown>>
  readonly adds?: ReadonlyArray<Effect.Effect<unknown, unknown>>
}) => {
  const added: Array<unknown> = []
  let watch = 0
  const client = KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, value) =>
      Effect.suspend(() => {
        assert.strictEqual(operation.id, annotationsAdd.id)
        added.push(value)
        // SAFETY: a scripted failure stands for whatever the server refused with.
        return (input.adds?.[added.length - 1] ?? Effect.die('no answer scripted')).pipe(
          Effect.flatMap(answer => Effect.orDie(Schema.decodeUnknownEffect(operation.output)(answer))),
        ) as Effect.Effect<never>
      }),
    invokeById: () => Effect.die('nothing here calls by id'),
    stream: operation => {
      assert.strictEqual(operation.id, annotationsWatch.id)
      const next = input.watches[Math.min(watch, input.watches.length - 1)] ?? Stream.empty
      watch += 1
      // SAFETY: as `invoke`: the elements are decoded, the failure is the scripted one.
      return next.pipe(Stream.mapEffect(event => Effect.orDie(Schema.decodeUnknownEffect(operation.output)(event)))) as Stream.Stream<never>
    },
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  return { client, added, watched: () => watch }
}

const open = (...events: ReadonlyArray<unknown>) => Stream.concat(Stream.fromIterable(events), Stream.never)

const read = (feed: DraftsFeed) => {
  if (feed._tag === 'Unread') return feed.refused ? 'refused' : 'unread'
  if (feed.event._tag === 'Reveal') return 'reveal'
  return feed.event.annotations.map(each => `${each.text}:${each.state ?? 'kept'}`).join(', ')
}

const following = (client: KernelClient['Service'], page: DraftAnnotations) =>
  Effect.gen(function* () {
    const seen = yield* Queue.unbounded<string>()
    yield* LocalDrafts.follow(client, 't1', page).pipe(
      Stream.runForEach(feed => Queue.offer(seen, read(feed))),
      Effect.forkScoped({ startImmediately: true }),
    )
    /** Reads the feed until it says `wanted`, whatever it repeated before. */
    const until = (wanted: string): Effect.Effect<string> =>
      Effect.flatMap(Queue.take(seen), found => (found === wanted ? Effect.succeed(found) : until(wanted)))

    return { until }
  })

describe('the drafts a view follows', () => {
  it.effect('shows a draft from the press with a server that never answers, then without the ones a message takes', () =>
    Effect.gen(function* () {
      const page = new DraftAnnotations()
      const { client } = server({ watches: [Stream.never], adds: [Effect.never] })
      const { until } = yield* following(client, page)
      yield* Effect.forkScoped(LocalDrafts.save(client, { key: 'key-1', threadId: 't1', text: 'passage key-1', comment: '', messageId: 'm1' }, page), {
        startImmediately: true,
      })
      yield* until('passage key-1:saving')
      yield* Effect.forkScoped(page.carry({ ids: ['local:key-1'], send: () => Effect.never, carried: () => true }), { startImmediately: true })
      assert.isTrue(DraftAnnotations.isTaken(page.current(), 'key-1'))
    }),
  )

  it.effect('drops the listed drafts a message takes at the press, and shows them again when it fails', () =>
    Effect.gen(function* () {
      const page = new DraftAnnotations()
      const { client } = server({ watches: [open(drafts(annotation('a', 1), annotation('b', 2)))] })
      const { until } = yield* following(client, page)
      yield* until('passage a:kept, passage b:kept')
      const sending = yield* Effect.forkScoped(page.carry({ ids: ['alice:a', 'alice:b'], send: () => Effect.never, carried: () => true }), {
        startImmediately: true,
      })
      yield* until('')
      yield* Fiber.interrupt(sending)
      yield* until('passage a:kept, passage b:kept')
    }),
  )

  it.effect('asks again after a read that failed, and stays closed for a person who may not keep drafts', () =>
    Effect.gen(function* () {
      const failing = server({ watches: [Stream.fail({ _tag: 'Disconnected', message: 'offline' }), open(drafts(annotation('a', 1)))] })
      const { until } = yield* following(failing.client, new DraftAnnotations())
      yield* until('unread')
      yield* TestClock.adjust('1 second')
      yield* until('passage a:kept')

      const denied = new OperationDenied({ operationId: annotationsWatch.id, reason: 'a viewer reads', by: 'members/access' })
      const refusing = server({ watches: [Stream.fail(denied)] })
      const viewer = yield* following(refusing.client, new DraftAnnotations())
      yield* viewer.until('refused')
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(refusing.watched(), 1)
    }),
  )

  it.effect('a retry sends the first key again, so a save whose answer was lost makes one annotation', () =>
    Effect.gen(function* () {
      const page = new DraftAnnotations()
      const { client, added } = server({
        watches: [Stream.never],
        adds: [Effect.fail({ _tag: 'Disconnected', message: 'offline' }), Effect.succeed({ threadId: 't1', annotations: [annotation('key-1', 1)] })],
      })
      yield* LocalDrafts.save(client, { key: 'key-1', threadId: 't1', text: 'passage key-1', comment: '', messageId: 'm1' }, page)
      assert.strictEqual(page.current().local[0]?.state, 'failed')
      yield* LocalDrafts.retry(client, 'local:key-1', page)
      assert.lengthOf(added, 2)
      assert.deepStrictEqual(added[0], added[1])
      assert.deepInclude(added[1], { idempotencyKey: 'key-1' })
      assert.lengthOf(page.current().local, 1)
      assert.strictEqual(page.current().local[0]?.state, 'saved')
    }),
  )

  it.effect('deletes one that never reached the server without asking the server', () =>
    Effect.gen(function* () {
      const page = new DraftAnnotations()
      const { client, added } = server({ watches: [Stream.never], adds: [Effect.fail({ _tag: 'Disconnected', message: 'offline' })] })
      yield* LocalDrafts.save(client, { key: 'key-1', threadId: 't1', text: 'passage key-1', comment: '', messageId: 'm1' }, page)
      yield* LocalDrafts.remove(client, 't1', 'local:key-1', page)
      assert.lengthOf(page.current().local, 0)
      assert.lengthOf(added, 1)
    }),
  )

  it.effect('a refused edit says what happened and one next step, from the list and from the page', () =>
    Effect.gen(function* () {
      const client = KernelClient.of({
        ...server({ watches: [] }).client,
        // SAFETY: a scripted failure stands for what the server refused with.
        invoke: () => Effect.fail({ _tag: 'AnnotationNotFound', message: 'no draft annotation a1b2 on this thread' }) as unknown as Effect.Effect<never>,
      })
      const said = 'This annotation was sent or deleted already — reload the page to see the ones left'
      const call = yield* CallDrafts.pipe(Effect.provide(CallDrafts.layer), Effect.provideService(KernelClient, client))
      const write = yield* WriteDraft.pipe(Effect.provide(WriteDraft.layer), Effect.provideService(KernelClient, client))
      // SAFETY: the command type allows reads of the page's framework; a draft's update makes none.
      const alone = <A>(answer: Effect.Effect<A, never, Command.FrameworkService>) => answer as Effect.Effect<A>
      const fromList = alone(call({ threadId: 't1', action: 'update', id: 'a1b2', comment: 'x' }))
      const fromPage = alone(write({ threadId: 't1', write: { _tag: 'Update', id: 'a1b2', comment: 'x' } }))
      assert.deepStrictEqual(yield* fromList, DraftsMessage.Failed({ message: said }))
      assert.deepStrictEqual(yield* fromPage, LayerMessage.Failed({ message: said }))
    }),
  )
})
