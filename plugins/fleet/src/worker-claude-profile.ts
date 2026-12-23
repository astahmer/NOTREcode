import { layerEnvSecrets, Secrets } from '@notrecode/runtime-contracts/secrets'
import { Config, ConfigProvider, Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect'
import { readableByOtherAccounts } from './owner-only.ts'

/**
 * A worker-local Claude launch (VISION §9.6, [ai-accounts README](../../ai-accounts/README.md)
 * §7b): the coordinator names an opaque account id, and this machine — never the coordinator — holds both the official
 * CLI's home and the token it signs in with. The binding is a file the machine's owner writes, so a joined host that
 * keeps no registry holds no Claude account and cannot mint one.
 */
export class WorkerClaudeProfile {
  /**
   * The private `RunStream` environment name a coordinator sets on the final program. Its value is the opaque account id
   * that names one entry of this worker's own registry: it is never a path, a variable name or a secret reference, so
   * `fleet.exec` cannot ask a worker to resolve anything but the binding it already approved.
   */
  static readonly selector = 'NOTRECODE_FLEET_CLAUDE_PROFILE'

  /**
   * The names a bound launch inherits from the worker's own environment, and nothing else. `PATH` is how the official CLI
   * is found; `HOME`, `TMPDIR` and `LANG` are what a CLI needs to work at all. No loader variable, no proxy and no
   * credential is on this list: the coordinator's environment never reaches this spawn.
   */
  static readonly trustedNames = ['PATH', 'HOME', 'TMPDIR', 'LANG'] as const

  /**
   * The arguments that would point the CLI at another credential, settings file, endpoint or environment. A bound launch
   * fixes all four from the binding, so an argument that names one is refused rather than silently overridden.
   */
  static readonly refusedArguments = ['--settings', '--env', '--config', '--api-key', '--auth-token', '--oauth-token', '--token', '--base-url'] as const

  /** `workers/<id>/claude-profiles.json`: the opt-in registry, absent by default. */
  static readonly registryFile = (deps: { readonly path: Path.Path; readonly homeDirectory: string }) =>
    deps.path.join(deps.homeDirectory, 'claude-profiles.json')

  /** `<worker home>/secrets`: the same one-file-per-alias directory the installation resolves its secrets from. */
  static readonly secretsDirectory = (deps: { readonly path: Path.Path; readonly homeDirectory: string }) => deps.path.join(deps.homeDirectory, 'secrets')

  /** The worker's own environment, read through its `ConfigProvider`: the only source a bound launch takes a name from. */
  static readonly trustedEnvironment: Effect.Effect<Readonly<Record<string, string>>> = Effect.gen(function* () {
    const provider = yield* ConfigProvider.ConfigProvider
    const environment: Record<string, string> = {}
    for (const name of WorkerClaudeProfile.trustedNames) {
      const value = yield* Effect.option(Config.String(name).parse(provider))
      if (Option.isSome(value)) environment[name] = value.value
    }

    return environment
  })

  /** The first executable named `name` on `searchPath`, resolved the way a shell resolves it. */
  static readonly findOnPath = (input: { readonly searchPath: string; readonly name: string }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // `:` is the separator a POSIX worker's shell uses; this daemon serves POSIX hosts only.
      for (const directory of input.searchPath.split(':')) {
        if (directory === '') continue
        const candidate = path.join(directory, input.name)
        const entry = yield* Effect.option(fs.lstat(candidate))
        if (Option.isNone(entry)) continue
        // A link to a file is how a CLI is installed (`/usr/local/bin/claude`); a link is followed here, and the mode
        // that decides whether it is runnable is the target's.
        const target = entry.value.type === 'SymbolicLink' ? yield* Effect.option(fs.stat(candidate)) : Option.some(entry.value)
        if (Option.isNone(target) || target.value.type !== 'File') continue
        if ((target.value.mode & 0o111) === 0) continue
        return Option.some(candidate)
      }

      return Option.none<string>()
    })

  /**
   * The one launch a bound account allows: the official CLI this worker installed, the arguments the caller wrote, and
   * an environment built from the trusted worker environment plus the pinned profile home and the alias's token. Every
   * refusal is a start failure with the step that fixes it; none of them falls back to whatever credential the worker's
   * own environment happens to carry.
   */
  static readonly resolveLaunch = (input: {
    readonly homeDirectory: string
    readonly selector: string
    readonly binary: string
    readonly args: ReadonlyArray<string>
    readonly environment: Readonly<Record<string, string>>
  }): Effect.Effect<ClaudeLaunch, ClaudeProfileRefused, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const refuse = (message: string, hint: string) => new ClaudeProfileRefused({ message, hint })
      const registryFile = WorkerClaudeProfile.registryFile({ path, homeDirectory: input.homeDirectory })
      const registryName = path.basename(registryFile)

      if (!accountIdPattern.test(input.selector))
        return yield* refuse(
          `${WorkerClaudeProfile.selector} is not an account id: letters, digits, dashes and underscores only`,
          `Name one entry of ${registryFile} on this worker, or leave ${WorkerClaudeProfile.selector} out of the run environment.`,
        )
      if (input.binary !== 'claude')
        return yield* refuse(
          `${WorkerClaudeProfile.selector} launches only the official claude CLI, and this run asked for ${input.binary}`,
          'Run a program named claude for a bound account, or drop the selector to run any other program on this worker.',
        )
      const rejected = input.args.find(argument => WorkerClaudeProfile.refusedArguments.some(name => argument === name || argument.startsWith(`${name}=`)))
      if (rejected !== undefined) {
        const flag = rejected.startsWith('--') ? (rejected.split('=')[0] ?? rejected) : rejected
        return yield* refuse(
          `the claude launch refused ${flag}: a bound launch takes its profile, its settings and its credential from this worker, never from the caller`,
          `Drop ${flag} from the run arguments: the profile directory and the token are already fixed for this account.`,
        )
      }

      const registryInfo = yield* Effect.option(fs.lstat(registryFile))
      if (Option.isNone(registryInfo))
        return yield* refuse(
          `this worker keeps no ${registryName}, so no Claude account binds a launch here`,
          `Write ${registryFile} (mode 0600) with one entry per account — {"<account id>": {"profileDir": "/absolute/home", "alias": "CLAUDE_TOKEN"}} — and run \`notre secrets set CLAUDE_TOKEN\` on this worker, then restart it.`,
        )
      if (registryInfo.value.type === 'SymbolicLink')
        return yield* refuse(
          `this worker's ${registryName} is a symbolic link`,
          `Write it as a regular file in ${input.homeDirectory} (mode 0600): a link would let the binding move outside the home it belongs to.`,
        )
      if (registryInfo.value.type !== 'File')
        return yield* refuse(
          `this worker's ${registryName} is not a regular file`,
          `Replace ${registryFile} with a regular file (mode 0600) holding one entry per account, then restart the worker.`,
        )
      if (yield* readableByOtherAccounts(registryInfo.value.mode))
        return yield* refuse(
          `this worker's ${registryName} is readable by other accounts, not owner-only`,
          `Run chmod 600 ${registryFile}: it names the profile homes and the aliases this machine's Claude accounts use.`,
        )

      const text = yield* fs
        .readFileString(registryFile)
        .pipe(
          Effect.mapError(error =>
            refuse(
              `this worker's ${registryName} could not be read: ${error.message}`,
              `Check that ${registryFile} is a readable regular file (mode 0600), then restart the worker.`,
            ),
          ),
        )
      const registry = decodeRegistry(text)
      if (Option.isNone(registry))
        return yield* refuse(
          `this worker's ${registryName} is not a registry document`,
          `Rewrite ${registryFile} as {"<account id>": {"profileDir": "/absolute/home", "alias": "CLAUDE_TOKEN"}} (mode 0600), then restart the worker.`,
        )
      const binding = registry.value[input.selector]
      if (binding === undefined)
        return yield* refuse(
          `this worker's ${registryName} does not name the account ${input.selector}`,
          `Add "${input.selector}" to ${registryFile} on this worker, or route the turn to the worker that holds it, then restart this one.`,
        )

      if (!path.isAbsolute(binding.profileDir) || path.resolve(binding.profileDir) !== binding.profileDir)
        return yield* refuse(
          `the profile directory for ${input.selector} is not an absolute, normalized path`,
          `Write an absolute path (like <home>/.claude-accounts/work) in ${registryFile}: a relative one would resolve against whatever directory the run happens to use.`,
        )
      const profileInfo = yield* Effect.option(fs.lstat(binding.profileDir))
      if (Option.isNone(profileInfo))
        return yield* refuse(
          `the profile directory ${binding.profileDir} for ${input.selector} is missing`,
          `Create ${binding.profileDir} on this worker, sign the account in there (CLAUDE_CONFIG_DIR=${binding.profileDir} claude auth login), then retry.`,
        )
      if (profileInfo.value.type === 'SymbolicLink')
        return yield* refuse(
          `the profile directory ${binding.profileDir} for ${input.selector} is a symbolic link`,
          `Point the binding at the real directory instead (${registryFile}), so the approval names the home the CLI actually reads.`,
        )
      if (profileInfo.value.type !== 'Directory')
        return yield* refuse(
          `the profile directory ${binding.profileDir} for ${input.selector} is not a directory`,
          `Fix the path in ${registryFile} and restart the worker.`,
        )
      if (yield* readableByOtherAccounts(profileInfo.value.mode))
        return yield* refuse(
          `the profile directory ${binding.profileDir} for ${input.selector} is not owner-only`,
          `Run chmod 700 ${binding.profileDir}: it holds this account's CLI login.`,
        )

      const secretsDirectory = WorkerClaudeProfile.secretsDirectory({ path, homeDirectory: input.homeDirectory })
      const token = yield* Effect.gen(function* () {
        const secrets = yield* Secrets
        return yield* secrets.resolve(`secret:${binding.alias}`)
      }).pipe(
        // The worker's own secrets directory, with an empty provider: in this mode the alias resolves from its file or
        // from nothing, so a renamed or deleted file cannot fall back to a token this worker inherited from its caller.
        Effect.provide(layerEnvSecrets({ mapping: {}, homeSecrets: secretsDirectory })),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
        Effect.mapError(() =>
          refuse(
            `the token for ${input.selector} is not in this worker's secrets directory`,
            `Run \`notre secrets set ${binding.alias}\` on this worker, or write the value to ${secretsDirectory}/${binding.alias} (mode 0600), then retry the turn.`,
          ),
        ),
      )

      const searchPath = input.environment.PATH
      if (searchPath === undefined)
        return yield* refuse(
          'this worker has no PATH of its own, so the claude CLI cannot be resolved',
          'Start the worker daemon with a PATH that holds the Claude Code CLI, then run notre worker join again.',
        )
      const found = yield* WorkerClaudeProfile.findOnPath({ searchPath, name: 'claude' })
      if (Option.isNone(found))
        return yield* refuse(
          "no claude CLI on this worker's PATH, so the bound account has nothing to launch",
          'Install Claude Code on this worker (npm install -g @anthropic-ai/claude-code) or put it on the PATH the daemon starts with, then restart the worker.',
        )

      return {
        binary: found.value,
        args: [...input.args],
        env: {
          ...input.environment,
          // The approved home: the CLI reads this account's login from here and from nowhere else.
          CLAUDE_CONFIG_DIR: binding.profileDir,
          // The one credential this launch carries, in the CLI's own variable, kept `Redacted` so no error prints it.
          CLAUDE_CODE_OAUTH_TOKEN: token,
          // A key or an auth token in the worker's environment would win over the bound subscription login and bill it.
          ANTHROPIC_API_KEY: undefined,
          ANTHROPIC_AUTH_TOKEN: undefined,
        },
      }
    })
}

/**
 * A bound launch this worker will not make: what it refused and the step that fixes it. A start failure, never a
 * fallback to whatever credential the worker inherited.
 */
export class ClaudeProfileRefused extends Schema.TaggedError<ClaudeProfileRefused>()('ClaudeProfileRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The one program a bound launch starts, with the environment it starts it in. */
export interface ClaudeLaunch {
  /** The absolute CLI the trusted worker `PATH` resolved: never a path the coordinator named. */
  readonly binary: string
  readonly args: ReadonlyArray<string>
  /** The minimal child environment: the trusted names, the pinned profile home, and the token as `Redacted`. */
  readonly env: Record<string, string | Redacted.Redacted<string> | undefined>
}

/** An account id names one registry entry and nothing else: no path, no variable, no secret reference. */
const accountIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

/** The alias rule the home's secrets directory enforces: one file per alias, letters, digits and underscores. */
const SecretAliasSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u))

/** One approved launch target: the CLI home this account signed in to, and the alias its token is read from. */
const Binding = Schema.Struct({
  profileDir: Schema.String,
  alias: SecretAliasSchema,
})

/** `workers/<id>/claude-profiles.json`: an opaque account id per binding, and nothing else. */
const Registry = Schema.Record(Schema.String, Binding)
const decodeRegistry = Schema.decodeUnknownOption(Schema.fromJsonString(Registry))
