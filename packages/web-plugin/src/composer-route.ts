import { makePageChannel } from './shell-channel.ts'

/**
 * What a composer runs with, as the page shows it: the runtime (`agent`), the model, the effort (`''`: the provider
 * decides), the account id that pays and its name (`''` when none is named). The page knows it before any setting does
 * (a pick kept for this browser's next new thread, the model a thread last answered on). `pickedBy` says a person picked
 * the account; without it, nobody did.
 */
export interface ComposerRoute {
  readonly running?: { readonly model: string; readonly provider: string; readonly effort: string | null }
  readonly agent: string
  readonly model: string
  readonly effort: string
  readonly account: string
  readonly accountName: string
  readonly pickedBy?: 'person'
}

/**
 * A request to the focused composer's model seat: open its picker (`page.picker.open`) or close it (`page.overlays.dismiss`),
 * for the thread it names; `count` moves with each request, so the same request twice is heard twice.
 */
export interface ComposerSeatRequest {
  readonly threadId: string
  readonly open: boolean
  readonly count: number
}

const sameRoute = (left: ComposerRoute | undefined, right: ComposerRoute | undefined) =>
  left?.running?.model === right?.running?.model &&
  left?.running?.provider === right?.running?.provider &&
  left?.running?.effort === right?.running?.effort &&
  left?.agent === right?.agent &&
  left?.model === right?.model &&
  left?.effort === right?.effort &&
  left?.account === right?.account &&
  left?.accountName === right?.accountName &&
  left?.pickedBy === right?.pickedBy

const sameRoutes = (left: Readonly<Record<string, ComposerRoute>>, right: Readonly<Record<string, ComposerRoute>>) => {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => sameRoute(left[key], right[key]))
}

/**
 * The composer's model seat as the page and a plugin's seat item share it. The shell publishes `shown` from its view,
 * keyed by each composer card's id (the item's `anchor` param), and `requests` when `page.picker.open` runs; the item
 * publishes `open` (the card whose seat has its popover open, `''` for none), which the page's state reports as an
 * overlay. A channel, not params: a pick changes what the seat shows without mounting the item again.
 */
export const composerSeat = {
  shown: makePageChannel<Readonly<Record<string, ComposerRoute>>>({}, sameRoutes),
  requests: makePageChannel<ComposerSeatRequest>({ threadId: '', open: false, count: 0 }, (left, right) => left.count === right.count),
  open: makePageChannel<string>('', (left, right) => left === right),
  /**
   * What this browser's next new thread starts on, as the page keeps it (the model last picked in any thread), or null
   * when none is kept. Read-only for a plugin: a pick elsewhere that should start from the same model (a backlog item's
   * Start agent) reads it here instead of the page's storage.
   */
  newThread: makePageChannel<ComposerRoute | null>(null, (left, right) => (left === null || right === null ? left === right : sameRoute(left, right))),
}
