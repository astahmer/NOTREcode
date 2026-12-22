import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { maintainedModelIds } from '@notrecode/ai-accounts/maintained-models'
import { modelsList } from '@notrecode/models/contracts'
import { Clock, Data, type Duration, Effect, Fiber, FileSystem, Option, Path, Random, Schema, Stream, SubscriptionRef } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  type EvalConfig,
  EvalFailure,
  type EvalProgress,
  EvalRefused,
  type EvalResult,
  type evalsAsk,
  type evalsEstimate,
  type evalsNew,
  type evalsRun,
  type SkillUnderTest,
  type Submission,
} from './contracts.ts'
import { judgeGuessMicros, makeJudge } from './judge.ts'
import { cliCall, modelCall } from './judge-call.ts'
import { type JudgeSeat, lanesOf, shareJudge } from './lanes.ts'
import type { EvalAccount, EvalsOptions, EvalTask } from './options.ts'
import { type Judge, makeScorers } from './scorers.ts'
import type { makeStore } from './store.ts'
import { loadTaskFiles, scaffoldOf } from './task-files.ts'
import { skillsLoadedOf } from './skills-loaded.ts'
import { builtinTasks } from './tasks.ts'
import { promptMicros, recordedCost, type TurnPrice, type TurnStop, watchTurn } from './turn-guard.ts'

type Plan = typeof evalsEstimate.input.Type

/** The agent that runs each CLI account kind's official CLI. */
const agentOfKind = { claude: 'claude-code', codex: 'codex', opencode: 'opencode' } as const

/** What picks a judge: its model, and the subscription account it runs on, if any. */
type JudgeRoute = { readonly model: string; readonly account?: string | undefined }

/** What a run reads of `notre -p`'s result line and `usage.report`: the settled state, its thread, and the thread's spend. */
const RunSummary = Schema.Struct({ type: Schema.Literal('result'), threadId: Schema.String, state: Schema.String, reason: Schema.NullOr(Schema.String) })
const UsageGroups = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({
      costMicros: Schema.Number,
      inputTokens: Schema.Number,
      outputTokens: Schema.Number,
      cachedTokens: Schema.Number,
      reasoningTokens: Schema.Number,
    }),
  ),
})
const decodeSummary = Schema.decodeUnknownOption(Schema.fromJsonString(RunSummary))

/** The turn's settled state: the `result` line `notre -p` prints last, which a stopped turn never reached. */
const summaryOf = (lines: ReadonlyArray<string>) => {
  for (const line of lines.toReversed()) {
    const summary = decodeSummary(line)
    if (Option.isSome(summary)) return summary
  }
  return Option.none<typeof RunSummary.Type>()
}

const ToolCallLine = Schema.Struct({ type: Schema.Literal('tool_call') })
const decodeToolCall = Schema.decodeUnknownOption(Schema.fromJsonString(ToolCallLine))
/** SKILL.md without its front matter: the instructions an inline run puts in the prompt. */
const bodyOf = (skillMd: string) => skillMd.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')

/** What a kept submission may hold: enough for a judge to compare two runs, never a whole repository. */
const submissionCap = 60_000

/** Folders a submission never reads: version control, installed dependencies, notrecode's own state. */
const ignoredPrefixes = ['.git/', '.jj/', 'node_modules/', '.notrecode/']

const decodeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(UsageGroups))
/** What a judge reads of `threads.export`: the agent's messages, whose last text is its final reply. */
const ThreadExport = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      author: Schema.Struct({ kind: Schema.String }),
      parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String) })),
    }),
  ),
})
const decodeExport = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadExport))

const judgesOf = (task: EvalTask) => task.scorers.filter(scorer => scorer.type === 'judge').length
const noJudge: Judge = () => Effect.succeed({ score: 0, reason: 'not judged: the eval has no judge model' })

/**
 * What a refused or crashed `notre` said: its JSON envelope's message, else its last line. A failed turn prints progress
 * lines before the envelope, so the envelope is the last line, not the whole stream.
 */
const Envelope = Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))
export const failureLine = (stderr: string) => {
  const last = stderr.trim().split('\n').at(-1) ?? ''
  return Option.match(Schema.decodeUnknownOption(Envelope)(last), { onNone: () => last, onSome: envelope => envelope.error.message })
}

/** Where each CLI reads its login inside a notrecode profile (the ai-accounts drivers' environment for that kind). */
const credentialPaths = {
  codex: 'auth.json',
  opencode: 'data/opencode/auth.json',
  claude: '.credentials.json',
} satisfies Record<Exclude<EvalAccount['kind'], 'api'>, string>

/**
 * What evals reads of `accounts.list`: a signed-in CLI account on this machine and the profile its CLI logs in from. Its
 * credential file sits where `credentialPaths` says, so an AI account runs evals with no `evals.accounts` entry of its own.
 */
const ListedAccounts = Schema.Array(
  Schema.Struct({
    account: Schema.Struct({ id: Schema.String, kind: Schema.String, host: Schema.String, profileDir: Schema.NullOr(Schema.String), enabled: Schema.Boolean }),
  }),
)
const decodeListed = Schema.decodeUnknownEffect(ListedAccounts)
const isCliKind = (kind: string): kind is keyof typeof credentialPaths => Object.hasOwn(credentialPaths, kind)

const sameBytes = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index])

class SetupRefused extends Data.TaggedError('SetupRefused')<{ readonly message: string }> {}

interface RunOutcome {
  readonly turn: { readonly stopped: TurnStop | null; readonly outputMicros: number; readonly stderr: string }
  readonly state: string | undefined
  /** Why the run ended the way it did (`notre -p`'s `reason`): a provider error, a cancellation. */
  readonly reason: string | null
  readonly missed: ReadonlyArray<string>
  readonly budgetMicros: number
  readonly costMicros: number
  readonly timeoutSeconds: number
}

/**
 * What missed in one run, and how far it ended over its budget: the budgets plugin reserves a call at the output earlier
 * calls wrote, not at the output ceiling, so the last call can land past the cap.
 */
const detailOf = (options: RunOutcome) => {
  const overshoot = options.costMicros - options.budgetMicros
  const missed = missedOf(options)
  if (overshoot <= 0) return missed
  return [missed, `ended ${overshoot} µ$ over the run's budget of ${options.budgetMicros} µ$`].filter(part => part !== '').join('; ')
}

/** Why the turn stopped or did not run, else its end state and each scorer under 1. */
const missedOf = (options: RunOutcome) => {
  if (options.turn.stopped === 'budget')
    return `the turn was stopped: its streamed output (${options.turn.outputMicros} µ$ at the configuration's price) would pass the run's budget of ${options.budgetMicros} µ$`
  if (options.turn.stopped === 'timeout') return `the turn was stopped: it timed out after ${options.timeoutSeconds} s`
  if (options.state === undefined) return `the turn did not run: ${failureLine(options.turn.stderr)}`
  if (options.state === 'completed') return options.missed.join('; ')
  const ended = options.reason === null ? `the turn ended ${options.state}` : `the turn ended ${options.state}: ${options.reason.slice(0, 300)}`
  return [ended, ...options.missed].join('; ')
}

/** Where one run's `notre` runs: its workspace, its home, and the scripted model's script on a dry run. */
interface Place {
  readonly cwd: string
  readonly home: string
  /** The run's own, empty `$HOME`. */
  readonly user: string
  readonly script: string | undefined
}

interface RunCell {
  readonly task: EvalTask
  readonly taskHash: string
  readonly config: EvalConfig
  readonly attempt: number
  /** The role template under test (the configuration's, else the task's) and its content hash. */
  readonly role: string | null
  readonly roleHash: string | null
  /** The role template's brief, which opens the prompt: the one channel every agent, a CLI included, reads. */
  readonly brief: string | null
  /** The skill under test: its files, its instructions (which follow the brief inline), their hash and how it is given. */
  readonly skill: ResolvedSkill | null
  /** The configuration's preset, else its template's. */
  readonly preset: string | undefined
  readonly estimateMicros: number | null
  /** The configuration's API-equivalent price, which prices the turn's streamed output against the run's budget. */
  readonly price: TurnPrice | null
}

/** A skill under test as one run gets it. */
interface ResolvedSkill {
  readonly name: string
  readonly instructions: string
  readonly files: Readonly<Record<string, string>>
  /** Of every file, so an edited reference file shows as a changed skill too. */
  readonly hash: string
  readonly mode: 'inline' | 'installed'
}

/** What evals reads of `runtime.info`: where the installation and the open project are, and whether it is trusted. */
const decodeWhere = Schema.decodeUnknownEffect(
  Schema.Struct({ home: Schema.String, project: Schema.NullOr(Schema.String), trust: Schema.NullOr(Schema.Struct({ status: Schema.String })) }),
)
const decodeSkill = Schema.decodeUnknownEffect(
  Schema.Struct({ instructions: Schema.String, contents: Schema.NullOr(Schema.Record(Schema.String, Schema.String)) }),
)
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** What a run reads of `agents.templates`: called by id, so evals needs no dependency on the agents plugin. */
const decodeTemplates = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, instructions: Schema.String, preset: Schema.NullOr(Schema.String) })),
)

/** Micro-dollars for a token guess at a price in micro-dollars per million tokens. */
const priced = (guess: EvalTask['tokenGuess'], price: { readonly inputPerMillion: number; readonly outputPerMillion: number }) =>
  Math.ceil((guess.input * price.inputPerMillion + guess.output * price.outputPerMillion) / 1_000_000)

/**
 * Plans, gates and runs evals. A run is one task under one configuration: a fresh scratch directory holds its home and
 * workspace, `notre` runs in it (a budget first, then one turn, then its usage), the files it left are compared with the
 * task's, and the directory is removed whatever happened.
 */
interface RunnerServices {
  readonly options: EvalsOptions
  readonly store: ReturnType<typeof makeStore>
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** The runs in play under a `progressKey`, for evals.progress; a key leaves when its run ends, however it ends. */
  readonly playing: SubscriptionRef.SubscriptionRef<ReadonlyMap<string, EvalProgress>>
}

export const makeRunner = (services: RunnerServices) => {
  const options = services.options
  const fs = services.fs
  const path = services.path
  const cli = options.cli ?? { command: 'notre', args: [] }

  const sha256 = (text: string) =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest
      return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text))
    }).pipe(Effect.provide(Digest.layerWebCrypto))

  /**
   * The accounts a configuration or judge can name: `evals.accounts`, then each enabled local claude, codex or opencode
   * account of AI accounts not named there, read from its own profile. Without the AI accounts plugin, the list alone.
   */
  const knownAccounts = Effect.gen(function* () {
    const listed: ReadonlyArray<EvalAccount> = options.accounts ?? []
    const kernel = yield* Kernel
    const views = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
      Effect.flatMap(decodeListed),
      Effect.orElseSucceed(() => []),
    )
    const fromAccounts = views.flatMap(({ account }): ReadonlyArray<EvalAccount> =>
      account.enabled && account.host === 'local' && account.profileDir !== null && isCliKind(account.kind) && !listed.some(each => each.id === account.id)
        ? [{ id: account.id, kind: account.kind, credentials: path.join(account.profileDir, credentialPaths[account.kind]) }]
        : [],
    )

    return [...listed, ...fromAccounts]
  })

  /** The installation's home and the open project (`runtime.info`); a project's task files load only once it is trusted. */
  const where = Effect.gen(function* () {
    const kernel = yield* Kernel
    const info = yield* kernel.invokeEncoded('runtime.info', {}).pipe(Effect.flatMap(decodeWhere), Effect.option)

    return Option.match(info, {
      onNone: () => ({ home: null, project: null, trusted: false }),
      onSome: read => ({ home: read.home, project: read.project, trusted: read.trust?.status === 'trusted' }),
    })
  })

  /** The task set: built in (or the `tasks` setting), then `<home>/evals`, then a trusted project's `.notrecode/evals`. */
  const loadTasks = Effect.gen(function* () {
    const at = yield* where
    const directories = [
      ...(at.home === null ? [] : [path.join(at.home, 'evals')]),
      ...(at.project === null || !at.trusted ? [] : [path.join(at.project, '.notrecode', 'evals')]),
    ]
    const loaded = yield* loadTaskFiles({ fs, path, directories, builtin: options.tasks ?? builtinTasks })
    const projectEvals = at.project === null ? null : path.join(at.project, '.notrecode', 'evals')
    // A task runs commands in its scorers, so a project's tasks wait for trust; say so rather than list nothing.
    if (projectEvals === null || at.trusted || !(yield* fs.exists(projectEvals).pipe(Effect.orElseSucceed(() => false)))) return loaded

    return {
      ...loaded,
      skipped: [...loaded.skipped, { file: projectEvals, reason: 'the project is not trusted, so its tasks do not load: `notre trust` loads them' }],
    }
  })

  const create = Effect.fn('evals new')(function* (input: typeof evalsNew.input.Type) {
    const at = yield* where
    const place = input.where ?? (at.project === null ? 'installation' : 'project')
    if (place === 'project' && at.project === null)
      return yield* new EvalRefused({
        message: 'no project is open, so there is no .notrecode/evals to write to',
        hint: 'Run it inside the project, or write it to the installation: `notre evals new <name> --where installation`.',
      })
    const root = place === 'project' ? at.project : at.home
    if (root === null)
      return yield* new EvalRefused({ message: 'this installation has no home directory', hint: 'Set NOTRECODE_HOME, or write it to the project.' })
    const directory = place === 'project' ? path.join(root, '.notrecode', 'evals') : path.join(root, 'evals')
    const file = path.join(directory, `${input.name}.eval.json`)
    if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
      return yield* new EvalRefused({ message: `${file} exists already`, hint: 'Edit that file, or pick another name.' })
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(file, scaffoldOf(input.name))),
      Effect.mapError(error => new EvalFailure({ message: `could not write ${file}: ${error.message}`, hint: 'Check the directory is writable, then retry.' })),
    )

    return { id: input.name, file }
  })

  const plan = Effect.fn('eval plan')(function* (input: Plan) {
    const kernel = yield* Kernel
    const accounts = yield* knownAccounts
    const entries = (yield* loadTasks).tasks
    const tasks = entries.map(entry => entry.task)
    const hashOf = (task: EvalTask) => entries.find(entry => entry.task === task)?.hash ?? ''
    const chosen = input.tasks === undefined ? tasks : input.tasks.map(id => tasks.find(task => task.id === id))
    const missing = (input.tasks ?? []).filter(id => !tasks.some(task => task.id === id))
    if (missing.length > 0)
      return yield* new EvalRefused({
        message: `no eval task is called ${missing.join(', ')}`,
        hint: `Use one of ${tasks.map(task => task.id).join(', ')} (\`notre evals tasks\`).`,
      })
    const dry = input.dry === true
    // A dry run still prices its judge: the judge is a real model call whatever the runs replay.
    const listed =
      (dry && input.judge === undefined) || Option.isNone(yield* Effect.option(kernel.operation(modelsList.id))) ? [] : yield* kernel.invoke(modelsList, {})
    const refusals: Array<string> = []
    const templates =
      input.configs.some(config => config.template !== undefined) || chosen.some(task => task?.role !== undefined)
        ? yield* kernel.invokeEncoded('agents.templates', {}).pipe(
            Effect.flatMap(decodeTemplates),
            Effect.orElseSucceed(() => []),
          )
        : []
    const roleOf = (config: EvalConfig, task: EvalTask) => templates.find(template => template.id === (config.template ?? task.role))
    // A role's hash covers its brief and its preset as it resolves, so an edited preset shows as a changed role.
    const roleHashes = new Map(
      yield* Effect.forEach(templates, template =>
        Effect.gen(function* () {
          const preset =
            template.preset === null ? null : yield* kernel.invokeEncoded('agentPresets.show', { id: template.preset }).pipe(Effect.orElseSucceed(() => null))

          return [template.id, yield* sha256(encodeJson({ id: template.id, instructions: template.instructions, preset }))] as const
        }),
      ),
    )
    // The configuration's skill wins over the task's; `none` is the baseline with no skill at all.
    const underTest = (config: EvalConfig, task: EvalTask): Exclude<SkillUnderTest, 'none'> | null => {
      if (config.skill === 'none') return null
      if (config.skill !== undefined) return config.skill
      return task.skill === undefined ? null : { name: task.skill }
    }
    const wanted = chosen.flatMap(task =>
      task === undefined ? [] : input.configs.flatMap(config => Option.toArray(Option.fromNullishOr(underTest(config, task)))),
    )
    const installedNames = [...new Set(wanted.flatMap(skill => (skill.files === undefined ? [skill.name] : [])))]
    const installedReads = yield* Effect.forEach(installedNames, name =>
      kernel.invokeEncoded('skills.get', { name, files: true }).pipe(
        Effect.flatMap(decodeSkill),
        Effect.map(read => [name, { instructions: read.instructions, files: read.contents ?? { 'SKILL.md': read.instructions } }] as const),
        Effect.option,
      ),
    )
    const installed = new Map(installedReads.flatMap(read => Option.toArray(read)))
    for (const name of installedNames)
      if (!installed.has(name)) refusals.push(`no skill is called ${name}: \`notre skills list\` lists them (the skills plugin must be on)`)
    // Sorted by path, so the same folder always hashes the same.
    const hashOfFiles = (files: Readonly<Record<string, string>>) =>
      sha256(
        encodeJson(
          Object.keys(files)
            .toSorted()
            .map(file => [file, files[file] ?? '']),
        ),
      )
    // Keyed by value: a task's skill is a fresh object per call, and two configurations may name the same one.
    const keyOf = (skill: Exclude<SkillUnderTest, 'none'>) => encodeJson(skill)
    const distinct = [...new Map(wanted.map(skill => [keyOf(skill), skill] as const)).values()]
    const resolvedPairs = yield* Effect.forEach(distinct, skill => {
      const source = skill.files === undefined ? installed.get(skill.name) : { instructions: bodyOf(skill.files['SKILL.md'] ?? ''), files: skill.files }
      if (source === undefined) return Effect.succeed([])
      return Effect.map(hashOfFiles(source.files), hash => [
        [keyOf(skill), { name: skill.name, ...source, hash, mode: skill.mode ?? 'inline' } satisfies ResolvedSkill] as const,
      ])
    })
    const resolved = new Map(resolvedPairs.flat())
    for (const config of input.configs) {
      const account = configAccountOf(config, accounts)
      if (typeof account === 'string') refusals.push(account)
    }
    for (const config of input.configs)
      if (!dry && agentOf(config, accounts) !== undefined && config.skill !== undefined && config.skill !== 'none' && config.skill.mode === 'installed')
        refusals.push(
          `configuration ${config.label} installs its skill for the ${agentOf(config, accounts)} agent, which reads its own skills folder rather than notrecode's: use mode inline, or the default agent`,
        )
    const cells = chosen.flatMap(task =>
      task === undefined
        ? []
        : input.configs.flatMap(config =>
            Array.from({ length: input.repeats ?? 1 }, (_, attempt): RunCell => {
              const role = roleOf(config, task)
              const wantedSkill = underTest(config, task)
              const skill = wantedSkill === null ? null : (resolved.get(keyOf(wantedSkill)) ?? null)
              const shape = {
                task,
                taskHash: hashOf(task),
                config,
                attempt,
                role: role?.id ?? null,
                roleHash: role === undefined ? null : (roleHashes.get(role.id) ?? null),
                brief: role?.instructions ?? null,
                skill,
                preset: config.preset ?? role?.preset ?? undefined,
                // A subscription run bills no tokens: priced at zero, its budget is never the limit.
                price:
                  config.account !== undefined
                    ? { inputPerMillion: 0, outputPerMillion: 0 }
                    : (config.price ?? listed.find(model => model.id === config.model)?.price ?? null),
              }
              if (dry) return { ...shape, estimateMicros: 0 }
              return { ...shape, estimateMicros: shape.price === null ? null : priced(task.tokenGuess, shape.price) }
            }),
          ),
    )
    const roles = new Set([...input.configs.flatMap(config => config.template ?? []), ...chosen.flatMap(task => task?.role ?? [])])
    for (const role of roles)
      if (!templates.some(template => template.id === role))
        refusals.push(`no role template is called ${role}: \`notre agents templates\` lists them (the agents plugin must be on)`)
    if (dry)
      for (const task of chosen)
        if (task !== undefined && task.script === undefined)
          refusals.push(`task ${task.id} has no script, so it cannot run dry: give it one or run it for real`)
    const judged = cells.reduce((sum, cell) => sum + judgesOf(cell.task), 0)
    const judgeAccount = judgeAccountOf(input.judge, accounts)
    if (typeof judgeAccount === 'string') refusals.push(judgeAccount)
    // A subscription judge bills no tokens: priced at zero, its budget is never the limit.
    const judgePrice =
      input.judge === undefined
        ? null
        : input.judge.account !== undefined
          ? { inputPerMillion: 0, outputPerMillion: 0 }
          : (input.judge.price ?? listed.find(model => model.id === input.judge?.model)?.price ?? null)
    const judgeMicros = judgePrice === null ? 0 : judged * judgeGuessMicros(judgePrice)
    if (judged > 0 && input.judge === undefined)
      refusals.push('a task has a judge scorer and the eval names no judge: pass `judge: { model, budgetMicros }` (the same model grades every configuration)')
    if (judged > 0 && input.judge !== undefined && judgePrice === null && !dry)
      refusals.push(`the judge ${input.judge.model} has no known price, so its budget cannot be held: give the judge a \`price\`, or pick a priced model`)
    if (input.judge !== undefined && judgeMicros > input.judge.budgetMicros)
      refusals.push(`the judge is estimated at ${judgeMicros} µ$, above its budget of ${input.judge.budgetMicros} µ$: raise judge.budgetMicros or drop tasks`)
    for (const config of input.configs) {
      if (dry) continue
      if (config.model === undefined && config.account === undefined)
        refusals.push(`configuration ${config.label} names no model: a real run needs one (or run it dry)`)
      else if (cells.some(cell => cell.config === config && cell.estimateMicros === null))
        refusals.push(
          `${config.model} has no known price, so its runs cannot be gated: give the configuration a \`price\`, or the model one with \`notre config set models.prices\`, or run it dry`,
        )
    }
    const over = cells.filter(cell => (cell.estimateMicros ?? 0) > input.budgetMicros)
    if (over.length > 0)
      refusals.push(`${over.length} run(s) are estimated above the per-run budget of ${input.budgetMicros} µ$: raise budgetMicros or drop them`)
    const totalMicros = cells.reduce((sum, cell) => sum + (cell.estimateMicros ?? 0), 0) + judgeMicros

    return { cells, refusals, totalMicros, judgeMicros, judgePrice, accounts }
  })

  /** The judge's subscription account, `null` for an API model, or why the named one cannot judge. */
  const judgeAccountOf = (judge: JudgeRoute | undefined, accounts: ReadonlyArray<EvalAccount>) => {
    if (judge?.account === undefined) return null
    const account = accounts.find(candidate => candidate.id === judge.account)
    if (account === undefined)
      return `no account of evals.accounts or AI accounts is called ${judge.account}: \`notre evals routes\` lists the ones a judge can use`
    if (account.kind !== 'claude' && account.kind !== 'codex')
      return `the judge account ${account.id} is a ${account.kind} account: a judge runs on a claude or codex one`
    return { id: account.id, kind: account.kind, credentials: account.credentials }
  }

  /** The configuration's subscription account, `null` without one, or why the named one cannot run it. */
  const configAccountOf = (config: EvalConfig, accounts: ReadonlyArray<EvalAccount>) => {
    if (config.account === undefined) return null
    const account = accounts.find(candidate => candidate.id === config.account)
    if (account === undefined)
      return `no account of evals.accounts or AI accounts is called ${config.account}: \`notre evals routes\` lists the ones a run can use`
    if (account.kind === 'api')
      return `configuration ${config.label} names the API account ${account.id}: an account runs a CLI on a subscription, so leave it out and name an API model`
    if (config.agent !== undefined && config.agent !== agentOfKind[account.kind])
      return `configuration ${config.label} runs the ${config.agent} agent on the ${account.kind} account ${account.id}, which only ${agentOfKind[account.kind]} signs in with`
    return account
  }

  /** The accounts a run signs in: only its configuration's own, so its CLI cannot lease another; else all of `evals.accounts`. */
  const signedInBy = (config: EvalConfig, accounts: ReadonlyArray<EvalAccount>): ReadonlyArray<EvalAccount> => {
    const own = configAccountOf(config, accounts)
    return own === null || typeof own === 'string' ? (options.accounts ?? []) : [own]
  }

  /** A login by its file, links followed: two account ids on one credential file are one login. */
  const loginOf = (credentials: string) => fs.realPath(credentials).pipe(Effect.orElseSucceed(() => credentials))

  /** The agent a configuration's turns run with: its own, else its account's CLI, else the default (undefined). */
  const agentOf = (config: EvalConfig, accounts: ReadonlyArray<EvalAccount>) => {
    if (config.agent !== undefined) return config.agent
    const account = configAccountOf(config, accounts)
    return account === null || typeof account === 'string' ? undefined : agentOfKind[account.kind]
  }

  /** How results name the judge: its model, and the account when it runs on a subscription. */
  const judgeLabel = (judge: JudgeRoute) => (judge.account === undefined ? judge.model : `${judge.model} on ${judge.account}`)

  /** One judge turn: the account's CLI on a subscription, else the model through models.invoke. */
  const judgeCallOf = (judge: JudgeRoute, kernel: KernelShape, accounts: ReadonlyArray<EvalAccount>) => {
    const account = judgeAccountOf(judge, accounts)
    return account === null || typeof account === 'string'
      ? modelCall(kernel, judge.model)
      : cliCall({ fs, path, spawner: services.spawner, scratchRoot: options.scratchRoot, account, model: judge.model })
  }

  /** One turn on a judge, for a plugin that judges eval results itself. */
  const ask = (input: typeof evalsAsk.input.Type) =>
    Effect.gen(function* () {
      const accounts = yield* knownAccounts
      const account = judgeAccountOf(input.judge, accounts)
      if (typeof account === 'string')
        return yield* new EvalRefused({ message: account, hint: 'Name a claude or codex account of evals.accounts or AI accounts, or none for an API model.' })
      return yield* judgeCallOf(
        input.judge,
        yield* Kernel,
        accounts,
      )({ system: input.system, content: input.content }).pipe(
        Effect.mapError(error => new EvalFailure({ message: error.message, hint: 'Check the judge account signs in with its CLI, or pick another judge.' })),
      )
    })

  const estimate = (input: Plan) =>
    Effect.map(plan(input), planned => ({
      runs: planned.cells.map(cell => ({ task: cell.task.id, config: cell.config.label, estimateMicros: cell.estimateMicros })),
      totalMicros: planned.totalMicros,
      budgetMicros: input.budgetMicros,
      judgeMicros: planned.judgeMicros,
      refusals: planned.refusals,
    }))

  /** `notre <args>` in one scratch home, alive until the caller's scope closes (a termination signal, then a kill). */
  const spawnNotre = (args: ReadonlyArray<string>, place: Place, forceKillAfter: Duration.Input) =>
    services.spawner.spawn(
      ChildProcess.make(cli.command, [...cli.args, ...args], {
        cwd: place.cwd,
        // The run's workspace is its project: an inherited one (the server's unit, an agent turn's shell) would have the
        // agent under test write into the person's own project, and leave the workspace its scorers read empty.
        // An empty HOME for the same reason: Codex and OpenCode load `~/.agents/skills`, so a baseline without a skill
        // would still see the ones the person installed.
        env: { HOME: place.user, NOTRECODE_HOME: place.home, NOTRECODE_PROJECT: place.cwd, NOTRECODE_SCRIPTED_MODEL: place.script, NO_COLOR: '1' },
        extendEnv: true,
        stdout: 'pipe',
        stderr: 'pipe',
        forceKillAfter,
      }),
    )

  const startFailure = (error: { readonly message: string }) =>
    new EvalFailure({
      message: `could not start ${cli.command}: ${error.message}`,
      hint: 'Install NOTREcode so `notre` is on PATH, or point the plugin at it: `notre config set evals.cli \'{"command":"/path/to/notre","args":[]}\'`.',
    })

  /** `notre <args>` on one scratch home, its two streams and exit code collected. */
  const notre = (args: ReadonlyArray<string>, place: Place) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawnNotre(args, place, '1 second')
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode }
      }),
    ).pipe(Effect.mapError(startFailure), Effect.withSpan('eval notre run', { attributes: { command: args[0] ?? '' } }))

  /**
   * One turn as `notre -p --output-format stream-json`, read line by line: past the run's budget (its streamed output at
   * the configuration's price, plus the prompt) or its time limit, the read stops and the scope closing stops the
   * process, which gets a few seconds to cancel its own CLI agent before it is killed.
   */
  const guardedTurn = (options: {
    readonly args: ReadonlyArray<string>
    readonly place: Place
    readonly prompt: string
    readonly price: TurnPrice | null
    readonly budgetMicros: number
    readonly timeoutSeconds: number
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawnNotre(options.args, options.place, '5 seconds')
        const stderr = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(handle.stderr)))
        const spentMicros = options.price === null ? 0 : promptMicros(options.prompt, options.price)
        const watched = yield* watchTurn({
          lines: handle.stdout.pipe(Stream.decodeText, Stream.splitLines),
          price: options.price,
          spentMicros,
          budgetMicros: options.budgetMicros,
          timeoutSeconds: options.timeoutSeconds,
        })
        const priced = { outputMicros: watched.outputMicros, estimateMicros: spentMicros + watched.outputMicros }
        if (watched.stopped !== null) return { lines: watched.lines, stderr: '', exitCode: 1, stopped: watched.stopped, ...priced }
        const exitCode = yield* handle.exitCode

        return { lines: watched.lines, stderr: yield* Fiber.join(stderr), exitCode, stopped: null, ...priced }
      }),
    ).pipe(Effect.mapError(startFailure), Effect.withSpan('eval turn run'))

  /**
   * Gives one run its own copy of an account: the CLI's credential file copied into a private profile, registered under
   * the same id. When the CLI rotated the copy during the run (a refreshed OAuth token), the copy is written back before
   * the profile is removed, so the original never keeps a token its provider already revoked. An API-key account is
   * registered by its secret reference alone.
   */
  const signIn = (account: EvalAccount, profile: string, place: Place) =>
    Effect.gen(function* () {
      if (account.kind === 'api')
        return yield* setup(
          ['accounts', 'add', '--id', account.id, '--kind', 'api', '--provider', account.provider, '--secret', account.secret, '--json'],
          place,
        )
      const copy = path.join(profile, credentialPaths[account.kind])
      const original = yield* fs.readFile(account.credentials)
      yield* fs.makeDirectory(path.dirname(copy), { recursive: true, mode: 0o700 })
      yield* fs.chmod(profile, 0o700)
      yield* fs.writeFile(copy, original, { mode: 0o600 })
      yield* Effect.addFinalizer(() =>
        fs.readFile(copy).pipe(
          Effect.flatMap(after => (sameBytes(after, original) ? Effect.void : fs.writeFile(account.credentials, after, { mode: 0o600 }))),
          Effect.ignore,
        ),
      )
      yield* setup(['accounts', 'add', '--id', account.id, '--kind', account.kind, '--profile-dir', profile, '--json'], place)
      // One turn per run: a warm session would hold its CLI for ten minutes after the run's home is gone.
      if (account.kind === 'claude') yield* setup(['config', 'set', 'agent-runtimes.claudeSessions', 'false', '--json'], place)
    })

  /** One setup command of a run: a refusal stops the run with the command's own message rather than scoring a turn. */
  const setup = (args: ReadonlyArray<string>, place: Place) =>
    Effect.flatMap(notre(args, place), result =>
      result.exitCode === 0
        ? Effect.void
        : Effect.fail(new SetupRefused({ message: `notre ${args.slice(0, 3).join(' ')} failed: ${failureLine(result.stderr)}` })),
    )

  const scorers = makeScorers({ fs, path, spawner: services.spawner })

  /** The agent's final reply on a run's thread: the text of its last message that has any. */
  const replyOf = (threadId: string, place: Place) =>
    notre(['ops', 'run', 'threads.export', '--input', JSON.stringify({ threadId }), '--json'], place).pipe(
      Effect.flatMap(read => decodeExport(read.stdout)),
      Effect.map(
        exported =>
          exported.messages
            .filter(message => message.author.kind === 'agent')
            .map(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])).join('\n'))
            .findLast(text => text !== '') ?? '',
      ),
      Effect.orElseSucceed(() => ''),
    )

  /**
   * What a run left, against the task's starting files: each changed or added file with its text, each removed one as
   * `null`, until the cap; a file past it is cut or left out and the submission says so.
   */
  const submissionOf = (workspace: string, task: EvalTask, reply: string) =>
    Effect.gen(function* () {
      const listed = yield* fs.readDirectory(workspace, { recursive: true })
      const names = listed.map(name => name.split(path.sep).join('/')).filter(name => !ignoredPrefixes.some(prefix => `${name}/`.startsWith(prefix)))
      const files: Record<string, string | null> = {}
      let room = submissionCap - reply.length
      let truncated = false
      for (const name of names.toSorted()) {
        const info = yield* fs.stat(path.join(workspace, name))
        if (info.type !== 'File') continue
        const text = yield* fs.readFileString(path.join(workspace, name)).pipe(Effect.orElseSucceed(() => '(not text)'))
        if (task.files?.[name] === text) continue
        if (room <= 0) {
          truncated = true
          continue
        }
        files[name] = text.length > room ? text.slice(0, room) : text
        truncated ||= text.length > room
        room -= text.length
      }
      for (const name of Object.keys(task.files ?? {})) if (!names.includes(name)) files[name] = null
      const kept: Submission = { reply, files, truncated }

      return kept
    }).pipe(Effect.orElseSucceed((): Submission => ({ reply, files: {}, truncated: true })))

  const runOne = (input: {
    readonly evalId: string
    readonly cell: RunCell
    readonly accounts: ReadonlyArray<EvalAccount>
    readonly dry: boolean
    readonly budgetMicros: number
    readonly judge: { readonly model: string | null } & JudgeSeat
    readonly timeoutSeconds: number
    readonly keep: boolean
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cell = input.cell
        const started = yield* Clock.currentTimeMillis
        const root = yield* fs.makeTempDirectoryScoped({ prefix: `eval-${input.evalId}-`, directory: options.scratchRoot })
        const home = path.join(root, 'home')
        const workspace = path.join(root, 'workspace')
        const user = path.join(root, 'user')
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.makeDirectory(user, { recursive: true })
        yield* fs.makeDirectory(workspace, { recursive: true })
        for (const [file, content] of Object.entries(cell.task.files ?? {})) {
          yield* fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true })
          yield* fs.writeFileString(path.join(workspace, file), content)
        }
        const script = input.dry ? path.join(root, 'script.json') : undefined
        if (script !== undefined) yield* fs.writeFileString(script, JSON.stringify(cell.task.script ?? []))
        const place = { cwd: workspace, home, user, script }
        // An installed skill sits where the run's skills plugin reads: the agent must find it by its description.
        if (cell.skill?.mode === 'installed')
          for (const [file, content] of Object.entries(cell.skill.files)) {
            const target = path.join(home, 'skills', cell.skill.name, file)
            yield* fs.makeDirectory(path.dirname(target), { recursive: true })
            yield* fs.writeFileString(target, content)
          }
        // Runs before the scratch directory is removed: the home's process supervisor, and what the agent started under
        // it, outlive the turn and kept writing into the home and workspace while they were removed (ENOTEMPTY). A run
        // that never started one has no registration file, and skips the extra `notre` start.
        yield* Effect.addFinalizer(() =>
          fs.exists(path.join(home, 'processes', 'supervisor.json')).pipe(
            Effect.flatMap(started => (started ? notre(['processes', 'shutdown', '--yes', '--json'], place) : Effect.succeed(null))),
            Effect.tap(result =>
              result === null || result.exitCode === 0
                ? Effect.void
                : Effect.logWarning(`eval run could not stop its supervisor: ${failureLine(result.stderr)}`),
            ),
            Effect.ignore,
          ),
        )
        const refused = yield* Effect.gen(function* () {
          for (const account of signedInBy(cell.config, input.accounts)) yield* signIn(account, path.join(root, 'profiles', account.id), place)
          // The hard budget lives in the run's own home: the budgets plugin refuses a model call past it.
          yield* setup(
            [
              'budgets',
              'set',
              'eval-run',
              '--scope',
              'installation',
              '--metric',
              'costMicros',
              '--window',
              'total',
              '--limit',
              String(input.budgetMicros),
              '--json',
            ],
            place,
          )
          // No person answers in an eval: a question the agent asks would park the turn until it times out.
          yield* setup(['config', 'set', 'agent-loop.questions', '{"enabled":false}', '--json'], place)
          if (cell.preset !== undefined) yield* setup(['presets', 'set', cell.preset, '--json'], place)
          for (const plugin of cell.config.plugins ?? []) yield* setup(['plugins', 'enable', plugin, '--json'], place)
          for (const [key, value] of Object.entries(cell.config.settings ?? {})) yield* setup(['config', 'set', key, JSON.stringify(value), '--json'], place)
          if (agentOf(cell.config, input.accounts) !== undefined && !input.dry) {
            yield* setup(['plugins', 'enable', 'agent-runtimes', '--json'], place)
            // A CLI turn cannot park an approval: without full access it runs read-only. The home and workspace are this run's.
            yield* setup(['config', 'set', 'approvals.mode', 'full-access', '--json'], place)
          }

          return null
        }).pipe(Effect.catchTag('SetupRefused', error => Effect.succeed(error.message)))
        const model = input.dry || cell.config.model === undefined ? [] : ['--model', cell.config.model]
        const cliAgent = agentOf(cell.config, input.accounts)
        const agent = input.dry || cliAgent === undefined ? [] : ['--agent', cliAgent]
        const skill = cell.skill === null || cell.skill.mode === 'installed' ? '' : `Follow this skill:\n\n${cell.skill.instructions}`
        const prompt = [cell.brief ?? '', skill, cell.task.prompt].filter(part => part !== '').join('\n\n')
        const turn =
          refused === null
            ? yield* guardedTurn({
                args: ['-p', '--output-format', 'stream-json', '--yes', ...agent, ...model, prompt],
                place,
                prompt,
                price: cell.price,
                budgetMicros: input.budgetMicros,
                timeoutSeconds: input.timeoutSeconds,
              })
            : { lines: [], stderr: refused, exitCode: 1, stopped: null, outputMicros: 0, estimateMicros: 0 }
        const summary = turn.stopped === null ? summaryOf(turn.lines) : Option.none()
        // The home is this run's alone, so its whole usage is the run's, a turn stopped at its time limit included.
        const usage =
          refused !== null
            ? { costMicros: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, subagents: 0 }
            : yield* notre(['ops', 'run', 'usage.report', '--input', JSON.stringify({ groupBy: 'thread' }), '--json'], place).pipe(
                Effect.flatMap(read => decodeUsage(read.stdout)),
                Effect.map(report => ({
                  costMicros: report.groups.reduce((sum, group) => sum + group.costMicros, 0),
                  inputTokens: report.groups.reduce((sum, group) => sum + group.inputTokens, 0),
                  outputTokens: report.groups.reduce((sum, group) => sum + group.outputTokens, 0),
                  cachedTokens: report.groups.reduce((sum, group) => sum + group.cachedTokens, 0),
                  reasoningTokens: report.groups.reduce((sum, group) => sum + group.reasoningTokens, 0),
                  // One group per thread that spent: the turn's own, then every subagent thread it started.
                  subagents: Math.max(0, report.groups.filter(group => group.inputTokens + group.outputTokens > 0).length - 1),
                })),
                Effect.orElseSucceed(() => ({ costMicros: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, subagents: 0 })),
              )
        const wantsReply = input.keep || cell.task.scorers.some(scorer => scorer.type === 'judge' && scorer.reply !== false)
        const reply = Option.isSome(summary) && wantsReply ? yield* replyOf(summary.value.threadId, place) : ''
        const skillsLoaded = skillsLoadedOf(turn.lines)
        // A turn that never ran left nothing to grade: scoring the untouched fixture would credit it and spend the judge.
        const scored = Option.isNone(summary)
          ? { lines: [], score: 0, pass: false }
          : yield* scorers.score({ workspace, task: cell.task, reply, judge: input.judge.judge, skillsLoaded })
        const submission = input.keep && Option.isSome(summary) ? yield* submissionOf(workspace, cell.task, reply) : null
        const judgeCostMicros = yield* input.judge.spent
        const missed = scored.lines.filter(line => line.score < 1).map(line => `${line.label}: ${line.reason}`)
        const state = Option.getOrUndefined(Option.map(summary, value => value.state))
        const cost = recordedCost({ usage, stopped: turn.stopped, estimateMicros: turn.estimateMicros })
        const reason = Option.getOrNull(Option.map(summary, value => value.reason))
        const detail = detailOf({
          turn,
          state,
          reason,
          missed,
          budgetMicros: input.budgetMicros,
          costMicros: cost.costMicros,
          timeoutSeconds: input.timeoutSeconds,
        })
        // Waiting for another lane's judge call is not the run's own time.
        const waitedMillis = yield* input.judge.waitedMillis
        const ended = yield* Clock.currentTimeMillis

        const result: EvalResult = {
          evalId: input.evalId,
          at: started,
          task: cell.task.id,
          config: cell.config.label,
          model: cell.config.model ?? null,
          preset: cell.preset ?? null,
          role: cell.role,
          taskHash: cell.taskHash,
          roleHash: cell.roleHash,
          skillHash: cell.skill?.hash ?? null,
          skill: cell.skill?.name ?? null,
          skillMode: cell.skill?.mode ?? null,
          skillsLoaded,
          submission,
          attempt: cell.attempt,
          dry: input.dry,
          pass: state === 'completed' && scored.pass,
          score: scored.score,
          threshold: cell.task.threshold ?? 1,
          scores: scored.lines,
          detail,
          ...usage,
          ...cost,
          judgeModel: judgesOf(cell.task) > 0 ? input.judge.model : null,
          judgeCostMicros,
          toolCalls: turn.lines.filter(line => Option.isSome(decodeToolCall(line))).length,
          millis: ended - started - waitedMillis,
          budgetMicros: input.budgetMicros,
          stopped: turn.stopped,
        }
        return result
      }),
    ).pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(
          new EvalFailure({
            message: `a scratch directory failed: ${error.message}`,
            hint: 'Check the scratch root is writable (`notre config set evals.scratchRoot <dir>`), then retry.',
          }),
        ),
      ),
      Effect.withSpan('eval task run', { attributes: { task: input.cell.task.id, config: input.cell.config.label, dry: input.dry } }),
    )

  const summarize = (results: ReadonlyArray<EvalResult>) =>
    [...new Set(results.map(result => result.config))].map(config => {
      const rows = results.filter(result => result.config === config)
      const sum = (pick: (row: EvalResult) => number) => rows.reduce((total, row) => total + pick(row), 0)
      return {
        config,
        runs: rows.length,
        passed: rows.filter(row => row.pass).length,
        score: rows.length === 0 ? 0 : sum(row => row.score) / rows.length,
        costMicros: sum(row => row.costMicros),
        costEstimated: rows.some(row => row.costEstimated),
        judgeCostMicros: sum(row => row.judgeCostMicros),
        inputTokens: sum(row => row.inputTokens),
        outputTokens: sum(row => row.outputTokens),
        toolCalls: sum(row => row.toolCalls),
        subagents: sum(row => row.subagents),
        millis: sum(row => row.millis),
      }
    })

  const playing = services.playing
  const setProgress = (key: string | undefined, next: (current: EvalProgress | undefined) => EvalProgress | undefined) =>
    key === undefined
      ? Effect.void
      : SubscriptionRef.update(playing, all => {
          const changed = new Map(all)
          const value = next(all.get(key))
          if (value === undefined) changed.delete(key)
          else changed.set(key, value)

          return changed
        })
  const progress = (input: { readonly key: string }) =>
    SubscriptionRef.changes(playing).pipe(
      Stream.map(all => all.get(input.key) ?? null),
      Stream.changes,
    )

  const run = Effect.fn('evals run')(function* (input: typeof evalsRun.input.Type) {
    const planned = yield* plan(input)
    if (planned.refusals.length > 0)
      return yield* new EvalRefused({
        message: `the eval was not started: ${planned.refusals.join('; ')}`,
        hint: 'Check the plan and its cost with evals.estimate (`notre evals estimate`) first.',
      })
    if (planned.totalMicros > input.acceptTotalMicros)
      return yield* new EvalRefused({
        message: `the eval is estimated at ${planned.totalMicros} µ$, above the ${input.acceptTotalMicros} µ$ accepted`,
        hint: `Accept the estimate with acceptTotalMicros: ${planned.totalMicros} (\`--accept-total-micros ${planned.totalMicros}\`), or drop tasks or configurations.`,
      })
    const evalId = `${(yield* Clock.currentTimeMillis).toString(36)}-${(yield* Random.nextIntBetween(0, 36 ** 4)).toString(36)}`
    yield* Effect.annotateCurrentSpan({ evalId, runs: planned.cells.length })
    const kernel = yield* Kernel
    const judge =
      input.judge === undefined
        ? { model: null, judge: noJudge, spent: Effect.succeed(0) }
        : {
            model: judgeLabel(input.judge),
            ...(yield* makeJudge({
              call: judgeCallOf(input.judge, kernel, planned.accounts),
              label: judgeLabel(input.judge),
              budgetMicros: input.judge.budgetMicros,
              price: planned.judgePrice ?? { inputPerMillion: 0, outputPerMillion: 0 },
            })),
          }
    const key = input.progressKey
    yield* setProgress(key, () => ({ total: planned.cells.length, done: [], running: [] }))
    const shared = yield* shareJudge(judge)
    const judgeAccount = input.judge === undefined ? null : judgeAccountOf(input.judge, planned.accounts)
    const judgeLogin = judgeAccount === null || typeof judgeAccount === 'string' ? null : yield* loginOf(judgeAccount.credentials)
    const queued = yield* Effect.forEach(planned.cells, (cell, seq) =>
      Effect.map(
        Effect.forEach(
          signedInBy(cell.config, planned.accounts).flatMap(account => (account.kind === 'api' ? [] : [account.credentials])),
          loginOf,
        ),
        logins => ({ cell, seq, logins }),
      ),
    )
    // One run at a time unless asked, so wall times compare and two runs never compete for the machine.
    const lanes = input.parallel === true ? lanesOf(queued, each => each.logins) : [{ logins: new Set<string>(), items: queued }]
    yield* Effect.annotateCurrentSpan({ lanes: lanes.length })
    const play = ({ cell, seq }: (typeof queued)[number], holdsTurn: boolean) =>
      Effect.gen(function* () {
        const place = { task: cell.task.id, config: cell.config.label, attempt: cell.attempt }
        yield* setProgress(key, current => current && { ...current, running: [...current.running, place] })
        const result = yield* runOne({
          evalId,
          cell,
          accounts: planned.accounts,
          dry: input.dry === true,
          budgetMicros: input.budgetMicros,
          judge: { model: judge.model, ...(yield* shared.seat(holdsTurn)) },
          timeoutSeconds: input.timeoutSeconds ?? 900,
          keep: input.keep === true,
        })
        yield* services.store.record(result, seq)
        yield* setProgress(
          key,
          current =>
            current && {
              ...current,
              running: current.running.filter(each => each.task !== place.task || each.config !== place.config || each.attempt !== place.attempt),
              done: [...current.done, { ...place, pass: result.pass, score: result.score }],
            },
        )

        return { seq, result }
      })
    const played = yield* Effect.forEach(
      lanes,
      lane => {
        const holdsTurn = judgeLogin !== null && lane.logins.has(judgeLogin)
        return Effect.forEach(lane.items, item => (holdsTurn ? shared.holding(play(item, true)) : play(item, false)))
      },
      { concurrency: 'unbounded' },
    ).pipe(Effect.ensuring(setProgress(key, () => undefined)))
    const results = played
      .flat()
      .toSorted((x, y) => x.seq - y.seq)
      .map(each => each.result)

    return { evalId, results, summary: summarize(results) }
  })

  const read = Effect.fn('eval results read')(function* (input: { readonly evalId?: string }) {
    const evalId = input.evalId ?? (yield* services.store.newest)
    if (evalId === null) return { evalId: null, results: [], summary: [] }
    const results = yield* services.store.results(evalId)

    return { evalId, results, summary: summarize(results) }
  })

  const history = (input: { readonly task?: string; readonly limit?: number }) => services.store.history({ task: input.task ?? null, limit: input.limit ?? 50 })

  /** The subscription accounts (credentials left out) and the API models a configuration or judge can name. */
  const routes = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = Option.isNone(yield* Effect.option(kernel.operation(modelsList.id))) ? [] : yield* kernel.invoke(modelsList, {})
    const accounts = (yield* knownAccounts).flatMap(account =>
      account.kind === 'api'
        ? []
        : [
            {
              id: account.id,
              kind: account.kind,
              agent: agentOfKind[account.kind],
              judges: account.kind !== 'opencode',
              models: [...maintainedModelIds[account.kind]],
            },
          ],
    )
    const models = listed.map(model => ({ id: model.id, provider: model.provider, available: model.available, price: model.price }))

    return { accounts, models }
  }).pipe(Effect.mapError(error => new EvalFailure({ message: `could not list the models: ${String(error)}`, hint: 'Check the models plugin is on.' })))

  return { tasks: loadTasks, create, estimate, run, read, history, ask, routes, progress }
}
