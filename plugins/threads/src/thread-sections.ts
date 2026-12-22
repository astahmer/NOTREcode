import type { ThreadFacts } from './facts-contracts.ts'

/** DSH's sections, plus Failed, in the order the list draws them. */
export type ThreadSection = 'needs-you' | 'pinned' | 'active' | 'failed' | 'idle' | 'done' | 'archived'

/** Where a thread sits outside the sections: a row, under its listed parent, in its missing parent's group, or a draft. */
type ThreadPlace = 'row' | 'child' | 'orphan' | 'draft'

type SectionFacts = Pick<ThreadFacts, 'pinned' | 'done' | 'settled' | 'snoozedUntil' | 'waitingOn'>
type PlaceFacts = Pick<ThreadFacts, 'parent' | 'pinned' | 'done' | 'empty' | 'state'>

const order: ReadonlyArray<ThreadSection> = ['needs-you', 'pinned', 'active', 'failed', 'idle', 'done', 'archived']

/**
 * A turn that works or waits with nothing written in its thread for the settle delay stopped moving: a tool call that
 * hung, a turn the loop guard parked (owner 2026-12-20, two such rows held Active for days).
 */
const stalled = (input: { readonly state: ThreadFacts['state']; readonly facts: Pick<ThreadFacts, 'settled'> | undefined }) =>
  (input.state === 'working' || input.state === 'waiting') && input.facts?.settled === true

/**
 * A row's section (DSH's): archived, a run waiting on the person (a question it asked, an approval), pinned, a turn
 * working or waiting, a last turn that failed or stalled until it is marked done, done (marked, or settled after the
 * settle delay) or snoozed, else idle. `state` is the facts' state, or the live one a page read from `agent.events` since.
 */
const sectionOf = (input: { readonly archived: boolean; readonly state: ThreadFacts['state']; readonly facts: SectionFacts | undefined }): ThreadSection => {
  const facts = input.facts
  if (input.archived) return 'archived'
  if (input.state === 'waiting' && (facts?.waitingOn ?? '') !== '') return 'needs-you'
  if (facts?.pinned === true) return 'pinned'
  const stopped = stalled(input)
  if ((input.state === 'working' || input.state === 'waiting') && !stopped) return 'active'
  if ((input.state === 'failed' || stopped) && facts?.done !== true) return 'failed'
  if (facts?.done === true || facts?.settled === true || (facts?.snoozedUntil ?? null) !== null) return 'done'
  return 'idle'
}

/**
 * Where a thread sits: under its parent when the parent is listed, in that parent's group when it is not, an empty
 * draft when nothing was ever sent in it (`emptyMarked`: the page it was read on says so) and it is neither used, open
 * nor marked, else a row of its section.
 */
const placeOf = (input: {
  readonly facts: PlaceFacts | undefined
  readonly listed: (thread: string) => boolean
  readonly emptyMarked: boolean
  readonly open: boolean
  readonly archived: boolean
}): ThreadPlace => {
  const facts = input.facts
  const parent = facts?.parent ?? null
  if (parent !== null) return input.listed(parent) ? 'child' : 'orphan'
  // A thread the reader marked (pinned, done) is theirs to keep in its section, however empty.
  const marked = facts?.pinned === true || facts?.done === true
  // Facts can overrule the page: a thread with an agent message or a running or recorded turn was used.
  const used = facts !== undefined && (facts.empty === false || facts.state !== 'idle')
  return input.emptyMarked && !used && !input.open && !marked && !input.archived ? 'draft' : 'row'
}

/**
 * Each section's rows over every unarchived thread and its facts, as the list would place them with all of them
 * loaded: a thread whose page says nothing was sent in it is a draft by its own facts (`empty`).
 */
const count = (input: { readonly facts: ReadonlyArray<SectionFacts & PlaceFacts & Pick<ThreadFacts, 'thread'>>; readonly open: ReadonlyArray<string> }) => {
  const listed = new Set(input.facts.map(facts => facts.thread))
  const open = new Set(input.open)
  const rows = input.facts.flatMap(facts =>
    placeOf({ facts, listed: thread => listed.has(thread), emptyMarked: facts.empty, open: open.has(facts.thread), archived: false }) === 'row'
      ? [sectionOf({ archived: false, state: facts.state, facts })]
      : [],
  )
  const inside = (section: ThreadSection) => rows.filter(each => each === section).length

  return {
    'needs-you': inside('needs-you'),
    pinned: inside('pinned'),
    active: inside('active'),
    failed: inside('failed'),
    idle: inside('idle'),
    done: inside('done'),
  }
}

/** The most active subagents `threads.counts` names: a list past this is a fleet, not a glance. */
export const maxActiveSubagents = 100

/**
 * The subagents a turn works or waits on, at any depth, each with its ancestors root first: the list nests a subagent
 * under its parent, so one whose parent is folded or not loaded drew nowhere while it ran (owner 2026-12-20). A parent
 * archived or outside the read ends the chain at its id.
 */
const activeSubagents = (facts: ReadonlyArray<Pick<ThreadFacts, 'thread' | 'parent' | 'state' | 'settled'>>) => {
  const parents = new Map(facts.map(each => [each.thread, each.parent]))
  const ancestorsOf = (thread: string): ReadonlyArray<string> => {
    const chain: Array<string> = []
    const seen = new Set([thread])
    let parent = parents.get(thread) ?? null
    while (parent !== null && !seen.has(parent)) {
      chain.unshift(parent)
      seen.add(parent)
      parent = parents.get(parent) ?? null
    }
    return chain
  }
  return facts
    .filter(each => each.parent !== null && (each.state === 'working' || each.state === 'waiting') && !stalled({ state: each.state, facts: each }))
    .slice(0, maxActiveSubagents)
    .map(each => ({ thread: each.thread, ancestors: ancestorsOf(each.thread) }))
}

/** The run states a run has ended in: its thread's row no longer works or waits for it. */
const ended: ReadonlyArray<string> = ['completed', 'failed', 'cancelled']

/**
 * The row state a run's lifecycle state means while it goes on: waiting on a person (an approval, a pause) waits,
 * anything else not ended works, also a run parked on work that still goes on (`waiting`: a CLI session's background
 * tasks, a timer). `null` once it ended.
 */
const rowStateOfRun = (state: string): 'working' | 'waiting' | null =>
  ended.includes(state) ? null : state === 'waitingApproval' || state === 'paused' ? 'waiting' : 'working'

/**
 * Whether the list follows a run of this kind live through its turn steps (`agent.events`): the agent loop's turns and
 * each external CLI's (`agent.external.<agent>`), not a CLI session's background work, which only its lifecycle moves.
 */
const isTurnKind = (kind: string) => kind === 'agent.turn' || (kind.startsWith('agent.external.') && !kind.endsWith('.background'))

/**
 * What a run makes its thread's row, as the list reads it live (`turn-steps.ts`): a turn works or waits until it ended,
 * and any run parked on work that still goes on (`waiting`) works. A CLI session's background work (`*.background`) waits
 * only while its run is `waiting`: its turn already ended (owner 2026-12-21: the row read Working · Thinking, or Idle in
 * the header, while it only waited on its background jobs), and a queued, running or paused background run says nothing
 * about a wait. `threads.facts` reads the stored runs with it, so a row the list moved to Active is counted there too.
 * `null`: the run does not move the row.
 */
const runRowState = (run: { readonly kind: string; readonly state: string }): 'working' | 'waiting' | null => {
  if (run.kind.endsWith('.background')) return run.state === 'waiting' ? 'waiting' : null
  if (isTurnKind(run.kind) || run.state === 'waiting') return rowStateOfRun(run.state)

  return null
}

/**
 * Whether a row is settled now: its facts said so when read, or its last write is older than the settle delay
 * (`settleAfter`, null until `threads.counts` named it): a list left open across the delay, or a paired server whose
 * answer did not say. Pinned never settles.
 */
const settledNow = (input: {
  readonly facts: Pick<ThreadFacts, 'settled' | 'pinned'>
  readonly updatedAt: number
  readonly now: number
  readonly settleAfter: number | null
}): boolean => input.facts.settled || (!input.facts.pinned && input.settleAfter !== null && input.updatedAt <= input.now - input.settleAfter)

/**
 * Where the thread list draws a thread, as data: `threads.counts` counts every thread with these rules and the list
 * places its loaded rows with them, so a section's count and its rows never disagree on what belongs in it.
 */
export class ThreadSections {
  static readonly order = order
  static readonly sectionOf = sectionOf
  static readonly stalled = stalled
  static readonly placeOf = placeOf
  static readonly count = count
  static readonly activeSubagents = activeSubagents
  static readonly rowStateOfRun = rowStateOfRun
  static readonly runRowState = runRowState
  static readonly isTurnKind = isTurnKind
  static readonly settledNow = settledNow
}
