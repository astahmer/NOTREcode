import type { BestOfEvidence, BestOfRank } from './contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Ranks attempts with the evidence each one left, most useful first, and says why each step decided what it did. A
 * ranking is evidence for a person: this module has no kernel, no Effect and no side effect, and it never picks a
 * winner to land. Deterministic for the same evidence: the attempt index breaks every tie.
 */

const isDone = (evidence: BestOfEvidence) => evidence.checks?.done === true
const isCompleted = (evidence: BestOfEvidence) => evidence.state === 'completed'
const changedLines = (evidence: BestOfEvidence) => (evidence.diffstat === null ? 0 : evidence.diffstat.added + evidence.diffstat.removed)
const changedFiles = (evidence: BestOfEvidence) => evidence.diffstat?.files.length ?? 0
const cost = (evidence: BestOfEvidence) => evidence.usage?.costMicros ?? 0

/** One clause per comparison that decided the order, so a reader sees the reason and not just the number. */
const describe = (evidence: BestOfEvidence): string => {
  const facts: Array<string> = []
  if (evidence.checks === null) facts.push('checks not run')
  else facts.push(evidence.checks.done ? 'checks passed' : `checks not passing (${evidence.checks.reason})`)
  facts.push(evidence.state === 'completed' ? 'run completed' : `run ${evidence.state}${evidence.reason === null ? '' : ` (${evidence.reason})`}`)
  if (evidence.diffstat === null) facts.push('no diffstat')
  else
    facts.push(
      `${changedFiles(evidence)} file${changedFiles(evidence) === 1 ? '' : 's'} +${evidence.diffstat.added}/-${evidence.diffstat.removed}${evidence.diffstat.truncated ? ' (patch cut)' : ''}`,
    )
  if (evidence.usage === null) facts.push('no usage recorded')
  else facts.push(`${evidence.usage.costMicros} micros over ${TextKit.plural({ count: evidence.usage.calls, one: 'call' })}`)
  return facts.join(', ')
}

/** Negative when `left` should rank before `right`. */
const compare = (left: BestOfEvidence, right: BestOfEvidence): number => {
  if (isDone(left) !== isDone(right)) return isDone(left) ? -1 : 1
  if (isCompleted(left) !== isCompleted(right)) return isCompleted(left) ? -1 : 1
  if (changedFiles(left) !== changedFiles(right)) return changedFiles(left) - changedFiles(right)
  if (changedLines(left) !== changedLines(right)) return changedLines(left) - changedLines(right)
  if (cost(left) !== cost(right)) return cost(left) - cost(right)
  return left.index - right.index
}

export const rank = (candidates: ReadonlyArray<BestOfEvidence>) => {
  const ranking: ReadonlyArray<BestOfRank> = [...candidates].toSorted(compare).map(evidence => ({ index: evidence.index, why: describe(evidence) }))
  const recommended: number | null = ranking[0]?.index ?? null
  return { ranking, recommended }
}

/** What the comparison as a whole means, in the words the person reading it needs. */
export const comparisonNote = (candidates: ReadonlyArray<BestOfEvidence>, recommended: number | null): string => {
  if (candidates.length === 0) return 'No attempt was recorded for this batch.'
  const finished = candidates.filter(isCompleted).length
  const passing = candidates.filter(isDone).length
  const head = `${finished} of ${TextKit.plural({ count: candidates.length, one: 'attempt' })} finished; ${passing} passed their checks.`
  const pick = recommended === null ? 'Nothing is ranked first.' : `Candidate ${recommended} ranks first on that evidence.`
  return `${head} ${pick} Nothing is merged: land the chosen attempt with landing.enqueue, or discard the rest with best-of.discard.`
}
