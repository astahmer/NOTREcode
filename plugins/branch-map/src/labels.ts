/* oxlint-disable antislop/no-export-bag -- the one label-placing seam: the canvas places labels and pills and the tests assert the same geometry helpers by name. */
import { type Orientation, type Point, rayDirection, type Side, sideDirection } from './layout.ts'

/**
 * Where branch names go on screen (the mockup's label pass). A stack's last branch writes its name along its ray past
 * the tip, read like a metro line's terminus; a branch inside an upright column first tries a level label beside its
 * segment, then along it. No label touches another label, a tip or a line: the most urgent tip wins, and three or more
 * unlabelled tips close together fold into one count pill split by state.
 */

export interface Tip {
  readonly id: string
  /** The tip on screen, and where its segment starts. */
  readonly at: Point
  readonly from: Point
  readonly side: Side
  /** The last branch of its unit: its label runs past the tip. */
  readonly last: boolean
  /** Lower draws first and wins the space. */
  readonly priority: number
  /** The state key a pill counts it under. */
  readonly state: string
  /** The label's width on screen. */
  readonly width: number
}

export interface Obstacle {
  readonly a: Point
  readonly b: Point
  readonly own: string
}

interface PlacedLabel {
  readonly id: string
  /** Start of the text's baseline box, its far end, and the rotation (degrees) that keeps it upright. */
  readonly a: Point
  readonly b: Point
  readonly angle: number
  /** The text runs backward from `a` (anchored at its end) so it never reads upside down. */
  readonly flipped: boolean
}

interface Pill {
  readonly at: Point
  readonly width: number
  readonly ids: ReadonlyArray<string>
  readonly counts: ReadonlyArray<readonly [string, number]>
  /** The member tip nearest the pill, which its leader line points at. */
  readonly nearest: Point
}

export interface Placement {
  readonly labels: ReadonlyArray<PlacedLabel>
  readonly pills: ReadonlyArray<Pill>
}

interface Box {
  readonly a: Point
  readonly b: Point
  readonly r: number
  readonly own: string
}

const cross = (o: Point, p: Point, q: Point) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])

const pointToSegment = (p: Point, q: Point, r: Point) => {
  const length = (r[0] - q[0]) ** 2 + (r[1] - q[1]) ** 2 || 1
  const t = Math.max(0, Math.min(1, ((p[0] - q[0]) * (r[0] - q[0]) + (p[1] - q[1]) * (r[1] - q[1])) / length))
  return Math.hypot(p[0] - q[0] - t * (r[0] - q[0]), p[1] - q[1] - t * (r[1] - q[1]))
}

/** Distance between two segments, 0 when they cross: label collisions that work in any orientation. */
export const segmentDistance = (a: Point, b: Point, c: Point, d: Point): number => {
  if (Math.sign(cross(a, b, c)) * Math.sign(cross(a, b, d)) < 0 && Math.sign(cross(c, d, a)) * Math.sign(cross(c, d, b)) < 0) return 0
  return Math.min(pointToSegment(a, c, d), pointToSegment(b, c, d), pointToSegment(c, a, b), pointToSegment(d, a, b))
}

export const unitVector = (a: Point, b: Point): Point => {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
  return [(b[0] - a[0]) / length, (b[1] - a[1]) / length]
}

const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1]

/** Clearance a label keeps from everything else, in screen pixels. */
const labelClearance = 7

/** A label's width on screen, from its length: the canvas never measures text. */
export const textWidth = (text: string, size: number) => text.length * size * 0.56

/** The tip label's width: its name, then its age. */
export const tipLabelWidth = (input: { readonly name: string; readonly age: string }) => textWidth(input.name, 12.5) + textWidth(input.age, 11) + 6

/** The screen room past the outermost tips that the widest name with its age needs, clear of its tip. */
export const labelRoomOf = (names: ReadonlyArray<string>) => Math.max(0, ...names.map(name => tipLabelWidth({ name, age: ' 12h' }))) + labelClearance * 2 + 12

export const placeLabels = (input: {
  readonly orientation: Orientation
  readonly tips: ReadonlyArray<Tip>
  readonly obstacles: ReadonlyArray<Obstacle>
  /** Tips allowed a label at this zoom; the rest can only join a pill. */
  readonly labelled: (tip: Tip) => boolean
  /** A tip at or below this priority keeps its label even when crowded (the focused or selected one). */
  readonly forced: number
}): Placement => {
  const boxes: Array<Box> = [
    ...input.tips.map(tip => ({ a: tip.at, b: tip.at, r: 6, own: tip.id })),
    ...input.obstacles.map(obstacle => ({ a: obstacle.a, b: obstacle.b, r: 1.5, own: obstacle.own })),
  ]
  const hits = (a: Point, b: Point, r: number, own: string) => boxes.some(box => box.own !== own && segmentDistance(a, b, box.a, box.b) < r + box.r)
  const labels: Array<PlacedLabel> = []
  const ordered = input.tips.filter(input.labelled).toSorted((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
  for (const tip of ordered) {
    const along = unitVector(tip.from, tip.at)
    const length = Math.hypot(tip.at[0] - tip.from[0], tip.at[1] - tip.from[1])
    const place = (direction: Point, beside: boolean): PlacedLabel => {
      let angle = (Math.atan2(direction[1], direction[0]) * 180) / Math.PI
      const flipped = angle > 90 || angle < -90
      if (flipped) angle += 180
      const radians = (angle * Math.PI) / 180
      const top: Point = [Math.sin(radians), -Math.cos(radians)]
      const a: Point = tip.last
        ? [tip.at[0] + direction[0] * 12, tip.at[1] + direction[1] * 12]
        : beside
          ? [tip.at[0] + 10, (tip.from[1] + tip.at[1]) / 2]
          : [tip.from[0] + direction[0] * 8 + top[0] * 11, tip.from[1] + direction[1] * 8 + top[1] * 11]
      return { id: tip.id, a, b: [a[0] + direction[0] * tip.width, a[1] + direction[1] * tip.width], angle, flipped }
    }
    const tries = tip.last
      ? [place(input.orientation === 'portrait' ? sideDirection(input.orientation, tip.side) : rayDirection(input.orientation, tip.side), false)]
      : [...(Math.abs(along[0]) < 0.2 ? [place([1, 0], true)] : []), ...(tip.width > length - 16 ? [] : [place(along, false)])]
    const spot = tries.find(each => !hits(each.a, each.b, labelClearance, tip.id)) ?? (tip.priority <= input.forced ? tries[0] : undefined)
    if (spot === undefined) continue
    boxes.push({ a: spot.a, b: spot.b, r: labelClearance, own: tip.id })
    labels.push(spot)
  }

  const shown = new Set(labels.map(label => label.id))
  const time: Point = input.orientation === 'portrait' ? [0, -1] : [1, 0]
  const cells = new Map<string, Array<Tip>>()
  for (const tip of input.tips) {
    if (shown.has(tip.id) || tip.priority <= input.forced) continue
    const key = `${tip.side}:${Math.floor(dot(tip.at, time) / 70)}`
    cells.set(key, [...(cells.get(key) ?? []), tip])
  }
  const pills: Array<Pill> = []
  for (const group of cells.values()) {
    if (group.length < 3) continue
    const first = group[0]!
    const side = sideDirection(input.orientation, first.side)
    const along = group.reduce((sum, tip) => sum + dot(tip.at, time), 0) / group.length
    const states = [...new Set(group.map(tip => tip.state))]
    const counts = states.map(state => [state, group.filter(tip => tip.state === state).length] as const)
    const width = counts.reduce((sum, [, count]) => sum + 21 + String(count).length * 7, 0) + 6
    let out = Math.max(...group.map(tip => dot(tip.at, side))) + 18
    const at = (): Point => [time[0] * along + side[0] * out, time[1] * along + side[1] * out]
    const blocked = () => {
      const [cx, cy] = at()
      return (
        hits([cx - width / 2, cy], [cx + width / 2, cy], 10, '') ||
        pills.some(pill => Math.abs(pill.at[0] - cx) < (pill.width + width) / 2 + 4 && Math.abs(pill.at[1] - cy) < 22)
      )
    }
    for (let step = 0; step < 12 && blocked(); step++) out += 22
    const center = at()
    const nearest = group.reduce((best, tip) =>
      Math.hypot(tip.at[0] - center[0], tip.at[1] - center[1]) < Math.hypot(best.at[0] - center[0], best.at[1] - center[1]) ? tip : best,
    )
    pills.push({ at: center, width, ids: group.map(tip => tip.id), counts, nearest: nearest.at })
  }
  return { labels, pills }
}
