import { CallerGrant, callerRootedAtOwner, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Effect, Option } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { type ToolchainPlan, type ToolchainUpgrade, ToolchainUpgradeRefused, toolchainUpgrade } from './contracts.ts'
import { ToolchainFix } from './fix.ts'
import { ToolInstaller } from './installer.ts'
import { Toolchain, type ToolRow } from './toolchain.ts'

type ProcessSpawner = ChildProcessSpawner.ChildProcessSpawner['Service']

type UpgradeInput = typeof toolchainUpgrade.input.Type

/** What a manager's failure leaves for the person to read: its last lines, bounded, since a manager explains itself last. */
const outputTailCharacters = 2000

/** The setting that lets toolchain.upgrade run a step, as a person turns it on. */
const enableCommand = 'notre config set toolchain.toolchainUpgrade true'

const refused = (message: string, hint: string) => new ToolchainUpgradeRefused({ message, hint })

const spawnerOf = (spawner: Option.Option<ProcessSpawner>) =>
  Option.match(spawner, {
    onNone: () =>
      Effect.fail(
        refused(
          'this machine cannot spawn a process, so it has no toolchain to raise',
          'Raise the tool in the image this machine runs, then run `notre doctor` there.',
        ),
      ),
    onSome: Effect.succeed,
  })

/**
 * The tools on this machine belong to the person at its keyboard: an agent, a remote caller or a guest is refused before
 * a manager is asked anything, unless a person's credential was granted this operation by name.
 */
const personOnly = Effect.gen(function* () {
  const participant = (yield* CurrentInvocation).participant
  const refusal = refused(
    `only a person at this installation may upgrade its tools (${participant.kind} ${participant.id} asked)`,
    'Run `notre toolchain upgrade <tool>` yourself; `notre toolchain plan` shows what it would run.',
  )
  if (!Participants.actsAsPerson(participant)) return yield* refusal
  if (yield* callerRootedAtOwner) return
  if ((yield* CallerGrant)?.has(toolchainUpgrade.id) === true) return
  return yield* refusal
})

const readHost = Effect.fn('toolchain read host')(function* (deps: { readonly spawner: ProcessSpawner; readonly project: string | null }) {
  const spawner = deps.spawner
  const effective = yield* Toolchain.effective({ project: deps.project })
  const [rows, managers] = yield* Effect.all([Toolchain.probe({ spawner, requirements: effective.requirements }), ToolchainFix.managers({ spawner })], {
    concurrency: 2,
  })
  // Who installed a tool is read only for the rows that get a plan: a met tool has nothing to raise.
  const installers = new Map(
    yield* Effect.forEach(
      rows.filter(ToolchainFix.isProblem),
      row =>
        Effect.map(
          ToolInstaller.detect({ spawner, tool: row.tool, installed: row.state === 'installed', managers }),
          installer => [row.tool, installer] as const,
        ),
      { concurrency: 4 },
    ),
  )

  return { rows, managers, installers }
})

/** Why a row has no plan, in the user's words: met, unreadable, or no manager on this machine that raises it. */
const noPlan = (row: ToolRow) => {
  const status = Toolchain.statusOf(row)
  if (status === 'met')
    return refused(
      `${row.tool} ${row.version ?? ''} already meets ${row.minimum}`,
      '`notre toolchain requirements` lists every floor; `notre doctor` checks them all.',
    )
  if (status === 'unreadable')
    return refused(
      `${row.tool} printed no version, so nothing can tell whether a step raised it`,
      `Run \`${row.tool} ${(row.versionArgs ?? ['--version']).join(' ')}\` by hand: it must exit 0 and print a version.`,
    )
  return refused(`no package manager on this machine raises ${row.tool}`, row.upgrade)
}

const tailOf = (text: string) => (text.length <= outputTailCharacters ? text : text.slice(-outputTailCharacters)).trim()

/**
 * `toolchain.plan` and `toolchain.upgrade`: the fix side of the doctor's `tools` check. The floors stay in
 * `Toolchain.requirements` and the recipes in `ToolchainFix`; this module asks the host and, for upgrade, runs one argv a
 * person chose and reads the version again, because an exit code is not proof that the tool on `PATH` changed.
 */
export class ToolchainOperations {
  static readonly plan = Effect.fn('toolchain plan')(function* (deps: {
    readonly spawner: Option.Option<ProcessSpawner>
    readonly project: string | null
    readonly upgrades: boolean
  }) {
    if (Option.isNone(deps.spawner)) return { skipped: true, managers: [], tools: [], plans: [], upgrades: deps.upgrades } satisfies ToolchainPlan
    const host = yield* readHost({ spawner: deps.spawner.value, project: deps.project })

    return {
      skipped: false,
      managers: host.managers,
      tools: host.rows.map(row => ({ tool: row.tool, minimum: row.minimum, required: row.required, version: row.version, status: Toolchain.statusOf(row) })),
      plans: ToolchainFix.plans({ rows: host.rows, managers: host.managers, installers: host.installers }).map(plan => ({
        tool: plan.tool,
        minimum: plan.minimum,
        state: plan.state,
        choice: { manager: plan.choice.manager, basis: plan.choice.basis, path: plan.choice.path, why: plan.choice.why },
        steps: plan.steps.map(step => ({ manager: step.manager, command: [...step.command], needsRoot: step.needsRoot, note: step.note })),
        recheck: [...plan.recheck],
      })),
      upgrades: deps.upgrades,
    } satisfies ToolchainPlan
  })

  static readonly upgrade = Effect.fn('toolchain upgrade')(function* (deps: {
    readonly spawner: Option.Option<ProcessSpawner>
    readonly project: string | null
    readonly upgrades: boolean
    readonly input: UpgradeInput
  }) {
    yield* personOnly
    const spawner = yield* spawnerOf(deps.spawner)
    const host = yield* readHost({ spawner, project: deps.project })
    const row = host.rows.find(each => each.tool === deps.input.tool)
    if (row === undefined)
      return yield* refused(`${deps.input.tool} is not a tool this build holds to a floor`, `Name one of ${host.rows.map(each => each.tool).join(', ')}.`)
    const plan = ToolchainFix.plan({ row, managers: host.managers, installer: host.installers.get(row.tool) })
    if (Option.isNone(plan)) return yield* noPlan(row)
    const offered = plan.value.steps
    const chosen = deps.input.manager ?? plan.value.choice.manager
    const step = offered.find(each => each.manager === chosen)
    const why = deps.input.manager === undefined ? plan.value.choice.why : `you named --manager ${deps.input.manager}`
    if (step === undefined)
      return yield* refused(
        `${deps.input.manager ?? 'no manager'} cannot raise ${row.tool} on this machine`,
        `Pick one this machine has: ${offered.map(each => `--manager ${each.manager}`).join(', ')}.`,
      )
    if (step.needsRoot)
      return yield* refused(
        `${step.manager} writes the system tree, and this build never runs sudo`,
        `Run \`sudo ${step.command.join(' ')}\` yourself, then \`notre doctor\` to check ${row.tool} again.`,
      )
    const view = { manager: step.manager, command: [...step.command], needsRoot: step.needsRoot, note: step.note }
    const apply = `notre toolchain upgrade ${row.tool}${deps.input.manager === undefined ? '' : ` --manager ${step.manager}`} --apply`
    if (deps.input.apply !== true)
      return {
        tool: row.tool,
        minimum: row.minimum,
        before: row.version,
        step: view,
        why,
        applied: false,
        exitCode: null,
        after: row.version,
        met: false,
        output: '',
        next: deps.upgrades ? `Run \`${apply}\` to run it.` : `Run \`${enableCommand}\`, then \`${apply}\` to run it.`,
      } satisfies ToolchainUpgrade
    if (!deps.upgrades)
      return yield* refused(
        'toolchain upgrades are off on this installation, so nothing ran',
        `Run \`${enableCommand}\` to let \`notre toolchain upgrade\` run a package manager here, or run \`${step.command.join(' ')}\` yourself.`,
      )
    const outcome = yield* ToolchainFix.apply({ spawner, command: step.command }).pipe(
      Effect.mapError(error => refused(`${step.manager} could not start: ${error.message}`, `Run \`${step.command.join(' ')}\` yourself to see why.`)),
    )
    const [reread] = yield* Toolchain.probe({ spawner, requirements: [row] })

    const after = reread?.version ?? null
    const met = after !== null && Toolchain.compareVersions(after, row.minimum) >= 0
    const nextOf = () => {
      if (met) return `${row.tool} ${after} meets ${row.minimum}; \`notre doctor\` checks every tool again.`
      if (outcome.exitCode !== 0) return `${step.manager} exited ${outcome.exitCode}: its output says why. Fix that, then run \`${apply}\` again.`
      return `${step.manager} finished, yet \`${plan.value.recheck.join(' ')}\` prints ${after ?? 'no version'}: an older ${row.tool} stands earlier on PATH. Remove it or put ${step.manager}'s first, then run \`notre doctor\`.`
    }
    return {
      tool: row.tool,
      minimum: row.minimum,
      before: row.version,
      step: view,
      why,
      applied: true,
      exitCode: outcome.exitCode,
      after,
      met,
      output: met ? '' : tailOf(outcome.stderr.length > 0 ? outcome.stderr : outcome.stdout),
      next: nextOf(),
    } satisfies ToolchainUpgrade
  })
}
