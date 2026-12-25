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

/**
 * A browser on one device: its tabs share `localStorage`, one channel and Node's real lock manager, and each has its own
 * `sessionStorage`. On a plain http address (`secure: false`) it has no locks.
 */
const makeBrowser = Effect.fn(function* ({ secure }: { readonly secure: boolean }) {
  const names = ['localStorage', 'sessionStorage', 'navigator', 'addEventListener', 'removeEventListener', 'BroadcastChannel'] as const
  const before = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const real = globalThis.navigator.locks
  /** The open tabs: a closed one hears nothing. */
  const windows = new Set<EventTarget>()
  const channels = new Map<EventTarget, EventTarget>()
  const makeStorage = (written: (key: string, newValue: string | null) => void) => {
    const items = new Map<string, string>()
    return {
      items,
      get length() {
        return items.size
      },
      key: (at: number) => [...items.keys()][at] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value)
        written(key, value)
      },
      removeItem: (key: string) => {
        items.delete(key)
        written(key, null)
      },
    }
  }
  // A page's own event does nothing in it, so every tab here may hear every write.
  const device = makeStorage((key, newValue) => {
    for (const window of windows) window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
  })
  const closers = new Set<() => void>()
  const set = (name: (typeof names)[number], value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const close of closers) close()
      for (const [name, descriptor] of before)
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
        else Object.defineProperty(globalThis, name, descriptor)
    }),
  )
  /** Opens a page in a tab, on a thread: `session` is what the tab kept from the page it showed before. */
  const open = (server: Server, threadId: string, session = makeStorage(() => undefined)) =>
    Effect.gen(function* () {
      const { promise: closed, resolve } = Promise.withResolvers<void>()
      const window = new EventTarget()
      const channel = Object.assign(new EventTarget(), {
        postMessage: (data: { readonly page: string; readonly says: string }) => {
          for (const [other, heard] of channels) if (other !== window) heard.dispatchEvent(new MessageEvent('message', { data }))
        },
      })
      windows.add(window)
      channels.set(window, channel)
      let isClosed = false
      const crash = () => {
        isClosed = true
        windows.delete(window)
        channels.delete(window)
        resolve()
      }
      const close = () => {
        if (!isClosed) window.dispatchEvent(new Event('pagehide'))
        crash()
      }
      closers.add(close)
      const request = (name: string, options: LockOptions, granted: (lock: Lock | null) => Promise<void> | undefined) =>
        real.request(name, options, lock => (isClosed ? undefined : Promise.race([granted(lock), closed])))
      set('localStorage', device)
      set('sessionStorage', session)
      set('navigator', secure ? { locks: { request } } : {})
      set('BroadcastChannel', function () {
        return channel
      })
      set('addEventListener', window.addEventListener.bind(window))
      set('removeEventListener', window.removeEventListener.bind(window))
      const page = yield* openPage(server, threadId, new DraftAnnotations())

      // The buttons' commands write to the page this process stands for; a tab here has its own drafts.
      const own = (write: Effect.Effect<unknown, unknown>) => Effect.forkScoped(Effect.ignore(write), { startImmediately: true })
      const edit = (key: string, comment: string) => own(LocalDrafts.edit(server.client, threadId, key, comment, page.drafts))
      const remove = (key: string) => own(LocalDrafts.remove(server.client, threadId, key, page.drafts))

      const retry = (key: string) => own(LocalDrafts.retry(server.client, key, page.drafts))

      return {
        add: page.add,
        shows: page.shows,
        everShown: page.everShown,
        drafts: page.drafts,
        edit,
        remove,
        retry,
        /** The person closes or reloads the tab. */
        close: Effect.sync(close),
        /** The tab ends without a word. */
        crash: Effect.sync(crash),
        session,
      }
    })

  return { open, kept: () => device.items.size }
})

/** Lets the lock manager answer, which it does outside the test's clock, then every fiber that can go on. */
const locksSettle = Effect.andThen(
  Effect.promise(() => new Promise<void>(done => setImmediate(done))),
  settle,
).pipe(Effect.repeat({ times: 5 }))
/** Longer than a page being reloaded has to take its drafts back. */
const tabGone = Effect.andThen(locksSettle, Effect.andThen(TestClock.adjust('3 seconds'), locksSettle))

describe('a tab closed before its annotation was saved', () => {
  race(
    'leaves it to the next tab, which shows it with its last words, saves it once and keeps nothing after',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: true })
      const lost = yield* makeServer
      const tab = yield* browser.open(lost, 'closed')
      yield* tab.add('closed', 'first')
      yield* lost.next
      yield* tab.edit('closed', 'second')
      yield* tab.close
      yield* locksSettle
      const server = yield* makeServer
      const next = yield* browser.open(server, 'closed')
      yield* tabGone
      yield* next.shows('second:saving')
      const add = yield* server.next
      assert.strictEqual(add.comment, 'second')
      yield* add.pass
      yield* next.shows('second:saved')
      assert.deepStrictEqual(server.comments(), ['second'])
      assert.strictEqual(browser.kept(), 0, 'what is kept goes once the server has it')
    }),
  )

  race(
    'finishes in a tab that was open all along on another thread, which sent nothing while the first one lived',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: true })
      const server = yield* makeServer
      const first = yield* browser.open(server, 'open-one')
      const second = yield* browser.open(server, 'open-other')
      yield* first.add('open-one', 'first')
      yield* server.next
      yield* tabGone
      yield* tabGone
      assert.lengthOf(server.calls, 1, 'an open tab leaves the drafts of another open one alone')
      yield* first.close
      yield* tabGone
      assert.lengthOf(server.calls, 2)
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* second.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
      yield* locksSettle
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'is taken over by one of two open tabs, never by both, and by the other when that one closes too',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: true })
      const server = yield* makeServer
      const first = yield* browser.open(server, 'three')
      const others = [yield* browser.open(server, 'three'), yield* browser.open(server, 'three')]
      yield* first.add('three', 'first')
      yield* server.next
      yield* first.close
      yield* tabGone
      yield* tabGone
      assert.lengthOf(server.calls, 2, 'one add from the closed tab, one from the tab that took over')
      yield* server.next
      const states = others.map(tab => tab.drafts.find('three')?.state)
      assert.sameMembers(states, ['saving', undefined])
      yield* others[states.indexOf('saving')]?.close ?? Effect.die('no tab took it over')
      yield* tabGone
      yield* tabGone
      assert.lengthOf(server.calls, 3)
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* locksSettle
      assert.deepStrictEqual(server.comments(), ['first'])
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'when it is only reloaded takes its own back, ahead of the other open tab',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: true })
      const server = yield* makeServer
      const tab = yield* browser.open(server, 'reloaded')
      const other = yield* browser.open(server, 'reloaded')
      yield* tab.add('reloaded', 'first')
      yield* server.next
      yield* locksSettle
      yield* tab.close
      yield* locksSettle
      const again = yield* browser.open(server, 'reloaded', tab.session)
      yield* locksSettle
      yield* again.shows('first:saving')
      yield* tabGone
      yield* other.shows()
      assert.lengthOf(server.calls, 2)
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* locksSettle
      yield* again.shows('first:saved')
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'or its delete was: the next tab finishes the delete and never shows it',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: true })
      const server = yield* makeServer
      const tab = yield* browser.open(server, 'closed-delete')
      yield* tab.add('closed-delete', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* tab.shows('first:saved')
      yield* tab.remove('closed-delete')
      yield* server.next
      yield* tab.close
      yield* locksSettle
      const next = yield* browser.open(server, 'elsewhere')
      yield* tabGone
      yield* Effect.flatMap(server.next, remove => remove.pass)
      yield* next.shows()
      assert.deepStrictEqual(server.comments(), [])
      yield* locksSettle
      assert.strictEqual(browser.kept(), 0)
    }),
  )
})

describe.each([
  { address: 'https', secure: true },
  { address: 'plain http', secure: false },
])('a page reloaded over $address', ({ secure }) => {
  race(
    'while an annotation is being saved shows it again with its last words, and saves it once',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure })
      const server = yield* makeServer
      const page = yield* browser.open(server, 'reload')
      yield* page.add('reload-saving', 'first')
      yield* Effect.flatMap(server.next, add => add.loseAnswer)
      yield* locksSettle
      yield* page.close
      const again = yield* browser.open(server, 'reload', page.session)
      yield* locksSettle
      yield* again.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
    }),
  )

  race(
    'before the server got the annotation saves it from the new page',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure })
      const lost = yield* makeServer
      const page = yield* browser.open(lost, 'reload-lost')
      yield* page.add('reload-lost', 'first')
      yield* lost.next
      yield* page.shows('first:saving')
      yield* page.close
      const server = yield* makeServer
      const again = yield* browser.open(server, 'reload-lost', page.session)
      yield* locksSettle
      yield* again.shows('first:saving')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* again.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'while an annotation is being deleted finishes the delete, and does not show it',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure })
      const server = yield* makeServer
      const page = yield* browser.open(server, 'reload-delete')
      yield* page.add('reload-delete', 'first')
      yield* Effect.flatMap(server.next, add => add.pass)
      yield* locksSettle
      yield* page.remove('reload-delete')
      yield* server.next
      yield* page.close
      const again = yield* browser.open(server, 'reload-delete', page.session)
      yield* locksSettle
      yield* Effect.flatMap(server.next, remove => remove.pass)
      yield* again.shows()
      assert.deepStrictEqual(server.comments(), [])
      assert.strictEqual(browser.kept(), 0)
    }),
  )
})

describe('a tab closed on a plain http address, before its annotation was saved', () => {
  race(
    'leaves it to the next tab as not saved, which sends it only after Retry',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: false })
      const lost = yield* makeServer
      const tab = yield* browser.open(lost, 'plain')
      yield* tab.add('plain', 'first')
      yield* lost.next
      yield* tab.edit('plain', 'second')
      yield* tab.crash
      const server = yield* makeServer
      const next = yield* browser.open(server, 'plain')
      yield* tabGone
      yield* next.shows('second:failed')
      assert.lengthOf(server.calls, 0, 'nothing leaves without the person')
      assert.strictEqual(browser.kept(), 1, 'closed again without a press, it is still there')
      yield* next.retry('plain')
      const add = yield* server.next
      assert.strictEqual(add.comment, 'second')
      yield* add.pass
      yield* next.shows('second:saved')
      assert.deepStrictEqual(server.comments(), ['second'])
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'offers it in every open tab, and a Retry in one takes it from the others',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: false })
      const server = yield* makeServer
      const first = yield* browser.open(server, 'plain-three')
      const second = yield* browser.open(server, 'plain-three')
      const third = yield* browser.open(server, 'plain-three')
      yield* first.add('plain-three', 'first')
      yield* server.next
      const late = yield* browser.open(server, 'plain-three')
      yield* tabGone
      yield* late.shows()
      yield* first.close
      yield* tabGone
      for (const tab of [second, third, late]) yield* tab.shows('first:failed')
      assert.lengthOf(server.calls, 1, 'nothing leaves without the person')
      yield* second.retry('plain-three')
      yield* second.shows('first:saving')
      yield* third.shows()
      yield* late.shows()
      yield* Effect.flatMap(server.next, add => add.pass)
      for (const tab of [second, third, late]) yield* tab.shows('first:saved')
      assert.lengthOf(server.calls, 2)
      assert.deepStrictEqual(server.comments(), ['first'])
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'and pressed in two tabs at once is stored once',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: false })
      const server = yield* makeServer
      const first = yield* browser.open(server, 'plain-both')
      const second = yield* browser.open(server, 'plain-both')
      const third = yield* browser.open(server, 'plain-both')
      yield* first.add('plain-both', 'first')
      const lost = yield* server.next
      yield* first.close
      yield* tabGone
      yield* Effect.all([second.retry('plain-both'), third.retry('plain-both')])
      yield* settle
      for (let sent = server.calls.length; sent > 1; sent--) yield* Effect.flatMap(server.next, add => add.pass)
      // The closed tab's own request arrives last of all.
      yield* lost.pass
      for (const tab of [second, third]) yield* tab.shows('first:saved')
      assert.deepStrictEqual(server.comments(), ['first'])
      assert.strictEqual(browser.kept(), 0)
    }),
  )

  race(
    'with a delete on its way: the next tab finishes the delete and never shows it',
    Effect.gen(function* () {
      const browser = yield* makeBrowser({ secure: false })
      const server = yield* makeServer
      const tab = yield* browser.open(server, 'plain-delete')
      yield* tab.add('plain-delete', 'first')
      yield* server.next
      yield* tab.remove('plain-delete')
      yield* server.next
      yield* tab.close
      const next = yield* browser.open(server, 'plain-delete')
      yield* tabGone
      yield* Effect.flatMap(server.next, remove => remove.pass)
      yield* next.shows()
      assert.deepStrictEqual(next.everShown(), [])
      assert.strictEqual(browser.kept(), 0)
    }),
  )
})
