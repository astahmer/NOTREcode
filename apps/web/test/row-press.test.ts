// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { RowKind } from '@notrecode/runtime-contracts/ui'
import { Effect, Fiber, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { longPress, menuLongPress, type MenuTarget, ownMenuLongPress } from '../src/web/shell/row-press.ts'

/**
 * A quick tap on a row opened its actions sheet 500 ms later (dogfood 2026-12-05 d-phone #1): the lift came before the
 * press's own release listener existed, so nothing cancelled the timer. A tap stays a tap; only a held finger opens it.
 */
describe('a row long press', () => {
  const threadRow: RowKind = {
    _tag: 'RowKind',
    plugin: 'threads',
    id: 'threads.thread',
    kind: 'thread',
    title: 'Thread',
    attribute: 'data-thread',
    fields: ['thread'],
    rowActions: [],
  }
  const lookup = { kinds: () => [threadRow], editable: () => false }
  const row = () => {
    document.body.innerHTML = '<ul><li data-thread="t1"><span id="row-title">Fix the tests</span></li></ul>'
    return document.getElementById('row-title') ?? document.body
  }
  const touch = (target: Element, type: string) =>
    target.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true, isPrimary: true, clientX: 10, clientY: 10 }))

  const pressed = (lift: (target: Element) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const target = row()
      const seen = yield* Ref.make<ReadonlyArray<unknown>>([])
      const fiber = yield* longPress(lookup).pipe(
        Stream.runForEach(press => Ref.update(seen, all => [...all, press.row])),
        Effect.forkChild,
      )
      yield* Effect.yieldNow
      touch(target, 'pointerdown')
      yield* lift(target)
      yield* TestClock.adjust('600 millis')
      yield* Fiber.interrupt(fiber)
      return yield* Ref.get(seen)
    })

  it.effect('a lift in the same moment as the touch is a tap, not a long press', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* pressed(target => Effect.sync(() => touch(target, 'pointerup'))), [], 'no sheet after a tap')
    }),
  )

  it.effect('a finger held past 500 ms opens the row', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* pressed(() => Effect.void), [{ kind: 'thread', id: 't1', label: 'Fix the tests' }])
    }),
  )
})

/**
 * iOS Safari never fires `contextmenu` on a long press, so the menus a right click opens — a phone switcher tab's (Rename,
 * Pin, Close…), a rail view's and a rail folder's — open from a held finger instead, and a drag past the slop is a scroll.
 */
describe('a menu long press on a switcher tab or a rail item', () => {
  const touch = (target: Element, type: string, at = 10) =>
    target.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true, isPrimary: true, clientX: at, clientY: 10 }))

  const markup = [
    '<nav role="tablist"><div><button data-wb-switch="p2"><span id="switch-title">Release notes</span></button></div></nav>',
    '<div data-wb-tab="p3" data-wb-rail-item="p3"><span id="rail-title">Files</span></div>',
    '<div data-wb-rail-item="f1" data-wb-rail-folder="f1"><span id="folder-title">Tools</span></div>',
  ].join('')

  const held = (id: string, lift: (target: Element) => void) =>
    Effect.gen(function* () {
      document.body.innerHTML = markup
      const target = document.getElementById(id) ?? document.body
      const seen = yield* Ref.make<ReadonlyArray<MenuTarget>>([])
      const fiber = yield* menuLongPress.pipe(
        Stream.runForEach(pressed => Ref.update(seen, all => [...all, pressed])),
        Effect.forkChild,
      )
      yield* Effect.yieldNow
      touch(target, 'pointerdown')
      lift(target)
      yield* TestClock.adjust('600 millis')
      yield* Fiber.interrupt(fiber)
      return yield* Ref.get(seen)
    })

  it.effect('a tap shows the tab, never its menu', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* held('switch-title', target => touch(target, 'pointerup')), [])
    }),
  )

  it.effect('a finger that drifts past the slop is a scroll, not a long press', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* held('rail-title', target => touch(target, 'pointermove', 40)), [])
    }),
  )

  it.effect('a finger held past 500 ms names the switcher tab, the rail view or the rail folder whose menu opens', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* held('switch-title', () => undefined), [{ _tag: 'Switch', panel: 'p2' }])
      assert.deepStrictEqual(yield* held('rail-title', () => undefined), [{ _tag: 'RailTab', panel: 'p3' }])
      assert.deepStrictEqual(yield* held('folder-title', () => undefined), [{ _tag: 'RailFolder', folder: 'f1' }])
    }),
  )
})

/**
 * A row that draws its own menu for a right click (the thread list's: Pin, Done, Snooze, More) gets that menu from a held
 * finger, not the generic sheet of its operations: the phone's row has no ⋯ (visual council round 7).
 */
describe('a long press on a row with its own menu', () => {
  it.effect('asks the row for its menu with a contextmenu and opens no sheet', () =>
    Effect.gen(function* () {
      document.body.innerHTML = '<ul><li data-thread="t1" data-press-menu><span id="own-title">Fix the tests</span></li></ul>'
      const target = document.getElementById('own-title') ?? document.body
      const asked = yield* Ref.make(0)
      document.querySelector('li')?.addEventListener('contextmenu', () => Effect.runSync(Ref.update(asked, n => n + 1)))
      const sheets = yield* Ref.make<ReadonlyArray<unknown>>([])
      const lookup = {
        kinds: () =>
          [
            {
              _tag: 'RowKind',
              plugin: 'threads',
              id: 'threads.thread',
              kind: 'thread',
              title: 'Thread',
              attribute: 'data-thread',
              fields: ['threadId'],
              rowActions: [],
            },
          ] as const,
        editable: () => false,
      }
      const fibers = [
        yield* longPress(lookup as never).pipe(
          Stream.runForEach(press => Ref.update(sheets, all => [...all, press.row])),
          Effect.forkChild,
        ),
        yield* ownMenuLongPress.pipe(Stream.runDrain, Effect.forkChild),
      ]
      yield* Effect.yieldNow
      target.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true, isPrimary: true, clientX: 10, clientY: 10 }))
      yield* TestClock.adjust('600 millis')
      for (const fiber of fibers) yield* Fiber.interrupt(fiber)
      assert.strictEqual(yield* Ref.get(asked), 1, 'the row heard one contextmenu')
      assert.deepStrictEqual(yield* Ref.get(sheets), [], 'no sheet of operations')
    }),
  )
})
