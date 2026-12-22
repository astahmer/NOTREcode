// @vitest-environment happy-dom
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, PubSub, Schedule, Stream } from 'effect'
import { draftsPlugin } from '../src/plugin.ts'
import { foldCursors, shouldShare, type SharedPresence } from '../src/ui/composer-cursors.ts'
import { createCursorOverlay } from '../src/ui/cursor-overlay.ts'
import { bindWhenShared, type PresenceGateClient } from '../src/ui/composer-presence.ts'

/**
 * The shared composer (plan invite-collab C7): who it binds for, how two editors converge through the drafts CRDT, how
 * each one sees the other's named caret, and how Send clears the field for everyone. Two simulated browsers drive one
 * real kernel and its real drafts plugin over SQLite; the page's own update is simulated by mirroring the binder's text
 * reports back onto the field, which is what the composer does when it renders `.value(model.draft)`.
 */

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'composer.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const invocationOf = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** One browser: its own participant on the shared kernel, the page's three transport calls and its kernel generations. */
const browserOf = (options: { readonly kernel: KernelShape; readonly id: string }): PresenceGateClient => {
  const invocation = invocationOf(options.id)
  return {
    participant: invocation.participant,
    generations: options.kernel.generations,
    invoke: (operation, input) => options.kernel.invoke(operation, input).pipe(withInvocation(invocation)),
    stream: (operation, input) => options.kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, invocation)),
    invokeById: (operation, input) => options.kernel.invokeEncoded(operation, input).pipe(withInvocation(invocation)),
  }
}

interface ComposerDom {
  readonly form: HTMLFormElement
  readonly field: HTMLTextAreaElement
  readonly container: HTMLElement
}

/** The thread view's composer as H1 mounts it: the textarea, and one empty cursor container after it. */
const composerDom = (): ComposerDom => {
  const form = document.createElement('form')
  const field = document.createElement('textarea')
  const container = document.createElement('div')
  container.dataset.part = 'composer-cursors'
  form.append(field, container)
  document.body.append(form)
  return { form, field, container }
}

const typeInto = (field: HTMLTextAreaElement, text: string): void => {
  field.value += text
  field.setSelectionRange(field.value.length, field.value.length)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Waits on a browser's DOM/state, as a page waits on the server: polls the signal, never a fixed delay. */
const until = <A>(label: string, read: () => A | undefined): Effect.Effect<A, Error> =>
  Effect.sync(read).pipe(
    Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: value => value !== undefined, times: 399 }),
    Effect.flatMap(value => (value === undefined ? Effect.fail(new Error(`timed out waiting for ${label}`)) : Effect.succeed(value))),
  )

const presence = (names: ReadonlyArray<{ readonly id: string; readonly name: string }>): SharedPresence => ({
  watchers: names.map(name => ({ participant: name.id, kind: 'human', name: name.name, stale: false })),
})

describe('the shared composer decides when to bind', () => {
  const watcher = (participant: string, kind: string = 'human', stale = false) => ({ participant, kind, name: null, stale })

  it('shares once two different people watch the thread', () => {
    assert.isFalse(shouldShare([watcher('alice')], 'alice'), 'alone stays on the local composer')
    assert.isFalse(shouldShare([watcher('alice'), watcher('alice')], 'alice'), 'the same person in two tabs is still alone')
    assert.isFalse(shouldShare([watcher('alice'), watcher('run:1', 'agent')], 'alice'), 'an agent is not a co-editor')
    assert.isTrue(shouldShare([watcher('alice'), watcher('bob')], 'alice'), 'a second person binds the shared composer')
    assert.isTrue(shouldShare([watcher('alice'), watcher('guest:inv_a:1', 'human')], 'alice'), 'a guest counts as a person')
    assert.isFalse(shouldShare([watcher('alice'), watcher('bob', 'human', true)], 'alice'), 'a stale guest does not')
    assert.isFalse(shouldShare([watcher('bob'), watcher('carol')], 'alice'), 'without this page in the listing, presence is not trusted')
    // M75: an Invisible person is seen by nobody, so her caret and her draft must not reach them either.
    assert.isFalse(shouldShare([{ ...watcher('alice'), invisible: true }, watcher('bob')], 'alice'), 'Invisible keeps the composer local')
  })

  it('folds carets by participant and session, and drops one after 30 s of silence', () => {
    const at = (now: number, event: Parameters<typeof foldCursors>[1]) => foldCursors([], event, now)
    const cursor = (participant: string, session: string, anchor: string | null, time: number) =>
      at(time, { _tag: 'Cursor', participant: { id: participant, kind: 'human' }, session, anchor, head: anchor, at: time })

    const first = cursor('bob', 'tab-1', 'YQ==', 1_000)
    assert.deepStrictEqual(
      first.map(entry => entry.session),
      ['tab-1'],
    )
    // A newer announcement for the same session replaces the old caret instead of adding one.
    const moved = foldCursors(
      first,
      { _tag: 'Cursor', participant: { id: 'bob', kind: 'human' }, session: 'tab-1', anchor: 'Yg==', head: 'Yg==', at: 1_500 },
      1_500,
    )
    assert.strictEqual(moved[0]?.anchor, 'Yg==')
    assert.strictEqual(moved.length, 1)
    // Another tab of the same person is its own caret.
    const secondTab = foldCursors(
      moved,
      { _tag: 'Cursor', participant: { id: 'bob', kind: 'human' }, session: 'tab-2', anchor: 'Yw==', head: 'Yw==', at: 1_600 },
      1_600,
    )
    assert.deepStrictEqual(
      secondTab.map(entry => entry.session),
      ['tab-1', 'tab-2'],
    )
    // Blur (a null anchor) removes exactly that caret.
    const blurred = foldCursors(
      secondTab,
      { _tag: 'Cursor', participant: { id: 'bob', kind: 'human' }, session: 'tab-2', anchor: null, head: null, at: 1_700 },
      1_700,
    )
    assert.deepStrictEqual(
      blurred.map(entry => entry.session),
      ['tab-1'],
    )
    // Nothing heard for 30 s: the caret is gone even though no leave ever arrived.
    assert.deepStrictEqual(foldCursors(blurred, undefined, 1_500 + 30_000), [], 'a silent caret expires')
    assert.strictEqual(foldCursors(blurred, undefined, 1_500 + 29_000).length, 1, 'and it is kept until then')
  })

  it('draws one named caret per participant on the field', () => {
    const dom = composerDom()
    dom.field.value = 'hello world'
    dom.field.setSelectionRange(dom.field.value.length, dom.field.value.length)
    const overlay = createCursorOverlay({
      field: dom.field,
      container: dom.container,
      profileOf: id => (id === 'bob' ? { name: 'Bob', color: 'green' } : undefined),
    })
    overlay.render([{ participant: { id: 'bob', kind: 'human' }, session: 'tab-1', at: 1, index: 6 }])
    const caret = dom.container.querySelector<HTMLElement>('[data-cursor-participant="bob"]')
    assert.isNotNull(caret)
    assert.strictEqual(caret?.querySelector('[data-cursor-label]')?.textContent, 'Bob', 'the caret is name-labelled')
    assert.isTrue(Number.parseFloat(caret?.style.left ?? '') >= 0, 'the caret sits on the field')
    assert.isTrue(Number.parseFloat(caret?.style.height ?? '') > 0, 'the caret is measured against the field')
    overlay.render([{ participant: { id: 'bob', kind: 'human' }, session: 'tab-1', at: 1, index: 0 }])
    assert.strictEqual(dom.container.querySelectorAll('[data-cursor-participant]').length, 1, 'one caret per session')
    overlay.render([])
    assert.strictEqual(dom.container.querySelectorAll('[data-cursor-participant]').length, 0, 'no caret for an empty set')
    overlay.destroy()
    dom.form.remove()
  })

  it('glides a moved caret from its last place to the new one, and draws it at once under reduced motion', () => {
    const dom = composerDom()
    dom.field.value = 'hello world'
    // The composer's editor measures its own caret: eight pixels per letter on one line.
    Object.assign(dom.field, { caretRect: (index: number) => new DOMRect(100 + index * 8, 40, 2, 16) })
    let time = 0
    const frames = new Map<number, () => void>()
    let nextId = 1
    const tick = (ms: number) => {
      time += ms
      const due = [...frames.values()]
      frames.clear()
      for (const step of due) step()
    }
    const caretAt = (index: number) => [{ participant: { id: 'bob', kind: 'human' }, session: 'tab-1', at: 1, index }] as const
    const overlay = createCursorOverlay({
      field: dom.field,
      container: dom.container,
      motion: {
        now: () => time,
        frame: step => {
          const id = nextId++
          frames.set(id, step)
          return id
        },
        cancelFrame: id => void frames.delete(id),
        reduce: false,
      },
    })
    overlay.render(caretAt(0))
    const caret = dom.container.querySelector<HTMLElement>('[data-cursor-participant="bob"]')
    assert.strictEqual(caret?.style.left, '100px')
    assert.strictEqual(caret?.style.transform, '', 'the first place is drawn where it is')

    time += 120
    overlay.render(caretAt(10))
    assert.strictEqual(caret?.style.left, '180px', 'left is where the caret is now')
    tick(60)
    const offset = Number(/translate\((-?[\d.]+)px/u.exec(caret?.style.transform ?? '')?.[1])
    assert.isTrue(offset < 0 && offset > -80, `half way it is drawn between the two places, got ${caret?.style.transform}`)
    for (let frame = 0; frame < 6; frame++) tick(16)
    assert.strictEqual(caret?.style.transform, '', 'it lands on the new place')
    overlay.destroy()

    const still = createCursorOverlay({
      field: dom.field,
      container: dom.container,
      motion: { now: () => 0, frame: () => 0, cancelFrame: () => undefined, reduce: true },
    })
    still.render(caretAt(0))
    still.render(caretAt(10))
    const moved = dom.container.querySelector<HTMLElement>('[data-cursor-participant="bob"]')
    assert.strictEqual(moved?.style.left, '180px')
    assert.strictEqual(moved?.style.transform, '', 'reduced motion: no glide')
    still.destroy()
    dom.form.remove()
  })

  it.layer(database, { excludeTestServices: true })(it => {
    it.effect(
      'two browsers type into one thread, converge, see each other’s caret, and Send clears both fields',
      () =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([draftsPlugin])
          const alice = composerDom()
          const bob = composerDom()
          const aliceClient = browserOf({ kernel, id: 'alice' })
          const bobClient = browserOf({ kernel, id: 'bob' })
          const twoPeople = presence([
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
          ])

          // The page's update, simulated: it records the model draft from the field's own input and from the binder, and
          // rewrites the field as `h.Value` would for the binder's messages.
          const transcript = (): Array<string> => []
          const drafts = { alice: transcript(), bob: transcript() }
          const rewrites = { alice: transcript(), bob: transcript() }
          alice.field.addEventListener('input', () => drafts.alice.push(alice.field.value))
          bob.field.addEventListener('input', () => drafts.bob.push(bob.field.value))
          const mirror = (dom: ComposerDom, recorded: Array<string>, rewritten: Array<string>) => (value: string) => {
            recorded.push(value)
            rewritten.push(value)
            dom.field.value = value
          }
          yield* Effect.forkScoped(
            bindWhenShared({
              client: aliceClient,
              threadId: 'thread-1',
              field: alice.field,
              container: alice.container,
              report: { text: mirror(alice, drafts.alice, rewrites.alice) },
              presenceOf: () => Stream.make(twoPeople),
            }),
          )
          yield* Effect.forkScoped(
            bindWhenShared({
              client: bobClient,
              threadId: 'thread-1',
              field: bob.field,
              container: bob.container,
              report: { text: mirror(bob, drafts.bob, rewrites.bob) },
              presenceOf: () => Stream.make(twoPeople),
            }),
          )
          yield* until('both fields bound to the thread’s composer draft', () =>
            alice.field.dataset.shared === 'on' && bob.field.dataset.shared === 'on' ? true : undefined,
          )

          // Both type: the text merges through the drafts CRDT, in order, and each field shows the union.
          typeInto(alice.field, 'hello ')
          yield* until('Bob sees Alice’s text', () => (bob.field.value === 'hello ' ? true : undefined))
          typeInto(bob.field, 'world')
          yield* until('Alice sees both texts', () => (alice.field.value === 'hello world' && bob.field.value === 'hello world' ? true : undefined))
          assert.strictEqual(alice.field.dataset.shared, 'on')
          assert.deepStrictEqual(drafts.alice.at(-1), 'hello world', 'the page model holds the merged text, so Send sends what everyone typed')
          assert.deepStrictEqual(drafts.bob.at(-1), 'hello world')

          // Each one's caret reaches the other as a named caret on the field.
          const aliceCaret = yield* until(
            'Bob sees Alice’s caret',
            () => bob.container.querySelector<HTMLElement>('[data-cursor-participant="alice"]') ?? undefined,
          )
          assert.strictEqual(aliceCaret.querySelector('[data-cursor-label]')?.textContent, 'Alice', 'the caret carries the name from presence')
          const bobCaret = yield* until(
            'Alice sees Bob’s caret',
            () => alice.container.querySelector<HTMLElement>('[data-cursor-participant="bob"]') ?? undefined,
          )
          assert.strictEqual(bobCaret.querySelector('[data-cursor-label]')?.textContent, 'Bob')

          // Send: the page clears the model draft (h.Value writes the empty string), and the cleared field reaches everyone.
          alice.form.addEventListener('submit', () => {
            alice.field.value = ''
          })
          alice.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
          yield* until('both fields cleared by the send', () => (alice.field.value === '' && bob.field.value === '' ? true : undefined))
          assert.deepStrictEqual(drafts.bob.at(-1), '', 'the cleared field is a CRDT edit like any other')

          // The next message starts from the empty shared draft, not from text somebody else still holds.
          typeInto(bob.field, 'second')
          yield* until('Alice sees the next message being typed', () => (alice.field.value === 'second' ? true : undefined))
          // The binder rewrites Bob's page only with the others' edits: the echo of his own typing reaches the page after
          // his next keystroke, and would draw the older text back over it (the lost keystroke of a real browser).
          assert.isFalse(rewrites.bob.includes('hello world'), `Bob's own echo rewrote his field: ${JSON.stringify(rewrites.bob)}`)
        }),
      // Justified: a real kernel over SQLite, two Yjs documents and the page's timers.
      15_000,
    )

    it.effect(
      'going Invisible hands the field back to the page and takes the caret away from the others (M75)',
      () =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([draftsPlugin])
          const alice = composerDom()
          const bob = composerDom()
          const twoPeople = presence([
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
          ])
          // Alice's presence.changed, live: the server answers again when she picks Invisible in the header.
          const aliceViews = yield* PubSub.unbounded<SharedPresence>({ replay: 1 })
          yield* PubSub.publish(aliceViews, twoPeople)
          const revisions: Array<string> = []
          yield* Effect.forkScoped(
            bindWhenShared({
              client: browserOf({ kernel, id: 'alice' }),
              threadId: 'thread-hidden',
              field: alice.field,
              container: alice.container,
              report: {
                text: value => {
                  alice.field.value = value
                },
                revision: revision => void revisions.push(revision.draftId),
              },
              presenceOf: () => Stream.fromPubSub(aliceViews),
            }),
          )
          yield* Effect.forkScoped(
            bindWhenShared({
              client: browserOf({ kernel, id: 'bob' }),
              threadId: 'thread-hidden',
              field: bob.field,
              container: bob.container,
              report: {
                text: value => {
                  bob.field.value = value
                },
              },
              presenceOf: () => Stream.make(twoPeople),
            }),
          )
          yield* until('both fields bound to the thread’s composer draft', () =>
            alice.field.dataset.shared === 'on' && bob.field.dataset.shared === 'on' ? true : undefined,
          )
          alice.field.focus()
          typeInto(alice.field, 'hi')
          yield* until('Bob sees Alice’s caret', () => bob.container.querySelector('[data-cursor-participant="alice"]') ?? undefined)

          yield* PubSub.publish(aliceViews, {
            watchers: twoPeople.watchers.map(watcher => (watcher.participant === 'alice' ? { ...watcher, invisible: true } : watcher)),
          })
          yield* until('Alice’s field is her page’s own again', () => (alice.field.dataset.shared === undefined ? true : undefined))
          assert.strictEqual(revisions.at(-1), '', 'a send from the local field claims no shared draft')
          yield* until('Bob no longer sees Alice’s caret', () => (bob.container.querySelector('[data-cursor-participant="alice"]') === null ? true : undefined))

          // What she types now stays on her page: Bob's next keystroke reaches a draft without it.
          typeInto(alice.field, ' secret')
          typeInto(bob.field, '!')
          yield* until('Bob’s keystroke is saved', () => (bob.field.value.endsWith('!') ? true : undefined))
          assert.notInclude(bob.field.value, 'secret')
          assert.strictEqual(alice.field.value, 'hi secret', 'the shared text stops reaching her too')
        }),
      // Justified: a real kernel over SQLite, two Yjs documents and the binder's 250 ms reconcile.
      15_000,
    )

    it.effect(
      'a page that draws the binder’s reports late never takes an older one for an edit',
      () =>
        Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([draftsPlugin])
          const alice = composerDom()
          const bob = composerDom()
          const twoPeople = presence([
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
          ])
          // Alice's page lags: the binder already wrote Bob's newer text into her field when her update draws an older
          // report back over it, as the composer does when it drains several remote edits after one render.
          const backlog: Array<string> = []
          yield* Effect.forkScoped(
            bindWhenShared({
              client: browserOf({ kernel, id: 'alice' }),
              threadId: 'thread-late',
              field: alice.field,
              container: alice.container,
              report: { text: value => void backlog.push(value) },
              presenceOf: () => Stream.make(twoPeople),
            }),
          )
          yield* Effect.forkScoped(
            bindWhenShared({
              client: browserOf({ kernel, id: 'bob' }),
              threadId: 'thread-late',
              field: bob.field,
              container: bob.container,
              report: {
                text: value => {
                  bob.field.value = value
                },
              },
              presenceOf: () => Stream.make(twoPeople),
            }),
          )
          yield* until('both fields bound to the thread’s composer draft', () =>
            alice.field.dataset.shared === 'on' && bob.field.dataset.shared === 'on' ? true : undefined,
          )

          typeInto(bob.field, 'hello wor')
          yield* until('Alice sees the first part', () => (alice.field.value === 'hello wor' ? true : undefined))
          typeInto(bob.field, 'ld')
          yield* until('Alice sees the rest', () => (alice.field.value === 'hello world' ? true : undefined))
          assert.deepStrictEqual(backlog, ['hello wor', 'hello world'])

          // The page draws the older report; the binder reconciles the field (250 ms) and must put the document back.
          alice.field.value = 'hello wor'
          yield* until('Alice’s field shows the document again', () => (alice.field.value === 'hello world' ? true : undefined))
          // The newest report lands as the page catches up, and no keystroke was deleted for anyone.
          alice.field.value = 'hello world'
          typeInto(bob.field, '!')
          yield* until('Alice sees the next keystroke', () => (alice.field.value === 'hello world!' ? true : undefined))
          assert.strictEqual(bob.field.value, 'hello world!', 'the late draw deleted nothing from the shared draft')
        }),
      // Justified: a real kernel over SQLite, two Yjs documents and the binder's 250 ms reconcile.
      15_000,
    )
  })
})
