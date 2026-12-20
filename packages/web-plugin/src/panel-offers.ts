/**
 * The views a menu of views offers (the rail `+` and the new tab's launcher), from the one registry both read.
 *
 * A kind that declares `threadId` (or sets it as its `instanceKey`) is a view of one thread: no menu of views offers it
 * (owner, 2026-12-18; council in `.tmp/panels-thread`). It opens from its thread, through the header's icons, the ⋯
 * menu's Views, a context card or the palette, and a deep link still opens it. A kind that needs a value other than a
 * thread (`needs: ['plugin']`) opens only from a row that names the value and is never offered bare. The new-tab kind is
 * the picker itself, not one of the views it lists.
 */

/** The fields of a registered panel kind the offers read. */
interface OfferablePanel {
  readonly id: string
  readonly title: string
  readonly description?: string | undefined
  readonly icon?: string | undefined
  readonly plugin?: string | undefined
  readonly keywords?: string | undefined
  readonly params?: ReadonlyArray<string> | undefined
  readonly needs?: ReadonlyArray<string> | undefined
  readonly instanceKey?: string | undefined
  readonly newTab?: boolean | undefined
}

/** Whether the kind reads a thread so a menu of views hands it the focused one. */
const readsThread = (kind: Pick<OfferablePanel, 'params' | 'needs'>): boolean =>
  kind.params?.includes('threadId') === true || kind.needs?.includes('threadId') === true

/** Whether the kind shows one thread: it reads `threadId` or is keyed by it. */
const needsThread = (kind: Pick<OfferablePanel, 'params' | 'needs' | 'instanceKey'>): boolean => readsThread(kind) || kind.instanceKey === 'threadId'

/** Whether the kind needs a value a menu of views cannot supply (`plugin` on the plugin detail view). */
const needsNamedValue = (kind: Pick<OfferablePanel, 'needs'>): boolean => (kind.needs ?? []).some(param => param !== 'threadId')

/** Whether a menu of views lists the kind: not the picker itself, no named value it cannot supply, no view of one thread. */
const offerable = (kind: OfferablePanel): boolean => kind.newTab !== true && !needsNamedValue(kind) && !needsThread(kind)

/** Every view the new tab's launcher offers, in registry order. */
const panelOffers = <K extends OfferablePanel>(kinds: ReadonlyArray<K>): ReadonlyArray<K> => kinds.filter(offerable)

/**
 * The views the rail `+` can still add: every offerable kind not already on that rail (already there ones list as checked
 * rows). It opens with no params.
 */
const railAddOffers = <K extends OfferablePanel>(kinds: ReadonlyArray<K>, options: { readonly onRail: ReadonlyArray<string> }): ReadonlyArray<K> =>
  kinds.filter(kind => offerable(kind) && !options.onRail.includes(kind.id))

/**
 * A view's title in a menu of views: a view of one thread reads `Thread …` (owner, 2026-12-18), so the thread views group
 * in a search and never read like the list of every thread beside them (`Thread review` and `Reviews`).
 */
const offerTitle = (kind: Pick<OfferablePanel, 'title' | 'params' | 'needs' | 'instanceKey'>): string => {
  if (!needsThread(kind)) return kind.title
  if (/^thread\b/iu.test(kind.title)) return kind.title
  const second = kind.title.charAt(1)
  return `Thread ${second === second.toLowerCase() ? kind.title.charAt(0).toLowerCase() : kind.title.charAt(0)}${kind.title.slice(1)}`
}

/**
 * The kinds a menu's search keeps: every word of the query starts a word of the title, the id or the declared keywords, as
 * VS Code's quick open and Raycast match. The description line is prose, and a word met inside another (`us` in `plugins`) is noise.
 */
const matchingOffers = <K extends OfferablePanel>(kinds: ReadonlyArray<K>, query: string): ReadonlyArray<K> => {
  const words = (text: string) =>
    text
      .trim()
      .toLowerCase()
      .split(/[\s\-_.:/]+/u)
      .filter(word => word !== '')
  const asked = words(query)
  return kinds.filter(kind => {
    const named = words(`${offerTitle(kind)} ${kind.id} ${kind.keywords ?? ''}`)
    return asked.every(word => named.some(name => name.startsWith(word)))
  })
}

/** The kinds in the order a menu lists them: the kinds of the panels shown most recently first, then A–Z. */
const recentFirst = <K extends OfferablePanel>(kinds: ReadonlyArray<K>, recent: ReadonlyArray<string>): ReadonlyArray<K> => {
  const rank = (id: string) => {
    const at = recent.indexOf(id)
    return at === -1 ? recent.length : at
  }
  return kinds.toSorted((a, b) => rank(a.id) - rank(b.id) || offerTitle(a).localeCompare(offerTitle(b)))
}

/** The views of one thread its ⋯ menu lists under Views, A–Z: every kind showing one thread but the thread itself. */
const threadViews = <K extends OfferablePanel>(kinds: ReadonlyArray<K>, options: { readonly threadKind: string }): ReadonlyArray<K> =>
  kinds.filter(kind => kind.id !== options.threadKind && needsThread(kind) && !needsNamedValue(kind)).toSorted((a, b) => a.title.localeCompare(b.title))

/** The menu-offer policy the rail `+`, the group menu and the new tab's launcher read from the one registry. */
export class PanelOffers {
  static readonly of = panelOffers
  static readonly railAdd = railAddOffers
  static readonly ofThread = threadViews
  static readonly title = offerTitle
  static readonly matching = matchingOffers
  static readonly recentFirst = recentFirst
}
