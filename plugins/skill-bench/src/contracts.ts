import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Micros = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const Price = Schema.Struct({ inputPerMillion: Count, outputPerMillion: Count }).annotate({
  description: 'Micro-dollars per million input and output tokens, for a model `notre models list` does not price.',
})

/** Where a skill comes from: installed by name, or a folder on this machine (a draft, another version). */
export const SkillSource = Schema.Union([
  Schema.Struct({
    skill: Schema.NonEmptyString.annotate({ description: 'An installed or project skill by name (`notre skills list`).' }),
  }),
  Schema.Struct({
    dir: Schema.NonEmptyString.check(Schema.isStartingWith('/')).annotate({
      description: 'An absolute path to a skill folder holding a SKILL.md: a draft or another version, installed or not.',
    }),
  }),
])
export type SkillSource = typeof SkillSource.Type

/** One side of a match: a skill, or `none` for the baseline with no skill. */
export const Side = Schema.Union([Schema.Literal('none').annotate({ description: 'No skill: the baseline a skill’s lift is measured against.' }), SkillSource])
export type Side = typeof Side.Type

// ---------------------------------------------------------------------------------------------------------------------
// Lint

export const LintFinding = Schema.Struct({
  /** A stable id per check (`description-length`, `missing-file`), so a finding can be looked up or silenced later. */
  check: Schema.String,
  severity: Schema.Literals(['error', 'warning', 'info']),
  message: Schema.String,
  /** What to change, in the author's words. */
  hint: Schema.String,
})
export type LintFinding = typeof LintFinding.Type

export const LintReport = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  /** The folder read, or the installed skill's path. */
  path: Schema.String,
  files: Schema.Array(Schema.String),
  /** SKILL.md's size, at about four characters a token: what loading it costs a turn. */
  tokens: Count,
  lines: Count,
  /** 100 less 25 per error, 8 per warning and 2 per note, never under 0. */
  score: Count,
  findings: Schema.Array(LintFinding),
})
export type LintReport = typeof LintReport.Type

export class SkillBenchRefused extends Schema.TaggedError<SkillBenchRefused>()('SkillBenchRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SkillBenchFailure extends Schema.TaggedError<SkillBenchFailure>()('SkillBenchFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const skillbenchLint = defineOperation({
  id: 'skillbench.lint',
  kind: 'query',
  description:
    'Static checks of one skill, at no cost: front matter, a description long enough to route and saying when to use it, SKILL.md size in tokens, files it names that do not exist and files it never names. Returns findings with hints and a score out of 100. Read-only.',
  // Flat, not the SkillSource union, so the CLI derives `--skill` and `--dir`; exactly one is required.
  input: Schema.Struct({
    skill: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'An installed or project skill by name (`notre skills list`).' })),
    dir: Schema.optionalKey(
      Schema.NonEmptyString.check(Schema.isStartingWith('/')).annotate({ description: 'An absolute path to a skill folder holding a SKILL.md.' }),
    ),
  }),
  output: LintReport,
  error: Schema.Union([SkillBenchRefused, SkillBenchFailure]),
})

// ---------------------------------------------------------------------------------------------------------------------
// Draft

export const skillbenchDraft = defineOperation({
  id: 'skillbench.draft',
  kind: 'mutation',
  description:
    'Drafts eval tasks for one skill with one model call (an API model, or a subscription account): tasks the skill should help with, each graded by a judge rubric, and trigger cases the skill should and should not be loaded for. Writes them as `skill-<name>-<id>.eval.json` task files for a person to read and edit before a paid run; never overwrites a file. Only the skill’s own files are sent, to that model or account. Spends one model call: runs only when the person starts it, never an agent, a trigger or a plan.',
  input: Schema.Struct({
    source: SkillSource,
    model: Schema.NonEmptyString.annotate({ description: 'The model that drafts (`notre models list`).' }),
    budgetMicros: Micros.annotate({ description: 'The draft call’s hard budget, in micro-dollars: refused when its estimate is above.' }),
    price: Schema.optionalKey(Price),
    account: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'A `claude` or `codex` account listed in `evals.accounts`: the draft is one agent turn on it, with no tools, `model` being its CLI’s model. No price needed, and the budget holds nothing.',
      }),
    ),
    tasks: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })).annotate({ description: 'Tasks to draft. Default 3.' })),
    triggers: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })).annotate({
        description: 'Trigger cases of each kind (should load, should not). Default 3.',
      }),
    ),
    where: Schema.optionalKey(
      Schema.Literals(['project', 'installation']).annotate({
        description:
          '`project` (`.notrecode/evals/`) or `installation` (`<home>/evals/`). Default: the project when one is open and trusted (evals loads no other project’s tasks).',
      }),
    ),
  }),
  output: Schema.Struct({
    skill: Schema.String,
    written: Schema.Array(Schema.Struct({ id: Schema.String, file: Schema.String, kind: Schema.Literals(['task', 'trigger', 'no-trigger']) })),
    skipped: Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })),
    costMicros: Count,
  }),
  error: Schema.Union([SkillBenchRefused, SkillBenchFailure]),
})

// ---------------------------------------------------------------------------------------------------------------------
// Match

const Judge = Schema.Struct({
  model: Schema.NonEmptyString.annotate({ description: 'The model that grades rubric scorers and compares the two sides (`notre models list`).' }),
  budgetMicros: Micros.annotate({
    description: 'The judge’s hard budget, in micro-dollars, held twice: once for rubric scorers, once for the pairwise comparisons.',
  }),
  price: Schema.optionalKey(Price),
  account: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'A `claude` or `codex` account listed in `evals.accounts`: each judge call is one agent turn on it, with no tools, `model` being its CLI’s model. No price needed.',
    }),
  ),
})

/** Where one agent of a match runs: a model, a preset or agent, and a subscription account, as the plan's own fields say. */
const AgentRoute = Schema.Struct({
  model: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: 'The model this agent runs on (`notre models list`, or its CLI’s model on an account).' }),
  ),
  preset: Schema.optionalKey(Schema.NonEmptyString),
  agent: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The agent it runs with; omitted: the default agent, or the account’s CLI.' })),
  price: Schema.optionalKey(Price),
  account: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'A `claude`, `codex` or `opencode` account listed in `evals.accounts`.' })),
})

const Plan = {
  a: Side.annotate({ description: 'The skill under test: `{ "skill": "<name>" }`, `{ "dir": "/abs/path" }`.' }),
  b: Schema.optionalKey(
    Side.annotate({ description: 'What it plays against: another skill, another version, or `"none"` (default): its lift over no skill.' }),
  ),
  more: Schema.optionalKey(
    Schema.Array(Side).check(Schema.isMinLength(1), Schema.isMaxLength(4)).annotate({
      description:
        'Up to four more players for a contest of three to six: every skill plays the same tasks once, then every two of them are judged against each other and ranked. Each player adds runs, and judging grows with the number of duels (3 players: 3, 4: 6, 6: 15). Players times agents is at most 8.',
    }),
  ),
  tasks: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: 'Eval task ids (`notre evals tasks`). Default: every task whose `skill` names a player.' }),
  ),
  mode: Schema.optionalKey(
    Schema.Literals(['inline', 'installed']).annotate({
      description:
        '`installed` (default on an API model): each run’s home holds the skill and the agent must load it by its description, so trigger cases count. `inline` (default, and the only mode, on an account): its instructions open the prompt, and trigger cases are left out.',
    }),
  ),
  model: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The model both sides run on (`notre models list`).' })),
  preset: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The agent preset both sides run with.' })),
  agent: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The agent both sides run with; omitted: the default agent.' })),
  price: Schema.optionalKey(Price),
  account: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'A `claude`, `codex` or `opencode` account listed in `evals.accounts`: each run is one agent turn on it, `model` being its CLI’s model. No price needed; the skill is inlined.',
    }),
  ),
  agents: Schema.optionalKey(
    Schema.Array(AgentRoute).check(Schema.isMinLength(1), Schema.isMaxLength(4)).annotate({
      description:
        'Several agents instead of `model`/`account`/`agent`/`preset`/`price`: each plays every side of every task, so the match says whether the skill helps on each agent and over all of them. Runs multiply by the count.',
    }),
  ),
  repeats: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })).annotate({ description: 'Runs per task and side. Default 3: one run says little.' }),
  ),
  budgetMicros: Micros.annotate({ description: 'The hard budget of one run, in micro-dollars.' }),
  judge: Schema.optionalKey(Judge.annotate({ description: 'Grades rubric scorers and compares each pair blind, in both orders. Without it: scores only.' })),
  judges: Schema.optionalKey(
    Schema.Array(Judge).check(Schema.isMinLength(1), Schema.isMaxLength(5)).annotate({
      description:
        'A judge council instead of `judge`: each judge compares each pair blind in both orders and the majority picks; the first also grades rubric scorers. Mix model families: a judge can favour writing like its own. An odd count breaks ties.',
    }),
  ),
  dry: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Replay each task’s script instead of a model: the players use no tokens, but the judge is still called and spends its own.',
    }),
  ),
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 }))),
  parallel: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Play agents on different subscription accounts at the same time; runs on one account still take turns. Every player plays on every agent, so no side gets a faster lane. Default false.',
    }),
  ),
}

export const MatchEstimate = Schema.Struct({
  tasks: Schema.Array(Schema.String),
  runs: Count,
  /** How many two-player duels are judged: 1, or every two players of a contest. */
  duels: Count,
  /** Judge calls each judge makes: two per pair of runs, in every duel. */
  comparisons: Count,
  /** The eval's own estimate (runs and rubric judging). */
  evalMicros: Count,
  /** Two judge calls per pair of runs, one in each order. */
  pairwiseMicros: Count,
  totalMicros: Count,
  /** Tasks left out because an inlined skill makes them pointless: they only ask whether the skill loads. */
  leftOut: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What a CLI still reads from its account’s profile, on every side alike. */
  profileKept: Schema.optionalKey(Schema.String),
  refusals: Schema.Array(Schema.String),
})

/** One side as the match ran it. */
const SideSummary = Schema.Struct({
  /** `skill@hash8`, a folder's name, or `none`: the player id the leaderboard ranks. */
  player: Schema.String,
  skill: Schema.NullOr(Schema.String),
  hash: Schema.NullOr(Schema.String),
  /** What the side was played from: an installed skill's name or a folder's absolute path. Absent for no skill, and on older matches. */
  source: Schema.optionalKey(Schema.String),
  runs: Count,
  passed: Count,
  /** Mean score over its runs, 0 to 1. */
  score: Schema.Number,
  costMicros: Count,
  inputTokens: Count,
  outputTokens: Count,
  millis: Count,
  /** Runs whose turn loaded this side's skill (installed mode): how often its description made the agent pick it. */
  loaded: Count,
})

/** A trigger case: a task with a `skill-loaded` scorer, scored per side. */
const TriggerSummary = Schema.Struct({
  /** Should-load cases where the skill loaded, over all should-load runs. */
  recall: Schema.NullOr(Schema.Number),
  /** Should-not cases where it stayed out, over all should-not runs. */
  specificity: Schema.NullOr(Schema.Number),
  cases: Count,
})

/** One council judge's pick of a pair: what it said in each order, mapped back to sides, and its pick (a tie when it flipped). */
const Vote = Schema.Struct({
  judge: Schema.String,
  firstOrder: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  secondOrder: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  pick: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  reason: Schema.String,
})

/** Where a judge ran, as a match keeps it to be played again: an API model, or a subscription account and its CLI's model. */
const JudgeSeat = Schema.Struct({ model: Schema.String, account: Schema.optionalKey(Schema.String) })

export const PairVerdict = Schema.Struct({
  /** The agent both runs ran on, as `agentLabel` names it. Absent on older matches: their one agent is the match's `model` and `account`. */
  agent: Schema.optionalKey(Schema.String),
  task: Schema.String,
  attempt: Count,
  aScore: Schema.Number,
  bScore: Schema.Number,
  /** The judge's pick with A shown first, and with B shown first, mapped back to sides; `null` when not judged. */
  firstOrder: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  secondOrder: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  /** Both orders agree, else a tie: a judge that flips with the order is preferring a position, not a side. With a council, the majority's pick. */
  winner: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
  reason: Schema.String,
  /** Each council judge's pick in both orders, when a council judged (`firstOrder` and `secondOrder` above are the first judge's). */
  votes: Schema.optionalKey(Schema.Array(Vote)),
})
export type PairVerdict = typeof PairVerdict.Type

/** `a` or `b` when the evidence excludes chance, `unclear` otherwise. */
const Verdict = Schema.Literals(['a', 'b', 'unclear'])

/** One agent's own result in a match of several: both sides on it alone, its score difference, win rate and verdict. */
const AgentResult = Schema.Struct({
  label: Schema.String,
  model: Schema.NullOr(Schema.String),
  account: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  a: Schema.Struct({ runs: Count, passed: Count, score: Schema.Number }),
  b: Schema.Struct({ runs: Count, passed: Count, score: Schema.Number }),
  scoreDelta: Schema.Number,
  scoreDeltaLow: Schema.Number,
  scoreDeltaHigh: Schema.Number,
  winRate: Schema.NullOr(Schema.Number),
  winRateLow: Schema.NullOr(Schema.Number),
  winRateHigh: Schema.NullOr(Schema.Number),
  verdict: Verdict,
})

/**
 * Three or more skills on the same tasks. Each player ran once and every two of them were judged, so a contest is its
 * duels, each an ordinary match, plus this ranking, which every one of them carries.
 */
const Contest = Schema.Struct({
  id: Schema.String,
  /** Best first: by share of points, then by mean score. */
  ranking: Schema.Array(
    Schema.Struct({
      player: Schema.String,
      /** What it was played from, as its side keeps it; absent for no skill. */
      source: Schema.optionalKey(Schema.String),
      /** Its share of the points over every pair of every duel it played (a win 1, a tie half): the judge's pick, else the higher score. */
      points: Schema.Number,
      score: Schema.Number,
      runs: Count,
      passed: Count,
      costMicros: Count,
      millis: Count,
      /** Its duels: won and lost beyond chance, or open, a lead the judge has not settled included. */
      won: Count,
      lost: Count,
      open: Count,
    }),
  ),
  duels: Schema.Array(Schema.Struct({ id: Schema.String, a: Schema.String, b: Schema.String, verdict: Verdict, scoreDelta: Schema.Number })),
  /** The player that beat every other one beyond chance; `null` while any of its duels is open. */
  winner: Schema.NullOr(Schema.String),
  summary: Schema.String,
})
export type Contest = typeof Contest.Type

export const Match = Schema.Struct({
  id: Schema.String,
  at: Count,
  evalId: Schema.String,
  dry: Schema.Boolean,
  mode: Schema.Literals(['inline', 'installed']),
  /** What a CLI still read from its account’s profile, on every side alike: the comparison holds, the setting is not bare. */
  profileKept: Schema.optionalKey(Schema.String),
  model: Schema.NullOr(Schema.String),
  /** The subscription account both sides ran on, when they did: their cost is quota, not dollars. */
  account: Schema.optionalKey(Schema.String),
  judgeModel: Schema.NullOr(Schema.String),
  /** The subscription account the judge ran on, when it did. */
  judgeAccount: Schema.optionalKey(Schema.String),
  /** Every judge that compared pairs, the first also grading rubric scorers: one, or a council. Absent on older matches. */
  judges: Schema.optionalKey(Schema.Array(JudgeSeat)),
  /** Each agent's own result when several played (the sides, pairs and verdict above pool them). Absent with one agent. */
  agents: Schema.optionalKey(Schema.Array(AgentResult)),
  a: SideSummary,
  b: SideSummary,
  triggers: Schema.Struct({ a: TriggerSummary, b: TriggerSummary }),
  pairs: Schema.Array(PairVerdict),
  /** Mean of A's score less B's over paired runs, with a 95 % bootstrap interval. */
  scoreDelta: Schema.Number,
  scoreDeltaLow: Schema.Number,
  scoreDeltaHigh: Schema.Number,
  /** A's share of judged pairs (a tie counts half), with a 95 % Wilson interval; `null` when nothing was judged. */
  winRate: Schema.NullOr(Schema.Number),
  winRateLow: Schema.NullOr(Schema.Number),
  winRateHigh: Schema.NullOr(Schema.Number),
  judgeCostMicros: Count,
  /** `a` or `b` when the evidence excludes chance, `unclear` otherwise: the one line a person reads first. */
  verdict: Verdict,
  /** Why, in a sentence. */
  summary: Schema.String,
  /** The contest this match is one duel of. Absent for a match of two. */
  contest: Schema.optionalKey(Contest),
})
export type Match = typeof Match.Type

export const skillbenchEstimate = defineOperation({
  id: 'skillbench.estimate',
  kind: 'query',
  description:
    'What a skill match would cost before it starts: the tasks it picks, its runs, the eval estimate, the pairwise judging and the total, and why skillbench.run would refuse it. Spends nothing. Read-only.',
  input: Schema.Struct(Plan),
  output: MatchEstimate,
  error: Schema.Union([SkillBenchRefused, SkillBenchFailure]),
})

export const skillbenchRun = defineOperation({
  id: 'skillbench.run',
  kind: 'mutation',
  description:
    'Plays a skill match: skill A against B (another skill, another version of it, or no skill) on the same tasks, each run isolated through evals.run; then a judge compares each pair blind, in both orders. Stores and returns the score delta with a confidence interval, the win rate, trigger recall, cost and a verdict. With `more`, three to six skills play the same tasks in one contest: every duel is stored as a match, and the duel of the top two is returned with the ranking. Refused above `acceptTotalMicros` (see skillbench.estimate). Spends model tokens unless dry: runs only when the person starts it, never an agent, a trigger or a plan.',
  input: Schema.Struct({ ...Plan, acceptTotalMicros: Count.annotate({ description: 'The estimated total the person accepted (skillbench.estimate).' }) }),
  output: Match,
  error: Schema.Union([SkillBenchRefused, SkillBenchFailure]),
})

const MatchRow = Schema.Struct({
  id: Schema.String,
  at: Count,
  a: Schema.String,
  b: Schema.String,
  verdict: Verdict,
  scoreDelta: Schema.Number,
  /** The score difference's 95 % bootstrap interval. */
  scoreDeltaLow: Schema.Number,
  scoreDeltaHigh: Schema.Number,
  winRate: Schema.NullOr(Schema.Number),
  /** True while the judge's win-rate interval still crosses 50 %: the leader leads, it has not won the judge yet. */
  judgeOpen: Schema.Boolean,
  runs: Count,
  dry: Schema.Boolean,
  /** The agents it was played on, as pairs name them. */
  agents: Schema.Array(Schema.String),
  /** The contest it is one duel of, and how many skills played it. */
  contest: Schema.optionalKey(Schema.Struct({ id: Schema.String, players: Count })),
})

export const skillbenchMatches = defineOperation({
  id: 'skillbench.matches',
  kind: 'query',
  description: 'Stored skill matches, newest first: the two players, the verdict, the score delta and the win rate. Read-only.',
  input: Schema.Struct({
    skill: Schema.optionalKey(Schema.String.annotate({ description: 'Only matches one side of which is this skill.' })),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Array(MatchRow),
  error: SkillBenchFailure,
})

export const skillbenchMatch = defineOperation({
  id: 'skillbench.match',
  kind: 'query',
  description: 'One stored skill match in full (default: the newest): both sides, every pair’s verdict, the intervals and the summary. Read-only.',
  input: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
  output: Schema.NullOr(Match),
  error: SkillBenchFailure,
})

const Standing = Schema.Struct({
  player: Schema.String,
  skill: Schema.NullOr(Schema.String),
  /** The version's number among its skill's versions, by first match played (1 the oldest); absent when the skill has one version. */
  version: Schema.optionalKey(Count),
  rating: Schema.Number,
  wins: Count,
  losses: Count,
  ties: Count,
  matches: Count,
  /**
   * The version's latest matches, newest first and at most ten: the rating each one moved it by, and the match's result
   * for it: a win or a loss only once settled (the score clears chance and the judge clears 50 %), else `open`.
   * Absent where a reader does not ask the store for history.
   */
  recent: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        match: Schema.String,
        change: Schema.Number,
        result: Schema.Literals(['win', 'loss', 'open']),
      }),
    ),
  ),
})

export const skillbenchLeaderboard = defineOperation({
  id: 'skillbench.leaderboard',
  kind: 'query',
  description:
    'Every skill version that played a judged match, ranked by Elo over its pairwise verdicts (start 1000, K 32, a tie half a win), with wins, losses and ties. A skill’s version is its name and content hash. Read-only.',
  input: Schema.Struct({
    includeDry: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Count dry matches too. Default false.' })),
    agent: Schema.optionalKey(
      Schema.String.annotate({ description: 'Rank only the pairs played on this agent (as skillbench.matches names it). Default: every agent, pooled.' }),
    ),
  }),
  output: Schema.Array(Standing),
  error: SkillBenchFailure,
})

/** A player by its place in `players`. */
const LivePlayer = Count.annotate({ description: 'The player, by its index in `players`.' })

/**
 * The match in play, or the last one played, as a live view draws it: every player's runs as they start and are graded,
 * then the judge's verdict on each pair, then the result. One per installation, whichever process plays it (the
 * server, or a `notre` command in a shell): a second match takes its place.
 */
export const LiveMatch = Schema.Struct({
  /** Which match this is: a new key is a new match. */
  key: Schema.String,
  startedAt: Count,
  /** Who plays, in plan order: A, B, then the rest of a contest. */
  players: Schema.Array(Schema.String),
  /** The agents that play, by their labels in a match. */
  agents: Schema.Array(Schema.String),
  /** `playing` while the runs go, `judging` while the judge compares pairs, then `done` or `failed`. */
  phase: Schema.Literals(['playing', 'judging', 'done', 'failed']),
  runs: Schema.Struct({
    total: Count,
    done: Schema.Array(
      Schema.Struct({ task: Schema.String, player: LivePlayer, agent: Schema.String, attempt: Count, pass: Schema.Boolean, score: Schema.Number }),
    ),
    /** The runs in play: one, or one per account when the match plays in parallel. */
    running: Schema.Array(Schema.Struct({ task: Schema.String, player: LivePlayer, agent: Schema.String, attempt: Count })),
  }),
  pairs: Schema.Struct({
    total: Count,
    done: Schema.Array(
      Schema.Struct({
        a: LivePlayer,
        b: LivePlayer,
        task: Schema.String,
        agent: Schema.String,
        attempt: Count,
        winner: Schema.NullOr(Schema.Literals(['a', 'b', 'tie'])),
        aScore: Schema.Number,
        bScore: Schema.Number,
      }),
    ),
  }),
  /** Once done: the stored match (a contest's top duel), who won beyond chance if anyone did, and the summary. Once failed: why, in `summary`. */
  matchId: Schema.NullOr(Schema.String),
  winner: Schema.NullOr(LivePlayer),
  summary: Schema.String,
})
export type LiveMatch = typeof LiveMatch.Type

export const skillbenchLive = defineOperation({
  id: 'skillbench.live',
  kind: 'stream',
  description:
    'Follows the skill match in play (or the last one played since the server started), whether the app or a `notre` command plays it: at once, then each time a run starts or is graded, a pair is judged, or the match ends; `null` before any match. What the arena’s live board draws. Read-only.',
  input: Schema.Struct({}),
  output: Schema.NullOr(LiveMatch),
  error: SkillBenchFailure,
})

export const operations = [
  skillbenchLint,
  skillbenchDraft,
  skillbenchEstimate,
  skillbenchRun,
  skillbenchMatches,
  skillbenchMatch,
  skillbenchLeaderboard,
  skillbenchLive,
] as const
