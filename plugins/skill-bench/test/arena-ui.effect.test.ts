// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { IslandEvents } from '@notrecode/web-plugin'
import { ContestRanking } from '../src/contest.ts'
import type { LiveMatch, Match, skillbenchLeaderboard, skillbenchMatches } from '../src/contracts.ts'
import type { EvalRoutes } from '@notrecode/evals/contracts'
import {
  ArenaMessage,
  ArenaNoDeps,
  DraftTasks,
  EstimateMatch,
  LoadArena,
  LoadBoard,
  OpenMatch,
  PlayMatch,
  ReadRoutes,
  RememberLineup,
} from '../src/ui/arena.ts'

/**
 * The Skill arena: the open match as a fight card (two corners, the verdict, the tale of the tape as mirrored bars, the
 * score-delta and win-rate gauges, each task's round), the leaderboard, and the list of matches, any of which opens.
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
const agentResult = {
  label: '',
  model: null,
  a: { runs: 6, passed: 5, score: 0.82 },
  b: { runs: 6, passed: 2, score: 0.41 },
  scoreDelta: 0.41,
  scoreDeltaLow: 0.2,
  scoreDeltaHigh: 0.6,
  winRate: 0.75,
  winRateLow: 0.55,
  winRateHigh: 0.88,
  verdict: 'a' as const,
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
  scoreDeltaLow: match.scoreDeltaLow,
  scoreDeltaHigh: match.scoreDeltaHigh,
  winRate: match.winRate,
  judgeOpen: false,
  runs: 12,
  dry: match.dry,
  agents: [match.model ?? 'default model'],
}))
const standings: typeof skillbenchLeaderboard.output.Type = [
  { player: 'release-notes@aaaaaaaa', skill: 'release-notes', rating: 1029.13, wins: 1, losses: 0, ties: 1, matches: 1 },
  { player: 'none', skill: null, rating: 970.87, wins: 0, losses: 1, ties: 1, matches: 1 },
]

const routes: EvalRoutes = {
  accounts: [
    { id: 'claude-main', kind: 'claude', agent: 'claude-code', judges: true, models: ['claude-sonnet-5-5', 'claude-opus-5-5'] },
    { id: 'go-plan', kind: 'opencode', agent: 'opencode', judges: false, models: ['opencode-go/deepseek-v4.1-flash'] },
  ],
  models: [
    { id: 'openrouter/flash', provider: 'openrouter', available: true, price: { inputPerMillion: 300_000, outputPerMillion: 2_500_000 } },
    { id: 'openai/unset', provider: 'openai', available: false, price: { inputPerMillion: 1, outputPerMillion: 1 } },
  ],
}
/** What the composer's picker reports for a pick on an arena row. */
const applied = (pick: { readonly agent?: string; readonly model: string; readonly account?: string }) =>
  IslandEvents.RunCommand({
    command: 'picker.applied',
    input: { agent: pick.agent ?? '', model: pick.model, effort: '', account: pick.account ?? '', accountName: pick.account ?? '' },
  })
const quote = { tasks: ['notes'], runs: 6, duels: 1, comparisons: 6, evalMicros: 0, pairwiseMicros: 0, totalMicros: 0, refusals: [] }

/** A match in play on the live board: A has two runs graded, B one, and B's second plays now. */
const playing: LiveMatch = {
  key: 'live-1',
  startedAt: 1,
  players: ['release-notes@aaaaaaaa', 'none'],
  agents: [''],
  phase: 'playing',
  runs: {
    total: 6,
    done: [
      { task: 'notes', player: 0, agent: '', attempt: 1, pass: true, score: 0.9 },
      { task: 'notes', player: 1, agent: '', attempt: 1, pass: false, score: 0.3 },
      { task: 'notes', player: 0, agent: '', attempt: 2, pass: true, score: 0.7 },
    ],
    running: [{ task: 'notes', player: 1, agent: '', attempt: 2 }],
  },
  pairs: { total: 0, done: [] },
  matchId: null,
  winner: null,
  summary: '',
}

describe('Skill arena on Effect UI', () => {
  it.effect('scene: the latest match reads as a fight card: corners, verdict, tale of the tape, gauges and rounds, then the leaderboard', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .expect(Locator.attr('data-panel-count', '2'))
        .toExist()
        .expect(Locator.attr('data-arena-verdict', 'a'))
        .toHaveText('release-notes wins')
        .expect(Locator.attr('data-arena-side', 'A'))
        .toHaveAttribute('data-ahead', 'true')
        .expect(Locator.attr('data-arena-counts', ''))
        .toHaveText(/6 runs a side · 2 judged pairs: A 1 · B 0 · tie 1/)
        .expect(Locator.attr('data-arena-note', 'clear'))
        .toHaveText(/Score: significant.*Judge: agrees/)
        .expect(Locator.attr('data-arena-side', 'A'))
        .toHaveText(/^RNrelease-notes.*0\.82$/)
        .expect(Locator.attr('data-arena-side', 'B'))
        .toHaveText(/^∅no skill.*0\.41$/)
        .expect(Locator.attr('data-arena-metric', 'passed'))
        .toHaveText(/5\/6.*Runs passed.*2\/6/)
        .expect(Locator.attr('data-arena-metric', 'score'))
        .toHaveText(/0\.82.*Score.*0\.41/)
        .expect(Locator.attr('data-arena-metric', 'loaded'))
        .toHaveText(/^(?!.*even)6\/6.*Skill loaded.*—/)
        .expect(Locator.attr('data-arena-metric', 'recall'))
        .toHaveText(/100 %.*—/)
        .expect(Locator.attr('data-arena-metric', 'specificity'))
        .toHaveText(/50 %/)
        .expect(Locator.attr('data-arena-gauge', 'delta'))
        .toHaveText(/\+0\.41 \[\+0\.20, \+0\.60\]/)
        .expect(Locator.attr('data-arena-gauge', 'win'))
        .toHaveText(/75 %/)
        .expect(Locator.attr('data-arena-pair', 'notes#1'))
        .toHaveText(/R1 notes #1.*0\.90.*Judge: A.*0\.40.*lists each change/)
        .expect(Locator.attr('data-arena-pair', 'notes#2'))
        .toHaveText(/Draw: judge flipped/)
        .expect(Locator.attr('data-arena-tally', ''))
        .toHaveText('release-notes 1 · no skill 0 · 1 tie, 1 when the order was swapped')
        .expect(Locator.attr('data-arena-dots', ''))
        .toHaveAttribute('aria-label', 'Judge picked A 1, B 0, tie 1')
        .expect(Locator.attr('data-dot'))
        .toHaveCount(2)
        .expect(Locator.attr('data-arena-row-state', 'settled'))
        .toHaveText('✓Settled')
        .expect(Locator.attr('data-arena-open', 'match-e1'))
        .toHaveText(/^✓Settledrelease-notes.*release-notes wins by 0\.41\+0\.41$/)
        .expect(Locator.attr('data-arena-standing', 'release-notes@aaaaaaaa'))
        .toHaveText(/1029±556$/)
        .expect(Locator.attr('data-arena-provisional', ''))
        .toHaveText(/fewer than 3 matches/)
        .expect(Locator.attr('data-arena-banner', 'victory'))
        .toHaveText('Settled')
        .expect(Locator.attr('data-arena-confidence', 'settled'))
        .toHaveText(/^Win locked2 judged pairs$/)
        .expect(Locator.attr('data-arena-rank', 'Placement 1/3'))
        .toHaveCount(2)
        .expect(Locator.attr('data-arena-badge', 'flawless'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-fold', 'math'))
        .toHaveText(/^Statistics.*Score difference.*Setup: skill installed/)
    }),
  )

  it.effect('scene: while the judge’s interval crosses 50 % the leader only leads, and rows equal on both sides read once', () =>
    Effect.gen(function* () {
      const open: Match = { ...won, triggers: { ...won.triggers, b: { recall: 1, specificity: 0.5, cases: 4 } }, winRateLow: 0.43, winRateHigh: 0.92 }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: open, standings }))
        .expect(Locator.attr('data-arena-verdict', 'a'))
        .toHaveText('release-notes leads')
        .expect(Locator.attr('data-arena-note', 'caution'))
        .toHaveText(/Judge: not settled yet/)
        .expect(Locator.attr('data-arena-belt', 'A'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-banner', 'leading'))
        .toHaveText('In progress')
        .expect(Locator.attr('data-arena-confidence', 'open'))
        .toHaveText('Lock the win2 / 16 judged pairs')
        .expect(Locator.attr('data-arena-rematch'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-metric', 'specificity'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-same', ''))
        .toHaveText(/^(?!.*wins).*trigger recall 100 %, trigger specificity 50 %.*cost \$0\.01/)
    }),
  )

  it.effect('scene: past placement a version climbs tiers by its rating on the ladder, and the card keeps to the two scores', () =>
    Effect.gen(function* () {
      const flawless: Match = { ...won, pairs: won.pairs.map(pair => ({ ...pair, winner: 'a' as const, firstOrder: 'a' as const, secondOrder: 'a' as const })) }
      const board: typeof skillbenchLeaderboard.output.Type = [
        {
          player: 'release-notes@aaaaaaaa',
          skill: 'release-notes',
          rating: 1120,
          wins: 4,
          losses: 0,
          ties: 1,
          matches: 5,
          recent: [
            { match: 'match-e1', change: 24.4, result: 'win' },
            { match: 'match-e0', change: 10, result: 'win' },
            { match: 'match-old', change: -3, result: 'open' },
          ],
        },
        {
          player: 'none',
          skill: null,
          rating: 930,
          wins: 0,
          losses: 4,
          ties: 1,
          matches: 5,
          recent: [
            { match: 'match-e1', change: -24.4, result: 'loss' },
            { match: 'match-e0', change: -10, result: 'loss' },
          ],
        },
      ]
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: flawless, standings: board }))
        .expect(Locator.attr('data-arena-side', 'A'))
        .toHaveText(/^RNrelease-notesGold · 1120 Elo0\.82$/)
        .expect(Locator.attr('data-arena-standing', 'release-notes@aaaaaaaa'))
        .toHaveText(/Gold · .*1120±508$/)
        .expect(Locator.attr('data-arena-standing', 'none'))
        .toHaveText(/^2Bno skillBronze · 5 matches · pairs 0–4–1LL930±508$/)
        .expect(Locator.attr('data-arena-badge', 'streak'))
        .toHaveText('2 wins in a row')
        .expect(Locator.attr('data-arena-badge', 'flawless'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-form', 'release-notes@aaaaaaaa'))
        .toHaveText('WW–')
        .expect(Locator.attr('data-arena-form', 'none'))
        .toHaveAttribute('aria-label', 'Latest matches, newest first: loss, loss')
    }),
  )

  it.effect('scene: a lower-wins row within a tenth reads even, a wider gap names the winner', () =>
    Effect.gen(function* () {
      const close: Match = { ...won, b: { ...won.b, millis: 100_000, inputTokens: 60_000 } }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: close, standings }))
        .expect(Locator.attr('data-arena-metric', 'time'))
        .toHaveText(/Time · even/)
        .expect(Locator.attr('data-arena-metric', 'tokens'))
        .toHaveText(/^(?!.*even).*Tokens, fewer wins/)
        .expect(Locator.attr('data-arena-even-note', ''))
        .toHaveText(/within 10 %/)
    }),
  )

  it.effect('scene: two versions of one skill go by their version numbers, with no hash beside a version, in the corners, the hero and the lists', () =>
    Effect.gen(function* () {
      const older = side('release-notes@bbbbbbbb', 0.5)
      const versions: Match = { ...won, b: older }
      const board: typeof skillbenchLeaderboard.output.Type = [
        { player: 'release-notes@aaaaaaaa', skill: 'release-notes', version: 2, rating: 1016, wins: 1, losses: 0, ties: 1, matches: 1 },
        { player: 'release-notes@bbbbbbbb', skill: 'release-notes', version: 1, rating: 984, wins: 0, losses: 1, ties: 1, matches: 1 },
      ]
      const list = [{ ...rows[0]!, b: older.player, judgeOpen: true }]
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: list, match: versions, standings: board }))
        .expect(Locator.attr('data-arena-side', 'A'))
        .toHaveText(/^v2release-notes v2.*0\.82$/)
        .expect(Locator.attr('data-arena-side', 'B'))
        .toHaveText(/^v1release-notes v1.*0\.50$/)
        .expect(Locator.attr('data-arena-verdict', 'a'))
        .toHaveText('v2 wins')
        .expect(Locator.attr('data-arena-standing', 'release-notes@bbbbbbbb'))
        .toHaveText(/^2\?release-notes v1Placement 1\/3 · 1 match/)
        .expect(Locator.attr('data-arena-row-state', 'open'))
        .toHaveText('●In progress')
        .expect(Locator.attr('data-arena-open', 'match-e1'))
        .toHaveText(/^●In progressrelease-notes v2vsrelease-notes v1v2 leads by 0\.41\+0\.41$/)
    }),
  )

  it.effect('scene: Rematch on an open match fills New match with the same sides and routes, sized toward settling', () =>
    Effect.gen(function* () {
      const open: Match = {
        ...won,
        a: { ...won.a, source: '/home/me/skills/release-notes' },
        winRateLow: 0.43,
        winRateHigh: 0.92,
        pairs: [...won.pairs, { ...won.pairs[0]!, task: 'other' }],
      }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: open, standings }))
        .expect(Locator.attr('data-arena-rematch', '5'))
        .toHaveText('Rematch · 10 pairs')
        .click(Locator.attr('data-arena-rematch', '5'))
        .expectExact(ReadRoutes.make())
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
        .expect(Locator.attr('data-arena-side-input', 'A'))
        .toHaveValue('/home/me/skills/release-notes')
        .expect(Locator.attr('data-arena-side-input', 'B'))
        .toHaveValue('none')
        .expect(Locator.attr('data-arena-repeats', '5'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-arena-worst', ''))
        .toHaveText(/^At most \$5\.00 a task \(2 sides × 5 repeats × \$0\.50\), plus up to \$1\.00 for the judge\. Estimate counts the tasks\.$/)
    }),
  )

  it.effect('scene: a match played on subscriptions says quota instead of a dollar cost, for the sides and the judge', () =>
    Effect.gen(function* () {
      const sub: Match = { ...won, account: 'claude-main', judgeAccount: 'codex-main', judgeModel: 'gpt-6.3-astra on codex-main', judgeCostMicros: 0 }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: sub, standings }))
        .expect(Locator.attr('data-arena-metric', 'cost'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-same', ''))
        .toHaveText(/cost subscription quota/)
        .expect(Locator.attr('data-arena-setup', ''))
        .toHaveText(/on claude-main \(subscription\).*Judge: gpt-6\.3-astra on codex-main \(subscription\)$/)
    }),
  )

  it.effect('scene: a match with the skill inlined leaves out Skill loaded, which every run has by construction', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: { ...won, mode: 'inline' }, standings }))
        .expect(Locator.attr('data-arena-metric', 'passed'))
        .toExist()
        .expect(Locator.attr('data-arena-metric', 'loaded'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a long scorecard shows the judge’s tally, and every round sits in one fold', () =>
    Effect.gen(function* () {
      const pair = won.pairs[0]!
      const long: Match = { ...won, pairs: [1, 2, 3, 4, 5].map(attempt => ({ ...pair, attempt })) }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: long, standings }))
        .expect(Locator.attr('data-arena-tally', ''))
        .toHaveText('release-notes 5 · no skill 0 · 0 ties')
        .expect(Locator.attr('data-arena-fold', 'rounds'))
        .toHaveText(/^Every round \(5\)R1.*R5/)
        .expect(Locator.attr('data-arena-pair', 'notes#5'))
        .toExist()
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
        .toHaveText('No contest')
        .expect(Locator.attr('data-arena-banner', 'practice'))
        .toHaveText('Dry run')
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
        .toHaveText(/No match yet\..*Press New match.*notre skill-bench run/)
    }),
  )
  it.effect('scene: New match plays on a subscription: accounts read, the agent and judge picked, quota accepted, the card opens', () =>
    Effect.gen(function* () {
      const plan = {
        a: { skill: 'release-notes' },
        b: 'none' as const,
        repeats: 3,
        mode: 'inline' as const,
        budgetMicros: 1_000_000,
        account: 'claude-main',
        model: 'claude-opus-5-5',
        judge: { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
      }
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .expectExact(ReadRoutes.make())
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
        .expect(Locator.attr('data-arena-seat', 'judge-1'))
        .toHaveAttribute('data-arena-seat-route', 'claude-sonnet-5-5 · claude-main')
        .expect(Locator.attr('data-arena-route', 'judge'))
        .toHaveText(/^(?!.*go-plan)/)
        .expect(Locator.attr('data-arena-same-family', ''))
        .toHaveText(/one model family/)
        .expect(Locator.attr('data-arena-estimate', ''))
        .toBeDisabled()
        .type(Locator.attr('data-arena-side-input', 'A'), 'release-notes')
      s.childEmit(
        ModelPicker,
        'skill-arena-agent-1:subscription:claude-main:claude-sonnet-5-5',
        applied({ agent: 'claude-code', model: 'claude-code/claude-opus-5-5', account: 'claude-main' }),
      )
        .click(Locator.attr('data-arena-estimate', ''))
        .expectExact(EstimateMatch.make({ plan }))
        .resolve(EstimateMatch, ArenaMessage.Estimated({ estimate: quote }))
        .expect(Locator.attr('data-arena-quote', 'ready'))
        .toHaveText(
          /^6 runs on 1 task · no dollars, subscription quota only.*Agent: claude-opus-5-5 on claude-main · judge: .* on claude-main.*I accept 6 agent runs and about 6 judge calls, all on claude-main quota/,
        )
        .expect(Locator.attr('data-arena-route', 'judge'))
        .toHaveText(/^(?!.*inlined)/)
        .expect(Locator.attr('data-arena-play', ''))
        .toBeDisabled()
        .click(Locator.attr('data-arena-accept', ''))
        .click(Locator.attr('data-arena-play', ''))
        .expectExact(
          RememberLineup.make({
            lineup: {
              agents: [{ via: 'subscription', account: 'claude-main', model: 'claude-opus-5-5' }],
              judged: true,
              judges: [{ via: 'subscription', account: 'claude-main', model: 'claude-sonnet-5-5' }],
            },
          }),
          PlayMatch.make({ plan: { ...plan, acceptTotalMicros: 0 } }),
        )
        .resolve(RememberLineup, Component.noop)
        .resolve(PlayMatch, ArenaMessage.Played({ match: { ...won, id: 'match-new', account: 'claude-main' } }))
        .expect(Locator.attr('data-arena-form'))
        .toBeAbsent()
        .expectExact(LoadArena.make())
        .resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: { ...won, id: 'match-new' }, standings }))
        .expect(Locator.attr('data-arena-match', 'match-new'))
        .toExist()
    }),
  )

  it.effect('scene: a skill with no eval task offers a draft on the judge’s route, then says where the files went', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .expectExact(ReadRoutes.make())
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
        .expect(Locator.attr('data-arena-draft', ''))
        .toBeAbsent()
        .type(Locator.attr('data-arena-side-input', 'A'), 'replicate-best')
        .click(Locator.attr('data-arena-estimate', ''))
        .expectExact(
          EstimateMatch.make({
            plan: {
              a: { skill: 'replicate-best' },
              b: 'none',
              repeats: 3,
              mode: 'inline',
              budgetMicros: 1_000_000,
              account: 'claude-main',
              model: 'claude-sonnet-5-5',
              judge: { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
            },
          }),
        )
        .resolve(EstimateMatch, ArenaMessage.FormFailed({ message: 'no eval task names the skill replicate-best' }))
        .click(Locator.attr('data-arena-draft', ''))
        .expectExact(
          DraftTasks.make({ draft: { source: { skill: 'replicate-best' }, model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 } }),
        )
        .expect(Locator.attr('data-arena-draft', ''))
        .toHaveText('Drafting tasks…')
        .resolve(
          DraftTasks,
          ArenaMessage.Drafted({
            skill: 'replicate-best',
            files: ['/home/me/evals/skill-replicate-best-a.eval.json', '/home/me/evals/skill-replicate-best-b.eval.json'],
          }),
        )
        .expect(Locator.attr('data-arena-drafted', ''))
        .toHaveText('Drafted 2 task files for replicate-best in /home/me/evals: read them, then estimate again.')
        .expect(Locator.attr('data-arena-draft', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: New match adds a second agent on another account and a judge from another family, and sends them as lists', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
        .expect(Locator.attr('data-arena-remove'))
        .toBeAbsent()
        .click(Locator.attr('data-arena-add', 'agent'))
        .expect(Locator.attr('data-arena-seat', 'agent-2'))
        .toHaveAttribute('data-arena-seat-route', 'opencode-go/deepseek-v4.1-flash · go-plan')
        .click(Locator.attr('data-arena-add', 'judge'))
        .expect(Locator.attr('data-arena-seat', 'judge-2'))
        .toHaveText(/API/)
        .expect(Locator.attr('data-arena-same-family', ''))
        .toBeAbsent()
        .type(Locator.attr('data-arena-side-input', 'A'), 'release-notes')
        .click(Locator.attr('data-arena-estimate', ''))
        .expectExact(
          EstimateMatch.make({
            plan: {
              a: { skill: 'release-notes' },
              b: 'none',
              repeats: 3,
              mode: 'inline',
              budgetMicros: 1_000_000,
              agents: [
                { model: 'claude-sonnet-5-5', account: 'claude-main' },
                { model: 'opencode-go/deepseek-v4.1-flash', account: 'go-plan' },
              ],
              judges: [
                { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
                { model: 'openrouter/flash', budgetMicros: 1_000_000 },
              ],
            },
          }),
        )
        .resolve(EstimateMatch, ArenaMessage.Estimated({ estimate: { ...quote, runs: 12, comparisons: 12, pairwiseMicros: 4_000, totalMicros: 4_000 } }))
        .expect(Locator.attr('data-arena-quote', 'ready'))
        .toHaveText(
          /Agents: claude-sonnet-5-5 on claude-main, opencode-go\/deepseek-v4.1-flash on go-plan · judges: claude-sonnet-5-5 on claude-main, openrouter\/flash \(API\).*I accept up to \$0\.0040, plus 6 agent runs and about 12 judge calls on claude-main, 6 agent runs on go-plan of subscription quota/,
        )
        .click(Locator.attr('data-arena-remove', 'agent-2'))
        .expect(Locator.attr('data-arena-seat', 'agent-2'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-remove', 'agent-1'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-quote'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a match on several agents shows a verdict for each, the council’s votes, and a leaderboard tab per agent', () =>
    Effect.gen(function* () {
      const several: Match = {
        ...won,
        id: 'match-many',
        model: null,
        judges: [{ model: 'claude-sonnet-5-5', account: 'claude-main' }, { model: 'gpt-6' }, { model: 'openrouter/flash' }],
        agents: [
          { ...agentResult, label: 'CLI default on claude-main', account: 'claude-main', verdict: 'a' },
          { ...agentResult, label: 'CLI default on go-plan', account: 'go-plan', scoreDelta: 0.02, verdict: 'unclear' },
        ],
        pairs: won.pairs.map(pair => ({
          ...pair,
          agent: 'CLI default on claude-main',
          votes: [
            { judge: 'claude-sonnet-5-5 on claude-main', firstOrder: 'a', secondOrder: 'a', pick: 'a', reason: '' },
            { judge: 'gpt-6', firstOrder: 'a', secondOrder: 'a', pick: 'a', reason: '' },
            { judge: 'openrouter/flash', firstOrder: 'tie', secondOrder: 'tie', pick: 'tie', reason: '' },
          ],
        })),
      }
      const manyRows = [{ ...rows[0]!, id: 'match-many', agents: ['CLI default on claude-main', 'CLI default on go-plan'] }]
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: manyRows, match: several, standings }))
        .expect(Locator.attr('data-arena-agent', 'CLI default on claude-main'))
        .toHaveText(/0\.82.*release-notes ahead.*0\.41/)
        .expect(Locator.attr('data-arena-agent', 'CLI default on go-plan'))
        .toHaveText(/Too close to call/)
        .expect(Locator.attr('data-arena-votes', 'notes#1'))
        .toHaveAttribute('data-tip', 'claude-sonnet-5-5 on claude-main: A · gpt-6: A · openrouter/flash: tie')
        .expect(Locator.attr('data-arena-setup', ''))
        .toHaveText(
          /Agents: CLI default on claude-main, CLI default on go-plan · Council: claude-sonnet-5-5 on claude-main, gpt-6, openrouter\/flash, by majority/,
        )
        .click(Locator.attr('data-arena-board-agent', 'CLI default on go-plan'))
        .expectExact(LoadBoard.make({ agent: 'CLI default on go-plan' }))
        .resolve(LoadBoard, ArenaMessage.BoardRead({ agent: 'CLI default on go-plan', standings: [] }))
        .expect(Locator.attr('data-arena-board-agent', 'CLI default on go-plan'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-arena-standing'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an API model picked in the composer’s picker runs the agent per token, and an edit after the estimate asks for a new one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
      s.childEmit(ModelPicker, 'skill-arena-agent-1:subscription:claude-main:claude-sonnet-5-5', applied({ model: 'openrouter/flash' }))
        .expect(Locator.attr('data-arena-seat', 'agent-1'))
        .toHaveText(/API/)
        .expect(Locator.attr('data-arena-route', 'agent'))
        .toHaveText(/priced per token/)
        .expect(Locator.attr('data-arena-same-family', ''))
        .toBeAbsent()
        .type(Locator.attr('data-arena-side-input', 'A'), '/home/me/skills/notes')
        .click(Locator.attr('data-arena-estimate', ''))
        .expectExact(
          EstimateMatch.make({
            plan: {
              a: { dir: '/home/me/skills/notes' },
              b: 'none',
              repeats: 3,
              mode: 'installed',
              budgetMicros: 500_000,
              model: 'openrouter/flash',
              judge: { model: 'claude-sonnet-5-5', account: 'claude-main', budgetMicros: 1_000_000 },
            },
          }),
        )
        .resolve(EstimateMatch, ArenaMessage.Estimated({ estimate: { ...quote, evalMicros: 90_000, totalMicros: 90_000 } }))
        .expect(Locator.attr('data-arena-quote', 'ready'))
        .toHaveText(/6 runs on 1 task · runs \$0\.09 · up to \$0\.09 in all/)
        .expect(Locator.attr('data-arena-play', ''))
        .toHaveText('Play, spend up to $0.09')
        .click(Locator.attr('data-arena-repeats', '1'))
        .expect(Locator.attr('data-arena-quote'))
        .toBeAbsent()
        .expect(Locator.attr('data-arena-estimate', ''))
        .toExist()
    }),
  )

  it.effect('scene: a picker pick the arena cannot run says why, and what else the picker asks is passed on', () =>
    Effect.gen(function* () {
      const asked = IslandEvents.RunCommand({ command: 'settings.open', input: { section: 'accounts' } })
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
      s.childEmit(
        ModelPicker,
        'skill-arena-judge-1:subscription:claude-main:claude-sonnet-5-5',
        applied({ agent: 'opencode', model: 'opencode/opencode-go/deepseek-v4.1-flash', account: 'go-plan' }),
      )
        .expect(Locator.attr('id', 'arena-form-error'))
        .toHaveText(/go-plan runs opencode, which cannot judge/)
        .expect(Locator.attr('data-arena-seat', 'judge-1'))
        .toHaveAttribute('data-arena-seat-route', 'claude-sonnet-5-5 · claude-main')
      s.childEmit(ModelPicker, 'skill-arena-judge-1:subscription:claude-main:claude-sonnet-5-5', asked).emitted(asked)
    }),
  )

  it.effect('scene: a match in play shows on the live board: runs land in their lane, the judge pulls the rope, then the bell', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      assert.deepStrictEqual([...s.subscriptions], ['live'], 'one feed follows the match in play')
      const judging: LiveMatch = {
        ...playing,
        phase: 'judging',
        runs: {
          total: 4,
          done: [...playing.runs.done, { task: 'notes', player: 1, agent: '', attempt: 2, pass: true, score: 0.5 }],
          running: [],
        },
        pairs: { total: 2, done: [{ a: 0, b: 1, task: 'notes', agent: '', attempt: 1, winner: 'a', aScore: 0.9, bScore: 0.3 }] },
      }
      const parallel: LiveMatch = {
        ...playing,
        agents: ['one', 'two'],
        runs: { ...playing.runs, running: ['one', 'two'].map(agent => ({ task: 'notes', player: 1, agent, attempt: 2 })) },
      }
      const done: LiveMatch = {
        ...judging,
        phase: 'done',
        pairs: {
          ...judging.pairs,
          done: [...judging.pairs.done, { a: 0, b: 1, task: 'notes', agent: '', attempt: 2, winner: 'tie', aScore: 0.7, bScore: 0.5 }],
        },
        matchId: 'match-e1',
        winner: 0,
        summary: 'release-notes@aaaaaaaa wins.',
      }
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .subscription('live', ArenaMessage.LiveSeen({ live: { ...done, key: 'live-0' } }))
        .expect(Locator.attr('data-arena-live'))
        .toBeAbsent()
        .subscription('live', ArenaMessage.LiveSeen({ live: playing }))
        .expect(Locator.attr('data-arena-live', 'playing'))
        .toExist()
        .expect(Locator.attr('data-arena-live-round', ''))
        .toHaveText('Run 4 of 6')
        .expect(Locator.attr('data-arena-live-side', 'A'))
        .toHaveText(/release-notes.*2\/2 passed.*0\.80/)
        .expect(Locator.attr('data-arena-live-side', 'B'))
        .toHaveText(/no skill.*0\/1 passed.*0\.30/)
        .expect(Locator.attr('data-arena-live-lane', 'A'))
        .toHaveAttribute('aria-label', 'release-notes: 2 of 3 runs graded, 2 passed')
        .expect(Locator.attr('data-live-run', 'running'))
        .toHaveCount(1)
        .expect(Locator.attr('data-live-run', 'wait'))
        .toHaveCount(2)
        .expect(Locator.attr('data-arena-rope'))
        .toBeAbsent()
        .subscription('live', ArenaMessage.LiveSeen({ live: parallel }))
        .expect(Locator.attr('data-arena-live-round', ''))
        .toHaveText('2 playing · 3 of 6 graded')
        .expect(Locator.attr('data-live-run', 'running'))
        .toHaveCount(2)
        .subscription('live', ArenaMessage.LiveSeen({ live: judging }))
        .expect(Locator.attr('data-arena-live-round', ''))
        .toHaveText('Pair 2 of 2')
        .expect(Locator.attr('data-arena-rope', '1.00'))
        .toExist()
        .expect(Locator.attr('data-arena-live-tally', ''))
        .toHaveText('A 1 · B 0 · 1 / 2 pairs')
        .subscription('live', ArenaMessage.LiveSeen({ live: done }))
        .expectExact(LoadArena.make())
        .resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .expect(Locator.attr('data-arena-live-bell', 'A'))
        .toHaveText('release-notes wins')
        .expect(Locator.attr('data-arena-rope', '0.75'))
        .toExist()
        .click(Locator.attr('data-arena-live-dismiss', ''))
        .expect(Locator.attr('data-arena-live'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a contest of three plays a row per skill, then opens as a ranking over its duels', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      const players = ['notes@aaaaaaaa', 'notes@bbbbbbbb', 'changelog@cccccccc']
      const live: LiveMatch = {
        ...playing,
        players,
        phase: 'judging',
        runs: {
          total: 3,
          done: players.map((_, player) => ({ task: 'notes', player, agent: '', attempt: 1, pass: true, score: 0.9 - player / 10 })),
          running: [],
        },
        pairs: {
          total: 3,
          done: [
            { a: 0, b: 1, task: 'notes', agent: '', attempt: 1, winner: 'a', aScore: 0.9, bScore: 0.8 },
            { a: 1, b: 2, task: 'notes', agent: '', attempt: 1, winner: 'tie', aScore: 0.8, bScore: 0.7 },
          ],
        },
      }
      const duel = (id: string, a: string, b: string, verdict: Match['verdict']): Match => ({
        ...won,
        id,
        a: { ...won.a, player: a, source: `/skills/${a}` },
        b: { ...won.a, player: b, source: `/skills/${b}` },
        verdict,
      })
      const duels = [
        duel('d-ab', 'notes@aaaaaaaa', 'notes@bbbbbbbb', 'a'),
        duel('d-ac', 'notes@aaaaaaaa', 'changelog@cccccccc', 'a'),
        duel('d-bc', 'notes@bbbbbbbb', 'changelog@cccccccc', 'unclear'),
      ]
      const contest = ContestRanking.of({ id: 'c1', duels })
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings: [] }))
        .expect(Locator.attr('data-arena-contest'))
        .toBeAbsent()
        .subscription('live', ArenaMessage.LiveSeen({ live }))
        .expect(Locator.attr('data-arena-live-lane'))
        .toHaveCount(3)
        .expect(Locator.attr('data-arena-live-side', 'A'))
        .toHaveText(/notes@aaaaaaaa.*1\/1 passed · 1 point.*0\.90/)
        .expect(Locator.attr('data-arena-live-side', 'C'))
        .toHaveText(/changelog.*0\.5 point/)
        .expect(Locator.attr('data-arena-live-tally', ''))
        .toHaveText('2 / 3 pairs')
        .subscription('live', ArenaMessage.LiveSeen({ live: { ...live, phase: 'done', winner: 2 } }))
        .expect(Locator.attr('data-arena-live-bell', 'C'))
        .toHaveText('changelog wins')
        .resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: { ...duels[0]!, contest }, standings: [] }))
        .expect(Locator.attr('data-arena-contest-winner', 'notes@aaaaaaaa'))
        .toHaveText('notes@aaaaaaaa wins')
        .expect(Locator.attr('data-arena-contest-rank', '1'))
        .toHaveText(/1\. notes@aaaaaaaa.*duels 2 won, 0 lost, 0 open/)
        .expect(Locator.attr('data-arena-duel', 'd-ab'))
        .toHaveAttribute('aria-current', 'true')
        .click(Locator.attr('data-arena-duel', 'd-bc'))
        .expectExact(OpenMatch.make({ id: 'd-bc' }))
        .resolve(OpenMatch, ArenaMessage.Opened({ match: { ...duels[2]!, contest } }))
        .expect(Locator.attr('data-arena-duel', 'd-bc'))
        .toHaveAttribute('aria-current', 'true')
    }),
  )

  it.effect('scene: New match adds skills up to six, takes one out, and an edit drops the estimate', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ArenaNoDeps, {})
      s.resolve(LoadArena, ArenaMessage.Loaded({ matches: rows, match: won, standings }))
        .click(Locator.attr('data-arena-new', ''))
        .resolve(ReadRoutes, ArenaMessage.RoutesRead({ routes, kept: null }))
        .type(Locator.attr('data-arena-side-input', 'A'), 'notes')
        .click(Locator.attr('data-arena-add-skill', ''))
        .expect(Locator.attr('data-arena-missing', ''))
        .toHaveText(/Name side C/)
        .type(Locator.attr('data-arena-side-input', 'C'), 'changelog')
        .expect(Locator.attr('data-arena-contest-note', ''))
        .toHaveText(/3 sides play the same tasks.*all 3 duels/)
        .click(Locator.attr('data-arena-estimate', ''))
        .resolve(EstimateMatch, ArenaMessage.Estimated({ estimate: { ...quote, runs: 9, duels: 3, comparisons: 18 } }))
        .expect(Locator.attr('data-arena-quote', 'ready'))
        .toHaveText(/9 runs on 1 task · 3 duels.*9 agent runs and about 18 judge calls/)
        .click(Locator.attr('data-arena-add-skill', ''))
        .expect(Locator.attr('data-arena-quote'))
        .toBeAbsent()
        .click(Locator.attr('data-arena-add-skill', ''))
        .click(Locator.attr('data-arena-add-skill', ''))
        .expect(Locator.attr('data-arena-add-skill', ''))
        .toBeAbsent()
        .click(Locator.attr('data-arena-remove-skill', 'F'))
        .expect(Locator.attr('data-arena-add-skill', ''))
        .toExist()
    }),
  )
})
