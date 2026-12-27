import type { AccountKind, Quota, QuotaWindow } from './contracts.ts'

/**
 * Which routes a quota window gates. A subscription CLI bills one lane and its windows name none, so a spent plan window
 * holds the whole account. A provider that bills several lanes on one account (Mistral's API credit and Vibe & Studio
 * allowance) names the lane each window gates, and spending one says nothing about the other (models/README.md: the
 * `mistral/*` models run on API credit, the Vibe lane belongs to the `vibe` CLI login). Every surface — routing, the
 * status bar, the account cards — reads a window's state through this module, so a lane spent for the API never reads as
 * an account-wide limit.
 */

/** Every route: a plan window that declares no lane holds the whole account. */
const everyRoute = '*'

/** The kinds a provider bills as a plan: a spent one holds its account until it resets. */
const planKinds: ReadonlySet<QuotaWindow['kind']> = new Set(['session', 'weekly', 'monthly'])

/** A window whose reset already passed describes a period that is over: it neither blocks nor sets the headroom. */
const isOver = (window: QuotaWindow, now: number): boolean => window.resetsAt !== null && window.resetsAt <= now

/** A running window the provider reports as fully used. */
const isSpent = (window: QuotaWindow, now: number): boolean => !isOver(window, now) && window.usedPercent >= 100

/**
 * The routes a window's spend blocks: the lanes it declares, `*` for a plan window that names none, and nothing for a
 * window that only reports a spend (`other`, a model's own allowance).
 */
const lanesOf = (window: QuotaWindow): ReadonlyArray<string> =>
  window.gates !== undefined && window.gates.length > 0 ? window.gates : planKinds.has(window.kind) ? [everyRoute] : []

/** Whether a reading says which lanes it counts: the authority on which of them is spent, over any recorded hold. */
const namesLanes = (quota: Pick<Quota, 'windows'>): boolean => quota.windows.some(window => (window.gates?.length ?? 0) > 0)

/**
 * Whether the reading itself reports a spend right now: what a fresh reading can lift, against a hold a provider's refusal
 * recorded, which no reading speaks for.
 */
const reportsSpend = (quota: Pick<Quota, 'windows' | 'exhausted'>, now: number): boolean =>
  quota.exhausted || quota.windows.some(window => isSpent(window, now))

/**
 * The lanes each provider bills on one account, as the reading that names them declares them (`mistral-billing.ts`: API
 * credit funds `mistral/*`, the Vibe & Studio allowance is the `vibe` lane). A stored reading that names none of them was
 * taken before this rule, so it is due at once: an existing home corrects itself after the update with no hand edit.
 */
const declaredLaneSets: ReadonlyArray<{ readonly provider: string; readonly lanes: ReadonlyArray<string>; readonly names: Readonly<Record<string, string>> }> =
  [{ provider: 'mistral', lanes: ['mistral/*', 'vibe'], names: { 'mistral/*': 'API credit', vibe: 'Vibe & Studio' } }]

/** The lanes this account's provider bills on it: empty for a provider that bills one lane, which a plan window holds. */
const declaredLanes = (account: { readonly kind: AccountKind; readonly provider?: string | null | undefined }): ReadonlyArray<string> =>
  declaredLaneSets.find(entry => entry.provider === account.provider)?.lanes ?? []

/** The provider's own name of a lane it declares (`API credit`), said also when no reading names it. */
const laneName = (lane: string): string => declaredLaneSets.find(entry => entry.names[lane] !== undefined)?.names[lane] ?? lane

/** `*` covers every route, `<provider>/*` its models, and anything else exactly the route it names. */
const covers = (gate: string, route: string): boolean => gate === everyRoute || gate === route || (gate.endsWith('/*') && route.startsWith(gate.slice(0, -1)))

/** The route a call is for: the model it names, else its provider's lane, else the account kind a CLI turn runs as. */
const routeOf = (input: { readonly kind: AccountKind; readonly provider?: string | null | undefined; readonly model?: string | null | undefined }): string =>
  input.model ?? (input.provider === null || input.provider === undefined ? input.kind : `${input.provider}/*`)

/** Every window the reading reports spent, in its own order: what each surface draws in its own state. */
const spentOf = (quota: Pick<Quota, 'windows'>, now: number): ReadonlyArray<QuotaWindow> => quota.windows.filter(window => isSpent(window, now))

/** The lanes a reading blocks right now, deduplicated in the order it lists them. */
const blockedRoutes = (quota: Pick<Quota, 'windows'>, now: number): ReadonlyArray<string> => [
  ...new Set(quota.windows.filter(window => isSpent(window, now)).flatMap(lanesOf)),
]

/**
 * The spent windows that hold a lane, in the reading's order. A model's own full week is none of them: it says nothing
 * about when the account is back, so it must neither name the reason nor move the reset.
 */
const holdingOf = (quota: Pick<Quota, 'windows'>, now: number): ReadonlyArray<QuotaWindow> => spentOf(quota, now).filter(window => lanesOf(window).length > 0)

/** The resets of what holds an account-wide spent reading: what routing waits for. */
const resetsOf = (quota: Pick<Quota, 'windows'>, now: number): ReadonlyArray<number> =>
  holdingOf(quota, now).flatMap(window => (window.resetsAt === null ? [] : [window.resetsAt]))

/**
 * Whether a reading spends every lane it names: the account-wide verdict, and a single-lane reading (a subscription CLI,
 * or a provider billing one bucket) spends its one lane. A reading that names no lane and has no spent plan window is
 * not exhausted.
 */
const spentEverywhere = (quota: Pick<Quota, 'windows'>, now: number): boolean => {
  const running = quota.windows.filter(window => !isOver(window, now))
  const lanes = [...new Set(running.flatMap(lanesOf))]
  if (lanes.length === 0) return false
  const spent = running.filter(window => window.usedPercent >= 100).flatMap(lanesOf)
  return lanes.every(lane => spent.some(gate => covers(gate, lane)))
}

/**
 * The provider's own names of the lanes a reading spends (`API credit`), in the order it lists them: what a status, a
 * card or a refusal names instead of claiming the account itself.
 */
const spentLabels = (quota: Quota): ReadonlyArray<string> => {
  const limited = quota.limitedRoutes ?? []
  if (limited.length === 0) return []
  return [...new Set(quota.windows.filter(window => lanesOf(window).some(lane => limited.some(spent => covers(spent, lane)))).map(window => window.label))]
}

/** A route routing must skip, and the lanes that spent it. */
interface QuotaBlock {
  readonly lanes: ReadonlyArray<string>
  /** The provider's own names of the windows that spent them (`API credit`), in the order the reading lists them. */
  readonly windows: ReadonlyArray<string>
  /** The moment it is back; null when the provider named no reset. */
  readonly until: number | null
}

/**
 * What stops a call for `route` (`null`: the caller names no route, so any spent lane answers), or null while this
 * reading leaves it usable. A spent window blocks the lanes it names; a reading exhausted without one to name (a runtime
 * refused the account outright) blocks every route it is asked about.
 */
const blockFor = (input: { readonly quota: Quota | null; readonly now: number; readonly route: string | null }): QuotaBlock | null => {
  const quota = input.quota
  if (quota === null) return null
  const spent = quota.windows.filter(window => isSpent(window, input.now))
  const blocking = spent.filter(window => lanesOf(window).some(lane => input.route === null || covers(lane, input.route)))
  if (blocking.length > 0) {
    const resets = blocking.flatMap(window => (window.resetsAt === null ? [] : [window.resetsAt]))
    return {
      lanes: [...new Set(blocking.flatMap(lanesOf))],
      windows: [...new Set(blocking.map(window => window.label))],
      until: resets.length === 0 ? quota.exhaustedUntil : Math.max(...resets),
    }
  }
  return quota.exhausted ? { lanes: [], windows: [], until: quota.exhaustedUntil } : null
}

export class QuotaLanes {
  static readonly everyRoute = everyRoute
  static readonly isOver = isOver
  static readonly isSpent = isSpent
  static readonly lanesOf = lanesOf
  static readonly namesLanes = namesLanes
  static readonly reportsSpend = reportsSpend
  static readonly declaredLanes = declaredLanes
  static readonly laneName = laneName
  static readonly covers = covers
  static readonly routeOf = routeOf
  static readonly holdingOf = holdingOf
  static readonly spentLabels = spentLabels
  static readonly blockedRoutes = blockedRoutes
  static readonly resetsOf = resetsOf
  static readonly spentEverywhere = spentEverywhere
  static readonly blockFor = blockFor
}
