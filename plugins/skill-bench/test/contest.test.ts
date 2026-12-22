import { describe, expect, it } from 'vitest'
import { ContestRanking } from '../src/contest.ts'
import type { Match, PairVerdict } from '../src/contracts.ts'

/** A contest ranks by share of points and names a winner only when it beat every other player beyond chance. */

const side = (player: string, score: number): Match['a'] => ({
  player,
  skill: player,
  hash: null,
  runs: 2,
  passed: 2,
  score,
  costMicros: 0,
  inputTokens: 0,
  outputTokens: 0,
  millis: 0,
  loaded: 0,
})
const pair = (winner: PairVerdict['winner'], aScore = 0.5, bScore = 0.5): PairVerdict => ({
  task: 'notes',
  attempt: 1,
  aScore,
  bScore,
  firstOrder: winner,
  secondOrder: winner,
  winner,
  reason: '',
})
const duel = (a: string, b: string, verdict: Match['verdict'], pairs: ReadonlyArray<PairVerdict>, winRateLow = 0.6) => ({
  id: `${a}${b}`,
  a: side(a, a === 'x' ? 0.9 : 0.5),
  b: side(b, b === 'z' ? 0.6 : 0.5),
  verdict,
  scoreDelta: 0,
  winRate: 0.9,
  winRateLow,
  winRateHigh: 0.99,
  pairs,
})

describe('ContestRanking', () => {
  it('names the player that beat every other one beyond chance', () => {
    const duels = [
      duel('x', 'y', 'a', [pair('a'), pair('a')]),
      duel('x', 'z', 'a', [pair('a'), pair('tie')]),
      duel('y', 'z', 'unclear', [pair('tie'), pair('tie')]),
    ]
    const contest = ContestRanking.of({ id: 'c', duels })

    expect(contest.winner).toBe('x')
    expect(contest.ranking.map(each => [each.player, each.points, each.won, each.lost, each.open])).toEqual([
      ['x', 0.875, 2, 0, 0],
      ['z', 0.375, 0, 1, 1],
      ['y', 0.25, 0, 1, 1],
    ])
    expect(ContestRanking.headline(contest, duels)?.id).toBe('xz')
  })

  it('leads without winning while one duel is open, and says against whom', () => {
    const contest = ContestRanking.of({
      id: 'c',
      duels: [duel('x', 'y', 'a', [pair('a')]), duel('x', 'z', 'unclear', [pair('a')]), duel('y', 'z', 'unclear', [pair('tie')])],
    })

    expect(contest.winner).toBeNull()
    expect(contest.summary).toMatch(/x leads with 100 % of the points, still open or lost against z/)
  })

  it('counts a score lead the judge has not settled as open, so it never makes a winner', () => {
    const contest = ContestRanking.of({
      id: 'c',
      duels: [duel('x', 'y', 'a', [pair('a')]), duel('x', 'z', 'a', [pair('a')], 0.4), duel('y', 'z', 'unclear', [pair('tie')])],
    })

    expect(contest.winner).toBeNull()
    expect(contest.ranking[0]).toMatchObject({ player: 'x', won: 1, lost: 0, open: 1 })
  })

  it('calls equal players level, never the first one a leader', () => {
    const contest = ContestRanking.of({ id: 'c', duels: [duel('y', 'w', 'unclear', [pair('tie')])] })

    expect(contest.summary).toBe('No player beats every other one beyond chance: y, w are level on 50 % of the points.')
  })

  it('scores a pair nobody judged by its higher score', () => {
    const contest = ContestRanking.of({ id: 'c', duels: [duel('x', 'y', 'unclear', [pair(null, 0.2, 0.8)])] })

    expect(contest.ranking.map(each => [each.player, each.points])).toEqual([
      ['y', 1],
      ['x', 0],
    ])
  })
})
