// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { RowDrags, type RowDrag } from '../src/row-drag.ts'

/**
 * The row drag every list shares (the message queue's handle, generalized): pointer events, so a mouse, a pen and a
 * finger drag alike; the rows say where the carried one would land; Escape cancels a drag and stops the window around the
 * list from hearing it; and a drag whose list goes away leaves no listener behind.
 */

const ids = ['a', 'b', 'c']

/** Three rows with a grip each, each row's box 40 px high at `i * 40`: the boxes the landing reads. */
const listOf = () => {
  const list = document.createElement('ul')
  list.innerHTML = ids.map(id => `<li data-row="${id}"><span data-grip=""></span>${id}</li>`).join('')
  for (const [index, row] of Array.from(list.querySelectorAll<HTMLElement>('[data-row]')).entries()) {
    row.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: index * 40, width: 200, height: 40 })
    const grip = row.querySelector<HTMLElement>('[data-grip]')
    // happy-dom has no pointer capture: the drag asks the grip it starts from to take the pointer.
    if (grip !== null && typeof grip.setPointerCapture !== 'function') grip.setPointerCapture = () => undefined
  }
  document.body.append(list)
  return list
}

const gripOf = (list: HTMLElement, index: number) => list.querySelectorAll<HTMLElement>('[data-grip]')[index] ?? list

/** The drag of `list` running in the background, its reports taken one by one from a Queue. */
const watching = (list: HTMLElement) =>
  Effect.gen(function* () {
    const heard = yield* Queue.unbounded<RowDrag>()
    yield* RowDrags.watch(list, { row: 'data-row', grip: 'data-grip' }).pipe(
      Stream.tap(drag => Queue.offer(heard, drag)),
      Stream.runDrain,
      Effect.forkScoped,
    )
    // The list watches for presses once the forked stream has started.
    yield* Effect.yieldNow

    return heard
  })

/** A press, a move or a release of the one pointer this list sees. */
const pointer = (target: EventTarget, type: 'pointerdown' | 'pointermove' | 'pointerup', init: PointerEventInit = {}) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, button: 0, ...init }))

const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })

describe('a row drag', () => {
  it.effect('a drag below the last row reports the landing it changed to and drops the row there', () =>
    Effect.gen(function* () {
      const list = listOf()
      const heard = yield* watching(list)
      pointer(gripOf(list, 0), 'pointerdown', { clientY: 10 })
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Over', id: 'a', index: 0 })
      // The middles of both other rows are above the pointer, so the row would land after the last one.
      pointer(window, 'pointermove', { clientY: 130 })
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Over', id: 'a', index: 2 })
      pointer(window, 'pointerup', { clientY: 130 })
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Drop', id: 'a', index: 2 })
    }),
  )

  it.effect('Escape cancels a drag, the window around the list does not hear it, and the release after it reports nothing', () =>
    Effect.gen(function* () {
      const list = listOf()
      const heard = yield* watching(list)
      pointer(gripOf(list, 0), 'pointerdown', { clientY: 10 })
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Over', id: 'a', index: 0 })
      // A dialog or a panel around the list listens on the window too: the drag's Escape must not close it.
      let heardAround = 0
      const around = () => {
        heardAround += 1
      }
      window.addEventListener('keydown', around, true)
      const pressed = escape()
      window.dispatchEvent(pressed)
      window.removeEventListener('keydown', around, true)
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Cancel' })
      assert.isTrue(pressed.defaultPrevented)
      assert.strictEqual(heardAround, 0)
      pointer(window, 'pointerup')
      assert.strictEqual(yield* Queue.size(heard), 0)
    }),
  )

  it.effect('a right button, a second pointer and a press beside the grip start no drag', () =>
    Effect.gen(function* () {
      const list = listOf()
      const heard = yield* watching(list)
      pointer(gripOf(list, 0), 'pointerdown', { button: 2 })
      pointer(gripOf(list, 0), 'pointerdown', { isPrimary: false })
      pointer(list.querySelectorAll('[data-row]')[0] ?? list, 'pointerdown', { clientY: 10 })
      assert.strictEqual(yield* Queue.size(heard), 0)
    }),
  )

  it.effect('a drag whose stream closes leaves no listener behind: a following Escape is not prevented', () =>
    Effect.gen(function* () {
      const list = listOf()
      const heard = yield* Queue.unbounded<RowDrag>()
      const running = yield* RowDrags.watch(list, { row: 'data-row', grip: 'data-grip' }).pipe(
        Stream.tap(drag => Queue.offer(heard, drag)),
        Stream.runDrain,
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      pointer(gripOf(list, 0), 'pointerdown', { clientY: 10 })
      assert.deepStrictEqual(yield* Queue.take(heard), { _tag: 'Over', id: 'a', index: 0 })
      yield* Fiber.interrupt(running)
      const pressed = escape()
      window.dispatchEvent(pressed)
      assert.isFalse(pressed.defaultPrevented)
      assert.strictEqual(yield* Queue.size(heard), 0)
    }),
  )
})

describe('where a row lands', () => {
  it('puts the row taken out back at the landing of the list without it', () => {
    const rows = ['a', 'b', 'c']
    const placed = (from: number, index: number) => RowDrags.placed(rows, from, index).join('')
    assert.deepStrictEqual([placed(0, 2), placed(2, 0), placed(1, 1), placed(0, 0)], ['bca', 'cab', 'abc', 'abc'])
    // A row the list does not hold stays where it is.
    assert.strictEqual(RowDrags.placed(rows, 3, 0), rows)
    assert.strictEqual(RowDrags.placed(rows, -1, 0), rows)
  })

  it('draws the line on the row the landing names, and nowhere else', () => {
    const lines = (from: number, over: number) => [0, 1, 2].map(row => RowDrags.edge({ from, over, row }))
    // Dragging the first row past the last one: the line goes under it, which is where the row would land.
    assert.deepStrictEqual(lines(0, 2), [undefined, undefined, 'after'])
    assert.deepStrictEqual(lines(0, 1), [undefined, 'after', undefined])
    assert.deepStrictEqual(lines(2, 0), ['before', undefined, undefined])
    // A row that would land where it already is shows no line at all.
    assert.deepStrictEqual(lines(1, 1), [undefined, undefined, undefined])
  })
})

describe('where a row stands after a drop', () => {
  it('moves the carried row to the landing and the rows between it by one place', () => {
    // `follows(index, from, to)`: the place the row at `index` takes once `from` landed on `to`.
    assert.strictEqual(RowDrags.follows(0, 0, 2), 2, 'the row carried is where it landed')
    assert.strictEqual(RowDrags.follows(1, 0, 2), 0, 'the row it passed moves up one')
    assert.strictEqual(RowDrags.follows(2, 0, 2), 1)
    assert.strictEqual(RowDrags.follows(0, 2, 0), 1, 'a drop above moves the rows it passed down one')
    assert.strictEqual(RowDrags.follows(1, 2, 0), 2)
    assert.strictEqual(RowDrags.follows(2, 2, 0), 0)
  })

  it('leaves a row where it is when the drop does not pass it, or lands where it stood', () => {
    assert.strictEqual(RowDrags.follows(0, 0, 0), 0, 'a row dropped where it stood')
    assert.strictEqual(RowDrags.follows(1, 0, 1), 0, 'dropped just below it, the row above takes its place')
    assert.strictEqual(RowDrags.follows(2, 0, 1), 2, 'a row the drop does not reach keeps its place')
    assert.strictEqual(RowDrags.follows(0, 2, 1), 0, 'a drop just above the row that stood first')
  })
})
