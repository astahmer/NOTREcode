/** One strip's tabs as the fitter asks for them: what each title needs, and the room the strip has. */
interface FitInput {
  /** Each loose tab's width as its own title asks for it: padding, icon, project mark and the close button's room included. */
  readonly needs: ReadonlyArray<number>
  /** What is left of the strip's inside once its pinned tabs, which keep their own width, have theirs. */
  readonly available: number
  /** The widest a tab may be drawn (`web.tabWidthCap`). */
  readonly cap: number
  /** The narrowest a tab shrinks to before the row scrolls (the strip's floor). */
  readonly floor: number
}

/** What the fitter decides, and whether the row still does not fit. */
interface Fit {
  /** One width per need, in the strip's own order (`needs` and `widths` are the same length). */
  readonly widths: ReadonlyArray<number>
  /** Whether any tab gave something away: false while every title still has the width it asks for. */
  readonly squeezed: boolean
  /** Whether the widths take more room than the strip has: the row scrolls. */
  readonly scrolls: boolean
}

/** The narrowest a tab shrinks to before the row scrolls: the floor a fixed strip already had. */
const tabFloor = 104

/**
 * The widths of a strip whose tabs take the width their titles need, up to `cap` (`web.tabWidth: adaptive`, the default).
 *
 * While the tabs fit, each takes its need and nobody shrinks — Chrome's, Zed's and Firefox's strips with a short list.
 * Once they no longer fit, the widest give way first: the narrowest keep what they ask for while the rest share what is
 * left, until that share reaches the next one's need, and so on — the point where every tab that gave way has the same
 * width. Past that point they all give way together, so no short title is cut while a longer tab stands wider beside it.
 * The share stops at `floor`; below it the widths stay at the floor and the row scrolls, which is what the strip's own
 * `overflow-x: auto` draws.
 */
const adaptiveWidths = ({ needs, available, cap, floor }: FitInput): Fit => {
  const asked = needs.map(need => Math.min(need, cap))
  const fits = asked.reduce((sum, width) => sum + width, 0) <= available
  if (fits || asked.length === 0) return { widths: asked, squeezed: false, scrolls: false }

  const widths: Array<number> = Array.from({ length: asked.length }, () => 0)
  const order = asked.map((width, index) => ({ width, index })).toSorted((left, right) => left.width - right.width)
  let room = available
  for (const [position, entry] of order.entries()) {
    const share = room / (order.length - position)
    // This tab asks for less than an even share: it keeps its own width, and the room it leaves goes to the rest.
    if (entry.width <= share) {
      widths[entry.index] = entry.width
      room -= entry.width
      continue
    }
    for (const rest of order.slice(position)) widths[rest.index] = Math.max(floor, share)
    room = 0
    break
  }

  return { widths, squeezed: true, scrolls: widths.reduce((sum, width) => sum + width, 0) > available }
}

/** A strip the fitter has measured: the tabs it last held, and whether a close under the pointer is holding the widths. */
interface Held {
  ids: ReadonlyArray<string>
  held: boolean
}

const states = new WeakMap<HTMLElement, Held>()
const observed = new WeakSet<HTMLElement>()

const stripsOn = (): ReadonlyArray<HTMLElement> => (typeof document === 'undefined' ? [] : Array.from(document.querySelectorAll<HTMLElement>('[data-wb-tabs]')))

const looseTabs = (strip: HTMLElement): ReadonlyArray<HTMLElement> =>
  Array.from(strip.querySelectorAll<HTMLElement>('[data-wb-tab]')).filter(tab => tab.dataset['wbPinned'] === undefined)

const widthOf = (element: Element) => element.getBoundingClientRect().width

/**
 * What one tab's title needs, read under any width it is drawn at: the title's own content (`scrollWidth`, which a cut
 * line still reports whole) plus everything the title is not — the icon, the project mark, the paddings and the room a
 * shown tab reserves for its close button.
 */
const needOf = (tab: HTMLElement): number => {
  const title = tab.querySelector<HTMLElement>('[data-wb-tab-title]')
  if (title === null) return widthOf(tab)
  return title.scrollWidth + (widthOf(tab) - widthOf(title))
}

const capOf = (strip: HTMLElement): number => {
  const cap = Number.parseFloat(strip.dataset['wbTabCap'] ?? '')
  return Number.isFinite(cap) && cap > 0 ? cap : 240
}

const drawnWidth = (tab: HTMLElement): number | undefined => {
  const drawn = tab.dataset['wbFitWidth']
  return drawn === undefined ? undefined : Number.parseFloat(drawn)
}

const drawWidth = (tab: HTMLElement, width: number) => {
  const drawn = Math.floor(width)
  if (drawnWidth(tab) === drawn) return
  tab.dataset['wbFitWidth'] = String(drawn)
  tab.style.width = `${drawn}px`
  // A tab the fitter sized asks its own width (`view.ts` hides a project's prefix under 150 px) as a fixed strip's tab
  // does. Only a tab with a width of its own may be a container: sized by its content, `container-type` takes that content
  // out of the size and the tab collapses to nothing.
  tab.style.containerType = 'inline-size'
}

const undrawWidth = (tab: HTMLElement) => {
  if (drawnWidth(tab) === undefined) return
  delete tab.dataset['wbFitWidth']
  tab.style.removeProperty('width')
  tab.style.removeProperty('container-type')
}

/** Measures one strip and writes what its tabs take. `forced` measures past a close the pointer is holding. */
const fitStrip = (strip: HTMLElement, forced = false) => {
  const loose = looseTabs(strip)
  const ids = loose.map(tab => tab.dataset['wbTab'] ?? '')
  const state = states.get(strip) ?? { ids, held: false }
  states.set(strip, state)
  // A close under the pointer keeps every other width where it was until the pointer leaves the strip, as Chrome's strip
  // does, so the buttons a person is aiming at do not move. A tab that opened, or a rename, measures at once.
  const closedHere = ids.length < state.ids.length && ids.every(id => state.ids.includes(id))
  if (closedHere && !forced && strip.matches(':hover')) state.held = true
  state.ids = ids
  if (state.held && !forced) return
  state.held = false

  // Only an adaptive strip names a cap; a fixed one's tabs keep the width it gives them.
  if (strip.dataset['wbTabCap'] === undefined) {
    for (const tab of loose) undrawWidth(tab)
    return
  }
  const pinned = Array.from(strip.querySelectorAll<HTMLElement>('[data-wb-tab][data-wb-pinned]')).reduce((sum, tab) => sum + widthOf(tab), 0)
  const fitted = adaptiveWidths({
    needs: loose.map(needOf),
    available: strip.clientWidth - pinned,
    cap: capOf(strip),
    floor: tabFloor,
  })
  // While every title keeps the width it asks for, no width is written at all: the browser draws it, and the cap is its
  // own `max-width`. Only a row that gave something away is told what each tab is.
  if (!fitted.squeezed) {
    for (const tab of loose) undrawWidth(tab)
    return
  }
  for (const [index, tab] of loose.entries()) {
    const width = fitted.widths[index]
    if (width === undefined) undrawWidth(tab)
    else drawWidth(tab, width)
  }
}

let started = false
let scheduled = false

const fitAll = () => {
  for (const strip of stripsOn()) fitStrip(strip)
}

const attach = (resizes: ResizeObserver) => {
  for (const strip of stripsOn()) {
    if (observed.has(strip)) continue
    observed.add(strip)
    resizes.observe(strip)
    // A width the pointer holds belongs to one visit to the strip: leaving it measures again.
    strip.addEventListener('pointerleave', () => {
      const state = states.get(strip)
      if (state !== undefined) state.held = false
      fitStrip(strip, true)
    })
    fitStrip(strip)
  }
}

/**
 * Starts the fitter once per page: every strip that appears is measured when its tabs or its own width change, and once
 * when it arrives. Measurements come from events and one animation frame per change, never from a frame loop. A pointer
 * this page has no hover for still measures, so a phone draws what it always did.
 */
const startTabFitting = () => {
  if (started || typeof document === 'undefined') return
  started = true
  const resizes = new ResizeObserver(entries => {
    for (const entry of entries) if (entry.target instanceof HTMLElement && entry.target.dataset['wbTabs'] !== undefined) fitStrip(entry.target, true)
  })
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      attach(resizes)
      fitAll()
    })
  }
  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-wb-tab-cap'],
  })
  attach(resizes)
}

/**
 * What a strip's widths are, and the measure that keeps them: the strategy the owner judged (`adaptiveWidths`, read by the
 * unit test's numbers) and the pass a page starts once (`startTabFitting`, from the first tab drawn).
 */
export class TabFit {
  static readonly widths = adaptiveWidths
  static readonly start = startTabFitting
}
