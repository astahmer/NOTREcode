import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { vi } from 'vitest'
import { diffLineKey } from '../../../src/domain/diff-placement.ts'
import type { DiffLineRef } from '../../../src/domain/pull-request-review.ts'
import {
  LINE_BUTTON_SELECTOR,
  LINE_HUNK_SELECTOR,
  LINE_ROW_SELECTOR,
  lineAtPointer,
  lineAtPointerY,
  lineDragStream,
  rememberLineDragStart,
} from '../../../src/ui/pull-request-review/line-drag.ts'
import { ReviewMessage } from '../../../src/ui/pull-request-review/pull-request-review-message.ts'

interface FakeEvent {
  readonly type?: string
  readonly pointerType?: string
  readonly clientX?: number
  readonly clientY?: number
  readonly buttons?: number
  readonly key?: string
  readonly detail?: number
  readonly target?: FakeButton | null
}

interface DispatchedFakeEvent extends FakeEvent {
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopImmediatePropagation(): void
}

type FakeListener = (event: DispatchedFakeEvent) => void

interface Listener {
  readonly type: string
  readonly listener: FakeListener
  readonly capture: boolean
}

interface FakeBox {
  readonly top: number
  readonly bottom: number
  readonly left?: number
  readonly right?: number
}

class FakeTarget {
  readonly listeners: Array<Listener> = []

  addEventListener(type: string, listener: FakeListener, capture: boolean | AddEventListenerOptions | undefined = false): void {
    this.listeners.push({ type, listener, capture: capture === true })
  }

  removeEventListener(type: string, listener: FakeListener, capture: boolean | AddEventListenerOptions | undefined = false): void {
    const at = this.listeners.findIndex(each => each.type === type && each.listener === listener && each.capture === (capture === true))
    if (at !== -1) {
      this.listeners.splice(at, 1)
    }
  }

  dispatch(type: string, payload: FakeEvent = {}): DispatchedFakeEvent {
    const dispatched: DispatchedFakeEvent = {
      type,
      ...payload,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        dispatched.defaultPrevented = true
      },
      stopImmediatePropagation() {
        dispatched.propagationStopped = true
      },
    }
    for (const each of this.listeners.slice()) {
      if (each.type === type) {
        each.listener(dispatched)
      }
    }
    return dispatched
  }
}

class FakeRow {
  readonly attrs: Record<string, string>
  top: number
  bottom: number
  readonly closestButton: FakeButton | null = null

  readonly left: number | undefined
  readonly right: number | undefined

  constructor(ref: DiffLineRef, top: number, bottom: number, bounds?: { readonly left: number; readonly right: number }) {
    this.attrs = { 'data-diff-row-side': ref.side, 'data-diff-row-line': String(ref.line) }
    this.top = top
    this.bottom = bottom
    this.left = bounds?.left
    this.right = bounds?.right
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  getBoundingClientRect(): FakeBox {
    return {
      top: this.top,
      bottom: this.bottom,
      ...(this.left === undefined ? null : { left: this.left }),
      ...(this.right === undefined ? null : { right: this.right }),
    }
  }

  closest(selector: string): FakeButton | null {
    return selector === LINE_BUTTON_SELECTOR ? this.closestButton : null
  }
}

class FakeHunk {
  readonly rows: ReadonlyArray<FakeRow>

  constructor(rows: ReadonlyArray<FakeRow>) {
    this.rows = rows
  }

  querySelectorAll(selector: string): ReadonlyArray<FakeRow> {
    return selector === LINE_ROW_SELECTOR ? this.rows : []
  }
}

class FakeButton {
  readonly attrs: Record<string, string>
  readonly hunk: FakeHunk
  readonly top: number
  readonly bottom: number
  isConnected = true

  constructor(key: string, hunk: FakeHunk, top = 0, bottom = 20) {
    this.attrs = { 'data-pr-line-button': key }
    this.hunk = hunk
    this.top = top
    this.bottom = bottom
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  getBoundingClientRect(): FakeBox {
    return { top: this.top, bottom: this.bottom }
  }

  closest(selector: string): FakeButton | FakeHunk | null {
    if (selector === LINE_BUTTON_SELECTOR) {
      return this
    }
    return selector === LINE_HUNK_SELECTOR ? this.hunk : null
  }
}

class FakeDocument extends FakeTarget {
  readonly buttons: ReadonlyArray<FakeButton>
  readonly atPoint: (x: number, y: number) => FakeButton | null

  constructor(buttons: ReadonlyArray<FakeButton>, atPoint: (x: number, y: number) => FakeButton | null = () => buttons.at(-1) ?? null) {
    super()
    this.buttons = buttons
    this.atPoint = atPoint
  }

  elementFromPoint(x: number, y: number): FakeButton | null {
    return this.atPoint(x, y)
  }

  querySelectorAll(selector: string): ReadonlyArray<FakeButton> {
    return selector === LINE_BUTTON_SELECTOR ? this.buttons : []
  }
}

const path = 'src/queue.ts'
const newRef = (line: number): DiffLineRef => ({ side: 'new', line })
const dragOldRef = (line: number): DiffLineRef => ({ side: 'old', line })
const rowsFor = (count: number) => Array.from({ length: count }, (_, index) => new FakeRow(newRef(index + 1), index * 20, (index + 1) * 20))

const setup = (from: DiffLineRef = newRef(1)) => {
  const rows = rowsFor(4)
  const hunk = new FakeHunk(rows)
  const button = new FakeButton(diffLineKey(path, from), hunk)
  const document = new FakeDocument([button], () => button)
  const window = new FakeTarget()
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', window)
  return { rows, hunk, button, document, window }
}

const runDrag = (
  from: DiffLineRef,
  count: number,
  act: (targets: ReturnType<typeof setup>) => void,
  options: {
    readonly prepare?: () => ReturnType<typeof setup>
    readonly start?: { readonly x: number; readonly y: number }
    readonly beforeStream?: () => void
  } = {},
) =>
  Effect.gen(function* () {
    const targets = options.prepare === undefined ? setup(from) : options.prepare()
    rememberLineDragStart(diffLineKey(path, from), options.start?.x ?? 0, options.start?.y ?? 0)
    options.beforeStream?.()
    const listening = yield* lineDragStream({ path, from }).pipe(Stream.take(count), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
    yield* Effect.yieldNow
    expect(targets.document.listeners.length + targets.window.listeners.length).toBe(7)
    act(targets)
    const messages = [...(yield* Fiber.join(listening))]

    return { messages, targets }
  })

const noListeners = (targets: ReturnType<typeof setup>) => {
  expect(targets.document.listeners.length + targets.window.listeners.length).toBe(0)
}

const guardTypes = (targets: ReturnType<typeof setup>) => targets.document.listeners.map(each => each.type).toSorted()

afterEach(() => {
  vi.unstubAllGlobals()
})

const sideBySideRow = (ref: DiffLineRef, index: number, column: 'old' | 'new') => ({
  ref,
  top: index * 20,
  bottom: (index + 1) * 20,
  left: column === 'old' ? 0 : 100,
  right: column === 'old' ? 100 : 200,
})

describe('lineAtPointerY', () => {
  const boxes = [
    { ref: newRef(1), top: 0, bottom: 20 },
    { ref: newRef(2), top: 20, bottom: 40 },
    { ref: newRef(3), top: 40, bottom: 60 },
  ]

  it('finds the row under the pointer and clamps above the first or below the last', () => {
    expect(lineAtPointerY(boxes, -10)).toEqual(newRef(1))
    expect(lineAtPointerY(boxes, 0)).toEqual(newRef(1))
    expect(lineAtPointerY(boxes, 35)).toEqual(newRef(2))
    expect(lineAtPointerY(boxes, 60)).toEqual(newRef(3))
    expect(lineAtPointerY(boxes, 200)).toEqual(newRef(3))
    expect(lineAtPointerY([], 10)).toBeNull()
  })

  it('picks the left or right half of a side by side row by x', () => {
    const sideBySide = [
      { ref: newRef(1), top: 0, bottom: 20, left: 0, right: 100 },
      { ref: newRef(1), top: 0, bottom: 20, left: 100, right: 200 },
      { ref: { side: 'old' as const, line: 2 }, top: 20, bottom: 40, left: 0, right: 100 },
      { ref: newRef(2), top: 20, bottom: 40, left: 100, right: 200 },
    ]
    expect(lineAtPointer(sideBySide, 20, 10)).toEqual(newRef(1))
    expect(lineAtPointer(sideBySide, 150, 10)).toEqual(newRef(1))
    expect(lineAtPointer(sideBySide, 20, 30)).toEqual({ side: 'old', line: 2 })
    expect(lineAtPointer(sideBySide, 150, 30)).toEqual(newRef(2))
    expect(lineAtPointer(sideBySide, 250, 30)).toEqual(newRef(2))
    expect(lineAtPointer(sideBySide, undefined, 30)).toEqual(newRef(2))
  })

  it('keeps to the pointer column over an empty half, taking the closest line above in that column and the one below when none is above', () => {
    const moreRemoved = [
      sideBySideRow(dragOldRef(1), 0, 'old'),
      sideBySideRow(newRef(1), 0, 'new'),
      sideBySideRow(dragOldRef(2), 1, 'old'),
      sideBySideRow(dragOldRef(3), 2, 'old'),
    ]
    const moreAdded = [
      sideBySideRow(dragOldRef(1), 0, 'old'),
      sideBySideRow(newRef(1), 0, 'new'),
      sideBySideRow(newRef(2), 1, 'new'),
      sideBySideRow(newRef(3), 2, 'new'),
    ]
    const cases = [
      [moreRemoved, 150, 30, newRef(1)],
      [moreRemoved, 150, 50, newRef(1)],
      [moreRemoved, 20, 30, dragOldRef(2)],
      [moreRemoved, 20, 50, dragOldRef(3)],
      [moreRemoved, 150, -10, newRef(1)],
      [moreRemoved, 20, 90, dragOldRef(3)],
      [moreAdded, 20, 30, dragOldRef(1)],
      [moreAdded, 20, 50, dragOldRef(1)],
      [moreAdded, 150, 30, newRef(2)],
      [moreAdded, 150, 50, newRef(3)],
      [moreAdded, 20, -10, dragOldRef(1)],
      [moreAdded, 150, 90, newRef(3)],
    ] as const
    for (const [rows, x, y, expected] of cases) {
      expect(lineAtPointer(rows, x, y)).toEqual(expected)
    }
  })
})

describe('line drag stream', () => {
  it.effect('emits one message per line change, clamped by Y alone, and removes every listener when done', () =>
    Effect.gen(function* () {
      const { messages, targets } = yield* runDrag(newRef(1), 2, ({ document }) => {
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 10 })
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 500 })
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 500 })
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: -20 })
      })
      expect(messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(4) }), ReviewMessage.MovedLineDrag({ ref: newRef(1) })])
      noListeners(targets)
    }),
  )

  it.effect('recomputes the line on scroll from the last pointer Y', () =>
    Effect.gen(function* () {
      const { messages, targets } = yield* runDrag(newRef(2), 1, ({ document, rows }) => {
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 25 })
        for (const row of rows) {
          row.top -= 20
          row.bottom -= 20
        }
        document.dispatch('scroll', {})
      })
      expect(messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(3) })])
      noListeners(targets)
    }),
  )

  it.effect('releases on the pressed button as a click for the browser, or elsewhere with the release line', () =>
    Effect.gen(function* () {
      const onButton = yield* runDrag(newRef(1), 1, ({ document, button }) => {
        document.dispatch('pointerup', { pointerType: 'mouse', clientY: 500, target: button })
      })
      expect(onButton.messages).toEqual([ReviewMessage.ReleasedLineDrag({ to: newRef(4), overPressedButton: true })])
      noListeners(onButton.targets)

      const elsewhere = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('pointerup', { pointerType: 'mouse', clientY: 35, target: null })
      })
      expect(elsewhere.messages).toEqual([ReviewMessage.ReleasedLineDrag({ to: newRef(2), overPressedButton: false })])
      noListeners(elsewhere.targets)
    }),
  )

  it.effect('cancels on Escape, pointercancel and window blur, removing its drag listeners and leaving the one-shot click guard', () =>
    Effect.gen(function* () {
      for (const cancel of [
        (targets: ReturnType<typeof setup>) => targets.document.dispatch('keydown', { key: 'Escape' }),
        (targets: ReturnType<typeof setup>) => targets.document.dispatch('pointercancel', {}),
        (targets: ReturnType<typeof setup>) => targets.window.dispatch('blur', {}),
      ]) {
        const { messages, targets } = yield* runDrag(newRef(1), 1, cancel)
        expect(messages).toEqual([ReviewMessage.CancelledLineDrag()])
        expect(guardTypes(targets)).toEqual(['click', 'pointercancel', 'pointerdown', 'pointerup'])
        expect(targets.window.listeners).toHaveLength(0)
        targets.document.dispatch('pointerdown', {})
        noListeners(targets)
      }
    }),
  )

  it.effect('swallows the first mouse click after a cancel and removes the guard, ignoring keyboard clicks', () =>
    Effect.gen(function* () {
      const first = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('keydown', { key: 'Escape' })
      })
      const keyboard = first.targets.document.dispatch('click', { detail: 0 })
      expect(keyboard.defaultPrevented).toBe(false)
      expect(keyboard.propagationStopped).toBe(false)
      expect(guardTypes(first.targets)).toEqual(['click', 'pointercancel', 'pointerdown', 'pointerup'])
      const mouse = first.targets.document.dispatch('click', { detail: 1 })
      expect(mouse.defaultPrevented).toBe(true)
      expect(mouse.propagationStopped).toBe(true)
      noListeners(first.targets)
      const after = first.targets.document.dispatch('click', { detail: 1 })
      expect(after.defaultPrevented).toBe(false)
    }),
  )

  it.effect('removes the click guard on the next pointerdown, and after a timeout following pointerup or pointercancel', () =>
    Effect.gen(function* () {
      const down = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('keydown', { key: 'Escape' })
      })
      down.targets.document.dispatch('pointerdown', {})
      noListeners(down.targets)

      const up = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('keydown', { key: 'Escape' })
      })
      vi.useFakeTimers()
      try {
        up.targets.document.dispatch('pointerup', { clientY: 50, pointerType: 'mouse', target: null })
        expect(guardTypes(up.targets)).toEqual(['click', 'pointercancel', 'pointerdown', 'pointerup'])
        vi.advanceTimersByTime(0)
        noListeners(up.targets)
      } finally {
        vi.useRealTimers()
      }

      const cancel = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('keydown', { key: 'Escape' })
      })
      vi.useFakeTimers()
      try {
        cancel.targets.document.dispatch('pointercancel', {})
        vi.advanceTimersByTime(0)
        noListeners(cancel.targets)
      } finally {
        vi.useRealTimers()
      }
    }),
  )

  it.effect('uses the pressed button at the pointer point, not the first matching button of another panel', () =>
    Effect.gen(function* () {
      const firstRows: Array<FakeRow> = []
      const secondRows = rowsFor(4)
      const first = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(firstRows))
      const second = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(secondRows))
      const prepare = () => {
        const document = new FakeDocument([first, second], (x, y) => (x === 10 && y === 50 ? second : first))
        const window = new FakeTarget()
        vi.stubGlobal('document', document)
        vi.stubGlobal('window', window)
        return { rows: firstRows, hunk: first.hunk, button: first, document, window }
      }
      const { messages, targets } = yield* runDrag(
        newRef(1),
        1,
        ({ document }) => {
          document.dispatch('pointermove', { pointerType: 'mouse', clientY: 25 })
        },
        { prepare, start: { x: 10, y: 50 } },
      )
      expect(messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(2) })])
      noListeners(targets)
    }),
  )

  it.effect('keeps the pressed button when the page moves before the stream starts', () =>
    Effect.gen(function* () {
      const pressedRows = rowsFor(4)
      const anotherRows = Array.from({ length: 4 }, (_, index) => new FakeRow(newRef(index + 10), index * 20, (index + 1) * 20))
      const pressed = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(pressedRows), 0, 20)
      const another = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(anotherRows), 0, 20)
      let atPress = true
      const prepare = () => {
        const document = new FakeDocument([another, pressed], (x, y) => (x === 10 && y === 50 && atPress ? pressed : another))
        const window = new FakeTarget()
        vi.stubGlobal('document', document)
        vi.stubGlobal('window', window)
        return { rows: pressedRows, hunk: pressed.hunk, button: pressed, document, window }
      }
      const { messages, targets } = yield* runDrag(
        newRef(1),
        2,
        ({ document }) => {
          document.dispatch('pointermove', { pointerType: 'mouse', clientY: 25 })
          document.dispatch('pointerup', { pointerType: 'mouse', clientY: 55, target: null })
        },
        {
          prepare,
          start: { x: 10, y: 50 },
          beforeStream: () => {
            atPress = false
          },
        },
      )
      expect(messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(2) }), ReviewMessage.ReleasedLineDrag({ to: newRef(3), overPressedButton: false })])
      noListeners(targets)
    }),
  )

  it.effect('looks up the nearest same-key button when the pressed one left the page', () =>
    Effect.gen(function* () {
      const goneRows = rowsFor(4)
      const nearRows = rowsFor(4)
      const farRows = Array.from({ length: 4 }, (_, index) => new FakeRow(newRef(index + 10), index * 20, (index + 1) * 20))
      const gone = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(goneRows), 40, 60)
      const near = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(nearRows), 40, 60)
      const far = new FakeButton(diffLineKey(path, newRef(1)), new FakeHunk(farRows), 200, 220)
      const prepare = () => {
        const document = new FakeDocument([far, near], () => gone)
        const window = new FakeTarget()
        vi.stubGlobal('document', document)
        vi.stubGlobal('window', window)
        return { rows: goneRows, hunk: gone.hunk, button: gone, document, window }
      }
      const { messages, targets } = yield* runDrag(
        newRef(1),
        2,
        ({ document }) => {
          document.dispatch('pointermove', { pointerType: 'mouse', clientY: 25 })
          document.dispatch('pointerup', { pointerType: 'mouse', clientY: 55, target: null })
        },
        {
          prepare,
          start: { x: 10, y: 50 },
          beforeStream: () => {
            gone.isConnected = false
          },
        },
      )
      expect(messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(2) }), ReviewMessage.ReleasedLineDrag({ to: newRef(3), overPressedButton: false })])
      noListeners(targets)
    }),
  )

  it.effect('ignores a hovering pen before testing buttons, while a mouse move with no button still cancels', () =>
    Effect.gen(function* () {
      const hovering = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('pointermove', { pointerType: 'pen', clientY: 50, buttons: 0 })
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 25 })
      })
      expect(hovering.messages).toEqual([ReviewMessage.MovedLineDrag({ ref: newRef(2) })])
      noListeners(hovering.targets)

      const released = yield* runDrag(newRef(1), 1, ({ document }) => {
        document.dispatch('pointermove', { pointerType: 'mouse', clientY: 50, buttons: 0 })
      })
      expect(released.messages).toEqual([ReviewMessage.CancelledLineDrag()])
      released.targets.document.dispatch('pointerdown', {})
      noListeners(released.targets)
    }),
  )

  it.effect('cancels on contextmenu and when a move reports no button held, and ignores non-mouse pointers', () =>
    Effect.gen(function* () {
      for (const act of [
        (targets: ReturnType<typeof setup>) => targets.document.dispatch('contextmenu', {}),
        (targets: ReturnType<typeof setup>) => targets.document.dispatch('pointermove', { pointerType: 'mouse', clientY: 50, buttons: 0 }),
        (targets: ReturnType<typeof setup>) => {
          targets.document.dispatch('pointermove', { pointerType: 'touch', clientY: 50 })
          targets.document.dispatch('pointermove', { pointerType: 'pen', clientY: 50 })
          targets.document.dispatch('pointerup', { pointerType: 'touch', clientY: 50, target: null })
          targets.window.dispatch('blur', {})
        },
      ]) {
        const { messages, targets } = yield* runDrag(newRef(1), 1, act)
        expect(messages).toEqual([ReviewMessage.CancelledLineDrag()])
        targets.document.dispatch('pointerdown', {})
        noListeners(targets)
      }
    }),
  )
  it.effect('drags between halves of a side by side row using the pointer x', () =>
    Effect.gen(function* () {
      const rows = [
        new FakeRow(dragOldRef(1), 0, 20, { left: 0, right: 100 }),
        new FakeRow(newRef(1), 0, 20, { left: 100, right: 200 }),
        new FakeRow(dragOldRef(2), 20, 40, { left: 0, right: 100 }),
        new FakeRow(newRef(2), 20, 40, { left: 100, right: 200 }),
      ]
      const hunk = new FakeHunk(rows)
      const from = newRef(1)
      const button = new FakeButton(diffLineKey(path, from), hunk)
      const document = new FakeDocument([button], () => button)
      const window = new FakeTarget()
      vi.stubGlobal('document', document)
      vi.stubGlobal('window', window)
      rememberLineDragStart(diffLineKey(path, from), 150, 10)
      const listening = yield* lineDragStream({ path, from }).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      document.dispatch('pointermove', { pointerType: 'mouse', clientX: 50, clientY: 30 })
      document.dispatch('pointerup', { pointerType: 'mouse', clientX: 150, clientY: 30, target: null })
      const messages = [...(yield* Fiber.join(listening))]
      expect(messages).toEqual([
        ReviewMessage.MovedLineDrag({ ref: dragOldRef(2) }),
        ReviewMessage.ReleasedLineDrag({ to: newRef(2), overPressedButton: false }),
      ])
    }),
  )

  it.effect('keeps the column on move and release over an empty half in both directions', () =>
    Effect.gen(function* () {
      const cases = [
        {
          rows: [
            new FakeRow(dragOldRef(1), 0, 20, { left: 0, right: 100 }),
            new FakeRow(newRef(1), 0, 20, { left: 100, right: 200 }),
            new FakeRow(dragOldRef(2), 20, 40, { left: 0, right: 100 }),
            new FakeRow(dragOldRef(3), 40, 60, { left: 0, right: 100 }),
          ],
          from: newRef(1),
          x: 150,
          y: 50,
          moved: [],
          released: newRef(1),
        },
        {
          rows: [
            new FakeRow(dragOldRef(1), 0, 20, { left: 0, right: 100 }),
            new FakeRow(newRef(1), 0, 20, { left: 100, right: 200 }),
            new FakeRow(newRef(2), 20, 40, { left: 100, right: 200 }),
            new FakeRow(newRef(3), 40, 60, { left: 100, right: 200 }),
          ],
          from: dragOldRef(1),
          x: 20,
          y: 50,
          moved: [],
          released: dragOldRef(1),
        },
        {
          rows: [
            new FakeRow(dragOldRef(1), 0, 20, { left: 0, right: 100 }),
            new FakeRow(newRef(1), 0, 20, { left: 100, right: 200 }),
            new FakeRow(newRef(2), 20, 40, { left: 100, right: 200 }),
            new FakeRow(newRef(3), 40, 60, { left: 100, right: 200 }),
          ],
          from: dragOldRef(1),
          x: 20,
          y: 30,
          moved: [],
          released: dragOldRef(1),
        },
        {
          rows: [
            new FakeRow(dragOldRef(1), 0, 20, { left: 0, right: 100 }),
            new FakeRow(newRef(1), 0, 20, { left: 100, right: 200 }),
            new FakeRow(dragOldRef(2), 20, 40, { left: 0, right: 100 }),
            new FakeRow(dragOldRef(3), 40, 60, { left: 0, right: 100 }),
          ],
          from: dragOldRef(3),
          x: 150,
          y: 30,
          moved: [newRef(1)],
          released: newRef(1),
        },
      ]
      for (const trial of cases) {
        const hunk = new FakeHunk(trial.rows)
        const button = new FakeButton(diffLineKey(path, trial.from), hunk)
        const document = new FakeDocument([button], () => button)
        const window = new FakeTarget()
        vi.stubGlobal('document', document)
        vi.stubGlobal('window', window)
        rememberLineDragStart(diffLineKey(path, trial.from), trial.x, 10)
        const listening = yield* lineDragStream({ path, from: trial.from }).pipe(
          Stream.take(trial.moved.length + 1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.yieldNow
        document.dispatch('pointermove', { pointerType: 'mouse', clientX: trial.x, clientY: trial.y })
        document.dispatch('pointerup', { pointerType: 'mouse', clientX: trial.x, clientY: trial.y, target: null })
        const messages = [...(yield* Fiber.join(listening))]
        const expected: Array<ReviewMessage> = trial.moved.map(ref => ReviewMessage.MovedLineDrag({ ref }))
        expected.push(ReviewMessage.ReleasedLineDrag({ to: trial.released, overPressedButton: false }))
        expect(messages).toEqual(expected)
      }
    }),
  )
})
