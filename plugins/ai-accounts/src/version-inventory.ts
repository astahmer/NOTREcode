import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Config, Effect, FileSystem, Option, Path, PlatformError } from 'effect'
import { HttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { AiAccountsOptions } from './options.ts'
import { HarnessInventoryUnavailable, type VersionRow } from './version-contract.ts'
import type { CachedProbe, ProbeStore } from './version-probe-store.ts'
import { boundedText, makeVersionRegistry, type Registry } from './version-registry.ts'

export type Provider = VersionRow['provider']

/** The read side of the inventory, and the one signal an update asks it for: is a CLI being run right now. */
export interface HarnessInventory {
  readonly read: (input: {
    readonly refresh?: boolean | undefined
    readonly providers?: ReadonlyArray<Provider> | undefined
  }) => Effect.Effect<ReadonlyArray<VersionRow>, HarnessInventoryUnavailable, Kernel>
  readonly busy: (provider: Provider) => boolean
  /**
   * The rows with every cached result dropped: what an update asks after it ran an installer, because exit 0 alone is not
   * success and the new `--version` is the one answer nothing may overrule.
   */
  readonly fresh: (input: {
    readonly providers?: ReadonlyArray<Provider> | undefined
    readonly refresh?: boolean | undefined
  }) => Effect.Effect<ReadonlyArray<VersionRow>, HarnessInventoryUnavailable, Kernel>
}

/**
 * One harness CLI to inventory: the executable the runtime uses by default, the version banner it prints, and the
 * registry package an update would come from when that is evidenced. `label` is the alternative spellings its
 * `--version` line may prefix (`codex-cli 0.159.2`), matched case-insensitively.
 */
export interface HarnessAdapter {
  readonly provider: Provider
  readonly executable: string
  /** The `agent-runtimes` protocol this CLI serves: a configured runtime for it decides the executable, args included. */
  readonly protocol: string
  readonly label: string
  /** Listed only when found: the plan registers Gemini and Cursor on request, so an absent one is not a missing row. */
  readonly optional?: boolean
  readonly registry?: Registry
}

export const harnessAdapters: ReadonlyArray<HarnessAdapter> = [
  {
    provider: 'claude',
    executable: 'claude',
    protocol: 'claude-code',
    label: 'Claude Code',
    registry: { kind: 'npm', pkg: '@anthropic-ai/claude-code' },
  },
  { provider: 'codex', executable: 'codex', protocol: 'codex', label: 'codex-cli|codex', registry: { kind: 'npm', pkg: '@openai/codex' } },
  { provider: 'opencode', executable: 'opencode', protocol: 'opencode', label: 'opencode', registry: { kind: 'npm', pkg: 'opencode-ai' } },
  {
    provider: 'copilot',
    executable: 'copilot',
    protocol: 'copilot',
    label: 'GitHub Copilot CLI|copilot',
    registry: { kind: 'npm', pkg: '@github/copilot' },
  },
  { provider: 'vibe', executable: 'vibe', protocol: 'vibe', label: 'Mistral Vibe|vibe', registry: { kind: 'pypi', pkg: 'mistral-vibe' } },
  {
    provider: 'gemini',
    executable: 'gemini',
    protocol: 'gemini',
    label: 'Gemini CLI|gemini',
    optional: true,
    registry: { kind: 'npm', pkg: '@google/gemini-cli' },
  },
  // The plan's `agent` CLI; `cursor --version` identifies the editor, so only the agent binary counts.
  { provider: 'cursor', executable: 'cursor-agent', protocol: 'cursor-agent', label: 'Cursor Agent|cursor-agent', optional: true },
]

/** SemVer 2.0.0, prerelease and build metadata included: a prerelease is a valid installed version, not an unknown one. */
const semver =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
/** Cursor's calendar build (`2026.11.22-e9042b2`), which no semver grammar accepts. */
const calendarVersion = /^20\d{2}\.\d{1,2}\.\d{1,2}-[0-9a-f]{6,}$/u

/**
 * The version a CLI prints. A banner is `<label> <version>` or the version alone, sometimes followed by trailing
 * punctuation (`GitHub Copilot CLI 1.0.98.`) or a parenthetical (`2.1.314 (Claude Code)`); later lines are hints
 * (`Run 'copilot version' …`). Only a line matching the adapter's own banner counts, so an unrelated version in a
 * wrapper's output never becomes the installed one; an unrecognized grammar stays `parse-failed` plus raw output.
 */
const parseVersion = (adapter: HarnessAdapter, text: string) => {
  const linePattern = new RegExp(`^(?:(?:${adapter.label})\\s+)?v?(\\d[0-9A-Za-z.!+-]{0,79}?)(?:\\s+\\([^)]{1,40}\\))?\\.?$`, 'iu')
  for (const line of text.split('\n')) {
    const rawVersion = line.trim()
    if (rawVersion.length === 0) continue
    const version = linePattern.exec(rawVersion)?.[1]
    if (version === undefined) continue
    if (adapter.provider === 'cursor' && calendarVersion.test(version)) return { version, rawVersion, versionKind: 'calendar' } as const
    if (semver.test(version)) return { version, rawVersion, versionKind: 'semver' } as const
  }
}

/** Which of two dotted versions is newer, by number (`0.10.0` after `0.9.0`): negative, zero or positive. */
const compareVersions = (left: string, right: string) => {
  const [leftParts, rightParts] = [left, right].map(version => version.split(/[.-]/u).slice(0, 3).map(Number))
  for (const index of [0, 1, 2]) {
    const difference = (leftParts?.[index] ?? 0) - (rightParts?.[index] ?? 0)
    if (Number.isFinite(difference) && difference !== 0) return difference
  }
  return 0
}

/**
 * The installed version against the ones its runtime's output was recorded on (plans/work/runtime-hardening.md R2): past
 * the newest or before the oldest names that one; anything between is `within`. Nothing to compare adds nothing.
 */
const testedOf = (version: string | undefined, tested: ReadonlyArray<string> | undefined): Pick<VersionRow, 'tested' | 'testedAgainst'> => {
  if (version === undefined || tested === undefined || tested.length === 0) return {}
  const ordered = [...tested].sort(compareVersions)
  const [oldest, newest] = [ordered[0] ?? version, ordered[ordered.length - 1] ?? version]
  if (compareVersions(version, newest) > 0) return { tested: 'newer', testedAgainst: newest }
  if (compareVersions(version, oldest) < 0) return { tested: 'older', testedAgainst: oldest }
  return { tested: 'within' }
}

type Location = { readonly resolvedPath: string; readonly realPath: string }
type Owner = Pick<VersionRow, 'installOwner' | 'ownerEvidence'>

/** `@scope/name` or `name` of the first Node package tree a path crosses. */
const npmPackageOf = (target: string) => /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/@][^/]*)\//u.exec(target)?.[1]

/**
 * Who owns the installation, from the resolved path only: evidence, never a guess. A configured wrapper or a `shims`
 * directory proves nothing about the package behind it, so it is reported as `manual` with the evidence that says why.
 */
const ownerOf = (options: { readonly location: Location | undefined; readonly wrapped: boolean }): Owner => {
  const location = options.location
  if (location === undefined) return { installOwner: 'manual', ownerEvidence: 'No verified executable path: the CLI is not installed.' }
  const selected = location.resolvedPath.replaceAll('\\', '/')
  const target = location.realPath.replaceAll('\\', '/')
  if (options.wrapped || /(?:^|\/)shims\//u.test(selected))
    return {
      installOwner: 'manual',
      ownerEvidence: 'The selected launcher is a configured wrapper or a version-manager shim; the resolved path does not prove which package owns it.',
    }
  if (/^\/nix\/store\/[a-z0-9]{32}-[^/]+\//u.test(target))
    return {
      installOwner: 'nix',
      ownerEvidence:
        'The executable resolves inside the Nix store; find the owning flake input or package pin and activate it with nixapply, never `nix profile`.',
    }
  if (/(?:^|\/)(?:Cellar|Caskroom)\/[^/]+\/[^/]+\//u.test(target))
    return { installOwner: 'brew', ownerEvidence: 'The executable resolves to a versioned Homebrew Cellar or Caskroom path.' }
  if (target.startsWith('/nix/store/'))
    return { installOwner: 'nix', ownerEvidence: 'The executable resolves inside the Nix store, but not to a versioned package path; inspect its derivation.' }
  if (npmPackageOf(target) !== undefined)
    return { installOwner: 'npm', ownerEvidence: 'The executable resolves inside a Node package tree; check its prefix to tell npm from pnpm.' }
  if (/(?:\/\.local\/share\/claude\/versions\/|\/\.opencode\/bin\/)/u.test(target))
    return { installOwner: 'binary', ownerEvidence: 'The executable resolves inside a known standalone installer layout.' }
  return { installOwner: 'manual', ownerEvidence: 'The resolved path does not prove an installer; check how this executable was installed.' }
}

/**
 * The `cli` override for a provider, by field: `options.cli` names exactly the five providers accounts route turns
 * for, so a `provider` outside them has no entry without an index assertion.
 */
const accountCli = (options: AiAccountsOptions, provider: Provider) => {
  const cli = options.cli
  if (cli === undefined) return undefined
  switch (provider) {
    case 'claude':
      return cli.claude
    case 'codex':
      return cli.codex
    case 'opencode':
      return cli.opencode
    case 'copilot':
      return cli.copilot
    case 'vibe':
      return cli.vibe
    default:
      return undefined
  }
}

/** What to do next, per registry state: a row always says which step is actionable. */
const registryHints = {
  offline: 'Registry metadata is opt-in: run `notre harness versions --refresh` to look it up.',
  stale: 'The cached registry version is expired; `notre harness versions --refresh` looks it up again.',
  timeout: 'The registry did not answer; check network access, then retry `notre harness versions --refresh`.',
  unavailable: 'The registry did not answer; check network access, then retry `notre harness versions --refresh`.',
  unsupported: 'No registry is evidenced for this CLI: update it through the installer its owner evidence names.',
  fresh: 'Registry versions are untrusted: update with the installer this row names, then run this again to verify.',
} satisfies Readonly<Record<VersionRow['latestState'], string>>

const inventoryError = (message: string) =>
  new HarnessInventoryUnavailable({
    message,
    hint: 'Check that PATH and the temporary folder are available to NOTREcode, then retry `notre harness versions`.',
  })

/** What a probe found, before the row's owner and registry fields are added. */
interface ProbedState {
  readonly installedState: VersionRow['installedState']
  readonly versionKind: VersionRow['versionKind']
  readonly version?: string
  readonly rawVersion?: string
}

/** The registry fields a row shows: what `latest.row` answers. */
type LatestRegistryRow = Effect.Success<ReturnType<ReturnType<typeof makeVersionRegistry>['row']>>

/** One candidate path as it stood when a row was read: the executable and what `stat` said about it. */
interface Fingerprint {
  readonly path: string
  readonly text: string
}

/** A row before its registry fields, with what makes it still true: the arguments and the files it was read from. */
interface ProbedRow {
  readonly adapter: HarnessAdapter
  readonly executable: string
  readonly location?: Location | undefined
  readonly shadowedPaths: ReadonlyArray<string>
  readonly state: ProbedState & { readonly args: ReadonlyArray<string>; readonly observedAt: number }
  readonly owner: Owner
  readonly compatibility: { readonly latestCompatibility?: 'same-registry-package' | 'reference-only' }
  readonly fingerprints: ReadonlyArray<Fingerprint>
}

/**
 * The one banner line a version read may echo: the first line that names a version at all, bounded and stripped of the
 * rest. A CLI's whole output is never carried: a wrapper can print anything, credentials included, and `rawVersion` is
 * a row a caller reads.
 */
const bannerOf = (adapter: HarnessAdapter, text: string) => {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.length > 200) continue
    const versionish = new RegExp(`^(?:(?:${adapter.label})\\s+)?v?\\d`, 'iu').test(trimmed)
    if (versionish) return trimmed
  }
}

const withBanner = (adapter: HarnessAdapter, state: ProbedState, text: string): ProbedState => {
  const rawVersion = bannerOf(adapter, text)
  return rawVersion === undefined ? state : { ...state, rawVersion }
}

/** The environment a version banner may read, minus every provider profile and credential. */
const probeEnv = (options: { readonly searchPath: string; readonly home: string }) => ({
  PATH: options.searchPath,
  HOME: options.home,
  USERPROFILE: options.home,
  TMPDIR: options.home,
  XDG_CONFIG_HOME: options.home,
  XDG_DATA_HOME: options.home,
  XDG_STATE_HOME: options.home,
  XDG_CACHE_HOME: options.home,
  CI: '1',
  NO_COLOR: '1',
})

/**
 * Local harness inventory: the executable each runtime selects, the version it reports and who installed it. Read-only:
 * no profile directory, token or account store is read, the probe runs from an empty temporary HOME with no inherited
 * environment. Registry metadata is fetched only when the caller asks for `refresh`.
 *
 * The local part is a function of what `path` resolves to for each adapter, never of the clock: a row's `--version` and
 * every candidate a lookup considered, keyed by executable and absolute path with the mtime and size of the file each
 * points at. So a second read (the panel opening, the plan after the inventory) probes nothing, and an installer that
 * swaps an executable changes its mtime, which is the one thing that makes the row be read again. The registry part is
 * the background check this file owns: a row keeps its last answer and a TTL, and a read past the TTL answers at once
 * with what it has while one refresh runs for every later read to find. `refresh: true` (the panel's Check for updates)
 * does that wait, so the answer the person asked for is the fresh one.
 */
export const makeVersionInventory = Effect.fnUntraced(function* (options: AiAccountsOptions, probes?: ProbeStore) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const timeoutMs = options.versionProbeTimeoutMs ?? 10_000
  const latest = makeVersionRegistry({
    client: yield* Effect.serviceOption(HttpClient.HttpClient),
    ttlMs: options.versionCacheTtlMs ?? 60 * 60_000,
    timeoutMs,
  })
  const separator = path.sep === '\\' ? ';' : ':'

  /**
   * One candidate's stamp: its type with the size and mtime the cache compares, or `gone`. A path that is there and no
   * longer a file (an uninstalled CLI leaves its name behind) stamps as its type, so the row is read again.
   */
  const stampOf = (stats: Option.Option<FileSystem.File.Info>) =>
    Option.match(stats, {
      onNone: () => 'gone',
      onSome: info =>
        info.type === 'File'
          ? `${info.type}:${Number(info.size)}:${Option.match(info.mtime, { onNone: () => 0, onSome: date => date.getTime() })}`
          : `${info.type}`,
    })

  /**
   * A candidate executable, found only when it is a regular file with an execute bit: a directory or a non-executable
   * file on PATH is not what a shell would run. An unreadable candidate stays out of the way rather than failing the row.
   * Its stamp comes from the same `stat`, so a cold read locates and fingerprints in one pass over PATH instead of two.
   */
  const locate = Effect.fnUntraced(function* (resolvedPath: string) {
    return yield* Effect.gen(function* () {
      const metadata = yield* fs.stat(resolvedPath)

      const stamp = stampOf(Option.some(metadata))
      // `FileSystem.access` has no execute-bit check, so require a regular file with an executable mode before spawning.
      if (metadata.type !== 'File' || (Number(metadata.mode) & 0o111) === 0) return { state: 'not-executable', stamp } as const
      return { state: 'found', location: { resolvedPath, realPath: yield* fs.realPath(resolvedPath) }, stamp } as const
    }).pipe(
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.succeed({ state: 'missing', stamp: 'gone' } as const),
      ),
      // A loop, a permission error or a name too long on one PATH entry: that candidate is not runnable, and the row
      // continues with the others. The state is not `found`, so the executable is reported missing with a hint.
      Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed({ state: 'not-executable', stamp: 'gone' } as const)),
    )
  })

  /** Runs `[args…, --version]` and reads only its exit code and bounded output; a start failure is its own state. */
  const probe = Effect.fn('harness version probe')(function* (input: {
    readonly location: Location
    readonly adapter: HarnessAdapter
    readonly args: ReadonlyArray<string>
    readonly searchPath: string
    readonly home: string
  }): Effect.fn.Return<ProbedState, PlatformError.PlatformError> {
    const capture = Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(input.location.resolvedPath, [...input.args, '--version'], {
          cwd: input.home,
          env: probeEnv({ searchPath: input.searchPath, home: input.home }),
          extendEnv: false,
          stdin: 'ignore',
          forceKillAfter: '250 millis',
        }),
      )
      const result = yield* Effect.all(
        { exitCode: child.exitCode, stdout: boundedText(child.stdout, 4096), stderr: boundedText(child.stderr, 4096) },
        { concurrency: 'unbounded' },
      )

      if (result.exitCode !== 0)
        return withBanner(input.adapter, { installedState: 'probe-failed', versionKind: 'unknown' } as const, result.stdout || result.stderr)
      const version = parseVersion(input.adapter, result.stdout) ?? parseVersion(input.adapter, result.stderr)
      if (version === undefined) return withBanner(input.adapter, { installedState: 'parse-failed', versionKind: 'unknown' } as const, result.stdout)
      return { installedState: 'installed', ...version } as const
    }).pipe(Effect.scoped)
    // The time limit wraps the scoped capture, so a child killed for answering too slowly ends with the scope (its
    // EOF is the kill's, never a clean empty `--version`): `timeout` cannot be mistaken for `parse-failed`.
    // Both remaining named failures are findings too: a flooded banner (`output-limit`) and a binary that cannot start
    // (`ENOEXEC`, a bad interpreter). Anything else keeps its own meaning and still fails the row.
    const bounded = Effect.timeoutOrElse(capture, {
      duration: timeoutMs,
      orElse: () => Effect.succeed<ProbedState>({ installedState: 'timeout', versionKind: 'unknown' }),
    }).pipe(
      Effect.catchIf(
        error => error === 'output-limit',
        () => Effect.succeed<ProbedState>({ installedState: 'parse-failed', versionKind: 'unknown' }),
      ),
      Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed<ProbedState>({ installedState: 'probe-failed', versionKind: 'unknown' })),
    )
    return yield* bounded
  })

  /**
   * Providers whose version banner is being read right now. An update refuses to replace a CLI this process is running:
   * a probe is a real child of the same executable, and swapping the bytes under it is the collision the plan forbids.
   */
  const reading = new Map<Provider, number>()
  const count = (provider: Provider, delta: number) => {
    const next = (reading.get(provider) ?? 0) + delta
    if (next <= 0) reading.delete(provider)
    else reading.set(provider, next)
  }
  const whileReading = <A, E, R>(provider: Provider, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => count(provider, 1)),
      () => effect,
      () => Effect.sync(() => count(provider, -1)),
    )

  /**
   * The last local pass, by executable and lookup context: a row whose candidate files still carry the same mtime and
   * size is the same row, so the panel's second read and the plan after a read answer without spawning a CLI.
   */
  let cachedLocal: Map<string, ProbedRow> | undefined

  const readRows = Effect.fn('harness version rows')(function* (input: {
    readonly refresh?: boolean | undefined
    /** Only these rows: an update re-reads the one CLI it is about to touch, not every adapter. */
    readonly providers?: ReadonlyArray<Provider> | undefined
    /** Only the rows `tested` can be computed for: a CLI no runtime recorded versions for is not spawned. */
    readonly recordedOnly?: boolean | undefined
    /** A caller that must see the files as they are now (an update proving its own install): no cached row. */
    readonly verified?: boolean | undefined
  }) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // An unset or undecodable PATH inventories nothing rather than failing: every row then reports `missing`.
        const searchPath = Option.getOrElse(() => '')(yield* Effect.orElseSucceed(Config.option(Config.String('PATH')), () => Option.none<string>()))
        const directories = [
          ...new Set(
            searchPath
              .split(separator)
              .filter(directory => directory.length > 0)
              .map(directory => path.resolve(directory)),
          ),
        ].slice(0, 256)
        const home = yield* fs
          .makeTempDirectoryScoped({ prefix: 'notre-version-' })
          .pipe(Effect.mapError(() => inventoryError('Could not create an isolated temporary home for version probes.')))
        const kernel = yield* Kernel
        // The runtime targets are a read of this installation's own configuration: a refusal here is the inventory
        // being unavailable, with the kernel's own reason kept in the message.
        const targets = yield* kernel
          .invoke(harnessVersionTargets, {})
          .pipe(Effect.mapError(error => inventoryError(`Reading the configured runtime targets failed (${error._tag}).`)))
        const probesPath = directories.join(separator)
        const refresh = input.refresh === true
        const clockNow = yield* Clock.currentTimeMillis
        const localKey = `${options.versionProbeTimeoutMs ?? 10_000}\u0000${probesPath}\u0000${targets.map(target => `${target.protocol}:${target.binary}:${target.args.join(' ')}`).join(',')}`

        /** The configured runtime this CLI serves: the one named after its protocol, or the only one on it. */
        const runtimeOf = (adapter: HarnessAdapter) => {
          const matching = targets.filter(target => target.protocol === adapter.protocol)
          return matching.find(target => target.agent === adapter.protocol) ?? (matching.length === 1 ? matching[0] : undefined)
        }
        const read = (adapter: HarnessAdapter): Effect.Effect<ReadonlyArray<ProbedRow>, HarnessInventoryUnavailable> =>
          Effect.gen(function* () {
            const runtime = runtimeOf(adapter)
            const account = accountCli(options, adapter.provider)
            // The runtime the turn actually spawns wins (`binary` + leading `args`); an accounts `cli` override is next.
            const override = runtime !== undefined && (runtime.binary !== adapter.executable || runtime.args.length > 0) ? runtime : account
            const executable = override?.binary ?? adapter.executable
            const args = override?.args ?? []
            const candidates = (command: string) =>
              command.includes('/') || command.includes('\\') ? [path.resolve(command)] : directories.map(directory => path.join(directory, command))
            const selectedPaths = candidates(executable)
            const found = new Map<string, Location>()
            const considered = [...new Set([...selectedPaths, ...candidates(adapter.executable)])].slice(0, 256)
            // A cached row is only true while every candidate still carries the path, size and mtime it was read at.
            // Comparing costs one `stat` per candidate and no CLI, which is the whole warm read; a cold read has nothing
            // to compare, so it locates once and takes the stamps from that same pass — one scan over PATH per read.
            const proven = input.verified === true ? undefined : cachedLocal?.get(`${localKey}\u0000${adapter.provider}`)
            if (proven !== undefined) {
              const fingerprints = yield* Effect.forEach(
                considered,
                candidate => Effect.map(fs.stat(candidate).pipe(Effect.option), stats => ({ path: candidate, text: stampOf(stats) })),
                { concurrency: 8 },
              )
              if (
                proven.executable === executable &&
                proven.fingerprints.length === fingerprints.length &&
                proven.fingerprints.every((entry, index) => entry.path === fingerprints[index]?.path && entry.text === fingerprints[index]?.text)
              ) {
                // The files fingerprint says nothing changed: keep the row, with the read time of now.
                return [{ ...proven, state: { ...proven.state, observedAt: clockNow }, fingerprints }]
              }
            }
            // The same fingerprint check against the durable cache: a one-shot `notre doctor` is a new process, so the
            // in-memory pass above never reaches it, while a row stored by an earlier process is just as true.
            const durable =
              probes === undefined || input.verified === true
                ? Option.none<CachedProbe>()
                : yield* probes.get({ lookup: localKey, provider: adapter.provider }).pipe(Effect.orElseSucceed(() => Option.none<CachedProbe>()))
            if (Option.isSome(durable)) {
              const stored = durable.value
              const now = yield* Effect.forEach(
                considered,
                candidate => Effect.map(fs.stat(candidate).pipe(Effect.option), stats => ({ path: candidate, text: stampOf(stats) })),
                { concurrency: 8 },
              )
              const matches =
                stored.executable === executable &&
                stored.fingerprints.length === now.length &&
                stored.fingerprints.every((entry, index) => entry.path === now[index]?.path && entry.text === now[index]?.text)
              if (matches) {
                const location = stored.location === null ? undefined : stored.location
                if (adapter.optional && location === undefined) return []
                const owner = ownerOf({ location, wrapped: args.length > 0 })
                const compatibility =
                  adapter.registry === undefined
                    ? {}
                    : {
                        latestCompatibility:
                          owner.installOwner === 'npm' &&
                          adapter.registry.kind === 'npm' &&
                          location !== undefined &&
                          npmPackageOf(location.realPath.replaceAll('\\', '/')) === adapter.registry.pkg
                            ? ('same-registry-package' as const)
                            : ('reference-only' as const),
                      }
                const state = { ...stored.state, args, observedAt: clockNow }
                return [{ adapter, executable, location, shadowedPaths: stored.shadowedPaths, state, owner, compatibility, fingerprints: now }]
              }
            }
            const checked = yield* Effect.forEach(considered, locate, { concurrency: 8 })
            const fingerprints = considered.map((candidate, index) => ({ path: candidate, text: checked[index]?.stamp ?? 'gone' }))
            considered.forEach((candidate, index) => {
              const result = checked[index]
              if (result?.state === 'found') found.set(candidate, result.location)
            })
            const selected = selectedPaths.find(candidate => found.has(candidate))
            const location = selected === undefined ? undefined : found.get(selected)
            // A registered runtime under another name still gets a row; an optional CLI nobody installed does not.
            if (adapter.optional && location === undefined) return []
            const state: ProbedState =
              location === undefined
                ? { installedState: 'missing', versionKind: 'unknown' }
                : yield* whileReading(
                    adapter.provider,
                    probe({ location, adapter, args, searchPath: probesPath, home }).pipe(
                      // `probe` already names a start failure `probe-failed`; one that still escapes keeps its meaning.
                      Effect.mapError(() => inventoryError(`Reading \`${executable} --version\` failed.`)),
                      Effect.annotateSpans({ provider: adapter.provider }),
                    ),
                  )
            const observedAt = yield* Clock.currentTimeMillis
            const owner = ownerOf({ location, wrapped: args.length > 0 })
            const compatibility =
              adapter.registry === undefined
                ? {}
                : {
                    latestCompatibility:
                      owner.installOwner === 'npm' &&
                      adapter.registry.kind === 'npm' &&
                      location !== undefined &&
                      npmPackageOf(location.realPath.replaceAll('\\', '/')) === adapter.registry.pkg
                        ? ('same-registry-package' as const)
                        : ('reference-only' as const),
                  }
            // The optional fields are added only when present: `exactOptionalPropertyTypes` refuses an explicit undefined.
            const row: Omit<ProbedRow, 'location'> & { location?: Location | undefined } = {
              adapter,
              executable,
              location,
              shadowedPaths: [...found.keys()].filter(candidate => candidate !== selected),
              state: { ...state, args, observedAt },
              owner,
              compatibility,
              fingerprints,
            }
            // Keep what was probed, so the next `notre doctor` process answers without spawning this CLI: only the probe's
            // result is stored, and the fingerprint it was read at decides whether it is still true.
            if (probes !== undefined) {
              yield* (
                probes
                  .put({
                    lookup: localKey,
                    provider: adapter.provider,
                    probe: {
                      executable,
                      fingerprints,
                      shadowedPaths: row.shadowedPaths,
                      location: location === undefined ? null : { resolvedPath: location.resolvedPath, realPath: location.realPath },
                      state: row.state,
                    },
                  })
                  // The answer is already the row this read built; a cache write that fails only costs the next read its probe.
                  .pipe(Effect.orElseSucceed(() => undefined))
              )
            }

            return [row]
          })

        const selected = harnessAdapters.filter(
          adapter =>
            (input.providers === undefined || input.providers.includes(adapter.provider)) &&
            (input.recordedOnly !== true || (runtimeOf(adapter)?.tested?.length ?? 0) > 0),
        )
        // A probe's cost is a child process's start, not this machine's CPU: on a warm file cache every CLI answers in
        // tens of milliseconds, so the rows overlap with a wider bound. Each probe is still its own span and its own
        // timeout, and the setting (`versionProbeConcurrency`) stays the cap for a loaded machine.
        const local: ReadonlyArray<ProbedRow> = (yield* Effect.forEach(selected, read, { concurrency: options.versionProbeConcurrency ?? 6 })).flat()
        cachedLocal = new Map(local.map(row => [`${localKey}\u0000${row.adapter.provider}`, row]))
        // One registry pass for every row, so two rows on the same package ask once; a row whose CLI is missing has none.
        const latestByProvider = new Map<Provider, LatestRegistryRow>(
          yield* Effect.forEach(
            local,
            row =>
              Effect.map(
                latest.row(row.location === undefined ? undefined : row.adapter.registry, refresh),
                registry => [row.adapter.provider, registry] as const,
              ),
            { concurrency: 'unbounded' },
          ),
        )

        return local.map((row): VersionRow => {
          const registry: LatestRegistryRow = latestByProvider.get(row.adapter.provider) ?? { latestState: 'offline' }
          const invocation = `${row.executable}${row.state.args.length > 0 ? ' ' + row.state.args.join(' ') : ''} --version`
          const hint = (): string => {
            if (row.state.installedState === 'missing')
              return `Install ${row.adapter.executable}, or point the ${row.adapter.protocol} agent CLI at the executable it should use.`
            if (row.state.installedState !== 'installed') return `Run \`${invocation}\` by hand: it must exit 0 and print a version.`
            return registryHints[registry.latestState]
          }
          const version: VersionRow = {
            provider: row.adapter.provider,
            executable: row.executable,
            shadowedPaths: row.shadowedPaths,
            installedState: row.state.installedState,
            versionKind: row.state.versionKind,
            ...row.owner,
            ...registry,
            ...row.compatibility,
            observedAt: row.state.observedAt,
            hint: hint(),
          }
          const withPaths: VersionRow = { ...version, ...row.location }
          const withVersion: VersionRow = row.state.version === undefined ? withPaths : { ...withPaths, version: row.state.version }
          const withTested: VersionRow = { ...withVersion, ...testedOf(row.state.version, runtimeOf(row.adapter)?.tested) }
          return row.state.rawVersion === undefined ? withTested : { ...withTested, rawVersion: row.state.rawVersion }
        })
      }),
    )
  })

  return {
    read: readRows,
    fresh: (input: { readonly providers?: ReadonlyArray<Provider> | undefined; readonly refresh?: boolean | undefined }) =>
      readRows({ ...input, verified: true }),
    busy: (provider: Provider) => (reading.get(provider) ?? 0) > 0,
  }
})
