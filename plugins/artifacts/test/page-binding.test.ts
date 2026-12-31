import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { SharedPanelRefused, sharedPanelsSet, sharedPanelsWatch } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsKinds } from '@notrecode/runtime-contracts/shared-panels'
import { sharedPanelsPlugin } from '@notrecode/shared-panels'
import { sharedPanelsGet } from '@notrecode/shared-panels/contracts'
import { migrate } from '@notrecode/storage'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, type Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { catalogMigrations } from '../src/catalog.ts'
import { artifactsGet, artifactsPut } from '../src/contracts.ts'
import { makeArtifactPages } from '../src/pages.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

const pageHtml = (name: string, options: { readonly continues?: boolean; readonly body?: string } = {}) =>
  `<!doctype html><html><head><meta name="notre-page" content="${name}"${options.continues === true ? ' data-continues' : ''}></head><body>${options.body ?? 'checklist'}</body></html>`

const newThread = (kernel: KernelShape, title = 'Trip') =>
  kernel.invoke(threadsCreate, { title }).pipe(
    withInvocation(alice),
    Effect.map(thread => thread.id),
  )

const withPages = Effect.gen(function* () {
  const dir = yield* scratch
  const kernel = yield* artifactsKernel({ scratch: dir, providers: [sharedPanelsPlugin()] })

  return { dir, kernel, thread: yield* newThread(kernel) }
})

const put = (kernel: KernelShape, input: typeof artifactsPut.input.Type, as = alice) => kernel.invoke(artifactsPut, input).pipe(withInvocation(as))

/** What an open page is told first: its name, why it is closed, and its values. */
const follow = (kernel: KernelShape, thread: string, artifact: string) =>
  kernel.stream(sharedPanelsWatch, { thread, kind: 'page', id: artifact }).pipe(
    Stream.provideService(CurrentInvocation, alice),
    Stream.runHead,
    Effect.map(first => {
      const element = Option.getOrThrow(first)
      return {
        page: element.panel,
        closed: element.closed,
        values: Object.fromEntries(element.entries.map(entry => [entry.key, entry.value])),
      }
    }),
  )

const valuesIn = (kernel: KernelShape, thread: string) =>
  kernel.invoke(sharedPanelsGet, { thread, kind: 'page' }).pipe(
    withInvocation(alice),
    Effect.map(listed => Object.fromEntries(listed.panels.map(each => [each.panel, each.values]))),
  )

interface Value {
  readonly thread: string
  readonly artifact: string
  readonly key: string
  readonly value: Schema.Json
  readonly count?: number
}

const setValue = (kernel: KernelShape, input: Value) =>
  kernel
    .invoke(sharedPanelsSet, {
      thread: input.thread,
      kind: 'page',
      id: input.artifact,
      changes: [{ key: input.key, value: input.value }],
      write: { client: 'laptop', count: input.count ?? 1 },
    })
    .pipe(withInvocation(alice))

const older = 'A newer version of this page is below'

const refusedAsOlder = (kernel: KernelShape, input: Value) =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(setValue(kernel, input))
    assert.instanceOf(refused, SharedPanelRefused)
    assert.strictEqual(refused.reason, 'closed')
    assert.include(refused.message, older)
  })

describe('a page stored with artifacts.put', () => {
  it.live('is followed by its name right after the put answers, with no notice', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const stored = yield* put(kernel, { text: pageHtml('trip'), mediaType: 'text/html', thread })

      assert.isUndefined(stored.notice)
      assert.deepStrictEqual(yield* follow(kernel, thread, stored.id), { page: 'trip', closed: null, values: {} })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a changed page with data-continues keeps its values and the older artifact is refused', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const first = yield* put(kernel, { text: pageHtml('trip', { body: 'first' }), mediaType: 'text/html', thread })
      yield* setValue(kernel, { thread, artifact: first.id, key: 'done/passport', value: true })
      const second = yield* put(kernel, { text: pageHtml('trip', { continues: true, body: 'second' }), mediaType: 'text/html', thread })

      assert.notStrictEqual(second.id, first.id)
      assert.isUndefined(second.notice)
      const values = { 'done/passport': true }
      assert.deepStrictEqual(yield* follow(kernel, thread, second.id), { page: 'trip', closed: null, values })
      assert.deepStrictEqual(yield* follow(kernel, thread, first.id), { page: 'trip', closed: older, values })
      yield* refusedAsOlder(kernel, { thread, artifact: first.id, key: 'done/passport', value: false, count: 2 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an open page is told when a newer version is stored', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const first = yield* put(kernel, { text: pageHtml('trip', { body: 'first' }), mediaType: 'text/html', thread })
      const told = yield* kernel.stream(sharedPanelsWatch, { thread, kind: 'page', id: first.id }).pipe(
        Stream.provideService(CurrentInvocation, alice),
        // The second version is stored only once the watch has answered, so the element after it can only come from that put.
        Stream.tap(element =>
          element.all ? put(kernel, { text: pageHtml('trip', { continues: true, body: 'second' }), mediaType: 'text/html', thread }) : Effect.void,
        ),
        Stream.drop(1),
        Stream.runHead,
      )
      // A page keeps no values, so its panel has no revision yet: `upTo` is 0. It keeps values per person, so a person
      // who watches is told which keys are their own.
      const element = Option.getOrThrow(told)
      assert.match(element.you ?? '', /^person\/[^/]+\/$/u)
      assert.deepStrictEqual(
        { ...element, you: null },
        { _tag: 'Values', panel: 'trip', closed: older, all: false, entries: [], you: null, upTo: 0, personal: 'shared' },
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps what it writes as me/ under the own person key, and its kind is personal', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const stored = yield* put(kernel, { text: pageHtml('vote'), mediaType: 'text/html', thread })
      const kinds = yield* kernel.invoke(sharedPanelsKinds, {}).pipe(withInvocation(alice))
      assert.strictEqual(kinds.find(each => each.kind === 'page')?.personal, true)

      yield* setValue(kernel, { thread, artifact: stored.id, key: 'me/vote', value: 'B' })
      const element = yield* kernel
        .stream(sharedPanelsWatch, { thread, kind: 'page', id: stored.id })
        .pipe(Stream.provideService(CurrentInvocation, alice), Stream.runHead, Effect.map(Option.getOrThrow))
      assert.isNotNull(element.you)
      assert.deepStrictEqual(
        element.entries.map(entry => [entry.key, entry.value]),
        [[`${element.you}vote`, 'B']],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a different page with the same name gets trip-2, no values and a notice naming both', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const first = yield* put(kernel, { text: pageHtml('trip', { body: 'one' }), mediaType: 'text/html', thread })
      yield* setValue(kernel, { thread, artifact: first.id, key: 'done', value: true })
      const second = yield* put(kernel, { text: pageHtml('trip', { body: 'two' }), mediaType: 'text/html', thread })

      assert.notStrictEqual(second.id, first.id)
      assert.strictEqual(
        second.notice,
        'This thread already has a page named "trip", so this one is named "trip-2" and starts with no saved values. When you change this page later, write content="trip-2" data-continues. If it is the changed version of "trip" instead, store it again with content="trip" data-continues: the values of "trip" are as they were.',
      )
      assert.deepStrictEqual(yield* follow(kernel, thread, first.id), { page: 'trip', closed: null, values: { done: true } })
      assert.deepStrictEqual(yield* follow(kernel, thread, second.id), { page: 'trip-2', closed: null, values: {} })

      yield* setValue(kernel, { thread, artifact: first.id, key: 'other', value: 2, count: 2 })
      yield* setValue(kernel, { thread, artifact: second.id, key: 'done', value: 'second' })
      assert.deepStrictEqual(yield* valuesIn(kernel, thread), { trip: { done: true, other: 2 }, 'trip-2': { done: 'second' } })

      const again = yield* put(kernel, { text: pageHtml('trip', { body: 'two' }), mediaType: 'text/html', thread })
      assert.strictEqual(again.id, second.id)
      assert.strictEqual(
        again.notice,
        'This page is already stored in this thread under the name "trip-2". When you change it later, write content="trip-2" data-continues.',
      )
      assert.strictEqual((yield* follow(kernel, thread, second.id)).page, 'trip-2')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the older page’s exact bytes stored again make it newest under its own name with no notice', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const original = yield* put(kernel, { text: pageHtml('trip', { body: 'one' }), mediaType: 'text/html', thread })
      const changed = yield* put(kernel, { text: pageHtml('trip', { continues: true, body: 'two' }), mediaType: 'text/html', thread })
      assert.notStrictEqual(changed.id, original.id)

      const again = yield* put(kernel, { text: pageHtml('trip', { body: 'one' }), mediaType: 'text/html', thread })
      assert.strictEqual(again.id, original.id)
      assert.isUndefined(again.notice)

      const saved = yield* setValue(kernel, { thread, artifact: original.id, key: 'done', value: true })
      assert.isTrue(saved.changes[0]?.saved)
      assert.strictEqual(saved.panel, 'trip')
      yield* refusedAsOlder(kernel, { thread, artifact: changed.id, key: 'other', value: 1, count: 2 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the same bytes put in two threads keep two sets of values', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const other = yield* newThread(kernel, 'Other')
      const html = pageHtml('trip')
      const one = yield* put(kernel, { text: html, mediaType: 'text/html', thread })
      const two = yield* put(kernel, { text: html, mediaType: 'text/html', thread: other })
      assert.strictEqual(one.id, two.id)

      yield* setValue(kernel, { thread, artifact: one.id, key: 'done', value: true })
      yield* setValue(kernel, { thread: other, artifact: one.id, key: 'done', value: false })
      assert.deepStrictEqual(yield* valuesIn(kernel, thread), { trip: { done: true } })
      assert.deepStrictEqual(yield* valuesIn(kernel, other), { trip: { done: false } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a put that runs in thread A and names thread B binds in A; one that runs in no thread binds in B', () =>
    Effect.gen(function* () {
      const { kernel, thread: a } = yield* withPages
      const b = yield* newThread(kernel, 'Other')
      const first = yield* put(kernel, { text: pageHtml('one'), mediaType: 'text/html', thread: b }, { ...alice, scope: { thread: a } })
      assert.isUndefined(first.notice)
      assert.strictEqual((yield* follow(kernel, a, first.id)).page, 'one')
      assert.isNull((yield* follow(kernel, b, first.id)).page)

      const second = yield* put(kernel, { text: pageHtml('two'), mediaType: 'text/html', thread: b })
      assert.isUndefined(second.notice)
      assert.strictEqual((yield* follow(kernel, b, second.id)).page, 'two')
      assert.isNull((yield* follow(kernel, a, second.id)).page)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a page without the tag and a text file whose text holds the tag bind nothing and have no notice', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const plain = yield* put(kernel, {
        text: '<!doctype html><html><head><title>Plain</title></head><body>no meta</body></html>',
        mediaType: 'text/html',
        thread,
      })
      const text = yield* put(kernel, {
        text: '<meta name="notre-page" content="trip">',
        mediaType: 'text/plain',
        name: 'notes.txt',
        thread,
      })
      for (const stored of [plain, text]) {
        assert.isUndefined(stored.notice)
        assert.isNull((yield* follow(kernel, thread, stored.id)).page)
      }
      const refused = yield* Effect.flip(setValue(kernel, { thread, artifact: plain.id, key: 'done', value: true }))
      assert.instanceOf(refused, SharedPanelRefused)
      assert.strictEqual(refused.reason, 'unknown-panel')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a page whose tag says NAME="Notre-Page" is bound', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const stored = yield* put(kernel, {
        text: '<!doctype html><html><head><meta NAME="Notre-Page" CONTENT="trip"></head><body>checklist</body></html>',
        mediaType: 'text/html',
        thread,
      })
      assert.isUndefined(stored.notice)
      assert.strictEqual((yield* follow(kernel, thread, stored.id)).page, 'trip')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a name with capitals stores the page, binds nothing and says the rule in the notice', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const stored = yield* put(kernel, { text: pageHtml('Trip'), mediaType: 'text/html', thread })

      assert.strictEqual(
        stored.notice,
        'Changes on this page are not saved: its name in the notre-page tag must be 1 to 80 lower-case letters, digits and hyphens, and start with a letter or digit. Store it again with such a name.',
      )
      assert.isNull((yield* follow(kernel, thread, stored.id)).page)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two different pages with one name put at once get two names', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withPages
      const [one, two] = yield* Effect.all(
        [
          put(kernel, { text: pageHtml('trip', { body: 'one' }), mediaType: 'text/html', thread }),
          put(kernel, { text: pageHtml('trip', { body: 'two' }), mediaType: 'text/html', thread }),
        ],
        { concurrency: 'unbounded' },
      )
      assert.notStrictEqual(one.id, two.id)
      const names = yield* Effect.forEach([one, two], stored => Effect.map(follow(kernel, thread, stored.id), each => each.page))
      assert.sameMembers(names, ['trip', 'trip-2'])
      const notices = [one.notice, two.notice].filter(notice => notice !== undefined)
      assert.strictEqual(notices.length, 1)
      assert.include(notices[0], '"trip-2"')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a page stored while shared-panels is off is stored as before, and followed once it is on', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const { thread, stored } = yield* Effect.gen(function* () {
        const kernel = yield* artifactsKernel({ scratch: dir })
        const created = yield* newThread(kernel)
        const page = yield* put(kernel, { text: pageHtml('trip'), mediaType: 'text/html', thread: created })
        assert.isUndefined(page.notice)
        const read = yield* kernel.invoke(artifactsGet, { id: page.id, include: 'text' }).pipe(withInvocation(alice))

        assert.include(read.text ?? '', 'notre-page')
        return { thread: created, stored: page }
      }).pipe(Effect.scoped)

      const kernel = yield* artifactsKernel({ scratch: dir, providers: [sharedPanelsPlugin()] })
      assert.strictEqual((yield* follow(kernel, thread, stored.id)).page, 'trip')
      yield* setValue(kernel, { thread, artifact: stored.id, key: 'done', value: true })
      assert.deepStrictEqual(yield* valuesIn(kernel, thread), { trip: { done: true } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('the name a page gets in its thread', () => {
  const pages = Effect.gen(function* () {
    yield* migrate({ plugin: 'artifacts', migrations: catalogMigrations })
    const store = makeArtifactPages(yield* SqlClient.SqlClient)

    return (artifact: string, asked: string, continues = false) => store.bind({ thread: 't1', artifact, asked, continues })
  })
  const database = temporaryDatabase('artifacts.db')

  it.effect('is the asked one when it is free or continued, its own when stored again, and the next free one otherwise', () =>
    Effect.gen(function* () {
      const bind = yield* pages
      assert.deepStrictEqual(yield* bind('a1', 'trip'), { page: 'trip', how: 'first' })
      assert.deepStrictEqual(yield* bind('a1', 'other'), { page: 'trip', how: 'same' })
      assert.deepStrictEqual(yield* bind('a2', 'trip', true), { page: 'trip', how: 'continued' })
      assert.deepStrictEqual(yield* bind('a3', 'trip'), { page: 'trip-2', how: 'separate' })
      assert.deepStrictEqual(yield* bind('a4', 'trip'), { page: 'trip-3', how: 'separate' })
      assert.deepStrictEqual(yield* bind('a5', 'new', true), { page: 'new', how: 'nothing-to-continue' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('an 80-character name that is used already is shortened', () =>
    Effect.gen(function* () {
      const bind = yield* pages
      const long = 'a'.repeat(80)
      yield* bind('a1', long)
      assert.deepStrictEqual(yield* bind('a2', long), { page: `${'a'.repeat(78)}-2`, how: 'separate' })
      const hyphenated = `${'b'.repeat(77)}-cc`
      yield* bind('b1', hyphenated)
      assert.strictEqual((yield* bind('b2', hyphenated)).page, `${'b'.repeat(77)}-2`)
    }).pipe(Effect.provide(database)),
  )
})
