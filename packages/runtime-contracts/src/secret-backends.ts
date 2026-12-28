import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Option, type Redacted, Schema } from 'effect'
import { type LocatedSecret, SecretNotFound, secretVariable } from './secrets.ts'
import { RedactedString } from './redacted-string.ts'

/** The alias a `secret:ALIAS` reference names, without the prefix (`secret:ANTHROPIC_API_KEY` is `ANTHROPIC_API_KEY`). */
const SecretAlias = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)).annotate({
  description: 'Letters, digits and underscores, not starting with a digit: the alias a `secret:` reference names.',
})

/** The provider a pasted key belongs to (`anthropic`): `secrets.set` derives `ANTHROPIC_API_KEY` from it. */
const SecretProvider = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)).annotate({
  description: 'A provider id (lowercase): the alias is derived from it, `anthropic` becoming ANTHROPIC_API_KEY.',
})

/** What kind of store a backend is: the OS keyring, a plain file, or another vault program. */
const secretBackendKinds = ['os', 'file', 'vault'] as const
type SecretBackendKind = (typeof secretBackendKinds)[number]

/** `ready` reads and writes; the others name why not, and `next` says what to run. */
const secretBackendStates = ['ready', 'locked', 'missing', 'unsupported'] as const
type SecretBackendState = (typeof secretBackendStates)[number]

/** One place a key can live: no value, no alias, only what it is and how to make it work. */
export const SecretBackendRow = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  kind: Schema.Literals(secretBackendKinds),
  state: Schema.Literals(secretBackendStates),
  /** Whether `secrets.set` may write here: a vault is read-only until it offers a write command. */
  writable: Schema.Boolean,
  /** Where the values live, in the user's words (`the login keychain`, `<home>/.notrecode/secrets/store.json`). */
  location: Schema.String,
  /** The one command that makes the backend usable, or null when nothing needs doing. */
  next: Schema.NullOr(Schema.String),
  /** Lookup order, lower first. The environment is not a row and always comes first. */
  order: Schema.Int,
})
export type SecretBackendRow = typeof SecretBackendRow.Type

/** What a backend probe found: its state, where it keeps values, and the one command that would make it usable. */
interface SecretBackendProbe {
  readonly state: SecretBackendState
  readonly location: string
  readonly next: string | null
}

/** What `secrets.backends` answers: the effective order, the store `secrets.set` writes to, and every backend's row. */
export const SecretBackendsReport = Schema.Struct({
  order: Schema.Array(Schema.String),
  /** The backend id `secrets.set` writes to (the `secret-stores.writeTo` setting, else the first ready writable one). */
  writeTo: Schema.NullOr(Schema.String),
  backends: Schema.Array(SecretBackendRow),
})
export type SecretBackendsReport = typeof SecretBackendsReport.Type

/** A backend could not do what was asked; `hint` is the command or setting that fixes it, never a value. */
export class SecretBackendFailure extends Schema.TaggedError<SecretBackendFailure>()('SecretBackendFailure', {
  backend: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The alias is already stored somewhere and `replace: true` was not passed. */
export class SecretExists extends Schema.TaggedError<SecretExists>()('SecretExists', {
  alias: Schema.String,
  store: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Pass `replace: true` to overwrite it, or leave `alias` unset to get the next free name.')),
  ),
}) {}

/** One backend that could not be read, with the command that would make it readable. */
export const BlockedBackend = Schema.Struct({
  backend: Schema.NonEmptyString,
  /** `locked` may hold the alias; one that is not installed, or not for this platform, holds nothing. */
  state: Schema.Literals(['locked', 'missing', 'unsupported']),
  next: Schema.NonEmptyString,
})
export type BlockedBackend = typeof BlockedBackend.Type

export const secretBackends = defineOperation({
  id: 'secrets.backends',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Where a pasted key can be stored on this machine: every backend with whether it is ready, where it keeps values and the one command that makes it usable, the order a key is looked up in, and the backend secrets.set writes to. Reveals file paths, so it is @admin. Reads only.',
  input: Schema.Struct({}),
  output: SecretBackendsReport,
})

export const secretsSet = defineOperation({
  id: 'secrets.set',
  kind: 'mutation',
  asksAs: 'stores a secret',
  exposure: ['admin'],
  description:
    'Stores a pasted credential in the first ready backend (or the one secret-stores.writeTo names) and answers the secret:ALIAS reference to configure in its place. The value never comes back: not to the caller, a log or a span. Runs only when the user asked.',
  input: Schema.Struct({
    value: RedactedString('The credential. The CLI reads it from a prompt or stdin, never a flag.'),
    alias: Schema.optionalKey(SecretAlias),
    for: Schema.optionalKey(SecretProvider),
    /** `--replace`, its own flag: `--yes` once set it, so a terminal asked before storing any key (M72, D171). */
    replace: Schema.optionalKey(
      PlainOptIn.annotate({ description: 'Overwrite an alias that is already stored. Omitted: SecretExists, with the --replace hint.' }),
    ),
  }),
  output: Schema.Struct({ alias: SecretAlias, reference: Schema.String, store: Schema.NonEmptyString, location: Schema.String }),
  error: Schema.Union([SecretExists, SecretBackendFailure]),
})

export const secretsRemove = defineOperation({
  id: 'secrets.remove',
  kind: 'mutation',
  asksAs: 'deletes a secret',
  exposure: ['admin'],
  description:
    'Deletes a stored credential from the first backend that holds it, and says which. Fails closed: an unreadable backend aborts the removal rather than guess that nothing holds the alias. Destructive: requires confirm: true. Runs only when the user asked.',
  input: Schema.Struct({
    alias: SecretAlias,
    confirm: Schema.Literal(true).annotate({ description: 'Required, no default: deleting a stored key is destructive.' }),
  }),
  output: Schema.Struct({ alias: SecretAlias, store: Schema.NonEmptyString }),
  error: Schema.Union([SecretBackendFailure, SecretNotFound]),
})

/**
 * `secrets.reveal`: Settings › Secrets' Reveal and Copy. Person-only and owner-only by guard, and in no exposure group,
 * so no agent, token, peer or guest reaches it. In the server the value stays `Redacted`; only the encoded answer on its
 * way to the owner's page carries it.
 */
export const secretsReveal = defineOperation({
  id: 'secrets.reveal',
  kind: 'mutation',
  ownerOnly: true,
  description:
    "Shows one secret:ALIAS value to the installation's owner, at their explicit request (Settings › Secrets Reveal or Copy). Person-only and owner-only: an agent, an automation, a paired device or a guest is refused. No log, span or trace carries the value. Runs only when the user asked.",
  input: Schema.Struct({ alias: SecretAlias }),
  output: Schema.Struct({
    alias: SecretAlias,
    value: Schema.RedactedFromValue(Schema.String),
    /** Where the value came from: `env`, or a backend id (`file`, `keychain`). */
    store: Schema.NonEmptyString,
  }),
  error: SecretNotFound,
})

/**
 * `secrets.lookup`: the backend half of the resolution chain. Internal: the runtime's `Secrets` layer calls it, and no
 * exposure group lists it, so no client token or peer reaches it. The answer carries a value only for that layer.
 */
export const secretsLookup = defineOperation({
  id: 'secrets.lookup',
  kind: 'query',
  description:
    'Backend seam: the value a ready backend holds for an alias, which backend it came from, and every backend that could not be read with the command that fixes it. Called only by the runtime resolution chain; a value never leaves the server.',
  input: Schema.Struct({ alias: SecretAlias }),
  output: Schema.Struct({
    // Encoding is refused: an internal value reaches the runtime's own chain and can never cross a transport.
    value: Schema.NullOr(Schema.RedactedFromValue(Schema.String, { disallowEncode: true })),
    store: Schema.NullOr(Schema.NonEmptyString),
    blocked: Schema.Array(BlockedBackend),
  }),
  error: SecretBackendFailure,
})

/** Backend seam: one store's value for an alias, or none. Called only by `secrets.lookup` and `secrets.set` (which reads a replaced value back). */
export const secretsBackendGet = defineOperation({
  id: 'secrets.backend.get',
  kind: 'query',
  description: 'Backend seam: the value one store holds for an alias, or none. Called only by secrets.lookup and secrets.set. A value never leaves the server.',
  seam: true,
  input: Schema.Struct({ backend: Schema.String, alias: SecretAlias }),
  output: Schema.Struct({ value: Schema.NullOr(Schema.RedactedFromValue(Schema.String, { disallowEncode: true })) }),
  error: SecretBackendFailure,
  matchKey: input => input.backend,
})

/** Backend seam: every alias a store holds. Names only, so a caller can tell what an alias would collide with. */
export const secretsBackendNames = defineOperation({
  id: 'secrets.backend.names',
  kind: 'query',
  description: 'Backend seam: every alias one store holds, names only. Called only by secrets.set and secrets.remove.',
  seam: true,
  input: Schema.Struct({ backend: Schema.String }),
  output: Schema.Struct({ names: Schema.Array(SecretAlias) }),
  error: SecretBackendFailure,
  matchKey: input => input.backend,
})

/** Backend seam: writes a value. Called only by `secrets.set`; the value arrives on a stdin pipe or a file, never argv. */
export const secretsBackendSet = defineOperation({
  id: 'secrets.backend.set',
  kind: 'mutation',
  description: 'Backend seam: stores one value under an alias and answers where. Called only by secrets.set. Runs only when the user asked.',
  seam: true,
  input: Schema.Struct({ backend: Schema.String, alias: SecretAlias, value: Schema.RedactedFromValue(Schema.String) }),
  output: Schema.Struct({ location: Schema.String }),
  error: SecretBackendFailure,
  matchKey: input => input.backend,
})

/** Backend seam: deletes a value. Called only by `secrets.remove` (`confirm: true`), and it fails closed. */
export const secretsBackendRemove = defineOperation({
  id: 'secrets.backend.remove',
  kind: 'mutation',
  description:
    'Backend seam: deletes the value an alias has in one store. Called only by secrets.remove (confirm: true); an unreadable store aborts instead of reporting nothing removed. Runs only when the user asked.',
  seam: true,
  input: Schema.Struct({ backend: Schema.String, alias: SecretAlias }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: SecretBackendFailure,
  matchKey: input => input.backend,
})

/**
 * What one store does. Each member is an Effect the plugin built with its services already captured, so the kernel
 * calls it without threading a context: values go in and out as `Redacted`, and nothing prints them.
 */
export interface SecretBackend {
  readonly id: string
  readonly label: string
  readonly kind: SecretBackendKind
  /** Lower is tried first. The built-ins use 10 (OS keyring), 20 (vaults) and 90 (plain file). */
  readonly order: number
  /** `darwin`, `linux`, `win32`: the platforms whose probe can say `ready`. Elsewhere the row reports `unsupported`. */
  readonly platforms: ReadonlyArray<string>
  /** Cannot fail: an unreadable or absent store answers `locked`/`missing`/`unsupported` with its `next` command. */
  readonly probe: Effect.Effect<SecretBackendProbe>
  readonly get: (alias: string) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, SecretBackendFailure>
  readonly names: Effect.Effect<ReadonlyArray<string>, SecretBackendFailure>
  readonly set?: (input: {
    readonly alias: string
    readonly value: Redacted.Redacted<string>
  }) => Effect.Effect<{ readonly location: string }, SecretBackendFailure>
  readonly remove?: (alias: string) => Effect.Effect<boolean, SecretBackendFailure>
}

/**
 * The lookup `layerEnvSecrets` takes, over the current kernel generation: `secrets.lookup` for the backends, `none`
 * when the secret-stores plugin is not loaded (the environment stays the only source). A backend that cannot be read
 * becomes a `SecretNotFound` carrying its own hint, so the caller still sees what to fix. A nothing-found answer names
 * the blocked backends' next command, else `notre secrets set <ALIAS>`.
 */
export const backendSecretsLookup =
  (options: {
    readonly kernel: Effect.Effect<Option.Option<KernelShape>>
    readonly mapping?: Readonly<Record<string, string>> | Effect.Effect<Readonly<Record<string, string>>>
  }) =>
  (ref: string): Effect.Effect<Option.Option<LocatedSecret>, SecretNotFound> =>
    Effect.gen(function* () {
      const mapping = yield* Effect.isEffect(options.mapping) ? options.mapping : Effect.succeed(options.mapping ?? {})
      const variable = secretVariable(ref, mapping)
      const chainFailed = (message: string, hint: string | undefined) =>
        new SecretNotFound({ ref, variable, message, unreadable: true, hint: hint ?? 'Run `notre doctor` to check the secret stores, then retry.' })
      const alias = ref.startsWith('secret:') ? ref.slice('secret:'.length) : ref
      const kernel = yield* options.kernel
      if (Option.isNone(kernel)) return Option.none()
      const looked = yield* kernel.value.invoke(secretsLookup, { alias }).pipe(
        Effect.map(Option.some),
        // Off is `none`: the caller then sees the environment-only answer, exactly as before this plugin existed.
        Effect.catchTag('ResolutionError', () => Effect.succeed(Option.none())),
        Effect.catchTag('SecretBackendFailure', failure =>
          Effect.fail(chainFailed(`${ref} could not be read from ${failure.backend}: ${failure.message}`, failure.hint)),
        ),
        // A query the kernel refused was never a miss: report it, with its own hint, so a broken chain is not "not set".
        Effect.catchTags({
          OperationDenied: error => Effect.fail(chainFailed(`${ref} was refused: ${error.reason}`, error.hint)),
          ApprovalRequired: error => Effect.fail(chainFailed(`${ref} needs an approval: ${error.reason}`, error.hint)),
          InvalidInput: error => Effect.fail(chainFailed(`${ref} was rejected: ${error.message}`, error.hint)),
          PlanDrift: error => Effect.fail(chainFailed(`${ref} is pinned to plugins the chain no longer has`, error.hint)),
        }),
      )
      if (Option.isNone(looked)) return Option.none()
      const found = looked.value
      if (found.value === null || found.store === null)
        return yield* Effect.fail(
          new SecretNotFound({
            ref,
            variable,
            message: `${ref} is not stored in any backend and ${variable} is not set`,
            ...(found.blocked.some(each => each.state === 'locked') ? { unreadable: true as const } : {}),
            hint:
              found.blocked.length === 0
                ? `Run \`notre secrets set ${alias}\`, or export ${variable} in the server's environment.`
                : `Make a store usable first: ${[...new Set(found.blocked.map(each => each.next))].join('; ')}. Then run \`notre secrets set ${alias}\`, or export ${variable} in the server's environment.`,
          }),
        )

      return Option.some({ value: found.value, store: found.store })
    })

/** One probe answer as a `secrets.backends` row. */
const rowOf = (backend: SecretBackend, probe: SecretBackendProbe): SecretBackendRow => ({
  id: backend.id,
  label: backend.label,
  kind: backend.kind,
  state: probe.state,
  writable: backend.set !== undefined && backend.remove !== undefined,
  location: probe.location,
  next: probe.next,
  order: backend.order,
})

/**
 * The contributions that register a backend: its row in `secrets.backends` and the four `secrets.backend.*` impls
 * matched on its id. They apply only while the target operations are in the generation, so a backend module boots on
 * its own. A plugin that wants `secret-stores.order` and `writeTo` applied adds its own `around` on `secrets.backends`
 * with `arrangeBackends`, which then runs after every row exists.
 */
export const registerSecretBackend = (backend: SecretBackend): ReadonlyArray<EachContribution> => [
  whenLoaded(
    contribute(secretBackends).finalize({
      name: `backend-${backend.id}`,
      map: report =>
        Effect.map(backend.probe, probe => ({
          order: report.order,
          writeTo: report.writeTo,
          backends: [...report.backends.filter(row => row.id !== backend.id), rowOf(backend, probe)],
        })),
    }),
  ),
  whenLoaded(
    contribute(secretsBackendGet).impl({
      name: backend.id,
      match: { keys: [backend.id] },
      run: input => Effect.map(backend.get(input.alias), value => ({ value: Option.getOrNull(value) })),
    }),
  ),
  whenLoaded(
    contribute(secretsBackendNames).impl({
      name: backend.id,
      match: { keys: [backend.id] },
      run: () => Effect.map(backend.names, names => ({ names })),
    }),
  ),
  ...(backend.set === undefined
    ? []
    : [
        whenLoaded(
          contribute(secretsBackendSet).impl({
            name: backend.id,
            match: { keys: [backend.id] },
            run: input => backend.set!({ alias: input.alias, value: input.value }),
          }),
        ),
      ]),
  ...(backend.remove === undefined
    ? []
    : [
        whenLoaded(
          contribute(secretsBackendRemove).impl({
            name: backend.id,
            match: { keys: [backend.id] },
            run: input => Effect.map(backend.remove!(input.alias), removed => ({ removed })),
          }),
        ),
      ]),
]
