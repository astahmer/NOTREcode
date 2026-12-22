import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Skill arena's scenes (`plugins/skill-bench/src/ui/arena.ts`): stored matches, the latest one whole, and the
 * leaderboard, as `skillbench.matches`, `skillbench.match` and `skillbench.leaderboard` send them. The browser showcase
 * and the screenshot runner render these values through the real component.
 */

const side = (
  player: string,
  skill: string | null,
  score: number,
  passed: number,
  costMicros: number,
  loaded: number,
  inputTokens: number,
  millis: number,
  source?: string,
) => ({
  player,
  skill,
  hash: skill === null ? null : `${player.slice(-8)}${'0'.repeat(56)}`,
  ...(source === undefined ? {} : { source }),
  runs: 9,
  passed,
  score,
  costMicros,
  inputTokens,
  outputTokens: Math.round(inputTokens / 14),
  millis,
  loaded,
})

const pair = (task: string, attempt: number, aScore: number, bScore: number, winner: 'a' | 'b' | 'tie', reason: string) => ({
  task,
  attempt,
  aScore,
  bScore,
  firstOrder: winner === 'tie' ? 'a' : winner,
  secondOrder: winner === 'tie' ? 'b' : winner,
  winner,
  reason,
})

const latest = {
  id: 'match-mxk2d1-9q3f',
  at: 1_766_100_000_000,
  evalId: 'mxk2d1-9q3f',
  dry: false,
  mode: 'installed',
  model: 'opencode-go/deepseek-v4.1-flash',
  judgeModel: 'opencode-go/glm-5.1',
  a: side('release-notes@3be07c1a', 'release-notes', 0.81, 8, 41_200, 8, 312_000, 418_000, '/home/me/skills/release-notes'),
  b: side('release-notes@9f12aa40', 'release-notes', 0.64, 5, 38_900, 6, 291_500, 377_000, 'release-notes'),
  triggers: { a: { recall: 1, specificity: 1, cases: 4 }, b: { recall: 0.67, specificity: 1, cases: 4 } },
  pairs: [
    pair('notes-minor', 1, 0.9, 0.7, 'a', 'Lists each change under its own bullet; B folds two together.'),
    pair('notes-minor', 2, 0.85, 0.7, 'a', 'Names the breaking change first.'),
    pair('notes-minor', 3, 0.8, 0.75, 'tie', 'Tie: the judge flipped its pick when the order was swapped.'),
    pair('notes-breaking', 1, 0.75, 0.45, 'a', 'Gives the migration step B leaves out.'),
    pair('notes-breaking', 2, 0.7, 0.5, 'a', 'Keeps the summary to one line.'),
    pair('notes-breaking', 3, 0.6, 0.65, 'b', 'B links the issue; A does not.'),
  ],
  scoreDelta: 0.17,
  scoreDeltaLow: 0.06,
  scoreDeltaHigh: 0.27,
  winRate: 0.75,
  winRateLow: 0.36,
  winRateHigh: 0.94,
  judgeCostMicros: 9_800,
  verdict: 'a',
  summary: 'release-notes@3be07c1a wins: score +0.17 [+0.06, +0.27] over 6 pairs; A won 75 % of 6 judged pairs [36 %, 94 %].',
}

const lift = {
  ...latest,
  id: 'match-mxjz80-a1c4',
  at: 1_766_090_000_000,
  evalId: 'mxjz80-a1c4',
  judgeModel: null,
  a: side('release-notes@9f12aa40', 'release-notes', 0.66, 5, 37_100, 6, 288_000, 371_000),
  b: side('none', null, 0.38, 2, 29_300, 0, 236_000, 402_000),
  triggers: { a: { recall: 0.67, specificity: 1, cases: 4 }, b: { recall: null, specificity: null, cases: 4 } },
  pairs: [],
  scoreDelta: 0.28,
  scoreDeltaLow: 0.12,
  scoreDeltaHigh: 0.41,
  winRate: null,
  winRateLow: null,
  winRateHigh: null,
  judgeCostMicros: 0,
  summary: 'release-notes@9f12aa40 wins: score +0.28 [+0.12, +0.41] over 6 pairs.',
}

const row = (match: typeof latest | typeof lift) => ({
  id: match.id,
  at: match.at,
  a: match.a.player,
  b: match.b.player,
  verdict: match.verdict,
  scoreDelta: match.scoreDelta,
  scoreDeltaLow: match.scoreDeltaLow,
  scoreDeltaHigh: match.scoreDeltaHigh,
  winRate: match.winRate,
  judgeOpen: match.winRate !== null && (match.winRateLow ?? 0) <= 0.5 && (match.winRateHigh ?? 1) >= 0.5,
  runs: match.a.runs + match.b.runs,
  dry: match.dry,
  agents: [match.model],
})

const matches = { ok: true as const, output: [row(latest), row(lift)] }
const match = { ok: true as const, output: latest }
const leaderboard = {
  ok: true as const,
  output: [
    {
      player: 'release-notes@3be07c1a',
      skill: 'release-notes',
      version: 2,
      rating: 1063,
      wins: 4,
      losses: 1,
      ties: 1,
      matches: 1,
      recent: [{ match: latest.id, change: 63, result: 'open' as const }],
    },
    {
      player: 'release-notes@9f12aa40',
      skill: 'release-notes',
      version: 1,
      rating: 1014,
      wins: 7,
      losses: 4,
      ties: 1,
      matches: 2,
      recent: [
        { match: latest.id, change: -63, result: 'open' as const },
        { match: lift.id, change: 77, result: 'win' as const },
      ],
    },
    { player: 'none', skill: null, rating: 923, wins: 0, losses: 6, ties: 0, matches: 1, recent: [{ match: lift.id, change: -77, result: 'loss' as const }] },
  ],
}

/** What New match reads: two subscription accounts (one can judge) and the API models, priced, one without a key. */
const routes = {
  ok: true as const,
  output: {
    accounts: [
      { id: 'claude-main', kind: 'claude', agent: 'claude-code', judges: true, models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'] },
      { id: 'go-plan', kind: 'opencode', agent: 'opencode', judges: false, models: ['opencode-go/deepseek-v4.1-flash', 'opencode-go/glm-5.1'] },
    ],
    models: [
      { id: 'openrouter/deepseek-v4.1-flash', provider: 'openrouter', available: true, price: { inputPerMillion: 270_000, outputPerMillion: 1_100_000 } },
      { id: 'openrouter/glm-5.1', provider: 'openrouter', available: true, price: { inputPerMillion: 600_000, outputPerMillion: 2_200_000 } },
      { id: 'openai/gpt-6.3', provider: 'openai', available: false, price: { inputPerMillion: 1_250_000, outputPerMillion: 10_000_000 } },
    ],
  },
}
const estimate = {
  ok: true as const,
  output: {
    tasks: ['notes-minor', 'notes-breaking', 'notes-security'],
    runs: 18,
    duels: 1,
    comparisons: 18,
    evalMicros: 0,
    pairwiseMicros: 0,
    totalMicros: 0,
    refusals: [],
  },
}

const populated = [
  { operation: 'skillbench.matches', reply: matches },
  { operation: 'skillbench.match', reply: match },
  { operation: 'skillbench.leaderboard', reply: leaderboard },
  { operation: 'evals.routes', reply: routes },
  { operation: 'skillbench.estimate', reply: estimate },
]

/** Three skills for one job on the same tasks: the ranking, and its top duel open under it. */
const changelog = side('changelog@c41d77e2', 'changelog', 0.58, 5, 36_400, 7, 280_300, 352_000, 'changelog')
const contest = {
  id: 'mxl9a7-2b8d',
  ranking: [
    {
      player: latest.a.player,
      source: '/home/me/skills/release-notes',
      points: 0.96,
      score: 0.81,
      runs: 9,
      passed: 8,
      costMicros: 41_200,
      millis: 418_000,
      won: 2,
      lost: 0,
      open: 0,
    },
    {
      player: latest.b.player,
      source: 'release-notes',
      points: 0.29,
      score: 0.64,
      runs: 9,
      passed: 5,
      costMicros: 38_900,
      millis: 377_000,
      won: 0,
      lost: 1,
      open: 1,
    },
    {
      player: changelog.player,
      source: 'changelog',
      points: 0.25,
      score: 0.58,
      runs: 9,
      passed: 5,
      costMicros: 36_400,
      millis: 352_000,
      won: 0,
      lost: 1,
      open: 1,
    },
  ],
  duels: [
    { id: 'match-mxl9a7-2b8d-ab', a: latest.a.player, b: latest.b.player, verdict: 'a', scoreDelta: 0.17 },
    { id: 'match-mxl9a7-2b8d-ac', a: latest.a.player, b: changelog.player, verdict: 'a', scoreDelta: 0.23 },
    { id: 'match-mxl9a7-2b8d-bc', a: latest.b.player, b: changelog.player, verdict: 'unclear', scoreDelta: 0.06 },
  ],
  winner: latest.a.player,
  summary: `${latest.a.player} beats all 2 others beyond chance.`,
}
const topDuel = {
  ...latest,
  id: 'match-mxl9a7-2b8d-ab',
  evalId: 'mxl9a7-2b8d',
  pairs: latest.pairs.map(each => ({ ...each, firstOrder: 'a', secondOrder: 'a', winner: 'a', reason: 'Names the breaking change first.' })),
  winRate: 1,
  winRateLow: 0.61,
  winRateHigh: 1,
  summary: 'release-notes@3be07c1a wins: score +0.17 [+0.06, +0.27] over 6 pairs; A won 100 % of 6 judged pairs [61 %, 100 %].',
  contest,
}
const contestRows = contest.duels.map(duel => ({
  ...row(latest),
  id: duel.id,
  a: duel.a,
  b: duel.b,
  verdict: duel.verdict,
  scoreDelta: duel.scoreDelta,
  judgeOpen: duel.verdict === 'unclear',
  contest: { id: contest.id, players: 3 },
}))
const contested = [
  { operation: 'skillbench.matches', reply: { ok: true as const, output: [...contestRows, row(lift)] } },
  { operation: 'skillbench.match', reply: { ok: true as const, output: topDuel } },
  { operation: 'skillbench.leaderboard', reply: leaderboard },
  { operation: 'evals.routes', reply: routes },
  { operation: 'skillbench.estimate', reply: estimate },
]

export default defineScenes({
  plugin: 'skill-bench',
  scenes: [
    {
      id: 'skill-bench-empty',
      label: 'No match played yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'skillbench.matches', reply: { ok: true, output: [] } },
        { operation: 'skillbench.match', reply: { ok: true, output: null } },
        { operation: 'skillbench.leaderboard', reply: { ok: true, output: [] } },
      ],
    },
    { id: 'skill-bench-loading', label: 'Reading the matches', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'skill-bench-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'skillbench.matches',
          reply: { ok: false, error: 'SkillBenchFailure: the skill matches could not be read or written — check the SQLite file' },
        },
        { operation: 'skillbench.match', reply: match },
        { operation: 'skillbench.leaderboard', reply: leaderboard },
      ],
    },
    { id: 'skill-bench-populated', label: 'Two versions of a skill, judged blind', state: 'populated', viewport: 'desktop', fixtures: populated },
    { id: 'skill-bench-phone', label: 'The match on a phone', state: 'phone', viewport: 'phone', fixtures: populated },
    { id: 'skill-bench-contest', label: 'Three skills for one job, ranked', state: 'populated', viewport: 'desktop', fixtures: contested },
    { id: 'skill-bench-contest-phone', label: 'The contest on a phone', state: 'phone', viewport: 'phone', fixtures: contested },
  ],
})
