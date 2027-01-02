import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { EvalTask, EvalTaskEntry, ScoreLine, SkippedFile } from './options.ts'

/** The task Schema, so a plugin that writes task files (skill-bench drafts) validates them the same way. */
export { EvalTask }
export { untrusted, untrustedRule } from './untrusted.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Price = Schema.Struct({ inputPerMillion: Count, outputPerMillion: Count }).annotate({
  description:
    'Micro-dollars per million input and output tokens: the API-equivalent rate of a subscription model `notre models list` does not price, so its runs can be estimated and gated.',
})

/** Skill folders as path → text, `SKILL.md` among them: a skill that need not be installed (a draft, an older version). */
const SkillFolder = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter(files => {
    const names = Object.keys(files)
    if (!names.includes('SKILL.md')) return 'a skill needs a SKILL.md'
    const bad = names.find(name => name.startsWith('/') || name.split('/').some(segment => segment === '..' || segment === ''))
    return bad === undefined ? true : `${bad} is not a path inside the skill folder`
  }),
)

/**
 * The skill a configuration runs with: `none` for a baseline, else a skill by name (installed, or these `files`), put in
 * the prompt (`inline`) or in the run's own skills folder (`installed`), where the agent must find it by its description.
 */
export const SkillUnderTest = Schema.Union([
  Schema.Literal('none').annotate({ description: 'No skill, whatever the task names: the baseline a skill is measured against.' }),
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/)).annotate({ description: 'The skill’s name (`notre skills list`).' }),
    files: Schema.optionalKey(
      SkillFolder.annotate({ description: 'The skill’s files, used instead of the installed skill of that name: a draft or another version.' }),
    ),
    mode: Schema.optionalKey(
      Schema.Literals(['inline', 'installed']).annotate({
        description:
          '`inline` (default): its instructions open the prompt. `installed`: its folder is put in the run’s home, so the agent loads it only if its description matches (`skills.get`).',
      }),
    ),
  }),
])
export type SkillUnderTest = typeof SkillUnderTest.Type

/** What a run left, kept when the plan asks (`keep`): the agent's final reply and the files it changed, capped. */
export const Submission = Schema.Struct({
  reply: Schema.String,
  /** Changed or added files with their text, and removed ones as `null`, against the task's starting files. */
  files: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  /** Some changed file was left out or cut at the cap. */
  truncated: Schema.Boolean,
})
export type Submission = typeof Submission.Type

/** One configuration a task runs under: the model it calls and the agent preset it runs with. */
export const EvalConfig = Schema.Struct({
  label: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,47}$/)).annotate({
    description: 'A short name for the configuration, shown in the table.',
  }),
  model: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The model every run of this configuration calls (`notre models list`).' })),
  preset: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: 'The agent preset every run of this configuration runs with (`notre presets list`).' }),
  ),
  agent: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'The agent each turn runs with (`notre agents list`): `codex`, `opencode` or `claude-code` run the official CLI on `account`, else on the first account of that CLI in `evals.accounts`, inside the run’s own folder. Omitted: the default agent.',
    }),
  ),
  template: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: 'A role template (`notre agents templates`): its brief opens each prompt, and its preset applies unless `preset` is set.',
    }),
  ),
  price: Schema.optionalKey(Price),
  account: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'A `claude`, `codex` or `opencode` account listed in `evals.accounts`: every run of this configuration is one agent turn on exactly that account, `model` being the CLI’s model. It spends subscription quota, not tokens: no price needed.',
    }),
  ),
  plugins: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description:
        'Plugins each run’s scratch home enables before the turn (`notre plugins enable <id>`), such as `codemode`. Refused with an account, whose turns run on this installation.',
    }),
  ),
  skill: Schema.optionalKey(
    SkillUnderTest.annotate({ description: 'The skill every run of this configuration runs with, instead of the task’s own `skill`.' }),
  ),
  settings: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        'Settings each run’s scratch home sets before the turn, by key (`notre config set <key> <value>`), such as `{ "codemode.toolMode": "codemode" }`. A setting the home refuses fails the run with the reason. With an account, only `agent-loop.reasoningEffort` applies.',
    }),
  ),
})
export type EvalConfig = typeof EvalConfig.Type

/** The model that grades `judge` scorers, the same for every configuration so scores compare, with a budget of its own. */
const EvalJudge = Schema.Struct({
  model: Schema.NonEmptyString.annotate({ description: 'The model every judge scorer calls (`notre models list`).' }),
  budgetMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description: 'The judge’s hard budget for the whole eval, in micro-dollars: a judge call that would pass it scores 0 instead of running.',
  }),
  price: Schema.optionalKey(Price),
  account: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'A `claude` or `codex` account listed in `evals.accounts`: each judge call is one agent turn on it, with no tools, `model` being the CLI’s model. No price needed, and it bills no tokens.',
    }),
  ),
})

/** What `evals.estimate` and `evals.run` take: the cross product of tasks and configurations, repeated. */
const Plan = {
  tasks: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'Task ids (`notre evals tasks`); omitted: every task.' })),
  configs: Schema.Array(EvalConfig)
    .check(Schema.isMinLength(1), Schema.isMaxLength(8))
    .annotate({ description: 'The configurations to compare; each task runs once under each.' }),
  repeats: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })).annotate({ description: 'Runs per task and configuration. Default 1.' }),
  ),
  dry: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Replay each task’s scripted transcript instead of a model: the turns use no tokens, but a judge named in the plan is still called and spends its own. Default false.',
    }),
  ),
  budgetMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description:
      'The hard budget of one run, in micro-dollars: a run estimated above it is refused, and each run’s scratch home holds a budget that stops it there. A run on a subscription account bills no tokens, so only `timeoutSeconds` stops it.',
  }),
  judge: Schema.optionalKey(EvalJudge.annotate({ description: 'The judge model and its budget; required when a task has a `judge` scorer.' })),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })).annotate({
      description: 'How long one turn may run before it is stopped and scored 0. Default 900.',
    }),
  ),
  parallel: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Play runs on different subscription accounts at the same time; runs on one account, and runs without one, still take turns. Finishes sooner, but runs then share the machine, so their wall times compare less well. Default false.',
    }),
  ),
  keep: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Keep each run’s final reply and changed files (capped) on its row, so two runs can be compared after their scratch homes are gone. Default false.',
    }),
  ),
}

const EvalRunEstimate = Schema.Struct({
  task: Schema.String,
  config: Schema.String,
  /** `null` when the model has no known price: the run cannot be gated, so it is refused unless dry. */
  estimateMicros: Schema.NullOr(Count),
})

const EvalEstimate = Schema.Struct({
  runs: Schema.Array(EvalRunEstimate),
  /** Every run's estimate plus the judge's. */
  totalMicros: Count,
  budgetMicros: Count,
  /** What the judge scorers are estimated to spend, inside `totalMicros`. */
  judgeMicros: Count,
  /** Why `evals.run` would refuse this plan; empty when it would start. */
  refusals: Schema.Array(Schema.String),
})

/** One run's row in the results table. */
export const EvalResult = Schema.Struct({
  evalId: Schema.String,
  at: Count,
  task: Schema.String,
  config: Schema.String,
  model: Schema.NullOr(Schema.String),
  preset: Schema.NullOr(Schema.String),
  /** The role template the run opened its prompt with, if any. */
  role: Schema.NullOr(Schema.String),
  /** Content hashes: two rows compare when their task hashes match; a different role or skill hash means it changed. */
  taskHash: Schema.String,
  roleHash: Schema.NullOr(Schema.String),
  skillHash: Schema.NullOr(Schema.String),
  /** The skill the run ran with and how (`inline`, `installed`); `null` with no skill. */
  skill: Schema.NullOr(Schema.String),
  skillMode: Schema.NullOr(Schema.Literals(['inline', 'installed'])),
  /** The skills the turn loaded with `skills.get`, in order, each once. */
  skillsLoaded: Schema.Array(Schema.String),
  /** The final reply and changed files, when the plan kept them. */
  submission: Schema.NullOr(Submission),
  /** What the CLI of the run's account, or of its judge's, still read from its own profile; `null` when nothing was left. */
  profileKept: Schema.NullOr(Schema.String),
  attempt: Count,
  dry: Schema.Boolean,
  /** The turn completed and its weighted score reached the threshold. */
  pass: Schema.Boolean,
  /** The scorers' mean weighted by their weights, 0 to 1. */
  score: Schema.Number,
  threshold: Schema.Number,
  /** Each scorer's verdict. */
  scores: Schema.Array(ScoreLine),
  /** What missed: the run state when it did not complete, and each scorer under 1 with its reason. */
  detail: Schema.String,
  costMicros: Count,
  /** `costMicros` is the runner's own estimate: the turn was stopped and its provider reported no usage. Shown with `~`. */
  costEstimated: Schema.Boolean,
  /** The model that graded its judge scorers, and what they spent (outside `costMicros`). */
  judgeModel: Schema.NullOr(Schema.String),
  judgeCostMicros: Count,
  inputTokens: Count,
  outputTokens: Count,
  /** The part of `inputTokens` the provider served from its prompt cache. */
  cachedTokens: Count,
  /** The part of `outputTokens` spent reasoning, when the provider reported it. */
  reasoningTokens: Count,
  /** Tool calls the model made in the turn (a `codemode.run` program's own calls are inside one). */
  toolCalls: Count,
  /** Threads other than the turn's own that spent tokens: the subagents its delegation or workflows started. */
  subagents: Count,
  millis: Count,
  budgetMicros: Count,
  /**
   * Why the runner stopped the turn: `budget` when its streamed output, priced at the configuration's API-equivalent
   * rate, would pass the run's budget (a CLI agent's turn is one call the budgets plugin cannot cut), `timeout` past
   * `timeoutSeconds`; `null` when the turn ended on its own.
   */
  stopped: Schema.NullOr(Schema.Literals(['budget', 'timeout'])),
})
export type EvalResult = typeof EvalResult.Type

/** One configuration's totals across the tasks of an eval: the line a comparison reads first. */
const EvalSummary = Schema.Struct({
  config: Schema.String,
  runs: Count,
  passed: Count,
  /** The mean score of its runs, 0 to 1. */
  score: Schema.Number,
  costMicros: Count,
  /** Some run's cost is the runner's estimate. */
  costEstimated: Schema.Boolean,
  judgeCostMicros: Count,
  inputTokens: Count,
  outputTokens: Count,
  toolCalls: Count,
  subagents: Count,
  millis: Count,
})

export class EvalRefused extends Schema.TaggedError<EvalRefused>()('EvalRefused', { message: Schema.String, hint: Schema.String }) {}

export class EvalFailure extends Schema.TaggedError<EvalFailure>()('EvalFailure', { message: Schema.String, hint: Schema.String }) {}

export const evalsTasks = defineOperation({
  id: 'evals.tasks',
  kind: 'query',
  description:
    'The eval tasks this install has — built in, `<home>/evals/*.eval.json`, then a trusted project’s `.notrecode/evals/*.eval.json` — each with its prompt, starting files, scorers, threshold, source file and content hash, and the files skipped with why. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ tasks: Schema.Array(EvalTaskEntry), skipped: Schema.Array(SkippedFile) }),
})

const TaskName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,47}$/)).annotate({
  description: 'The task id and file name: lower case, digits and dashes (`fix-failing-test`).',
})

export const evalsNew = defineOperation({
  id: 'evals.new',
  kind: 'mutation',
  asksAs: 'writes an evaluation file',
  description:
    'Writes a new eval task file `<name>.eval.json` to edit: a prompt, starting files, deterministic scorers, a judge rubric, a threshold and a script that runs it dry at once. In the open project’s `.notrecode/evals/` by default, else `<home>/evals/`. Refused when the file exists. Runs only when the person asked.',
  input: Schema.Struct({
    name: TaskName,
    where: Schema.optionalKey(
      Schema.Literals(['project', 'installation']).annotate({
        description: '`project` (`.notrecode/evals/`, versioned with the project) or `installation` (`<home>/evals/`). Default: the project when one is open.',
      }),
    ),
  }),
  output: Schema.Struct({ id: Schema.String, file: Schema.String }),
  error: Schema.Union([EvalRefused, EvalFailure]),
})

/** One eval × task × configuration of the stored history: the line two runs of the same task compare by. */
const EvalHistoryRow = Schema.Struct({
  evalId: Schema.String,
  at: Count,
  task: Schema.String,
  config: Schema.String,
  model: Schema.NullOr(Schema.String),
  role: Schema.NullOr(Schema.String),
  taskHash: Schema.String,
  roleHash: Schema.NullOr(Schema.String),
  skillHash: Schema.NullOr(Schema.String),
  dry: Schema.Boolean,
  runs: Count,
  passed: Count,
  score: Schema.Number,
  costMicros: Count,
  /** Some run's cost is the runner's estimate. */
  costEstimated: Schema.Boolean,
  millis: Count,
})

export const evalsHistory = defineOperation({
  id: 'evals.history',
  kind: 'query',
  description:
    'Every stored eval, newest first, one row per task and configuration: score, passes, cost, time, the model, and the task, role and skill content hashes, so runs of the same task compare and a changed role or skill shows. Read-only.',
  input: Schema.Struct({
    task: Schema.optionalKey(Schema.String.annotate({ description: 'One task id; omitted: every task.' })),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).annotate({ description: 'Rows at most. Default 50.' })),
  }),
  output: Schema.Array(EvalHistoryRow),
  error: EvalFailure,
})

export const evalsEstimate = defineOperation({
  id: 'evals.estimate',
  kind: 'query',
  description:
    'What an eval would cost before it starts: one estimate per run (task × configuration × repeat) from the model’s price and the task’s token guess, the judge’s estimate, the total, and why evals.run would refuse it. Spends nothing. Read-only.',
  input: Schema.Struct(Plan),
  output: EvalEstimate,
  error: EvalRefused,
})

export const evalsRun = defineOperation({
  id: 'evals.run',
  kind: 'mutation',
  asksAs: 'runs an evaluation',
  description:
    'Runs each task under each configuration, every run in its own scratch folder that is removed afterwards (a run on a subscription account is one agent turn in a thread that is deleted with it), grades what it left with the task’s weighted scorers (file, command and JSON Schema checks, a judge model on its own budget), and stores score, pass, cost, tokens and time per run. Refused when the estimated total exceeds `acceptTotalMicros` (show it first with evals.estimate) or one run’s estimate exceeds `budgetMicros`. Spends model tokens unless dry: runs only when the person asked.',
  input: Schema.Struct({
    ...Plan,
    acceptTotalMicros: Count.annotate({ description: 'The estimated total the person accepted (evals.estimate); a plan estimated above it is refused.' }),
    progressKey: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'A key evals.progress follows this run by while it plays: a caller’s own live reader.' }),
    ),
  }),
  output: Schema.Struct({ evalId: Schema.String, results: Schema.Array(EvalResult), summary: Schema.Array(EvalSummary) }),
  error: Schema.Union([EvalRefused, EvalFailure]),
})

export const evalsResults = defineOperation({
  id: 'evals.results',
  kind: 'query',
  description: 'The stored eval results, newest eval first: one row per run (score, pass, cost, tokens, time) and the totals per configuration. Read-only.',
  input: Schema.Struct({ evalId: Schema.optionalKey(Schema.String.annotate({ description: 'One eval; omitted: the newest.' })) }),
  output: Schema.Struct({ evalId: Schema.NullOr(Schema.String), results: Schema.Array(EvalResult), summary: Schema.Array(EvalSummary) }),
  error: EvalFailure,
})

export const evalsAsk = defineOperation({
  id: 'evals.ask',
  kind: 'mutation',
  description:
    'One judge turn on an eval judge (an API model, or a claude or codex subscription account listed in `evals.accounts`): a system prompt and one message in, the answer out. What a plugin judging eval results (skill-bench’s pairwise judge) calls. Spends tokens or subscription quota: runs only when the person starts it, never an agent, a trigger or a plan.',
  input: Schema.Struct({
    judge: EvalJudge.mapFields(fields => ({ model: fields.model, account: fields.account })),
    system: Schema.String,
    content: Schema.String,
    maxOutputTokens: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32_000 })).annotate({
        description: 'The most an API model may answer with, its thinking included. Default 2000. A subscription account has its own limit.',
      }),
    ),
  }),
  output: Schema.Struct({ text: Schema.String, costMicros: Count, cutShort: Schema.Boolean }),
  error: Schema.Union([EvalRefused, EvalFailure]),
})

/** Where an eval's turns can run: the subscription accounts listed in `evals.accounts`, and the priced API models. */
export const EvalRoutes = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(['claude', 'codex', 'opencode']),
      agent: Schema.String.annotate({ description: 'The agent a configuration on this account runs with.' }),
      judges: Schema.Boolean.annotate({ description: 'Whether it can carry the judge too (a claude or codex account).' }),
      models: Schema.Array(Schema.String).annotate({ description: 'Model ids its CLI takes, the maintained list; another id the CLI knows works too.' }),
    }),
  ),
  models: Schema.Array(
    Schema.Struct({ id: Schema.String, provider: Schema.String, available: Schema.Boolean, price: Schema.NullOr(Price) }).annotate({
      description:
        'An API model (`notre models list`): `available` when an API account of its provider is listed in `evals.accounts`; `price` null when unknown.',
    }),
  ),
})
export type EvalRoutes = typeof EvalRoutes.Type

export const evalsRoutes = defineOperation({
  id: 'evals.routes',
  kind: 'query',
  description:
    'Where an eval’s turns and judge can run: each subscription account listed in `evals.accounts` (id, CLI and the models it takes; never its credentials) and each API model with its price. What a form picking “subscription or API, then a model” reads. Spends nothing. Read-only.',
  input: Schema.Struct({}),
  output: EvalRoutes,
  error: EvalFailure,
})

/** One run of an eval as it plays: which task and configuration, and once graded, how it did. */
const EvalProgressRun = Schema.Struct({
  task: Schema.String,
  config: Schema.String,
  attempt: Count,
  pass: Schema.Boolean,
  score: Schema.Number,
})

/** An eval in play: how many runs it holds, those graded so far, and those running now (one, or one per lane in parallel). */
export const EvalProgress = Schema.Struct({
  total: Count,
  done: Schema.Array(EvalProgressRun),
  running: Schema.Array(Schema.Struct({ task: Schema.String, config: Schema.String, attempt: Count })),
})
export type EvalProgress = typeof EvalProgress.Type

export const evalsProgress = defineOperation({
  id: 'evals.progress',
  kind: 'stream',
  description:
    'Follows one eval run started with a `progressKey`: its progress at once, then again each time a run starts or is graded; `null` while no run under that key is playing. What a live reader of an eval draws from. Read-only.',
  input: Schema.Struct({ key: Schema.NonEmptyString }),
  output: Schema.NullOr(EvalProgress),
  error: EvalFailure,
})

export const operations = [evalsTasks, evalsNew, evalsEstimate, evalsRun, evalsResults, evalsHistory, evalsAsk, evalsRoutes, evalsProgress] as const
