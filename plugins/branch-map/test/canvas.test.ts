// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { type Branch, type BranchMapSnapshot, liveStates } from '../src/contracts.ts'
import { labelRoomOf } from '../src/labels.ts'
import { clampCamera, frame, layoutBranches, mapMargins, orient, type Orientation, type Point, toScreen } from '../src/layout.ts'
import { type Edge, encodeView, repoKey } from '../src/opening.ts'
import { attachCanvas, type CanvasEvent, type CanvasInput } from '../src/ui/canvas.ts'

/**
 * The branch map canvas: the off-screen chips of the live side sit in the two outer corners of that side, the canvas
 * keeps the whole panel, and Fit frames that whole viewport rather than an inset plot.
 */

const hour = 3_600_000
const now = 10 * hour
const root = '/repo'
const width = 980
const height = 660
const edges: ReadonlyArray<Edge> = ['left', 'right', 'top', 'bottom']

const branchAt = (id: string, state: Branch['state'], forkAt: number, tipAt: number): Branch => ({
  id,
  name: id,
  kind: 'bookmark',
  parent: null,
  forkAt,
  tipAt,
  state,
  thread: null,
  question: null,
  revisions: [],
})

const branch = (id: string, state: Branch['state'], forkHours: number, tipHours: number): Branch =>
  branchAt(id, state, now - forkHours * hour, now - tipHours * hour)

const snapshotAt = (branches: ReadonlyArray<Branch>, readAt: number): BranchMapSnapshot => ({
  root,
  trunk: 'main',
  trunkCommit: null,
  trunkSync: null,
  branches: [...branches],
  sources: [],
  truncated: false,
  windowDays: 14,
  readAt,
})

const snapshotOf = (branches: ReadonlyArray<Branch>): BranchMapSnapshot => snapshotAt(branches, now)

/** A local wall-clock time, so the day markers read the same in every timezone. */
const localAt = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime()

const daySnapshot = () => {
  const at = localAt(16, 14, 30)
  return snapshotAt(
    [
      branchAt('today', 'working', localAt(16, 9), localAt(16, 13)),
      branchAt('yesterday', 'idle', localAt(15, 10), localAt(15, 12)),
      branchAt('older', 'idle', localAt(14, 11), localAt(14, 13)),
    ],
    at,
  )
}

const inputFor = (
  snapshot: BranchMapSnapshot,
  orientation: CanvasInput['orientation'],
  savedCamera?: { readonly k: number; readonly x: number; readonly y: number },
): CanvasInput => ({
  snapshot,
  orientation,
  selected: '',
  filter: '',
  request: { kind: 'none', id: '', nonce: 0 },
  saved:
    savedCamera === undefined
      ? ''
      : encodeView({ camera: savedCamera, at: snapshot.readAt, orientation: orientation === 'auto' ? 'landscape' : orientation, repo: repoKey(snapshot.root) }),
})

const layoutOf = (snapshot: BranchMapSnapshot) =>
  layoutBranches(
    snapshot.branches.map(each => ({ id: each.id, parent: each.parent, forkAt: each.forkAt, tipAt: each.tipAt, live: liveStates.has(each.state) })),
  )

/** The margins the canvas keeps for this snapshot's names. */
const marginsOf = (snapshot: BranchMapSnapshot, orientation: Orientation, viewport = { width, height }) =>
  mapMargins({ orientation, viewport, labelRoom: labelRoomOf(snapshot.branches.map(each => each.name)) })

const tipOf = (snapshot: BranchMapSnapshot, id: string): Point => {
  const segment = layoutOf(snapshot).segments.get(id)
  if (segment === undefined) throw new Error(`no segment for ${id}`)
  return [segment.x1, segment.y1]
}

const cameraAt = (orientation: Orientation, point: Point, target: Point, k = 1) => {
  const [ox, oy] = orient(orientation, point)
  return { k, x: target[0] - ox * k, y: target[1] - oy * k }
}

const expectedCorner = {
  landscape: { left: 'start', top: 'start', right: 'end', bottom: 'end' },
  portrait: { top: 'start', left: 'start', bottom: 'end', right: 'end' },
} as const satisfies Record<Orientation, Record<Edge, 'start' | 'end'>>

const expectedPlace = {
  landscape: {
    start: { top: '8px', right: '', bottom: '', left: '8px' },
    end: { top: '8px', right: '8px', bottom: '', left: '' },
  },
  portrait: {
    start: { top: '8px', right: '', bottom: '', left: '8px' },
    end: { top: '', right: '', bottom: '8px', left: '8px' },
  },
} as const satisfies Record<Orientation, Record<'start' | 'end', Record<'top' | 'right' | 'bottom' | 'left', string>>>

const targetFor = {
  left: [-120, height / 2],
  right: [width + 120, height / 2],
  top: [width / 2, -120],
  bottom: [width / 2, height + 120],
} as const satisfies Record<Edge, Point>

const arrowFor = { left: '◀', right: '▶', top: '▲', bottom: '▼' } as const satisfies Record<Edge, string>

const setGlobal = <A>(name: string, value: A) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return () => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, name)
      return
    }
    Object.defineProperty(globalThis, name, descriptor)
  }
}

const mount = (input: CanvasInput, box: { readonly width: number; readonly height: number } = { width, height }) => {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 1
  const restoreRaf = setGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  const restoreCancel = setGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id)
  })
  const observers: Array<() => void> = []
  const restoreResize = setGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        observers.push(callback)
      }
      observe() {}
      disconnect() {}
    },
  )
  const flush = (at: number) => {
    for (let round = 0; round < 8; round++) {
      if (frames.size === 0) return
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(at)
    }
  }
  const host = document.createElement('div')
  document.body.append(host)
  const events: Array<CanvasEvent> = []
  const canvas = attachCanvas(host, input, event => events.push(event))
  const viewport = host.querySelector<HTMLElement>('[data-branch-map-viewport]')
  if (viewport === null) throw new Error('the canvas drew no viewport')
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: box.width })
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: box.height })
  const update = (next: CanvasInput, at = performance.now()) => {
    canvas.update(next)
    flush(at)
  }
  update(input)
  /** The panel gives the canvas a new size, as a drawer opening beside or below it does. */
  const resize = (next: { readonly width: number; readonly height: number }, at = performance.now()) => {
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: next.width })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: next.height })
    for (const observer of observers) observer()
    flush(at)
  }
  return {
    host,
    viewport,
    events,
    update,
    flush,
    resize,
    detach: () => {
      canvas.detach()
      host.remove()
      restoreResize()
      restoreCancel()
      restoreRaf()
    },
  }
}

const withCanvas = <A>(input: CanvasInput, use: (mounted: ReturnType<typeof mount>) => A, box?: { readonly width: number; readonly height: number }): A => {
  const mounted = mount(input, box)
  try {
    return use(mounted)
  } finally {
    mounted.detach()
  }
}

const layersOf = (host: HTMLElement) => [...host.querySelectorAll<HTMLDivElement>('[data-branch-map-chips]')]

/** The camera the world layer draws with: portrait turns the world a quarter, so its zoom is the matrix's length. */
const cameraOf = (host: HTMLElement) => {
  const match = /matrix\(([^)]+)\)/u.exec(host.querySelector<SVGGElement>('svg g[transform]')?.getAttribute('transform') ?? '')
  const matrix = (match?.[1] ?? '').split(' ').map(Number)
  return { k: Math.hypot(matrix[0] ?? 0, matrix[1] ?? 0), x: matrix[4] ?? 0, y: matrix[5] ?? 0 }
}

/** Drags the map by `to`, from a press in its middle, far past wherever its limits stop it. */
const dragTo = (viewport: HTMLElement, to: Point, flush: (at: number) => void) => {
  viewport.dispatchEvent(new PointerEvent('pointerdown'))
  viewport.dispatchEvent(new PointerEvent('pointermove', { clientX: to[0], clientY: to[1] }))
  viewport.dispatchEvent(new PointerEvent('pointerup'))
  flush(performance.now())
}

/** A branch's label as the map drew it: its whole text, and the four corners of its plate on screen. */
const labelAt = (host: HTMLElement, name: string) => {
  const text = [...host.querySelectorAll('svg g[transform] > text')].find(each => each.textContent?.startsWith(name.slice(0, 8)))
  if (text === undefined) return undefined
  const group = text.parentElement
  const rect = group?.querySelector('rect')
  const transform = group?.getAttribute('transform') ?? ''
  const [, tx = '0', ty = '0'] = /translate\(([^,]+),([^)]+)\)/u.exec(transform) ?? []
  const radians = (Number(/rotate\(([^)]+)\)/u.exec(transform)?.[1] ?? 0) * Math.PI) / 180
  const [x = 0, y = 0, width = 0, height = 0] = ['x', 'y', 'width', 'height'].map(attribute => Number(rect?.getAttribute(attribute)))
  const corners = [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ].map(([cx = 0, cy = 0]) => ({
    x: Number(tx) + cx * Math.cos(radians) - cy * Math.sin(radians),
    y: Number(ty) + cx * Math.sin(radians) + cy * Math.cos(radians),
  }))
  return { text: text.textContent ?? '', corners }
}

/** Whether a name is drawn whole (a name cut at the screen's edge ends with an ellipsis) with its plate on the screen. */
const showsWhole = (host: HTMLElement, name: string, box: { readonly width: number; readonly height: number }) => {
  const label = labelAt(host, name)
  if (label === undefined || !label.text.startsWith(name)) return false
  return label.corners.every(corner => corner.x >= -1 && corner.x <= box.width + 1 && corner.y >= -1 && corner.y <= box.height + 1)
}

const assertFullCanvas = (viewport: HTMLElement) => {
  assert.strictEqual(viewport.style.position, 'absolute')
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const value = viewport.style[side]
    assert.isTrue(value === '' || value === '0' || value === '0px', `the canvas viewport is inset by ${side}=${value}`)
  }
}

describe('the branch map edge chips', () => {
  it('anchor to the two outer corners of the live side, in both orientations and after a reorientation', () => {
    const snapshot = snapshotOf([branch('only', 'working', 3, 2)])
    withCanvas(inputFor(snapshot, 'landscape'), ({ host, update }) => {
      for (const orientation of ['landscape', 'portrait'] as const) {
        if (orientation === 'portrait') update(inputFor(snapshot, orientation))
        const layers = layersOf(host)
        assert.deepStrictEqual(layers.map(layer => layer.dataset['branchMapChips']).toSorted(), ['end', 'start'])
        for (const layer of layers) {
          const corner = layer.dataset['branchMapChips'] === 'end' ? 'end' : 'start'
          const place = expectedPlace[orientation][corner]
          for (const side of ['top', 'right', 'bottom', 'left'] as const) {
            assert.strictEqual(layer.style[side], place[side], `${orientation} ${corner} ${side}`)
          }
        }
      }
    })
  })

  it('flies to an edge label on click but not drag while details are open', () => {
    const snapshot = snapshotOf([branch('only', 'working', 3, 2)])
    const camera = cameraAt('landscape', tipOf(snapshot, 'only'), targetFor.left)
    withCanvas({ ...inputFor(snapshot, 'landscape', camera), selected: 'only' }, ({ host, flush }) => {
      const button = host.querySelector<HTMLButtonElement>('[data-branch-map-chip]')
      assert.isNotNull(button)
      const transform = () => host.querySelector('svg g[transform]')?.getAttribute('transform')
      const before = transform()
      button.dispatchEvent(new PointerEvent('pointerdown'))
      button.dispatchEvent(new PointerEvent('pointermove', { clientX: 10 }))
      button.dispatchEvent(new MouseEvent('click', { detail: 1 }))
      flush(performance.now() + 500)
      assert.equal(transform(), before)
      button.click()
      flush(performance.now() + 500)
      assert.notEqual(transform(), before)
    })
  })

  it('zooms a grouped pill on click but not drag while details are open', () => {
    const snapshot = snapshotOf(Array.from({ length: 100 }, (_, index) => branch(String(index), 'working', 3, 2)))
    withCanvas({ ...inputFor(snapshot, 'landscape'), selected: '0' }, ({ host, viewport, flush }) => {
      const pill = host.querySelector('[data-pill]')
      assert.isNotNull(pill)
      const transform = () => host.querySelector('svg g[transform]')?.getAttribute('transform')
      const before = transform()
      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      viewport.dispatchEvent(new PointerEvent('pointermove', { clientX: 10 }))
      viewport.dispatchEvent(new PointerEvent('pointerup'))
      flush(performance.now())
      assert.equal(transform(), before)
      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      viewport.dispatchEvent(new PointerEvent('pointerup'))
      flush(performance.now())
      assert.notEqual(transform(), before)
    })
  })

  it('puts every edge chip in the corner of its live side, keeps its edge and arrow, and leaves the canvas full', () => {
    for (const orientation of ['landscape', 'portrait'] as const)
      for (const edge of edges) {
        const snapshot = snapshotOf([branch('only', 'working', 3, 2)])
        const camera = cameraAt(orientation, tipOf(snapshot, 'only'), targetFor[edge])
        withCanvas(inputFor(snapshot, orientation, camera), ({ host, viewport }) => {
          assertFullCanvas(viewport)
          const button = host.querySelector<HTMLButtonElement>(`[data-branch-map-chip="${edge}:working"]`)
          assert.isNotNull(button, `${orientation} ${edge} chip`)
          assert.strictEqual(button?.dataset['branchMapChip'], `${edge}:working`)
          assert.isTrue(button?.textContent?.startsWith(`${arrowFor[edge]} 1 working`), `${orientation} ${edge} label is ${button?.textContent}`)
          const layer = button?.closest<HTMLDivElement>('[data-branch-map-chips]')
          assert.strictEqual(layer?.dataset['branchMapChips'], expectedCorner[orientation][edge], `${orientation} ${edge} corner`)
          assert.strictEqual(button?.closest('[data-branch-map-chips]')?.querySelectorAll('[data-branch-map-chip]').length, 1)
        })
      }
  })

  it('never selects text in the canvas, so a drag or click picks nothing', () => {
    const snapshot = snapshotOf([branch('only', 'working', 3, 2)])
    withCanvas(inputFor(snapshot, 'landscape'), ({ viewport }) => {
      assert.strictEqual(viewport.style.userSelect, 'none')
    })
  })

  it('always draws the day ruler, and marks main only at midnight with no day names on it', () => {
    const snapshot = daySnapshot()
    const view = cameraAt('landscape', [0, 0], [width / 2, height / 2], 5)
    withCanvas(inputFor(snapshot, 'landscape', view), ({ host }) => {
      const labels = [...host.querySelectorAll('[data-day-label="ruler"]')].map(element => element.textContent ?? '')
      assert.isNotNull(host.querySelector('[data-day-ruler]'))
      assert.isAbove(host.querySelectorAll('[data-day-midnight]').length, 0)
      assert.isAbove(host.querySelectorAll('[data-day-notch="midnight"]').length, 0)
      assert.strictEqual(host.querySelectorAll('[data-day-notch="noon"]').length, 0)
      assert.strictEqual(host.querySelectorAll('[data-day-label="onMain"]').length, 0)
      assert.isTrue(labels.some(text => text.includes('Today · Dec 16')))
      assert.isTrue(labels.some(text => text.includes('Yesterday · Dec 15')))
    })
  })

  it('keeps the day ruler at the top edge in landscape and the left edge in portrait', () => {
    const snapshot = daySnapshot()
    for (const orientation of ['landscape', 'portrait'] as const)
      withCanvas(inputFor(snapshot, orientation, cameraAt(orientation, [0, 0], [width / 2, height / 2], 5)), ({ host }) => {
        const ruler = host.querySelector('[data-day-ruler]')
        assert.isNotNull(ruler, `${orientation} ruler`)
        assert.strictEqual(ruler?.getAttribute('width'), orientation === 'portrait' ? '124' : String(width))
        assert.strictEqual(ruler?.getAttribute('height'), orientation === 'portrait' ? String(height) : '28')
        assert.isTrue(
          [...host.querySelectorAll('[data-day-label="ruler"]')].some(element => (element.textContent ?? '').includes('Today · Dec 16')),
          `${orientation} names today`,
        )
      })
  })

  const details = {
    ...inputFor(snapshotOf([branch('live', 'working', 3, 2), branch('next', 'question', 5, 1)]), 'landscape'),
    selected: 'live',
  }
  for (const [action, id] of [
    ['switch', 'next'],
    ['close', ''],
    ['next waiting', 'next'],
  ] as const) {
    it(`allows ${action} with details open`, () => {
      withCanvas(details, ({ viewport, events }) => {
        if (action === 'next waiting') viewport.dispatchEvent(new KeyboardEvent('keydown', { key: 'n' }))
        else {
          const target = id === '' ? viewport : viewport.querySelector('[data-hit="next"]')
          assert.isNotNull(target)
          target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          viewport.dispatchEvent(new PointerEvent('pointerup'))
        }
        assert.deepEqual(
          events.filter(event => event._tag === 'Selected'),
          [{ _tag: 'Selected', id }],
        )
      })
    })
  }

  for (const alreadyOpen of [true, false]) {
    it(`discards a drag without selecting when details ${alreadyOpen ? 'are open' : 'open mid-drag'}`, () => {
      withCanvas({ ...details, selected: alreadyOpen ? 'live' : '' }, ({ host, viewport, update, events, flush }) => {
        const transform = () => host.querySelector('svg g[transform]')?.getAttribute('transform')
        const before = transform()
        viewport.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' }))
        if (!alreadyOpen) update(details)
        viewport.dispatchEvent(new PointerEvent('pointermove', { clientX: 50, clientY: 40 }))
        viewport.dispatchEvent(new PointerEvent('pointerup'))
        flush(performance.now())
        assert.equal(transform(), before)
        assert.deepEqual(
          events.filter(event => event._tag === 'Selected'),
          [],
        )
      })
    })
  }

  it('holds the camera through drawer gestures and restores zoom on close', () => {
    const input = inputFor(snapshotOf([branch('live', 'working', 3, 2)]), 'landscape')
    withCanvas(input, ({ host, viewport, flush, update }) => {
      const zoom = () => {
        viewport.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -40 }))
        flush(performance.now())
      }
      update({ ...input, selected: 'live' })
      const transform = () => host.querySelector('svg g[transform]')?.getAttribute('transform')
      const before = transform()
      zoom()
      viewport.dispatchEvent(new KeyboardEvent('keydown', { key: '+' }))
      flush(performance.now())
      assert.deepEqual(transform(), before)
      update(input)
      assert.deepEqual(transform(), before)
      zoom()
      assert.notDeepEqual(transform(), before)
    })
  })

  it('stops a wheel pan or zoom-out at the map instead of drifting into empty space', () => {
    const snapshot = snapshotOf([branch('live', 'working', 3, 2), branch('parked', 'idle', 4, 1)])
    const layout = layoutOf(snapshot)
    const margins = marginsOf(snapshot, 'landscape')
    const fitted = frame('landscape', { width, height }, layout.bounds, margins)
    withCanvas(inputFor(snapshot, 'landscape', fitted), ({ host, viewport, flush }) => {
      const transform = () => {
        const match = /matrix\(([^)]+)\)/.exec(host.querySelector<SVGGElement>('svg g[transform]')?.getAttribute('transform') ?? '')
        const matrix = (match?.[1] ?? '').split(' ').map(Number)
        return { k: matrix[0] ?? 0, x: matrix[4] ?? 0, y: matrix[5] ?? 0 }
      }
      const wheel = (init: WheelEventInit) => {
        viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init }))
        flush(performance.now())
      }
      const before = transform()
      wheel({ deltaX: 100_000 })
      const pannedLeft = transform()
      const expected = clampCamera('landscape', { width, height }, layout.bounds, { ...before, x: before.x - 100_000 }, margins)
      assert.closeTo(pannedLeft.x, expected.x, 1e-6, 'a pan stops at the map')
      assert.closeTo(pannedLeft.y, expected.y, 1e-6)
      assert.isAbove(pannedLeft.x, -width, 'a pan stops at the map')
      wheel({ deltaY: 5_000, ctrlKey: true })
      assert.closeTo(transform().k, fitted.k, 1e-6, 'a zoom-out stops at the whole map')
    })
  })

  it('turns an auto map to portrait in a panel taller than wide and to landscape in a wide one', () => {
    const snapshot = snapshotOf([branch('live', 'working', 3, 2), branch('parked', 'idle', 4, 1)])
    const axes = (host: HTMLElement) => {
      const match = /matrix\(([^)]+)\)/.exec(host.querySelector<SVGGElement>('svg g[transform]')?.getAttribute('transform') ?? '')
      const matrix = (match?.[1] ?? '').split(' ').map(Number)
      // Time runs along screen x in landscape (a ≠ 0) and up screen y in portrait (a = 0, b < 0).
      return { a: matrix[0] ?? Number.NaN, b: matrix[1] ?? Number.NaN }
    }
    withCanvas(
      inputFor(snapshot, 'auto'),
      ({ host }) => {
        const { a, b } = axes(host)
        assert.closeTo(a, 0, 1e-9, 'a sidebar-shaped panel draws portrait')
        assert.isBelow(b, 0)
      },
      { width: 380, height: 760 },
    )
    withCanvas(inputFor(snapshot, 'auto'), ({ host }) => assert.isAbove(axes(host).a, 0, 'a wide panel draws landscape'))
    withCanvas(inputFor(snapshot, 'landscape'), ({ host }) => assert.isAbove(axes(host).a, 0, 'a pick wins over the shape'), { width: 380, height: 760 })
  })

  it('names main as a badge with where it stands against its remote, and says nothing when that is unknown', () => {
    const snapshot = daySnapshot()
    const syncOf = (host: HTMLElement) => host.querySelector('[data-trunk-sync]')?.textContent ?? null
    for (const orientation of ['landscape', 'portrait'] as const) {
      withCanvas(inputFor({ ...snapshot, trunkSync: { remote: 'main@origin', ahead: 1, behind: 3, at: null, remoteAt: null } }, orientation), ({ host }) => {
        assert.strictEqual(host.querySelector('[data-trunk-badge]')?.textContent, 'main')
        assert.strictEqual(syncOf(host), '↑1 ↓3 main@origin')
      })
    }
    withCanvas(inputFor({ ...snapshot, trunkSync: { remote: 'main@origin', ahead: 0, behind: 0, at: null, remoteAt: null } }, 'landscape'), ({ host }) =>
      assert.strictEqual(syncOf(host), '= main@origin'),
    )
    withCanvas(inputFor(snapshot, 'landscape'), ({ host }) => {
      assert.isNotNull(host.querySelector('[data-trunk-badge]'))
      assert.isNull(syncOf(host))
    })
  })

  it('puts main and main@origin where their heads sit on main, and one chip when they are the same revision', () => {
    const snapshot = daySnapshot()
    const view = cameraAt('landscape', [0, 0], [width / 2, height / 2], 1)
    const chipAt = (host: HTMLElement, head: 'local' | 'remote') => {
      const rect = host.querySelector(`[data-trunk-badge="${head}"] rect`)
      if (rect === null) return null
      return { x: Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) / 2, y: Number(rect.getAttribute('y')) }
    }
    const behind = { remote: 'main@origin', ahead: 0, behind: 2, at: localAt(15, 11), remoteAt: localAt(16, 12) }
    withCanvas(inputFor({ ...snapshot, trunkSync: behind }, 'landscape', view), ({ host }) => {
      const local = chipAt(host, 'local')
      const remote = chipAt(host, 'remote')
      assert.isNotNull(local)
      assert.isNotNull(remote)
      assert.strictEqual(host.querySelector('[data-trunk-badge="remote"]')?.textContent, 'main@origin')
      assert.isBelow(local?.x ?? 0, remote?.x ?? 0, 'local main sits older on main than the remote it is behind')
      assert.strictEqual(host.querySelector('[data-trunk-sync]')?.textContent, '↓2')
    })
    withCanvas(inputFor({ ...snapshot, trunkSync: behind }, 'portrait', cameraAt('portrait', [0, 0], [width / 2, height / 2], 1)), ({ host }) =>
      assert.isAbove(chipAt(host, 'local')?.y ?? 0, chipAt(host, 'remote')?.y ?? 0, 'time runs up in portrait'),
    )
    const same = { remote: 'main@origin', ahead: 0, behind: 0, at: localAt(16, 12), remoteAt: localAt(16, 12) }
    withCanvas(inputFor({ ...snapshot, trunkSync: same }, 'landscape', view), ({ host }) => {
      assert.isNotNull(chipAt(host, 'local'))
      assert.isNull(chipAt(host, 'remote'))
      assert.strictEqual(host.querySelector('[data-trunk-sync]')?.textContent, '= main@origin')
    })
  })

  it('keeps the names of main, its remote and the parked side clear of each other and inside a phone', () => {
    const snapshot = daySnapshot()
    const boxesOf = (host: HTMLElement) => {
      const boxes = new Map<string, { left: number; right: number; top: number; bottom: number }>()
      for (const head of ['local', 'remote'] as const) {
        const rect = host.querySelector(`[data-trunk-badge="${head}"] rect`)
        if (rect === null) throw new Error(`no ${head} chip`)
        const [x = 0, y = 0, w = 0, h = 0] = ['x', 'y', 'width', 'height'].map(name => Number(rect.getAttribute(name)))
        boxes.set(head, { left: x, right: x + w, top: y, bottom: y + h })
      }
      const words = [...host.querySelectorAll('svg text')]
      const parked = words.find(text => text.textContent?.startsWith('inactive'))
      const sync = host.querySelector('[data-trunk-sync]')
      if (parked === undefined || sync === null) throw new Error('no inactive label or no count')
      for (const [name, text] of [
        ['parked', parked],
        ['sync', sync],
      ] as const) {
        const [x, y] = [Number(text.getAttribute('x')), Number(text.getAttribute('y'))]
        // jsdom has no text metrics: 6 px a character is under what the 11 px font draws.
        boxes.set(name, { left: x, right: x + (text.textContent?.length ?? 0) * 6, top: y - 8, bottom: y + 2 })
      }
      return boxes
    }
    const clear = (host: HTMLElement, where: string) => {
      const boxes = [...boxesOf(host)]
      for (const [index, [name, a]] of boxes.entries())
        for (const [other, b] of boxes.slice(index + 1))
          assert.isFalse(a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom, `${where}: ${name} covers ${other}`)
    }
    const now = localAt(16, 14, 30)
    const minutes = 60_000
    const syncs = [
      { remote: 'main@origin', ahead: 0, behind: 2, at: now - 30 * minutes, remoteAt: now - 20 * minutes },
      { remote: 'main@origin', ahead: 2, behind: 0, at: now - 20 * minutes, remoteAt: now - 30 * minutes },
      { remote: 'main@origin', ahead: 0, behind: 2, at: now - 300 * minutes, remoteAt: now - 5 * minutes },
    ]
    const phone = { width: 390, height: 760 }
    for (const [index, trunkSync] of syncs.entries()) {
      withCanvas(inputFor({ ...snapshot, trunkSync }, 'landscape'), ({ host }) => clear(host, `landscape ${index}`))
      withCanvas(
        inputFor({ ...snapshot, trunkSync }, 'portrait'),
        ({ host }) => {
          clear(host, `phone ${index}`)
          for (const name of ['local', 'remote', 'sync'])
            assert.isAtMost(boxesOf(host).get(name)?.right ?? Infinity, phone.width, `phone ${index}: ${name} is cut off`)
        },
        phone,
      )
    }
  })

  it('shortens a name at its end before the edge of a phone cuts its start, and hides it when only a few pixels are left', () => {
    const name = 'agent-web-ux-enter-sends'
    const phone = { width: 390, height: 760 }
    for (const state of ['working', 'idle'] as const) {
      const snapshot = snapshotOf([branch(name, state, 3, 2)])
      const live = state === 'working'
      const drawn = (room: number) => {
        const target: Point = [live ? room : phone.width - room, 380]
        return withCanvas(
          inputFor(snapshot, 'portrait', cameraAt('portrait', tipOf(snapshot, name), target, 3)),
          ({ host, viewport, events }) => {
            const label = [...host.querySelectorAll('svg g[transform] > text')].find(text => /\b2h$/u.test(text.textContent ?? ''))
            const hit = host.querySelector(`[data-hit="${name}"]`)
            if (hit === null) throw new Error('the branch cannot be tapped')
            hit.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
            viewport.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
            assert.deepStrictEqual(events.at(-1), { _tag: 'Selected', id: name }, `${state}, ${room} px: a tap opens the details, which name it`)
            return label?.textContent ?? ''
          },
          phone,
        )
      }
      assert.strictEqual(drawn(260), `${name} 2h`, `${state}: a name with room is whole`)
      const short = /^(.+)… 2h$/u.exec(drawn(180))?.[1] ?? ''
      assert.isTrue(short.length >= 12 && name.startsWith(short), `${state}: keeps its start and its age, got "${short}"`)
      // 7.7 px a letter is the widest a bold branch name drew on a phone picture.
      assert.isAtMost(12 + (short.length + 1) * 7.7 + 3 * 6.2, 180, `${state}: the short name still reaches the edge`)
      assert.match(drawn(90), /^agen.*… 2h$/u, `${state}: a few letters are left`)
      assert.strictEqual(drawn(28), '', `${state}: too little room shows no name`)
    }
  })

  it('keeps the open branch on screen when its details take the lower half of a phone', () => {
    const snapshot = snapshotOf([branch('open', 'working', 3, 2), branch('other', 'idle', 4, 1)])
    const segment = layoutOf(snapshot).segments.get('open')
    if (segment === undefined) throw new Error('no segment for open')
    const middle: Point = [(segment.x0 + segment.x1) / 2, (segment.y0 + segment.y1) / 2]
    const phone = { width: 390, height: 800 }
    const start = { ...inputFor(snapshot, 'portrait', cameraAt('portrait', middle, [195, 700], 1)), selected: 'open' }
    withCanvas(
      start,
      ({ host, resize }) => {
        const middleOnScreen = () => {
          const match = /matrix\(([^)]+)\)/.exec(host.querySelector<SVGGElement>('svg g[transform]')?.getAttribute('transform') ?? '')
          const matrix = (match?.[1] ?? '').split(' ').map(Number)
          return toScreen('portrait', { k: matrix[0] ?? 0, x: matrix[4] ?? 0, y: matrix[5] ?? 0 }, middle)
        }
        assert.isAbove(middleOnScreen()[1], 400, 'the branch starts below where the shrunk map ends')
        resize({ width: 390, height: 400 }, performance.now() + 1000)
        const [x, y] = middleOnScreen()
        assert.isTrue(x > 0 && x < 390 && y > 0 && y < 400, `the open branch is at ${x},${y} in a 390×400 map`)
      },
      phone,
    )
  })

  it('never shows less on Fit than on opening while the parked branches are hidden, on a wide panel and a phone', () => {
    const live = ['Choose the queue colour', 'Fix the title change', 'Lead whose subagent works', 'Read the old notes']
    const snapshot = snapshotOf(live.map((name, index) => branch(name, index === 0 ? 'question' : 'working', 1 + index, 0.1 * (index + 1))))
    const camera = (host: HTMLElement) => /matrix\(([^)]+)\)/.exec(host.querySelector('svg g[transform]')?.getAttribute('transform') ?? '')?.[1]
    for (const [orientation, box] of [
      ['landscape', { width: 760, height: 560 }],
      ['portrait', { width: 390, height: 640 }],
    ] as const)
      withCanvas(
        inputFor(snapshot, orientation),
        ({ host, update }) => {
          const opened = camera(host)
          assert.isDefined(opened)
          update({ ...inputFor(snapshot, orientation), request: { kind: 'zoomOut', id: '', nonce: 1 } }, performance.now() + 1000)
          assert.notStrictEqual(camera(host), opened, 'zoomed out by hand')
          update({ ...inputFor(snapshot, orientation), request: { kind: 'fit', id: '', nonce: 2 } }, performance.now() + 2000)
          assert.strictEqual(camera(host), opened, `Fit returns to the opening view in ${orientation}`)
        },
        box,
      )
  })

  it('keeps Fit framing the whole viewport, not a gutter inset', () => {
    const snapshot = snapshotOf([branch('live', 'working', 3, 2), branch('parked', 'idle', 4, 1)])
    const layout = layoutOf(snapshot)
    withCanvas(inputFor(snapshot, 'landscape', { k: 0.4, x: 0, y: 0 }), ({ host, viewport, update }) => {
      assertFullCanvas(viewport)
      const base = inputFor(snapshot, 'landscape', { k: 0.4, x: 0, y: 0 })
      update({ ...base, request: { kind: 'fit', id: '', nonce: 1 } }, performance.now() + 1000)
      const world = host.querySelector<SVGGElement>('svg g[transform]')
      const match = /matrix\(([^)]+)\)/.exec(world?.getAttribute('transform') ?? '')
      if (match === null) throw new Error('the world has no transform')
      const matrix = (match[1] ?? '').split(' ').map(Number)
      assert.strictEqual(matrix.length, 6)
      const fitted = frame('landscape', { width, height }, layout.bounds, marginsOf(snapshot, 'landscape'))
      assert.closeTo(matrix[0] ?? 0, fitted.k, 1e-6, 'Fit zoom frames the whole canvas')
      assert.closeTo(matrix[4] ?? 0, fitted.x, 1e-6, 'Fit centre frames the whole canvas')
      assert.closeTo(matrix[5] ?? 0, fitted.y, 1e-6, 'Fit height frames the whole canvas')
      const inset = frame('landscape', { width: width - 288, height: height - 72 }, layout.bounds, marginsOf(snapshot, 'landscape'))
      assert.isTrue(Math.abs((matrix[4] ?? 0) - inset.x) > 1e-3, 'Fit must not use a gutter-inset viewport')
    })
  })

  it('reopens a view saved against an older map on the map, not on empty space beside it', () => {
    const snapshot = snapshotOf([branch('live', 'working', 3, 2), branch('parked', 'idle', 4, 1)])
    withCanvas(inputFor(snapshot, 'landscape', { k: 1, x: -40_000, y: -40_000 }), ({ host }) => {
      const match = /matrix\(([^)]+)\)/.exec(host.querySelector<SVGGElement>('svg g[transform]')?.getAttribute('transform') ?? '')
      const matrix = (match?.[1] ?? '').split(' ').map(Number)
      const [x, y] = toScreen('landscape', { k: matrix[0] ?? 0, x: matrix[4] ?? 0, y: matrix[5] ?? 0 }, tipOf(snapshot, 'live'))
      assert.isTrue(x > 0 && x < width && y > 0 && y < height, `the live tip is at ${x},${y} in a ${width}×${height} map`)
    })
  })
})

describe('the branch map drag limits', () => {
  const workspace = 'agent-web-ux-enter-sends-the-message-now'
  const bookmark = 'fix/branch-map-drag-bounds'
  const longNames = snapshotOf([branch(workspace, 'working', 3, 2), branch(bookmark, 'idle', 4, 1)])
  const phone = { width: 390, height: 760 }
  const corners: ReadonlyArray<Point> = [
    [1e6, 1e6],
    [1e6, -1e6],
    [-1e6, 1e6],
    [-1e6, -1e6],
  ]

  it('lets a drag bring a long workspace name and a long bookmark name whole into view, at every zoom and on a phone', () => {
    // A parked branch is named only from 210 px of ray, so its bookmark name joins at the closer zooms.
    const zooms: ReadonlyArray<{ readonly k: number; readonly names: ReadonlyArray<string> }> = [
      { k: 1, names: [workspace] },
      { k: 1.5, names: [workspace, bookmark] },
      { k: 3, names: [workspace, bookmark] },
    ]
    for (const [orientation, box] of [
      ['landscape', { width, height }],
      ['portrait', phone],
    ] as const)
      for (const { k, names } of zooms)
        for (const name of names) {
          const tried: Array<string> = []
          let shown = false
          for (const corner of corners) {
            shown ||= withCanvas(
              inputFor(longNames, orientation, { k, x: 300, y: 300 }),
              ({ host, viewport, flush }) => {
                dragTo(viewport, corner, flush)
                const label = labelAt(host, name)
                tried.push(label === undefined ? 'not drawn' : `${label.text} at ${label.corners[0]?.x.toFixed(0)},${label.corners[0]?.y.toFixed(0)}`)
                return showsWhole(host, name, box)
              },
              box,
            )
          }
          assert.isTrue(shown, `${orientation} k=${k}: ${name} never shows whole there: ${tried.join('; ')}`)
        }
  })

  it('keeps the drag limits a short name had, so short labels drag as far as they always did', () => {
    const snapshot = snapshotOf([branch('live', 'working', 3, 2), branch('parked', 'idle', 4, 1)])
    const layout = layoutOf(snapshot)
    const labelRoom = labelRoomOf(snapshot.branches.map(each => each.name))
    for (const [orientation, box] of [
      ['landscape', { width, height }],
      ['portrait', phone],
    ] as const)
      withCanvas(
        inputFor(snapshot, orientation, { k: 2, x: 300, y: 300 }),
        ({ host, viewport, flush }) => {
          const margins = mapMargins({ orientation, viewport: box, labelRoom })
          const reach = mapMargins({ orientation, viewport: box, labelRoom, share: 1 })
          for (const corner of corners) {
            dragTo(viewport, corner, flush)
            const expected = clampCamera(orientation, box, layout.bounds, { k: 2, x: corner[0], y: corner[1] }, margins, reach)
            const actual = cameraOf(host)
            assert.closeTo(actual.k, expected.k, 1e-9, `${orientation} zoom at ${corner}`)
            assert.closeTo(actual.x, expected.x, 1e-6, `${orientation} x dragged to ${corner}`)
            assert.closeTo(actual.y, expected.y, 1e-6, `${orientation} y dragged to ${corner}`)
          }
        },
        box,
      )
  })
})
