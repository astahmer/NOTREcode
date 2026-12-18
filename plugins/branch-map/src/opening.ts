/* oxlint-disable antislop/no-export-bag -- the one opening-view seam: the canvas opens, pins its edge chips and restores a view through these, and the tests drive each rule by name. */
/**
 * Where the branch map opens, and what it says about the live work it leaves out (the council's "B+C" rule).
 *
 * B: frame now and the five newest live branches. C: then add, one at a time, the branches that need the person —
 * questions first, then conflicts, newest activity first, stable id on a tie — skipping any that would take the fit below
 * a readable zoom. Live work still off screen is pinned to the viewport's edges as chips, grouped by edge and state.
 */
import { type BranchState, liveStates, stateRank } from './contracts.ts'
import { type Bounds, type Camera, centerOn, frame, type Layout, type Orientation, type Point, toScreen, type Viewport } from './layout.ts'

export interface ViewBranch {
  readonly id: string
  readonly state: BranchState
  /** Its last activity (epoch ms): the newest revision. */
  readonly activity: number
}

const readable = 0.6
const comfortable = 0.9
const newestLive = 5
const padding = 48
const savedFor = 24 * 3_600_000

const byActivity = (a: ViewBranch, b: ViewBranch) => b.activity - a.activity || a.id.localeCompare(b.id)
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** A branch from where it forks (main, its parent's joint or the bridge it leaves by) to its ray's end. */
const extentOf = (layout: Layout, id: string): ReadonlyArray<Point> => {
  const segment = layout.segments.get(id)
  if (segment === undefined) return []
  const bridge = layout.bridges.find(each => each.id === id)
  const ends: Array<Point> = [
    [segment.x0, segment.y0],
    [segment.x1, segment.y1],
  ]
  if (bridge !== undefined) ends.push([bridge.ax, bridge.ay])
  return ends
}

const boundsOf = (points: ReadonlyArray<Point>): Bounds => ({
  left: Math.min(...points.map(point => point[0])),
  right: Math.max(...points.map(point => point[0])),
  top: Math.min(...points.map(point => point[1])),
  bottom: Math.max(...points.map(point => point[1])),
})

const fitOf = (orientation: Orientation, viewport: Viewport, points: ReadonlyArray<Point>) =>
  frame(orientation, viewport, boundsOf(points), { left: padding, right: padding, top: padding, bottom: padding })

/** Now at a comfortable zoom, toward the end time runs to. */
const atNow = (layout: Layout, orientation: Orientation, viewport: Viewport): Camera =>
  centerOn(orientation, viewport, [layout.now, 0], comfortable, orientation === 'portrait' ? [0.5, 0.2] : [0.8, 0.5])

/** Where the map opens, and which branches that view was made to hold. */
export interface OpeningView {
  readonly camera: Camera
  readonly framed: ReadonlyArray<string>
}

export const openingView = (input: {
  readonly layout: Layout
  readonly orientation: Orientation
  readonly viewport: Viewport
  readonly branches: ReadonlyArray<ViewBranch>
}): OpeningView => {
  const { layout, orientation, viewport } = input
  const drawn = input.branches.filter(branch => layout.segments.has(branch.id))
  const live = drawn.filter(branch => liveStates.has(branch.state)).toSorted(byActivity)
  if (live.length === 0) return { camera: atNow(layout, orientation, viewport), framed: [] }

  const framed = live.slice(0, newestLive).map(branch => branch.id)
  let points: ReadonlyArray<Point> = [[layout.now, 0], ...framed.flatMap(id => extentOf(layout, id))]
  const needing = (['question', 'conflict'] as const).flatMap(state => drawn.filter(branch => branch.state === state).toSorted(byActivity))
  for (const branch of needing) {
    if (framed.includes(branch.id)) continue
    const widened = [...points, ...extentOf(layout, branch.id)]
    if (fitOf(orientation, viewport, widened).k < readable) continue
    points = widened
    framed.push(branch.id)
  }

  const fit = fitOf(orientation, viewport, points)
  const k = clamp(fit.k, readable, comfortable)
  if (k === fit.k) return { camera: fit, framed }
  const bounds = boundsOf(points)
  return { camera: centerOn(orientation, viewport, [(bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2], k), framed }
}

export type Edge = 'left' | 'right' | 'top' | 'bottom'

export interface EdgeChip {
  readonly edge: Edge
  /** `null` for the "+N" chip that stands for the groups past the edge's limit. */
  readonly state: BranchState | null
  readonly count: number
  /** The oldest activity among them (epoch ms). */
  readonly oldest: number
  /** Its members, oldest first: a click flies to the oldest. */
  readonly ids: ReadonlyArray<string>
}

const chipsPerEdge = 6
const edges: ReadonlyArray<Edge> = ['left', 'right', 'top', 'bottom']

/** Live branches whose ray ends off screen, grouped by the edge they lie past and their state, most urgent first. */
export const edgeChips = (input: {
  readonly layout: Layout
  readonly orientation: Orientation
  readonly camera: Camera
  readonly viewport: Viewport
  readonly branches: ReadonlyArray<ViewBranch>
}): ReadonlyArray<EdgeChip> => {
  const { width, height } = input.viewport
  const groups = new Map<string, Array<ViewBranch>>()
  for (const branch of input.branches) {
    const segment = input.layout.segments.get(branch.id)
    if (segment === undefined || !liveStates.has(branch.state)) continue
    const [x, y] = toScreen(input.orientation, input.camera, [segment.x1, segment.y1])
    const past: ReadonlyArray<readonly [Edge, number]> = [
      ['left', -x],
      ['right', x - width],
      ['top', -y],
      ['bottom', y - height],
    ]
    const [edge, by] = past.reduce((most, each) => (each[1] > most[1] ? each : most))
    if (by <= 0) continue
    const key = `${edge}:${branch.state}`
    groups.set(key, [...(groups.get(key) ?? []), branch])
  }
  return edges.flatMap(edge => {
    const chips = [...groups]
      .filter(([key]) => key.startsWith(`${edge}:`))
      .map(([, members]): EdgeChip => {
        const sorted = members.toSorted(byActivity)
        return {
          edge,
          state: sorted[0]!.state,
          count: sorted.length,
          oldest: sorted.at(-1)!.activity,
          ids: sorted.toReversed().map(branch => branch.id),
        }
      })
      .toSorted((a, b) => stateRank(a.state ?? 'idle') - stateRank(b.state ?? 'idle'))
    if (chips.length <= chipsPerEdge) return chips
    const rest = chips.slice(chipsPerEdge)
    return [
      ...chips.slice(0, chipsPerEdge),
      {
        edge,
        state: null,
        count: rest.reduce((sum, chip) => sum + chip.count, 0),
        oldest: Math.min(...rest.map(chip => chip.oldest)),
        ids: rest.flatMap(chip => chip.ids),
      },
    ]
  })
}

/** The camera a person left, with when and where they left it. */
export interface SavedView {
  readonly camera: Camera
  readonly at: number
  readonly orientation: Orientation
  /** Which repository it framed: a short hash of its root. */
  readonly repo: string
}

export const repoKey = (root: string): string => {
  let hash = 0
  for (const char of root) hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) | 0
  return (hash >>> 0).toString(36)
}

export const encodeView = (view: SavedView): string =>
  [view.camera.k.toFixed(3), Math.round(view.camera.x), Math.round(view.camera.y), view.at, view.orientation, view.repo].join('~')

export const decodeView = (text: string): SavedView | null => {
  const [k, x, y, at, orientation, repo] = text.split('~')
  const numbers = [k, x, y, at].map(Number)
  if (repo === undefined || repo === '' || numbers.some(value => !Number.isFinite(value))) return null
  if (orientation !== 'landscape' && orientation !== 'portrait') return null
  return { camera: { k: numbers[0]!, x: numbers[1]!, y: numbers[2]! }, at: numbers[3]!, orientation, repo }
}

/**
 * The camera to reopen on: the one a person moved by hand, while it is under a day old, for the same repository and
 * orientation, and no branch has come to need the person since. Otherwise `undefined`: open the computed view.
 */
export const restoredView = (input: {
  readonly saved: SavedView | null
  readonly root: string
  readonly orientation: Orientation
  readonly now: number
  readonly branches: ReadonlyArray<ViewBranch>
}): Camera | undefined => {
  const saved = input.saved
  if (saved === null || saved.repo !== repoKey(input.root) || saved.orientation !== input.orientation) return undefined
  if (input.now - saved.at >= savedFor || input.now < saved.at) return undefined
  const fresh = input.branches.some(branch => (branch.state === 'question' || branch.state === 'conflict') && branch.activity > saved.at)
  return fresh ? undefined : saved.camera
}
