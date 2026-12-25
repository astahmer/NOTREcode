import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Duration, Effect, Option, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { PackageManagerName } from './contracts.ts'
import type { Installer } from './installer.ts'
import { Toolchain, type ToolRow } from './toolchain.ts'

/**
 * A package manager that can raise a tool through the machine's own package manager, and the one command shape each uses.
 * A plan never contains a shell string: every step is an argv, so nothing here can reach `sh -c`, a pipe or a downloaded
 * installer script (the work order's own rule, and the reason `Toolchain.requirements.upgrade` names commands instead of
 * running them).
 */
export type PackageManager = typeof PackageManagerName.Type

/** One argv: the executable first, then its words. A tuple, so an empty command cannot be built. */
export type ToolCommand = readonly [string, ...ReadonlyArray<string>]

/** One way to raise a tool, through one manager the machine actually has. */
interface InstallStep {
  readonly manager: PackageManager
  /** What to run, as an argv. `{minimum}` is already replaced with the row's floor. */
  readonly command: ToolCommand
  /** `true` when the manager writes the system tree: the caller asks before elevating, this build never runs `sudo`. */
  readonly needsRoot: boolean
  /** Why this manager's path is the one it is, in the user's terms. */
  readonly note: string
}

/** The manager an upgrade runs by default, and the reason in the user's words. */
interface StepChoice {
  readonly manager: PackageManager
  readonly basis: 'installer' | 'preference'
  readonly path: string | null
  readonly why: string
}

/** The plan for one failing row: every manager on this host that can raise it, the chosen one first, then preference order. */
export interface ToolchainFixPlan {
  readonly tool: string
  readonly minimum: string
  /** `below` is an old release, `missing` is an absent tool: the manager's upgrade and install commands differ. */
  readonly state: 'below' | 'missing'
  readonly choice: StepChoice
  readonly steps: ReadonlyArray<InstallStep>
  /** The probe that re-reads the row afterwards: the same argv `notre doctor` uses, so a re-check compares like with like. */
  readonly recheck: ReadonlyArray<string>
}

/** What one argv answered: the exit code a caller judges, and the bounded text behind a failure. */
export interface CommandOutcome {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The manager argv a host would try, in this build's preference order: a nix host first, a Windows host last. */
const preference: ReadonlyArray<PackageManager> = ['nix', 'brew', 'corepack', 'fnm', 'volta', 'cargo', 'apt-get', 'dnf', 'pacman', 'winget']

/** What a row is, or `null` when there is nothing a package manager could raise: an unreadable row needs a human look. */
const fixableStateOf = (row: ToolRow): 'below' | 'missing' | null => {
  if (row.state === 'missing') return 'missing'
  if (row.state === 'unreadable' || row.version === null) return null
  return Toolchain.compareVersions(row.version, row.minimum) < 0 ? 'below' : null
}

/** The same judgement `notre doctor` makes: an absent optional tool is not a problem, so it gets no plan to run. */
const isProblem = (row: ToolRow): boolean => {
  const state = fixableStateOf(row)
  if (state === null) return false
  return !(state === 'missing' && !row.required)
}

/** One manager's answer for one tool. `below` defaults to `install`: most managers raise in place with one command. */
interface Recipe {
  readonly install: ToolCommand
  readonly below?: ToolCommand | undefined
  readonly needsRoot: boolean
  readonly note: string
}

/** `{minimum}` in a command is the row's floor: corepack and fnm take a version, so they pin it instead of taking newest. */
const expand = (command: ToolCommand, row: ToolRow): ToolCommand => [command[0], ...command.slice(1).map(word => word.replaceAll('{minimum}', row.minimum))]

/**
 * The recipes of the four tools `Toolchain.requirements` declares, per manager. A manager missing here cannot raise that
 * tool on this host (`cargo` builds jj and nothing else, `corepack` pins pnpm and nothing else), and a tool missing here
 * is one no manager raises, which is an honest `no plan` instead of a guessed command.
 */
const recipeTable = {
  node: {
    nix: {
      install: ['nix', 'profile', 'install', 'nixpkgs#nodejs'],
      needsRoot: false,
      note: 'nix installs the newest nixpkgs release; a flake-managed host raises its pin instead of mutating the profile.',
    },
    brew: {
      install: ['brew', 'install', 'node'],
      below: ['brew', 'upgrade', 'node'],
      needsRoot: false,
      note: '`brew upgrade node` raises the formula in place; `brew install node` adds it when it is absent.',
    },
    fnm: {
      install: ['fnm', 'install', '{minimum}'],
      needsRoot: false,
      note: 'fnm keeps `.node-version` authoritative: install the floor, then `fnm use` in that project.',
    },
    volta: {
      install: ['volta', 'install', 'node@{minimum}'],
      needsRoot: false,
      note: 'volta makes the floor its default Node; a project that pins `volta.node` still runs its own pin.',
    },
    winget: {
      install: ['winget', 'install', '--id', 'OpenJS.NodeJS', '--exact'],
      below: ['winget', 'upgrade', '--id', 'OpenJS.NodeJS', '--exact'],
      needsRoot: false,
      note: '`--exact` keeps winget on OpenJS.NodeJS instead of a package whose name merely contains it.',
    },
  },
  pnpm: {
    nix: {
      install: ['nix', 'profile', 'install', 'nixpkgs#pnpm'],
      needsRoot: false,
      note: 'nix installs the newest nixpkgs release; a flake-managed host raises its pin instead of mutating the profile.',
    },
    brew: {
      install: ['brew', 'install', 'pnpm'],
      below: ['brew', 'upgrade', 'pnpm'],
      needsRoot: false,
      note: '`brew upgrade pnpm` raises the formula in place; `brew install pnpm` adds it when it is absent.',
    },
    corepack: {
      install: ['corepack', 'install', '-g', 'pnpm@{minimum}'],
      needsRoot: false,
      note: 'corepack reads `packageManager`, so this pins the floor instead of taking whatever is newest.',
    },
    volta: {
      install: ['volta', 'install', 'pnpm@{minimum}'],
      needsRoot: false,
      note: 'volta makes the floor its default pnpm; a project that pins `volta.pnpm` still runs its own pin.',
    },
    winget: {
      install: ['winget', 'install', '--id', 'pnpm.pnpm', '--exact'],
      below: ['winget', 'upgrade', '--id', 'pnpm.pnpm', '--exact'],
      needsRoot: false,
      note: '`--exact` keeps winget on pnpm.pnpm instead of a package whose name merely contains it.',
    },
  },
  git: {
    nix: {
      install: ['nix', 'profile', 'install', 'nixpkgs#git'],
      needsRoot: false,
      note: 'nix installs the newest nixpkgs release; a flake-managed host raises its pin instead of mutating the profile.',
    },
    brew: {
      install: ['brew', 'install', 'git'],
      below: ['brew', 'upgrade', 'git'],
      needsRoot: false,
      note: '`brew upgrade git` raises the formula in place; `brew install git` adds it when it is absent.',
    },
    'apt-get': {
      install: ['apt-get', 'install', 'git'],
      below: ['apt-get', 'install', '--only-upgrade', 'git'],
      needsRoot: true,
      note: 'apt-get writes the system tree: run it with `sudo` yourself, this build never elevates on its own.',
    },
    dnf: {
      install: ['dnf', 'install', 'git'],
      below: ['dnf', 'upgrade', 'git'],
      needsRoot: true,
      note: 'dnf writes the system tree: run it with `sudo` yourself, this build never elevates on its own.',
    },
    pacman: {
      install: ['pacman', '-S', 'git'],
      below: ['pacman', '-Syu', 'git'],
      needsRoot: true,
      note: 'pacman writes the system tree: run it with `sudo` yourself, this build never elevates on its own.',
    },
    winget: {
      install: ['winget', 'install', '--id', 'Git.Git', '--exact'],
      below: ['winget', 'upgrade', '--id', 'Git.Git', '--exact'],
      needsRoot: false,
      note: '`--exact` keeps winget on Git.Git instead of a package whose name merely contains it.',
    },
  },
  jj: {
    nix: {
      install: ['nix', 'profile', 'install', 'nixpkgs#jujutsu'],
      needsRoot: false,
      note: 'nix installs the newest nixpkgs release; a flake-managed host raises its pin instead of mutating the profile.',
    },
    brew: {
      install: ['brew', 'install', 'jj'],
      below: ['brew', 'upgrade', 'jj'],
      needsRoot: false,
      note: '`brew upgrade jj` raises the formula in place; `brew install jj` adds it when it is absent.',
    },
    cargo: {
      install: ['cargo', 'install', '--locked', 'jj-cli'],
      needsRoot: false,
      note: 'the crates.io release builds from source; `--locked` keeps the dependency set the release tested.',
    },
  },
} satisfies Readonly<Record<string, Readonly<Partial<Record<PackageManager, Recipe>>>>>

/** The recipes of one tool, by manager: four rows, so a scan reads clearer than an index signature that widens them. */
const recipesOf = (tool: string): Readonly<Partial<Record<PackageManager, Recipe>>> | undefined =>
  Object.entries(recipeTable).find(([name]) => name === tool)?.[1]

/** A step answers an absent tool with an install and an old one with an upgrade, when the manager has both. */
const stepOf = (row: ToolRow, manager: PackageManager, recipe: Recipe, state: 'below' | 'missing'): InstallStep => ({
  manager,
  command: expand(state === 'below' ? (recipe.below ?? recipe.install) : recipe.install, row),
  needsRoot: recipe.needsRoot,
  note: recipe.note,
})

/** What a plan says when nothing read who installed the tool: the fixed order decides. */
const unknownInstaller = (tool: string): Installer => ({ manager: null, path: null, evidence: `nothing read who installed ${tool}` })

/**
 * The step an upgrade runs by default: the installer's own when it can raise the tool here, because another manager's
 * install adds a second copy that may stand behind the old one on `PATH`; otherwise the fixed order's first that needs
 * no root, saying why the installer's was not it.
 */
const choose = (deps: {
  readonly tool: string
  readonly steps: readonly [InstallStep, ...Array<InstallStep>]
  readonly managers: ReadonlyArray<PackageManager>
  readonly installer: Installer
}): StepChoice => {
  const installer = deps.installer
  const own = installer.manager === null ? undefined : deps.steps.find(step => step.manager === installer.manager)
  if (own !== undefined)
    return { manager: own.manager, basis: 'installer', path: installer.path, why: `${installer.evidence}, so ${own.manager} raises the ${deps.tool} on PATH` }
  const fallback = deps.steps.find(step => !step.needsRoot) ?? deps.steps[0]
  const order = `this host's first manager in the fixed order${fallback.needsRoot ? '' : ' that needs no root'}`
  const why =
    installer.manager === null
      ? `${installer.evidence}: ${fallback.manager} is ${order}`
      : `${installer.evidence}, but ${installer.manager} ${deps.managers.includes(installer.manager) ? `has no recipe for ${deps.tool}` : 'is not on this host'}; ${fallback.manager} is ${order}, and its ${deps.tool} must come before ${installer.path ?? 'the old one'} on PATH`
  return { manager: fallback.manager, basis: 'preference', path: installer.path, why }
}

/** A process that did not print a version within this long is not answering a presence check, so it exists and hangs. */
const probeTimeout = Duration.seconds(5)

/** Output kept from one step: a failing package manager explains itself in its last lines, and a caller reads those. */
const maxOutputBytes = 16 * 1024

/** The process service as `Effect.serviceOption` hands it out: the shape, not the class that names it. */
type ProcessSpawner = ChildProcessSpawner.ChildProcessSpawner['Service']

/** Whether a spawn failed because nothing by that name is on `PATH`, which is a missing manager and not a broken one. */
const isNotFound = (error: PlatformError.PlatformError): boolean => error.reason._tag === 'NotFound'

/** A source build (`cargo install`) is the slowest step a recipe runs; past this it is stuck, not slow. */
const stepTimeout = Duration.minutes(30)

/** The output of one argv that ran to its end, as the caller reads it. Never a shell: the words go through as they are. */
const runCommand = (deps: { readonly spawner: ProcessSpawner; readonly command: ToolCommand }): Effect.Effect<CommandOutcome, PlatformError.PlatformError> => {
  const [executable, ...args] = deps.command
  return captureProcessTail({ command: executable, args, timeout: stepTimeout, maxBytes: maxOutputBytes }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, deps.spawner),
    Effect.map(captured => ({
      exitCode: captured.exitCode ?? -1,
      stdout: captured.stdout,
      stderr: captured.timedOut ? `${captured.stderr}\n${executable} did not finish within ${Duration.format(stepTimeout)}`.trim() : captured.stderr,
    })),
  )
}

/**
 * The fix side of `notre doctor`: which package manager of this machine can raise a too-old or absent tool, what it would
 * run, and the argv to run it with. `Toolchain.requirements` stays the one manifest of floors; this module answers only
 * "how", per host, so the doctor check can print a plan and re-check the same row afterwards.
 */
export class ToolchainFix {
  /** The one preference order a plan and a detection agree on, so the first step is the one this build would try. */
  static readonly preference: ReadonlyArray<PackageManager> = preference

  /**
   * The plan for one row, or none: a row that meets its floor has nothing to raise, an unreadable one needs a human to run
   * the probe by hand, a tool no recipe names has no command this build trusts, and a gap between the managers the host
   * has and the ones that can raise this tool is a dead end rather than a guessed `apt-get`.
   */
  static readonly plan = (deps: {
    readonly row: ToolRow
    readonly managers: ReadonlyArray<PackageManager>
    readonly installer?: Installer | undefined
  }): Option.Option<ToolchainFixPlan> => {
    const state = fixableStateOf(deps.row)
    if (state === null) return Option.none()
    const toolRecipes = recipesOf(deps.row.tool)
    if (toolRecipes === undefined) return Option.none()
    const steps = deps.managers.flatMap(manager => {
      const recipe = toolRecipes[manager]
      return recipe === undefined ? [] : [stepOf(deps.row, manager, recipe, state)]
    })
    const [first, ...rest] = steps
    if (first === undefined) return Option.none()
    const choice = choose({
      tool: deps.row.tool,
      steps: [first, ...rest],
      managers: deps.managers,
      installer: deps.installer ?? unknownInstaller(deps.row.tool),
    })
    const versionArgs = deps.row.versionArgs ?? ['--version']
    return Option.some({
      tool: deps.row.tool,
      minimum: deps.row.minimum,
      state,
      choice,
      steps: [...steps.filter(step => step.manager === choice.manager), ...steps.filter(step => step.manager !== choice.manager)],
      recheck: [deps.row.tool, ...versionArgs],
    })
  }

  /** Whether a row is one the doctor reports, so a caller reads who installed only the tools that get a plan. */
  static readonly isProblem = isProblem

  /** The plans of a whole `notre doctor` read: one per row that is a problem and that this host can actually fix. */
  static readonly plans = (deps: {
    readonly rows: ReadonlyArray<ToolRow>
    readonly managers: ReadonlyArray<PackageManager>
    readonly installers?: ReadonlyMap<string, Installer> | undefined
  }): ReadonlyArray<ToolchainFixPlan> =>
    deps.rows.flatMap(row => {
      if (!isProblem(row)) return []
      const plan = ToolchainFix.plan({ row, managers: deps.managers, installer: deps.installers?.get(row.tool) })
      return Option.isSome(plan) ? [plan.value] : []
    })

  /**
   * The package managers this machine really has, in `preference` order: each name is spawned with `--version`, and only
   * the ones `PATH` resolves come back. A manager that hangs is present (it answered by not being absent), so the check
   * never waits on one for long.
   */
  static readonly managers = (deps: { readonly spawner: ProcessSpawner }): Effect.Effect<ReadonlyArray<PackageManager>> =>
    Effect.map(
      Effect.forEach(
        preference,
        manager =>
          Effect.map(
            Effect.result(
              Effect.scoped(
                Effect.gen(function* () {
                  const handle = yield* deps.spawner.spawn(ChildProcess.make(manager, ['--version'], { stdin: 'ignore', forceKillAfter: '1 second' }))
                  yield* handle.exitCode

                  return true
                }),
              ).pipe(Effect.timeoutOption(probeTimeout)),
            ),
            outcome => (outcome._tag === 'Success' ? true : !isNotFound(outcome.failure)),
          ),
        { concurrency: 4 },
      ),
      found => preference.filter((_, index) => found[index] === true),
    )

  /** One step, run as the argv it is, with its exit code and bounded output back to the caller who approved it. */
  static readonly apply = (deps: {
    readonly spawner: ProcessSpawner
    readonly command: ToolCommand
  }): Effect.Effect<CommandOutcome, PlatformError.PlatformError> => runCommand(deps)
}
