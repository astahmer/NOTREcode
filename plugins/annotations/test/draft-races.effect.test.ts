import { assert, describe, it } from '@effect/vitest'
import { type Annotation, annotationsAdd, annotationsRemove, annotationsUpdate, annotationsWatch } from '@notrecode/annotations/contracts'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { DraftAnnotations, draftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import type { Command } from '@effect/ui'
import { Deferred, Effect, PubSub, Queue, type Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { CallDrafts } from '../src/ui/drafts-view.ts'
import { WriteDraft } from '../src/ui/layer.ts'
import { LocalDrafts } from '../src/ui/local-drafts.ts'

/**
 * Editing and deleting an annotation that is not saved yet (owner 2026-12-24: "properly handle race conditions!!!"): the
 * last thing the person did wins, and nothing deleted comes back, whichever answer arrives first.
 *
 * The server here keeps drafts by the rules `annotations.test.ts` proves on the real one, and holds each write until the
 * test lets it through: that is the only way to choose which one arrives first.
 */

interface Held {
  readonly operation: string
  readonly comment: string
  /** The write reaches the server and its answer comes back. */
  readonly pass: Effect.Effect<void>
  /** The write reaches the server and its answer is lost. */
  readonly loseAnswer: Effect.Effect<void>
  /** The write never reaches the server. */
  readonly refuse: (error?: unknown) => Effect.Effect<void>
}

const offline = { _tag: 'Disconnected', message: 'offline' }

const makeServer = Effect.gen(function* () {
  const stored = new Map<string, Annotation>()
  const gone = new Set<string>()
  const held = yield* Queue.unbounded<Held>()
  const changed = yield* PubSub.unbounded<void>()
  const calls: Array<string> = []
  const list = () => ({ threadId: 't', annotations: [...stored.values()].map((annotation, at) => ({ ...annotation, index: at + 1 })) })
  const drop = (id: string) => {
    gone.add(id)
    stored.delete(id)
  }
  const apply = (operation: string, input: Record<string, string>): Effect.Effect<unknown, unknown> =>
    Effect.suspend(() => {
      const keyed = `alice:${input['idempotencyKey'] ?? ''}`
      const id = input['id'] ?? keyed
      if (operation === annotationsAdd.id && !stored.has(id) && !gone.has(id))
        stored.set(id, {
          id,
          index: 1,
          text: input['text'] ?? '',
          comment: input['comment'] ?? '',
          path: '',
          startLine: 0,
          endLine: 0,
          side: 'new',
          revision: '',
          lineHash: '',
          messageId: 'm1',
          createdAt: 1,
        })
      const found = stored.get(id)
      const missing = Effect.fail({ _tag: 'AnnotationNotFound', message: `no draft annotation ${id} on this thread` })
      if (operation === annotationsUpdate.id) {
        if (found === undefined) return missing
        stored.set(id, { ...found, comment: input['comment'] ?? '' })
      }
      if (operation === annotationsRemove.id) {
        if (input['id'] !== undefined && found === undefined) return missing
        if (input['id'] === undefined && input['idempotencyKey'] === undefined) for (const each of stored.keys()) drop(each)
        else drop(id)
      }
      return Effect.as(PubSub.publish(changed, undefined), list())
    })
  const client = KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, value) =>
      Effect.gen(function* () {
        // SAFETY: the page's own writes, whose fields are all text but `confirm`, which this server does not read.
        const input = value as Record<string, string>
        const answer = yield* Deferred.make<unknown, unknown>()
        calls.push(operation.id)
        yield* Queue.offer(held, {
          operation: operation.id,
          comment: input['comment'] ?? '',
          pass: Effect.flatMap(Effect.exit(apply(operation.id, input)), exit => Effect.asVoid(Deferred.done(answer, exit))),
          loseAnswer: Effect.andThen(Effect.ignore(apply(operation.id, input)), Effect.asVoid(Deferred.fail(answer, offline))),
          refuse: (error = offline) => Effect.asVoid(Deferred.fail(answer, error)),
        })

        return yield* Deferred.await(answer)
        // SAFETY: the answers and refusals are the scripted server's.
      }) as Effect.Effect<never>,
    invokeById: () => Effect.die('nothing here calls by id'),
    stream: operation => {
      assert.strictEqual(operation.id, annotationsWatch.id)
      const event = () => ({ _tag: 'Drafts', annotations: list().annotations })
      // SAFETY: as `invoke`.
      const listings = Effect.map(PubSub.subscribe(changed), changes => Stream.concat(Stream.sync(event), Stream.map(Stream.fromSubscription(changes), event)))
      // SAFETY: as `invoke`.
      return Stream.unwrap(listings) as Stream.Stream<never>
    },
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

  return {
    client,
    calls,
    /** The next write the page made, held before it reached the server. */
    next: Queue.take(held).pipe(Effect.timeout('5 seconds')),
    comments: () => [...stored.values()].map(each => each.comment),
    /** Another tab, or a message that took them, removed every draft. */
    removeElsewhere: Effect.suspend(() => apply(annotationsRemove.id, {})).pipe(Effect.ignore),
    editElsewhere: (comment: string) =>
      Effect.suspend(() => {
        for (const [id, each] of stored) stored.set(id, { ...each, comment })
        return Effect.asVoid(PubSub.publish(changed, undefined))
      }),
  }
})

type Server = Effect.Success<typeof makeServer>

/** A page showing one thread, its writes made as its buttons make them. */
const openPage = (server: Server, threadId: string, drafts: DraftAnnotations = draftAnnotations) =>
  Effect.gen(function* () {
    let shown: ReadonlyArray<string> = []
    let ids: ReadonlyArray<string> = []
    const everShown = new Set<string>()
    yield* LocalDrafts.follow(server.client, threadId, drafts).pipe(
      Stream.runForEach(feed =>
        Effect.sync(() => {
          if (feed._tag !== 'Event' || feed.event._tag !== 'Drafts') return
          shown = feed.event.annotations.map(each => `${each.comment}:${each.state ?? 'saved'}`)
          ids = feed.event.annotations.map(each => each.id)
          for (const each of shown) everShown.add(each)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    // SAFETY: the command type allows reads of the page's framework; these make none.
    const fork = (command: Effect.Effect<unknown, unknown, Command.FrameworkService>) =>
      Effect.forkScoped(command as Effect.Effect<unknown>, { startImmediately: true })
    const write = yield* WriteDraft.pipe(Effect.provide(WriteDraft.layer), Effect.provideService(KernelClient, server.client))
    const call = yield* CallDrafts.pipe(Effect.provide(CallDrafts.layer), Effect.provideService(KernelClient, server.client))
    const only = () => ids[0] ?? ''

    return {
      add: (key: string, comment: string) => fork(LocalDrafts.save(server.client, { key, threadId, text: 'the retry loop', comment, messageId: 'm1' }, drafts)),
      edit: (comment: string) => Effect.suspend(() => fork(write({ threadId, write: { _tag: 'Update', id: only(), comment } }))),
      remove: Effect.suspend(() => fork(write({ threadId, write: { _tag: 'Remove', id: only() } }))),
      removeAll: Effect.suspend(() => fork(call({ threadId, action: 'clear', id: '', comment: '' }))),
      retry: Effect.suspend(() => fork(write({ threadId, write: { _tag: 'Retry', id: only() } }))),
      shows: (...wanted: ReadonlyArray<string>) => Effect.map(settle, () => assert.deepStrictEqual(shown, wanted)),
      forget: () => everShown.clear(),
      everShown: () => [...everShown],
      drafts,
    }
  })

/** Lets every fiber that can go on do so. */
const settle = TestClock.adjust('1 millis').pipe(Effect.repeat({ times: 20 }))

const race = (name: string, body: Effect.Effect<void, unknown, Scope.Scope>) => it.effect(name, () => body)

/** What a browser tab keeps through a reload, for this process. */
const tabStorage = Effect.acquireRelease(
  Effect.sync(() => {
    const items = new Map<string, string>()
    const before = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    const storage = {
      get length() {
        return items.size
      },
      key: (at: number) => [...items.keys()][at] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    }
    Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true })
    return { items, before }
  }),
  ({ before }) =>
    Effect.sync(() => {
      if (before === undefined) Reflect.deleteProperty(globalThis, 'sessionStorage')
      else Object.defineProperty(globalThis, 'sessionStorage', before)
    }),
)

describe('an annotation that is not saved yet', () => {
  race(
    'edited while it is being saved: the edit shows at once and reaches the server after the add',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'edit-saving')
      yield* page.add('edit-saving', 'first')
      const add = yield* server.next
      yield* page.shows('first:saving')
      yield* page.edit('second')
      yield* page.shows('second:saving')
      yield* add.pass
      const update = yield* server.next
      assert.strictEqual(update.comment, 'second')
      yield* page.shows('second:saving')
      yield* update.pass
      yield* page.shows('second:saved')
      assert.deepStrictEqual(server.comments(), ['second'])
      assert.notInclude(page.everShown(), 'first:saved', 'the older words are never shown as the saved ones')
    }),
  )

  race(
    'deleted while it is being saved: it leaves at once, and the add that lands later brings nothing back',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'delete-saving')
      yield* page.add('delete-saving', 'first')
      const add = yield* server.next
      yield* page.shows('first:saving')
      yield* page.remove
      yield* page.shows()
      page.forget()
      const remove = yield* server.next
      assert.strictEqual(remove.operation, annotationsRemove.id)
      yield* remove.pass
      yield* add.pass
      yield* page.shows()
      assert.deepStrictEqual(server.comments(), [])
      assert.deepStrictEqual(page.everShown(), [], 'not even for a moment')
    }),
  )

  race(
    'deleted while it is being saved, and the add lands first: its answer does not bring it back',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'delete-late')
      yield* page.add('delete-late', 'first')
      const add = yield* server.next
      yield* settle
      yield* page.remove
      yield* settle
      page.forget()
      const remove = yield* server.next
      yield* add.pass
      yield* page.shows()
      yield* remove.pass
      yield* page.shows()
      assert.deepStrictEqual(server.comments(), [])
      assert.deepStrictEqual(page.everShown(), [], 'not even for a moment')
    }),
  )

  race(
    'edited several times in a row: one write at a time, and the last words win',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'edit-many')
      yield* page.add('edit-many', 'one')
      const add = yield* server.next
      yield* page.shows('one:saving')
      yield* page.edit('two')
      yield* page.edit('three')
      yield* add.pass
      const third = yield* server.next
      assert.strictEqual(third.comment, 'three')
      yield* page.edit('four')
      yield* page.edit('five')
      yield* settle
      assert.lengthOf(server.calls, 2, 'the fifth waits for the third, so they cannot land in the wrong order')
      yield* third.pass
      const fifth = yield* server.next
      yield* fifth.pass
      yield* page.shows('five:saved')
      assert.deepStrictEqual(server.comments(), ['five'])
      assert.lengthOf(server.calls, 3)
    }),
  )

  race(
    'edited back to its first words while the edit is on its way: the first words win',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'edit-back')
      yield* page.add('edit-back', 'one')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('one:saved')
      yield* page.edit('two')
      const second = yield* server.next
      yield* page.edit('one')
      yield* second.pass
      yield* Effect.flatMap(server.next, update => update.pass)
      yield* page.shows('one:saved')
      assert.deepStrictEqual(server.comments(), ['one'])
    }),
  )

  race(
    'whose save fails after an edit keeps the edit, and Retry sends the newest words',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'fail-edit')
      yield* page.add('fail-edit', 'first')
      const add = yield* server.next
      yield* page.shows('first:saving')
      yield* page.edit('second')
      yield* add.refuse()
      yield* page.shows('second:failed')
      yield* page.retry
      const again = yield* server.next
      assert.strictEqual(again.operation, annotationsAdd.id)
      assert.strictEqual(again.comment, 'second')
      yield* again.pass
      yield* page.shows('second:saved')
      assert.deepStrictEqual(server.comments(), ['second'])
    }),
  )

  race(
    'whose add arrived but its answer was lost: an edit then changes the stored one, and makes no second',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'lost-answer')
      yield* page.add('lost-answer', 'first')
      const add = yield* server.next
      yield* page.shows('first:saving')
      yield* page.edit('second')
      yield* add.loseAnswer
      yield* page.shows('second:failed')
      yield* page.edit('third')
      yield* Effect.flatMap(server.next, again => again.pass)
      yield* Effect.flatMap(server.next, update => update.pass)
      yield* page.shows('third:saved')
      assert.deepStrictEqual(server.comments(), ['third'])
    }),
  )

  race(
    'a delete the server did not get is made again by itself, and the annotation stays gone meanwhile',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'delete-lost')
      yield* page.add('delete-lost', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('first:saved')
      page.forget()
      yield* page.remove
      yield* Effect.flatMap(server.next, remove => remove.refuse())
      yield* page.shows()
      yield* TestClock.adjust('2 seconds')
      yield* Effect.flatMap(server.next, remove => remove.pass)
      yield* page.shows()
      assert.deepStrictEqual(server.comments(), [])
    }),
  )

  race(
    'a delete this person may not make gives the annotation back',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'delete-denied')
      yield* page.add('delete-denied', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('first:saved')
      yield* page.remove
      yield* page.shows()
      yield* Effect.flatMap(server.next, remove =>
        remove.refuse(new OperationDenied({ operationId: annotationsRemove.id, reason: 'a viewer reads', by: 'members/access' })),
      )
      yield* page.shows('first:saved')
    }),
  )

  race(
    'Delete all takes the ones being saved too, at once',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'delete-all')
      yield* page.add('delete-all-1', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.add('delete-all-2', 'second')
      const add = yield* server.next
      yield* page.shows('first:saved', 'second:saving')
      yield* page.removeAll
      yield* page.shows()
      page.forget()
      yield* Effect.forEach([server.next, server.next], next => Effect.flatMap(next, remove => remove.pass))
      yield* add.pass
      yield* page.shows()
      assert.deepStrictEqual(server.comments(), [])
      assert.deepStrictEqual(page.everShown(), [])
    }),
  )
})

describe('an annotation open in two tabs', () => {
  race(
    'deleted in the other one while an edit is on its way: it stays deleted',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'tabs-delete')
      yield* page.add('tabs-delete', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('first:saved')
      yield* page.edit('second')
      const update = yield* server.next
      yield* server.removeElsewhere
      yield* update.pass
      yield* page.shows()
      assert.deepStrictEqual(server.comments(), [])
    }),
  )

  race(
    'edited in the other one after this one was saved: the later edit shows here, and is not written over',
    Effect.gen(function* () {
      const server = yield* makeServer
      const page = yield* openPage(server, 'tabs-edit')
      yield* page.add('tabs-edit', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('first:saved')
      yield* page.edit('second')
      yield* Effect.flatMap(server.next, update => update.pass)
      yield* page.shows('second:saved')
      yield* server.editElsewhere('theirs')
      yield* page.shows('theirs:saved')
      assert.lengthOf(server.calls, 2)
    }),
  )
})

describe('a page reloaded', () => {
  race(
    'while an annotation is being saved shows it again with its last words, and saves it once',
    Effect.gen(function* () {
      yield* tabStorage
      const server = yield* makeServer
      yield* Effect.scoped(
        Effect.gen(function* () {
          const page = yield* openPage(server, 'reload', new DraftAnnotations())
          yield* page.add('reload-saving', 'first')
          yield* Effect.flatMap(server.next, add => add.loseAnswer)
          yield* settle
        }),
      )
      const page = yield* openPage(server, 'reload', new DraftAnnotations())
      yield* page.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
    }),
  )

  race(
    'before the server got the annotation saves it from the new page',
    Effect.gen(function* () {
      yield* tabStorage
      const lost = yield* makeServer
      yield* Effect.scoped(
        Effect.gen(function* () {
          const page = yield* openPage(lost, 'reload-lost', new DraftAnnotations())
          yield* page.add('reload-lost', 'first')
          yield* lost.next
          yield* page.shows('first:saving')
        }),
      )
      const server = yield* makeServer
      const page = yield* openPage(server, 'reload-lost', new DraftAnnotations())
      yield* page.shows('first:saving')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* page.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
    }),
  )

  race(
    'while an annotation is being deleted finishes the delete, and does not show it',
    Effect.gen(function* () {
      yield* tabStorage
      const server = yield* makeServer
      yield* Effect.scoped(
        Effect.gen(function* () {
          const page = yield* openPage(server, 'reload-delete', new DraftAnnotations())
          yield* page.add('reload-delete', 'first')
          yield* Effect.flatMap(server.next, add => add.pass)
          yield* settle
          yield* Effect.forkScoped(Effect.ignore(LocalDrafts.remove(server.client, 'reload-delete', 'alice:reload-delete', page.drafts)), {
            startImmediately: true,
          })
          yield* server.next
        }),
      )
      const page = yield* openPage(server, 'reload-delete', new DraftAnnotations())
      yield* page.shows()
      yield* Effect.flatMap(server.next, remove => remove.pass)
      assert.deepStrictEqual(server.comments(), [])
      assert.deepStrictEqual(page.everShown(), [])
    }),
  )
})
