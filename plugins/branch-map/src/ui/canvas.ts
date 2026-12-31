import { type Branch, type BranchMapSnapshot, liveStates, stateRank, type TrunkSync } from '../contracts.ts'
import { dayMarks, xOnMain } from '../days.ts'
import { fitName, labelRoomOf, nameExtentsOn, nameRoom, type Obstacle, placeLabels, type Tip, textWidth, tipLabelWidth, unitVector } from '../labels.ts'
import {
  type Camera,
  centerOn,
  clampCamera,
  frame,
  type Layout,
  layoutBranches,
  mapMargins,
  type NameSides,
  orient,
  type Orientation,
  type OrientationChoice,
  panMargins,
  type Point,
  ray,
  resolveOrientation,
  toScreen,
  toWorld,
  zoomAt,
} from '../layout.ts'
import { liveStacks } from '../model.ts'
import { describeBranch, lineage, nextWaiting, shortAge, spatialNext, stackNext } from '../navigation.ts'
import { decodeView, type Edge, type EdgeChip, edgeChips, encodeView, fitView, openingView, repoKey, restoredView, type ViewBranch } from '../opening.ts'
import { placeTrunkChips, trunkRoom } from '../trunk-chips.ts'
import { stateColors, trunkColor } from './states.ts'

/**
 * The branch map's infinite canvas: an SVG world (main, the rays, the bridges) moved by one transform, a screen layer
 * redrawn each frame (joints, tips, labels and count pills, which keep their pixel size), a minimap whose veil sits outside
 * the view, a hidden `role=tree` and a live region. Ported from the approved mockup's drawing loop; the geometry, the
 * labels and the keyboard moves are the pure modules beside it.
 *
 * The component owns what a person decides (the selection, the orientation, the filter, a fly-to request) and hands it in
 * through `update`; the canvas owns the camera and the keyboard focus and reports what changed through `emit`.
 */

export interface CanvasInput {
  readonly snapshot: BranchMapSnapshot | null
  /** `auto` follows the panel's shape and turns again when it is resized. */
  readonly orientation: OrientationChoice
  readonly selected: string
  /** A state the header's counts narrowed to; `''` for none. */
  readonly filter: string
  /** A one-shot ask: fly to a branch, fit, or zoom; a new `nonce` repeats it. */
  readonly request: { readonly kind: 'none' | 'focus' | 'fit' | 'zoomIn' | 'zoomOut'; readonly id: string; readonly nonce: number }
  /** The view a person last left this panel on (`encodeView`), `''` for none: reopened when `restoredView` allows. */
  readonly saved: string
}

export type CanvasEvent =
  | { readonly _tag: 'Selected'; readonly id: string }
  | { readonly _tag: 'Focused'; readonly id: string }
  | { readonly _tag: 'Zoomed'; readonly percent: number }
  | { readonly _tag: 'OpenedConversation'; readonly id: string }
  | { readonly _tag: 'OpenedFinder' }
  /** A person moved the camera by hand: the view to reopen on (`encodeView`). */
  | { readonly _tag: 'Moved'; readonly view: string }
  /** How many live branches of each state lie off screen. */
  | { readonly _tag: 'OffScreen'; readonly counts: OffScreenCounts }

interface OffScreenCounts {
  readonly question: number
  readonly conflict: number
  readonly landing: number
  readonly working: number
}

const svgNs = 'http://www.w3.org/2000/svg'
let instances = 0

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

/** A trunk head's name as a chip: local main filled, its remote outlined, so the two read apart at a glance. */
const trunkBadge = (input: { readonly name: string; readonly x: number; readonly y: number; readonly width: number; readonly head: 'local' | 'remote' }) =>
  input.head === 'local'
    ? `<g data-trunk-badge="local"><rect x="${input.x}" y="${input.y - 13}" width="${input.width}" height="18" rx="3" fill="${trunkColor}"/><text x="${input.x + input.width / 2}" y="${input.y}" text-anchor="middle" fill="var(--notre-color-bg)" font-size="12.5" font-weight="700">${escapeText(input.name)}</text></g>`
    : `<g data-trunk-badge="remote"><rect x="${input.x}" y="${input.y - 13}" width="${input.width}" height="18" rx="3" fill="var(--notre-color-bg)" stroke="${trunkColor}" stroke-width="1.5"/><text x="${input.x + input.width / 2}" y="${input.y}" text-anchor="middle" fill="${trunkColor}" font-size="12.5" font-weight="700">${escapeText(input.name)}</text></g>`

const badgeWidthOf = (name: string) => Math.round(name.length * 7.6 + 14)

/** Where local main stands against its remote, in the words of a git status line; nothing when that is unknown. */
const syncText = (sync: TrunkSync | null, input: { readonly named: boolean } = { named: true }) => {
  if (sync === null) return null
  if (sync.ahead === 0 && sync.behind === 0) return `= ${sync.remote}`
  return [sync.ahead > 0 ? `↑${sync.ahead}` : '', sync.behind > 0 ? `↓${sync.behind}` : '', input.named ? sync.remote : '']
    .filter(part => part !== '')
    .join(' ')
}

/** The chips of main and its remote: what each says, and how wide that is. Nothing without the times of both heads. */
const trunkHeads = (snapshot: BranchMapSnapshot | null) => {
  const sync = snapshot?.trunkSync ?? null
  if (snapshot === null || sync === null || sync.at === null || sync.remoteAt === null) return null
  const same = sync.ahead === 0 && sync.behind === 0
  const after = (same ? `= ${sync.remote}` : syncText(sync, { named: false })) ?? ''
  return {
    local: { name: snapshot.trunk, at: sync.at, text: after, badge: badgeWidthOf(snapshot.trunk), after: textWidth(after, 11.5) },
    remote: same ? null : { name: sync.remote, at: sync.remoteAt, badge: badgeWidthOf(sync.remote), after: 0 },
  }
}

const syncPaint = `fill="var(--notre-color-fg-muted)" font-size="11.5" font-weight="600" font-variant-numeric="tabular-nums" paint-order="stroke" stroke="var(--notre-color-bg)" stroke-width="4"`

const directions = new Map<string, Point>([
  ['ArrowRight', [1, 0]],
  ['ArrowLeft', [-1, 0]],
  ['ArrowUp', [0, -1]],
  ['ArrowDown', [0, 1]],
])

const rayOpacity = (input: { readonly dimmed: boolean; readonly isLive: boolean; readonly micro: boolean; readonly px: number }): number => {
  if (input.dimmed) return 0.38
  if (input.isLive) return 1
  if (input.micro) return 0.5
  return input.px < 100 ? 0.3 : 0.45
}

const byStateKey = (state: string): Branch['state'] | undefined =>
  state === 'question' || state === 'conflict' || state === 'landing' || state === 'working' || state === 'idle' || state === 'landed' ? state : undefined

const chipWords = { question: 'waiting', conflict: 'conflicted', landing: 'landing', working: 'working', idle: 'idle', landed: 'landed' } as const
const edgeArrows = { left: '◀', right: '▶', top: '▲', bottom: '▼' } as const satisfies Record<Edge, string>
type Corner = 'start' | 'end'
const cornerEdges = {
  landscape: { start: ['left', 'top'], end: ['right', 'bottom'] },
  portrait: { start: ['top', 'left'], end: ['bottom', 'right'] },
} as const satisfies Record<Orientation, Record<Corner, ReadonlyArray<Edge>>>
const cornerPlaces = (orientation: Orientation) =>
  ({
    start: { top: '8px', left: '8px', flexDirection: 'column', alignItems: 'flex-start' },
    end:
      orientation === 'portrait'
        ? { bottom: '8px', left: '8px', flexDirection: 'column', alignItems: 'flex-start' }
        : { top: '8px', right: '8px', flexDirection: 'column', alignItems: 'flex-end' },
  }) satisfies Record<Corner, Partial<CSSStyleDeclaration>>
const cornerFor = (orientation: Orientation, edge: Edge): Corner => (cornerEdges[orientation].start.some(each => each === edge) ? 'start' : 'end')

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

export const attachCanvas = (host: HTMLElement, initial: CanvasInput, emit: (event: CanvasEvent) => void) => {
  const prefix = `branch-map-${++instances}`
  /** What the component asked for; `input` holds it resolved against the viewport's shape. */
  let choice = initial.orientation
  let input: CanvasInput & { readonly orientation: Orientation } = { ...initial, orientation: resolveOrientation(initial.orientation, { width: 0, height: 0 }) }
  let layout: Layout | null = null
  let branches: ReadonlyArray<Branch> = []
  let byId = new Map<string, Branch>()
  let camera: Camera = { k: 1, x: 0, y: 0 }
  let placed = false
  let focus = ''
  let hover = ''
  let lastPercent = -1
  let frameRequest = 0
  let flight = 0
  /** Where the running flight lands, or `null` when the camera is still. */
  let flightTarget: Camera | null = null

  const viewport = document.createElement('div')
  viewport.tabIndex = 0
  viewport.setAttribute('role', 'application')
  viewport.setAttribute('aria-roledescription', 'branch map')
  viewport.setAttribute(
    'aria-label',
    'Branch map. Arrow keys move between branches, Alt with an arrow walks the stack, Enter opens one, O opens its thread, N jumps to the next branch waiting on you, F zooms to it, 0 fits the map.',
  )
  viewport.dataset['branchMapViewport'] = ''
  Object.assign(viewport.style, {
    position: 'absolute',
    inset: '0',
    overflow: 'hidden',
    touchAction: 'none',
    cursor: 'grab',
    outline: 'none',
    userSelect: 'none',
  })
  const svg = document.createElementNS(svgNs, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  Object.assign(svg.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block' })
  const world = document.createElementNS(svgNs, 'g')
  const screen = document.createElementNS(svgNs, 'g')
  /** main, in screen space under the rays. */
  const trunk = document.createElementNS(svgNs, 'g')
  svg.append(trunk, world, screen)
  const mini = document.createElement('div')
  mini.dataset['branchMapMinimap'] = ''
  Object.assign(mini.style, {
    position: 'absolute',
    right: '12px',
    bottom: '12px',
    overflow: 'hidden',
    cursor: 'pointer',
    borderRadius: '6px',
    border: '1px solid var(--notre-color-border)',
    background: 'var(--notre-color-bg-raised)',
  })
  const sizeMinimap = () =>
    Object.assign(mini.style, {
      width: input.orientation === 'portrait' ? '64px' : '240px',
      height: input.orientation === 'portrait' ? '200px' : '72px',
      display: host.clientWidth > 0 && host.clientWidth < 480 ? 'none' : 'block',
    })
  mini.setAttribute('aria-hidden', 'true')
  const miniCanvas = document.createElement('canvas')
  Object.assign(miniCanvas.style, { width: '100%', height: '100%', display: 'block' })
  mini.append(miniCanvas)
  const live = document.createElement('div')
  live.setAttribute('aria-live', 'polite')
  live.dataset['branchMapLive'] = ''
  const tree = document.createElement('ul')
  tree.setAttribute('role', 'tree')
  tree.setAttribute('aria-label', 'Branches by stack')
  tree.id = `${prefix}-tree`
  for (const hidden of [live, tree])
    Object.assign(hidden.style, { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' })
  viewport.setAttribute('aria-owns', tree.id)
  viewport.append(svg, mini)
  const chipLayers = new Map<Corner, HTMLDivElement>(
    (['start', 'end'] as const).map(corner => {
      const layer = document.createElement('div')
      layer.dataset['branchMapChips'] = corner
      Object.assign(layer.style, { position: 'absolute', display: 'flex', gap: '6px', padding: '4px', boxSizing: 'border-box', pointerEvents: 'none' })
      return [corner, layer]
    }),
  )
  const placeChipLayers = () => {
    const places = cornerPlaces(input.orientation)
    for (const [corner, layer] of chipLayers) {
      Object.assign(layer.style, { top: '', right: '', bottom: '', left: '' })
      Object.assign(layer.style, places[corner])
    }
  }
  placeChipLayers()
  host.append(viewport, ...chipLayers.values(), live, tree)

  const size = () => ({ width: viewport.clientWidth, height: viewport.clientHeight })
  const viewBranches = (): ReadonlyArray<ViewBranch> => branches.map(branch => ({ id: branch.id, state: branch.state, activity: branch.tipAt }))
  const screenOf = (point: Point) => toScreen(input.orientation, camera, point)
  const now = () => input.snapshot?.readAt ?? 0

  const announce = (text: string) => {
    live.textContent = ''
    requestAnimationFrame(() => {
      live.textContent = text
    })
  }

  const schedule = () => {
    if (frameRequest !== 0) return
    frameRequest = requestAnimationFrame(() => {
      frameRequest = 0
      draw()
    })
  }

  const flyTo = (target: Camera, ms = 380) => {
    cancelAnimationFrame(flight)
    flightTarget = target
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the flight reassigns `camera` each frame; it eases from where it started.
    const from = camera
    const start = performance.now()
    const duration = reducedMotion() ? 1 : ms
    const step = (time: number) => {
      const p = Math.min(1, (time - start) / duration)
      const e = 1 - (1 - p) ** 3
      camera = { k: from.k + (target.k - from.k) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e }
      draw()
      if (p < 1) flight = requestAnimationFrame(step)
      else flightTarget = null
    }
    flight = requestAnimationFrame(step)
  }

  const middleOf = (id: string): Point | undefined => {
    const segment = layout?.segments.get(id)
    return segment === undefined ? undefined : [(segment.x0 + segment.x1) / 2, (segment.y0 + segment.y1) / 2]
  }

  /** Room for the widest drawn name, so Fit and the pan limits never cut one off. */
  let labelRoom = 0
  /** The tips of each side and the whole names drawn there, so a drag can bring one of them whole into view. */
  let nameExtents: NameSides = { live: [], parked: [], right: [] }
  const margins = () => mapMargins({ orientation: input.orientation, viewport: size(), labelRoom })
  const roomBesideMain = () => {
    const heads = trunkHeads(input.snapshot)
    return heads === null ? 0 : trunkRoom(heads.remote === null ? [heads.local] : [heads.local, heads.remote])
  }
  /** Where a branch being looked at sits: a little toward the live side. */
  const focusAt = (): Point => (input.orientation === 'portrait' ? [0.4, 0.5] : [0.42, 0.5])
  const opening = (drawn: Layout) =>
    openingView({ layout: drawn, orientation: input.orientation, viewport: size(), branches: viewBranches(), trunkRoom: roomBesideMain() }).camera
  /** Fit: the whole map, and with the parked branches hidden never less than the view the map opens with. */
  const fitAll = () => {
    if (layout === null) return camera
    const [orientation, viewport] = [input.orientation, size()]
    const whole = frame(orientation, viewport, layout.bounds, margins())
    if (liveStacks(branches).length < branches.length) return whole
    return fitView({ layout, orientation, viewport, branches: viewBranches(), opening: opening(layout), whole })
  }
  /** Where a person's own move takes the camera: never past the whole map, never so far that a name it shows is cut. */
  const reach = (at: Camera) =>
    panMargins({
      orientation: input.orientation,
      viewport: size(),
      labelRoom,
      k: at.k,
      bounds: layout?.bounds ?? { left: 0, right: 1, top: 0, bottom: 0 },
      names: nameExtents,
    })
  const held = (next: Camera) => (layout === null ? next : clampCamera(input.orientation, size(), layout.bounds, next, margins(), reach(next)))

  /**
   * The view a person left, if it still holds; otherwise now, the newest live work and what needs the person. A view
   * more than a screen past where a drag can reach was saved against a bigger map than today's and would open on empty
   * space, so it is pulled back onto the map; a nearer one reopens exactly as left.
   */
  const place = () => {
    if (layout === null || viewport.clientWidth === 0) return
    const root = input.snapshot?.root ?? ''
    const restored = restoredView({ saved: decodeView(input.saved), root, orientation: input.orientation, now: now(), branches: viewBranches() })
    if (restored === undefined) {
      camera = opening(layout)
      placed = true
      return
    }
    const pulled = held(restored)
    const stale = Math.abs(pulled.x - restored.x) > size().width || Math.abs(pulled.y - restored.y) > size().height
    camera = stale ? pulled : restored
    placed = true
  }

  let movedTimer: ReturnType<typeof setTimeout> | undefined
  /** A person moved the camera: say where, once they stop, so the panel reopens there. */
  const movedByHand = () => {
    clearTimeout(movedTimer)
    movedTimer = setTimeout(() => {
      const root = input.snapshot?.root
      if (root === undefined) return
      emit({ _tag: 'Moved', view: encodeView({ camera, at: now(), orientation: input.orientation, repo: repoKey(root) }) })
    }, 500)
  }

  let chipKey = ''
  let countsKey = ''
  const drawerOpen = () => input.selected !== '' && byId.has(input.selected)
  const flyToChip = (chip: EdgeChip) => {
    const middle = middleOf(chip.ids[0] ?? '')
    if (middle === undefined) return
    flyTo(centerOn(input.orientation, size(), middle, Math.min(0.9, Math.max(0.6, camera.k))))
    movedByHand()
  }
  /** The live work off screen, pinned to the edge it lies past; rebuilt only when what it says changes. */
  const drawChips = () => {
    const chips = layout === null ? [] : edgeChips({ layout, orientation: input.orientation, camera, viewport: size(), branches: viewBranches() })
    const counts = { question: 0, conflict: 0, landing: 0, working: 0 }
    for (const chip of chips)
      for (const id of chip.ids) {
        const state = byId.get(id)?.state
        if (state === 'question' || state === 'conflict' || state === 'landing' || state === 'working') counts[state] += 1
      }
    const nextCounts = JSON.stringify(counts)
    if (nextCounts !== countsKey) {
      countsKey = nextCounts
      emit({ _tag: 'OffScreen', counts })
    }
    const nextKey = chips.map(chip => `${chip.edge}${chip.state}${chip.count}${shortAge(chip.oldest, now())}`).join('|')
    if (nextKey === chipKey) return
    chipKey = nextKey
    for (const [corner, layer] of chipLayers)
      layer.replaceChildren(
        ...chips
          .filter(chip => cornerFor(input.orientation, chip.edge) === corner)
          .map(chip => {
            const button = document.createElement('button')
            button.type = 'button'
            button.dataset['branchMapChip'] = `${chip.edge}:${chip.state ?? 'more'}`
            const words = chip.state === null ? `+${chip.count}` : `${chip.count} ${chipWords[chip.state]} · ${shortAge(chip.oldest, now())}`
            button.textContent = `${edgeArrows[chip.edge]} ${words}`
            button.setAttribute('aria-label', `${words}, off screen; fly there`)
            Object.assign(button.style, {
              pointerEvents: 'auto',
              font: '600 12px var(--notre-font-sans)',
              padding: '3px 9px',
              borderRadius: 'var(--notre-radius-md, 6px)',
              border: `1px solid ${chip.state === null ? 'var(--notre-color-border)' : stateColors[chip.state]}`,
              background: 'var(--notre-color-bg-raised)',
              color: 'var(--notre-color-fg)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            })
            // A drag ending on the same button can still produce a native click.
            let press: Point | null = null
            let dragged = false
            button.addEventListener('pointerdown', event => {
              press = [event.clientX, event.clientY]
              dragged = false
            })
            button.addEventListener('pointermove', event => {
              if (press !== null && Math.abs(event.clientX - press[0]) + Math.abs(event.clientY - press[1]) > 3) dragged = true
            })
            button.addEventListener('click', event => {
              press = null
              if (!dragged || event.detail === 0) flyToChip(chip)
            })
            return button
          }),
      )
  }

  const keepInView = (id: string) => {
    const segment = layout?.segments.get(id)
    if (segment === undefined) return schedule()
    const [x, y] = screenOf([segment.x1, segment.y1])
    const { width, height } = size()
    const margin = Math.min(140, width / 4, height / 4)
    if (x > margin && x < width - margin && y > margin && y < height - margin) return schedule()
    const middle = middleOf(id)
    if (middle !== undefined) flyTo(centerOn(input.orientation, size(), middle, Math.max(camera.k, 0.9)), 320)
  }

  const setFocus = (id: string) => {
    const branch = byId.get(id)
    if (branch === undefined) return
    focus = id
    viewport.setAttribute('aria-activedescendant', `${prefix}-node-${id}`)
    keepInView(id)
    announce(describeBranch(branches, branch, now()))
    emit({ _tag: 'Focused', id })
  }

  const firstFocus = () =>
    branches
      .toSorted((a, b) => stateRank(a.state) - stateRank(b.state) || b.tipAt - a.tipAt || a.id.localeCompare(b.id))
      .find(branch => layout?.segments.has(branch.id))?.id ?? ''

  const tipPoints = () => {
    const out = new Map<string, Point>()
    for (const [id, segment] of layout?.segments ?? []) out.set(id, screenOf([segment.x1, segment.y1]))
    return out
  }

  // ----------------------------------------------------------------------------------------------- the world layer
  const buildWorld = () => {
    lastStrokes = ''
    world.replaceChildren()
    if (layout === null) return
    // main is drawn in the screen layer, clipped to the view: a long non-scaling stroke in this transformed group is
    // re-rasterised whole on every pan frame (250 ms frames in the mockup, 17 ms once it moved).
    const parts: Array<string> = []
    for (const bridge of layout.bridges) {
      const first = layout.segments.get(bridge.id)
      const branch = byId.get(bridge.id)
      if (first === undefined || branch === undefined) continue
      const [ux, uy] = unitVector([first.x0, first.y0], [first.x1, first.y1])
      const r = Math.min(10, (bridge.bx - bridge.ax) / 2)
      parts.push(
        `<path data-bridge="${escapeText(bridge.id)}" d="M${bridge.ax},${bridge.ay} L${bridge.bx - r},${bridge.ay} Q${bridge.bx},${bridge.ay} ${bridge.bx + r * ux},${bridge.ay + r * uy}" fill="none" stroke="${stateColors[branch.state]}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`,
      )
    }
    for (const [id, segment] of layout.segments) {
      const branch = byId.get(id)
      if (branch === undefined) continue
      const key = escapeText(id)
      parts.push(
        `<line data-ray="${key}" x1="${segment.x0}" y1="${segment.y0}" x2="${segment.x1}" y2="${segment.y1}" stroke="${stateColors[branch.state]}" stroke-linecap="round" vector-effect="non-scaling-stroke"${branch.state === 'landed' ? ' stroke-dasharray="5 4"' : ''}/>`,
        `<line data-hit="${key}" x1="${segment.x0}" y1="${segment.y0}" x2="${segment.x1}" y2="${segment.y1}" stroke="transparent" stroke-width="16" vector-effect="non-scaling-stroke" style="cursor:pointer"/>`,
      )
    }
    world.innerHTML = parts.join('')
  }

  // ----------------------------------------------------------------------------------------------- the screen layer
  const lit = (): ReadonlySet<string> | null => {
    if (input.selected !== '' && byId.has(input.selected)) return lineage(branches, input.selected)
    if (hover !== '' && byId.has(hover)) return lineage(branches, hover)
    if (input.filter !== '') return new Set(branches.filter(branch => branch.state === input.filter).flatMap(branch => [...lineage(branches, branch.id)]))
    return null
  }

  const tipGlyph = (branch: Branch, [x, y]: Point, micro: boolean, opacity: number) => {
    const color = stateColors[branch.state]
    const r = micro ? 6 : 4.5
    const pulse = reducedMotion()
      ? ''
      : `<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${color}" stroke-width="2"><animate attributeName="r" values="${r};${r + 8};${r}" dur="2s" repeatCount="indefinite"/><animate attributeName="opacity" values=".8;0;.8" dur="2s" repeatCount="indefinite"/></circle>`
    switch (branch.state) {
      case 'working':
        return `<g opacity="${opacity}"><circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>${pulse}</g>`
      case 'question':
        return `<g opacity="${opacity}"><circle cx="${x}" cy="${y}" r="${r + 3}" fill="${color}"/><text x="${x}" y="${y + 4}" text-anchor="middle" fill="var(--notre-color-bg)" font-size="11" font-weight="800">?</text></g>`
      case 'conflict':
        return `<g opacity="${opacity}"><circle cx="${x}" cy="${y}" r="${r + 3}" fill="${color}"/><path d="M${x - 3},${y - 3} L${x + 3},${y + 3} M${x + 3},${y - 3} L${x - 3},${y + 3}" stroke="var(--notre-color-bg)" stroke-width="2" stroke-linecap="round"/></g>`
      case 'landing':
        return `<g opacity="${opacity}"><rect x="${x - r}" y="${y - r}" width="${r * 2}" height="${r * 2}" rx="1.5" fill="${color}" transform="rotate(45 ${x} ${y})"/></g>`
      case 'landed':
        return `<path opacity="${opacity}" d="M${x - 4},${y} L${x - 1},${y + 3} L${x + 4},${y - 3}" fill="none" stroke="${color}" stroke-width="2"/>`
      case 'idle':
        return `<circle opacity="${opacity * 0.8}" cx="${x}" cy="${y}" r="${r - 1}" fill="var(--notre-color-bg)" stroke="${color}" stroke-width="1.6"/>`
    }
  }

  /** A joint is a hollow ring with a knockout halo, so the lines meeting there read as passing through one station. */
  const jointGlyph = ([x, y]: Point, color: string, micro: boolean, opacity: number) =>
    `<circle cx="${x}" cy="${y}" r="${micro ? 6.5 : 5}" fill="var(--notre-color-bg)" stroke="${color}" stroke-width="${micro ? 3 : 2.5}" opacity="${opacity}"/><circle cx="${x}" cy="${y}" r="${micro ? 9 : 7.5}" fill="none" stroke="var(--notre-color-bg)" stroke-width="2" opacity="${opacity}"/>`

  let lastStrokes = ''
  /** The rays' widths and opacities; only zoom bands, the selection, the hover and the filter change them, never a pan. */
  const restyleRays = (micro: boolean, px: number, lights: ReadonlySet<string> | null) => {
    if (layout === null) return
    for (const element of world.querySelectorAll<SVGElement>('[data-ray], [data-bridge]')) {
      const id = element.dataset['ray'] ?? element.dataset['bridge'] ?? ''
      const branch = byId.get(id)
      const segment = layout.segments.get(id)
      if (branch === undefined) continue
      const isLive = liveStates.has(branch.state)
      const base = micro ? (isLive ? 5 : 3) : isLive ? 2.2 : 1.3
      const depth = segment === undefined ? 0 : Math.min(segment.index + (layout.units[segment.unit]?.parentUnit === null ? 0 : 1), 3)
      element.setAttribute('stroke-width', String((input.selected === id || focus === id ? base + 2 : base) * (1 - depth * 0.12)))
      element.setAttribute('opacity', String(rayOpacity({ dimmed: lights !== null && !lights.has(id), isLive, micro, px })))
    }
  }

  /** main from its oldest fork to now, clipped to the view, with its arrow: pixel-sized and only as long as what shows. */
  const mainLine = (width: number, height: number) => {
    if (layout === null) return ''
    const [ax, ay] = screenOf([layout.bounds.left, 0])
    const [bx, by] = screenOf([layout.now, 0])
    const clip = (value: number, high: number) => Math.min(high + 20, Math.max(-20, value))
    const [x1, y1, x2, y2] = [clip(ax, width), clip(ay, height), clip(bx, width), clip(by, height)]
    const [dx, dy] = orient(input.orientation, [1, 0])
    const [nx, ny] = [-dy, dx]
    const arrow = `<path d="M${bx - nx * 7},${by - ny * 7} L${bx + dx * 14},${by + dy * 14} L${bx + nx * 7},${by + ny * 7} Z" fill="${trunkColor}"/>`
    if (x1 === x2 && y1 === y2) return arrow
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${trunkColor}" stroke-opacity=".18" stroke-width="12" stroke-linecap="round"/><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${trunkColor}" stroke-width="4" stroke-linecap="round"/>${arrow}`
  }

  /** The day ruler and main's midnight notches, in screen space and only where they show, so a pan redraws a few short lines. */
  const drawDays = (width: number, height: number): Array<string> => {
    if (layout === null) return []
    const marks = dayMarks({ layout, now: now(), floor: layout.bounds.left - 400 })
    const portrait = input.orientation === 'portrait'
    const out: Array<string> = [
      portrait
        ? `<rect data-day-ruler="" x="0" y="0" width="124" height="${height}" fill="var(--notre-color-bg-raised)" opacity=".9"/><line x1="124" x2="124" y1="0" y2="${height}" stroke="var(--notre-color-border)"/>`
        : `<rect data-day-ruler="" x="0" y="0" width="${width}" height="28" fill="var(--notre-color-bg-raised)" opacity=".9"/><line x1="0" x2="${width}" y1="28" y2="28" stroke="var(--notre-color-border)"/>`,
    ]
    for (const tick of marks.ticks) {
      const [sx, sy] = screenOf([tick.x, 0])
      const along = portrait ? sy : sx
      const edge = portrait ? height : width
      const inViewport = along > 0 && along < edge
      const near = sx > -10 && sx < width + 10 && sy > -10 && sy < height + 10
      if (tick.midnight && inViewport)
        out.push(
          portrait
            ? `<line data-day-midnight="" x1="124" x2="${width}" y1="${sy}" y2="${sy}" stroke="var(--notre-color-border)" stroke-dasharray="3 4"/>`
            : `<line data-day-midnight="" x1="${sx}" x2="${sx}" y1="28" y2="${height}" stroke="var(--notre-color-border)" stroke-dasharray="3 4"/>`,
        )
      if (inViewport)
        out.push(
          portrait
            ? `<line data-day-tick="${tick.midnight ? 'midnight' : 'noon'}" x1="${tick.midnight ? 112 : 118}" x2="124" y1="${sy}" y2="${sy}" stroke="var(--notre-color-fg-muted)"/>`
            : `<line data-day-tick="${tick.midnight ? 'midnight' : 'noon'}" x1="${sx}" x2="${sx}" y1="${tick.midnight ? 16 : 22}" y2="28" stroke="var(--notre-color-fg-muted)"/>`,
        )
      if (near && tick.midnight)
        out.push(
          portrait
            ? `<line data-day-notch="midnight" x1="${sx - 9}" x2="${sx + 9}" y1="${sy}" y2="${sy}" stroke="${trunkColor}" stroke-width="2.5" stroke-linecap="round"/>`
            : `<line data-day-notch="midnight" x1="${sx}" x2="${sx}" y1="${sy - 9}" y2="${sy + 9}" stroke="${trunkColor}" stroke-width="2.5" stroke-linecap="round"/>`,
        )
    }
    for (const day of marks.days) {
      const [fromX, fromY] = screenOf([day.startX, 0])
      const [toX, toY] = screenOf([day.endX, 0])
      const low = portrait ? toY : fromX
      const high = portrait ? fromY : toX
      const reach = portrait ? height : width
      if (high - low < 70 || high < 0 || low > reach) continue
      const text = escapeText(day.label)
      if (portrait) {
        const y = Math.min(high - 8, height - 8)
        if (y > 12)
          out.push(`<text data-day-label="ruler" x="10" y="${y}" fill="var(--notre-color-fg-muted)" font-size="11.5" font-weight="500">${text}</text>`)
        continue
      }
      const widthOf = textWidth(day.label, 11.5)
      const lead = Math.max(2, Math.min(Math.max(low, 0) + 6, high - widthOf - 6))
      out.push(`<text data-day-label="ruler" x="${lead}" y="18" fill="var(--notre-color-fg-muted)" font-size="11.5" font-weight="500">${text}</text>`)
    }
    return out
  }

  /**
   * main and its remote where their heads sit on main, each a dot on the line and a chip beside it on the parked side:
   * the filled `main` and the outlined `main@origin`, one chip with `= main@origin` when they are the same revision. A
   * head off screen is held at the edge it lies past. Without the heads' times, one chip names main at its newest end.
   * The live and parked sides are named at main's end.
   */
  const trunkMarks = (width: number, height: number): Array<string> => {
    if (layout === null) return []
    const portrait = input.orientation === 'portrait'
    const [mx, my] = screenOf([layout.now, 0])
    const name = input.snapshot?.trunk ?? 'main'
    const heads = trunkHeads(input.snapshot)
    /** The live and parked sides, named at main's end; the drawing puts "parked" where no chip covers it. */
    const sides = ([px, py]: Point) =>
      portrait
        ? `<text x="${mx - 8}" y="18" text-anchor="end" fill="var(--notre-color-fg-subtle)" font-size="11.5">◀ live</text><text data-side="parked" x="${px}" y="${py}" fill="var(--notre-color-fg-subtle)" font-size="11.5">inactive ▶</text>`
        : `<text x="${mx + 12}" y="${my - 12}" fill="var(--notre-color-fg-subtle)" font-size="11">live</text><text data-side="parked" x="${px}" y="${py}" fill="var(--notre-color-fg-subtle)" font-size="11">inactive</text>`
    if (heads === null) {
      const badgeWidth = badgeWidthOf(name)
      const sync = syncText(input.snapshot?.trunkSync ?? null)
      const [x, y] = portrait ? [mx - badgeWidth / 2, 42] : [mx + 30, my + 4]
      return [
        sides(portrait ? [mx + 8, 18] : [mx + 12, my + 20]),
        trunkBadge({ name, x, y, width: badgeWidth, head: 'local' }),
        sync === null ? '' : `<text data-trunk-sync x="${x + badgeWidth + 8}" y="${y}" ${syncPaint}>${escapeText(sync)}</text>`,
      ]
    }
    const pinned = ([x, y]: Point): Point => (portrait ? [x, Math.min(height - 12, Math.max(52, y))] : [Math.min(width - 12, Math.max(12, x)), y])
    const onMain = (drawn: Layout, at: number) => pinned(screenOf([xOnMain({ layout: drawn, now: now(), at }), 0]))
    const local = { ...heads.local, at: onMain(layout, heads.local.at) }
    const remote = heads.remote === null ? null : { ...heads.remote, at: onMain(layout, heads.remote.at) }
    const places = placeTrunkChips({ orientation: input.orientation, width, end: [mx, my], local, remote })
    const dot = ([x, y]: Point, fill: string) => `<circle cx="${x}" cy="${y}" r="5" fill="${fill}" stroke="${trunkColor}" stroke-width="2"/>`
    const [lx, ly] = places.local
    const out = [
      sides(places.parked),
      dot(local.at, trunkColor),
      trunkBadge({ name, x: lx, y: ly, width: local.badge, head: 'local' }),
      local.text === '' ? '' : `<text data-trunk-sync x="${lx + local.badge + 8}" y="${ly}" ${syncPaint}>${escapeText(local.text)}</text>`,
    ]
    if (remote !== null && places.remote !== null)
      out.push(
        dot(remote.at, 'var(--notre-color-bg)'),
        trunkBadge({ name: remote.name, x: places.remote[0], y: places.remote[1], width: remote.badge, head: 'remote' }),
      )
    return out
  }

  const draw = () => {
    if (layout === null) {
      screen.innerHTML = ''
      trunk.innerHTML = ''
      drawChips()
      return
    }
    const [ra, rb] = orient(input.orientation, [1, 0])
    const [rc, rd] = orient(input.orientation, [0, 1])
    world.setAttribute('transform', `matrix(${ra * camera.k} ${rb * camera.k} ${rc * camera.k} ${rd * camera.k} ${camera.x} ${camera.y})`)
    const percent = Math.round(camera.k * 100)
    if (percent !== lastPercent) {
      lastPercent = percent
      emit({ _tag: 'Zoomed', percent })
    }
    const px = ray * camera.k
    const micro = px >= 260
    const lights = lit()
    const { width, height } = size()
    const inView = ([x, y]: Point, margin = 60) => x > -margin && x < width + margin && y > -margin && y < height + margin

    const strokesKey = `${micro}|${px < 100}|${input.selected}|${focus}|${hover}|${input.filter}`
    if (strokesKey !== lastStrokes) {
      lastStrokes = strokesKey
      restyleRays(micro, px, lights)
    }

    trunk.innerHTML = mainLine(width, height)
    const out: Array<string> = drawDays(width, height)
    const tips: Array<Tip> = []
    const obstacles: Array<Obstacle> = []
    const meta = new Map<string, { readonly branch: Branch; readonly at: Point; readonly opacity: number; readonly text: string; readonly ageText: string }>()
    const forced = -9
    for (const unit of layout.units) {
      const fork = screenOf([unit.x, 0])
      if (unit.parentUnit === null && 24 * camera.k >= 30 && inView(fork))
        out.push(`<circle cx="${fork[0]}" cy="${fork[1]}" r="3" fill="var(--notre-color-bg)" stroke="${trunkColor}" stroke-width="2"/>`)
      unit.chain.forEach((id, index) => {
        const segment = layout?.segments.get(id)
        const branch = byId.get(id)
        if (segment === undefined || branch === undefined) return
        const from = screenOf([segment.x0, segment.y0])
        const at = screenOf([segment.x1, segment.y1])
        if (!inView(at, 300) && !inView(from, 300)) return
        obstacles.push({ a: from, b: at, own: id })
        const opacity = lights !== null && !lights.has(id) ? 0.25 : 1
        const previous = index === 0 ? undefined : byId.get(unit.chain[index - 1] ?? '')
        if (previous !== undefined) out.push(jointGlyph(from, stateColors[previous.state], micro, opacity))
        if (micro) {
          const count = branch.revisions.length
          branch.revisions.toReversed().forEach((_, k) => {
            const f = 0.18 + 0.64 * (count === 1 ? 0.5 : k / (count - 1))
            out.push(
              `<circle cx="${from[0] + (at[0] - from[0]) * f}" cy="${from[1] + (at[1] - from[1]) * f}" r="${liveStates.has(branch.state) ? 3.6 : 3}" fill="var(--notre-color-bg)" stroke="${stateColors[branch.state]}" stroke-width="2" opacity="${opacity}"/>`,
            )
          })
        }
        if (!inView(at, 20)) return
        const priority =
          (focus === id ? -12 : input.selected === id || hover === id ? -10 : 0) + stateRank(branch.state) + (lights !== null && lights.has(id) ? -0.5 : 0)
        const ageText = ` ${shortAge(branch.tipAt, now())}`
        const place = { at, from, side: unit.side, last: index === unit.chain.length - 1 }
        // A portrait name runs level toward the screen's near edge; a landscape one runs up or down, into the map's margin.
        const text = input.orientation === 'portrait' ? fitName({ name: branch.name, age: ageText, room: nameRoom(place, width) }) : branch.name
        tips.push({
          id,
          ...place,
          priority,
          state: branch.state,
          width: tipLabelWidth({ name: text, age: ageText }),
          nameless: text === '',
        })
        meta.set(id, { branch, at, opacity, text, ageText })
      })
    }
    for (const bridge of layout.bridges) {
      const a = screenOf([bridge.ax, bridge.ay])
      const b = screenOf([bridge.bx, bridge.ay])
      obstacles.push({ a, b, own: bridge.id })
      const parent = byId.get(bridge.from)
      if (parent === undefined || !inView(a)) continue
      const dim = lights !== null && !lights.has(bridge.id) && !lights.has(parent.id)
      out.push(jointGlyph(a, stateColors[parent.state], micro, dim ? 0.25 : 1))
    }

    const capitals = new Set(
      tips
        .filter(tip => tip.state === 'question' || tip.state === 'conflict')
        .toSorted((a, b) => a.priority - b.priority)
        .slice(0, 12)
        .map(tip => tip.id),
    )
    const placement = placeLabels({
      orientation: input.orientation,
      tips,
      obstacles,
      forced,
      labelled: tip =>
        (liveStates.has(meta.get(tip.id)?.branch.state ?? 'idle') ? px >= 70 : px >= 210) ||
        capitals.has(tip.id) ||
        tip.priority < 0 ||
        (lights !== null && lights.has(tip.id) && px > 50),
    })
    for (const label of placement.labels) {
      const info = meta.get(label.id)
      if (info === undefined) continue
      const isLive = liveStates.has(info.branch.state)
      const width = Math.hypot(label.b[0] - label.a[0], label.b[1] - label.a[1])
      const ring =
        focus === label.id
          ? `<rect x="${label.flipped ? -width - 4 : -6}" y="-11.5" width="${width + 8}" height="22" rx="4" fill="none" stroke="var(--notre-color-focus)" stroke-width="2"/>`
          : ''
      out.push(
        `<g opacity="${info.opacity}" transform="translate(${label.a[0]},${label.a[1]}) rotate(${label.angle})"><rect x="${label.flipped ? -width - 1 : -3}" y="-8.5" width="${width + 2}" height="16" rx="3" fill="var(--notre-color-bg)" opacity=".82"/>${ring}<text x="0" y="4.2" text-anchor="${label.flipped ? 'end' : 'start'}" font-size="12.5" font-family="var(--notre-font-sans)" font-weight="${isLive ? 600 : 400}" fill="${isLive ? 'var(--notre-color-fg)' : 'var(--notre-color-fg-muted)'}">${escapeText(info.text)}<tspan font-size="11" font-weight="400" fill="var(--notre-color-fg-subtle)">${escapeText(info.ageText)}</tspan></text></g>`,
      )
    }
    const pilled = new Set<string>()
    for (const pill of placement.pills) {
      for (const id of pill.ids) pilled.add(id)
      const [cx, cy] = pill.at
      const e = unitVector(pill.at, pill.nearest)
      const counts = pill.counts
        .toSorted(([a], [b]) => stateRank(byStateKey(a) ?? 'idle') - stateRank(byStateKey(b) ?? 'idle'))
        .map(
          ([state, count], index) =>
            `<tspan dx="${index === 0 ? 0 : 9}" fill="${stateColors[byStateKey(state) ?? 'idle']}">●</tspan><tspan dx="3">${count}</tspan>`,
        )
        .join('')
      out.push(
        `<line x1="${cx + e[0] * 12}" y1="${cy + e[1] * 12}" x2="${pill.nearest[0] - e[0] * 6}" y2="${pill.nearest[1] - e[1] * 6}" stroke="var(--notre-color-border-strong)" stroke-width="1"/>`,
        `<g data-pill="${cx},${cy}" style="cursor:zoom-in"><rect x="${cx - pill.width / 2}" y="${cy - 10}" width="${pill.width}" height="20" rx="10" fill="var(--notre-color-bg-raised)" stroke="var(--notre-color-border)"/><text x="${cx - pill.width / 2 + 7}" y="${cy + 4}" font-size="11.5" font-family="var(--notre-font-sans)" font-weight="600" fill="var(--notre-color-fg)">${counts}</text></g>`,
      )
    }
    for (const tip of tips) {
      if (pilled.has(tip.id)) continue
      const info = meta.get(tip.id)
      if (info === undefined) continue
      out.push(tipGlyph(info.branch, tip.at, micro, info.opacity))
      if (focus === tip.id) out.push(`<circle cx="${tip.at[0]}" cy="${tip.at[1]}" r="13" fill="none" stroke="var(--notre-color-focus)" stroke-width="2.5"/>`)
    }

    out.push(...trunkMarks(width, height))
    screen.innerHTML = out.join('')
    drawMinimap()
    drawChips()
  }

  // ----------------------------------------------------------------------------------------------- the minimap
  let miniRect = { x: 0, y: 0, w: 0, h: 0 }
  let miniDrag: Point | null = null
  const miniMap = () => {
    const width = mini.clientWidth
    const height = mini.clientHeight
    const bounds = layout?.bounds ?? { left: 0, right: 1, top: 0, bottom: 1 }
    const a = orient(input.orientation, [bounds.left, bounds.top])
    const b = orient(input.orientation, [bounds.right, bounds.bottom])
    const [ox0, ox1, oy0, oy1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[1], b[1])]
    const k = Math.min(width / (ox1 - ox0 || 1), height / (oy1 - oy0 || 1))
    const fx = (width - (ox1 - ox0) * k) / 2
    const fy = (height - (oy1 - oy0) * k) / 2
    return {
      width,
      height,
      k,
      to: (point: Point): Point => {
        const [ox, oy] = orient(input.orientation, point)
        return [fx + (ox - ox0) * k, fy + (oy - oy0) * k]
      },
      from: ([mx, my]: Point): Point => {
        const [ox, oy] = [(mx - fx) / k + ox0, (my - fy) / k + oy0]
        return input.orientation === 'portrait' ? [-oy, ox] : [ox, oy]
      },
    }
  }
  const cssColor = (value: string) => {
    const name = /^var\((--[^)]+)\)$/.exec(value)?.[1]
    return name === undefined ? value : getComputedStyle(host).getPropertyValue(name).trim() || '#999'
  }
  const drawMinimap = () => {
    if (layout === null || mini.clientWidth === 0) return
    const map = miniMap()
    const ratio = globalThis.devicePixelRatio || 1
    if (miniCanvas.width !== map.width * ratio || miniCanvas.height !== map.height * ratio) {
      miniCanvas.width = map.width * ratio
      miniCanvas.height = map.height * ratio
    }
    const context = miniCanvas.getContext('2d')
    if (context === null) return
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    context.clearRect(0, 0, map.width, map.height)
    context.lineWidth = 1.5
    for (const [id, segment] of layout.segments) {
      const branch = byId.get(id)
      if (branch === undefined) continue
      context.strokeStyle = cssColor(stateColors[branch.state])
      context.globalAlpha = liveStates.has(branch.state) ? 0.9 : 0.35
      context.beginPath()
      context.moveTo(...map.to([segment.x0, segment.y0]))
      context.lineTo(...map.to([segment.x1, segment.y1]))
      context.stroke()
    }
    context.globalAlpha = 1
    context.strokeStyle = cssColor(trunkColor)
    context.lineWidth = 2
    context.beginPath()
    context.moveTo(...map.to([layout.bounds.left, 0]))
    context.lineTo(...map.to([layout.now, 0]))
    context.stroke()
    // VS Code's minimap: everything outside the view is veiled; the view is a lit slider you can drag.
    const { width, height } = size()
    const a = map.to(toWorld(input.orientation, camera, [0, 0]))
    const b = map.to(toWorld(input.orientation, camera, [width, height]))
    miniRect = { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) }
    context.fillStyle = cssColor('var(--notre-color-bg-raised)')
    context.globalAlpha = 0.62
    context.beginPath()
    context.rect(0, 0, map.width, map.height)
    context.rect(miniRect.x, miniRect.y, miniRect.w, miniRect.h)
    context.fill('evenodd')
    context.globalAlpha = miniDrag === null ? 0.55 : 0.8
    context.strokeStyle = cssColor('var(--notre-color-fg)')
    context.lineWidth = 1
    context.strokeRect(miniRect.x + 0.5, miniRect.y + 0.5, miniRect.w - 1, miniRect.h - 1)
    context.globalAlpha = 1
  }

  // ----------------------------------------------------------------------------------------------- the hidden tree
  const renderTree = () => {
    const item = (branch: Branch, level: number, setSize: number, position: number): HTMLLIElement => {
      const children = branches.filter(each => each.parent === branch.id)
      const li = document.createElement('li')
      li.setAttribute('role', 'treeitem')
      li.id = `${prefix}-node-${branch.id}`
      li.setAttribute('aria-level', String(level))
      li.setAttribute('aria-setsize', String(setSize))
      li.setAttribute('aria-posinset', String(position))
      li.setAttribute('aria-label', describeBranch(branches, branch, now()))
      if (input.selected === branch.id) li.setAttribute('aria-selected', 'true')
      if (children.length > 0) {
        li.setAttribute('aria-expanded', 'true')
        const group = document.createElement('ul')
        group.setAttribute('role', 'group')
        group.append(...children.map((child, index) => item(child, level + 1, children.length, index + 1)))
        li.append(group)
      }
      return li
    }
    const roots = branches.filter(branch => branch.parent === null || !byId.has(branch.parent))
    tree.replaceChildren(...roots.map((branch, index) => item(branch, 1, roots.length, index + 1)))
  }

  // ----------------------------------------------------------------------------------------------- input
  const relayout = () => {
    branches = input.snapshot?.branches ?? []
    byId = new Map(branches.map(branch => [branch.id, branch]))
    layout = branches.length === 0 ? null : layoutBranches(branches.map(branch => ({ ...branch, live: liveStates.has(branch.state) })))
    labelRoom = labelRoomOf(branches.map(branch => branch.name))
    nameExtents = layout === null ? { live: [], parked: [], right: [] } : nameExtentsOn({ layout, nameOf: id => byId.get(id)?.name ?? '' })
    if (focus !== '' && !byId.has(focus)) focus = ''
    buildWorld()
    renderTree()
  }

  const handleRequest = (request: CanvasInput['request']) => {
    if (drawerOpen() && request.kind !== 'focus') return
    if (request.kind === 'fit') flyTo(fitAll())
    if (request.kind === 'zoomIn' || request.kind === 'zoomOut') {
      const { width, height } = size()
      camera = held(zoomAt(camera, [width / 2, height / 2], request.kind === 'zoomIn' ? 1.4 : 1 / 1.4))
      movedByHand()
      schedule()
    }
    if (request.kind === 'focus' && byId.has(request.id)) {
      focus = request.id
      viewport.setAttribute('aria-activedescendant', `${prefix}-node-${request.id}`)
      const middle = middleOf(request.id)
      if (middle !== undefined) flyTo(centerOn(input.orientation, size(), middle, Math.max(camera.k, 1.1), focusAt()))
      const branch = byId.get(request.id)
      if (branch !== undefined) announce(describeBranch(branches, branch, now()))
    }
  }

  const update = (next: CanvasInput) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- `input` is replaced on the next line; what changed is read against it.
    const previous = input
    choice = next.orientation
    input = { ...next, orientation: resolveOrientation(next.orientation, size()) }
    const reoriented = previous.orientation !== input.orientation
    sizeMinimap()
    if (reoriented) {
      placeChipLayers()
      chipKey = ''
    }
    if (previous.snapshot !== input.snapshot || reoriented) relayout()
    if (!placed || reoriented) place()
    if (drawerOpen() && previous.selected !== input.selected) {
      pan = null
      miniDrag = null
      viewport.style.cursor = 'default'
    } else if (!drawerOpen() && pan === null) viewport.style.cursor = 'grab'
    if (input.request.nonce !== previous.request.nonce) handleRequest(input.request)
    schedule()
  }

  // ----------------------------------------------------------------------------------------------- pointer and keys
  const listeners: Array<() => void> = []
  const listen = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    handler: (event: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ) => {
    target.addEventListener(type, handler, options)
    listeners.push(() => target.removeEventListener(type, handler, options))
  }

  listen(
    viewport,
    'wheel',
    event => {
      event.preventDefault()
      if (drawerOpen()) return
      const box = viewport.getBoundingClientRect()
      camera = held(
        event.ctrlKey || event.metaKey
          ? zoomAt(camera, [event.clientX - box.left, event.clientY - box.top], Math.exp(-event.deltaY * 0.0105))
          : { ...camera, x: camera.x - event.deltaX, y: camera.y - event.deltaY },
      )
      movedByHand()
      schedule()
    },
    { passive: false },
  )

  let pan: { x: number; y: number; moved: boolean; hit: string; pill: string } | null = null
  listen(viewport, 'pointerdown', event => {
    if (mini.contains(event.target instanceof Node ? event.target : null)) return
    const target = event.target instanceof Element ? event.target : null
    const hit = target?.closest('[data-hit]')?.getAttribute('data-hit') ?? ''
    const pill = target?.closest('[data-pill]')?.getAttribute('data-pill') ?? ''
    if (drawerOpen() && pan !== null) {
      pan.moved = true
      return
    }
    pan = { x: event.clientX, y: event.clientY, moved: false, hit, pill }
    viewport.setPointerCapture(event.pointerId)
    if (!drawerOpen()) viewport.style.cursor = 'grabbing'
  })
  listen(viewport, 'pointermove', event => {
    if (pan === null) {
      const target = event.target instanceof Element ? event.target : null
      const id = target?.closest('[data-hit]')?.getAttribute('data-hit') ?? ''
      if (id !== hover) {
        hover = id
        schedule()
      }
      return
    }
    const dx = event.clientX - pan.x
    const dy = event.clientY - pan.y
    if (Math.abs(dx) + Math.abs(dy) > 3) pan.moved = true
    if (drawerOpen() || !pan.moved) return
    camera = held({ ...camera, x: camera.x + dx, y: camera.y + dy })
    pan.x = event.clientX
    pan.y = event.clientY
    movedByHand()
    schedule()
  })
  listen(viewport, 'pointercancel', () => {
    pan = null
    viewport.style.cursor = drawerOpen() ? 'default' : 'grab'
  })
  listen(viewport, 'pointerup', () => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the drag ends on the next line; the release reads where it started.
    const released = pan
    pan = null
    viewport.style.cursor = drawerOpen() ? 'default' : 'grab'
    if (released === null || released.moved) return
    if (released.hit !== '') {
      focus = released.hit
      emit({ _tag: 'Selected', id: released.hit === input.selected ? '' : released.hit })
      return
    }
    if (released.pill !== '') {
      const [cx, cy] = released.pill.split(',').map(Number)
      camera = held(zoomAt(camera, [cx ?? 0, cy ?? 0], 2.2))
      schedule()
      return
    }
    if (input.selected !== '') emit({ _tag: 'Selected', id: '' })
  })
  listen(viewport, 'pointerleave', () => {
    if (hover === '') return
    hover = ''
    schedule()
  })
  listen(mini, 'pointerdown', event => {
    if (drawerOpen()) return
    event.stopPropagation()
    const inside =
      event.offsetX >= miniRect.x && event.offsetX <= miniRect.x + miniRect.w && event.offsetY >= miniRect.y && event.offsetY <= miniRect.y + miniRect.h
    // Outside the slider: jump there, then keep dragging from the new place.
    if (!inside) camera = held(centerOn(input.orientation, size(), miniMap().from([event.offsetX, event.offsetY]), camera.k))
    miniDrag = [event.offsetX, event.offsetY]
    mini.setPointerCapture(event.pointerId)
    schedule()
  })
  listen(mini, 'pointermove', event => {
    if (miniDrag === null) return
    const map = miniMap()
    const dx = ((event.offsetX - miniDrag[0]) / map.k) * camera.k
    const dy = ((event.offsetY - miniDrag[1]) / map.k) * camera.k
    camera = held({ ...camera, x: camera.x - dx, y: camera.y - dy })
    miniDrag = [event.offsetX, event.offsetY]
    movedByHand()
    schedule()
  })
  listen(mini, 'pointerup', () => {
    miniDrag = null
    schedule()
  })

  listen(viewport, 'focus', () => {
    if (focus === '' || !byId.has(focus)) focus = firstFocus()
    const branch = byId.get(focus)
    announce(branch === undefined ? 'Branch map. No branches yet.' : `Branch map. ${describeBranch(branches, branch, now())}.`)
    if (branch !== undefined) viewport.setAttribute('aria-activedescendant', `${prefix}-node-${branch.id}`)
    schedule()
  })

  listen(viewport, 'keydown', event => {
    if (event.metaKey || event.ctrlKey) return
    const direction = directions.get(event.key)
    if (direction !== undefined) {
      event.preventDefault()
      if (event.shiftKey) {
        if (drawerOpen()) return
        camera = held({ ...camera, x: camera.x - direction[0] * 120, y: camera.y - direction[1] * 120 })
        movedByHand()
        return schedule()
      }
      if (focus === '') focus = firstFocus()
      if (event.altKey) {
        const move = { ArrowUp: 'parent', ArrowDown: 'child', ArrowLeft: 'previous', ArrowRight: 'next' } as const
        const key = event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? event.key : 'ArrowUp'
        const next = stackNext(branches, focus, move[key])
        if (next !== undefined && byId.has(next)) setFocus(next)
        else
          announce({ ArrowUp: 'Sits on main', ArrowDown: 'Nothing stacked on it', ArrowLeft: 'First of its siblings', ArrowRight: 'Last of its siblings' }[key])
        return schedule()
      }
      const next = spatialNext({ from: focus, direction, tips: tipPoints() })
      if (next !== undefined) setFocus(next)
      return schedule()
    }
    if (event.key === 'Escape') {
      if (input.selected !== '') emit({ _tag: 'Selected', id: '' })
      return
    }
    if (event.key === '+' || event.key === '=') return handleRequest({ kind: 'zoomIn', id: '', nonce: 0 })
    if (event.key === '-') return handleRequest({ kind: 'zoomOut', id: '', nonce: 0 })
    if (!drawerOpen() && event.key === '0') return flyTo(fitAll())
    if (event.key === 'n' || event.key === 'N') {
      const next = nextWaiting({ branches, now: now(), current: focus, backward: event.shiftKey })
      if (next === undefined) return announce('Nothing waits on you.')
      setFocus(next)
      const middle = middleOf(next)
      if (middle !== undefined) flyTo(centerOn(input.orientation, size(), middle, Math.max(camera.k, 1.1)))
      return emit({ _tag: 'Selected', id: next })
    }
    if (focus === '') return
    if (event.key === 'Enter') {
      event.preventDefault()
      emit({ _tag: 'Selected', id: focus })
      const branch = byId.get(focus)
      if (branch !== undefined) announce(`Details of ${branch.name} open. O opens the thread.`)
      return
    }
    if (!drawerOpen() && (event.key === 'f' || event.key === 'F')) {
      const middle = middleOf(focus)
      if (middle !== undefined) flyTo(centerOn(input.orientation, size(), middle, 1.8))
      return
    }
    if (event.key === 'o' || event.key === 'O') {
      const branch = byId.get(focus)
      if (branch?.thread === null || branch === undefined) return announce(`${branch?.name ?? 'This branch'} has no thread.`)
      announce(`Opening the thread: ${branch.thread.title}`)
      return emit({ _tag: 'OpenedConversation', id: focus })
    }
    if (event.key === '[' || event.key === ']') {
      const next = stackNext(branches, focus, event.key === '[' ? 'parent' : 'child')
      if (next !== undefined && byId.has(next)) setFocus(next)
      else announce(event.key === '[' ? 'Sits on main' : 'Nothing stacked on it')
    }
  })

  /**
   * The open branch stays on screen when the viewport changes under it (the details open below the map on a phone): a
   * flight toward it is re-aimed at the new size, and a branch the resize pushed off screen is flown back.
   */
  const keepSelectedInView = () => {
    const middle = input.selected === '' ? undefined : middleOf(input.selected)
    if (middle === undefined) return
    const [sx, sy] = screenOf(middle)
    const { width, height } = size()
    const margin = 24
    if (flightTarget === null && sx > margin && sx < width - margin && sy > margin && sy < height - margin) return
    flyTo(centerOn(input.orientation, size(), middle, flightTarget?.k ?? camera.k, focusAt()))
  }

  const resize = new ResizeObserver(() => {
    if (resolveOrientation(choice, size()) !== input.orientation) return update({ ...input, orientation: choice })
    sizeMinimap()
    if (!placed) place()
    keepSelectedInView()
    schedule()
  })
  resize.observe(viewport)

  relayout()
  update(initial)

  return {
    update,
    detach: () => {
      cancelAnimationFrame(frameRequest)
      cancelAnimationFrame(flight)
      clearTimeout(movedTimer)
      resize.disconnect()
      for (const remove of listeners) remove()
      viewport.remove()
      for (const layer of chipLayers.values()) layer.remove()
      live.remove()
      tree.remove()
    },
  }
}
