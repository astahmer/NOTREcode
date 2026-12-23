import { assert, describe, it } from '@effect/vitest'
import { LayoutStore } from '@notrecode/docklayout'
import { Deferred, Effect, Fiber, Layer, Option } from 'effect'
import { documentVersion, type LayoutDocument } from '@notrecode/runtime-contracts/layout'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { DrawnLayout } from '../src/web/shell/drawn-layout.ts'
import { drawnAtBoot } from '../src/web/shell/layout-store.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, shellUpdate, until } from './fixtures/shell-root.ts'
// @vitest-environment happy-dom

/**
 * Owner 2026-12-22: "on a busy machine we get this for some very long seconds" — a white page with the word Layout in its
 * status bar, because the shell waited on `docklayout.get` before drawing anything. The page now paints the arrangement
 * this device drew last (`shell/drawn-layout.ts`), read-only: the stored layout replaces it, a change made before the
 * answer is kept and written only after it, a guest's copy never meets an owner's, and a page that knows nothing yet draws
 * the skeleton `base.css` hangs on the empty section.
 *
 * Every wait here is a `Deferred` no test completes until it says so, so "drawn before the answer" is proved by the DOM
 * and by the store's own calls, never by a clock.
 */

/** A document with one thread tab, titled `title` and showing thread `threadId`, as a store or a copy would answer it. */
const oneThread = (title: string, threadId: string, panel = 'p1'): LayoutDocument => ({
  version: documentVersion,
  layout: {
    root: { _tag: 'Leaf', group: 'g1' },
    groups: { g1: { id: 'g1', panels: [panel], active: panel } },
    panels: { [panel]: { id: panel, kind: 'thread', params: { threadId }, title } },
    floating: [],
    active: 'g1',
    maximized: null,
    seq: 2,
  },
  states: {},
})

/** A store whose answer is held until the test answers it: a server busy for as long as the test says. */
const held = (answer: Deferred.Deferred<LayoutDocument | null>) => Layer.succeed(LayoutStore, { load: Deferred.await(answer), save: () => Effect.void })

/** `oneThread` with a 480 px sidebar, as a person who dragged the splitter wide left it. */
const withDock = (width: number, title: string, threadId: string): LayoutDocument => {
  const document = oneThread(title, threadId)
  return {
    ...document,
    layout: { ...document.layout, docks: { left: { collapsed: false, width, group: 'g1' }, right: { group: null, collapsed: false, width: 320 } } },
  }
}

/** The page after this file: the copy and the storage are this describe block's, not the worker's. */
const forget = () => {
  DrawnLayout.atBoot.key = ''
  DrawnLayout.atBoot.document = null
  DrawnLayout.clear()
}

describe('web: the first frame a busy server leaves', () => {
  it.live('draws the arrangement this device drew last while the answer is held, and the stored one replaces it', () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<LayoutDocument | null>()
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = oneThread('Cached thread', 't7')
      const page = yield* bootShell({ store: held(answer) })

      // The shell draws before the store answers: the tab is on screen with the title this device kept.
      const cached = yield* appeared(page.element, '[data-wb-tab="p1"]')
      assert.strictEqual(cached.getAttribute('data-tip'), 'Cached thread')
      assert.isFalse(yield* Deferred.isDone(answer), 'the store held its answer, so this frame is the copy, not the server')
      assert.strictEqual(page.model().panels.saved, 0, 'nothing was saved from the copy')

      // The server's newer arrangement wins, in place of the copy.
      yield* Deferred.succeed(answer, oneThread('Stored thread', 't8', 'p2'))
      const stored = yield* appeared(page.element, '[data-wb-tab="p2"]')
      assert.strictEqual(stored.getAttribute('data-tip'), 'Stored thread')
      assert.isNull(page.element.querySelector('[data-wb-tab="p1"]'), 'the copy left with the answer')
      forget()
    }).pipe(Effect.scoped),
  )

  it.live('a page that knows nothing yet draws no layout root, on the empty section the skeleton fills', () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<LayoutDocument | null>()
      DrawnLayout.atBoot.key = ''
      DrawnLayout.atBoot.document = null
      const page = yield* bootShell({ store: held(answer) })

      // `base.css` draws the rail, the list and the thread on this element (`#thread-view > section:empty`), and the
      // waiting line after two seconds: a first visit is never a white page.
      const skeleton = yield* until(page.element, () => page.element.querySelector('#thread-view > section:empty') !== null)
      assert.isNotNull(skeleton)
      assert.isNull(page.element.querySelector('[data-wb-root]'), 'nothing is drawn as an arrangement yet')
      assert.isFalse(yield* Deferred.isDone(answer))
      forget()
    }).pipe(Effect.scoped),
  )

  it.effect('a change made on the copy stays when the answer is the same arrangement, and is written', () =>
    Effect.sync(() => {
      const copied = oneThread('Cached thread', 't7')
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = copied
      const shell = shellUpdate()
      const booted = shell.init('')
      assert.strictEqual(booted.model.panels.layout.panels['p1']?.title, 'Cached thread', 'the first frame is the copy')

      const opened = LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't9' }, title: 'Mine' })
      const edited = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: opened }))
      assert.isAbove(edited.model.panels.revision, 0)

      // The server answers the very arrangement this page painted: nobody else wrote, so the person's change stays.
      const answered = shell.update(edited.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: copied, notice: '' }) }))
      assert.isTrue(answered.model.panels.restored)
      const titles = Object.values(answered.model.panels.layout.panels).map(panel => panel.title)
      assert.include(titles, 'Mine', 'the answer was the copy, so the change made on it is still drawn')
      forget()
    }),
  )

  it.effect("the answer's arrangement replaces the copy, and a change made on the copy with it", () =>
    Effect.sync(() => {
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = oneThread('Cached thread', 't7')
      const shell = shellUpdate()
      const booted = shell.init('')
      const opened = LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't9' }, title: 'Mine' })
      const edited = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: opened }))
      assert.include(
        Object.values(edited.model.panels.layout.panels).map(panel => panel.title),
        'Mine',
      )

      // Another device wrote since: the server's arrangement is the one the screen shows, and the early edit goes with the
      // copy — it belongs to a layout the server no longer holds (`DrawnLayout.keep` drops its save).
      const answered = shell.update(
        edited.model,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: oneThread('Written on the phone', 't8', 'p2'), notice: '' }) }),
      )
      const titles = Object.values(answered.model.panels.layout.panels).map(panel => panel.title)
      assert.include(titles, 'Written on the phone', 'the arrangement another device wrote is what is drawn')
      assert.notInclude(titles, 'Mine', 'the edit belongs to the copy the answer replaced')
      assert.notInclude(titles, 'Cached thread', 'the copy left with the answer')
      forget()
    }),
  )

  it.effect("a first visit with no copy keeps today's behaviour: its own change survives the answer", () =>
    Effect.sync(() => {
      DrawnLayout.atBoot.key = ''
      DrawnLayout.atBoot.document = null
      const shell = shellUpdate()
      const booted = shell.init('')
      const opened = LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't9' }, title: 'Mine' })
      const edited = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: opened }))
      const answered = shell.update(
        edited.model,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: oneThread('Stored thread', 't8', 'p2'), notice: '' }) }),
      )
      const titles = Object.values(answered.model.panels.layout.panels).map(panel => panel.title)
      assert.include(titles, 'Mine', "nothing was painted from a copy, so the change is the person's own")
      assert.notInclude(titles, 'Stored thread')
      forget()
    }),
  )

  it.live('a save waits for the store’s own answer, and the answer is what the copy keeps', () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<LayoutDocument | null>()
      const answered = yield* Deferred.make<boolean>()
      const saves: Array<LayoutDocument> = []
      const inner = {
        load: Deferred.await(answer),
        save: (document: LayoutDocument) => Effect.sync(() => void saves.push(document)),
      }
      const store = DrawnLayout.keep(inner, { key: 'held', answered, drawn: null })
      // The layout part asks for the store's layout as the page boots; the answer is what is held here.
      const loading = yield* store.load.pipe(Effect.forkChild)
      yield* Effect.yieldNow

      // A store whose answer is held: a save waits, so a change made while the copy is drawn cannot stand in for it.
      const mine = oneThread('Mine', 't9')
      const early = yield* store.save(mine).pipe(Effect.timeoutOption('20 millis'))
      assert.isTrue(Option.isNone(early), 'the save did not finish while the stored layout was unknown')
      assert.deepStrictEqual(saves, [], 'nothing is written before the stored layout answered')

      const stored = oneThread('Stored thread', 't8')
      yield* Deferred.succeed(answer, stored)
      yield* Fiber.await(loading)
      // The copy is what the store answered, so the next load paints the stored arrangement, not a staler one.
      yield* store.load
      assert.strictEqual(DrawnLayout.read('held')?.layout.panels['p1']?.title, 'Stored thread')

      yield* store.save(mine)
      assert.deepStrictEqual(
        saves.map(document => document.layout.panels['p1']?.title),
        ['Mine'],
      )
      assert.strictEqual(DrawnLayout.read('held')?.layout.panels['p1']?.title, 'Mine', 'what was saved is what a reload draws')
      forget()
    }),
  )

  it.live('the one save issued before a different answer is dropped, and the copy keeps that answer', () =>
    Effect.gen(function* () {
      // The copy this page painted, and the arrangement another device saved from its own phone while this one waited.
      const painted = oneThread('Cached thread', 't7')
      const written = oneThread('Written on the phone', 't8', 'p2')
      const answered = yield* Deferred.make<boolean>()
      const late = yield* Deferred.make<LayoutDocument | null>()
      const saves: Array<LayoutDocument> = []
      const store = DrawnLayout.keep(
        { load: Deferred.await(late), save: (document: LayoutDocument) => Effect.sync(() => void saves.push(document)) },
        { key: 'held', answered, drawn: painted },
      )

      // A change made on the copy before the answer: it waits for the answer, and goes with the copy when that answer is
      // another device's arrangement — nothing is written over it, and the copy is what the server answered.
      const loading = yield* store.load.pipe(Effect.forkChild)
      // The load is running and waiting on its answer, which is what a save issued now waits for too.
      yield* Effect.yieldNow
      const early = yield* store.save(oneThread('Mine', 't9')).pipe(Effect.forkChild)
      // The save is in flight, waiting on the answer, before the answer lands.
      yield* Effect.yieldNow
      yield* Deferred.succeed(late, written)
      yield* Fiber.await(loading)
      yield* Fiber.await(early).pipe(Effect.timeoutOption('50 millis'))
      assert.deepStrictEqual(saves, [], 'a layout another device wrote since is never overwritten')
      assert.strictEqual(DrawnLayout.read('held')?.layout.panels['p2']?.title, 'Written on the phone')
      forget()
    }),
  )

  it.live('a change made on the copy is written when the answer is the copy it painted', () =>
    Effect.gen(function* () {
      const painted = oneThread('Cached thread', 't7')
      const answered = yield* Deferred.make<boolean>()
      const saves: Array<LayoutDocument> = []
      const store = DrawnLayout.keep(
        { load: Effect.succeed(painted), save: (document: LayoutDocument) => Effect.sync(() => void saves.push(document)) },
        { key: 'held', answered, drawn: painted },
      )
      yield* store.load

      // Nobody else wrote: the person's change is the one thing the server does not know yet, so it is written.
      yield* store.save(oneThread('Mine', 't9'))
      assert.deepStrictEqual(
        saves.map(document => document.layout.panels['p1']?.title),
        ['Mine'],
      )
      forget()
    }),
  )

  it.live('a save made after a different answer is written, and so is the one after it', () =>
    Effect.gen(function* () {
      // The copy this page painted, and the arrangement another device wrote while this one waited.
      const painted = oneThread('Cached thread', 't7')
      const written = oneThread('Written on the phone', 't8', 'p2')
      const answered = yield* Deferred.make<boolean>()
      const saves: Array<LayoutDocument> = []
      const store = DrawnLayout.keep(
        { load: Effect.succeed(written), save: (document: LayoutDocument) => Effect.sync(() => void saves.push(document)) },
        { key: 'held', answered, drawn: painted },
      )
      yield* store.load

      // The answer dropped the copy's own edit; that is the last thing it may drop. Every save after it is the person's:
      // tabs, splits and widths arranged once the answer is on screen, and they must reach the store (regression: they were
      // dropped for the whole page once the answer differed, and lost on reload).
      const first = oneThread('After the answer', 't10')
      const second = oneThread('And after that', 't11')
      yield* store.save(first)
      yield* store.save(second)
      assert.deepStrictEqual(
        saves.map(document => document.layout.panels['p1']?.title),
        ['After the answer', 'And after that'],
        'every save made once the answer is in goes to the store',
      )
      assert.strictEqual(DrawnLayout.read('held')?.layout.panels['p1']?.title, 'And after that', 'the copy follows the last save')
      forget()
    }),
  )

  it.effect('a different answer keeps the phone layout, and the change after it is saved', () =>
    Effect.sync(() => {
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = oneThread('Cached thread', 't7')
      const shell = shellUpdate()
      const booted = shell.init('')
      // This page is drawn on a phone (a narrow window, or a paired phone): one column, tabs through the switcher.
      const phone = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      assert.isTrue(phone.model.panels.phone)

      // One early edit on the copy, then another device's arrangement answers.
      const opened = LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't9' }, title: 'Mine' })
      const edited = shell.update(phone.model, ShellMessage.GotPanelsMessage({ message: opened }))
      const answered = shell.update(
        edited.model,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: oneThread('Written on the phone', 't8', 'p2'), notice: '' }) }),
      )
      const titles = Object.values(answered.model.panels.layout.panels).map(panel => panel.title)
      assert.include(titles, 'Written on the phone', 'the arrangement another device wrote is what is drawn')
      assert.notInclude(titles, 'Mine', 'the edit belongs to the copy the answer replaced')
      // The live part is the one that keeps drawing: the page is still the phone layout, not a fresh wide one.
      assert.isTrue(answered.model.panels.phone, 'the answer never takes the page out of its phone layout')

      // The change made after the answer is saved: it bumps the revision from zero, and the save that follows has one to send.
      const after = shell.update(
        answered.model,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't10' }, title: 'After' }) }),
      )
      assert.isAbove(after.model.panels.revision, 0, 'the change after the answer has a revision of its own')
      assert.isTrue(after.model.panels.restored, 'the layout part knows it has an answer to save over')
      const due = shell.update(after.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.SaveDue({ revision: after.model.panels.revision }) }))
      assert.isAbove(due.commands.length, 0, 'the change after the answer reaches the store')
      forget()
    }),
  )

  it.live('a link to a thread in neither the copy nor the stored layout keeps the early edit', () =>
    Effect.gen(function* () {
      // `?thread=B` where B is unknown: `applyThreadUrl` opens a tab in the copy and in the answer alike, with the same
      // minted id, so the answer is still the arrangement this page painted — a link is no reason to drop a change.
      const copied = oneThread('Cached thread', 'thread-a')
      const url = { thread: 'thread-b', panel: '', view: '' }
      const drawn = drawnAtBoot({ document: copied, url, reuseBlank: false })
      const answer = drawnAtBoot({ document: copied, url, reuseBlank: false })
      assert.isNotNull(drawn)
      assert.deepStrictEqual(answer, drawn, 'both open B in the same way, so the two documents are the same arrangement')
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = drawn
      assert.isFalse(DrawnLayout.writtenSince(answer), 'a link to a thread nobody has is not another device writing')

      const answered = yield* Deferred.make<boolean>()
      const saves: Array<LayoutDocument> = []
      const store = DrawnLayout.keep(
        { load: Effect.succeed(answer), save: (document: LayoutDocument) => Effect.sync(() => void saves.push(document)) },
        { key: 'held', answered, drawn },
      )
      yield* store.load
      yield* store.save(oneThread('Mine', 'thread-b'))
      assert.deepStrictEqual(
        saves.map(document => document.layout.panels['p1']?.title),
        ['Mine'],
        'the early edit is written',
      )
      forget()
    }),
  )

  it.live('a link to another thread wins over the copy, before the first paint', () =>
    Effect.gen(function* () {
      // This browser's copy holds a tab on thread A, and the page was opened on a link to thread B.
      const copied = oneThread('Cached thread', 'thread-a')
      const drawn = drawnAtBoot({ document: copied, url: { thread: 'thread-b', panel: '', view: '' }, reuseBlank: false })
      assert.isNotNull(drawn)
      DrawnLayout.atBoot.key = 'scene'
      DrawnLayout.atBoot.document = drawn
      const answer = yield* Deferred.make<LayoutDocument | null>()
      const page = yield* bootShell({ store: held(answer) })

      // The frame the copy painted is B's tab, and A is still on screen beside it: a link never shows the last thread first.
      const threads = Object.values(page.model().panels.layout.panels).map(panel => panel.params['threadId'])
      assert.include(threads, 'thread-b')
      const active = page.model().panels.layout
      const focused = active.active === null ? undefined : active.groups[active.active]
      assert.strictEqual(focused === undefined ? '' : active.panels[focused.active ?? '']?.params['threadId'], 'thread-b')
      assert.isFalse(yield* Deferred.isDone(answer), 'the link was applied without waiting for the server')

      // A first visit, the same link: no copy, no panels drawn, the skeleton holds the frame.
      assert.isNull(drawnAtBoot({ document: null, url: { thread: 'thread-b', panel: '', view: '' }, reuseBlank: false }))
      forget()
    }).pipe(Effect.scoped),
  )

  it.effect('the skeleton stands at the sidebar width the copy was drawn at', () =>
    Effect.sync(() => {
      DrawnLayout.paintDockWidth(withDock(480, 'Wide thread', 't7'))
      assert.strictEqual(document.documentElement.style.getPropertyValue('--notre-drawn-dock-width'), '480px')
      // Nothing known yet: the default `base.css` holds is left alone, so a first visit draws the 320 px a new device has.
      document.documentElement.style.removeProperty('--notre-drawn-dock-width')
      DrawnLayout.paintDockWidth(null)
      assert.strictEqual(document.documentElement.style.getPropertyValue('--notre-drawn-dock-width'), '')
      forget()
    }),
  )

  it.effect('a guest copy and an owner copy never meet, and signing out leaves neither', () =>
    Effect.sync(() => {
      const owner = DrawnLayout.keyOf({ participant: 'owner', device: 'web-1' })
      const guest = DrawnLayout.keyOf({ participant: 'guest:invite:2', device: 'web-1' })
      assert.notStrictEqual(owner, guest)

      DrawnLayout.remember(owner, oneThread('Owner thread', 't7'))
      DrawnLayout.remember(guest, oneThread('Guest thread', 't9'))
      assert.strictEqual(DrawnLayout.read(owner)?.layout.panels['p1']?.title, 'Owner thread')
      assert.strictEqual(DrawnLayout.read(guest)?.layout.panels['p1']?.title, 'Guest thread')
      // One browser profile, two devices: a second device id reads nothing of the first.
      assert.isNull(DrawnLayout.read(DrawnLayout.keyOf({ participant: 'owner', device: 'web-2' })))
      // Nothing of the arrangement is a token or a secret: panel kinds and their params, and the titles this device drew.
      assert.notInclude(JSON.stringify(DrawnLayout.read(owner)), 'token')

      DrawnLayout.atBoot.key = owner
      DrawnLayout.atBoot.document = DrawnLayout.read(owner)
      DrawnLayout.clear()
      assert.isNull(DrawnLayout.read(owner))
      assert.isNull(DrawnLayout.read(guest))
      assert.isNull(DrawnLayout.atBoot.document)
      assert.strictEqual(DrawnLayout.atBoot.key, '')
      forget()
    }),
  )
})
