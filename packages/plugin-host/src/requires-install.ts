import { ContentHash } from '@notrecode/kernel/hash'
import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Config, Duration, Effect, FileSystem, Option, Path, PlatformError, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Installing what a plugin says it needs from this machine, the way that machine installs it: the package manager for
 * its npm packages, the agent CLI's own official installer for that agent CLI binary (`harness.installPlan`, ai-accounts).
 *
 * The plan is built first, from reads only, and nothing runs until a person approves that exact plan: the install
 * recomputes it and refuses a `planId` that no longer matches, so no approval lingers and nothing is written between two
 * calls. A requirement notrecode will not install is not a dead end — it is a `manual` entry naming the step a person runs.
 */

/** One requirement a plugin declares in its manifest, under `notrecode.requires` (bare names are the older manifest form). */
const RequirementItem = Schema.Struct({
  kind: Schema.Literals(['binary', 'package']),
  name: Schema.NonEmptyString,
  /** What the plugin was written against; shown in the step, never compared. */
  version: Schema.optionalKey(Schema.NonEmptyString),
  /** What breaks without it, in the user's words. */
  why: Schema.String,
})
type RequirementItem = typeof RequirementItem.Type

/** A requirement the machine does not meet, with the one step that meets it. */
const RequirementGap = Schema.Struct({ ...RequirementItem.fields, fix: Schema.String })
type RequirementGap = typeof RequirementGap.Type

/** One command about to run: argv only, never a shell string, so a requirement cannot smuggle in a shell line. */
const RequirementInstallStep = Schema.Struct({
  kind: Schema.Literals(['binary', 'package']),
  name: Schema.NonEmptyString,
  version: Schema.optionalKey(Schema.NonEmptyString),
  why: Schema.String,
  /** The exact argv, first word included; a path notrecode found, not a name it hopes the child resolves. */
  argv: Schema.Array(Schema.NonEmptyString),
  /** What undoes this step, in the user's words. */
  undo: Schema.String,
})
type RequirementInstallStep = typeof RequirementInstallStep.Type

/** What installing one plugin's missing requirements would do on this machine. */
const RequirementInstallPlan = Schema.Struct({
  /** A fingerprint of the exact steps: the value a person approves, recomputed before anything runs. */
  planId: Schema.String,
  plugin: Schema.String,
  directory: Schema.String,
  /** The package manager the package steps use, or null when this machine has none notrecode drives. */
  manager: Schema.NullOr(Schema.String),
  /** What notrecode will run, in order. */
  steps: Schema.Array(RequirementInstallStep),
  /** What it will not run, each with the step a person runs instead. */
  manual: Schema.Array(RequirementGap),
})
type RequirementInstallPlan = typeof RequirementInstallPlan.Type

/** One step's outcome: its own fields, never the installer's whole output. */
const RequirementStepResult = Schema.Struct({
  name: Schema.String,
  argv: Schema.Array(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  ok: Schema.Boolean,
  /** What the step printed, bounded and redacted: never a credential an installer may have echoed. */
  said: Schema.String,
})
type RequirementStepResult = typeof RequirementStepResult.Type

const RequirementInstallReport = Schema.Struct({
  plugin: Schema.String,
  plan: RequirementInstallPlan,
  /** One result per step that ran; empty for a plan nobody approved yet. */
  ran: Schema.Array(RequirementStepResult),
})
type RequirementInstallReport = typeof RequirementInstallReport.Type

/** The plugin has no manifest notrecode can read, so there is nothing to plan from. */
class RequirementPlanUnavailable extends Schema.TaggedError<RequirementPlanUnavailable>()('RequirementPlanUnavailable', {
  plugin: Schema.String,
  directory: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The approval does not cover this run: no `planId` was shown, or the machine changed since it was. */
class RequirementPlanNotApproved extends Schema.TaggedError<RequirementPlanNotApproved>()('RequirementPlanNotApproved', {
  plugin: Schema.String,
  planId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Something ran and the requirement is still unmet: the report keeps every step's own result. */
class RequirementInstallFailed extends Schema.TaggedError<RequirementInstallFailed>()('RequirementInstallFailed', {
  plugin: Schema.String,
  plan: RequirementInstallPlan,
  ran: Schema.Array(RequirementStepResult),
  stillMissing: Schema.Array(RequirementGap),
  message: Schema.String,
  hint: Schema.String,
}) {}

const InstallRequirementsInput = Schema.Struct({
  /** The plugin whose manifest declares the requirements; named in every message. */
  plugin: Schema.NonEmptyString,
  /** The plugin's own directory: where its manifest and its `node_modules` live. */
  directory: Schema.NonEmptyString,
  /** A person's approval of the exact plan they were shown. Absent or false: the plan is answered and nothing runs. */
  approve: Schema.optionalKey(Schema.Boolean),
  /** The `planId` of the plan that person was shown. A changed machine gives another one, and the install refuses. */
  planId: Schema.optionalKey(Schema.NonEmptyString),
})
type InstallRequirementsInput = typeof InstallRequirementsInput.Type

export const installRequirements = defineOperation({
  id: 'plugins.installRequirements',
  kind: 'mutation',
  asksAs: { does: 'installs programs on this machine', onlyWith: ['approve'] },
  description:
    'Install the machine requirements a plugin declares and this machine is missing: the package manager for its npm packages, the agent CLI\u2019s own installer for that agent CLI binary. Answers the plan first and runs it only when the person asked, by approving that exact plan (approve: true plus the planId they were shown).',
  input: InstallRequirementsInput,
  output: RequirementInstallReport,
  error: Schema.Union([RequirementPlanUnavailable, RequirementPlanNotApproved, RequirementInstallFailed]),
})

/** How long one step may run: a package manager downloads, so it is bounded but not impatient. */
const defaultTimeoutMs = 10 * 60_000
/** How much of a step's own output is kept, in characters. */
const saidLimit = 4_000
const outputLimit = 64 * 1024

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const isJsonObject = Schema.is(JsonObject)

/** A declaration is a bare name (the older manifest form), or a name with the version and the reason it is needed. */
const Declared = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({
    name: Schema.NonEmptyString,
    version: Schema.optionalKey(Schema.NonEmptyString),
    why: Schema.optionalKey(Schema.NonEmptyString),
  }),
])

/** `notrecode.requires`: `binaries`/`packages` plus the older `resources.binaries`. Unknown keys are ignored. */
const ManifestRequires = Schema.Struct({
  binaries: Schema.optionalKey(Schema.Array(Declared)),
  packages: Schema.optionalKey(Schema.Array(Declared)),
  resources: Schema.optionalKey(Schema.Struct({ binaries: Schema.optionalKey(Schema.Array(Declared)) })),
})

/** `harness.installPlan` as ai-accounts answers it: only the fields a step needs are decoded. */
const HarnessTarget = Schema.Struct({
  state: Schema.String,
  command: Schema.NullOr(
    Schema.Struct({
      manager: Schema.String,
      argv: Schema.Array(Schema.String),
      pipesScript: Schema.Boolean,
      documentedAt: Schema.String,
    }),
  ),
  rollback: Schema.String,
  hint: Schema.String,
})
const HarnessPlan = Schema.Struct({ planId: Schema.String, targets: Schema.Array(HarnessTarget) })

/** The operation a harness CLI's own installer answers on, by id: this package never imports the plugin that owns it. */
const harnessInstallPlanId = 'harness.installPlan'

/** One harness plan's answer: a step to run, a requirement that is already met, or the vendor's step for a person. */
type HarnessAnswer =
  | { readonly _tag: 'step'; readonly step: RequirementInstallStep }
  | { readonly _tag: 'met' }
  | { readonly _tag: 'gap'; readonly fix: string }

interface Deps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

/** `name` or `name version`, for a message or a fix. */
const wanted = (item: { readonly name: string; readonly version?: string | undefined }) =>
  item.version === undefined ? item.name : `${item.name} ${item.version}`

/** `name` or `name@version`, the spec a package manager takes. */
const spec = (item: { readonly name: string; readonly version?: string | undefined }) =>
  item.version === undefined ? item.name : `${item.name}@${item.version}`

/** A declaration's version, kept only when the manifest gave one: a requirement and a step never carry an empty version. */
const withVersion = <A extends { readonly name: string }>(base: A, version: string | undefined): A & { readonly version?: string } =>
  version === undefined ? base : { ...base, version }

/** A stable fingerprint over what a plan would run: the same machine and manifest give the same id, any change another. */
const fingerprintOf = (plan: Omit<RequirementInstallPlan, 'planId'>) => {
  const text = [plan.plugin, plan.directory, plan.manager ?? '', ...plan.steps.flatMap(step => step.argv), ...plan.manual.map(gap => gap.name)].join('\u0001')
  return `plan-${ContentHash.short(text)}`
}

/** The `PATH` notrecode resolves commands on, as directories, in lookup order. */
const searchDirectories = Effect.fn('search directories')(function* (path: Path.Path) {
  const searchPath = Option.getOrElse(() => '')(yield* Effect.orElseSucceed(Config.option(Config.String('PATH')), () => Option.none<string>()))

  return [
    ...new Set(
      searchPath
        .split(path.sep === '\\' ? ';' : ':')
        .filter(directory => directory.length > 0)
        .map(directory => path.resolve(directory)),
    ),
  ].slice(0, 256)
})

/** The first executable `command` resolves to on `PATH`, and `None` when it is not installed. */
const findOnPath = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (command: string) {
    const isExecutable = (candidate: string) =>
      deps.fs.stat(candidate).pipe(
        Effect.map(metadata => metadata.type === 'File' && (Number(metadata.mode) & 0o111) !== 0),
        Effect.catchIf(
          error => error.reason._tag === 'NotFound',
          () => Effect.succeed(false),
        ),
        // A loop or a permission error on one entry is not the command: the next entry is still checked.
        Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed(false)),
      )
    const directories = yield* searchDirectories(deps.path)
    return yield* Effect.findFirst(
      directories.map(directory => deps.path.join(directory, command)),
      isExecutable,
    )
  })

/** A JSON file as an object; a missing or unreadable file is `None`, not a failure. */
const readJsonObject = (deps: Pick<Deps, 'fs'>) =>
  Effect.fnUntraced(function* (file: string) {
    if (!(yield* deps.fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return Option.none<typeof JsonObject.Type>()
    const decoded = yield* deps.fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(JsonObject))),
      Effect.orElseSucceed(() => undefined),
    )

    return Option.fromUndefinedOr(decoded)
  })

/** Where a plugin declares itself: its own `notrecode.plugin.json`, else the `notrecode` field of its `package.json`. */
const manifestOf = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (directory: string) {
    const own = yield* readJsonObject(deps)(deps.path.join(directory, 'notrecode.plugin.json'))
    if (Option.isSome(own)) return Option.some(own.value)
    const packageFile = yield* readJsonObject(deps)(deps.path.join(directory, 'package.json'))

    const notrecode = Option.flatMap(packageFile, content => Option.fromUndefinedOr(content['notrecode']))
    return Option.flatMap(notrecode, value => (isJsonObject(value) ? Option.some(value) : Option.none<typeof JsonObject.Type>()))
  })

/** The requirements a plugin's manifest declares: a bare name is read as a requirement with no version and no reason. */
const declaredOf = (requires: Schema.Json | undefined): ReadonlyArray<RequirementItem> => {
  const decoded = Schema.decodeUnknownOption(ManifestRequires)(requires)
  if (Option.isNone(decoded)) return []
  const normalize =
    (kind: 'binary' | 'package') =>
    (each: typeof Declared.Type): RequirementItem => {
      const item = typeof each === 'string' ? { name: each } : each
      return withVersion(
        {
          kind,
          name: item.name,
          why: item.why ?? `${item.name} is required by the plugin that declares it, which gave no reason`,
        },
        item.version,
      )
    }
  return [
    ...(decoded.value.binaries ?? []).map(normalize('binary')),
    ...(decoded.value.resources?.binaries ?? []).map(normalize('binary')),
    ...(decoded.value.packages ?? []).map(normalize('package')),
  ]
}

/** Whether one declared requirement is met on this machine. */
const isMet = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (directory: string, item: RequirementItem) {
    if (item.kind === 'package')
      return yield* deps.fs.exists(deps.path.join(directory, 'node_modules', item.name, 'package.json')).pipe(Effect.orElseSucceed(() => false))
    const found = yield* findOnPath(deps)(item.name)

    return Option.isSome(found)
  })

/** The requirements this machine is missing, in declaration order. */
const unmetOf = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (directory: string, requires: Schema.Json | undefined) {
    const declared = declaredOf(requires)
    const met = yield* Effect.forEach(declared, item => Effect.map(isMet(deps)(directory, item), found => ({ item, found })), { concurrency: 4 })

    return met.filter(each => !each.found).map(each => each.item)
  })

/** The package manager package steps use: the one the plugin's lockfile names, else pnpm, else npm, else none. */
const resolveManager = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (directory: string) {
    const names = ['pnpm-lock.yaml', 'package-lock.json'] as const
    const locked = yield* Effect.forEach(names, name => deps.fs.exists(deps.path.join(directory, name)).pipe(Effect.orElseSucceed(() => false)), {
      concurrency: 2,
    })
    const order = locked[1] === true && locked[0] !== true ? ['npm', 'pnpm'] : ['pnpm', 'npm']
    const found = yield* Effect.forEach(
      order,
      name => Effect.map(findOnPath(deps)(name), resolved => Option.map(resolved, path => ({ name, resolved: path }))),
      {
        concurrency: 2,
      },
    )

    return Option.getOrUndefined(Option.firstSomeOf(found))
  })

/** A harness CLI's own plan, when that operation is loaded: `step` to run it, `met` to leave it, `gap` to hand over. */
const harnessAnswer = Effect.fn('harness answer')(function* (item: RequirementItem): Effect.fn.Return<Option.Option<HarnessAnswer>, never, Kernel> {
  const kernel = yield* Kernel
  const known = yield* kernel.operations
  if (!known.some(operation => operation.id === harnessInstallPlanId)) return Option.none<HarnessAnswer>()
  // The harness's own plan is a nicety: when it cannot answer, the generic install step below still runs, so log why.
  const encoded = yield* kernel.invokeEncoded(harnessInstallPlanId, { runtime: item.name }).pipe(
    Effect.map(Option.some),
    Effect.catch(error =>
      Effect.logWarning(`the harness install plan for ${item.name} is unavailable: ${error._tag}`, error).pipe(Effect.as(Option.none<Schema.Json>())),
    ),
  )

  if (Option.isNone(encoded)) return Option.none<HarnessAnswer>()
  const plan = Schema.decodeUnknownOption(HarnessPlan)(encoded.value)
  if (Option.isNone(plan)) return Option.none<HarnessAnswer>()
  const [target] = plan.value.targets
  if (target === undefined) return Option.none<HarnessAnswer>()
  if (target.state === 'installed') return Option.some<HarnessAnswer>({ _tag: 'met' })
  if (target.state !== 'missing' || target.command === null) return Option.some<HarnessAnswer>({ _tag: 'gap', fix: target.hint })
  return Option.some<HarnessAnswer>({
    _tag: 'step',
    step: withVersion(
      {
        kind: item.kind,
        name: item.name,
        why: item.why,
        argv: [...target.command.argv],
        undo: target.rollback,
      },
      item.version,
    ),
  })
})

/** The plan for one plugin on this machine: what notrecode will run, and what it hands to a person. */
const planFor = (deps: Pick<Deps, 'fs' | 'path'>) =>
  Effect.fnUntraced(function* (input: InstallRequirementsInput): Effect.fn.Return<RequirementInstallPlan, RequirementPlanUnavailable, Kernel> {
    const unavailable = (message: string) =>
      new RequirementPlanUnavailable({
        plugin: input.plugin,
        directory: input.directory,
        message,
        hint: `Point it at the plugin's own files (notre plugins list shows where each plugin lives) or install it first (plugins.install).`,
      })
    const manifest = yield* manifestOf(deps)(input.directory)
    if (Option.isNone(manifest))
      return yield* unavailable(
        `${input.directory} holds neither notrecode.plugin.json nor a package.json with a notrecode field, so ${input.plugin}'s requirements cannot be read`,
      )
    const unmet = yield* unmetOf(deps)(input.directory, manifest.value['requires'])
    const manager = yield* resolveManager(deps)(input.directory)
    // A harness CLI's own installer is asked once per binary, before planning: the plan is one read of the machine.
    const harness = yield* Effect.forEach(
      unmet.filter(item => item.kind === 'binary'),
      item => Effect.map(harnessAnswer(item), answer => [item.name, Option.getOrUndefined(answer)] as const),
      { concurrency: 4 },
    )

    const harnessOf = new Map(harness)
    const steps: Array<RequirementInstallStep> = []
    const manual: Array<RequirementGap> = []
    for (const item of unmet) {
      if (item.kind === 'package') {
        if (manager === undefined) {
          manual.push({
            ...item,
            fix: `install pnpm or npm on this machine, or run \`npm add ${spec(item)}\` in ${input.directory}; needed because ${item.why}`,
          })
          continue
        }
        steps.push(
          withVersion(
            {
              kind: 'package' as const,
              name: item.name,
              why: item.why,
              argv: [manager.resolved, 'add', spec(item)],
              undo: `${manager.name} remove ${item.name} in ${input.directory}`,
            },
            item.version,
          ),
        )
        continue
      }
      const settled = harnessOf.get(item.name)
      if (settled?._tag === 'step') {
        steps.push(settled.step)
        continue
      }
      if (settled?._tag === 'met') continue
      manual.push({
        ...item,
        fix: settled?._tag === 'gap' ? settled.fix : `install ${wanted(item)} and put it on the PATH notrecode starts with; needed because ${item.why}`,
      })
    }
    const plan = { plugin: input.plugin, directory: input.directory, manager: manager === undefined ? null : manager.name, steps, manual }
    return { planId: fingerprintOf(plan), ...plan }
  })

/** Step output a person reads: bounded, and never a credential a package manager may have printed. */
const redact = (text: string) =>
  text
    .replace(/(?:_authToken|token|password|secret|api[_-]?key)\s*[=:]\s*\S+/giu, '$1 [redacted]')
    .replace(/npm_[A-Za-z0-9]{16,}/gu, 'npm_[redacted]')
    .slice(0, saidLimit)

/** A child's output, up to `limit` bytes: past it the step is stopped rather than buffered without end. */
const boundedText = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFoldEffect(
      () => '',
      (text, chunk) => (text.length + chunk.length > limit ? Effect.fail('output-limit' as const) : Effect.succeed(text + chunk)),
    ),
  )

/** One step, run once: argv and no shell, a closed environment, and an exit code that alone is not success. */
const runStep = (deps: Pick<Deps, 'spawner'>) =>
  Effect.fnUntraced(function* (options: {
    readonly step: RequirementInstallStep
    readonly cwd: string
    readonly env: Record<string, string>
    readonly timeoutMs: number
  }): Effect.fn.Return<RequirementStepResult> {
    const [binary, ...args] = options.step.argv
    const answered =
      binary === undefined
        ? { exitCode: null, said: 'the step carries no argv' }
        : yield* Effect.gen(function* () {
            const child = yield* deps.spawner.spawn(
              ChildProcess.make(binary, args, {
                cwd: options.cwd,
                env: options.env,
                // Closed on purpose: a package manager needs `PATH` and `HOME`, never this installation's secrets.
                extendEnv: false,
                stdin: 'ignore',
                forceKillAfter: '5 seconds',
              }),
            )
            const captured = yield* Effect.all(
              { exitCode: child.exitCode, stdout: boundedText(child.stdout, outputLimit), stderr: boundedText(child.stderr, outputLimit) },
              { concurrency: 'unbounded' },
            )

            return { exitCode: captured.exitCode, said: redact(`${captured.stdout}${captured.stderr}`.trim()) }
          }).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: Duration.millis(options.timeoutMs),
              orElse: () => Effect.succeed({ exitCode: null, said: 'the step did not finish in time' }),
            }),
            Effect.catchIf(
              error => error === 'output-limit',
              () => Effect.succeed({ exitCode: null, said: 'the step printed more than notrecode keeps, so it was stopped' }),
            ),
            Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed({ exitCode: null, said: `${binary} could not be started` })),
          )

    return { name: options.step.name, argv: [...options.step.argv], exitCode: answered.exitCode, ok: answered.exitCode === 0, said: answered.said }
  })

/** Every step, in order: one approval covers them all, and the report keeps each one's own result. */
const runPlan = (deps: Deps) =>
  Effect.fnUntraced(function* (plan: RequirementInstallPlan, options: { readonly timeoutMs: number }) {
    const home = yield* Effect.orElseSucceed(Config.option(Config.String('HOME')), () => Option.none<string>())
    const directories = yield* searchDirectories(deps.path)
    const pairs: Array<readonly [string, string]> = [['PATH', directories.join(deps.path.sep === '\\' ? ';' : ':')]]
    if (Option.isSome(home)) pairs.push(['HOME', home.value])
    const env = Object.fromEntries(pairs)
    const ran: Array<RequirementStepResult> = []
    for (const step of plan.steps) ran.push(yield* runStep(deps)({ step, cwd: plan.directory, env, timeoutMs: options.timeoutMs }))

    return ran
  })

/** The gaps a fresh plan still reports after the run: a step that failed, and anything notrecode never runs. */
const stillMissingOf = (after: RequirementInstallPlan): ReadonlyArray<RequirementGap> => [
  ...after.manual,
  ...after.steps.map((step): RequirementGap =>
    withVersion(
      {
        kind: step.kind,
        name: step.name,
        why: step.why,
        fix: `run it by hand: \`${step.argv.join(' ')}\` in ${after.directory}, then check plugins.list again`,
      },
      step.version,
    ),
  ),
]

/** The seam: a plan from reads, and the same plan run once a person approved exactly it. */
export const makeRequirementsInstall = Effect.fn('requirements install make')(function* (options: InstallRequirementsOptions = {}) {
  const deps: Deps = {
    fs: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
  }
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs

  const plan = (input: InstallRequirementsInput) => planFor(deps)(input)

  const install = (
    input: InstallRequirementsInput,
  ): Effect.Effect<RequirementInstallReport, RequirementPlanUnavailable | RequirementPlanNotApproved | RequirementInstallFailed, Kernel> =>
    Effect.gen(function* () {
      const built = yield* plan(input)
      if (input.approve !== true) return { plugin: input.plugin, plan: built, ran: [] }
      if (input.planId !== built.planId)
        return yield* new RequirementPlanNotApproved({
          plugin: input.plugin,
          planId: built.planId,
          message:
            input.planId === undefined
              ? `approving an install of ${input.plugin}'s requirements needs the planId a person was shown`
              : `the plan for ${input.plugin} changed since ${input.planId} was shown (it is now ${built.planId}), so that approval does not cover this run`,
          hint: 'Call plugins.installRequirements with `plugin` and `directory` only to see the plan, then repeat it with that planId and approve: true.',
        })
      const ran = yield* runPlan(deps)(built, { timeoutMs })
      const stillMissing = stillMissingOf(yield* plan(input))
      if (stillMissing.length === 0) return { plugin: input.plugin, plan: built, ran }
      const failed = ran.find(result => !result.ok)
      return yield* new RequirementInstallFailed({
        plugin: input.plugin,
        plan: built,
        ran,
        stillMissing: [...stillMissing],
        message:
          failed === undefined
            ? `${stillMissing.map(each => each.name).join(', ')} still missing after the install`
            : `${failed.name} failed (${failed.exitCode === null ? 'no exit code' : `exit ${failed.exitCode}`}): ${failed.said}`,
        hint: `${stillMissing.map(each => each.fix).join('; ')}. Then call plugins.installRequirements again to see what is left.`,
      })
    })

  return { plan, install }
})

export type RequirementsInstall = Effect.Success<ReturnType<typeof makeRequirementsInstall>>

export interface InstallRequirementsOptions {
  /** How long one step may run. Default: ten minutes. */
  readonly timeoutMs?: number | undefined
}

/**
 * The contributions of this seam, spread into the plugin that hosts it (`plugin.ts` is then one line of wiring). Approval
 * is in the call — `approve: true` plus the `planId` a person was shown — so a dry run reads and writes nothing.
 */
export const installRequirementsContributions = (install: RequirementsInstall): ReadonlyArray<Contribution> => [
  contribute(installRequirements).impl({ name: 'package-manager', run: input => install.install(input) }),
]
