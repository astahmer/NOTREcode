import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** One tool this installation drives on its machine, held to the floor that applies here. */
const ToolchainRequirement = Schema.Struct({
  tool: Schema.String,
  minimum: Schema.String,
  required: Schema.Boolean,
  why: Schema.String,
  upgrade: Schema.String,
  /** The `package.json` field that raised `minimum` above this build's own floor; null when the floor is the build's. */
  raisedBy: Schema.NullOr(Schema.Literals(['engines.node', 'packageManager'])),
})

/** A `package.json` field written as a range this table cannot order, with the shape that would read. */
const UnreadableFloor = Schema.Struct({
  field: Schema.String,
  value: Schema.String,
  hint: Schema.String,
})

export const ToolchainRequirements = Schema.Struct({
  /** The project `package.json` that raised a floor or wrote an unreadable one; null when the build's floors apply alone. */
  projectFile: Schema.NullOr(Schema.String),
  requirements: Schema.Array(ToolchainRequirement),
  unreadable: Schema.Array(UnreadableFloor),
})
export type ToolchainRequirements = typeof ToolchainRequirements.Type

/** A package manager a host may have, in the order this build prefers them: a nix host first, a Windows host last. */
export const PackageManagerName = Schema.Literals(['nix', 'brew', 'corepack', 'fnm', 'volta', 'cargo', 'apt-get', 'dnf', 'pacman', 'winget'])

/** One tool as this host answered its `--version`. */
const ProbedTool = Schema.Struct({
  tool: Schema.String,
  minimum: Schema.String,
  required: Schema.Boolean,
  /** What it printed, `major.minor.patch`; null when it is absent or printed none. */
  version: Schema.NullOr(Schema.String),
  status: Schema.Literals(['met', 'below', 'missing', 'unreadable']),
})

/** One way to raise a tool: an argv, never a shell string. */
const FixStep = Schema.Struct({
  manager: PackageManagerName,
  command: Schema.Array(Schema.String),
  /** The manager writes the system tree: this build never runs it, and names the command to run with `sudo` yourself. */
  needsRoot: Schema.Boolean,
  note: Schema.String,
})

/** The manager toolchain.upgrade runs by default for one tool, and why that one. */
const StepChoice = Schema.Struct({
  manager: PackageManagerName,
  /** `installer`: the manager that installed the tool on PATH. `preference`: nothing said who did, or it cannot raise it here. */
  basis: Schema.Literals(['installer', 'preference']),
  /** The executable PATH resolves, links followed; null when the tool is absent. */
  path: Schema.NullOr(Schema.String),
  why: Schema.String,
})

/** Every step this host's managers offer for one tool that is missing or below its floor: the chosen one first. */
const FixPlan = Schema.Struct({
  tool: Schema.String,
  minimum: Schema.String,
  state: Schema.Literals(['below', 'missing']),
  choice: StepChoice,
  steps: Schema.Array(FixStep),
  /** The probe that reads the tool again afterwards: the argv `notre doctor` runs. */
  recheck: Schema.Array(Schema.String),
})

export const ToolchainPlan = Schema.Struct({
  /** This host cannot spawn a process (a Worker, a browser): nothing was read and nothing can be raised. */
  skipped: Schema.Boolean,
  managers: Schema.Array(PackageManagerName),
  tools: Schema.Array(ProbedTool),
  plans: Schema.Array(FixPlan),
  /** Whether toolchain.upgrade may run a step here (the toolchain built-in's `toolchainUpgrade` setting); otherwise it only previews. */
  upgrades: Schema.Boolean,
})
export type ToolchainPlan = typeof ToolchainPlan.Type

export const ToolchainUpgrade = Schema.Struct({
  tool: Schema.String,
  minimum: Schema.String,
  /** The version before the step; null when the tool was absent. */
  before: Schema.NullOr(Schema.String),
  step: FixStep,
  /** Why this step's manager: the one that installed the tool, the fixed order's first, or the one `manager` named. */
  why: Schema.String,
  /** The step ran. False is a preview: nothing on the host changed. */
  applied: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  /** The version read again after the step (the one before, for a preview). */
  after: Schema.NullOr(Schema.String),
  /** `after` meets `minimum`: the proof, never the exit code alone. */
  met: Schema.Boolean,
  /** The last lines the manager printed when the step did not raise the tool; empty otherwise. */
  output: Schema.String,
  next: Schema.String,
})
export type ToolchainUpgrade = typeof ToolchainUpgrade.Type

/** Why toolchain.upgrade ran nothing, with the next step in the user's words. */
export class ToolchainUpgradeRefused extends Schema.TaggedError<ToolchainUpgradeRefused>()('ToolchainUpgradeRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The package managers a setup step's command may be written for, in the order its card offers them. Not the system
 * managers `PackageManagerName` lists: one of these installs a command-line tool for the person, not a package on the host.
 */
export const setupManagers = ['npm', 'pnpm', 'bun'] as const

export type SetupManager = (typeof setupManagers)[number]

const SetupManagerName = Schema.Literals(setupManagers)

/** One of them on this host: what it printed, where its programs land, and whether this server's `PATH` reaches there. */
const SetupPackageManager = Schema.Struct({
  id: SetupManagerName,
  /** What it printed for `--version`; null when it printed none. */
  version: Schema.NullOr(Schema.String),
  /** The folder a global install puts its program in, as it printed it; null when it printed none. */
  binDir: Schema.NullOr(Schema.String),
  /** This server's `PATH` reaches `binDir`: a program installed there is found without restarting anything. */
  onPath: Schema.Boolean,
})

const ToolchainPackageManagers = Schema.Struct({
  /** The ones this host has, in `setupManagers` order; a manager that is absent is left out. */
  managers: Schema.Array(SetupPackageManager),
  /**
   * Which of the asked executables a manager already installed, by executable name: the manager whose global folder holds
   * it, else null. It says whose command a setup card should show first, so re-running a step offers the manager that
   * wrote the tool rather than npm.
   */
  installedBy: Schema.Record(Schema.String, Schema.NullOr(SetupManagerName)),
  /** This host cannot spawn a process (a Worker, a browser), so nothing was read. */
  skipped: Schema.Boolean,
})

export const toolchainPackageManagers = defineOperation({
  id: 'toolchain.packageManagers',
  kind: 'query',
  exposure: ['default'],
  description:
    'The package managers a setup step can install a command-line tool with on this machine (npm, pnpm, bun), each with the version it printed, the folder its global programs land in and whether this server’s PATH reaches that folder, which decides whether a tool it installs is found without a restart. A manager that is not installed is left out. Runs `--version` and one global-folder query per manager, nothing else. Reads only.',
  input: Schema.Struct({
    bins: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(16))).annotate({
      description: 'The executables a setup step installs, as their manager names them: each answers which manager put it there.',
    }),
  }),
  output: ToolchainPackageManagers,
})

export const toolchainRequirements = defineOperation({
  id: 'toolchain.requirements',
  kind: 'query',
  exposure: ['default'],
  description:
    "The developer tools this installation drives on its machine (node, pnpm, git, jj): for each, the oldest version it works with, whether it is required, why, and how to update it, after the floors the project's package.json raises (`engines.node` as `>=x.y.z`, `packageManager` as `pnpm@x.y.z`). The table `notre doctor`'s tools check holds this machine to. Spawns nothing. Reads only.",
  input: Schema.Struct({}),
  output: ToolchainRequirements,
})

export const toolchainPlan = defineOperation({
  id: 'toolchain.plan',
  kind: 'query',
  exposure: ['default'],
  description:
    "Reads each developer tool's version on this machine (the rows of toolchain.requirements, each run with its own --version) and which package managers it has, then for every tool that is missing or below its floor the commands those managers would run to update it: argv only, never a shell or a downloaded script, with the steps that need root marked. Each plan names the manager `toolchain.upgrade` would pick and why: the one that installed the tool on PATH (read from the executable's real path, or the system manager's owner query), else the first in a fixed order. Runs version and owner probes only. Reads only.",
  input: Schema.Struct({}),
  output: ToolchainPlan,
})

export const toolchainUpgrade = defineOperation({
  id: 'toolchain.upgrade',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Updates one developer tool (node, pnpm, git, jj) to at least the floor toolchain.requirements names, through a package manager this machine already has: the manager toolchain.plan chose (the one that installed the tool, else the first in a fixed order that needs no root), or the one `manager` names. Never runs a shell, a downloaded script or sudo: a step that writes the system tree is refused with the command to run yourself. Without `apply` it previews the step and changes nothing; with it, and once this installation enables `toolchain.toolchainUpgrade`, it runs the step and proves the result by reading the version again. A person at this installation runs it: agents and remote callers are refused. Runs only when the person asked.',
  input: Schema.Struct({
    tool: Schema.NonEmptyString.annotate({ description: 'The tool to update, as `notre toolchain requirements` lists it: node, pnpm, git or jj.' }),
    manager: Schema.optionalKey(PackageManagerName).annotate({
      description:
        'The package manager to update it with; default the one toolchain.plan chose: the one that installed the tool, else the first that needs no root.',
    }),
    apply: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Run the step; without it this is a preview that changes nothing.' }),
  }),
  output: ToolchainUpgrade,
  error: ToolchainUpgradeRefused,
})
