import { defineOperation } from '@notrecode/kernel/operation'
import { Config, ConfigProvider, Context, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from 'effect'

// audit-justified error-hint: `message` names the variable to export and the config key to change, `hint` the one command
export class SecretNotFound extends Schema.TaggedError<SecretNotFound>()('SecretNotFound', {
  ref: Schema.String,
  variable: Schema.String,
  message: Schema.String,
  /** The one next step in the user's words: `notre secrets set <alias>`, the export, or a blocked backend's own command. */
  hint: Schema.String,
  /** Present when a store that may hold the alias could not be read: whether it is stored is then not known. */
  unreadable: Schema.optionalKey(Schema.Literal(true)),
}) {}

/** Where an alias was found: its value and the store (`env` or a backend id). Never encoded into a report. */
export interface LocatedSecret {
  readonly value: Redacted.Redacted<string>
  readonly store: string
}

export interface SecretsShape {
  /** Resolves a `secret:ALIAS` reference. The value stays `Redacted`: it prints as `<redacted>` in logs, JSON and errors. */
  readonly resolve: (ref: string) => Effect.Effect<Redacted.Redacted<string>, SecretNotFound>
}

/** Credentials by reference. The runtime's implementation is the one every plugin uses (models, transport tokens, tools). */
export class Secrets extends Context.Service<Secrets, SecretsShape>()('notrecode/runtime/Secrets') {}

/**
 * Set while a resolve only checks that an alias is set (`secrets.list`, doctor): such a resolve is not a use, so it never
 * moves the alias's last-used time.
 */
export const SecretCheckOnly = Context.Reference<boolean>('notrecode/runtime/SecretCheckOnly', { defaultValue: () => false })

const prefix = 'secret:'

/** The environment variable a reference reads: the alias's mapping, else `NOTRECODE_SECRET_<ALIAS>` (upper-cased). */
export const secretVariable = (ref: string, mapping: Readonly<Record<string, string>>) => {
  const alias = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref
  return mapping[alias] ?? `NOTRECODE_SECRET_${alias.toUpperCase()}`
}

/** An alias that can name a file in the home's secrets directory: letters, digits and underscores only. */
const fileAlias = /^[A-Za-z0-9_]+$/u

const aliasOf = (ref: string) => (ref.startsWith(prefix) ? ref.slice(prefix.length) : ref)

/** A programmer error: an alias that cannot name a file in the home's secrets directory. */
// audit-justified error-hint: a programmer error whose message names the alias rule it broke; no user command fixes it
class InvalidSecretAlias extends Schema.TaggedError<InvalidSecretAlias>()('InvalidSecretAlias', {
  alias: Schema.String,
}) {}

/** The home's `secrets` directory helpers: one 0600 file per alias, and the `secret:ALIAS` reference kept in config. */
export class HomeSecrets {
  /** The file one alias is stored in under a secrets directory typed by `notre serve`. */
  static readonly file = (options: { readonly directory: string; readonly alias: string }) => `${options.directory.replace(/[\\/]+$/u, '')}/${options.alias}`

  /**
   * Writes one secret to `<directory>/<ALIAS>`, owner-readable only. The value never appears in configuration: a config
   * document keeps the `secret:ALIAS` reference. The server owner token a loopback `notre serve` mints lives here, so a
   * browser login works after a restart without an exported variable.
   */
  static readonly write = (options: { readonly directory: string; readonly alias: string; readonly value: string }) =>
    Effect.gen(function* () {
      if (!fileAlias.test(options.alias)) return yield* Effect.die(new InvalidSecretAlias({ alias: options.alias }))

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(options.directory, { recursive: true, mode: 0o700 })
      // `writeFileString` applies `mode` only when it creates the file; a repaired file is narrowed explicitly.
      const file = path.join(options.directory, options.alias)
      yield* fs.writeFileString(file, options.value, { mode: 0o600 })
      yield* fs.chmod(file, 0o600)
    }).pipe(Effect.withSpan('secret write', { attributes: { alias: options.alias } }))
}

/** The file one alias is stored in; kept for the resolver's message. */
const homeSecretFile = HomeSecrets.file

/** Reads one alias from the home's secrets directory; `None` when the directory, file system or file is absent. */
const readHomeSecret = (directory: string, alias: string) =>
  Effect.gen(function* () {
    if (!fileAlias.test(alias)) return Option.none<string>()
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
    if (Option.isNone(fs)) return Option.none<string>()
    const path = yield* Effect.serviceOption(Path.Path)
    const file = Option.isSome(path) ? path.value.join(directory, alias) : homeSecretFile({ directory, alias })
    const text = yield* Effect.option(fs.value.readFileString(file))

    return Option.map(text, value => value.replace(/\r?\n$/u, ''))
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

/**
 * Secrets from the environment, read through Effect's `ConfigProvider` (process env by default; tests provide their
 * own). The provider is captured once, so `resolve` needs nothing from its caller.
 */
export const layerEnvSecrets = (
  options: {
    /** `secrets` from the installation config; an effect is read per resolve, so the runtime can change it live. */
    readonly mapping?: Readonly<Record<string, string>> | Effect.Effect<Readonly<Record<string, string>>>
    /** `<home>/secrets`: an alias the environment does not set resolves from its own 0600 file there. */
    readonly homeSecrets?: string
    /**
     * Where to look after the environment and the home's secrets directory: the backend chain (`backendSecretsLookup`
     * over `secrets.lookup`). Omitted, those two are the only sources; `none` means the secret-stores plugin is off.
     */
    readonly lookup?: (ref: string) => Effect.Effect<Option.Option<LocatedSecret>, SecretNotFound>
    /** Called with the alias after a resolve that found a value, unless `SecretCheckOnly` is set; never with the value. */
    readonly onResolved?: (alias: string) => Effect.Effect<void>
  } = {},
) =>
  Layer.effect(
    Secrets,
    Effect.map(Effect.service(ConfigProvider.ConfigProvider), provider => {
      const lookup = options.lookup
      const homeSecrets = options.homeSecrets
      return {
        resolve: (ref: string) =>
          Effect.flatMap(Effect.isEffect(options.mapping) ? options.mapping : Effect.succeed(options.mapping ?? {}), mapping => {
            const variable = secretVariable(ref, mapping)
            const alias = aliasOf(ref)
            /** `unread`: the stores were not asked, because the plugin that reads them is not loaded. */
            const missing = (unread = false) =>
              new SecretNotFound({
                ...(unread ? { unreadable: true as const } : {}),
                ref,
                variable,
                message:
                  homeSecrets === undefined
                    ? `${ref} is not set: export ${variable} in the server's environment, or map the alias with \`notre config edit\` under secrets`
                    : `${ref} is not set: export ${variable} in the server's environment, or write the value to ${homeSecretFile({ directory: homeSecrets, alias })} (mode 0600)`,
                hint: `Run \`notre secrets set ${alias}\`, or export ${variable} in the server's environment.`,
              })
            // Environment first, then the home's own secrets directory, then the backend chain: never instead of the environment.
            const fromChain = () =>
              lookup === undefined
                ? Effect.fail(missing())
                : lookup(ref).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.fail(missing(true)), onSome: located => Effect.succeed(located.value) })))
            const fromHome = () =>
              homeSecrets === undefined
                ? fromChain()
                : Effect.flatMap(readHomeSecret(homeSecrets, alias), fromFile =>
                    Option.match(fromFile, { onNone: fromChain, onSome: value => Effect.succeed(Redacted.make(value)) }),
                  )
            const onResolved = options.onResolved
            const recorded = (value: Redacted.Redacted<string>) =>
              Effect.gen(function* () {
                if (onResolved !== undefined && !(yield* SecretCheckOnly)) yield* onResolved(alias)

                return value
              })
            return Config.Redacted(variable)
              .parse(provider)
              .pipe(Effect.catchTag('ConfigError', fromHome), Effect.flatMap(recorded), Effect.withSpan('secret resolve', { attributes: { ref } }))
          }),
      }
    }),
  )

/**
 * One place a `secret:ALIAS` reference is written. The name only: the value lives in the server's environment, never in
 * a config document or a database row.
 */
export const SecretUse = Schema.Struct({
  /** The alias the reference names (`secret:VAPID` is `VAPID`). */
  alias: Schema.NonEmptyString,
  /** `installation`, `project`, `profile:<name>`, or `accounts`. */
  source: Schema.NonEmptyString,
  /** The dotted path inside that document (`plugins.builtin.inbox.config.webPush.vapidKey`, `server.tokens[0].token`), or `accounts.<id>`. */
  where: Schema.NonEmptyString,
})
export type SecretUse = typeof SecretUse.Type

/**
 * A place that could not be read, so its references are unknown: a broken config document, an unreadable profile
 * directory, an accounts store that failed. Reported next to the references, never folded into "nothing referenced".
 */
export const SecretSourceProblem = Schema.Struct({
  /** `installation`, `project`, `profile:<name>`, `profiles` or `accounts`. */
  source: Schema.NonEmptyString,
  problem: Schema.NonEmptyString,
  /** What to change or run so the place can be read again. */
  hint: Schema.NonEmptyString,
})
export type SecretSourceProblem = typeof SecretSourceProblem.Type

export const SecretReferences = Schema.Struct({ uses: Schema.Array(SecretUse), problems: Schema.Array(SecretSourceProblem) })
export type SecretReferences = typeof SecretReferences.Type

/**
 * `secrets.references`: every reference the configuration and the loaded plugins hold, flattened. Internal: it is the
 * seam other plugins append to, while people and agents read the answer through `secrets.list`.
 */
/** The project folder whose config layer is read instead of the open project's: Settings › Secrets' folder picker. */
const SecretsProjectInput = Schema.Struct({
  project: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: "An absolute project folder: its config layer is read instead of the open project's." }),
  ),
})

export const secretsReferences = defineOperation({
  id: 'secrets.references',
  kind: 'query',
  description:
    'Every secret:ALIAS reference the configuration documents and the loaded plugins hold, with where it is written, and every place that could not be read. A plugin-to-plugin seam: a plugin that stores references outside the configuration appends its own with a finalize contribution. Read-only.',
  input: SecretsProjectInput,
  output: SecretReferences,
})

/** Whether the server's environment can resolve an alias's variable right now. */
const SecretState = Schema.Literals(['set', 'missing'])

/** Where one alias is referenced: the alias itself is the entry it belongs to. */
const SecretPlace = Schema.Struct({
  /** `installation`, `project`, `profile:<name>`, or `accounts`. */
  source: Schema.NonEmptyString,
  where: Schema.NonEmptyString,
})

/**
 * Which config layer names an alias (dshfiles' scope filter): `global` the installation's config, `project` the
 * project's, `local` this machine's own (a home profile, or a key stored here that no config names).
 */
export const secretScopes = ['global', 'project', 'local'] as const
export type SecretScope = (typeof secretScopes)[number]

/** One alias: the variable it resolves from, whether that variable is set, and every place the alias is referenced. */
const SecretEntry = Schema.Struct({
  alias: Schema.NonEmptyString,
  /** The environment variable the alias reads: the `secrets` mapping's name, else `NOTRECODE_SECRET_<ALIAS>`. */
  variable: Schema.NonEmptyString,
  state: SecretState,
  /** Where the value comes from: `env`, a backend id (`file`, `keychain`), or null when nothing holds the alias. */
  store: Schema.NullOr(Schema.NonEmptyString),
  /** Every layer that names it, in `secretScopes` order; never empty. */
  scopes: Schema.Array(Schema.Literals(secretScopes)),
  uses: Schema.Array(SecretPlace),
  /** When `secrets.set` first stored the alias (epoch ms); null for a value only the environment holds. */
  createdAt: Schema.NullOr(Schema.Number),
  /** When `secrets.set` last stored or replaced it (epoch ms). */
  updatedAt: Schema.NullOr(Schema.Number),
  /** When the server last resolved it for a caller (epoch ms, to the minute); null when never since it was recorded. */
  lastUsedAt: Schema.NullOr(Schema.Number),
})

const SecretsReport = Schema.Struct({ secrets: Schema.Array(SecretEntry), problems: Schema.Array(SecretSourceProblem) })

/**
 * `secrets.used`: the runtime's resolver reports that an alias was resolved for a caller. Internal: the secrets plugin
 * keeps the time (never the value or the caller) so `secrets.list` can say when a key was last used.
 */
export const secretsUsed = defineOperation({
  id: 'secrets.used',
  kind: 'mutation',
  description:
    'Records that the server resolved a secret:ALIAS for a caller, so secrets.list shows when it was last used. Takes the alias only, never a value. Called by the runtime resolver, not by people or agents. Runs only when the resolver reads a secret for a caller.',
  input: Schema.Struct({ alias: Schema.NonEmptyString.annotate({ description: 'The alias resolved, without the `secret:` prefix.' }) }),
  output: Schema.Struct({}),
})

/**
 * The secrets browser (VISION §13.12): aliases, their variable names, whether each is set, and where each is used. A
 * value, its length and a hash are never part of it, so the answer is safe to show, log or export.
 */
export const secretsList = defineOperation({
  id: 'secrets.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Every secret:ALIAS the configuration and plugins reference, where, which config layer names it (global, project, local), and whether its variable is set on the server, plus every place that could not be read with how to fix it. Never returns a value, its length or a hash. Read-only.',
  input: SecretsProjectInput,
  output: SecretsReport,
})
