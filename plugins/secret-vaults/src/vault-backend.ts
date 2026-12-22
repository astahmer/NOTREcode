import { findOnPath, run, type RunResult } from '@notrecode/secret-stores'
import { SecretBackendFailure, type SecretBackend } from '@notrecode/runtime-contracts/secret-backends'
import { Duration, Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { VaultSettings } from './settings.ts'
import type { VaultDefinition } from './vaults.ts'

/** `bw status` answers a JSON object: only `unlocked` means the CLI can read a value without another session. */
const BwStatus = Schema.fromJsonString(Schema.Struct({ status: Schema.String }))

export interface VaultBackendOptions {
  readonly definition: VaultDefinition
  /** `darwin`, `linux` or `win32`: chooses the install command and whether the probe can say `ready`. */
  readonly platform: string
  /** The environment the probe reads (`PATH`) and children inherit (the vault's own session). */
  readonly env: Readonly<Record<string, string | undefined>>
  /** The plugin's per-alias map: `items` is what 1Password reads, `names` what the others read. */
  readonly settings?: VaultSettings | undefined
  /**
   * How long a readiness answer is reused. Every `secret:ALIAS` resolution reads the backend rows, so without it each
   * one starts every vault's status command (Bitwarden's takes seconds of CPU). Default: thirty seconds.
   */
  readonly probeTtl?: Duration.Input | undefined
  /** How long one vault command may run before it counts as hung (an unlock prompt). Default: ten seconds. */
  readonly timeout?: Duration.Input | undefined
}

const defaultProbeTtl = Duration.seconds(30)

/**
 * How long a version or readiness answer may take. It is not the read bound: those two commands never wait on an
 * unlock prompt, so a machine under load must not turn an installed vault into `missing` (and its alias into "not
 * stored") because one spawn took longer than the read's own bound. A read keeps `timeout`.
 */
const probeBound = Duration.seconds(10)

/** One detected vault: the absolute binary and the version its `--version` printed. */
interface Detected {
  readonly path: string
  readonly version: string | undefined
}

/** The first version-shaped token of the output (`secret 2.7.0`, `v3.77.0`, pass's `v1.7.4` banner), else its first line. */
const versionOf = (stdout: string): string | undefined => {
  const lines = stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  for (const line of lines) {
    const match = /\d+\.\d+\.\d+/u.exec(line)
    if (match?.[0] !== undefined) return match[0]
  }
  return lines[0]
}

/**
 * One read-only vault CLI behind the shared backend contract. It detects itself (binary on `PATH` plus its version,
 * cached once per plugin generation), checks that it is unlocked or signed in before claiming `ready`, and reads a
 * value only for the aliases the plugin config maps to one. There is no `set`/`remove`: v1 never writes to a vault, so
 * `secrets.set` still stores in the OS keyring or the plain file. A non-zero read is "no such item" only while the
 * vault still answers as ready; a locked or vanished vault fails with the command that fixes it. Values are `Redacted`
 * and never printed, logged or put in a span.
 */
export const vaultBackend = Effect.fn('vault backend')(function* (
  options: VaultBackendOptions,
): Effect.fn.Return<SecretBackend, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const definition = options.definition
  const settings = options.settings ?? {}
  const searchPath = options.env['PATH'] ?? ''
  const install =
    definition.install[options.platform] ??
    `Install ${definition.label} for ${options.platform} (\`notre secrets backends\` names the one command), then retry.`
  const unsupported = definition.unsupported ?? `Use another vault on ${options.platform}, or let \`notre secrets set\` write the 0600 file.`
  const fail = (message: string, hint: string) => new SecretBackendFailure({ backend: definition.id, message, hint })

  /** Binary path plus version, read once: a probe runs on every `secret:ALIAS` resolution and may not spawn twice. */
  const detect = Effect.gen(function* () {
    const found = yield* findOnPath({ fs, path }, { binary: definition.binary, searchPath, platform: options.platform })
    if (Option.isNone(found)) return Option.none<Detected>()
    const answer = yield* run(spawner, found.value, {
      backend: definition.id,
      args: definition.versionArgs,
      env: options.env,
      next: install,
      timeout: probeBound,
    }).pipe(
      Effect.map(Option.some),
      // The contract says a probe never fails: a version that did not answer leaves the binary installed (it is on
      // PATH) with no version to show. Readiness, not the banner, decides what it can read.
      Effect.catchTag('SecretBackendFailure', () => Effect.succeed(Option.none<RunResult>())),
    )

    const version = Option.isSome(answer) && answer.value.exitCode === 0 ? versionOf(answer.value.stdout) : undefined
    return Option.some({ path: found.value, version })
  })
  // Cached for this plugin generation: installing or replacing a vault is picked up on the next restart or config reload.
  const detected = yield* Effect.cached(detect)

  /**
   * `ready`, `locked` or `missing`, from the vault's own check: a binary that is not on `PATH` is missing, never a
   * false ready. A check that ran but did not answer is `locked`, not `missing`: nothing is installed by then, and the
   * unlock command is what makes the next read answer.
   */
  const checkReadiness: Effect.Effect<'ready' | 'locked' | 'missing'> = Effect.gen(function* () {
    const readyBinary = yield* findOnPath({ fs, path }, { binary: definition.ready.binary, searchPath, platform: options.platform })
    if (Option.isNone(readyBinary)) return 'missing' as const
    const answer = yield* run(spawner, readyBinary.value, {
      backend: definition.id,
      args: definition.ready.args,
      env: options.env,
      next: definition.unlock,
      timeout: probeBound,
    }).pipe(
      Effect.map(Option.some),
      Effect.catchTag('SecretBackendFailure', () => Effect.succeed(Option.none<RunResult>())),
    )

    if (Option.isNone(answer)) return 'locked' as const
    if (answer.value.exitCode !== 0) return 'locked' as const
    if (definition.readyExpects !== 'bw-status') return 'ready' as const
    const status = Schema.decodeUnknownOption(BwStatus)(answer.value.stdout)
    return Option.isSome(status) && status.value.status === 'unlocked' ? 'ready' : 'locked'
  })
  // Reused for `probeTtl`: unlocking a vault shows within that window, and the CLI is not started per resolution.
  const [readiness, recheck] = yield* Effect.cachedInvalidateWithTTL(checkReadiness, options.probeTtl ?? defaultProbeTtl)

  /**
   * The vault item a `secret:ALIAS` reads: only what the plugin config maps. An unmapped alias holds nothing here and
   * starts no vault command, so every other store's alias resolves without asking a vault that may sit on an unlock
   * prompt. pass entries live under the `notrecode/` folder.
   */
  const nameOf = (alias: string): Option.Option<string> => {
    const configured = settings.items?.[alias] ?? settings.names?.[alias]
    if (configured === undefined) return Option.none()
    return Option.some(definition.id === 'pass' ? `notrecode/${configured}` : configured)
  }

  const argvOf = (name: string) => definition.read.map(part => part.replaceAll('{name}', name))

  return {
    id: definition.id,
    label: definition.label,
    kind: 'vault',
    order: definition.order,
    platforms: definition.platforms,
    probe: Effect.gen(function* () {
      if (!definition.platforms.includes(options.platform)) return { state: 'unsupported' as const, location: definition.location, next: unsupported }
      const found = yield* detected
      if (Option.isNone(found)) return { state: 'missing' as const, location: definition.location, next: install }
      const location = found.value.version === undefined ? definition.location : `${definition.location} ${found.value.version}`
      const state = yield* readiness

      if (state === 'missing') return { state: 'missing' as const, location, next: install }
      if (state === 'locked') return { state: 'locked' as const, location, next: definition.unlock }
      return { state: 'ready' as const, location, next: null }
    }),
    get: alias =>
      Effect.gen(function* () {
        const name = nameOf(alias)
        if (Option.isNone(name)) return Option.none()
        const found = yield* detected
        if (Option.isNone(found)) return yield* Effect.fail(fail(`${definition.label} is not installed`, install))
        const answer = yield* run(spawner, found.value.path, {
          backend: definition.id,
          args: argvOf(name.value),
          env: options.env,
          next: definition.unlock,
          timeout: options.timeout,
        }).pipe(Effect.tapError(() => recheck))
        if (answer.exitCode === 0) {
          const text = definition.firstLine === true ? (answer.stdout.split('\n')[0] ?? '') : answer.stdout.replace(/\r?\n$/u, '')
          if (text.length === 0)
            return yield* Effect.fail(
              fail(`${definition.label} answered with an empty value for ${alias}`, `Check the item in ${definition.label}, then retry.`),
            )
          return Option.some(Redacted.make(text))
        }
        // Non-zero is "no such item" only while the vault answers as ready; otherwise the state names the command to run.
        yield* recheck
        const state = yield* readiness
        if (state === 'ready') return Option.none()
        return yield* Effect.fail(fail(`${definition.label} cannot read ${alias}: it is ${state}`, state === 'missing' ? install : definition.unlock))
      }),
    // Only the mapped aliases are names this integration can resolve: a vault is never enumerated (that is a dump).
    names: Effect.succeed(
      [...new Set([...Object.keys(settings.names ?? {}), ...Object.keys(settings.items ?? {})])].toSorted((left, right) => left.localeCompare(right)),
    ),
  } satisfies SecretBackend
})
