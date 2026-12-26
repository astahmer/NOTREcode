import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AccountView, accountsList } from '@notrecode/ai-accounts/contracts'
import { maintainedModelIds } from '@notrecode/ai-accounts/maintained-models'
import { PlanGuard } from '@notrecode/ai-accounts/plan-guard'
import { fallbackProviders, modelsList } from '@notrecode/models/contracts'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { keptUnderIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import { Clock, Data, type Duration, Effect, Fiber, FileSystem, Option, Path, Random, Record, Redacted, Schema, Stream, SubscriptionRef } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { accountTurn, agentOfKind, type CliSeat, isCliKind, throwawayFolder } from '@notrecode/agent-loop/account-turn'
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
import { accountCall, modelCall } from './judge-call.ts'
import { type JudgeSeat, lanesOf, shareJudge } from './lanes.ts'
import type { EvalsOptions, EvalTask } from './options.ts'
import { ownFile } from './own-file.ts'
import type { RunEnvironment } from './environment.ts'
import { type Judge, makeScorers } from './scorers.ts'
import type { makeStore } from './store.ts'
import { loadTaskFiles, scaffoldOf } from './task-files.ts'
import { skillsLoadedOf } from './skills-loaded.ts'
import { builtinTasks } from './tasks.ts'
import { promptMicros, recordedCost, type TurnPrice, type TurnStop, watchTurn } from './turn-guard.ts'

type Plan = typeof evalsEstimate.input.Type

/** An API-key account listed for evals: a run gets it by its secret reference, never the key. */
interface ApiSeat {
  readonly id: string
  readonly provider: string
  readonly secret: string
}

/** What pays for a run or a judge: a listed subscription, a listed API account, or nobody (a dry run, or the scripted model). */
interface Payer {
  readonly cli: CliSeat | null
  readonly api: ApiSeat | null
}
/** Secrets by alias for one `notre` process, which reads them on its stdin (`notre --secrets-stdin`). */
type HandedSecrets = Readonly<globalThis.Record<string, Redacted.Redacted<string>>>
const nobody: Payer = { cli: null, api: null }

const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)
const effortKey = 'agent-loop.reasoningEffort'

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
  /** A subscription bills no tokens, so what its CLI reports is not a spend its budget can be passed by. */
  readonly subscription: boolean
}

/**
 * What missed in one run, and how far it ended over its budget: the budgets plugin reserves a call at the output earlier
 * calls wrote, not at the output ceiling, so the last call can land past the cap.
 */
const detailOf = (options: RunOutcome) => {
  const overshoot = options.costMicros - options.budgetMicros
  const missed = missedOf(options)
  if (overshoot <= 0 || options.subscription) return missed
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
  readonly payer: Payer
  /** The configuration's API-equivalent price, which prices the turn's streamed output against the run's budget. */
  readonly price: TurnPrice | null
}

/** A skill under test as one run gets it. */
interface ResolvedSkill {
  readonly name: string
  readonly instructions: string
  readonly files: Readonly<globalThis.Record<string, string>>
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
 * workspace, `notre` runs in it (a budget first, then one turn, then its usage) or, on a subscription account, this
 * installation runs one agent turn in that workspace, the files it left are compared with the
 * task's, and the directory is removed whatever happened.
 */
interface RunnerServices {
  readonly options: EvalsOptions
  readonly store: ReturnType<typeof makeStore>
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** The server's variables a run and its command checks get. */
  readonly environment: RunEnvironment
  /** Reads the key that pays for an API model's turn; none where the installation has no secret store. */
  readonly secrets: Option.Option<SecretsShape>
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
   * The accounts evals may use: those `evals.accounts` names, enabled and on this machine, as AI accounts knows them. An
   * account nobody listed is refused by name, and an account AI accounts does not hold cannot run at all.
   */
  const knownAccounts = Effect.gen(function* () {
    const kernel = yield* Kernel
    const views = Option.isNone(yield* Effect.option(kernel.operation(accountsList.id)))
      ? []
      : yield* kernel.invoke(accountsList, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<AccountView> => []))

    return { views, now: yield* Clock.currentTimeMillis, logins: yield* loginsOf(views) }
  })
  type Known = Effect.Success<typeof knownAccounts>

  /** Each profile by its real path, links followed: two account ids on one profile are one login. */
  const loginsOf = (views: ReadonlyArray<AccountView>) =>
    Effect.map(
      Effect.forEach(views, ({ account }) => {
        const profile = account.profileDir
        return profile === null
          ? Effect.succeed([account.id, account.id] as const)
          : Effect.map(fs.realPath(profile).pipe(Effect.orElseSucceed(() => profile)), real => [account.id, real] as const)
      }),
      pairs => new Map(pairs),
    )

  const allowed = options.accounts ?? []

  /** Why evals may not spend this account now, or the account itself. Every sentence says what to do about it. */
  const usable = (id: string, known: Known) => {
    if (!allowed.includes(id))
      return `the account ${id} is not listed for evals: list it with \`notre config set evals.accounts '${JSON.stringify([...allowed, id])}'\``
    const view = known.views.find(each => each.account.id === id)
    if (view === undefined) return `evals.accounts lists ${id}, but AI accounts has no account called that: \`notre accounts list\` prints the ids`
    const { account, quota } = view
    if (!account.enabled) return `the account ${id} is turned off: \`notre accounts enable ${id}\` turns it on`
    if (account.host !== 'local') return `the account ${id} is on ${account.host}: an eval runs on accounts of this machine`
    if (account.kind === 'api') return view
    if (account.allowExtraUsage)
      return `the account ${id} may bill extra usage, which an eval never does: turn that off for it in Settings, Accounts, or use another account`
    if (quota === null) return view
    // From the stored reading, so a plan that is spent refuses before anything starts; the lease reads it again per turn.
    const verdict = PlanGuard.verdict({ account, quota, now: known.now, stopBefore: 0 })
    const spent = quota.exhausted && (quota.exhaustedUntil === null || quota.exhaustedUntil > known.now)
    if (verdict._tag === 'full') return `the plan of the account ${id} is used up: ${PlanGuard.reason(verdict, known.now)}`
    if (spent) return `the plan of the account ${id} is used up${quota.reason === null ? '' : ` (${quota.reason})`}: wait for its reset, or use another account`

    return view
  }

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
    const known = yield* knownAccounts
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
    const hashOfFiles = (files: Readonly<globalThis.Record<string, string>>) =>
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
    const providerOf = (model: string) => listed.find(each => each.id === model)?.provider ?? model.split('/')[0] ?? model
    const payers = new Map<EvalConfig, Payer>()
    for (const config of input.configs) {
      const payer = payerOf({ config, dry, known, providerOf })
      if (typeof payer === 'string') refusals.push(payer)
      else payers.set(config, payer)
    }
    const cells = chosen.flatMap(task =>
      task === undefined
        ? []
        : input.configs.flatMap(config =>
            Array.from({ length: input.repeats ?? 1 }, (_, attempt): RunCell => {
              const role = roleOf(config, task)
              const wantedSkill = underTest(config, task)
              const skill = wantedSkill === null ? null : (resolved.get(keyOf(wantedSkill)) ?? null)
              const payer = payers.get(config) ?? nobody
              const shape = {
                task,
                payer,
                taskHash: hashOf(task),
                config,
                attempt,
                role: role?.id ?? null,
                roleHash: role === undefined ? null : (roleHashes.get(role.id) ?? null),
                brief: role?.instructions ?? null,
                skill,
                // A turn on an account reads no preset, so none is recorded.
                preset: payer.cli === null ? (config.preset ?? role?.preset ?? undefined) : undefined,
                // A subscription run bills no tokens: priced at zero, its budget is never the limit.
                price:
                  config.account !== undefined || payer.cli !== null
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
    const judgePayer = input.judge === undefined ? nobody : judgePayerOf({ judge: input.judge, known, providerOf })
    if (typeof judgePayer === 'string') refusals.push(judgePayer)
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
      if (config.model === undefined)
        refusals.push(
          `configuration ${config.label} names no model: a real run needs one (\`notre evals routes\` lists what each account and key can run), or run it dry`,
        )
      else if (cells.some(cell => cell.config === config && cell.estimateMicros === null))
        refusals.push(
          `${config.model} has no known price, so its runs cannot be gated: give the configuration a \`price\`, or the model one with \`notre config set models.prices\`, or run it dry`,
        )
    }
    const over = cells.filter(cell => (cell.estimateMicros ?? 0) > input.budgetMicros)
    if (over.length > 0)
      refusals.push(`${over.length} run(s) are estimated above the per-run budget of ${input.budgetMicros} µ$: raise budgetMicros or drop them`)
    const totalMicros = cells.reduce((sum, cell) => sum + (cell.estimateMicros ?? 0), 0) + judgeMicros

    return { cells, refusals, totalMicros, judgeMicros, judgePrice, judgePayer: typeof judgePayer === 'string' ? nobody : judgePayer }
  })

  /**
   * The API key a model's provider is paid with: a listed account of that provider, else why there is none. A key only the
   * environment or `models.accounts` holds is no account, so it is refused too. The scripted models need no key.
   */
  const apiPayer = (provider: string, known: Known): Payer | string => {
    if (fallbackProviders.some(each => each === provider)) return nobody
    const keys = known.views.filter(({ account }) => account.kind === 'api' && account.provider === provider)
    const listed = keys.filter(({ account }) => allowed.includes(account.id))
    const checked = (listed.length === 0 ? keys : listed).map(({ account }) => usable(account.id, known))
    const found = checked.find(each => typeof each !== 'string') ?? checked[0]
    if (found === undefined)
      return `no API account of ${provider} is listed for evals, and a key found in the environment is not used: add one with \`notre accounts add --kind api --provider ${provider} --secret secret:<ALIAS>\`, then list its id with \`notre config set evals.accounts '${JSON.stringify([...allowed, '<account id>'])}'\``
    if (typeof found === 'string') return found
    if (found.account.secret === null) return `the account ${found.account.id} has no key reference: add one with \`notre accounts add\``

    return { cli: null, api: { id: found.account.id, provider, secret: found.account.secret } }
  }

  const cliPayer = (id: string, known: Known): Payer | string => {
    const found = usable(id, known)
    if (typeof found === 'string') return found
    const { kind } = found.account
    if (!isCliKind(kind))
      return `the account ${id} is a ${kind} account: a run needs a claude, codex or opencode subscription, or an API model without \`account\``

    return { cli: { id, kind, login: known.logins.get(id) ?? id }, api: null }
  }

  /** What pays for a configuration's runs, or why it cannot run. A dry run plays a script, so it is paid by nobody. */
  const payerOf = (input: {
    readonly config: EvalConfig
    readonly dry: boolean
    readonly known: Known
    readonly providerOf: (model: string) => string
  }): Payer | string => {
    const { config, known } = input
    if (Object.keys(config.settings ?? {}).some(key => key === 'models' || key === 'models.accounts' || key.startsWith('models.accounts.')))
      return `configuration ${config.label} sets the accounts of its models, and a run is paid only by an account listed in evals.accounts: drop that setting`
    const kind = Object.keys(agentOfKind)
      .filter(isCliKind)
      .find(each => agentOfKind[each] === config.agent)
    if (config.account === undefined && (input.dry || config.agent === undefined))
      return input.dry || config.model === undefined ? nobody : apiPayer(input.providerOf(config.model), known)
    if (config.account === undefined && kind === undefined)
      return `configuration ${config.label} runs the ${config.agent} agent, which evals cannot run on an account: use claude-code, codex or opencode, or leave \`agent\` out for an API model`
    const first = known.views.find(({ account }) => account.kind === kind && allowed.includes(account.id))
    const id = config.account ?? first?.account.id
    if (id === undefined)
      return `configuration ${config.label} runs the ${config.agent} agent, and no ${kind} account is listed for evals: list one with \`notre config set evals.accounts '["<account id>"]'\``
    const payer = cliPayer(id, known)
    if (typeof payer === 'string' || payer.cli === null) return payer
    if (config.agent !== undefined && config.agent !== agentOfKind[payer.cli.kind])
      return `configuration ${config.label} runs the ${config.agent} agent on the ${payer.cli.kind} account ${id}, which only ${agentOfKind[payer.cli.kind]} signs in with`
    const settings = Object.keys(config.settings ?? {}).filter(key => key !== effortKey)
    if (config.preset !== undefined || (config.plugins ?? []).length > 0 || settings.length > 0)
      return `configuration ${config.label} sets a preset, plugins or settings, which a turn on the account ${id} does not read: drop them (only ${effortKey} applies), or use an API model`
    if (config.settings?.[effortKey] !== undefined && Option.isNone(decodeEffort(config.settings[effortKey])))
      return `configuration ${config.label} asks for an unknown reasoning effort: \`notre config search ${effortKey}\` lists them`
    if (config.skill !== undefined && config.skill !== 'none' && config.skill.mode === 'installed')
      return `configuration ${config.label} installs its skill, which a turn on the account ${id} would not find: use mode inline, or an API model`

    return input.dry ? nobody : payer
  }

  /** What pays for the judge, or why it cannot judge. */
  const judgePayerOf = (input: { readonly judge: JudgeRoute; readonly known: Known; readonly providerOf: (model: string) => string }): Payer | string => {
    const { judge, known } = input
    if (judge.account === undefined) return apiPayer(input.providerOf(judge.model), known)
    const payer = cliPayer(judge.account, known)
    if (typeof payer !== 'string' && payer.cli?.kind === 'opencode')
      return `the judge account ${judge.account} is an opencode account: a judge runs on a claude or codex one`

    return payer
  }

  /** How results name the judge: its model, and the account when it runs on a subscription. */
  const judgeLabel = (judge: JudgeRoute) => (judge.account === undefined ? judge.model : `${judge.model} on ${judge.account}`)

  /** One judge turn: an agent turn without tools on a listed subscription, else the model through models.invoke. */
  const judgeCallOf = (judge: JudgeRoute, kernel: KernelShape, payer: Payer) =>
    payer.cli === null
      ? modelCall(kernel, judge.model, payer.api?.id)
      : accountCall({ kernel, fs, path, scratchRoot: options.scratchRoot, seat: payer.cli, model: judge.model })

  /** One turn on a judge, for a plugin that judges eval results itself. */
  const ask = (input: typeof evalsAsk.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const payer = judgePayerOf({ judge: input.judge, known: yield* knownAccounts, providerOf: model => model.split('/')[0] ?? model })
      if (typeof payer === 'string')
        return yield* new EvalRefused({ message: payer, hint: '`notre evals routes` lists the accounts and models a judge can use.' })
      return yield* judgeCallOf(
        input.judge,
        kernel,
        payer,
      )({
        system: input.system,
        content: input.content,
        ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
      }).pipe(
        Effect.mapError(
          error => new EvalFailure({ message: error.message, hint: 'Check the judge account is signed in (`notre accounts list`), or pick another judge.' }),
        ),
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
  const spawnNotre = Effect.fnUntraced(function* (options: {
    readonly args: ReadonlyArray<string>
    readonly place: Place
    readonly forceKillAfter: Duration.Input
    /** The secrets of this one process, handed over on its stdin. */
    readonly secrets?: HandedSecrets | undefined
  }) {
    const { place, secrets } = options
    const handed = secrets === undefined ? undefined : Record.map(secrets, value => Redacted.value(value))

    return yield* services.spawner.spawn(
      ChildProcess.make(cli.command, [...cli.args, ...(handed === undefined ? [] : ['--secrets-stdin']), ...options.args], {
        cwd: place.cwd,
        // The run's workspace is its project: an inherited one (the server's unit, an agent turn's shell) would have the
        // agent under test write into the person's own project, and leave the workspace its scorers read empty.
        // An empty HOME for the same reason: Codex and OpenCode load `~/.agents/skills`, so a baseline without a skill
        // would still see the ones the person installed.
        // Of the server's own variables only the short list: the rest hold keys nobody listed for evals.
        env: {
          ...(yield* services.environment),
          HOME: place.user,
          NOTRECODE_HOME: place.home,
          NOTRECODE_PROJECT: place.cwd,
          NOTRECODE_SCRIPTED_MODEL: place.script,
          NO_COLOR: '1',
        },
        extendEnv: false,
        ...(handed === undefined ? {} : { stdin: Stream.encodeText(Stream.make(JSON.stringify(handed))) }),
        stdout: 'pipe',
        stderr: 'pipe',
        forceKillAfter: options.forceKillAfter,
      }),
    )
  })

  const startFailure = (error: { readonly message: string }) =>
    new EvalFailure({
      message: `could not start ${cli.command}: ${error.message}`,
      hint: 'Install NOTREcode so `notre` is on PATH, or point the plugin at it: `notre config set evals.cli \'{"command":"/path/to/notre","args":[]}\'`.',
    })

  /** `notre <args>` on one scratch home, its two streams and exit code collected. */
  const notre = (args: ReadonlyArray<string>, place: Place) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawnNotre({ args, place, forceKillAfter: '1 second' })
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
    readonly secrets: HandedSecrets | undefined
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawnNotre({ args: options.args, place: options.place, forceKillAfter: '5 seconds', secrets: options.secrets })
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
   * The key that pays for one turn, read here because the run's empty home sees neither this server's variables nor its
   * secret stores. Only the turn gets it: no setup command, usage read or check does.
   */
  const keyOf = (account: ApiSeat) =>
    Effect.gen(function* () {
      if (Option.isNone(services.secrets)) return yield* new SetupRefused({ message: `the key of the account ${account.id} cannot be read here` })
      const value = yield* services.secrets.value.resolve(account.secret)

      return Record.singleton(account.secret.replace(/^secret:/u, ''), value)
    }).pipe(
      Effect.catchTag('SecretNotFound', error =>
        Effect.fail(new SetupRefused({ message: `the key of the account ${account.id} was not found: ${error.message}` })),
      ),
    )

  /** Registers an API account in one run's home by its secret reference; the turn gets the key beside it (`keyOf`). */
  const register = (account: ApiSeat, place: Place) =>
    setup(['accounts', 'add', '--id', account.id, '--kind', 'api', '--provider', account.provider, '--secret', account.secret, '--json'], place)

  /** One setup command of a run: a refusal stops the run with the command's own message rather than scoring a turn. */
  const setup = (args: ReadonlyArray<string>, place: Place) =>
    Effect.flatMap(notre(args, place), result =>
      result.exitCode === 0
        ? Effect.void
        : Effect.fail(new SetupRefused({ message: `notre ${args.slice(0, 3).join(' ')} failed: ${failureLine(result.stderr)}` })),
    )

  const scorers = makeScorers({ fs, path, spawner: services.spawner, environment: services.environment })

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
      const files: globalThis.Record<string, string | null> = {}
      const read = yield* Effect.forEach(
        names.toSorted(),
        name =>
          Effect.gen(function* () {
            const real = yield* ownFile({ fs, path }, workspace, name)
            if (Option.isNone(real)) return []
            const text = yield* fs.readFileString(real.value).pipe(Effect.orElseSucceed(() => '(not text)'))

            return [{ name, text }]
          }),
        { concurrency: 8 },
      )
      const own = read.flat()
      let room = submissionCap - reply.length
      let truncated = false
      for (const { name, text } of own) {
        if (task.files?.[name] === text) continue
        if (room <= 0) {
          truncated = true
          continue
        }
        files[name] = text.length > room ? text.slice(0, room) : text
        truncated ||= text.length > room
        room -= text.length
      }
      for (const name of Object.keys(task.files ?? {})) if (!own.some(file => file.name === name)) files[name] = null
      const kept: Submission = { reply, files, truncated }

      return kept
    }).pipe(Effect.orElseSucceed((): Submission => ({ reply, files: {}, truncated: true })))

  /** What one played turn left, whichever way it ran: `state` is undefined when it never ran, and `stderr` then says why. */
  interface Played {
    readonly turn: { readonly stopped: TurnStop | null; readonly outputMicros: number; readonly stderr: string; readonly estimateMicros: number }
    readonly state: string | undefined
    readonly reason: string | null
    readonly reply: string
    readonly skillsLoaded: ReadonlyArray<string>
    readonly toolCalls: number
    readonly usage: {
      readonly costMicros: number
      readonly inputTokens: number
      readonly outputTokens: number
      readonly cachedTokens: number
      readonly reasoningTokens: number
      readonly subagents: number
    }
  }
  interface Playing {
    readonly cell: RunCell
    readonly dry: boolean
    readonly budgetMicros: number
    readonly timeoutSeconds: number
    readonly wantsReply: boolean
  }

  const promptOf = (cell: RunCell) => {
    const skill = cell.skill === null || cell.skill.mode === 'installed' ? '' : `Follow this skill:\n\n${cell.skill.instructions}`
    return [cell.brief ?? '', skill, cell.task.prompt].filter(part => part !== '').join('\n\n')
  }

  /** One dry or API-model turn: `notre -p` in a scratch home of its own, under a hard budget. */
  const playInHome = (input: Playing, at: { readonly root: string; readonly workspace: string; readonly user: string }) =>
    Effect.gen(function* () {
      const cell = input.cell
      const home = path.join(at.root, 'home')
      yield* fs.makeDirectory(home, { recursive: true })
      const script = input.dry ? path.join(at.root, 'script.json') : undefined
      if (script !== undefined) yield* fs.writeFileString(script, JSON.stringify(cell.task.script ?? []))
      const place = { cwd: at.workspace, home, user: at.user, script }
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
            result === null || result.exitCode === 0 ? Effect.void : Effect.logWarning(`eval run could not stop its supervisor: ${failureLine(result.stderr)}`),
          ),
          Effect.ignore,
        ),
      )
      const prepared = yield* Effect.gen(function* () {
        const secrets = cell.payer.api === null ? undefined : yield* keyOf(cell.payer.api)
        if (cell.payer.api !== null) yield* register(cell.payer.api, place)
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

        return { refused: null, secrets }
      }).pipe(Effect.catchTag('SetupRefused', error => Effect.succeed({ refused: error.message, secrets: undefined })))
      const refused = prepared.refused
      const model = input.dry || cell.config.model === undefined ? [] : ['--model', cell.config.model]
      const prompt = promptOf(cell)
      const turn =
        refused === null
          ? yield* guardedTurn({
              args: ['-p', '--output-format', 'stream-json', '--yes', ...model, prompt],
              place,
              prompt,
              price: cell.price,
              budgetMicros: input.budgetMicros,
              timeoutSeconds: input.timeoutSeconds,
              secrets: prepared.secrets,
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
      const reply = Option.isSome(summary) && input.wantsReply ? yield* replyOf(summary.value.threadId, place) : ''
      const played: Played = {
        turn,
        state: Option.getOrUndefined(Option.map(summary, value => value.state)),
        reason: Option.getOrNull(Option.map(summary, value => value.reason)),
        reply,
        skillsLoaded: skillsLoadedOf(turn.lines),
        toolCalls: turn.lines.filter(line => Option.isSome(decodeToolCall(line))).length,
        usage,
      }

      return played
    })

  /** One turn on a subscription account: `agent.run` on this installation, inside the run's folder alone. */
  const playOnAccount = (input: Playing, at: { readonly workspace: string; readonly seat: CliSeat }) =>
    Effect.gen(function* () {
      const cell = input.cell
      const agent = agentOfKind[at.seat.kind]
      const ran = yield* accountTurn({
        kernel: yield* Kernel,
        agent,
        account: at.seat.id,
        model: `${agent}/${cell.config.model ?? ''}`,
        effort: Option.getOrNull(decodeEffort(cell.config.settings?.[effortKey])),
        isolation: 'workspace',
        folder: at.workspace,
        title: `Eval ${cell.task.id} · ${cell.config.label}`,
        prompt: promptOf(cell),
        timeoutSeconds: input.timeoutSeconds,
      })
      const played: Played = {
        turn: { stopped: ran.stopped, outputMicros: 0, stderr: '', estimateMicros: 0 },
        state: ran.stopped === null ? ran.state : undefined,
        reason: ran.reason,
        reply: ran.reply,
        skillsLoaded: [],
        toolCalls: ran.toolCalls,
        usage: { ...ran.usage, subagents: 0 },
      }

      return played
    }).pipe(
      Effect.catchTag('AccountTurnFailed', error => {
        const played: Played = {
          turn: { stopped: null, outputMicros: 0, stderr: error.message, estimateMicros: 0 },
          state: undefined,
          reason: null,
          reply: '',
          skillsLoaded: [],
          toolCalls: 0,
          usage: { costMicros: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, subagents: 0 },
        }
        return Effect.succeed(played)
      }),
    )

  /** What the run's CLI and its judge's still read from their own profiles, in words the result shows. */
  const profileKeptOf = (cell: RunCell, judge: CliSeat | null) => {
    const kept = (seat: CliSeat | null, who: string) => {
      const what = seat === null ? undefined : keptUnderIsolation(agentOfKind[seat.kind])
      return what === undefined ? [] : [`${who} also read ${what}`]
    }
    const notes = [...kept(cell.payer.cli, 'the turn'), ...kept(judgesOf(cell.task) > 0 ? judge : null, 'the judge')]
    return notes.length === 0 ? null : notes.join('; ')
  }

  const runOne = (input: {
    readonly evalId: string
    readonly cell: RunCell
    readonly dry: boolean
    readonly budgetMicros: number
    readonly judge: { readonly model: string | null; readonly cli: CliSeat | null } & JudgeSeat
    readonly timeoutSeconds: number
    readonly keep: boolean
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cell = input.cell
        const started = yield* Clock.currentTimeMillis
        const root = yield* throwawayFolder({
          fs,
          path,
          scratchRoot: options.scratchRoot,
          prefix: `eval-${input.evalId}-`,
          hint: 'point `evals.scratchRoot` at a folder outside it, or unset it (`notre config unset evals.scratchRoot`)',
        })
        const workspace = path.join(root, 'workspace')
        // An empty $HOME for the run and its checks: neither reads the person's own skills, logins or settings.
        const user = path.join(root, 'user')
        yield* fs.makeDirectory(workspace, { recursive: true })
        yield* fs.makeDirectory(user, { recursive: true })
        for (const [file, content] of Object.entries(cell.task.files ?? {})) {
          yield* fs.makeDirectory(path.dirname(path.join(workspace, file)), { recursive: true })
          yield* fs.writeFileString(path.join(workspace, file), content)
        }
        const seat = cell.payer.cli
        const playing: Playing = {
          cell,
          dry: input.dry,
          budgetMicros: input.budgetMicros,
          timeoutSeconds: input.timeoutSeconds,
          wantsReply: input.keep || cell.task.scorers.some(scorer => scorer.type === 'judge' && scorer.reply !== false),
        }
        const { turn, state, reason, reply, skillsLoaded, toolCalls, usage } =
          seat === null ? yield* playInHome(playing, { root, workspace, user }) : yield* playOnAccount(playing, { workspace, seat })
        // A turn that never ran left nothing to grade: scoring the untouched fixture would credit it and spend the judge.
        const scored =
          state === undefined
            ? { lines: [], score: 0, pass: false }
            : yield* scorers.score({ workspace, user, task: cell.task, reply, judge: input.judge.judge, skillsLoaded })
        const submission = input.keep && state !== undefined ? yield* submissionOf(workspace, cell.task, reply) : null
        const judgeCostMicros = yield* input.judge.spent
        const missed = scored.lines.filter(line => line.score < 1).map(line => `${line.label}: ${line.reason}`)
        const cost = recordedCost({ usage, stopped: turn.stopped, estimateMicros: turn.estimateMicros })
        const detail = detailOf({
          turn,
          state,
          reason,
          missed,
          budgetMicros: input.budgetMicros,
          costMicros: cost.costMicros,
          timeoutSeconds: input.timeoutSeconds,
          subscription: seat !== null,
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
          profileKept: profileKeptOf(cell, input.judge.cli),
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
          toolCalls,
          millis: ended - started - waitedMillis,
          budgetMicros: input.budgetMicros,
          stopped: turn.stopped,
        }
        return result
      }),
    ).pipe(
      Effect.catchTag('AccountTurnFailed', error =>
        Effect.fail(new EvalFailure({ message: error.message, hint: 'Pick a scratch folder outside every repository, then retry.' })),
      ),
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
              call: judgeCallOf(input.judge, kernel, planned.judgePayer),
              label: judgeLabel(input.judge),
              budgetMicros: input.judge.budgetMicros,
              price: planned.judgePrice ?? { inputPerMillion: 0, outputPerMillion: 0 },
            })),
          }
    const key = input.progressKey
    yield* setProgress(key, () => ({ total: planned.cells.length, done: [], running: [] }))
    const shared = yield* shareJudge(judge)
    const judgeLogin = planned.judgePayer.cli?.login ?? null
    const queued = planned.cells.map((cell, seq) => ({ cell, seq, logins: cell.payer.cli === null ? [] : [cell.payer.cli.login] }))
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
          dry: input.dry === true,
          budgetMicros: input.budgetMicros,
          judge: { model: judge.model, cli: planned.judgePayer.cli, ...(yield* shared.seat(holdsTurn)) },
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

  /** The listed subscription accounts and the API models a configuration or judge can name. */
  const routes = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = Option.isNone(yield* Effect.option(kernel.operation(modelsList.id))) ? [] : yield* kernel.invoke(modelsList, {})
    const known = yield* knownAccounts
    const accounts = known.views.flatMap(({ account }) =>
      account.enabled && account.host === 'local' && allowed.includes(account.id) && isCliKind(account.kind)
        ? [
            {
              id: account.id,
              kind: account.kind,
              agent: agentOfKind[account.kind],
              judges: account.kind !== 'opencode',
              models: [...maintainedModelIds[account.kind]],
            },
          ]
        : [],
    )
    const models = listed.map(model => ({
      id: model.id,
      provider: model.provider,
      available: model.available && typeof apiPayer(model.provider, known) !== 'string',
      price: model.price,
    }))

    return { accounts, models }
  }).pipe(Effect.mapError(error => new EvalFailure({ message: `could not list the models: ${String(error)}`, hint: 'Check the models plugin is on.' })))

  return { tasks: loadTasks, create, estimate, run, read, history, ask, routes, progress }
}
