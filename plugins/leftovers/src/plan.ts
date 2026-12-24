import { TextKit } from '@notrecode/runtime-contracts/text'
import { isReleasedThroughOwner, type Leftover, type LeftoverPlan, type ThreadPlan } from './contracts.ts'

type Verb = LeftoverPlan['verb']

const labels = { keep: 'Keep', run: 'Run', 'turn-off': 'Turn off', stop: 'Stop', delete: 'Delete' } satisfies Record<Verb, string>

/** Deleting is the one thing nothing brings back, so it alone reads as danger; what stays waits for a person's decision. */
const tones = { keep: 'warning', run: 'plain', 'turn-off': 'plain', stop: 'plain', delete: 'danger' } satisfies Record<Verb, LeftoverPlan['tone']>

/** The order the clean-up runs in, what stays last: the card, the review and the receipt read the same, so none contradicts another. */
const verbs = ['turn-off', 'run', 'stop', 'delete', 'keep'] as const satisfies ReadonlyArray<Verb>
const rankOf = (plan: LeftoverPlan | undefined) => verbs.indexOf(plan?.verb ?? 'keep')

/** The ledger's kinds that name something running: the clean-up stops them, it deletes nothing. */
const running = ['process', 'server', 'daemon', 'job', 'port'] as const

/** What the clean-up would do to a row nothing holds back, read from its kind. */
const actionOf = (item: Leftover): Exclude<Verb, 'keep'> => {
  if (item.id.startsWith('owned:step/')) return 'run'
  if (item.kind === 'trigger' || item.id.startsWith('owned:trigger/')) return 'turn-off'
  if (item.kind === 'process' || item.kind === 'run' || running.some(kind => item.id.startsWith(`owned:${kind}/`))) return 'stop'
  return 'delete'
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** Why the row stays, or null when the clean-up takes it. A thread that is still open is never the reason: it is what the card waits for. */
const keptBecause = (item: Leftover): string | null => {
  const commits = item.commits ?? 0
  if (commits > 0) return `holds ${counted(commits, 'unlanded change', 'unlanded changes')}`
  const files = item.ignoredFiles ?? 0
  if (files > 0) return `${counted(files, 'uncommitted file', 'uncommitted files')}${item.brief === undefined ? '' : `: ${item.brief}`}`
  const pictures = item.pictures ?? 0
  if (pictures > 0) return `${counted(pictures, 'picture', 'pictures')} to look at first`
  if (!item.ownerGone) return item.keptAfter ?? null
  if (item.inUse != null) return `in use by ${item.inUse.by}`
  return item.removable ? null : (item.blocker ?? 'its owner could not read it')
}

/** The name a person knows the starter by: an agent without its prefix, a person as one. */
const starterOf = (item: Leftover): string | null => {
  const by = item.owner?.by ?? null
  if (by === null) return null
  if (by.kind === 'human') return 'a person'
  const name = by.id.replace(/^agent:/, '')
  return name === 'default' ? 'the agent' : name
}

/** A branch whose commit is on main, or a workspace with nothing unlanded, can be made again; anything else cannot. */
const remakeable = (item: Leftover): boolean => isReleasedThroughOwner(item.id) || item.commits === 0

/** The rows nothing brings back once the clean-up took them: a call that was made, and a delete nothing can remake. */
const finalOf = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> =>
  items.filter(item => item.plan?.verb === 'run' || (item.plan?.verb === 'delete' && !remakeable(item)))

const steps = { 'turn-off': 'turning off', run: 'a run', stop: 'a stop' } as const

/** What a failure does to the rest, naming only the verbs these rows have; null when there is nothing to skip. */
const failureOf = (items: ReadonlyArray<Planned>): string | null => {
  const counts = countsOf(items).filter(({ verb }) => verb !== 'keep')
  const before = counts.flatMap(({ verb }) => (verb === 'keep' || verb === 'delete' ? [] : [steps[verb]]))
  const deletes = counts.find(({ verb }) => verb === 'delete')?.count ?? 0
  const total = counts.reduce((sum, { count }) => sum + count, 0)
  const said = [
    before.length === 0 || total < 2
      ? null
      : `Runs top to bottom. If ${before.join(', ').replace(/, ([^,]*)$/u, ' or $1')} fails, everything after it is skipped.`,
    deletes < 2 ? null : 'A failed delete does not stop the others.',
  ].filter(part => part !== null)
  return said.length === 0 ? null : said.join(' ')
}

/** What makes deleting it safe, and what it weighs: a folder nobody measured says so. */
const deletedBecause = (item: Leftover): string | null => {
  const safe = item.brief ?? (item.commits === 0 ? 'no unlanded change' : null)
  const folder = item.path != null && !isReleasedThroughOwner(item.id)
  const size = item.sizeBytes == null ? (folder ? 'size not measured' : null) : TextKit.bytes(item.sizeBytes)
  const final = remakeable(item) ? null : 'gone for good'
  const said = [safe, size, final].filter(part => part !== null)
  return said.length === 0 ? null : said.join(', ')
}

const whyOf = (item: Leftover, verb: Exclude<Verb, 'keep'>): string | null => {
  if (verb === 'run') return item.brief ?? item.action ?? null
  if (verb === 'turn-off') return 'will not fire again'
  return verb === 'delete' ? deletedBecause(item) : null
}

const planOf = (item: Leftover): LeftoverPlan => {
  const by = starterOf(item)
  const kept = keptBecause(item)
  if (kept !== null) return { verb: 'keep', label: labels.keep, why: kept.replace(/\.$/u, ''), tone: tones.keep, by, credit: null }
  const verb = actionOf(item)
  return { verb, label: labels[verb], why: whyOf(item, verb), tone: tones[verb], by, credit: null }
}

/** One row per thing: its live record wins over the ledger's note of it, and a declared trigger over the one found by itself. */
const distinct = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> => {
  const ids = new Set(items.map(item => item.id))
  return items.filter(item => {
    if (item.id.startsWith('trigger:')) return !ids.has(`owned:${item.id.replace(':', '/')}`)
    if (item.id.startsWith('owned:process/')) return !ids.has(item.id.replace('owned:process/', 'process:'))
    return true
  })
}

type Planned = { readonly plan?: LeftoverPlan | undefined }

/** Who started the rows that name a starter, or null when they differ: then each row says its own. A workspace names nobody. */
const starterOfAll = (items: ReadonlyArray<Planned>): string | null => {
  const names = new Set(items.flatMap(item => (item.plan?.by == null ? [] : [item.plan.by])))
  const [only] = names
  return names.size === 1 ? (only ?? null) : null
}

/** `started by tester`, once for every row; null when each row says its own. */
const creditOfAll = (items: ReadonlyArray<Planned>): string | null => {
  const by = starterOfAll(items)
  return by === null ? null : `started by ${by}`
}

/** What a row says after its verb: why, and who started it when the rows do not share one starter. */
const detailOf = (plan: LeftoverPlan): string | null => [plan.why, plan.credit].filter(part => part !== null).join(' · ') || null

/** Every row with its plan, in the order the clean-up runs. */
const rowsOf = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover & { readonly plan: LeftoverPlan }> => {
  const planned = distinct(items).map(item => ({ ...item, plan: planOf(item) }))
  const shared = starterOfAll(planned) !== null
  return planned
    .map(item => ({ ...item, plan: { ...item.plan, credit: shared || item.plan.by === null ? null : `started by ${item.plan.by}` } }))
    .toSorted((left, right) => rankOf(left.plan) - rankOf(right.plan))
}

/** The same order for a receipt's items, which come back in the order they were asked for. */
const inRunOrder = <Item>(items: ReadonlyArray<Item>, plan: (item: Item) => LeftoverPlan | undefined): ReadonlyArray<Item> =>
  items.toSorted((left, right) => rankOf(plan(left)) - rankOf(plan(right)))

/** How many rows each verb takes, in the order they run, the absent ones left out. */
const countsOf = (items: ReadonlyArray<Planned>) =>
  verbs.map(verb => ({ verb, count: items.filter(item => item.plan?.verb === verb).length })).filter(({ count }) => count > 0)

/** `1 turn off · 2 delete · 1 keep`: the one line the CLI and the review share. */
const summaryOf = (items: ReadonlyArray<Planned>): string =>
  countsOf(items)
    .map(({ verb, count }) => `${count} ${labels[verb].toLowerCase()}`)
    .join(' · ')

/** The most characters a card's one-line header holds whole beside its title. */
const headLength = 34

/** The summary for a card's header, in the review's words. Too long to fit, it says how many go and how many stay. */
const headOf = (items: ReadonlyArray<Planned>): string => {
  const whole = summaryOf(items)
  if (whole.length <= headLength) return whole
  const kept = items.filter(item => item.plan?.verb === 'keep').length
  return `${items.length - kept} to clean up${kept === 0 ? '' : ` · ${kept} keep`}`
}

/** `Turn off 1, run 1, delete 2`: what one press does to these rows, for the button that does it. */
const pressOf = (items: ReadonlyArray<Planned>): string => {
  const said = countsOf(items)
    .flatMap(({ verb, count }) => (verb === 'keep' ? [] : [`${labels[verb].toLowerCase()} ${count}`]))
    .join(', ')
  return said.charAt(0).toUpperCase() + said.slice(1)
}

const noteOf = (input: { readonly archived: boolean; readonly cleanup: number; readonly automatic: boolean }) => {
  if (input.archived) return input.cleanup > 0 ? 'After you confirm' : 'Nothing to do: all is kept'
  return input.automatic ? 'On archive, the rest on confirm' : 'After you archive and confirm'
}

const threadPlanOf = (input: {
  readonly items: ReadonlyArray<Leftover & { readonly plan: LeftoverPlan }>
  readonly kinds: ReadonlyArray<{ readonly kind: string; readonly state: string }>
  /** The installation removes workspaces and scratch homes of archived threads by itself (`autoReap`). */
  readonly automatic: boolean
  readonly title: string | null
}): ThreadPlan => {
  const kept = input.items.filter(item => item.plan.verb === 'keep').length
  const cleanup = input.items.length - kept
  const archived = input.items.some(item => item.ownerGone)
  const unread = input.kinds.filter(kind => kind.state === 'failed').map(kind => kind.kind)
  return {
    kept,
    cleanup,
    ready: archived && cleanup > 0,
    title: input.title,
    summary: summaryOf(input.items),
    head: headOf(input.items),
    by: starterOfAll(input.items),
    note: noteOf({ archived, cleanup, automatic: input.automatic }),
    unread: unread.length === 0 ? null : unread.join(', '),
  }
}

/** What a thread's clean-up does, row by row and in total: read by `leftovers.list { thread }`, never decided by a view. */
export class CleanupPlan {
  static readonly rowsOf = rowsOf
  static readonly summaryOf = summaryOf
  static readonly pressOf = pressOf
  static readonly creditOfAll = creditOfAll
  static readonly detailOf = detailOf
  static readonly finalOf = finalOf
  static readonly failureOf = failureOf
  static readonly inRunOrder = inRunOrder
  static readonly threadPlanOf = threadPlanOf
}
