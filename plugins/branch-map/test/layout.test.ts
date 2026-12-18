import { assert, describe, it } from '@effect/vitest'
import { placeLabels, segmentDistance, type Tip } from '../src/labels.ts'
import {
  clampCamera,
  fitCap,
  frame,
  joint,
  type Layout,
  type LayoutBranch,
  layoutBranches,
  mapMargins,
  orient,
  type Point,
  ray,
  type Segment,
  toScreen,
  toWorld,
  unorient,
} from '../src/layout.ts'
import { decodeView, edgeChips, encodeView, openingView, repoKey, restoredView, type ViewBranch } from '../src/opening.ts'

const hour = 3_600_000

/**
 * A morning of agent work, shaped like the repository's own graph: two lone branches, a three-deep stack whose base has a
 * second and third child (two side units off one joint, one off a deeper joint), a stack on the parked side with a side
 * unit of its own, and a parked branch between them in time.
 */
const branch = (id: string, parent: string | null, forkHours: number, tipHours: number, live: boolean): LayoutBranch => ({
  id,
  parent,
  forkAt: forkHours * hour,
  tipAt: tipHours * hour,
  live,
})
const morning: ReadonlyArray<LayoutBranch> = [
  branch('palette-scope-chip', null, 1, 3, true),
  branch('vcs-phone', null, 2, 4, false),
  branch('land-line-queue', null, 3, 5, true),
  branch('land-line-queue-2', 'land-line-queue', 5, 9, true),
  branch('land-line-queue-3', 'land-line-queue-2', 9, 12, false),
  branch('queue-card-lines', 'land-line-queue', 5, 8, false),
  branch('edited-queue-msg', 'land-line-queue', 5.5, 6, true),
  branch('enter-sends', 'land-line-queue-2', 9, 10, false),
  branch('theme-settings', null, 4, 6, false),
  branch('theme-settings-2', 'theme-settings', 6, 7, false),
  branch('theme-dark', 'theme-settings', 6, 6.5, false),
  branch('quota-timeout', null, 7, 11, true),
]

const segmentsOf = (layout: Layout): ReadonlyArray<Segment> => [...layout.segments.values()]
const ends = (segment: Segment): readonly [Point, Point] => [
  [segment.x0, segment.y0],
  [segment.x1, segment.y1],
]
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9

describe('layoutBranches', () => {
  const layout = layoutBranches(morning)

  it('draws every branch once, at one size', () => {
    assert.strictEqual(layout.segments.size, morning.length)
    for (const segment of segmentsOf(layout)) {
      const length = Math.hypot(segment.x1 - segment.x0, segment.y1 - segment.y0)
      assert.isTrue(close(length, segment.index === 0 ? ray : ray - joint), `${segment.id} is ${length} long`)
    }
  })

  it('never lets two branches cross or touch', () => {
    const segments = segmentsOf(layout)
    for (const [i, a] of segments.entries())
      for (const b of segments.slice(i + 1)) {
        const [a0, a1] = ends(a)
        const [b0, b1] = ends(b)
        assert.isAbove(segmentDistance(a0, a1, b0, b1), 0, `${a.id} touches ${b.id}`)
      }
  })

  it('lets a bridge meet only its parent joint and its own column, and siblings only where they start', () => {
    for (const bridge of layout.bridges) {
      const a: Point = [bridge.ax, bridge.ay]
      const b: Point = [bridge.bx, bridge.ay]
      const siblings = new Set(layout.bridges.filter(other => other.from === bridge.from && other.ay === bridge.ay).map(other => other.id))
      for (const segment of segmentsOf(layout)) {
        if (segment.id === bridge.from || segment.id === bridge.id) continue
        const [s0, s1] = ends(segment)
        const distance = segmentDistance(a, b, s0, s1)
        if (siblings.has(segment.id)) {
          // A sibling's column starts on this bridge, like a metro switch: they meet at that one point only.
          assert.isAbove(segmentDistance(a, b, [s0[0], s0[1] - Math.sign(s1[1] - s0[1]) * -1], s1), 0)
          continue
        }
        assert.isAbove(distance, 0, `bridge to ${bridge.id} crosses ${segment.id}`)
      }
    }
  })

  it('continues a stack with its newest child and hangs the others off the joint as side units', () => {
    const stack = layout.units.find(unit => unit.chain[0] === 'land-line-queue')
    assert.deepStrictEqual(stack?.chain, ['land-line-queue', 'land-line-queue-2', 'land-line-queue-3'])
    const sides = layout.units.filter(unit => unit.stackedOn === 'land-line-queue')
    // Same joint: the newer one (`queue-card-lines`) continues no stack, the side units come in fork order, deeper first.
    assert.deepStrictEqual(
      sides.map(unit => unit.chain[0]),
      ['queue-card-lines', 'edited-queue-msg'],
    )
    const deeper = layout.units.find(unit => unit.chain[0] === 'enter-sends')
    assert.strictEqual(deeper?.stackedOn, 'land-line-queue-2')
    assert.strictEqual(deeper?.depth, 2 * ray)
    // Units come out depth-first: a stack's side units sit right after it, before the next stack on main.
    const order = layout.units.map(unit => unit.chain[0])
    assert.isBelow(order.indexOf('enter-sends'), order.indexOf('theme-settings'))
    assert.isBelow(order.indexOf('enter-sends'), order.indexOf('queue-card-lines'))
  })

  it('leaves main at 45° then rises perpendicular from the elbow', () => {
    for (const unit of layout.units) {
      unit.chain.forEach((id, index) => {
        const segment = layout.segments.get(id)!
        if (unit.parentUnit === null && index === 0) {
          assert.strictEqual(segment.y0, 0)
          assert.isTrue(close(Math.abs(segment.x1 - segment.x0), Math.abs(segment.y1 - segment.y0)), `${id} leaves at 45°`)
          assert.isAbove(segment.x1, segment.x0)
          return
        }
        assert.isTrue(close(segment.x0, segment.x1), `${id} stands upright`)
        assert.isAbove(Math.abs(segment.y1), Math.abs(segment.y0), `${id} rises away from main`)
      })
    }
    const base = layout.segments.get('land-line-queue')!
    const next = layout.segments.get('land-line-queue-2')!
    assert.isTrue(close(next.x0, base.x1))
    assert.isTrue(close(Math.abs(next.y0) - Math.abs(base.y1), joint), 'a joint separates two branches of a stack')
  })

  it('puts a stack with any live branch on the live side, whole, and the parked ones on the other', () => {
    for (const unit of layout.units) {
      const stack = layout.units.filter(other => other.top === unit.top)
      const live = stack.some(other => other.chain.some(id => morning.find(each => each.id === id)?.live === true))
      assert.strictEqual(unit.side, live ? -1 : 1, unit.chain[0])
    }
    assert.isBelow(layout.segments.get('land-line-queue-3')!.y1, 0, 'a parked branch in a live stack stays with its stack')
    assert.isAbove(layout.segments.get('theme-dark')!.y1, 0)
  })

  it('orders stacks along main by fork time, and keeps parallel rays a gap apart', () => {
    const roots = layout.units.filter(unit => unit.parentUnit === null)
    const forks = roots.map(unit => morning.find(each => each.id === unit.chain[0])!.forkAt)
    assert.deepStrictEqual(
      forks,
      forks.toSorted((a, b) => a - b),
    )
    for (const side of [-1, 1] as const) {
      const xs = layout.units.filter(unit => unit.side === side).map(unit => unit.x)
      xs.slice(1).forEach((x, index) => assert.isAtLeast(x - xs[index]! + 1e-9, 24))
    }
  })

  it('is deterministic whatever order the branches arrive in', () => {
    const shuffled = layoutBranches(morning.toReversed())
    assert.deepStrictEqual([...shuffled.segments.entries()].toSorted(), [...layout.segments.entries()].toSorted())
  })
})

describe('orientation', () => {
  const layout = layoutBranches(morning)
  const viewport = { width: 1280, height: 720 }

  it('runs time left to right in landscape and bottom to top in portrait, the live side up or left', () => {
    const older = layout.segments.get('palette-scope-chip')!
    const newer = layout.segments.get('quota-timeout')!
    const [landOld, landNew] = [orient('landscape', [older.x0, older.y0]), orient('landscape', [newer.x0, newer.y0])]
    assert.isBelow(landOld[0], landNew[0])
    const [portOld, portNew] = [orient('portrait', [older.x0, older.y0]), orient('portrait', [newer.x0, newer.y0])]
    assert.isAbove(portOld[1], portNew[1])
    assert.isBelow(orient('landscape', [newer.x1, newer.y1])[1], 0)
    assert.isBelow(orient('portrait', [newer.x1, newer.y1])[0], 0)
  })

  it('round-trips screen and world in both orientations', () => {
    for (const orientation of ['landscape', 'portrait'] as const) {
      const camera = frame(orientation, viewport, layout.bounds)
      const point: Point = [123, -45]
      const back = toWorld(orientation, camera, toScreen(orientation, camera, point))
      assert.isTrue(close(back[0], point[0]) && close(back[1], point[1]), orientation)
      assert.deepStrictEqual(unorient(orientation, orient(orientation, point)), point)
    }
  })

  it('fits the whole map inside the viewport', () => {
    for (const orientation of ['landscape', 'portrait'] as const) {
      const camera = frame(orientation, viewport, layout.bounds)
      for (const corner of [
        [layout.bounds.left, layout.bounds.top],
        [layout.bounds.right, layout.bounds.bottom],
      ] as const) {
        const [x, y] = toScreen(orientation, camera, corner)
        assert.isTrue(x >= -1 && x <= viewport.width + 1 && y >= -1 && y <= viewport.height + 1, `${orientation} ${x},${y}`)
      }
    }
  })
})

describe('Fit and the pan limits', () => {
  it('frames a lone short branch at its natural size instead of blowing it up', () => {
    const lone = layoutBranches([branch('conflicted', null, 3, 2, true)])
    for (const orientation of ['landscape', 'portrait'] as const) {
      const fitted = frame(orientation, { width: 1280, height: 720 }, lone.bounds)
      assert.isAtMost(fitted.k, fitCap, orientation)
      const [x, y] = toScreen(orientation, fitted, [(lone.bounds.left + lone.bounds.right) / 2, (lone.bounds.top + lone.bounds.bottom) / 2])
      const margins = mapMargins({ orientation, viewport: { width: 1280, height: 720 }, labelRoom: 220 })
      assert.closeTo(x, (margins.left + 1280 - margins.right) / 2, 1e-6, `${orientation} centred across`)
      assert.closeTo(y, (margins.top + 720 - margins.bottom) / 2, 1e-6, `${orientation} centred along`)
    }
  })

  it('keeps room for the names on both sides of a portrait phone map pushed to either edge', () => {
    const layout = layoutBranches(morning)
    const phone = { width: 390, height: 800 }
    for (const x of [-1e5, 1e5]) {
      const held = clampCamera('portrait', phone, layout.bounds, { k: 1, x, y: 0 })
      const across = [toScreen('portrait', held, [0, layout.bounds.top])[0], toScreen('portrait', held, [0, layout.bounds.bottom])[0]]
      const [low, high] = [Math.min(...across), Math.max(...across)]
      if (x > 0) assert.isAtLeast(low, 120, 'the live names left of the leftmost tips still show')
      else assert.isAtMost(high, phone.width - 120, 'the parked names right of the rightmost tips still show')
    }
  })

  it('lets a map in a narrow rail be dragged until the widest name shows whole', () => {
    const layout = layoutBranches(morning)
    const rail = { width: 216, height: 686 }
    const labelRoom = 200
    const margins = mapMargins({ orientation: 'portrait', viewport: rail, labelRoom })
    const reach = mapMargins({ orientation: 'portrait', viewport: rail, labelRoom, share: 1 })
    const fitted = frame('portrait', rail, layout.bounds, margins)
    for (const x of [-1e5, 1e5]) {
      const held = clampCamera('portrait', rail, layout.bounds, { ...fitted, x }, margins, reach)
      const across = [toScreen('portrait', held, [0, layout.bounds.top])[0], toScreen('portrait', held, [0, layout.bounds.bottom])[0]]
      if (x > 0) assert.isAtLeast(Math.min(...across), labelRoom - 1e-6, 'the live names left of the leftmost tips show whole')
      else assert.isAtMost(Math.max(...across), rail.width - labelRoom + 1e-6, 'the parked names right of the rightmost tips show whole')
    }
  })
})

describe('clampCamera', () => {
  const layout = layoutBranches(morning)
  const viewport = { width: 1280, height: 720 }
  const corners = [
    [layout.bounds.left, layout.bounds.top],
    [layout.bounds.right, layout.bounds.bottom],
  ] as const

  it('keeps Fit as it is and never zooms out past it', () => {
    for (const orientation of ['landscape', 'portrait'] as const) {
      const fitted = frame(orientation, viewport, layout.bounds)
      assert.deepStrictEqual(clampCamera(orientation, viewport, layout.bounds, fitted), fitted)
      assert.closeTo(clampCamera(orientation, viewport, layout.bounds, { ...fitted, k: fitted.k / 4 }).k, fitted.k, 1e-9)
    }
  })

  it('stops a pan that would leave the map beside the viewport, at any zoom', () => {
    for (const orientation of ['landscape', 'portrait'] as const)
      for (const k of [frame(orientation, viewport, layout.bounds).k, 2.5])
        for (const [x, y] of [
          [-1e5, 0],
          [1e5, 0],
          [0, -1e5],
          [0, 1e5],
        ] as const) {
          const held = clampCamera(orientation, viewport, layout.bounds, { k, x, y })
          const screen = corners.map(corner => toScreen(orientation, held, corner))
          const [x0, x1] = [Math.min(screen[0]![0], screen[1]![0]), Math.max(screen[0]![0], screen[1]![0])]
          const [y0, y1] = [Math.min(screen[0]![1], screen[1]![1]), Math.max(screen[0]![1], screen[1]![1])]
          const { left, right, top, bottom } = mapMargins({ orientation, viewport, labelRoom: 220 })
          const label = `${orientation} k=${k} pushed ${x},${y}`
          const along = (low: number, high: number, start: number, end: number, size: number) =>
            high - low > size - start - end ? low <= start + 1e-6 && high >= size - end - 1e-6 : low >= start - 1e-6 && high <= size - end + 1e-6
          assert.isTrue(along(x0, x1, left, right, viewport.width), `${label}: x ${x0}..${x1}`)
          assert.isTrue(along(y0, y1, top, bottom, viewport.height), `${label}: y ${y0}..${y1}`)
        }
  })
})

describe('placeLabels', () => {
  const layout = layoutBranches(morning)
  const tipsAt = (orientation: 'landscape' | 'portrait', k: number) => {
    const camera = { k, x: 200, y: 400 }
    const tips: Array<Tip> = layout.units.flatMap(unit =>
      unit.chain.map((id, index) => {
        const segment = layout.segments.get(id)!
        return {
          id,
          at: toScreen(orientation, camera, [segment.x1, segment.y1]),
          from: toScreen(orientation, camera, [segment.x0, segment.y0]),
          side: unit.side,
          last: index === unit.chain.length - 1,
          priority: 0,
          state: 'idle',
          width: id.length * 6.6,
        }
      }),
    )
    const obstacles = segmentsOf(layout).map(segment => ({
      a: toScreen(orientation, camera, [segment.x0, segment.y0]),
      b: toScreen(orientation, camera, [segment.x1, segment.y1]),
      own: segment.id,
    }))
    return { tips, obstacles }
  }

  it('never lets two labels touch, and folds the tips that lose theirs into pills', () => {
    for (const orientation of ['landscape', 'portrait'] as const)
      for (const k of [0.4, 1, 2]) {
        const { tips, obstacles } = tipsAt(orientation, k)
        const placement = placeLabels({ orientation, tips, obstacles, labelled: () => true, forced: -10 })
        placement.labels.forEach((a, index) =>
          placement.labels.slice(index + 1).forEach(b => assert.isAtLeast(segmentDistance(a.a, a.b, b.a, b.b), 14, `${orientation} ${k}: ${a.id} / ${b.id}`)),
        )
        const pilled = new Set(placement.pills.flatMap(pill => pill.ids))
        for (const label of placement.labels) assert.isFalse(pilled.has(label.id))
        for (const pill of placement.pills) assert.isAtLeast(pill.ids.length, 3)
      }
  })

  it('runs a terminus label along its ray in landscape and level in portrait', () => {
    const landscape = tipsAt('landscape', 2)
    const level = placeLabels({ orientation: 'landscape', ...landscape, labelled: () => true, forced: -10 })
    const last = new Set(landscape.tips.filter(tip => tip.last).map(tip => tip.id))
    for (const label of level.labels.filter(each => last.has(each.id))) assert.isTrue(close(Math.abs(label.angle), 45), label.id)
    const portrait = tipsAt('portrait', 2)
    const upright = placeLabels({ orientation: 'portrait', ...portrait, labelled: () => true, forced: -10 })
    for (const label of upright.labels.filter(each => last.has(each.id))) assert.isTrue(close(label.angle, 0), label.id)
  })

  it('gives a branch inside a column a level label beside its segment, and runs it along the line when a neighbour is in the way', () => {
    const lone = layoutBranches([branch('base', null, 1, 2, true), branch('middle', 'base', 2, 3, true), branch('top', 'middle', 3, 4, true)])
    const camera = { k: 2, x: 200, y: 600 }
    const tips: Array<Tip> = lone.units[0]!.chain.map((id, index) => {
      const segment = lone.segments.get(id)!
      return {
        id,
        at: toScreen('landscape', camera, [segment.x1, segment.y1]),
        from: toScreen('landscape', camera, [segment.x0, segment.y0]),
        side: -1,
        last: index === 2,
        priority: 0,
        state: 'working',
        width: 60,
      }
    })
    const obstacles = [...lone.segments.values()].map(segment => ({
      a: toScreen('landscape', camera, [segment.x0, segment.y0]),
      b: toScreen('landscape', camera, [segment.x1, segment.y1]),
      own: segment.id,
    }))
    const alone = placeLabels({ orientation: 'landscape', tips, obstacles, labelled: () => true, forced: -10 })
    assert.strictEqual(alone.labels.find(label => label.id === 'middle')?.angle, 0)
    const crowded = tipsAt('landscape', 2)
    const placement = placeLabels({ orientation: 'landscape', ...crowded, labelled: () => true, forced: -10 })
    // `land-line-queue-2` has side columns a gap to its right: its label turns to run along its own column.
    assert.strictEqual(Math.abs(placement.labels.find(label => label.id === 'land-line-queue-2')?.angle ?? 0), 90)
  })
})

/** A map of plain stacks off main, each named by its state, with its fork and last activity in hours. */
const map = (rows: ReadonlyArray<readonly [id: string, state: ViewBranch['state'], forkHour: number]>) => {
  const branches = rows.map(([id, state, forkHour]) => ({ id, state, parent: null, forkAt: forkHour * hour, tipAt: (forkHour + 1) * hour }))
  const layout = layoutBranches(branches.map(branch => ({ ...branch, live: branch.state !== 'idle' && branch.state !== 'landed' })))
  return { layout, view: branches.map((branch): ViewBranch => ({ id: branch.id, state: branch.state, activity: branch.tipAt })) }
}
const desk = { width: 980, height: 660 }
const working = Array.from({ length: 5 }, (_, index) => [`work-${index}`, 'working', 200 + index] as const)
const parked = Array.from({ length: 60 }, (_, index) => [`parked-${index}`, 'idle', 100 + index] as const)

describe('the opening view', () => {
  it('frames now and the newest live work, then adds what needs the person while the zoom stays readable', () => {
    const { layout, view } = map([
      ...working,
      ...parked,
      ['near-conflict', 'conflict', 150.5],
      ['edge-conflict', 'conflict', 112.5],
      ['far-conflict', 'conflict', 1],
    ])
    const opened = openingView({ layout, orientation: 'landscape', viewport: desk, branches: view })
    assert.deepStrictEqual(opened.framed, ['work-4', 'work-3', 'work-2', 'work-1', 'work-0', 'near-conflict', 'edge-conflict'])
    assert.isAtLeast(opened.camera.k, 0.6)
    assert.isAtMost(opened.camera.k, 0.9)
    for (const id of opened.framed) {
      const segment = layout.segments.get(id)!
      for (const end of [
        [segment.x0, segment.y0],
        [segment.x1, segment.y1],
      ] as const) {
        const [x, y] = toScreen('landscape', opened.camera, end)
        assert.isTrue(x >= 0 && x <= desk.width && y >= 0 && y <= desk.height, `${id} at ${Math.round(x)},${Math.round(y)} is off screen`)
      }
    }
    const far = layout.segments.get('far-conflict')!
    assert.isBelow(toScreen('landscape', opened.camera, [far.x1, far.y1])[0], 0)
  })

  it('adds the questions before the conflicts, newest first within each', () => {
    const { layout, view } = map([...working, ['old-question', 'question', 150], ['new-conflict', 'conflict', 190], ['new-question', 'question', 180]])
    const opened = openingView({ layout, orientation: 'landscape', viewport: desk, branches: view })
    assert.deepStrictEqual(opened.framed.slice(5), ['new-question', 'old-question', 'new-conflict'])
  })

  it('frames now and the five newest live branches when nothing needs the person, and opens on now with no live work', () => {
    const { layout, view } = map([...working, ['work-old', 'working', 10], ['work-older', 'landing', 5], ...parked])
    const opened = openingView({ layout, orientation: 'landscape', viewport: desk, branches: view })
    assert.deepStrictEqual(opened.framed, ['work-4', 'work-3', 'work-2', 'work-1', 'work-0'])

    const quiet = map(parked)
    for (const orientation of ['landscape', 'portrait'] as const) {
      const calm = openingView({ layout: quiet.layout, orientation, viewport: desk, branches: quiet.view })
      assert.deepStrictEqual(calm.framed, [])
      assert.strictEqual(calm.camera.k, 0.9)
      const [x, y] = toScreen(orientation, calm.camera, [quiet.layout.now, 0])
      assert.isTrue(x >= 0 && x <= desk.width && y >= 0 && y <= desk.height)
    }
  })

  it('pins the live work it left out to the edge it lies past, one chip per state, most urgent first', () => {
    const { layout, view } = map([
      ...working,
      ...parked,
      ['old-work', 'working', 2],
      ['old-conflict', 'conflict', 1],
      ['older-conflict', 'conflict', 0.5],
      ['old-question', 'question', 3],
      ['old-idle', 'idle', 4],
    ])
    const camera = openingView({ layout, orientation: 'landscape', viewport: desk, branches: view }).camera
    const chips = edgeChips({ layout, orientation: 'landscape', camera, viewport: desk, branches: view })
    assert.deepStrictEqual(
      chips.map(chip => [chip.edge, chip.state, chip.count, chip.ids]),
      [
        ['left', 'question', 1, ['old-question']],
        ['left', 'conflict', 2, ['older-conflict', 'old-conflict']],
        ['left', 'working', 1, ['old-work']],
      ],
    )
    assert.strictEqual(chips[1]?.oldest, 1.5 * hour)
  })

  it('shows the oldest member’s age and flies to it first when the oldest and freshest are different branches', () => {
    const { layout, view } = map([
      ...working,
      ...parked,
      ['fresh-conflict', 'conflict', 4],
      ['between-conflict', 'conflict', 2],
      ['stale-conflict', 'conflict', 1],
    ])
    const camera = openingView({ layout, orientation: 'landscape', viewport: desk, branches: view }).camera
    const chip = edgeChips({ layout, orientation: 'landscape', camera, viewport: desk, branches: view }).find(each => each.state === 'conflict')
    assert.isDefined(chip)
    assert.strictEqual(chip?.count, 3)
    assert.strictEqual(chip?.oldest, 2 * hour)
    assert.strictEqual(chip?.ids[0], 'stale-conflict')
    assert.strictEqual(chip?.ids.at(-1), 'fresh-conflict')
  })

  it('reopens on the view a person left for a day, unless something came to need them since', () => {
    const saved = { camera: { k: 0.7, x: -120, y: 300 }, at: 10 * hour, orientation: 'landscape' as const, repo: repoKey('/repo') }
    assert.deepStrictEqual(decodeView(encodeView(saved)), saved)
    const branches: ReadonlyArray<ViewBranch> = [{ id: 'a', state: 'conflict', activity: 9 * hour }]
    const restore = (overrides: Partial<Parameters<typeof restoredView>[0]>) =>
      restoredView({ saved, root: '/repo', orientation: 'landscape', now: 20 * hour, branches, ...overrides })
    assert.deepStrictEqual(restore({}), saved.camera)
    assert.isUndefined(restore({ now: 35 * hour }))
    assert.isUndefined(restore({ root: '/other' }))
    assert.isUndefined(restore({ orientation: 'portrait' }))
    assert.isUndefined(restore({ branches: [...branches, { id: 'b', state: 'question', activity: 11 * hour }] }))
    assert.isUndefined(restore({ saved: decodeView('') }))
  })
})
