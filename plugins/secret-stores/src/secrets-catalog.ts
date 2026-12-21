import { ConfigStore, type ConfigStoreShape, type ConfigTarget, LiveConfig, PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { secretBackends, secretsBackendNames, secretsLookup, secretsRemove, secretsReveal, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Option, Schema } from 'effect'
import { type SecretActivity, makeSecretActivity } from './secret-activity.ts'
import {
  SecretCheckOnly,
  type SecretReferences,
  Secrets,
  type SecretScope,
  secretScopes,
  type SecretSourceProblem,
  secretsList,
  secretsReferences,
  secretsUsed,
  type SecretUse,
  secretVariable,
} from '@notrecode/runtime-contracts/secrets'

/** A written reference: the alias is the whole string, so an empty or decorated one is not a reference at all. */
const referenceAt = /^secret:([A-Za-z0-9_]+)$/

const aliasOf = (reference: string) => {
  const match = referenceAt.exec(reference)
  return match === null ? undefined : match[1]
}

/**
 * Every string in one config document that is a `secret:ALIAS` reference, with its path (`a.b[2].c`). Documents are
 * raw JSON, so the walk is over unknown values; a value never enters the result, only the alias it names.
 */
const collectUses = (value: Schema.Json, where: string, source: string, into: Array<SecretUse>) => {
  if (typeof value === 'string') {
    const alias = aliasOf(value)
    if (alias !== undefined) into.push({ alias, source, where })
    return
  }
  if (Array.isArray(value)) {
    value.forEach((each, index) => collectUses(each, `${where}[${index}]`, source, into))
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const [key, each] of Object.entries(value)) collectUses(each, where === '' ? key : `${where}.${key}`, source, into)
}

const noReferences: SecretReferences = { uses: [], problems: [] }

const problemAt = (source: string, error: { readonly message: string; readonly hint: string }): SecretReferences => ({
  uses: [],
  problems: [{ source, problem: error.message, hint: error.hint }],
})

/** One config layer's references. An unreadable document is a problem of its own: one broken file never hides the others. */
const documentUses = (store: ConfigStoreShape, target: ConfigTarget, source: string) =>
  Effect.gen(function* () {
    const document = yield* store.read(target)

    if (Option.isNone(document)) return noReferences
    const uses: Array<SecretUse> = []
    collectUses(document.value, '', source, uses)
    return { uses, problems: [] }
  }).pipe(Effect.catchTag('ConfigStoreFailure', error => Effect.succeed(problemAt(source, error))))

const merge = (all: ReadonlyArray<SecretReferences>): SecretReferences => ({
  uses: all.flatMap(each => each.uses),
  problems: all.flatMap(each => each.problems),
})

/**
 * The installation, the project (the one picked, else the open one), and every home profile: the documents the runtime
 * boots from.
 */
const configUses = Effect.fn('secrets references')(function* (picked: string | undefined) {
  const config = yield* RuntimeConfig
  const store = yield* ConfigStore
  const project = picked ?? config.project
  const documents: Array<{ target: ConfigTarget; source: string }> = [{ target: { scope: 'installation' }, source: 'installation' }]
  if (project !== null) documents.push({ target: { scope: 'project', project }, source: 'project' })
  const profiles = yield* store.listProfiles({ project: null }).pipe(
    Effect.map(names => ({ names, references: noReferences })),
    Effect.catchTag('ConfigStoreFailure', error => Effect.succeed({ names: [], references: problemAt('profiles', error) })),
  )
  for (const name of profiles.names) documents.push({ target: { scope: 'profile', name, project: null }, source: `profile:${name}` })
  const perDocument = yield* Effect.forEach(documents, document => documentUses(store, document.target, document.source), { concurrency: 4 })

  return merge([profiles.references, ...perDocument])
})

/** The account rows a secret reference: decoded locally, so this seam needs no ai-accounts dependency. */
const AccountsView = Schema.Array(
  Schema.Struct({
    account: Schema.Struct({ id: Schema.String, secret: Schema.NullOr(Schema.String) }),
  }),
)

/** An operation's own failure crosses the encoded boundary inside `error`; its message is the one worth showing. */
const FailedCallMessage = Schema.Struct({ error: Schema.Struct({ message: Schema.NonEmptyString }) })

const accountsHint =
  'Run `notre accounts list`; if that fails too, fix the ai-accounts store (`notre config get dataDir` shows the directory) or disable the plugin with `notre plugins disable ai-accounts`.'

/**
 * AI accounts store `secret:ALIAS` outside the configuration: appended when ai-accounts is loaded, nothing without it.
 * Only a missing operation means "off"; a store that fails is a problem, or every account alias would vanish silently.
 */
const accountUses = Effect.gen(function* () {
  const kernel = yield* Kernel
  const unlisted = (problems: ReadonlyArray<SecretSourceProblem>) => ({ accounts: [], problems })
  const listed = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
    Effect.flatMap(encoded => Schema.decodeUnknownEffect(AccountsView)(encoded)),
    Effect.map(accounts => ({ accounts, problems: [] })),
    Effect.catchTag('ResolutionError', () => Effect.succeed(unlisted([]))),
    Effect.catch(error => {
      const inner = Option.getOrUndefined(Schema.decodeUnknownOption(FailedCallMessage)(error))
      const problem = inner?.error.message ?? (error.message === '' ? error._tag : error.message)
      const hint = 'hint' in error && error.hint !== undefined && error.hint !== '' ? error.hint : accountsHint
      return Effect.succeed(unlisted([{ source: 'accounts', problem: `the accounts could not be listed: ${problem}`, hint }]))
    }),
  )

  const uses: Array<SecretUse> = []
  for (const view of listed.accounts) {
    const secret = view.account.secret
    if (secret === null) continue
    const alias = aliasOf(secret)
    if (alias === undefined) continue
    uses.push({ alias, source: 'accounts', where: `accounts.${view.account.id}` })
  }
  return { uses, problems: listed.problems }
})

/** The layer a reference's source belongs to: the installation and its accounts are global, a home profile is local. */
const scopeOfSource = (source: string): SecretScope => (source === 'project' ? 'project' : source.startsWith('profile:') ? 'local' : 'global')

/** Every layer naming an alias: the installation's `secrets` mapping is global; a key no config names is this machine's. */
const scopesOf = (options: { readonly sources: ReadonlyArray<string>; readonly mapped: boolean }): ReadonlyArray<SecretScope> => {
  const named = new Set([...options.sources.map(scopeOfSource), ...(options.mapped ? (['global'] as const) : [])])
  return named.size === 0 ? ['local'] : secretScopes.filter(scope => named.has(scope))
}

const byPlace = (left: { source: string; where: string }, right: { source: string; where: string }) =>
  left.source.localeCompare(right.source) === 0 ? left.where.localeCompare(right.where) : left.source.localeCompare(right.source)

/** The store that answers for an alias that resolves. Only the store's name is kept; the chain's value is dropped. */
const storeOf = (kernel: KernelShape, alias: string) =>
  kernel.invoke(secretsLookup, { alias }).pipe(
    Effect.map(looked => looked.store ?? 'env'),
    // No secret-stores plugin: the environment is the only source, so a set value came from there.
    Effect.catchTag('ResolutionError', () => Effect.succeed('env')),
    // A backend that read once but fails now: the row still says set; doctor names the store's problem.
    Effect.catchTag('SecretBackendFailure', () => Effect.succeed(null)),
  )

/** Participant kinds that are not a person: none of them may see a value, whoever they act for. */
const nonPersonKinds: ReadonlySet<string> = new Set(['agent', 'automation', 'bot', 'webhook', 'worker', 'service'])

/** Reveal's guard: a person, and the installation's owner (their own credential, or the person at this machine). */
const ownerPersonOnly = Effect.gen(function* () {
  const participant = (yield* CurrentInvocation).participant
  if (nonPersonKinds.has(participant.kind))
    return Verdict.deny(`${participant.kind} ${participant.id} cannot reveal a secret; only the installation's owner can, from Settings › Secrets`)
  if (!(yield* callerRootedAtOwner))
    return Verdict.deny("only the installation's owner can reveal a secret; open Settings › Secrets on the owner's own page (`notre web`)")

  return Verdict.allow
})

/** The value for the owner's page, still `Redacted` here: only its encoding on the way out carries it. */
const revealSecret = Effect.fn('secret reveal')(function* (alias: string) {
  const secrets = yield* Secrets
  const kernel = yield* Kernel
  const value = yield* secrets.resolve(`secret:${alias}`)

  return { alias, value, store: (yield* storeOf(kernel, alias)) ?? 'env' }
})

/**
 * Every alias, sorted and deduplicated, with its variable, whether that variable resolves, every place it is used, and
 * when it was stored, replaced and last resolved.
 */
const listSecrets = Effect.fn('secrets list')(function* (options: {
  readonly activity: Effect.Effect<ReadonlyMap<string, SecretActivity>>
  readonly input: { readonly project?: string }
}) {
  const live = yield* LiveConfig
  const secrets = yield* Secrets
  const kernel = yield* Kernel
  const mapping = (yield* live.current).secrets
  const references = yield* kernel.invoke(secretsReferences, options.input)
  const uses = references.uses
  // Aliases a store holds but nothing references yet: a stored key is visible here even before it is configured.
  const stored = yield* kernel.invoke(secretBackends, {}).pipe(
    Effect.map(report => report.backends.filter(row => row.state === 'ready')),
    // No secret-stores plugin: no store, no extra alias, exactly as before.
    Effect.catchTag('ResolutionError', () => Effect.succeed([])),
    Effect.flatMap(rows =>
      Effect.forEach(rows, row =>
        kernel.invoke(secretsBackendNames, { backend: row.id }).pipe(
          Effect.map(named => named.names),
          // A store that read once but fails now stays out of the list; doctor names its problem.
          Effect.catchTag('SecretBackendFailure', () => Effect.succeed([])),
        ),
      ),
    ),
    Effect.map(names => names.flat()),
  )
  const aliases = [...new Set([...uses.map(use => use.alias), ...Object.keys(mapping), ...stored])].sort()
  const times = yield* options.activity
  const entries = yield* Effect.forEach(
    aliases,
    alias =>
      Effect.gen(function* () {
        const reference = `secret:${alias}`
        // The resolved value is dropped inside `Effect.as`: binding it would let a later edit leak it.
        const state = yield* secrets.resolve(reference).pipe(
          Effect.as('set' as const),
          Effect.catchTag('SecretNotFound', () => Effect.succeed('missing' as const)),
          // Checking that it is set is not a use: the last-used time stays the last caller's.
          Effect.provideService(SecretCheckOnly, true),
        )
        const time = times.get(alias)
        const named = uses.filter(use => use.alias === alias)
        const store = state === 'missing' ? null : yield* storeOf(kernel, alias)

        return {
          alias,
          variable: secretVariable(reference, mapping),
          state,
          store,
          scopes: scopesOf({ sources: named.map(use => use.source), mapped: alias in mapping }),
          uses: named.map(use => ({ source: use.source, where: use.where })).sort(byPlace),
          createdAt: time?.createdAt ?? null,
          updatedAt: time?.updatedAt ?? null,
          lastUsedAt: time?.lastUsedAt ?? null,
        }
      }),
    { concurrency: 4 },
  )

  const problems = references.problems.toSorted((left, right) => left.source.localeCompare(right.source))
  return { secrets: entries, problems }
})

const exposures = exposeTools({
  name: 'secrets',
  entries: [
    {
      _tag: 'Tool',
      operation: secretsList.id,
      title: 'Secret references',
      cli: { path: ['secrets'] },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'secrets',
            // What is empty and the one command that fills it: how a `secret:ALIAS` resolves ($NOTRECODE_SECRET_ALIAS, or
            // the variable `secrets.ALIAS` names) is the `notre help secrets` page's to explain, not this line's. `notre
            // secrets` prints the same pair as a subject and a `next:` line, the vocabulary every command reads with.
            empty: 'no secret references; add one with `notre config set <key> secret:ALIAS`',
            lines: ['{alias|pad:24}{state|pad:9}{variable}', { each: 'uses', lines: ['  {source}: {where}'] }],
          },
          { each: 'problems', lines: ['{source|pad:24}unread   {problem}', '  → {hint}'] },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: secretsReferences.id,
      reason: 'plugin seam: plugins append the references they store outside config',
    },
    {
      _tag: 'Internal',
      operation: secretsReveal.id,
      reason: "person-only: revealing a value is the owner's explicit act on their own page, never an agent tool or a command",
    },
    {
      _tag: 'Internal',
      operation: secretsUsed.id,
      reason: 'runtime seam: the server resolver records when an alias was last resolved',
    },
  ],
})

/**
 * The list behind Settings › Secrets (secret-stores draws it): every `secret:ALIAS` the installation references, its
 * variable, whether the variable is set on the server, and where the alias is written. Values never leave the server,
 * not even their length, so the answer is safe for a client, a log or an export. Plugins that store references outside
 * the configuration append theirs through the `secrets.references` finalize seam.
 */
export const secretsPlugin = definePlugin({
  id: 'secrets',
  version: '0.1.0',
  operations: [secretsReferences, secretsList, secretsUsed, secretsReveal],
  setup: Effect.gen(function* () {
    const control = yield* PluginControl
    // The contributions run inside any caller's fiber; these services are the setup's, resolved once.
    const services = yield* Effect.context<RuntimeConfig | ConfigStore | LiveConfig | Secrets>()
    const activity = yield* makeSecretActivity
    const contributions = [
      contribute(secretsReferences).impl({ name: 'config', run: input => configUses(input.project).pipe(Effect.provideContext(services)) }),
      contribute(secretsReferences).finalize({
        name: 'accounts',
        map: (references: SecretReferences) => Effect.map(accountUses, accounts => merge([references, accounts])),
      }),
      contribute(secretsList).impl({ name: 'env', run: input => listSecrets({ activity: activity.all, input }).pipe(Effect.provideContext(services)) }),
      contribute(secretsUsed).impl({ name: 'activity', run: input => Effect.as(activity.used(input.alias), {}) }),
      contribute(secretsReveal).admit({ name: 'owner-person', guard: () => ownerPersonOnly }),
      contribute(secretsReveal).impl({ name: 'resolve', run: input => revealSecret(input.alias).pipe(Effect.provideContext(services)) }),
      // The stores belong to the secret-stores plugin: these apply only while it is loaded.
      whenLoaded(contribute(secretsSet).finalize({ name: 'activity', map: output => Effect.as(activity.stored(output.alias), output) })),
      whenLoaded(contribute(secretsRemove).finalize({ name: 'activity', map: output => Effect.as(activity.removed(output.alias), output) })),
    ]
    // `tools.exposed` belongs to the mcp built-in: marking it without mcp would target an operation this generation lacks.
    const active = (yield* control.active).builtin

    return [...contributions, ...(active.includes('mcp') ? [exposures] : [])]
  }),
})
