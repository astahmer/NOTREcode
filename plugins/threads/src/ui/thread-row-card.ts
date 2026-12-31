import { TextKit } from '@notrecode/runtime-contracts/text'
import { type HoveredRow, waitingWords } from '@notrecode/web-plugin/hovered-row'
import { Schema } from 'effect'
import type { Thread } from '../contracts.ts'
import type { ThreadFacts } from '../facts-contracts.ts'
import { reviewWait, reviewWaitWords, ThreadSections } from '../thread-sections.ts'
import { ThreadRow } from './thread-list-helpers.ts'

/**
 * What a thread list row's hover card shows, as plain lines (owner 2026-12-17: the label column read as a form; denser,
 * as Linear's and t3code's previews are): each line leads with a glyph instead of a label. The turn's state, in its
 * tone, and when it last did something come first, then what still runs under it, the model and account and where it
 * lives; the usage with its cache share is one footer line under them, as t3code's footer. Pure, so the preview card
 * stays a thin view and every wording is testable without a browser.
 */

/** The figures a row card uses (`usage.thread`, trimmed to what the card shows). */
export const RowUsage = Schema.Struct({
  turns: Schema.NullOr(Schema.Number),
  steps: Schema.Number,
  tokens: Schema.Number,
  cacheHit: Schema.NullOr(Schema.Number),
  costMicros: Schema.Number,
})
export type RowUsage = typeof RowUsage.Type

/** The glyph a line leads with: a page mask, or the model maker's mark. */
type RowCardGlyph = 'activity' | 'target' | 'bot' | 'maker' | 'chart' | 'folder'

/** How the state line reads at a glance: the row's own state colours. */
type RowCardTone = 'running' | 'waiting' | 'failed' | 'done' | 'idle'

interface RowCardLine {
  /** Which line it is: the card's `data-row-card-line`. */
  readonly part: 'task' | 'parents' | 'state' | 'children' | 'model' | 'where' | 'usage'
  readonly glyph: RowCardGlyph
  readonly value: string
  readonly tip?: string
  readonly tone?: RowCardTone
}

/** The line with the watched command under its time, where one is watched. */
const withDetail = (line: RowCardLine, detail: string | undefined): RowCardLine =>
  detail === undefined ? line : { ...line, tip: [line.tip, detail].filter(part => part !== undefined).join('\n') }

/** The latest step of a line drawn from delegation's own watch: newer than the thread's facts, and there without a thread. */
const liveLine = (live: HoveredRow, now: number): RowCardLine =>
  withDetail(
    {
      part: 'state',
      glyph: 'activity',
      tone: live.waitsFor === '' ? 'running' : 'waiting',
      value: [
        ...(live.waitsFor === '' ? ['Running', ...(live.doing === '' ? [] : [live.doing])] : [waitingWords({ on: live.waitsFor, detail: live.waitDetail })]),
        ...(live.since === null ? [] : [TextKit.elapsed({ since: live.since, now })]),
        // Its age, only where it differs: a subagent on its tenth turn was first started long before the present state.
        ...(live.since !== null && live.since - live.startedAt < 60_000 ? [] : [`started ${TextKit.age({ at: live.startedAt, now, style: 'detail' })}`]),
      ].join(' · '),
      tip: `Started ${TextKit.timestamp({ at: live.startedAt })}`,
    },
    live.waitDetail,
  )

const turnLine = (input: {
  readonly facts: ThreadFacts | undefined
  readonly workingBelow: number
  readonly updatedAt: number
  readonly now: number
}): RowCardLine => {
  const line = (tone: RowCardTone, words: ReadonlyArray<string>): RowCardLine => ({
    part: 'state',
    glyph: 'activity',
    tone,
    value: words.join(' · '),
    // The row gives an age and no tooltip (owner 2026-12-23): the exact time is here.
    tip: TextKit.timestamp({ at: input.facts?.endedAt ?? input.updatedAt }),
  })
  const startedAt = input.facts?.startedAt ?? null
  const endedAt = input.facts?.endedAt ?? null
  const since = startedAt === null ? [] : [TextKit.elapsed({ since: startedAt, now: input.now })]
  const doing = (words: string) => (words === '' ? [] : [words])
  // Its facts are not read yet, or their read failed: what it does is not known, and the card says so.
  if (input.facts === undefined) return line('idle', ['Not checked yet'])
  const state = input.facts?.state ?? 'idle'
  if (state === 'waiting' && input.facts?.waitingOn === 'held') return line('waiting', [ThreadRow.heldWords(input.facts.heldUntrusted), ...since])
  if (ThreadSections.stalled({ state, facts: input.facts })) return line('failed', ['Stalled', ...doing(input.facts?.activity ?? ''), ...since])
  if (state === 'working') return line('running', ['Running', ...doing(input.facts?.activity ?? ''), ...since])
  // A wait counts from the end of the turn before it.
  const waited = endedAt === null ? since : [TextKit.elapsed({ since: endedAt, now: input.now })]
  // In line for a free slot: it starts by itself, so it is not "Waiting for you".
  if (state === 'waiting' && input.facts?.inLine === true && input.facts.waitingOn === '')
    return line('waiting', [input.facts.activity === '' ? 'Waiting to start' : input.facts.activity, ...waited])
  if (state === 'waiting' && input.facts !== undefined && input.facts.backgroundJobs > 0)
    return line('waiting', [ThreadRow.backgroundWords(input.facts), ...waited])
  if (state === 'waiting' && input.facts !== undefined && input.facts.wake !== null)
    return withDetail(line('waiting', [ThreadRow.wakeWords(input.facts.wake, input.now), ...doing(input.facts.wake.dead ?? '')]), input.facts.wake.detail)
  if (state === 'waiting' && input.facts?.waitingOn === 'quota') return line('waiting', [ThreadRow.quotaWords(input.facts.resumesAt, input.now), ...waited])
  if (state === 'waiting' && input.facts?.waitingOn === reviewWait) return line('waiting', [reviewWaitWords, ...waited])
  if (state === 'waiting') return line('waiting', ['Waiting for you', ...doing(input.facts?.waitingOn ?? ''), ...waited])
  const took = startedAt === null || endedAt === null ? [] : [TextKit.duration({ millis: endedAt - startedAt })]
  const ago = TextKit.age({ at: endedAt ?? input.updatedAt, now: input.now, style: 'detail' })
  if (ThreadSections.throughSubagents({ state, done: input.facts?.done === true, workingBelow: input.workingBelow }))
    return line('running', [`${TextKit.plural({ count: input.workingBelow, one: 'subagent' })} running`, `turn ended ${ago}`])
  if (state === 'failed') return line('failed', ['Failed', ...took, ago])
  return took.length === 0 ? line('idle', ['Idle', ago]) : line('done', ['Done', ...took, ago])
}

const childrenLine = (facts: ThreadFacts | undefined): ReadonlyArray<RowCardLine> => {
  if (facts === undefined || (facts.subagents === 0 && facts.jobs === 0)) return []
  const counts = [
    ...(facts.subagents === 0 ? [] : [TextKit.plural({ count: facts.subagents, one: 'subagent' })]),
    ...(facts.jobs === 0 ? [] : [`${TextKit.plural({ count: facts.jobs, one: 'job' })} running`]),
  ]
  return [{ part: 'children', glyph: 'bot', value: counts.join(' · ') }]
}

/** The model the last turn ran, its maker's prefix left to the mark, and the account it was routed to. */
const modelLine = (route: { readonly model: string; readonly account: string }): ReadonlyArray<RowCardLine> => {
  const { model, account } = route
  const name = model.slice(model.indexOf('/') + 1)
  const ran = [...(name === '' ? [] : [name]), ...(account === '' ? [] : [account])]
  if (ran.length === 0) return []
  return [{ part: 'model', glyph: 'maker', value: ran.join(' · '), ...(model === '' ? {} : { tip: model }) }]
}

/** The usage as one footer line: the work (turns, steps, cost), then the tokens and how much of them the cache served. */
const usageLine = (input: { readonly usage: RowUsage | null | undefined; readonly remote: boolean; readonly machine: string }): ReadonlyArray<RowCardLine> => {
  if (input.remote) return [{ part: 'usage', glyph: 'chart', value: input.machine === '' ? 'Usage on another machine' : `Usage on ${input.machine}` }]
  if (input.usage === undefined) return [{ part: 'usage', glyph: 'chart', value: 'Reading usage…' }]
  if (input.usage === null) return [{ part: 'usage', glyph: 'chart', value: 'Usage unknown' }]
  const usage = input.usage
  if (usage.steps === 0 && usage.tokens === 0) return []
  const figures = [
    ...(usage.turns === null ? [] : [TextKit.plural({ count: usage.turns, one: 'turn' })]),
    TextKit.plural({ count: usage.steps, one: 'step' }),
    ...(usage.costMicros > 0 ? [TextKit.dollars({ micros: usage.costMicros, cents: true })] : []),
    TextKit.tokens(usage.tokens),
    ...(usage.cacheHit === null ? [] : [`${Math.round(usage.cacheHit)}% cached`]),
  ]
  return [{ part: 'usage', glyph: 'chart', value: figures.join(' · ') }]
}

export const rowCardLines = (input: {
  /** `undefined` for work with no thread of its own, or one the list has not read: its live line says what it can. */
  readonly thread: Thread | undefined
  /** What a line another plugin draws under a row said of itself (`RowHovered`). */
  readonly live?: HoveredRow | undefined
  readonly facts: ThreadFacts | undefined
  readonly machine: string
  readonly offline: boolean
  /** `undefined` while the read is out, `null` when it failed or was refused. */
  readonly usage: RowUsage | null | undefined
  /** How many subagents work below it, at any depth (`ThreadSections.workingBelow`). */
  readonly workingBelow: number
  /** Whom a subagent drawn away from its parent works for, root first (`Lead › Step`); `''` for any other row. */
  readonly parents?: string
  readonly remote: boolean
  readonly now: number
}): ReadonlyArray<RowCardLine> => {
  const machine = input.machine === '' ? [] : [input.offline ? `${input.machine} (offline)` : input.machine]
  const { live, thread, facts } = input
  const stalled = facts !== undefined && ThreadSections.stalled({ state: facts.state, facts })
  const state =
    live !== undefined && !stalled
      ? [liveLine(live, input.now)]
      : thread === undefined
        ? []
        : [turnLine({ facts, workingBelow: input.workingBelow, updatedAt: thread.updatedAt, now: input.now })]
  return [
    ...(live === undefined || live.task === '' ? [] : [{ part: 'task', glyph: 'target', value: live.task } satisfies RowCardLine]),
    ...(input.parents === undefined || input.parents === ''
      ? []
      : [{ part: 'parents', glyph: 'bot', value: `Under ${input.parents}`, tip: input.parents } satisfies RowCardLine]),
    ...state,
    ...childrenLine(facts),
    ...modelLine({ model: live?.model || (facts?.model ?? ''), account: live?.account || (facts?.account ?? '') }),
    ...(thread === undefined
      ? []
      : [
          {
            part: 'where',
            glyph: 'folder',
            value: [ThreadRow.projectLabel(thread.project), ...machine].join(' · '),
            ...(thread.project === null ? {} : { tip: thread.project }),
          } satisfies RowCardLine,
          ...usageLine({ usage: input.usage, remote: input.remote, machine: input.machine }),
        ]),
  ]
}
