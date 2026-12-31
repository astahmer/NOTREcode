import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { checkoutAbove } from '@notrecode/kernel/checkout'
import { Config, Duration, Effect, FileSystem, Option, Path, Schema, type PlatformError, type Scope } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { type SetupManager, setupManagers, type ToolchainRequirements } from './contracts.ts'

/** The `tools` row of `notre doctor`, in the shape of the doctor's `DoctorFinding`, which the doctor appends as it is. */
export interface ToolsFinding {
  readonly check: 'tools'
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped'
  readonly summary: string
  readonly hint: string | null
}

/**
 * One tool the harness needs on the machine it runs on, and the oldest release that still works. `Toolchain.requirements`
 * below is the one manifest: `notre doctor` reads it, and the fleet holds each of its machines to the same rows instead of
 * keeping a second copy. A version that only lives in a CI workflow (jj's) or in an `engines` field nothing reads cannot answer
 * "is this machine good enough", which is what the floor is for.
 */
export interface ToolRequirement {
  /** The executable name, resolved through `PATH` the way a shell resolves it. */
  readonly tool: string
  /** The oldest release whose behaviour this build relies on. */
  readonly minimum: string
  /** What breaks below the floor, in the user's terms: the reason a below-floor host is a problem, not a policy. */
  readonly why: string
  /** How to raise it through a package manager the machine may already have. Never a script piped into a shell. */
  readonly upgrade: string
  /** `true` for a tool this build cannot run without, `false` for one a machine may simply not use. */
  readonly required: boolean
  /** What makes the tool print its version. Default `--version`. */
  readonly versionArgs?: ReadonlyArray<string> | undefined
}

/** One tool as this machine answered: what it printed, or why there is nothing to compare. */
export interface ToolRow extends ToolRequirement {
  /** `installed` when it answered with a version, `missing` when no executable was found, `unreadable` otherwise. */
  readonly state: 'installed' | 'missing' | 'unreadable'
  /** The version it printed, for example `2.56.0`; `null` when nothing was read. */
  readonly version: string | null
}

/** A floor one project raises above this build's manifest, and the `package.json` field that asks for it. */
interface RaisedFloor {
  /** The oldest release the project works with, `major.minor.patch`. */
  readonly floor: string
  /** The field that asks for it. */
  readonly field: FloorField
}

/** The two `package.json` fields that can raise a floor. */
type FloorField = 'engines.node' | 'packageManager'

/** A `package.json` range this check cannot order, named with the shape that would read instead of guessed at. */
interface UnreadableRange {
  /** The field: `engines.node` or `packageManager`. */
  readonly field: string
  /** What the field says, so the warning quotes the user's own text. */
  readonly value: string
  /** What to write instead, in the user's words: the shape this check reads, not a regular expression. */
  readonly hint: string
}

/**
 * The floors one project raises over this build's manifest: `engines.node` and `packageManager` of the `package.json` the
 * project root carries. A project may only raise a floor — its manifest never talks this build below the version this
 * build's own code relies on — and a range this check cannot order is reported rather than read as a bare minimum.
 */
export interface ProjectFloors {
  /** The `package.json` the floors were read from, so a finding can name the file. */
  readonly file: string
  /** `tool → floor` for the tools it lifts above the manifest; empty when it asks for nothing higher. */
  readonly raised: Readonly<Record<string, RaisedFloor>>
  /** The fields it declares in a shape this check cannot compare, each with the shape to write instead. */
  readonly unreadable: ReadonlyArray<UnreadableRange>
}

/**
 * The two `package.json` fields that ask for a floor. Every other field of a manifest is not this check's business, and
 * `engines` may carry other tools (`pnpm`, `npm`) that this build does not read.
 */
const ManifestFloors = Schema.Struct({
  engines: Schema.optionalKey(Schema.Struct({ node: Schema.optionalKey(Schema.String) })),
  packageManager: Schema.optionalKey(Schema.String),
})

/** The one shape of `engines.node` this check orders: `>=` and a full version. A range is not a floor. */
const atLeast = /^>=\s*(\d+\.\d+\.\d+)$/u

/** `pnpm@x.y.z`, and corepack's `+<integrity>` suffix on the same pin. `^x.y.z` or a bare `x` is not a floor. */
const pnpmPin = /^pnpm@(\d+\.\d+\.\d+)(?:\+.+)?$/u

/** What to write so this check can read a field, in the user's words: the field names itself, so nobody greps a regex. */
const readableShape = {
  'engines.node': 'Write `engines.node` as `>=x.y.z`: the oldest Node this project works with.',
  packageManager: 'Write `packageManager` as `pnpm@x.y.z`: the release this project pins.',
} satisfies Readonly<Record<FloorField, string>>

/** `major.minor.patch` and nothing else: a banner's suffix (`2.43.0.windows.1`) and a leading `v` are not the floor. */
const versionPattern = /(?:^|[^\d.])(\d+\.\d+\.\d+)/u

const defaultVersionArgs: ReadonlyArray<string> = ['--version']

/** `a`, `a and b`, `a, b and c`: how a person reads a list in a sentence. */
const joinList = (items: ReadonlyArray<string>): string => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`)

const partsOf = (version: string): ReadonlyArray<number> =>
  version
    .split('.')
    .slice(0, 3)
    .map(part => {
      const digits = /^\d+/u.exec(part)?.[0]
      return digits === undefined ? 0 : Number(digits)
    })

type RowStatus = 'met' | 'below' | 'missing' | 'unreadable'

const statusOf = (row: ToolRow): RowStatus => {
  if (row.state === 'missing') return 'missing'
  if (row.state === 'unreadable' || row.version === null) return 'unreadable'
  return Toolchain.compareVersions(row.version, row.minimum) < 0 ? 'below' : 'met'
}

const isProblem = (row: ToolRow): boolean => {
  const status = statusOf(row)
  if (status === 'met') return false
  // A tool a machine may simply not use, absent, is not a problem: the summary says so and `worst` stays down.
  return !(status === 'missing' && !row.required)
}

const describe = (row: ToolRow, project?: ProjectFloors | undefined): string => {
  const status = statusOf(row)
  if (status === 'below') {
    const raised = raisedFor(row, project)
    return `${row.tool} ${row.version ?? ''} is below ${row.minimum}${raised === null ? '' : `, the floor package.json ${raised.field} raises`}`
  }
  if (status === 'missing') return `${row.tool} is not installed`
  return `${row.tool} did not print a version`
}

const absentOptional = (row: ToolRow): boolean => statusOf(row) === 'missing' && !row.required

/**
 * The floors one manifest asks for, decoded once at the boundary: the tools it lifts above this build's own floors, and
 * the fields it writes in a shape this check cannot order. `none` when the manifest names no floor at all, and for input
 * that is not an object — a `package.json` this check cannot read is no floor, not a version.
 */
const floorsIn = (deps: { readonly file: string; readonly manifest: unknown }): Option.Option<ProjectFloors> => {
  const manifest = Option.getOrUndefined(Schema.decodeUnknownOption(ManifestFloors)(deps.manifest))
  if (manifest === undefined) return Option.none()
  const raised: Record<string, RaisedFloor> = {}
  const unreadable: Array<UnreadableRange> = []
  const ask = (tool: string, field: FloorField, value: string | undefined, pattern: RegExp): void => {
    if (value === undefined) return
    const floor = pattern.exec(value)?.[1]
    if (floor === undefined) {
      unreadable.push({ field, value, hint: readableShape[field] })
      return
    }
    // Only a floor above the manifest's is a raise: a project never talks this build below what its own code relies on.
    const minimum = Toolchain.requirements.find(requirement => requirement.tool === tool)?.minimum
    if (minimum !== undefined && Toolchain.compareVersions(floor, minimum) > 0) raised[tool] = { floor, field }
  }
  ask('node', 'engines.node', manifest.engines?.node, atLeast)
  // Another manager's pin says nothing about pnpm: a yarn or bun project has no pnpm floor to raise.
  ask('pnpm', 'packageManager', manifest.packageManager?.startsWith('pnpm@') === true ? manifest.packageManager : undefined, pnpmPin)
  if (Object.keys(raised).length === 0 && unreadable.length === 0) return Option.none()
  return Option.some({ file: deps.file, raised, unreadable })
}

/**
 * The floors the project root carries in its `package.json`, read through the `FileSystem` this process has: a project
 * that pins no floor, or has no manifest, answers `none` and the manifest decides alone.
 */
const readProjectFloors = Effect.fn('toolchain read project floors')(function* (deps: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly project: string
}) {
  const file = deps.path.join(deps.project, 'package.json')
  if (!(yield* deps.fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return Option.none<ProjectFloors>()
  const text = yield* deps.fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

  return floorsIn({ file, manifest: Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text)) })
})

/**
 * The floors the project this runtime acts on raises: the boot hands its project folder to the plugin and the doctor,
 * so neither asks the caller for a path. No project, or a host without a file service (a Worker, a browser), answers no
 * project floors, and the manifest decides alone.
 */
const projectFloorsAt = Effect.fn('toolchain project floors')(function* (project: string | null | undefined) {
  if (project === undefined || project === null) return Option.none<ProjectFloors>()
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path)) return Option.none<ProjectFloors>()
  return yield* readProjectFloors({ fs: fs.value, path: path.value, project })
})

/** The manifest with a project's floors applied: a floor raises a row's minimum, and never lowers one. */
const withProjectFloors = (requirements: ReadonlyArray<ToolRequirement>, floors: Option.Option<ProjectFloors>): ReadonlyArray<ToolRequirement> =>
  Option.match(floors, {
    onNone: () => requirements,
    onSome: project =>
      requirements.map(requirement => {
        const raised = project.raised[requirement.tool]
        return raised === undefined || Toolchain.compareVersions(raised.floor, requirement.minimum) <= 0
          ? requirement
          : { ...requirement, minimum: raised.floor }
      }),
  })

/**
 * How a finding names the floor a project raised for one row: `package.json engines.node`, short enough for a one-line
 * summary, with the file's full path going in the hint. `null` when this row's floor is the manifest's own.
 */
const raisedFor = (row: ToolRequirement, project: ProjectFloors | undefined): RaisedFloor | null => {
  if (project === undefined) return null
  const raised = project.raised[row.tool]
  return raised !== undefined && raised.floor === row.minimum ? raised : null
}

/** A field a project declares in a range this check cannot order, phrased for the summary: what to change comes next. */
const unreadableSummary = (range: UnreadableRange): string => `package.json \`${range.field}\` \`${range.value}\` is a range this check cannot read`

/** A process that did not print a version within this long is not the tool's version: it hangs, and the check moves on. */
const probeTimeout = Duration.seconds(5)

/** One executable's output, bounded: a version banner is a line, and a tool that prints megabytes is not answering. */
const maxBannerBytes = 4096

/** Whether a spawn failed because nothing by that name is on `PATH`, which is a missing tool and not a broken one. */
const isNotFound = (error: PlatformError.PlatformError): boolean => error.reason._tag === 'NotFound'

/** The process service as `Effect.serviceOption` hands it out: the shape, not the class that names it. */
type ProcessSpawner = ChildProcessSpawner.ChildProcessSpawner['Service']

/**
 * A directory with no `package.json` above it, where a probe asks the tool the machine has. Some tools answer
 * `--version` per directory: pnpm's `manage-package-manager-versions` re-executes the `packageManager` the cwd pins,
 * downloading it when the machine has another release, so a probe that inherited the caller's cwd read the project
 * `notre doctor` was started in (a reporter's Mac answered the shim's own `12.0.0`, a scratch project pinning `12.9.0`
 * answered `12.9.0`) instead of the `12.23.0` on the machine. `none` only on a host with no file service, which has no
 * toolchain to read either.
 */
const scratchDirectory: Effect.Effect<Option.Option<string>, never, Scope.Scope> = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem)
  if (Option.isNone(fileSystem)) return Option.none<string>()
  return yield* fileSystem.value.makeTempDirectoryScoped({ prefix: 'notrecode-toolchain-' }).pipe(
    Effect.map(Option.some),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
})

/** What one run of an executable printed, its exit code included; `none` when it did not answer within `probeTimeout`. */
const printed = (spawner: ProcessSpawner, executable: string, args: ReadonlyArray<string>, cwd: Option.Option<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        // Never a shell: the executable and its arguments go through as they are, from a directory that pins nothing.
        ChildProcess.make(executable, args, {
          stdin: 'ignore',
          forceKillAfter: '1 second',
          cwd: Option.getOrUndefined(cwd),
        }),
      )
      const out = boundedOutput({ maxBytes: maxBannerBytes })
      const [exitCode, stdout] = yield* Effect.all([handle.exitCode, out.capture(handle.stdout), out.capture(handle.stderr).pipe(Effect.ignore)], {
        concurrency: 'unbounded',
      })

      return { exitCode: Number(exitCode), stdout }
    }),
  ).pipe(Effect.timeoutOption(probeTimeout))

const probe = (spawner: ProcessSpawner, requirement: ToolRequirement, cwd: Option.Option<string>): Effect.Effect<ToolRow> => {
  const attempt = printed(spawner, requirement.tool, requirement.versionArgs ?? defaultVersionArgs, cwd)
  return Effect.map(Effect.result(attempt), (outcome): ToolRow => {
    if (outcome._tag === 'Failure') return { ...requirement, state: isNotFound(outcome.failure) ? 'missing' : 'unreadable', version: null }
    const printed = outcome.success
    if (Option.isNone(printed)) return { ...requirement, state: 'unreadable', version: null }
    const version = printed.value.exitCode === 0 ? Option.getOrNull(Toolchain.parseVersion(printed.value.stdout)) : null
    return { ...requirement, state: version === null ? 'unreadable' : 'installed', version }
  })
}

const runsFromCheckout = Effect.gen(function* () {
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)
  if (Option.isNone(fs) || Option.isNone(path)) return false
  const start = yield* path.value.fromFileUrl(new URL('.', import.meta.url)).pipe(Effect.option)
  if (Option.isNone(start)) return false
  const checkout = yield* checkoutAbove(start.value).pipe(Effect.provideService(FileSystem.FileSystem, fs.value), Effect.provideService(Path.Path, path.value))

  return Option.isSome(checkout)
})

/** What each manager prints its global program folder with: npm names the prefix, whose `bin` holds the programs. */
const globalBinArgs = {
  npm: ['prefix', '-g'],
  pnpm: ['bin', '-g'],
  bun: ['pm', 'bin', '-g'],
} as const satisfies Record<SetupManager, ReadonlyArray<string>>

/** One of those managers on this machine: its version, the folder its programs land in, and whether a shell would find them. */
export interface PackageManagerRow {
  readonly id: SetupManager
  /** What it printed for `--version`; null when it printed none, which offers no command. */
  readonly version: string | null
  /** The folder a global install puts its program in, as the manager printed it; null when it printed none. */
  readonly binDir: string | null
  /** This server's `PATH` reaches that folder, so a program installed there is found without restarting anything. */
  readonly onPath: boolean
}

/** The last line a manager printed that is not blank: `npm prefix -g` and `pnpm bin -g` answer one path. */
const saidPath = (output: string): string | undefined =>
  output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .at(-1)

const withoutTrailingSlash = (directory: string) => (directory.length > 1 ? directory.replace(/\/+$/u, '') : directory)

/**
 * This process's `PATH` entries, resolved the way a shell resolves them: what a program installed into one of them is
 * found by, and what the setup card holds a package manager to before it offers its command.
 */
const pathDirectories: Effect.Effect<ReadonlySet<string>> = Effect.gen(function* () {
  const path = yield* Effect.serviceOption(Path.Path)
  const value = Option.getOrElse(() => '')(yield* Effect.orElseSucceed(Config.option(Config.String('PATH')), () => Option.none<string>()))
  const separator = Option.match(path, { onNone: () => ':', onSome: resolved => (resolved.sep === '\\' ? ';' : ':') })

  return new Set(
    value
      .split(separator)
      .filter(entry => entry !== '')
      .map(entry => withoutTrailingSlash(Option.match(path, { onNone: () => entry, onSome: resolved => resolved.resolve(entry) }))),
  )
})

/**
 * The developer tools notrecode drives on a host, and how it reads and judges them. `requirements` is the one manifest;
 * `read` answers the `tools` finding every channel prints for `notre doctor` (golden rule 3).
 */
export class Toolchain {
  static readonly forInstallation = (deps: {
    readonly requirements: ReadonlyArray<ToolRequirement>
    readonly checkout: boolean
  }): ReadonlyArray<ToolRequirement> =>
    deps.checkout ? deps.requirements : deps.requirements.map(row => (row.tool === 'node' ? row : { ...row, required: false }))

  /** The floors of the tools notrecode drives: node and pnpm to build and start it, git and jj to do the work. */
  static readonly requirements: ReadonlyArray<ToolRequirement> = [
    {
      tool: 'node',
      minimum: '24.22.3',
      required: true,
      why: 'Node 24 runs a `.ts` file directly and answers `node --run`, which is how this repository builds and boots; before 24.22.3, on macOS, a server that closes a new connection ends the process that dialed it (undici 6075)',
      upgrade: 'Install Node 24 with fnm (`.node-version` pins it), or upgrade it through this machine’s package manager (`brew upgrade node`).',
    },
    {
      tool: 'pnpm',
      minimum: '12.23.0',
      required: true,
      why: 'the workspace needs pnpm 12 (`catalog:`, `verifyDepsBeforeRun`), and this check reads the first `pnpm` on `PATH`, the binary a shell would run: `packageManager` only re-executes the pinned release inside a project, so `pnpm --version` can print a newer version while the stale binary in front of it still has to go',
      upgrade:
        'Put the pinned release first on `PATH`: `corepack install -g pnpm@12.23.0`, upgrade pnpm through this machine’s package manager (`brew upgrade pnpm`), or `pnpm self-update` if that is how this variant is replaced.',
    },
    {
      tool: 'git',
      minimum: '2.45.0',
      required: false,
      why: 'agents run git in a user’s repository: `git cherry-pick --empty` and `git am --empty` are Git 2.45, and a fleet host on 2.43 stopped on the first',
      upgrade: 'Upgrade git through this machine’s package manager (`brew upgrade git`, `apt-get install --only-upgrade git`, `nix profile upgrade git`).',
    },
    {
      tool: 'jj',
      minimum: '0.46.0',
      required: false,
      why: '`jj rebase -s/-d`, `jj workspace add` and `jj file list` as the workspace plugin runs them; 0.46 is the release its tests drive',
      upgrade: 'Upgrade jj through this machine’s package manager (`brew upgrade jj`), `cargo install --locked jj-cli`, or the release tarball.',
    },
  ]

  /**
   * The version a tool printed, from the first `major.minor.patch` in its output: `git version 2.43.0.windows.1`,
   * `v24.11.1` and `jj 0.46.0` all answer the same shape. None when the output holds no version, which is a tool that
   * did not answer rather than a tool that is old.
   */
  static readonly parseVersion = (output: string): Option.Option<string> => Option.fromUndefinedOr(versionPattern.exec(output)?.[1])

  /**
   * Which of two versions is newer, numerically: `10.0.0` is newer than `9.9.9`, and `0.10.0` newer than `0.9.0`,
   * because a minor is a number and not a digit. A negative number, zero or a positive number, like a comparator.
   */
  static readonly compareVersions = (left: string, right: string): number => {
    const [leftParts, rightParts] = [partsOf(left), partsOf(right)]
    for (const index of [0, 1, 2]) {
      const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
      if (difference !== 0) return difference
    }
    return 0
  }

  /**
   * The floors a project's `package.json` raises over this build's manifest: `engines.node` (`>=x.y.z`) for node and
   * `packageManager` (`pnpm@x.y.z`) for pnpm, decoded once at the boundary. `none` when the manifest names no floor, and
   * a field written in a range this check cannot order comes back under `unreadable` instead of as a guessed minimum.
   */
  static readonly projectFloors = (deps: { readonly file: string; readonly manifest: unknown }): Option.Option<ProjectFloors> => floorsIn(deps)

  /**
   * The rows this machine is held to: the manifest, relaxed off a checkout, with the floors the project this runtime acts on
   * raises. Reads one `package.json` and spawns nothing, so `toolchain.requirements` and the `tools` check read the same
   * table.
   */
  static readonly effective = (deps: {
    readonly project?: string | null | undefined
    readonly requirements?: ReadonlyArray<ToolRequirement> | undefined
    readonly checkout?: boolean | undefined
  }): Effect.Effect<{ readonly floors: Option.Option<ProjectFloors>; readonly requirements: ReadonlyArray<ToolRequirement> }> =>
    Effect.gen(function* () {
      const floors = yield* projectFloorsAt(deps.project)
      const checkout = deps.checkout ?? (yield* runsFromCheckout)

      const requirements = withProjectFloors(Toolchain.forInstallation({ requirements: deps.requirements ?? Toolchain.requirements, checkout }), floors)
      return { floors, requirements }
    })

  /** Whether a row meets its floor, is below it, is absent, or printed no version. */
  static readonly statusOf = statusOf

  /**
   * Each requirement probed with its own `--version`, four at a time, from a scratch directory that pins no
   * `packageManager`, so the answer is the tool this machine has and never the project the caller stands in.
   */
  static readonly probe = (deps: {
    readonly spawner: ProcessSpawner
    readonly requirements: ReadonlyArray<ToolRequirement>
  }): Effect.Effect<ReadonlyArray<ToolRow>> =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* scratchDirectory
        return yield* Effect.forEach(deps.requirements, requirement => probe(deps.spawner, requirement, cwd), { concurrency: 4 })
      }),
    )

  /**
   * Each setup package manager this machine has, in `setupManagers` order, with the folder its global programs land in and
   * whether this server's `PATH` reaches it. A manager that is absent is left out; one whose programs this server cannot
   * find is kept, marked `onPath: false`, so a card can say why it offers no command instead of hiding the reason.
   */
  static readonly packageManagers = (deps: {
    readonly spawner: ProcessSpawner
    /** The executables a card installs: each answers which manager put it there, so a re-run offers that one first. */
    readonly bins?: ReadonlyArray<string> | undefined
  }): Effect.Effect<
    {
      readonly managers: ReadonlyArray<PackageManagerRow>
      readonly installedBy: Readonly<Record<string, SetupManager | null>>
    },
    never,
    FileSystem.FileSystem
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* scratchDirectory
        const found = yield* Effect.forEach(
          setupManagers,
          tool =>
            Effect.map(
              probe(deps.spawner, { tool, minimum: '0.0.0', required: false, why: 'a package manager a setup step may install with', upgrade: '' }, cwd),
              row => ({ id: tool, row }),
            ),
          { concurrency: 3 },
        )
        const directories = yield* pathDirectories

        const managers = yield* Effect.forEach(
          found.filter(({ row }) => row.state === 'installed'),
          ({ id, row }) =>
            Effect.gen(function* () {
              const answered = yield* printed(deps.spawner, id, globalBinArgs[id], cwd).pipe(Effect.orElseSucceed(() => Option.none()))
              const said = Option.flatMap(answered, out => (out.exitCode === 0 ? Option.fromUndefinedOr(saidPath(out.stdout)) : Option.none<string>()))
              const binDir = Option.getOrNull(Option.map(said, directory => (id === 'npm' ? `${withoutTrailingSlash(directory)}/bin` : directory)))

              return {
                id,
                version: row.version,
                binDir,
                // A manager that named no folder is not offered: nothing says where its programs land.
                onPath: binDir !== null && directories.has(withoutTrailingSlash(binDir)),
              } satisfies PackageManagerRow
            }),
          { concurrency: 3 },
        )
        const fs = yield* FileSystem.FileSystem
        // Whose global folder holds each executable an install would write: the first manager that has it there.
        const installedBy: Record<string, SetupManager | null> = {}
        for (const bin of deps.bins ?? []) {
          installedBy[bin] = yield* Effect.forEach(managers, manager =>
            manager.binDir === null
              ? Effect.succeed(null)
              : Effect.map(fs.exists(`${withoutTrailingSlash(manager.binDir)}/${bin}`).pipe(Effect.orElseSucceed(() => false)), there =>
                  there ? manager.id : null,
                ),
          ).pipe(Effect.map(found => found.find(id => id !== null) ?? null))
        }

        return { managers, installedBy }
      }),
    )

  /** `toolchain.requirements`: the effective rows, each naming the `package.json` field that raised it. */
  static readonly table = (deps: { readonly project?: string | null | undefined }): Effect.Effect<ToolchainRequirements> =>
    Effect.map(Toolchain.effective(deps), effective => {
      const project = Option.getOrUndefined(effective.floors)
      return {
        projectFile: project?.file ?? null,
        requirements: effective.requirements.map(requirement => ({
          tool: requirement.tool,
          minimum: requirement.minimum,
          required: requirement.required,
          why: requirement.why,
          upgrade: requirement.upgrade,
          raisedBy: raisedFor(requirement, project)?.field ?? null,
        })),
        unreadable: (project?.unreadable ?? []).map(range => ({ field: range.field, value: range.value, hint: range.hint })),
      }
    })

  /**
   * The `tools` finding of a report, from the rows a machine answered: `ok` when every tool that matters meets its
   * floor, `fail` when one this build needs is missing or old, `warn` for an optional one. Each problem's hint names the
   * reason the floor exists and the upgrade path, because a version warning with no next step is a dead end (AGENTS.md
   * 4).
   */
  static readonly finding = (rows: ReadonlyArray<ToolRow>, project?: ProjectFloors | undefined): ToolsFinding => {
    const problems = rows.filter(isProblem)
    const raised = project === undefined ? [] : Object.entries(project.raised)
    const unreadable = project?.unreadable ?? []
    const notes = unreadable.map(range => `${project?.file ?? 'package.json'} ${range.field} \`${range.value}\`: ${range.hint}`)
    if (problems.length === 0) {
      const recent = rows.filter(row => statusOf(row) === 'met').map(row => `${row.tool} ${row.version ?? ''}`)
      const absent = rows.filter(absentOptional).map(row => `${row.tool} is not installed`)
      const lifted =
        raised.length === 0 ? '' : ` (package.json raises ${joinList(raised.map(([tool, floor]) => `${tool} to ${floor.floor} via ${floor.field}`))})`
      const unread = unreadable.length === 0 ? '' : ` (${unreadable.map(unreadableSummary).join(', ')})`
      const said = `${joinList(recent)} meet the minimums this build needs${lifted}${unread}`
      const summary = absent.length === 0 ? said : `${said} (${absent.join(', ')})`
      // A range this check cannot order is a warning even when every row it could read is met: silence would read as ok.
      return unreadable.length === 0
        ? { check: 'tools', status: 'ok', summary, hint: null }
        : { check: 'tools', status: 'warn', summary, hint: notes.join('\n') }
    }
    const hints = problems.map(row => {
      const floorRaised = raisedFor(row, project)
      if (statusOf(row) === 'unreadable')
        return `${row.tool}: run \`${row.tool} ${(row.versionArgs ?? defaultVersionArgs).join(' ')}\` by hand: it must exit 0 and print a version. ${row.why}`
      return floorRaised === null || project === undefined
        ? `${row.tool}: ${row.why} → ${row.upgrade}`
        : `${row.tool}: ${project.file} \`${floorRaised.field}\` raises the floor to ${floorRaised.floor}. ${row.why} → ${row.upgrade}`
    })
    return {
      check: 'tools',
      status: problems.some(row => row.required) ? 'fail' : 'warn',
      summary: joinList(problems.map(row => describe(row, project))),
      hint: [...hints, ...notes].join('\n'),
    }
  }

  /**
   * The `tools` finding of this machine: each manifest row probed with its own `--version`, four at a time, from a
   * scratch directory that pins no `packageManager`, so the answer is the tool this machine has and never the project
   * `notre doctor` was started in. Each row is held to the higher of the manifest's floor and the one the project this
   * runtime acts on raises in its `package.json`. A host with no process service (a Worker, a browser, the workerd
   * deployment) answers `skipped` instead of calling every tool missing: the toolchain there is baked into the image or
   * absent, and there is nothing to upgrade at runtime.
   */
  static readonly read = (deps: {
    readonly spawner: Option.Option<ProcessSpawner>
    readonly project?: string | null | undefined
    readonly requirements?: ReadonlyArray<ToolRequirement> | undefined
    readonly checkout?: boolean | undefined
  }): Effect.Effect<ToolsFinding> =>
    Option.match(deps.spawner, {
      onNone: () =>
        Effect.succeed({
          check: 'tools',
          status: 'skipped' as const,
          summary: 'this machine cannot spawn a process, so installed tool versions are not read',
          hint: null,
        }),
      onSome: spawner =>
        Effect.gen(function* () {
          const effective = yield* Toolchain.effective(deps)
          const rows = yield* Toolchain.probe({ spawner, requirements: effective.requirements })

          return Toolchain.finding(rows, Option.getOrUndefined(effective.floors))
        }),
    })
}
