import { TextKit } from '@notrecode/runtime-contracts/text'
import { isReleasedThroughOwner, type Leftover, type LeftoverPlan, type ThreadPlan } from './contracts.ts'

type Verb = LeftoverPlan['verb']

const labels = { keep: 'Keep', run: 'Run', 'turn-off': 'Disable', stop: 'Stop', delete: 'Delete' } satisfies Record<Verb, string>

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

/** A path as a person reads it: their own home is `~`. */
const pathWords = (path: string, userHome: string | undefined): string =>
  userHome !== undefined && userHome !== '' && userHome !== '/' && path.startsWith(`${userHome}/`) ? `~${path.slice(userHome.length)}` : path

/** Where a row's copied files lie. The project's own checkout holds the file it was copied from: nobody saved it there. */
const placedIn = (item: Leftover, places: ReadonlyArray<string>, userHome: string | undefined) =>
  `${places.includes(item.project ?? '') ? 'also' : 'saved'} in ${places.map(place => pathWords(place, userHome)).join(' and ')}`

/** `Deletes its folder; its 5 files are saved in <folder>`: what a delete takes and what it leaves, or null when no file is copied. */
const savedOf = (item: Leftover, userHome?: string): string | null =>
  item.saved === undefined
    ? null
    : `Deletes its folder; its ${counted(item.saved.count, 'file', 'files')} ${item.saved.count === 1 ? 'is' : 'are'} ${placedIn(item, item.saved.places, userHome)}`

/** Why the row stays, or null when the clean-up takes it. A thread that is still open is never the reason: it is what the card waits for. */
const keptBecause = (item: Leftover, userHome: string | undefined): string | null => {
  const commits = item.commits ?? 0
  if (commits > 0) return `holds ${counted(commits, 'unlanded change', 'unlanded changes')}`
  const files = item.ignoredFiles ?? 0
  if (files > 0) {
    const named = `${counted(files, 'unsaved file', 'unsaved files')}${item.brief === undefined ? '' : `: ${item.brief}`}`
    if (item.saved === undefined) return `${named}. Save ${files === 1 ? 'it' : 'them'} and the folder can be deleted`
    // The files a person saved before stay in the sentence, so one file left does not read as four lost.
    const { count, places } = item.saved
    return `${named}. ${count === 1 ? 'The other one is' : `The other ${String(count)} are`} ${placedIn(item, places, userHome)}`
  }
  const pictures = item.pictures ?? 0
  if (pictures > 0) return `${counted(pictures, 'file', 'files')} to look at first`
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

/** A branch whose commit is on main, or a workspace whose owner found nothing only it holds, loses nothing; anything else may. */
const remakeable = (item: Leftover): boolean => isReleasedThroughOwner(item.id) || item.commits === 0 || item.gone === true

/** The rows nothing brings back once the clean-up took them: a call that was made, and a delete nothing can remake. */
const finalOf = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> =>
  items.filter(item => item.plan?.verb === 'run' || (item.plan?.verb === 'delete' && !remakeable(item)))

/** A folder whose files have a copy: the files come back from it, what else is in the folder does not. */
const emptiedOf = (items: ReadonlyArray<Leftover>): ReadonlyArray<Leftover> =>
  items.filter(item => item.plan?.verb === 'delete' && item.saved !== undefined && remakeable(item))

/** The most names the line above the button holds; the list over it has them all. */
const namedFinal = 3

/** What confirming cannot take back, by name, for the line a person reads right above the button; null when all of it can be. */
const finalWords = (items: ReadonlyArray<Leftover>): string | null => {
  const said = [
    ...finalOf(items).map(item => `${item.plan?.verb === 'run' ? 'running' : 'deleting'} “${item.title}”`),
    ...emptiedOf(items).map(item => `deleting the folder of “${item.title}”, with any build output and caches in it`),
  ]
  if (said.length === 0) return null
  return `${said.slice(0, namedFinal).join(', ')}${said.length > namedFinal ? ` and ${String(said.length - namedFinal)} more` : ''}.`
}

const steps = { run: 'a run', stop: 'a stop' } as const

/** What a failure does to the rest, naming only the verbs these rows have; null when there is nothing to skip. */
const failureOf = (items: ReadonlyArray<Planned & { readonly id: string }>): string | null => {
  const counts = countsOf(items).filter(({ verb }) => verb !== 'keep')
  const before = counts.flatMap(({ verb, count }) => {
    if (verb === 'keep' || verb === 'delete') return []
    return [verb === 'turn-off' ? `disabling ${count === 1 ? 'the trigger' : 'a trigger'}` : steps[verb]]
  })
  const deletes = counts.find(({ verb }) => verb === 'delete')?.count ?? 0
  const total = counts.reduce((sum, { count }) => sum + count, 0)
  const said = [
    before.length === 0 || total < 2
      ? null
      : `If ${before.join(', ').replace(/, ([^,]*)$/u, ' or $1')} fails, ${deletes === 0 ? 'the rest is skipped' : 'nothing is deleted'}.`,
    deletes < 2 ? null : 'A failed delete does not stop the others.',
  ].filter(part => part !== null)
  return said.length === 0 ? null : said.join(' ')
}

/** What turning an automation off costs: it stays in the Automations list, where a person turns it on again. */
const turnedOff = 'can be enabled again'

/** The least size worth a word: "8 B" beside a deleted folder only makes a person wonder what it means. */
const worthSaying = 1024

/** What makes deleting it safe, and what it weighs: a folder nobody measured says so. */
const deletedBecause = (item: Leftover, userHome: string | undefined): string | null => {
  const safe = item.brief ?? (item.commits === 0 ? 'no unlanded change' : null)
  const folder = item.path != null && !isReleasedThroughOwner(item.id)
  const weight = item.sizeBytes == null || item.sizeBytes < worthSaying ? null : TextKit.bytes(item.sizeBytes)
  const size = item.sizeBytes == null && folder ? 'size not measured' : weight
  const final = remakeable(item) ? null : 'gone for good'
  const saved = savedOf(item, userHome)
  if (saved !== null) return [saved, weight].filter(part => part !== null).join(' · ')
  const said = [safe, size, final].filter(part => part !== null)
  return said.length === 0 ? null : said.join(', ')
}

const whyOf = (item: Leftover, verb: Exclude<Verb, 'keep'>, userHome: string | undefined): string | null => {
  if (verb === 'run') return item.brief ?? item.action ?? null
  if (verb === 'turn-off') return turnedOff
  return verb === 'delete' ? deletedBecause(item, userHome) : null
}

const planOf = (item: Leftover, userHome: string | undefined): LeftoverPlan => {
  const by = starterOf(item)
  const kept = keptBecause(item, userHome)
  if (kept !== null) return { verb: 'keep', label: labels.keep, why: kept.replace(/\.$/u, ''), tone: tones.keep, by, credit: null }
  const verb = actionOf(item)
  return { verb, label: labels[verb], why: whyOf(item, verb, userHome), tone: tones[verb], by, credit: null }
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

/** Every row with its plan, in the order the clean-up runs; `userHome` is what its sentences write as `~`. */
const rowsOf = (
  items: ReadonlyArray<Leftover>,
  options: { readonly userHome?: string | undefined } = {},
): ReadonlyArray<Leftover & { readonly plan: LeftoverPlan }> => {
  const planned = distinct(items).map(item => ({ ...item, plan: planOf(item, options.userHome) }))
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

/** `1 turn off · 2 delete · 1 keep`: the one line the CLI prints. */
const summaryOf = (items: ReadonlyArray<Planned>): string =>
  countsOf(items)
    .map(({ verb, count }) => `${count} ${labels[verb].toLowerCase()}`)
    .join(' · ')

/** What rows are called when all of them are the same thing; anything else is an item. */
const nouns: ReadonlyArray<readonly [prefix: string, one: string, many: string]> = [
  ['owned:bookmark/', 'branch', 'branches'],
  ['owned:remote-branch/', 'branch', 'branches'],
  ['trigger:', 'trigger', 'triggers'],
  ['owned:trigger/', 'trigger', 'triggers'],
  ['owned:step/', 'step', 'steps'],
  ['owned:tmp/', 'scratch folder', 'scratch folders'],
  ['owned:scratch/', 'scratch home', 'scratch homes'],
  // What the press deletes is the folder: the thread and its landed work stay.
  ['workspace:', 'folder', 'folders'],
  ['jj-workspace:', 'folder', 'folders'],
  ['process:', 'process', 'processes'],
  ['owned:process/', 'process', 'processes'],
  ['owned:server/', 'server', 'servers'],
  ['owned:job/', 'job', 'jobs'],
  ['run:', 'run', 'runs'],
]

/** `3 branches`, or `3 items` when they are not all the same thing. */
const namedCount = (items: ReadonlyArray<{ readonly id: string }>): string => {
  const called = new Set(items.map(item => nouns.find(([prefix]) => item.id.startsWith(prefix))?.[1]))
  const noun = called.size === 1 ? nouns.find(([, one]) => called.has(one)) : undefined
  return counted(items.length, noun?.[1] ?? 'item', noun?.[2] ?? 'items')
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** What the confirm button says it does, with the thing each number counts: `Turn off 1 automation, delete 1 folder`. */
const answerOf = (items: ReadonlyArray<Planned & { readonly id: string }>): string =>
  capital(
    countsOf(items)
      .map(({ verb }) => `${labels[verb].toLowerCase()} ${namedCount(items.filter(item => item.plan?.verb === verb))}`)
      .join(', '),
  )

/** `, 1.2 GiB`, `, at least 1.2 GiB` when some were not measured, or that none was; nothing when it is not worth a word. */
const weightOf = (items: ReadonlyArray<Leftover>): string => {
  const known = items.flatMap(item => (item.sizeBytes == null ? [] : [item.sizeBytes]))
  if (known.length === 0) return items.some(item => item.path != null) ? ', size not measured' : ''
  const total = known.reduce((sum, size) => sum + size, 0)
  if (total < worthSaying) return ''
  return `, ${known.length < items.length ? 'at least ' : ''}${TextKit.bytes(total)}`
}

/** `Runs 1 step and deletes 3 scratch folders for good, 1.2 GiB`: beside the button where the list is mostly out of view. */
const finalLineOf = (items: ReadonlyArray<Leftover>): string | null => {
  const final = finalOf(items)
  const runs = final.filter(item => item.plan?.verb === 'run')
  const deletes = [...final.filter(item => item.plan?.verb === 'delete'), ...emptiedOf(items)]
  const said = [
    runs.length === 0 ? null : `runs ${namedCount(runs)}`,
    deletes.length === 0 ? null : `deletes ${namedCount(deletes)} for good${weightOf(deletes)}`,
  ].filter(part => part !== null)
  const line = said.join(' and ')
  return line === '' ? null : capital(line)
}

/** `1 automation, by turning it on again; 5 files, from their copies`: what a person can get back after the press, and how; null when nothing. */
const backLineOf = (items: ReadonlyArray<Leftover>): string | null => {
  const off = items.filter(item => item.plan?.verb === 'turn-off')
  const files = items.reduce((sum, item) => sum + (item.plan?.verb === 'delete' ? (item.saved?.count ?? 0) : 0), 0)
  const said = [
    off.length === 0 ? null : `${namedCount(off)}, by enabling ${off.length === 1 ? 'it' : 'them'} again`,
    files === 0 ? null : `${counted(files, 'file', 'files')}, from ${files === 1 ? 'its copy' : 'their copies'}`,
  ].filter(part => part !== null)
  return said.length === 0 ? null : said.join('; ')
}

/** A kept branch whose repository is known: its commits can be read against main, so its reason is not the last word. */
const comparable = (item: Leftover): boolean =>
  (item.id.startsWith('owned:bookmark/') || item.id.startsWith('owned:remote-branch/')) && item.plan?.verb === 'keep' && item.path != null

/** `Turn off 1 · delete 2 · keep 2`: what the card and the review say first, in the confirm button's verbs. */
const headOf = (items: ReadonlyArray<Planned>): string => {
  const kept = items.filter(item => item.plan?.verb === 'keep').length
  if (kept < items.length)
    return capital(
      countsOf(items)
        .map(({ verb, count }) => `${labels[verb].toLowerCase()} ${count}`)
        .join(' · '),
    )
  return ['Nothing to clean up', kept === 0 ? null : `keep ${kept}`].filter(part => part !== null).join(' · ')
}

/** The same line with the thing each number counts, where there is room for it: `Turn off 1 automation · keep 1 folder`. */
const reviewOf = (items: ReadonlyArray<Planned & { readonly id: string }>): string => {
  const said = countsOf(items).map(({ verb }) => `${labels[verb].toLowerCase()} ${namedCount(items.filter(item => item.plan?.verb === verb))}`)
  return items.every(item => item.plan?.verb === 'keep') ? ['Nothing to clean up', ...said].join(' · ') : capital(said.join(' · '))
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
  static readonly headOf = headOf
  static readonly reviewOf = reviewOf
  static readonly namedCount = namedCount
  static readonly answerOf = answerOf
  static readonly comparable = comparable
  static readonly labels = labels
  static readonly creditOfAll = creditOfAll
  static readonly detailOf = detailOf
  static readonly finalOf = finalOf
  static readonly finalWords = finalWords
  static readonly savedOf = savedOf
  static readonly pathWords = pathWords
  static readonly turnedOff = turnedOff
  static readonly backLineOf = backLineOf
  static readonly finalLineOf = finalLineOf
  static readonly failureOf = failureOf
  static readonly inRunOrder = inRunOrder
  static readonly threadPlanOf = threadPlanOf
}
