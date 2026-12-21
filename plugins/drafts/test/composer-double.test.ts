// @vitest-environment happy-dom
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Schedule, Stream } from 'effect'
import { draftsGet, draftsOpen, draftsUpdate, draftsWatch } from '../src/contracts.ts'
import { draftsPlugin } from '../src/plugin.ts'
import type { SharedPresence } from '../src/ui/composer-cursors.ts'
import { bindWhenShared } from '../src/ui/composer-presence.ts'
import type { SharedComposerClient } from '../src/ui/shared-composer.ts'

/**
 * The owner's report (multiplayer M76): "sometimes the text I type in a thread's composer is written twice since I
 * enabled multiplayer". Each way the shared composer could write text twice, or lose it, is one case here: two simulated
 * browsers on one real kernel and its drafts plugin over SQLite, each field bound by the same binder the page mounts.
 * The field is a textarea that keeps its own composition state, as the composer's editor does (`composer-editor.ts`
 * listens to its compositions before any binder does, and answers `composing`).
 */

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'composer-double.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const invocationOf = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** One browser on the shared kernel; its draft feed waits for `opened` when given, as a slow network delivers it late. */
const browserOf = (options: { readonly kernel: KernelShape; readonly id: string; readonly opened?: Deferred.Deferred<void> }): SharedComposerClient => {
  const invocation = invocationOf(options.id)
  const opened = options.opened
  return {
    participant: invocation.participant,
    invoke: (operation, input) => options.kernel.invoke(operation, input).pipe(withInvocation(invocation)),
    stream: (operation, input) => {
      const live = options.kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, invocation))
      return opened === undefined || operation.id !== draftsWatch.id ? live : Stream.unwrap(Deferred.await(opened).pipe(Effect.as(live)))
    },
    invokeById: (operation, input) => options.kernel.invokeEncoded(operation, input).pipe(withInvocation(invocation)),
  }
}

/** A browser whose edits wait for `sent` before they leave, as a slow network delivers them late. */
const slowSender = (client: SharedComposerClient, sent: Deferred.Deferred<void>): SharedComposerClient => ({
  ...client,
  invoke: (operation, input) =>
    operation.id === draftsUpdate.id ? Deferred.await(sent).pipe(Effect.andThen(client.invoke(operation, input))) : client.invoke(operation, input),
})

type Field = HTMLTextAreaElement & { readonly composing: boolean }

interface Composer {
  readonly form: HTMLFormElement
  readonly field: Field
  readonly container: HTMLElement
}

/**
 * The composer's field: its own composition listeners come first, as the editor's (registered when it is defined) come
 * before any binder's, and it answers whether a composition is open.
 */
const composerDom = (): Composer => {
  const form = document.createElement('form')
  const textarea = document.createElement('textarea')
  let composing = false
  textarea.addEventListener('compositionstart', () => (composing = true))
  textarea.addEventListener('compositionend', () => (composing = false))
  Object.defineProperty(textarea, 'composing', { get: () => composing })
  // SAFETY: `composing` was defined on this textarea just above, so it is the `Field` the binder reads.
  const field = textarea as Field
  const container = document.createElement('div')
  container.dataset.part = 'composer-cursors'
  form.append(field, container)
  document.body.append(form)
  return { form, field, container }
}

const typeInto = (field: HTMLTextAreaElement, text: string): void => {
  field.value += text
  field.setSelectionRange(field.value.length, field.value.length)
  field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
}

/** What an input method does: the composition opens, the field holds each form of the word, then it commits. */
const ime = {
  start: (field: HTMLTextAreaElement) => field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })),
  /** The field shows `text` while composing; the input event says so, as a browser's does. */
  update: (field: HTMLTextAreaElement, text: string) => {
    field.value = text
    field.setSelectionRange(text.length, text.length)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true }))
  },
  end: (field: HTMLTextAreaElement, data: string) => field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data })),
}

const until = <A>(label: string, read: () => A | undefined): Effect.Effect<A, Error> =>
  Effect.sync(read).pipe(
    Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: value => value !== undefined, times: 399 }),
    Effect.flatMap(value => (value === undefined ? Effect.fail(new Error(`timed out waiting for ${label}`)) : Effect.succeed(value))),
  )

const twoPeople: SharedPresence = {
  watchers: [
    { participant: 'alice', kind: 'human', name: 'Alice', stale: false },
    { participant: 'bob', kind: 'human', name: 'Bob', stale: false },
  ],
}

/**
 * The page's own update: it draws every text the binder reports back into the field, as `.value(model.draft)` does. The
 * binding owns its scope, as the composer's mount does: interrupting it is the field leaving the page.
 */
const bind = (options: { readonly client: SharedComposerClient; readonly dom: Composer; readonly thread: string }) =>
  Effect.forkScoped(
    Effect.scoped(
      bindWhenShared({
        client: options.client,
        threadId: options.thread,
        field: options.dom.field,
        container: options.dom.container,
        report: {
          text: value => {
            options.dom.field.value = value
          },
        },
        presenceOf: () => Stream.make(twoPeople),
      }),
    ),
  )

const bound = (...doms: ReadonlyArray<Composer>) =>
  until('the fields bound to the thread’s composer draft', () => (doms.every(dom => dom.field.dataset.shared === 'on') ? true : undefined))

/** The server's draft text for the thread, as `drafts.get` reads it. */
const serverText = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    const opened = yield* kernel.invoke(draftsOpen, { thread, purpose: 'composer' }).pipe(withInvocation(invocationOf('alice')))

    return (yield* kernel.invoke(draftsGet, { draftId: opened.draft.id }).pipe(withInvocation(invocationOf('alice')))).text
  })

/** Both fields and the server hold `text`; a miss names what each held. */
const settled = (kernel: KernelShape, thread: string, text: string, doms: ReadonlyArray<Composer>) =>
  until(`every field and the server hold ${JSON.stringify(text)}`, () => (doms.every(dom => dom.field.value === text) ? true : undefined)).pipe(
    Effect.catch(() =>
      Effect.fail(new Error(`expected ${JSON.stringify(text)} everywhere, the fields held ${JSON.stringify(doms.map(dom => dom.field.value))}`)),
    ),
    Effect.andThen(serverText(kernel, thread)),
    Effect.tap(held => Effect.sync(() => assert.strictEqual(held, text, 'the server draft holds the text once'))),
  )

/** A pause long enough for an edit to reach the server and come back, so a wrong extra copy would have arrived. */
// oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- proves an absence: no signal says a duplicate will not arrive
const roundTrips = Effect.sleep('300 millis')

// Each case opens its own database, so no draft, log or bus of one case reaches the next.
describe('the shared composer writes each text once', () => {
  it.live(
    'a compositionend the binder never saw start commits the word, not the whole field again',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-orphan-end' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-orphan-end' })
        yield* bound(alice, bob)
        typeInto(bob.field, 'Hi ')
        yield* until('Alice sees Bob’s words', () => (alice.field.value === 'Hi ' ? true : undefined))

        // The browser ends a composition whose start this binder never heard (it began before a re-render, or the
        // keyboard sends only the commit): the field holds the synced text plus the committed word.
        alice.field.value = 'Hi there'
        alice.field.setSelectionRange(8, 8)
        ime.end(alice.field, 'there')
        yield* settled(kernel, 'thread-orphan-end', 'Hi there', [alice, bob])
        yield* roundTrips
        yield* settled(kernel, 'thread-orphan-end', 'Hi there', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'a second compositionend for one composition adds nothing',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-double-end' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-double-end' })
        yield* bound(alice, bob)
        typeInto(bob.field, 'Hi ')
        yield* until('Alice sees Bob’s words', () => (alice.field.value === 'Hi ' ? true : undefined))

        ime.start(alice.field)
        ime.update(alice.field, 'Hi th')
        ime.update(alice.field, 'Hi there')
        ime.end(alice.field, 'there')
        // Some keyboards (and a re-rendered field) end the same composition twice.
        ime.end(alice.field, 'there')
        yield* settled(kernel, 'thread-double-end', 'Hi there', [alice, bob])
        yield* roundTrips
        yield* settled(kernel, 'thread-double-end', 'Hi there', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'a composition the browser restarts mid-word keeps every letter, once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-restart' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-restart' })
        yield* bound(alice, bob)
        typeInto(bob.field, 'Hi ')
        yield* until('Alice sees Bob’s words', () => (alice.field.value === 'Hi ' ? true : undefined))

        ime.start(alice.field)
        ime.update(alice.field, 'Hi th')
        // The field re-rendered under the input method, which opens the composition again over the letters it holds.
        ime.start(alice.field)
        ime.update(alice.field, 'Hi there')
        ime.end(alice.field, 'there')
        yield* settled(kernel, 'thread-restart', 'Hi there', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'the second person arrives mid-composition: the word commits once and the text typed before it is kept',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        const late = yield* Deferred.make<void>()
        // Alice typed alone, then her phone keyboard opened a composition on the next word: Bob arrives meanwhile.
        typeInto(alice.field, 'bonjour ')
        ime.start(alice.field)
        ime.update(alice.field, 'bonjour mo')
        yield* bind({ client: browserOf({ kernel, id: 'alice', opened: late }), dom: alice, thread: 'thread-mid' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-mid' })
        yield* bound(bob)
        // The draft reaches Alice's page while the word is still being composed; the keyboard goes on with it.
        yield* Deferred.succeed(late, undefined)
        yield* roundTrips
        assert.strictEqual(alice.field.value, 'bonjour mo', 'the field is not rewritten under the input method')
        assert.strictEqual(yield* serverText(kernel, 'thread-mid'), '', 'no composition text reaches the others')
        ime.update(alice.field, 'bonjour monde')
        ime.end(alice.field, 'monde')
        yield* settled(kernel, 'thread-mid', 'bonjour monde', [alice, bob])
        yield* roundTrips
        yield* settled(kernel, 'thread-mid', 'bonjour monde', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'a composition that opens after the binder listens and before the draft arrives commits once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        const late = yield* Deferred.make<void>()
        typeInto(alice.field, 'bonjour ')
        yield* bind({ client: browserOf({ kernel, id: 'alice', opened: late }), dom: alice, thread: 'thread-before-snapshot' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-before-snapshot' })
        yield* bound(bob)
        yield* roundTrips
        // The binder listens; its draft is still on the way when the keyboard opens the next word.
        ime.start(alice.field)
        ime.update(alice.field, 'bonjour mo')
        yield* Deferred.succeed(late, undefined)
        yield* roundTrips
        ime.update(alice.field, 'bonjour monde')
        ime.end(alice.field, 'monde')
        yield* settled(kernel, 'thread-before-snapshot', 'bonjour monde', [alice, bob])
        yield* roundTrips
        yield* settled(kernel, 'thread-before-snapshot', 'bonjour monde', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'Bob types while Alice composes: both words are kept, each once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-concurrent' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-concurrent' })
        yield* bound(alice, bob)
        typeInto(alice.field, 'one ')
        yield* until('Bob sees Alice’s word', () => (bob.field.value === 'one ' ? true : undefined))

        ime.start(alice.field)
        ime.update(alice.field, 'one tw')
        // Bob types at the start while Alice's word is open: held off her field until it commits.
        bob.field.setSelectionRange(0, 0)
        bob.field.value = `zero ${bob.field.value}`
        bob.field.setSelectionRange(5, 5)
        bob.field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'zero ' }))
        yield* roundTrips
        assert.strictEqual(alice.field.value, 'one tw', 'Alice’s field is not rewritten while she composes')
        ime.update(alice.field, 'one two')
        ime.end(alice.field, 'two')
        yield* settled(kernel, 'thread-concurrent', 'zero one two', [alice, bob])
        assert.strictEqual(alice.field.selectionStart, 'zero one two'.length, 'Alice’s caret stays after her word')
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'text typed alone is kept when the second person arrives, and is in the draft once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        typeInto(alice.field, 'hello')
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-seed' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-seed' })
        yield* bound(alice, bob)
        yield* settled(kernel, 'thread-seed', 'hello', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'two pages holding the same text seed an empty draft at the same moment: it is in the draft once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        // Alice's two tabs restored the same kept draft (`draft-store.ts` keeps it per thread for the browser).
        const first = composerDom()
        const second = composerDom()
        const bob = composerDom()
        typeInto(first.field, 'hello world')
        typeInto(second.field, 'hello world')
        const gate = yield* Deferred.make<void>()
        yield* bind({ client: browserOf({ kernel, id: 'alice', opened: gate }), dom: first, thread: 'thread-race' })
        yield* bind({ client: browserOf({ kernel, id: 'alice', opened: gate }), dom: second, thread: 'thread-race' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-race' })
        yield* bound(bob)
        // Both drafts arrive empty together: each tab seeds before it hears the other's seed.
        yield* Deferred.succeed(gate, undefined)
        yield* bound(first, second)
        yield* roundTrips
        yield* settled(kernel, 'thread-race', 'hello world', [first, second, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'a page that comes back to a thread (a thread switch, a reload) holding the draft’s text binds without writing it again',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        const aliceBinding = yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-return' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-return' })
        yield* bound(alice, bob)
        typeInto(alice.field, 'hello')
        yield* settled(kernel, 'thread-return', 'hello', [alice, bob])

        // Alice switches threads and comes back: her page draws the text it kept, and the binder binds again.
        yield* Fiber.interrupt(aliceBinding)
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-return' })
        yield* bound(alice)
        yield* roundTrips
        yield* settled(kernel, 'thread-return', 'hello', [alice, bob])

        // A reload: a new page, nothing remembered, the kept draft drawn in a fresh field.
        const reloaded = composerDom()
        typeInto(reloaded.field, 'hello')
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: reloaded, thread: 'thread-return' })
        yield* bound(reloaded)
        yield* roundTrips
        yield* settled(kernel, 'thread-return', 'hello', [reloaded, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'words typed alone after coming back are added to the draft the page last showed',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        const aliceBinding = yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-alone-again' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-alone-again' })
        yield* bound(alice, bob)
        typeInto(bob.field, 'hi')
        yield* settled(kernel, 'thread-alone-again', 'hi', [alice, bob])
        yield* Fiber.interrupt(aliceBinding)
        // Back in the thread before Bob is: Alice's field is her own again, and she goes on typing.
        typeInto(alice.field, ' there')
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-alone-again' })
        yield* bound(alice)
        yield* settled(kernel, 'thread-alone-again', 'hi there', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'two pages holding different texts seed an empty draft at once: each text is kept, once',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        typeInto(alice.field, 'from alice')
        typeInto(bob.field, 'from bob')
        const gate = yield* Deferred.make<void>()
        yield* bind({ client: browserOf({ kernel, id: 'alice', opened: gate }), dom: alice, thread: 'thread-race-two' })
        yield* bind({ client: browserOf({ kernel, id: 'bob', opened: gate }), dom: bob, thread: 'thread-race-two' })
        yield* Deferred.succeed(gate, undefined)
        yield* bound(alice, bob)
        const merged = yield* until('both texts in both fields', () =>
          alice.field.value.length === 'from alicefrom bob'.length && alice.field.value === bob.field.value ? alice.field.value : undefined,
        )
        yield* roundTrips
        assert.include(['from alicefrom bob', 'from bobfrom alice'], merged)
        yield* settled(kernel, 'thread-race-two', merged, [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'a page that comes back to a thread whose draft was sent meanwhile does not put the sent text back',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        const alice = composerDom()
        const bob = composerDom()
        const aliceBinding = yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-back' })
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-back' })
        yield* bound(alice, bob)
        typeInto(bob.field, 'already sent')
        yield* until('Alice sees it', () => (alice.field.value === 'already sent' ? true : undefined))

        // Alice switches threads: her binder leaves, her page keeps the text it showed (`draft-store.ts`).
        yield* Fiber.interrupt(aliceBinding)
        assert.strictEqual(alice.field.value, 'already sent')
        // Bob sends: his field clears, and so does the draft.
        bob.field.value = ''
        bob.field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        yield* roundTrips
        assert.strictEqual(yield* serverText(kernel, 'thread-back'), '')

        // Alice comes back: the draft is empty because it was sent, not because nobody typed.
        yield* bind({ client: browserOf({ kernel, id: 'alice' }), dom: alice, thread: 'thread-back' })
        yield* bound(alice)
        yield* roundTrips
        yield* settled(kernel, 'thread-back', '', [alice, bob])
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )

  it.live(
    'two pages bringing the same text into drafts that differ only by a deletion stay in step with the server',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([draftsPlugin])
        // Bob's desktop types first; his phone comes later.
        const desk = composerDom()
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: desk, thread: 'thread-deleted' })
        yield* bound(desk)
        typeInto(desk.field, 'abc')
        yield* roundTrips
        assert.strictEqual(yield* serverText(kernel, 'thread-deleted'), 'abc')

        // Alice's page brings in what she typed alone; its edit is still on the way when Bob's desktop deletes a letter.
        const alice = composerDom()
        typeInto(alice.field, 'abcd')
        const sent = yield* Deferred.make<void>()
        yield* bind({ client: slowSender(browserOf({ kernel, id: 'alice' }), sent), dom: alice, thread: 'thread-deleted' })
        yield* bound(alice)
        desk.field.value = 'ab'
        desk.field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        yield* roundTrips
        assert.strictEqual(yield* serverText(kernel, 'thread-deleted'), 'ab')

        // Bob's phone holds the same text and opens the draft now: a deletion moves no Yjs clock, so both pages bring
        // their text into what looks like one state, yet each diffs it against a different text.
        const bob = composerDom()
        typeInto(bob.field, 'abcd')
        yield* bind({ client: browserOf({ kernel, id: 'bob' }), dom: bob, thread: 'thread-deleted' })
        yield* bound(bob)
        yield* Deferred.succeed(sent, undefined)
        yield* roundTrips
        yield* roundTrips
        const server = yield* serverText(kernel, 'thread-deleted')
        assert.deepStrictEqual([alice.field.value, bob.field.value, desk.field.value], [server, server, server], 'every page shows the server’s draft')
      }).pipe(Effect.scoped, Effect.provide(database)),
    15_000,
  )
})
