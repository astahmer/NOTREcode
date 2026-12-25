import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type RunSummary, RunStates, runsList } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { type ThreadFacts, type ThreadWake, threadsCountsChanges, threadsFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { Clock, Effect, Stream } from 'effect'
import { type Trigger, wakeThreadOf } from './contracts.ts'
import { Durations } from './duration.ts'
import type { StoredTrigger } from './store.ts'
import { Template } from './template.ts'
import { TimeSchedule } from './time-schedule.ts'

/** A fire that failed is tried again within five minutes (`backoff`), so a wake this late has nothing left to try. */
const lateAfter = 10 * 60_000

type NamedRun = Pick<RunSummary, 'state' | 'updatedAt'>
/** The runs a `run` trigger names, `[]` for any other source. */
const targetsOf = (trigger: Trigger): ReadonlyArray<string> => {
  if (trigger.source.type !== 'run') return []
  const runIds = Template.fieldOf(trigger.source.config, 'runIds')
  return Array.isArray(runIds) ? runIds.filter(id => typeof id === 'string') : []
}

/** A source that runs a command line: its summary is that line, which says nothing to a person. */
const watchesCommand = (trigger: Trigger): boolean => trigger.source.type === 'poll' || trigger.source.type === 'script'

const shortest = 24
const longest = 90

/** The start of a note up to the first sentence that says something: "Fallback:" alone does not. */
const opening = (note: string): string => {
  const text = note.replaceAll(/\s+/g, ' ').trim()
  const ends = [...text.matchAll(/[.!?:;](?= |$)/g)].map(end => end.index)
  const end = ends.find(at => at >= shortest) ?? text.length

  return TextKit.clip({ text: text.slice(0, end), max: longest })
}

/** What kind of watch it is, where nobody gave it a name or a note. */
const kindOf = (trigger: Trigger): string => {
  if (trigger.source.type === 'script') return 'a line a script prints'
  const every = Template.fieldOf(trigger.source.config, 'every')
  return `a repeated check, every ${Durations.describe(Durations.parse(typeof every === 'string' ? every : '1m') ?? 60_000)}`
}

/** A watched command in words: the name someone gave the trigger, else the start of the note it wakes with, quoted because that note speaks of later. */
const commandWords = (trigger: Trigger): string => {
  if (trigger.action._tag !== 'Wake' || !trigger.name.startsWith(`wake ${trigger.action.threadId} on `)) return trigger.name
  const note = opening(trigger.action.message ?? '')
  return note === '' ? kindOf(trigger) : `“${note}”`
}

/** What the wake waits for, in a row's words: run ids say nothing to a person, so named runs are counted. */
const wordsOf = (trigger: Trigger): string => {
  const targets = targetsOf(trigger).length
  if (targets > 0) return targets === 1 ? 'a run to finish' : `${targets} runs to finish`
  return watchesCommand(trigger) ? commandWords(trigger) : trigger.summary
}

/**
 * Why a one-time wake will never come, or `null` while it can, or when nobody can tell: a clock long past its due time,
 * or named runs that all ended a while ago. A run nobody can read says nothing.
 */
const deadBy = (input: { readonly trigger: Trigger; readonly runs: ReadonlyMap<string, NamedRun>; readonly now: number }): string | null => {
  const { trigger, runs, now } = input
  if (!trigger.once) return null
  const targets = targetsOf(trigger)
  if (targets.length > 0) {
    const ended = targets.every(id => {
      const run = runs.get(id)
      return run !== undefined && RunStates.isTerminal(run.state) && now - run.updatedAt > lateAfter
    })
    if (!ended) return null
    return targets.length === 1 ? 'the run it waited for ended without waking it' : `the ${targets.length} runs it waited for ended without waking it`
  }
  if (trigger.source.type !== 'timer') return null
  // The clock it was armed for, also when a fire already used it up.
  const due = TimeSchedule.nextFireAt({ ...trigger, cursor: null, fires: 0, now })
  return due !== null && now - due > lateAfter ? 'its timer was due and did not wake it' : null
}

/** Any message starts an idle thread anyway, so a wake on a thread's own messages is nothing that thread waits for. */
const onOwnMessages = (trigger: Trigger, thread: string) => trigger.source.type === 'thread' && Template.fieldOf(trigger.source.config, 'threadId') === thread

/**
 * The wake each thread is parked on, by thread: an enabled trigger that will wake it once (a reminder, a landing, a merged
 * pull request, "all these runs"), or one naming runs that still go. A repeating timer, a cron, or a standing watch on a
 * thread, a process or an event never makes a thread wait: it would read as waiting for ever. The soonest clock wins, then the newest.
 * A wake that will never come counts only when the thread has no other: it then waits for a message, and says why.
 */
const armedWakes = (input: { readonly stored: ReadonlyArray<StoredTrigger>; readonly runs: ReadonlyMap<string, NamedRun>; readonly now: number }) => {
  const wakes = new Map<string, ThreadWake>()
  for (const { trigger, cursor } of input.stored) {
    const thread = wakeThreadOf(trigger.action)
    if (thread === null || !trigger.enabled || onOwnMessages(trigger, thread)) continue
    const targets = targetsOf(trigger)
    const known = wakes.get(thread)
    const dead = deadBy({ trigger, runs: input.runs, now: input.now })
    if (dead !== null) {
      if (known === undefined) wakes.set(thread, { on: 'a message', at: null, dead })
      continue
    }
    const goes = (id: string) => {
      const run = input.runs.get(id)
      return run !== undefined && !RunStates.isTerminal(run.state)
    }
    if (targets.length > 0 ? !targets.some(goes) : !trigger.once) continue
    const at = TimeSchedule.nextFireAt({ ...trigger, cursor, now: input.now })
    if (known === undefined || known.dead !== undefined || (at !== null && (known.at === null || at < known.at)))
      wakes.set(thread, { on: wordsOf(trigger), at, ...(watchesCommand(trigger) ? { detail: trigger.summary } : {}) })
  }
  return wakes
}

type WakeFacts = Pick<ThreadFacts, 'thread' | 'parent' | 'state' | 'wake'>

/** Only a subagent's thread waits on its wake: a person's own thread with a reminder set stays where it was. */
const mayWait = (facts: WakeFacts) => facts.parent !== null && facts.state === 'idle'

/**
 * A subagent whose turn ended but which an armed wake will start again is waiting, not finished: its facts say so and name
 * the wake, for the row (`threads.facts`) and for the counts and subagent rows (`threads.placementFacts`) alike. Both run
 * after the agent loop filled the state its runs give.
 */
const contributions = (input: { readonly wakes: Effect.Effect<ReadonlyArray<StoredTrigger>, unknown>; readonly changes: Stream.Stream<unknown> }) => {
  const waiting = <F extends WakeFacts>(facts: ReadonlyArray<F>) =>
    Effect.gen(function* () {
      if (!facts.some(mayWait)) return facts
      const threads = new Set(facts.flatMap(each => (mayWait(each) ? [each.thread] : [])))
      const stored = (yield* input.wakes).filter(({ trigger }) => threads.has(wakeThreadOf(trigger.action) ?? ''))
      if (stored.length === 0) return facts
      const kernel = yield* Kernel
      const targets = [...new Set(stored.flatMap(({ trigger }) => targetsOf(trigger)))].slice(0, 1000)
      const named = targets.length === 0 ? [] : yield* kernel.invoke(runsList, { runIds: targets, limit: 1000 })
      const wakes = armedWakes({ stored, runs: new Map(named.map(run => [run.runId, run])), now: yield* Clock.currentTimeMillis })

      return facts.map(each => {
        const wake = mayWait(each) ? wakes.get(each.thread) : undefined
        return wake === undefined ? each : { ...each, state: 'waiting' as const, wake }
      })
    }).pipe(Effect.orElseSucceed(() => facts))

  return [
    whenLoaded(
      contribute(threadsFacts).finalize({
        name: 'armed-wakes',
        band: 'resilience',
        map: output =>
          Effect.map(waiting(output.facts), facts => ({
            facts: facts.map(each => (each.wake === null ? each : { ...each, activity: `Waits for ${each.wake.on}` })),
          })),
      }),
    ),
    whenLoaded(
      contribute(threadsPlacementFacts).finalize({
        name: 'armed-wakes',
        band: 'resilience',
        map: output => Effect.map(waiting(output.facts), facts => ({ facts })),
      }),
    ),
    // Arming, cancelling or firing a wake moves a thread in or out of Active.
    whenLoaded(
      contribute(threadsCountsChanges).around({
        name: 'armed-wakes',
        wrap: next => value => Stream.merge(next(value), Stream.as(input.changes, {})),
      }),
    ),
  ]
}

export class ThreadWakes {
  static readonly armed = armedWakes
  static readonly contributions = contributions
}
