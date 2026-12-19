// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Match, skillbenchLeaderboard, skillbenchMatches } from '../src/contracts.ts'
import { ArenaMessage, ArenaNoDeps, LoadArena, OpenMatch } from '../src/ui/arena.ts'

/**
 * The Skill arena: the open match as a versus card (each side's score and facts, the verdict, the score-delta and
 * win-rate gauges, each task's pair), the leaderboard, and the list of matches, any of which opens.
 */

const side = (player: string, score: number) => ({
  player,
  skill: player === 'none' ? null : 'release-notes',
  hash: player === 'none' ? null : 'a'.repeat(64),
  runs: 6,
  passed: score > 0.5 ? 5 : 2,
  score,
  costMicros: 12_400,
  inputTokens: 40_000,
  outputTokens: 3_000,
  millis: 92_000,
  loaded: player === 'none' ? 0 : 6,
})

const won: Match = {
  id: 'match-e1',
  at: 1,
  evalId: 'e1',
  dry: false,
  mode: 'installed',
  model: 'opencode-go/deepseek-v4.1-flash',
  judgeModel: 'scripted/default',
  a: side('release-notes@aaaaaaaa', 0.82),
  b: side('none', 0.41),
  triggers: { a: { recall: 1, specificity: 0.5, cases: 4 }, b: { recall: null, specificity: null, cases: 4 } },
  pairs: [
    { task: 'notes', attempt: 1, aScore: 0.9, bScore: 0.4, firstOrder: 'a', secondOrder: 'a', winner: 'a', reason: 'lists each change' },
    { task: 'notes', attempt: 2, aScore: 0.7, bScore: 0.5, firstOrder: 'a', secondOrder: 'b', winner: 'tie', reason: 'position' },
  ],
  scoreDelta: 0.41,
  scoreDeltaLow: 0.2,
  scoreDeltaHigh: 0.6,
  winRate: 0.75,
  winRateLow: 0.55,
  winRateHigh: 0.88,
  judgeCostMicros: 3_000,
  verdict: 'a',
  summary: 'release-notes@aaaaaaaa wins: score +0.41 [+0.20, +0.60] over 6 pairs.',
}
const unjudged: Match = {
  ...won,
  id: 'match-e0',
  evalId: 'e0',
  dry: true,
  judgeModel: null,
  winRate: null,
  winRateLow: null,
  winRateHigh: null,
  verdict: 'unclear',
  pairs: [],
}

const rows: typeof skillbenchMatches.output.Type = [won, unjudged].map(match => ({
  id: match.id,
  at: match.at,
  a: match.a.player,
  b: match.b.player,
  verdict: match.verdict,
  scoreDelta: match.scoreDelta,
  winRate: match.winRate,
  runs: 12,
  dry: match.dry,
}))
const standings: typeof skillbenchLeaderboard.output.Type = [
  { player: 'release-notes@aaaaaaaa', skill: 'release-notes', rating: 1029.13, wins: 1, losses: 0, ties: 1, matches: 1 },
  { player: 'none', skill: null, rating: 970.87, wins: 0, losses: 1, ties: 1, matches: 1 },
]

describe('Skill arena on Effect UI', () => {
  it.effect('scene: the latest match reads as a versus card with its verdict, gauges and pairs, then the leaderboard', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .expect(Locator.attr('data-panel-count', '2'))
        .toExist()
        .expect(Locator.attr('data-arena-verdict', 'a'))
        .toHaveText('A wins')
        .expect(Locator.attr('data-arena-note', 'clear'))
        .toHaveText(/significant · the judge’s picks agree/)
        .expect(Locator.attr('data-arena-side', 'A'))
        .toHaveText(/release-notes@aaaaaaaa.*0\.82/)
        .expect(Locator.attr('data-arena-side', 'B'))
        .toHaveText(/no skill.*0\.41/)
        .expect(Locator.attr('data-arena-metric', 'passed'))
        .toHaveText(/5\/6.*2\/6/)
        .expect(Locator.attr('data-arena-metric', 'recall'))
        .toHaveText(/100 %.*—/)
        .expect(Locator.attr('data-arena-metric', 'specificity'))
        .toHaveText(/50 %/)
        .expect(Locator.attr('data-arena-gauge', 'delta'))
        .toHaveText(/\+0\.41 \[\+0\.20, \+0\.60\]/)
        .expect(Locator.attr('data-arena-gauge', 'win'))
        .toHaveText(/75 %/)
        .expect(Locator.attr('data-arena-pair', 'notes#1'))
        .toHaveText(/A wins.*lists each change/)
        .expect(Locator.attr('data-arena-pair', 'notes#2'))
        .toHaveText(/tie/)
        .expect(Locator.attr('data-arena-standing', 'release-notes@aaaaaaaa'))
        .toHaveText(/1029/)
    }),
  )

  it.effect('scene: opening another match shows it; one played without a judge says so instead of a win rate', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-open', 'match-e0'))
        .expectExact(OpenMatch.make({ id: 'match-e0' }))
        .resolve(OpenMatch, ArenaMessage.Opened({ match: unjudged }))
        .expect(Locator.attr('data-arena-verdict', 'unclear'))
        .toHaveText('Unclear')
        .expect(Locator.attr('data-arena-gauge', 'win'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-match', 'match-e0'))
        .toHaveText(/no pair was judged/)
    }),
  )

  it.effect('scene: with no match yet it names the commands that play one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: [], match: null, standings: [] }))
        .expect(Locator.attr('data-arena-empty'))
        .toHaveText(/No match yet\..*notre skill-bench estimate and notre skill-bench run/)
    }),
  )
})
