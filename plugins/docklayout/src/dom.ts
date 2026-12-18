import type { DropTarget, Edge } from './layout/schema.ts'

/**
 * Reading the drawn layout: which drop target is under the pointer and how large a branch is. These run only in
 * the gesture subscription, so the layout operations stay pure and the view stays a function of the Model.
 */

/** A group's edge band where a drop splits instead of merging, as a share of its size. */
const edgeZone = 0.25
/** A rail item's middle band, as a share of its height either side of its centre, where a drop folds into it. */
const foldZone = 0.25
/** Pixels from the layout border where a drop docks at the layout edge. */
const rootZone = 24
/** A dock's top and bottom bands where a drop stacks a new group instead of adding a tab, as a share of its height. */
const dockStackZone = 1 / 3

const nearestEdge = (fx: number, fy: number): { readonly edge: Edge; readonly distance: number } => {
  const candidates: ReadonlyArray<{ readonly edge: Edge; readonly distance: number }> = [
    { edge: 'left', distance: fx },
    { edge: 'right', distance: 1 - fx },
    { edge: 'top', distance: fy },
    { edge: 'bottom', distance: 1 - fy },
  ]
  return candidates.reduce((best, next) => (next.distance < best.distance ? next : best))
}

/**
 * A drop on the layout's edge band: the bottom band is the bottom panel's (owner round 33: a split there looked like
 * the bottom panel without its hide button), the others split the main area at that edge.
 */
const edgeBandTarget = (options: { readonly edge: Edge; readonly bottomTabs: number }): DropTarget =>
  options.edge === 'bottom' ? { _tag: 'Bottom', index: options.bottomTabs } : { _tag: 'Root', edge: options.edge }

/**
 * Where a tab dragged to (`x`, `y`) would land; `null` outside every target. A tab strip wins over the layout edge
 * band (strips run along the top edge), the band wins over a group's own edges.
 */
/**
 * A drop inside an open folder's popover (portaled out of the layout): the place among its views the pointer is at, in
 * reading order, as each view's `data-wb-folder-at` counts it among the folder's views (hidden ones included).
 */
const folderDropAt = (hit: Element, x: number, y: number): DropTarget | null | undefined => {
  const popover = hit.closest('[data-wb-folder-popover]')
  const folder = popover?.getAttribute('data-wb-folder-popover')
  if (popover === null || popover === undefined || folder === null || folder === undefined) return undefined
  const side = document
    .querySelector(`[data-wb-rail-folder="${CSS.escape(folder)}"]`)
    ?.closest('[data-wb-dock-side]')
    ?.getAttribute('data-wb-dock-side')
  if (side !== 'left' && side !== 'right') return null
  const views = [...popover.querySelectorAll('[data-wb-folder-view]')]
  const next = views.find(view => {
    const rect = view.getBoundingClientRect()
    return y < rect.top || (y <= rect.bottom && x < rect.left + rect.width / 2)
  })
  const end = Number(popover.querySelector('[data-wb-folder-end]')?.getAttribute('data-wb-folder-end') ?? views.length)
  const index = Number(next?.getAttribute('data-wb-folder-at') ?? end)
  return { _tag: 'Folder', side, onto: folder, index: Number.isInteger(index) && index >= 0 ? index : 0 }
}

const dropTargetAt = (x: number, y: number): DropTarget | null => {
  const root = document.querySelector('[data-wb-root]')
  const hit = document.elementFromPoint(x, y)
  const inFolder = hit === null ? undefined : folderDropAt(hit, x, y)
  if (inFolder !== undefined) return inFolder
  if (root === null || hit === null || !root.contains(hit)) return null
  // A dock's rail (or the drop strip of an empty dock): an item's centre folds into it (iOS), its edges insert at its
  // place in the dock's tab order (`data-wb-rail-at`: folders and hidden tabs make it differ from the drawn position).
  const rail = hit.closest('[data-wb-dock-side]')
  const side = rail?.getAttribute('data-wb-dock-side')
  if (rail !== null && (side === 'left' || side === 'right')) {
    // A stacked dock's second group draws its own list on the rail (no folders): the pointer over it picks its strip.
    const stacked = hit.closest('[data-wb-rail-stacked]')
    const stackedGroup = stacked?.getAttribute('data-wb-rail-stacked')
    if (stacked !== null && stackedGroup !== null && stackedGroup !== undefined) {
      const index = [...stacked.querySelectorAll('[data-wb-rail-item]')].filter(item => {
        const rect = item.getBoundingClientRect()
        return rect.top + rect.height / 2 < y
      }).length
      return { _tag: 'Tab', group: stackedGroup, index }
    }
    // The rail's foot (under its +): the place among the views kept there.
    const foot = hit.closest('[data-wb-rail-foot-zone]')
    if (foot !== null) {
      const index = [...foot.querySelectorAll('[data-wb-rail-item]')].filter(item => {
        const rect = item.getBoundingClientRect()
        return rect.top + rect.height / 2 < y
      }).length
      return { _tag: 'Dock', side, index, section: 'foot' }
    }
    const items = [...rail.querySelectorAll('[data-wb-rail-item]')].filter(
      item => item.closest('[data-wb-rail-stacked]') === null && item.closest('[data-wb-rail-foot-zone]') === null,
    )
    const over = hit.closest('[data-wb-rail-item]')
    const onto = over?.getAttribute('data-wb-rail-item')
    if (over !== null && onto !== null && onto !== undefined) {
      const rect = over.getBoundingClientRect()
      if (Math.abs(y - (rect.top + rect.height / 2)) < rect.height * foldZone) return { _tag: 'Folder', side, onto }
    }
    const next = items.find(item => {
      const rect = item.getBoundingClientRect()
      return rect.top + rect.height / 2 >= y
    })
    const end = Number(rail.querySelector('[data-wb-rail-end]')?.getAttribute('data-wb-rail-end') ?? items.length)
    const index = Number(next?.getAttribute('data-wb-rail-at') ?? end)
    return { _tag: 'Dock', side, index: Number.isInteger(index) && index >= 0 ? index : 0 }
  }
  // A strip's whole area, its `+` and the room after it included: past the last tab is the end of the strip.
  const strip = hit.closest('[data-wb-strip]')
  const stripGroup = strip?.getAttribute('data-wb-strip')
  if (strip !== null && stripGroup !== null && stripGroup !== undefined) {
    const tabs = [...strip.querySelectorAll('[data-wb-tab]')]
    const index = tabs.filter(tab => {
      const rect = tab.getBoundingClientRect()
      return rect.left + rect.width / 2 < x
    }).length
    return { _tag: 'Tab', group: stripGroup, index }
  }
  // A dock's shown panel takes the tab as one more rail item; on a dock showing one group, its top or bottom band
  // stacks a new group on that half instead. Each group of a stacked dock takes the tab.
  const dockPane = hit.closest('[data-wb-dock]')
  const dockGroup = dockPane?.getAttribute('data-wb-group')
  const dockSide = dockPane?.getAttribute('data-wb-dock')
  if (dockPane !== null && dockPane !== undefined && dockGroup !== null && dockGroup !== undefined) {
    if (dockPane.hasAttribute('data-wb-dock-stacked') || (dockSide !== 'left' && dockSide !== 'right')) return { _tag: 'Center', group: dockGroup }
    const rect = dockPane.getBoundingClientRect()
    const fy = (y - rect.top) / rect.height
    if (fy < dockStackZone) return { _tag: 'DockEdge', side: dockSide, edge: 'top' }
    if (fy > 1 - dockStackZone) return { _tag: 'DockEdge', side: dockSide, edge: 'bottom' }
    return { _tag: 'Center', group: dockGroup }
  }
  const bounds = (root.querySelector('[data-wb-center]') ?? root).getBoundingClientRect()
  const band = nearestEdge((x - bounds.left) / bounds.width, (y - bounds.top) / bounds.height)
  const bandPixels = band.edge === 'left' || band.edge === 'right' ? band.distance * bounds.width : band.distance * bounds.height
  if (bandPixels < rootZone) return edgeBandTarget({ edge: band.edge, bottomTabs: root.querySelectorAll('[data-wb-bottom] [data-wb-tab]').length })
  const group = hit.closest('[data-wb-group]')
  const groupId = group?.getAttribute('data-wb-group')
  // An empty main area (everything docked or closed) takes the tab as its first group.
  if (group === null && hit.closest('[data-wb-empty]') !== null) return { _tag: 'Root', edge: band.edge }
  if (group === null || groupId === null || groupId === undefined) return null
  if (group.hasAttribute('data-wb-floating')) return { _tag: 'Center', group: groupId }
  const rect = group.getBoundingClientRect()
  const zone = nearestEdge((x - rect.left) / rect.width, (y - rect.top) / rect.height)
  return zone.distance < edgeZone ? { _tag: 'Edge', group: groupId, edge: zone.edge } : { _tag: 'Center', group: groupId }
}

/** The drawn size of the branch at `path` along its orientation (0 when it is not drawn); `-3` / `-4` are the left / right dock's stack. */
const branchExtent = (path: ReadonlyArray<number>): number => {
  const stack = path[0] === -3 ? 'left' : path[0] === -4 ? 'right' : undefined
  if (stack !== undefined) return document.querySelector(`[data-wb-dock-stack="${stack}"]`)?.getBoundingClientRect().height ?? 0
  const branch = document.querySelector(`[data-wb-branch="${path.join('.')}"]`)
  if (branch === null) return 0
  const rect = branch.getBoundingClientRect()
  return branch.getAttribute('data-orientation') === 'column' ? rect.height : rect.width
}

/**
 * The widest the dock list at `path` (`-1` left, `-2` right) may draw: half the room between the two sidebars, that is
 * half of its own list's width plus the main area's, which a drag of that list trades between them. `undefined` for
 * any other path or when the dock is not drawn.
 */
const dockReach = (path: ReadonlyArray<number>): number | undefined => {
  const side = path[0] === -1 ? 'left' : path[0] === -2 ? 'right' : undefined
  if (side === undefined) return undefined
  const list = document.querySelector(`[data-wb-dock-stack="${side}"]`)
  const center = document.querySelector('[data-wb-center]')
  if (list === null || center === null) return undefined
  return Math.floor((list.getBoundingClientRect().width + center.getBoundingClientRect().width) / 2)
}

/** The whole layout, sidebars included: floating rects are fractions of it. */
const rootSize = () => {
  const rect = document.querySelector('[data-wb-root]')?.getBoundingClientRect()
  return { width: rect?.width ?? 0, height: rect?.height ?? 0 }
}

/** The gap a placed menu keeps from its button's side and from the window's edges. */
const menuMargin = 8

interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * Where a layout menu goes (Floating UI's flip, shift and size): below its button, right-aligned to it; above when it
 * does not fit below and there is more room above; shifted inside the window; as tall as the room it gets, scrolling past it.
 * At a right click's pointer (`pointer`) it starts at the pointer instead, as a desktop context menu does.
 */
const menuPlacement = (options: {
  readonly anchor: Box
  readonly menu: { readonly width: number; readonly height: number }
  readonly viewport: { readonly width: number; readonly height: number }
  readonly pointer?: boolean
}) => {
  const { anchor, menu, viewport } = options
  const below = viewport.height - anchor.bottom - menuMargin
  const above = anchor.top - menuMargin
  const up = menu.height > below && above > below
  return {
    top: up ? undefined : anchor.bottom,
    bottom: up ? viewport.height - anchor.top : undefined,
    left: Math.max(menuMargin, Math.min(options.pointer === true ? anchor.left : anchor.right - menu.width, viewport.width - menu.width - menuMargin)),
    maxHeight: up ? above : below,
  }
}

/** The pointer a right click opened the menu at (`data-menu-point="x,y"` on the control around it), as a zero-size box. */
const pointBox = (menu: HTMLElement): Box | undefined => {
  const [x, y] = (menu.closest('[data-menu-point]')?.getAttribute('data-menu-point') ?? '').split(',').map(Number)
  return x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y) ? undefined : { left: x, top: y, right: x, bottom: y }
}

/**
 * Places a drawn menu in the window, out of every clipping box: at the pointer a right click opened it at, otherwise by
 * its open button (`aria-expanded="true"` beside it).
 */
const placeMenu = (menu: HTMLElement) => {
  const point = pointBox(menu)
  const anchor = point ?? (menu.parentElement?.querySelector('[aria-expanded="true"]') ?? menu.parentElement)?.getBoundingClientRect()
  if (anchor === undefined) return
  const place = menuPlacement({
    anchor,
    pointer: point !== undefined,
    menu: { width: menu.offsetWidth, height: menu.scrollHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight },
  })
  const px = (value: number | undefined) => (value === undefined ? 'auto' : `${value}px`)
  Object.assign(menu.style, {
    position: 'fixed',
    right: 'auto',
    top: px(place.top),
    bottom: px(place.bottom),
    left: px(place.left),
    maxHeight: px(place.maxHeight),
  })
  menu.setAttribute('data-wb-placed', '')
}

const apple = /mac|iphone|ipad/iu.test(`${navigator.platform} ${navigator.userAgent}`)

/** The copy key is held: ⌘ on Apple (Ctrl-click is the right click there), Ctrl elsewhere, Finder's and Explorer's copy-drag keys. */
const copyHeld = (event: MouseEvent | KeyboardEvent) => (apple ? event.metaKey : event.ctrlKey)

/** Reading the drawn layout during a gesture. */
export const LayoutDom = { dropTargetAt, branchExtent, dockReach, rootSize, copyHeld, menuPlacement, placeMenu, edgeBandTarget }
