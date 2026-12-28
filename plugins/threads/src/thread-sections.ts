import type { ThreadFacts } from './facts-contracts.ts'

/** DSH's sections, plus Waiting and Failed, in the order the list draws them. */
export type ThreadSection = 'needs-you' | 'pinned' | 'active' | 'waiting' | 'failed' | 'idle' | 'done' | 'archived'

/** Where a thread sits outside the sections: a row, under its listed parent, in its missing parent's group, or a draft. */
type ThreadPlace = 'row' | 'child' | 'orphan' | 'draft'

type SectionFacts = Pick<ThreadFacts, 'pinned' | 'done' | 'settled' | 'snoozedUntil' | 'waitingOn' | 'wake' | 'inLine' | 'endedAt'>
type PlaceFacts = Pick<ThreadFacts, 'parent' | 'parentElsewhere' | 'pinned' | 'done' | 'empty' | 'state'>

const order: ReadonlyArray<ThreadSection> = ['needs-you', 'pinned', 'active', 'waiting', 'failed', 'idle', 'done', 'archived']

/** The `waitingOn` value a thread whose review waits for the person gets (`reviews` plugin's facts finalize). */
export const reviewWait = 'review'

/** What a row, its card and the status bar say while a thread waits on `reviewWait`, in one shared constant. */
export const reviewWaitWords = 'Ready for your review'

/**
 * A turn that works or waits with nothing written in its thread for the settle delay stopped moving: a tool call that
 * hung, a turn the loop guard parked (owner 2026-12-20, two such rows held Active for days). A thread parked on an armed
 * wake is not: nothing is meant to move until the wake fires. Nor is a turn in line for a slot: it moves once one is free.
 */
const stalled = (input: { readonly state: ThreadFacts['state']; readonly facts: Pick<ThreadFacts, 'settled' | 'wake' | 'inLine'> | undefined }) =>
  (input.state === 'working' || input.state === 'waiting') && input.facts?.settled === true && input.facts.wake === null && !input.facts.inLine

/** The list's clock, and how long a wait lasts before its row leaves Active (`threads.waitingAfterMinutes`). */
interface WaitClock {
  readonly now: number
  readonly waitingAfter: number
}

/** Where a parent with no turn of its own stands for the subagents that wait below it. */
type WaitsBelow = 'active' | 'waiting'

/**
 * Whether a waiting thread still stands under Active: in line for a slot, in a turn of its own that goes on, or for less
 * than `waitingAfter`. Half of the waits are over by then (900 background waits, 2026-12-26), and a row that left at once
 * would hop between the two groups.
 */
const startsSoon = (facts: Pick<ThreadFacts, 'inLine' | 'endedAt' | 'wake'> | undefined, clock: WaitClock) => {
  if (facts === undefined || facts.inLine) return true
  if (facts.endedAt === null) return facts.wake === null
  return clock.now - facts.endedAt < clock.waitingAfter
}

/**
 * A row's section (DSH's): archived, a run waiting on the person (a question it asked, an approval) or on a wake that will
 * never come, pinned, a turn working, one that only waits, a last turn that failed or stalled until it is marked done, done
 * (marked, or settled after the settle delay) or snoozed, else idle. `state` is the facts' state, or the live one a page
 * read from `agent.events` since. A row whose own turn ended stands with its subagents: at work while one works below it
 * (`workingBelow`) or starts soon, waiting while they only wait (`waitsBelow`), so it never reads as idle or done.
 */
const sectionOf = (
  input: {
    readonly archived: boolean
    readonly state: ThreadFacts['state']
    readonly facts: SectionFacts | undefined
    readonly workingBelow: number
    readonly waitsBelow: WaitsBelow | undefined
  } & WaitClock,
): ThreadSection => {
  const facts = input.facts
  if (input.archived) return 'archived'
  if (input.state === 'waiting' && ((facts?.waitingOn ?? '') !== '' || facts?.wake?.dead !== undefined)) return 'needs-you'
  if (facts?.pinned === true) return 'pinned'
  const stopped = stalled(input)
  const activeBelow = input.workingBelow > 0 || input.waitsBelow === 'active'
  if (input.state === 'working' && !stopped) return 'active'
  if (input.state === 'waiting' && !stopped) return activeBelow || startsSoon(facts, input) ? 'active' : 'waiting'
  if ((input.state === 'failed' || stopped) && facts?.done !== true) return 'failed'
  if (activeBelow) return 'active'
  if (facts?.done === true || (facts?.snoozedUntil ?? null) !== null) return 'done'
  if (input.waitsBelow === 'waiting') return 'waiting'
  if (facts?.settled === true) return 'done'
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
  readonly byProject: boolean
}): ThreadPlace => {
  // Archived children have no live parent row to expand. Keep their actions mounted when facts arrive.
  if (input.archived) return 'row'
  const facts = input.facts
  const parent = facts?.parent ?? null
  if (parent !== null && !(input.byProject && facts?.parentElsewhere === true)) return input.listed(parent) ? 'child' : 'orphan'
  // A thread the reader marked (pinned, done) is theirs to keep in its section, however empty.
  const marked = facts?.pinned === true || facts?.done === true
  // Facts can overrule the page: a thread with an agent message or a running or recorded turn was used.
  const used = facts !== undefined && (facts.empty === false || facts.state !== 'idle')
  return input.emptyMarked && !used && !input.open && !marked ? 'draft' : 'row'
}

/** Each thread's ancestors root first, by the parents these facts name; a parent outside them ends the chain at its id. */
const ancestorsIn = (facts: ReadonlyArray<Pick<ThreadFacts, 'thread' | 'parent'>>) => {
  let parents: Map<string, string | null> | undefined
  return (thread: string): ReadonlyArray<string> => {
    parents ??= new Map(facts.map(each => [each.thread, each.parent]))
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
}

type WorkFacts = Pick<ThreadFacts, 'thread' | 'parent' | 'state' | 'settled' | 'wake' | 'inLine'>

/**
 * How many subagents work below each thread, at any depth: not one that waits, nor one that stalled. `chains`: the
 * ancestors already known, for a list that holds only some of the parents' facts.
 */
const workingBelow = (facts: ReadonlyArray<WorkFacts>, chains: ReadonlyMap<string, ReadonlyArray<string>> = new Map()): ReadonlyMap<string, number> => {
  const ancestorsOf = ancestorsIn(facts)
  const below = new Map<string, number>()
  for (const each of facts) {
    if (each.parent === null || each.state !== 'working' || stalled({ state: each.state, facts: each })) continue
    for (const ancestor of chains.get(each.thread) ?? ancestorsOf(each.thread)) below.set(ancestor, (below.get(ancestor) ?? 0) + 1)
  }
  return below
}

/**
 * How the subagents that wait below each thread stand, at any depth: `active` while one starts soon, `waiting` while all of
 * them only wait. One that stalled or asks for the person says nothing here; a spent quota goes on by itself.
 */
const waitsBelow = (
  facts: ReadonlyArray<WorkFacts & Pick<ThreadFacts, 'waitingOn' | 'endedAt'>>,
  clock: WaitClock,
  chains: ReadonlyMap<string, ReadonlyArray<string>> = new Map(),
): ReadonlyMap<string, WaitsBelow> => {
  const ancestorsOf = ancestorsIn(facts)
  const below = new Map<string, WaitsBelow>()
  for (const each of facts) {
    if (each.parent === null || each.state !== 'waiting' || stalled({ state: each.state, facts: each })) continue
    if (each.waitingOn !== '' && each.waitingOn !== 'quota') continue
    const stands = startsSoon(each, clock) ? 'active' : 'waiting'
    for (const ancestor of chains.get(each.thread) ?? ancestorsOf(each.thread)) if (below.get(ancestor) !== 'active') below.set(ancestor, stands)
  }
  return below
}

/**
 * Whether a row is at work through its subagents alone: its own turn ended while some still work below it. Every surface
 * that marks a row asks this, so the solid dot means a turn that runs and the dots add up to the number of threads at work.
 */
const throughSubagents = (input: { readonly state: ThreadFacts['state']; readonly done: boolean; readonly workingBelow: number }) =>
  input.workingBelow > 0 && (input.state === 'idle' || (input.state === 'failed' && input.done))

/**
 * Each section's rows over every unarchived thread and its facts, as the list would place them with all of them
 * loaded: a thread whose page says nothing was sent in it is a draft by its own facts (`empty`).
 */
const count = (
  input: {
    readonly facts: ReadonlyArray<SectionFacts & PlaceFacts & Pick<ThreadFacts, 'thread'>>
    readonly open: ReadonlyArray<string>
    readonly byProject: boolean
  } & WaitClock,
) => {
  // Children and orphans both contribute zero top rows, so counting needs no index of listed ids.
  const listed = () => false
  const open = new Set(input.open)
  const below = workingBelow(input.facts)
  const waits = waitsBelow(input.facts, input)
  const totals = { 'needs-you': 0, pinned: 0, active: 0, waiting: 0, failed: 0, idle: 0, done: 0 }
  for (const facts of input.facts) {
    const place = placeOf({ facts, listed, emptyMarked: facts.empty, open: open.has(facts.thread), archived: false, byProject: input.byProject })
    if (place !== 'row') continue
    const section = sectionOf({
      archived: false,
      state: facts.state,
      facts,
      workingBelow: below.get(facts.thread) ?? 0,
      waitsBelow: waits.get(facts.thread),
      now: input.now,
      waitingAfter: input.waitingAfter,
    })
    if (section !== 'archived') totals[section]++
  }
  return totals
}

/** The Needs you group's number: the threads waiting on the caller and the failed ones, one sum wherever it is shown. */
const needsYouOf = (sections: { readonly 'needs-you': number; readonly failed: number }) => sections['needs-you'] + sections.failed

/** The most active subagents, and the most running threads, `threads.counts` names: a list past this is a fleet, not a glance. */
export const maxActiveSubagents = 100

/**
 * The subagents a turn works or waits on, at any depth, each with its ancestors root first: the list nests a subagent
 * under its parent, so one whose parent is folded or not loaded drew nowhere while it ran (owner 2026-12-20). A parent
 * archived or outside the read ends the chain at its id. The ones that work come first: a full list drops only waits.
 */
const activeSubagents = (facts: ReadonlyArray<WorkFacts>) => {
  const ancestorsOf = ancestorsIn(facts)
  return facts
    .filter(each => each.parent !== null && (each.state === 'working' || each.state === 'waiting') && !stalled({ state: each.state, facts: each }))
    .toSorted((left, right) => Number(left.state === 'waiting') - Number(right.state === 'waiting'))
    .slice(0, maxActiveSubagents)
    .map(each => ({ thread: each.thread, ancestors: ancestorsOf(each.thread) }))
}

/** The threads `workOf` counts as working, by name, each with its ancestors root first: stalled and top-level ones too. */
const runningThreads = (facts: ReadonlyArray<WorkFacts>) => {
  const ancestorsOf = ancestorsIn(facts)
  return facts
    .filter(each => each.state === 'working')
    .slice(0, maxActiveSubagents)
    .map(each => ({ thread: each.thread, ancestors: ancestorsOf(each.thread) }))
}

/**
 * How many threads work, stand in line for a slot, and wait on anything else (a person, a timer, their own background
 * jobs): the one reading behind the status bar, the list's Running header and filter, and a parent's words about its subagents.
 */
const workOf = (facts: ReadonlyArray<Pick<ThreadFacts, 'state' | 'inLine'>>) => ({
  working: facts.filter(each => each.state === 'working').length,
  inLine: facts.filter(each => each.state === 'waiting' && each.inLine).length,
  waiting: facts.filter(each => each.state === 'waiting' && !each.inLine).length,
})

/**
 * The same per parent: how many subagents work or ask the person below it at any depth, and of its own ones how many stand
 * in line or wait on their own. One that waits while something below it works, asks or failed is left out: that says more.
 * A parent with none of them is not named.
 */
const subagentCounts = (facts: ReadonlyArray<WorkFacts & Pick<ThreadFacts, 'waitingOn'>>) => {
  const working = workingBelow(facts)
  const ancestorsOf = ancestorsIn(facts)
  // A spent quota goes on by itself at its reset: it is counted with those that wait, as its own row under the parent is.
  const asks = (each: Pick<ThreadFacts, 'state' | 'waitingOn' | 'wake'>) =>
    each.state === 'waiting' && ((each.waitingOn !== '' && each.waitingOn !== 'quota') || each.wake?.dead !== undefined)
  const stopped = (each: WorkFacts & Pick<ThreadFacts, 'waitingOn'>) => !asks(each) && (each.state === 'failed' || stalled({ state: each.state, facts: each }))
  const asking = new Map<string, number>()
  for (const each of facts.filter(asks)) for (const ancestor of ancestorsOf(each.thread)) asking.set(ancestor, (asking.get(ancestor) ?? 0) + 1)
  const restless = new Set([...working.keys(), ...asking.keys(), ...facts.filter(stopped).flatMap(each => ancestorsOf(each.thread))])
  const children = Map.groupBy(
    facts.filter(each => each.parent !== null && each.state === 'waiting' && !stopped(each)),
    each => each.parent ?? '',
  )

  return [...new Set([...working.keys(), ...asking.keys(), ...children.keys()])].flatMap(thread => {
    const resting = (children.get(thread) ?? []).filter(each => !asks(each) && !restless.has(each.thread))
    const counted = {
      thread,
      working: working.get(thread) ?? 0,
      inLine: resting.filter(each => each.inLine).length,
      waiting: resting.filter(each => !each.inLine).length,
      asks: asking.get(thread) ?? 0,
    }
    return counted.working + counted.inLine + counted.waiting + counted.asks === 0 ? [] : [counted]
  })
}

/** The run states a run has ended in: its thread's row no longer works or waits for it. */
const ended: ReadonlyArray<string> = ['completed', 'failed', 'cancelled']

/**
 * The row state a run's lifecycle state means while it goes on: waiting on a person (an approval, a pause) or to start
 * (`queued`: in line for a slot) waits, anything else not ended works, also a run parked on work that still goes on
 * (`waiting`: a CLI session's background tasks, a timer). `null` once it ended.
 */
const rowStateOfRun = (state: string): 'working' | 'waiting' | null =>
  ended.includes(state) ? null : state === 'waitingApproval' || state === 'paused' || state === 'queued' ? 'waiting' : 'working'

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
const runRowState = (run: { readonly kind: string; readonly state: string; readonly held?: object | undefined }): 'working' | 'waiting' | null => {
  if (run.kind.endsWith('.background')) return run.state === 'waiting' ? 'waiting' : null
  // Held back for its project's own settings (`RunSummary.held`): queued or running by its journal, and nothing of it works.
  if (run.held !== undefined && isTurnKind(run.kind)) return 'waiting'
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
  static readonly needsYouOf = needsYouOf
  static readonly activeSubagents = activeSubagents
  static readonly runningThreads = runningThreads
  static readonly workingBelow = workingBelow
  static readonly waitsBelow = waitsBelow
  static readonly throughSubagents = throughSubagents
  static readonly subagentCounts = subagentCounts
  static readonly workOf = workOf
  static readonly rowStateOfRun = rowStateOfRun
  static readonly runRowState = runRowState
  static readonly isTurnKind = isTurnKind
  static readonly settledNow = settledNow
}
