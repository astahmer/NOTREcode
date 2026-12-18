/* oxlint-disable antislop/no-export-bag -- the one geometry seam: the canvas, the label placer and the tests share the layout, the orientation and the camera maths, and a namespace class would only add a level between them and their pure reads. */
/**
 * The branch map's geometry, pure and in world units (ported from the approved mockup,
 * `research/branch-map-mockups-v5.html`, "Elbow" stacks on the "Sequence" axis).
 *
 * main is the line y = 0, time runs along x. Every branch is one segment of the same length `ray`. A stack is a unit: a
 * chain of branches. Its first branch leaves main at 45°; from that elbow the rest of the chain rises perpendicular to
 * main, one `ray` per branch with a joint between them. A second child of a branch starts a side unit in the next slot,
 * joined to its parent's joint by a level bridge. Live stacks sit on one side of main (`side = -1`) and parked ones on the
 * other (`side = 1`). Every unit on a side is a translate of one shape at least `gap` apart, so segments never cross.
 */

export const ray = 150
export const joint = 7
const gap = 24
const k45 = Math.SQRT1_2

export type Orientation = 'landscape' | 'portrait'
export type Side = -1 | 1
export type Point = readonly [number, number]

export interface LayoutBranch {
  readonly id: string
  /** The branch this one is stacked on, or `null` when it leaves main. */
  readonly parent: string | null
  /** When it left its parent (epoch ms): stacks are laid out oldest fork first. */
  readonly forkAt: number
  /** Its newest revision (epoch ms): of several children, the newest continues the stack. */
  readonly tipAt: number
  readonly live: boolean
}

interface Unit {
  readonly chain: ReadonlyArray<string>
  /** The branch whose joint a side unit hangs off; `null` for a stack that leaves main. */
  readonly stackedOn: string | null
  /** Distance along the stack where this unit starts: 0 on main, a multiple of `ray` for a side unit. */
  readonly depth: number
  readonly side: Side
  /** Where the unit leaves main (root) or where its slot sits (side unit), in world x. */
  readonly x: number
  /** When its stack's first branch left main (epoch ms): the anchors the day markers read time against. */
  readonly forkAt: number
  readonly parentUnit: number | null
  /** The root unit's first branch: every unit of one stack shares it. */
  readonly top: string
}

export interface Segment {
  readonly id: string
  readonly unit: number
  /** The branch's position in its unit's chain. */
  readonly index: number
  readonly side: Side
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
}

interface Bridge {
  /** The side unit's first branch. */
  readonly id: string
  /** The branch whose joint it leaves. */
  readonly from: string
  readonly ax: number
  readonly ay: number
  readonly bx: number
}

export interface Bounds {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

export interface Layout {
  readonly units: ReadonlyArray<Unit>
  readonly segments: ReadonlyMap<string, Segment>
  readonly bridges: ReadonlyArray<Bridge>
  /** Where main ends: just past the newest fork. */
  readonly now: number
  readonly bounds: Bounds
}

interface Draft {
  readonly chain: ReadonlyArray<LayoutBranch>
  readonly stackedOn: string | null
  readonly depth: number
  readonly forkAt: number
  readonly subs: ReadonlyArray<Draft>
}

const byNewestTip = (a: LayoutBranch, b: LayoutBranch) => b.tipAt - a.tipAt || a.id.localeCompare(b.id)

/** A point `distance` along a unit's stack: 45° up to one `ray`, then perpendicular to main. */
const pointOf = (unit: { readonly x: number; readonly side: Side }, distance: number): Point =>
  distance > ray ? [unit.x + ray * k45, unit.side * (ray * k45 + (distance - ray))] : [unit.x + distance * k45, unit.side * distance * k45]

export const layoutBranches = (branches: ReadonlyArray<LayoutBranch>): Layout => {
  const ids = new Set(branches.map(branch => branch.id))
  const children = new Map<string, Array<LayoutBranch>>()
  for (const branch of branches) {
    if (branch.parent === null || !ids.has(branch.parent)) continue
    const siblings = children.get(branch.parent) ?? []
    siblings.push(branch)
    children.set(branch.parent, siblings)
  }
  for (const siblings of children.values()) siblings.sort(byNewestTip)

  const chainOf = (root: LayoutBranch): ReadonlyArray<LayoutBranch> => {
    const chain = [root]
    for (let next = children.get(root.id)?.[0]; next !== undefined; next = children.get(next.id)?.[0]) chain.push(next)
    return chain
  }
  const draftOf = (root: LayoutBranch, stackedOn: string | null, depth: number): Draft => {
    const chain = chainOf(root)
    const inChain = new Set(chain.map(branch => branch.id))
    const subs = chain.flatMap((branch, index) =>
      (children.get(branch.id) ?? []).filter(child => !inChain.has(child.id)).map(child => draftOf(child, branch.id, depth + (index + 1) * ray)),
    )
    // Deeper attachments sit closest to their parent, so a shallower bridge never passes under a deeper column.
    subs.sort((a, b) => b.depth - a.depth || a.forkAt - b.forkAt || a.chain[0]!.id.localeCompare(b.chain[0]!.id))
    return { chain, stackedOn, depth, forkAt: root.forkAt, subs }
  }
  const isLive = (draft: Draft): boolean => draft.chain.some(branch => branch.live) || draft.subs.some(isLive)

  const roots = branches
    .filter(branch => branch.parent === null || !ids.has(branch.parent))
    .map(branch => draftOf(branch, null, 0))
    .sort((a, b) => a.forkAt - b.forkAt || a.chain[0]!.id.localeCompare(b.chain[0]!.id))

  const units: Array<Unit> = []
  let lastAny = -gap
  const lastSide = { [-1]: -Infinity, [1]: -Infinity }
  const emit = (draft: Draft, side: Side, parentUnit: number | null, top: string) => {
    const target = parentUnit === null ? lastAny + gap * 0.6 : -Infinity
    const x = Math.max(target, lastAny + 4, lastSide[side] + gap)
    lastAny = x
    lastSide[side] = x
    const index = units.length
    units.push({ chain: draft.chain.map(branch => branch.id), stackedOn: draft.stackedOn, depth: draft.depth, side, x, forkAt: draft.forkAt, parentUnit, top })
    for (const sub of draft.subs) emit(sub, side, index, top)
  }
  for (const root of roots) emit(root, isLive(root) ? -1 : 1, null, root.chain[0]!.id)

  const segments = new Map<string, Segment>()
  units.forEach((unit, unitIndex) =>
    unit.chain.forEach((id, index) => {
      const [x0, y0] = pointOf(unit, unit.depth + index * ray + (index === 0 ? 0 : joint))
      const [x1, y1] = pointOf(unit, unit.depth + (index + 1) * ray)
      segments.set(id, { id, unit: unitIndex, index, side: unit.side, x0, y0, x1, y1 })
    }),
  )
  const bridges = units.flatMap(unit => {
    if (unit.parentUnit === null || unit.stackedOn === null) return []
    const [ax, ay] = pointOf(units[unit.parentUnit]!, unit.depth)
    const [bx] = pointOf(unit, unit.depth)
    return [{ id: unit.chain[0]!, from: unit.stackedOn, ax, ay, bx }]
  })
  const reach = (side: Side) =>
    Math.max(ray, ...units.filter(unit => unit.side === side).map(unit => Math.abs(pointOf(unit, unit.depth + unit.chain.length * ray)[1])))
  const now = (units.at(-1)?.x ?? 0) + 40
  const right = Math.max(now + 120, ...units.map(unit => pointOf(unit, unit.depth + unit.chain.length * ray)[0] + 20))
  return { units, segments, bridges, now, bounds: { left: (units[0]?.x ?? 0) - 160, right, top: -reach(-1), bottom: reach(1) } }
}

/**
 * One world, two orientations. Landscape draws world x (time) to the right and the live side up; portrait turns the
 * world a quarter turn so time runs bottom to top, like a commit graph, and the live side sits on the left.
 */
export const orient = (orientation: Orientation, [x, y]: Point): Point => (orientation === 'portrait' ? [y, -x] : [x, y])
export const unorient = (orientation: Orientation, [x, y]: Point): Point => (orientation === 'portrait' ? [-y, x] : [x, y])

export interface Camera {
  readonly k: number
  readonly x: number
  readonly y: number
}

const minZoom = 0.08
const maxZoom = 6
const clampZoom = (k: number) => Math.min(maxZoom, Math.max(minZoom, k))

export const toScreen = (orientation: Orientation, camera: Camera, point: Point): Point => {
  const [x, y] = orient(orientation, point)
  return [x * camera.k + camera.x, y * camera.k + camera.y]
}

export const toWorld = (orientation: Orientation, camera: Camera, [x, y]: Point): Point =>
  unorient(orientation, [(x - camera.x) / camera.k, (y - camera.y) / camera.k])

/** Zoom by `factor` keeping the screen point `at` still. */
export const zoomAt = (camera: Camera, at: Point, factor: number): Camera => {
  const k = clampZoom(camera.k * factor)
  const [ox, oy] = [(at[0] - camera.x) / camera.k, (at[1] - camera.y) / camera.k]
  return { k, x: at[0] - ox * k, y: at[1] - oy * k }
}

export interface Viewport {
  readonly width: number
  readonly height: number
}

/** A person's pick, or `auto`: portrait in a panel taller than it is wide (a sidebar, a phone), landscape otherwise. */
export type OrientationChoice = 'auto' | Orientation
export const resolveOrientation = (choice: OrientationChoice, viewport: Viewport): Orientation => {
  if (choice !== 'auto') return choice
  return viewport.height > viewport.width ? 'portrait' : 'landscape'
}

/** The camera that puts a world point at a fraction of the viewport. */
export const centerOn = (orientation: Orientation, viewport: Viewport, point: Point, k: number, at: Point = [0.5, 0.5]): Camera => {
  const [ox, oy] = orient(orientation, point)
  return { k: clampZoom(k), x: viewport.width * at[0] - ox * k, y: viewport.height * at[1] - oy * k }
}

/** Screen room, in pixels, kept between the map and each edge of the viewport. */
export interface Margins {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

const pad = 40
/** The day ruler's band: the top 28 px in landscape, the left 124 px in portrait. */
const rulerBand = { landscape: 28, portrait: 124 } as const
/** Fit never magnifies past this: a map of one short branch reads at its natural size with main around it, not blown up. */
export const fitCap = 1

/**
 * The margins Fit and the pan limits keep: room for the widest branch name on every side a name runs to, and the day
 * ruler's band. Landscape names run along their ray, right and up or down; portrait names run level, left of a live tip
 * and right of a parked one. For Fit one side never takes more than a third of the viewport; the pan limits take the
 * whole name (`share: 1`), so a narrow panel too can be dragged until the outermost name shows.
 */
export const mapMargins = (input: {
  readonly orientation: Orientation
  readonly viewport: Viewport
  readonly labelRoom: number
  readonly share?: number
}): Margins => {
  const share = input.share ?? 1 / 3
  const across = Math.min(input.labelRoom, input.viewport.width * share)
  if (input.orientation === 'portrait') return { left: Math.max(across, rulerBand.portrait + 16), right: Math.max(pad, across), top: 60, bottom: pad }
  const rise = Math.max(pad, Math.min(input.labelRoom * k45, input.viewport.height * share))
  return { left: pad, right: Math.max(pad, across), top: Math.max(rise, rulerBand.landscape + 16), bottom: rise }
}

const marginsOf = (orientation: Orientation, viewport: Viewport) => mapMargins({ orientation, viewport, labelRoom: 220 })

const screenBox = (orientation: Orientation, bounds: Bounds) => {
  const a = orient(orientation, [bounds.left, bounds.top])
  const b = orient(orientation, [bounds.right, bounds.bottom])
  return { x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) }
}

/** The camera that frames a world rectangle inside the margins, centred, at no more than `fitCap`. */
export const frame = (orientation: Orientation, viewport: Viewport, bounds: Bounds, margins: Margins = marginsOf(orientation, viewport)): Camera => {
  const box = screenBox(orientation, bounds)
  const [room, depth] = [viewport.width - margins.left - margins.right, viewport.height - margins.top - margins.bottom]
  const k = clampZoom(Math.min(fitCap, room / (box.x1 - box.x0 || 1), depth / (box.y1 - box.y0 || 1)))
  return {
    k,
    x: margins.left + (room - (box.x1 - box.x0) * k) / 2 - box.x0 * k,
    y: margins.top + (depth - (box.y1 - box.y0) * k) / 2 - box.y0 * k,
  }
}

/**
 * The camera held to the map: never zoomed out past Fit, and never panned so far that the map leaves the viewport. On
 * an axis where the map fits, it stays inside the `reach` margins; on an axis where it overflows, it reaches them, so the
 * outermost names still show. Fit's zoom comes from `margins`.
 */
export const clampCamera = (
  orientation: Orientation,
  viewport: Viewport,
  bounds: Bounds,
  camera: Camera,
  margins: Margins = marginsOf(orientation, viewport),
  reach: Margins = margins,
): Camera => {
  const box = screenBox(orientation, bounds)
  const k = Math.max(camera.k, frame(orientation, viewport, bounds, margins).k)
  const within = (value: number, one: number, other: number) => Math.min(Math.max(one, other), Math.max(Math.min(one, other), value))
  return {
    k,
    x: within(camera.x, reach.left - box.x0 * k, viewport.width - reach.right - box.x1 * k),
    y: within(camera.y, reach.top - box.y0 * k, viewport.height - reach.bottom - box.y1 * k),
  }
}

/** Screen unit vectors: along a ray on `side`, and away from main toward `side`. */
export const rayDirection = (orientation: Orientation, side: Side): Point => orient(orientation, [k45, side * k45])
export const sideDirection = (orientation: Orientation, side: Side): Point => orient(orientation, [0, side])
