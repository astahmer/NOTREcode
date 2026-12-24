import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Array, Clock, Effect, Stream } from 'effect'
import {
  type ElsewhereProbe,
  type ElsewhereReport,
  runsElsewhere,
  runsElsewhereLines,
  runsList,
  runsStatusLines,
  type RunSummary,
  runsWatch,
  runsWatchLifecycle,
} from './contracts.ts'
import { SlotWords } from './slot-place.ts'

/**
 * The states where a run still occupies this machine: working, queued, or waiting on a person (`waitingApproval`,
 * `paused`) or on an event (`waiting`). The finished ones are history, not work.
 */
const occupiedRunStates = ['queued', 'running', 'waiting', 'waitingApproval', 'paused'] as const

/**
 * The run state in the words of the person reading it: what it is doing, and whom it waits for. The plugin's own words
 * (`waitingApproval` twice in a row, say) are what `runs.list` carries.
 */
const stateLine = (state: string) => {
  switch (state) {
    case 'waitingApproval':
      return 'waiting for you'
    case 'heldForYou':
      return 'waiting for you to run it in its project'
    case 'held':
      return "waiting, its project's settings are checked again by itself"
    case 'paused':
      return 'paused by you'
    case 'waiting':
      return 'waiting on an event'
    case 'queued':
      return 'in line'
    default:
      // `running`, and any state added later: its own word beats one this block would have to guess.
      return state
  }
}

/**
 * What needs a person first, so a thread with a parked run and a working one reads as the parked one. A state this
 * block does not know sorts last: it is mentioned, without claiming to know what it needs.
 */
const priority = (state: string) => {
  const order = ['waitingApproval', 'heldForYou', 'paused', 'waiting', 'held', 'running', 'queued'].indexOf(state)
  return order === -1 ? 7 : order
}

type RunRow = Pick<RunSummary, 'runId' | 'threadId' | 'state' | 'updatedAt' | 'lastActivityAt' | 'place' | 'held'>

/** A run held back for its project's settings is neither queued nor at work, whatever its journal state says. */
const shownState = (run: RunRow): string => (run.held === undefined ? run.state : run.held.needsYou ? 'heldForYou' : 'held')

/**
 * One row per thread: what it is doing now, and how to attach to it. A run that names no thread (an automation, a
 * schedule) gets its own row, and a thread with several runs shows the one that needs a person, with the rest counted.
 */
const runLines = (runs: ReadonlyArray<RunRow>, now: number) => {
  const bySubject = new Map<string, { readonly label: string; readonly hint: string; readonly runs: Array<RunRow> }>()
  for (const run of runs) {
    const short = (run.threadId ?? run.runId).slice(0, 8)
    const key = run.threadId ?? run.runId
    const known = bySubject.get(key)
    if (known === undefined) {
      bySubject.set(key, {
        label: run.threadId === null ? `run ${short}` : `thread ${short}`,
        hint: run.threadId === null ? `notre runs show ${short}` : `notre chat ${short} --follow`,
        runs: [run],
      })
    } else known.runs.push(run)
  }
  return [...bySubject.values()].map(entry => {
    const [first] = [...entry.runs].sort((left, right) => priority(shownState(left)) - priority(shownState(right)))
    const more = entry.runs.length > 1 ? ` (+${entry.runs.length - 1} more)` : ''
    const doing = first === undefined ? '' : first.place === undefined ? stateLine(shownState(first)) : SlotWords.row(first.place).toLowerCase()
    return `${entry.label} ${doing}${more} · ${TextKit.age({ now, at: first?.state === 'running' ? (first.lastActivityAt ?? first.updatedAt) : first?.updatedAt, style: 'detail' })} · ${entry.hint}`
  })
}

/**
 * The Activity rows, how many threads (or thread-less runs) are running and how many only wait in line for a slot: each is
 * left out at zero, so the bar's item reads "{count} waiting" instead of "0 running" (owner 2026-12-19: "18 at work"
 * counted threads parked on an event).
 */
const statusOf = (runs: ReadonlyArray<RunRow>, now: number) => {
  const subject = (run: RunRow) => run.threadId ?? run.runId
  const working = new Set(runs.filter(run => shownState(run) === 'running').map(subject))
  const inLine = new Set(runs.filter(run => run.place !== undefined && !working.has(subject(run))).map(subject))

  return {
    lines: runLines(runs, now),
    ...(working.size === 0 ? {} : { working: working.size }),
    ...(inLine.size === 0 ? {} : { inLine: inLine.size }),
  }
}

/**
 * What a check found about a place, in the words a person reads: `running` and `idle` are answers, and every other state
 * says why there is none, with the hint it carried — a place nothing answered is not an idle one.
 */
const probeWord = (probe: ElsewhereProbe) => {
  const hint = probe.hint ?? null
  switch (probe.state) {
    case 'running':
    case 'idle':
      return probe.state
    case 'refused':
      return hint === null ? 'refused to answer' : `refused: ${hint}`
    case 'unreachable':
      return hint === null ? 'unreachable' : `unreachable: ${hint}`
    case 'pending':
      return hint === null ? 'not checked yet' : `not checked yet: ${hint}`
    default:
      return hint === null ? probe.state : `${probe.state}: ${hint}`
  }
}

type ElsewhereRow = NonNullable<ElsewhereReport['runs']>[number]

/** One row per thread a check found running: its title (or its id), what it does, whose it is, and where the rest is. */
const liveRow = (row: ElsewhereRow) => `live “${row.title ?? row.threadId}” ${stateLine(row.state ?? 'unknown')} · ${row.owner} · notre threads remote list`

/**
 * How the live check ended, when the rows do not already say it: a `runs.elsewhere` that takes `probe` and answers from
 * its own data reports no scan at all, which is neither "nothing runs there" nor a failure. `null` once the rows are the
 * answer: one place reported running or a refusal, and "nobody reported work" would contradict a row.
 */
const probeOutcome = (report: ElsewhereReport) => {
  if (report.runs === null) return 'probe unavailable: no live scan (notre ops describe runs.elsewhere)'
  const states = Object.values(report.probes ?? {}).map(probe => probe.state)
  if (states.includes('running') || Array.isReadonlyArrayNonEmpty(report.runs)) return null
  if (states.some(state => state !== 'idle')) return null
  return 'no active runs reported elsewhere'
}

/**
 * One row per place that could hold work, each naming the command that lists the rest of it. A place this installation
 * names is not a claim that anything runs there — that is `runs`, which stays `null` until something is asked — so an
 * unprobed block closes by saying what it did not check and how to ask. When a check ran, a row says what that place
 * answered.
 */
const elsewhereLines = (report: ElsewhereReport, probed: boolean): ReadonlyArray<string> => {
  const probes = report.probes ?? {}
  const answerOf = (id: string) => {
    const probe = probes[id]
    return probe === undefined ? null : probeWord(probe)
  }
  const word = (id: string) => {
    const answer = answerOf(id)
    return answer === null ? '' : ` ${answer}`
  }
  /** The thread row's own state, unless a check answered for it: a fresh answer beats the cache's last one. */
  const threadWord = (id: string, state: string | null) => answerOf(id) ?? stateLine(state ?? 'unknown')
  const machines = report.machines ?? []
  const places = [
    ...(report.servers ?? []).map(server => `server ${server.name}${word(`server:${server.name}`)} · notre servers list`),
    ...machines.map(machine => `machine ${machine.peerId} (${machine.kind})${word(`machine:${machine.peerId}`)} · notre harness peers`),
    ...(report.workers ?? []).map(
      worker =>
        `worker ${worker.id} ${TextKit.plural({ count: worker.slots, one: 'slot' })}, ${worker.outstanding} outstanding${worker.draining ? ', draining' : ''} · notre fleet workers`,
    ),
    // A peer that did not answer is a reason and its fix, and never a second row for a machine already listed.
    ...report.unreachable
      .filter(peer => !machines.some(machine => machine.peerId === peer.name))
      .map(peer => `unreachable ${peer.name}: ${peer.reason} · notre harness peers`),
    ...(report.shared ?? []).map(
      row => `shared “${row.title ?? row.threadId}” ${threadWord(`shared:${row.owner}:${row.threadId}`, row.state)} · ${row.owner} · notre threads remote list`,
    ),
    ...(report.team ?? []).map(
      row => `team “${row.title ?? row.threadId}” ${threadWord(`team:${row.owner}:${row.threadId}`, row.state)} · ${row.owner} · notre team feed`,
    ),
    ...(report.runs ?? []).map(liveRow),
  ]
  // Nothing to list and nothing asked: one row names the check nobody ran instead of implying a quiet world.
  if (!probed && Array.isReadonlyArrayEmpty(places)) return ['not checked (notre servers list, notre harness peers)']
  const closing = probed ? probeOutcome(report) : 'not probed: cached places only · notre status --probe'
  return closing === null ? places : [...places, closing]
}

/** `runs.statusLines`: the occupied runs, through `runs.list`, one row per thread. */
const statusLinesImpl = contribute(runsStatusLines).impl({
  name: 'status-lines',
  run: () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runs = yield* kernel.invoke(runsList, { states: occupiedRunStates }).pipe(Effect.orElseSucceed(() => []))
      const now = yield* Clock.currentTimeMillis

      return statusOf(runs, now)
    }),
})

/**
 * `runs.elsewhereLines`: `runs.elsewhere` through the kernel, so whatever wraps it answers here too, and its rows. A
 * report nobody serves has no rows: a status block is never worth an error.
 */
const elsewhereLinesImpl = contribute(runsElsewhereLines).impl({
  name: 'status-lines',
  run: input =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const probed = input.probe === true
      const report = yield* kernel.invoke(runsElsewhere, probed ? { probe: true } : {}).pipe(Effect.orElseSucceed(() => null))

      return { lines: report === null ? [] : elsewhereLines(report, probed) }
    }),
})

/** `runs.watchLifecycle`: `runs.watch` through the kernel from now on, its `Lifecycle` events only. */
const watchLifecycleImpl = contribute(runsWatchLifecycle).impl({
  name: 'status-lines',
  run: () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const kernel = yield* Kernel

        return kernel.stream(runsWatch, { fromNow: true }).pipe(Stream.filter(watched => watched.event._tag === 'Lifecycle'))
      }),
    ),
})

export const statusLines = [statusLinesImpl, watchLifecycleImpl, elsewhereLinesImpl] as const

export const StatusLineText = { runLines, statusOf, elsewhereLines } as const
