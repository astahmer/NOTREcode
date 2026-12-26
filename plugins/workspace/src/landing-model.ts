import { TextKit } from '@notrecode/runtime-contracts/text'
import type { LandingCounts, LandingState } from './contracts.ts'

const dayMs = 86_400_000

/**
 * What Land, the board and Auto say when no landing queue is loaded: the one step that turns it on. One sentence for the
 * three, since each of them lands through `landing.enqueue` and none of them can act without it.
 */
export const queueOff = 'The landing queue is off. Turn on integration-queue in Settings to land.'

/** What one workspace's repositories and its thread's runs say, before it is classified. */
export interface LandingFacts {
  /** Revisions above the base that are not the empty working copy; null when a repository could not be read. */
  readonly pending: number | null
  readonly conflicted: number
  /** Pending revisions with no description, or a placeholder one (`wip`). */
  readonly undescribed: number
  /** Revisions the base has that the workspace lacks; null when it could not be counted. */
  readonly behind: number | null
  /** When the newest pending revision was last rewritten, epoch ms. */
  readonly changedAt: number | null
  readonly missing: boolean
  /** A run of the thread is queued or running. */
  readonly working: boolean
  /** What the thread waits on the person for, if anything. */
  readonly waiting: 'question' | 'approval' | null
  /** The removal run taking this workspace apart, if one does: nothing lands in a folder that is being deleted. */
  readonly removing: string | null
}

/** What a row says when its revisions could not be read: unknown, never "nothing to land". */
const unread = 'Its revisions could not be read, so what it holds is unknown. Run `notre workspaces status` in the thread to see why'

/** One workspace's state and the one sentence that explains it (`''` when ready or clean). */
interface LandingVerdict {
  readonly state: LandingState
  readonly reason: string
}

const placeholders = new Set(['', 'wip'])

/** A description nobody would land: empty, or the `wip` a working copy carries (DSH's rule). */
const isPlaceholder = (description: string): boolean => placeholders.has(description.trim().toLowerCase())

const stateRank = { 'needs-you': 0, ready: 1, blocked: 2, stale: 3, clean: 4 } satisfies Record<LandingState, number>

/**
 * One answer to "what does landing this workspace need", which the row, the project's counts, its Land all and the
 * filters all read, so they cannot drift (DSH's `ThreadIntegrationModel.assess`). It classifies; it never authorizes:
 * `workspaces.integrate` still reports a conflict instead of forcing one. Precedence: a missing folder, nothing to land,
 * the person's answer, revisions nobody could read, a conflict, a working agent, a missing description, then stale or ready.
 */
const classify = (input: {
  readonly facts: LandingFacts
  readonly now: number
  /** 0 turns the stale rule off. */
  readonly staleAfterDays: number
  readonly base: string
}): LandingVerdict => {
  const facts = input.facts
  // A workspace on its way out lands nothing and waits on nobody: the run that deletes it says the rest.
  if (facts.removing !== null) return { state: 'blocked', reason: 'Being deleted' }
  if (facts.missing) return { state: 'blocked', reason: 'The workspace folder is gone' }
  if (facts.pending === 0) return { state: 'clean', reason: '' }
  if (facts.waiting === 'question') return { state: 'needs-you', reason: 'Waiting for your answer' }
  if (facts.waiting === 'approval') return { state: 'needs-you', reason: 'Waiting for your approval' }
  if (facts.pending === null) return { state: 'blocked', reason: unread }
  if (facts.conflicted > 0)
    return { state: 'blocked', reason: `${TextKit.plural({ count: facts.conflicted, one: 'conflicted revision' })} against ${input.base}` }
  if (facts.working) return { state: 'blocked', reason: 'The agent is still working' }
  if (facts.undescribed > 0)
    return {
      state: 'needs-you',
      reason: `${TextKit.plural({ count: facts.undescribed, one: 'revision' })} ${facts.undescribed === 1 ? 'needs' : 'need'} a description`,
    }
  const idleDays = facts.changedAt === null ? 0 : Math.floor((input.now - facts.changedAt) / dayMs)
  const behind = facts.behind ?? 0
  if (input.staleAfterDays > 0 && behind > 0 && facts.changedAt !== null && idleDays >= input.staleAfterDays)
    return { state: 'stale', reason: `No change in ${idleDays} days; ${input.base} moved ${behind} ahead` }
  return { state: 'ready', reason: '' }
}

const counts = (rows: ReadonlyArray<{ readonly state: LandingState }>): LandingCounts => ({
  needsYou: rows.filter(row => row.state === 'needs-you').length,
  ready: rows.filter(row => row.state === 'ready').length,
  blocked: rows.filter(row => row.state === 'blocked').length,
  stale: rows.filter(row => row.state === 'stale').length,
  clean: rows.filter(row => row.state === 'clean').length,
})

/** What needs the person first, then what can land, then what waits; newest change first inside a state. */
const order = <Row extends { readonly state: LandingState; readonly changedAt: number | null }>(rows: ReadonlyArray<Row>): ReadonlyArray<Row> =>
  rows.toSorted((left, right) => stateRank[left.state] - stateRank[right.state] || (right.changedAt ?? 0) - (left.changedAt ?? 0))

/** Projects that wait on the person first, then those with work to land, then by name (Graphite's inbox order). */
const orderProjects = <Project extends { readonly name: string; readonly counts: LandingCounts }>(projects: ReadonlyArray<Project>): ReadonlyArray<Project> =>
  projects.toSorted(
    (left, right) => right.counts.needsYou - left.counts.needsYou || right.counts.ready - left.counts.ready || left.name.localeCompare(right.name),
  )

export class LandingModel {
  static readonly isPlaceholder = isPlaceholder
  static readonly unread = unread
  static readonly classify = classify
  static readonly counts = counts
  static readonly order = order
  static readonly orderProjects = orderProjects
}
