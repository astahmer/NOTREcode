import { CallerGrant, callerRootedAtOwner, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Host } from '@notrecode/host'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { AccountSlug } from './account-slug.ts'
import { AccountKind, localHost } from './contracts.ts'
import { dshRowAlias } from './dsh-credentials.ts'
import { AccountsImportFailed, accountsImportFrom, type ImportResult, type ImportRow } from './import-contracts.ts'

/** One DSH row, projected: identity and layout only. A keyed row keeps the variable *name* DSH reads, never its value. */
interface DshAccountRow {
  readonly instanceId: string
  readonly kind: string
  readonly displayName: string | null
  readonly enabled: boolean
  readonly home: string | null
  readonly shadowHome: string | null
  readonly keyVariable: string | null
  readonly extraUsage: boolean
}

/**
 * DSH's account metadata lives in one file, `<DSH_HOME>/plugins/ai-accounts/accounts.json`: identity and layout per row
 * (`instanceId`, `kind`, `homePath`, `shadowHomePath`, `apiKeyEnv`), never a token. DSH keeps each CLI's login in that
 * CLI's own home and points the CLI at it; notrecode does the same (`accounts.add` with `profileDir`), so the homes DSH
 * already has can be attached here instead of signing in twice.
 *
 * Adapted from dshfiles `4ffaf167750e` `plugins/@dshfiles/ai-accounts/src/{account-home-policy,account-store,account-config}.ts`:
 * the stored row fields, and the rules for a Codex row's effective home (a DSH-managed private home used directly, the
 * shared home used directly, or a per-account shadow that holds its own `auth.json`). Its credential materializer and
 * runtime account API are rejected: nothing here seeds, copies or reads a credential, spawns a CLI or writes the store.
 */

/** The store is metadata; a quarter of a megabyte of it is not metadata. Bounded before it is parsed. */
const storeLimitBytes = 256 * 1024

/** DSH caps its own store at 64 rows. */
const maxRows = 64

const Account = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  host: Schema.String,
  profileDir: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
})
type Account = typeof Account.Type

const AccountsListed = Schema.Array(Schema.Struct({ account: Account }))

const SecretEntry = Schema.Struct({ alias: Schema.String, state: Schema.Literals(['set', 'missing']) })
const decodeSecretsListed = Schema.decodeUnknownEffect(Schema.Struct({ secrets: Schema.Array(SecretEntry) }))

/** A row as DSH writes it: the fields this run reads, and nothing else. */
const StoredRow = Schema.Struct({
  instanceId: Schema.String,
  kind: Schema.String,
  displayName: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  homePath: Schema.optionalKey(Schema.String),
  shadowHomePath: Schema.optionalKey(Schema.String),
  apiKeyEnv: Schema.optionalKey(Schema.String),
  useExtraUsage: Schema.optionalKey(Schema.Boolean),
})
type StoredRow = typeof StoredRow.Type

const StoredFile = Schema.Struct({
  accounts: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  shadowRoot: Schema.optionalKey(Schema.String),
})

const failed = (message: string, hint: string) => new AccountsImportFailed({ message, hint })

/** A notrecode account kind a home can be attached as. */
type HomeKind = 'claude' | 'codex' | 'opencode' | 'copilot' | 'vibe'

/** Where a row goes: a home to attach, a secret to bind, or the reason it stays behind. */
type Placement =
  | { readonly _tag: 'home'; readonly kind: HomeKind; readonly profileDir: string; readonly privateHome?: true }
  | { readonly _tag: 'secret'; readonly kind: 'api' | 'copilot'; readonly secret: string; readonly provider: string | null }
  | { readonly _tag: 'stayed'; readonly reason: string; readonly hint: string; readonly conflict?: true }

/** A row, the account id it becomes, and where it goes. */
interface Planned {
  readonly row: DshAccountRow
  readonly account: string
  readonly placement: Placement
}

const stayed = (reason: string, hint: string): Placement => ({ _tag: 'stayed', reason, hint })
const conflicted = (reason: string, hint: string): Placement => ({ _tag: 'stayed', reason, hint, conflict: true })

/** The one file read, under the DSH home a run was pointed at. */
const storePath = (path: Path.Path, dshHome: string) => path.join(dshHome, 'plugins', 'ai-accounts', 'accounts.json')

/** The notrecode kind a DSH row becomes: `github-copilot` is `copilot`, a keyed row is an API account, the rest its own kind. */
const dshKindOf = (dshKind: string): AccountKind => {
  if (dshKind === 'github-copilot') return 'copilot'
  if (keyedKinds.has(dshKind)) return 'api'
  if (Schema.is(AccountKind)(dshKind)) return dshKind
  return 'api'
}

/**
 * The account id a DSH row gets: `<provider>-<label slug>` from the row's name (`claude-a`, `opencode-go-work`), so an
 * import names accounts for what they are instead of for the route they came from. Two rows that would share a slug get
 * the numeric suffix `AccountSlug.unique` picks; an id an existing account already holds stays a conflict, because an
 * import never overwrites an account.
 */
const accountIdOf = (row: DshAccountRow): string => {
  const account = { kind: dshKindOf(row.kind), provider: keyedKinds.has(row.kind) ? row.kind : null }
  return AccountSlug.of({
    provider: AccountSlug.providerOf(account),
    label: AccountSlug.labelOf({ displayName: row.displayName, source: row.instanceId, account }),
  })
}

/** A row's home once `~/` is expanded: a relative path (or `~user/`) is nobody's CLI home. */
const usableHome = (value: string | null): string | null => (value === null || !value.startsWith('/') ? null : value)

/** The models provider a keyed DSH kind pays: OpenCode Go's API (`opencode-go/*`), Command Code, or Mistral. */
const providerOf = (dshKind: string) => (dshKind === 'commandcode' || dshKind === 'opencode-go' ? dshKind : 'mistral')

const keyedKinds: ReadonlySet<string> = new Set(['opencode-go', 'mistral', 'commandcode'])

/** The alias a keyed row's key would live under in NOTREcode's own secret store, from the variable DSH named. */
const aliasOf = (row: DshAccountRow) => (row.keyVariable ?? `${row.kind}_API_KEY`).replace(/[^A-Za-z0-9_]/gu, '_').toUpperCase()

const loginSteps = (account: string, kind: string) => `notre accounts add --id ${account} --kind ${kind}, then notre accounts sign-in ${account}`

/**
 * A keyed row binds `secret:<the variable DSH names>` when this installation resolves that name (notrecode's own stores, or
 * the keys DSH saved, read at call time): the key is never read here, only its name is checked.
 */
const keyedPlacement = (row: DshAccountRow, account: string, knownSecrets: ReadonlySet<string>): Placement => {
  if (row.keyVariable !== null && knownSecrets.has(row.keyVariable))
    return { _tag: 'secret', kind: 'api', secret: `secret:${row.keyVariable}`, provider: providerOf(row.kind) }
  // The key DSH itself uses for the row (its `refs` key, else the one Vibe or the Command Code CLI saved).
  const rowKey = dshRowAlias(row.instanceId)
  if (knownSecrets.has(rowKey)) return { _tag: 'secret', kind: 'api', secret: `secret:${rowKey}`, provider: providerOf(row.kind) }
  const subscription =
    row.kind === 'opencode-go'
      ? ` Or use the OpenCode Go subscription through its official CLI: notre accounts add --id ${account} --kind opencode, then notre accounts sign-in ${account}.`
      : ''
  return stayed(
    `the ${row.kind} key DSH names (${row.keyVariable === null ? 'none' : `$${row.keyVariable}`}) is neither in NOTREcode's secrets nor in the keys DSH saved`,
    `Store it once: notre secrets set ${aliasOf(row)}, then re-run (or bind another alias: --secrets '{"${row.instanceId}":"secret:ALIAS"}').${subscription}`,
  )
}

/** Where a row with no explicit mapping goes: the home DSH itself points its CLI at, or the key name it reads. */
const placementFor = (row: DshAccountRow, account: string, knownSecrets: ReadonlySet<string>): Placement => {
  if (keyedKinds.has(row.kind)) return keyedPlacement(row, account, knownSecrets)
  const home = usableHome(row.home)
  const shadow = usableHome(row.shadowHome)
  switch (row.kind) {
    case 'codex': {
      // DSH's own layout: a shadow that differs from the shared home is a private `auth.json`; equal paths are DSH's refusal.
      if (home !== null && shadow !== null && shadow === home) return { _tag: 'home', kind: 'codex', profileDir: home }
      if (home !== null && shadow !== null && shadow !== home) return { _tag: 'home', kind: 'codex', profileDir: shadow, privateHome: true }
      if (home !== null) return { _tag: 'home', kind: 'codex', profileDir: home }
      if (shadow !== null) return { _tag: 'home', kind: 'codex', profileDir: shadow, privateHome: true }
      return stayed(
        'the row uses the default Codex home, which DSH resolves at boot and notrecode never guesses',
        `Sign in once in a profile of its own: ${loginSteps(account, 'codex')}.`,
      )
    }
    case 'claude':
      return home === null
        ? stayed(
            'the row uses the default CLAUDE_CONFIG_DIR, which DSH resolves at boot and notrecode never guesses',
            `Sign in once in a profile of its own: ${loginSteps(account, 'claude')}.`,
          )
        : { _tag: 'home', kind: 'claude', profileDir: home }
    case 'vibe':
      return home === null
        ? stayed(
            'the row uses the default VIBE_HOME, which DSH resolves at boot and notrecode never guesses',
            `Sign in once in a profile of its own: ${loginSteps(account, 'vibe')}.`,
          )
        : { _tag: 'home', kind: 'vibe', profileDir: home }
    case 'github-copilot':
      // The GitHub token DSH's own Copilot sign-in holds: the official Copilot CLI starts with it in a private profile.
      if (knownSecrets.has(dshRowAlias(row.instanceId)))
        return { _tag: 'secret', kind: 'copilot', secret: `secret:${dshRowAlias(row.instanceId)}`, provider: null }
      return stayed(
        'DSH holds no Copilot sign-in for this row, and it names no Copilot CLI home to adopt',
        `notre accounts add --id ${account} --kind copilot, then notre accounts sign-in ${account} signs it in through the official CLI; or attach an existing COPILOT_HOME: --homes '{"${row.instanceId}":"/absolute/home"}'.`,
      )
    default:
      return stayed(
        `DSH account kind "${row.kind}" has no notrecode equivalent`,
        'Leave the row in DSH, or open a plan row for the provider it names; nothing here is half imported.',
      )
  }
}

/** What the owner mapped explicitly for a row, if anything: an existing official CLI home, or an existing secret alias. */
const explicitFor = (options: {
  readonly row: DshAccountRow
  readonly account: string
  readonly homes: Readonly<Record<string, string>>
  readonly secrets: Readonly<Record<string, string>>
  readonly knownSecrets: ReadonlySet<string>
}): Placement | undefined => {
  const mapped = options.homes[options.row.instanceId]
  if (mapped !== undefined) {
    if (!mapped.startsWith('/'))
      return stayed(
        `the home mapped for this row is not an absolute path (${mapped})`,
        `Pass the official CLI home's absolute path: --homes '{"${options.row.instanceId}":"<home>/.local/share/opencode"}'.`,
      )
    const kind = options.row.kind === 'opencode-go' ? 'opencode' : options.row.kind === 'github-copilot' ? 'copilot' : options.row.kind
    if (kind !== 'codex' && kind !== 'claude' && kind !== 'vibe' && kind !== 'opencode' && kind !== 'copilot')
      return stayed(
        `DSH account kind "${options.row.kind}" has no notrecode account to attach a home to`,
        'Leave the row in DSH; nothing here is half imported.',
      )
    return { _tag: 'home', kind, profileDir: mapped }
  }
  const bound = options.secrets[options.row.instanceId]
  if (bound === undefined) return undefined
  if (!keyedKinds.has(options.row.kind))
    return stayed(
      `DSH account kind "${options.row.kind}" is a CLI sign-in, so a secret cannot stand for it`,
      `${loginSteps(options.account, options.row.kind)} uses its official CLI.`,
    )
  const alias = bound.slice('secret:'.length)
  if (!options.knownSecrets.has(alias)) return stayed(`the secret alias ${alias} is not set on this installation`, `notre secrets set ${alias}, then re-run.`)
  return { _tag: 'secret', kind: 'api', secret: bound, provider: providerOf(options.row.kind) }
}

/** What this run sends to `accounts.add`: the derived id, the row's layout, and nothing else. */
interface AddInput {
  id: string
  kind: string
  enabled: boolean
  allowExtraUsage: boolean
  displayName?: string
  profileDir?: string
  provider?: string
  secret?: string
}

/** DSH expands a leading `~/` against the person's home when it boots; the same home is the same directory here. */
const expanded = (value: string, userHome: string | null) => (userHome !== null && value.startsWith('~/') ? `${userHome}${value.slice(1)}` : value)

/** A stored row as this run talks about it. */
const projected = (row: StoredRow, userHome: string | null): DshAccountRow => ({
  instanceId: row.instanceId,
  kind: row.kind,
  displayName: row.displayName === undefined || row.displayName.trim() === '' ? null : row.displayName.trim(),
  enabled: row.enabled ?? true,
  home: row.homePath === undefined || row.homePath.trim() === '' ? null : expanded(row.homePath.trim(), userHome),
  shadowHome: row.shadowHomePath === undefined || row.shadowHomePath.trim() === '' ? null : expanded(row.shadowHomePath.trim(), userHome),
  keyVariable: row.apiKeyEnv === undefined || row.apiKeyEnv.trim() === '' ? null : row.apiKeyEnv.trim(),
  extraUsage: row.useExtraUsage === true,
})

const emptyRow: DshAccountRow = {
  instanceId: '?',
  kind: '?',
  displayName: null,
  enabled: true,
  home: null,
  shadowHome: null,
  keyVariable: null,
  extraUsage: false,
}

/** What a run needs to know about the installation it imports onto. */
interface ImportAccountsOptions {
  /** DSH's home; `<dshHome>/plugins/ai-accounts/accounts.json` is the only file read. */
  readonly dshHome: string
  /** `$HOME`, which a `~/` home in the store is relative to; null leaves such a home unresolved. */
  readonly userHome: string | null
  readonly apply: boolean
  /** The source rows `apply` may create; null creates every importable row. */
  readonly only: ReadonlySet<string> | null
  readonly homes: Readonly<Record<string, string>>
  readonly secrets: Readonly<Record<string, string>>
}

/** Reads the store (bounded), maps every row onto an existing home or secret, and with `apply` creates the accounts. */
const importAccounts = Effect.fn('dsh accounts import')(function* (options: ImportAccountsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = storePath(path, options.dshHome)
  const missing = failed(`${file} was not found`, 'Pass --from <dir> naming the DSH home whose accounts you mean: it holds plugins/ai-accounts/accounts.json.')

  const info = yield* fs.stat(file).pipe(Effect.mapError(() => missing))
  if (info.type !== 'File') return yield* failed(`${file} is not a file`, 'Pass --from <dir> naming the DSH home whose accounts you mean.')
  if (Number(info.size) > storeLimitBytes)
    return yield* failed(
      `${file} is ${Number(info.size)} bytes, above the ${storeLimitBytes}-byte bound`,
      'Point --from at the DSH home whose accounts you mean. Only account metadata is read, never a credential.',
    )
  const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => failed(`${file} could not be read`, 'Check the path and its permissions.')))
  const store = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StoredFile))(text).pipe(
    Effect.mapError(() => failed(`${file} is not DSH account metadata`, 'DSH writes {"accounts": [...]} with one row per account; check the file.')),
  )

  const kernel = yield* Kernel
  const existing = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
    Effect.flatMap(output => Schema.decodeUnknownEffect(AccountsListed)(output)),
    Effect.mapError(() =>
      failed(
        'the accounts this installation holds could not be read',
        'Enable the ai-accounts built-in (notre plugins enable ai-accounts), then re-run: it reserves the ids and homes an import must not overwrite.',
      ),
    ),
  )
  // Never a value: `secrets.list` answers aliases, whether each resolves, and where it lives.
  const knownSecrets = yield* kernel.invokeEncoded('secrets.list', {}).pipe(
    Effect.flatMap(output => decodeSecretsListed(output)),
    Effect.map(report => new Set(report.secrets.filter(entry => entry.state === 'set').map(entry => entry.alias))),
    Effect.orElseSucceed(() => new Set<string>()),
  )

  const takenIds = new Map(existing.map(each => [each.account.id, each.account]))
  const takenHomes = new Map(
    existing.flatMap(each => (each.account.profileDir === null || each.account.host !== localHost ? [] : [[each.account.profileDir, each.account] as const])),
  )
  const usedIds = new Map<string, string>()
  const usedHomes = new Map<string, string>()
  const seen = new Set<string>()

  // Store order matters: the first row to claim an id or a home keeps it, and the next one is told so.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one row at a time, so the reservations above are exact
  const planned = yield* Effect.forEach((store.accounts ?? []).slice(0, maxRows), (raw): Effect.Effect<Planned> => {
    const decoded = Schema.decodeUnknownOption(StoredRow)(raw)
    if (Option.isNone(decoded))
      return Effect.succeed({
        row: emptyRow,
        account: '-',
        placement: stayed(
          `a row is not DSH account metadata: ${JSON.stringify(raw).slice(0, 120)}`,
          'Fix that row in DSH, or remove it; nothing here is imported half way.',
        ),
      })
    return place({ fs, row: projected(decoded.value, options.userHome), options, knownSecrets, takenIds, takenHomes, usedIds, usedHomes, seen })
  })

  const created = new Map<string, string>()
  if (options.apply) {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one account per row, in store order, stopping at the first refusal
    for (const each of planned) {
      const placement = each.placement
      if (placement._tag === 'stayed' || (options.only !== null && !options.only.has(each.row.instanceId))) continue
      const input: AddInput = {
        id: each.account,
        kind: placement.kind,
        enabled: each.row.enabled,
        allowExtraUsage: each.row.extraUsage,
      }
      if (each.row.displayName !== null) input.displayName = each.row.displayName
      if (placement._tag === 'home') input.profileDir = placement.profileDir
      else {
        if (placement.provider !== null) input.provider = placement.provider
        input.secret = placement.secret
      }
      const added = yield* Participants.asPartOf('ai-accounts')(kernel.invokeEncoded('accounts.add', input)).pipe(
        Effect.mapError(error =>
          failed(
            `accounts.add refused the row ${each.row.instanceId}: ${error.message}`,
            'Read the message, fix that row (or the id it derives from), then re-run; the accounts this run already created stay.',
          ),
        ),
      )
      const account = yield* Schema.decodeUnknownEffect(Account)(added).pipe(
        Effect.mapError(() => failed('accounts.add answered in an unknown shape', 'Update notrecode: the DSH accounts import and ai-accounts disagree.')),
      )
      created.set(each.row.instanceId, account.id)
    }
  }

  const rows: ReadonlyArray<ImportRow> = planned.map(each => {
    const common = {
      sourceId: each.row.instanceId,
      sourceKind: each.row.kind,
      displayName: each.row.displayName,
      enabled: each.row.enabled,
      home: each.row.home,
      shadowHome: each.row.shadowHome,
      keyVariable: each.row.keyVariable,
      extraUsage: each.row.extraUsage,
      account: each.account,
    }
    const placement = each.placement
    if (placement._tag === 'stayed')
      return {
        ...common,
        action: placement.conflict === true ? ('conflict' as const) : ('skipped' as const),
        kind: null,
        target: null,
        imported: false,
        reason: placement.reason,
        hint: placement.hint,
      }
    const imported = created.has(each.row.instanceId)
    if (placement._tag === 'secret')
      return { ...common, action: 'secret' as const, kind: placement.kind, target: placement.secret, imported, reason: null, hint: null }
    return { ...common, action: 'home' as const, kind: placement.kind, target: placement.profileDir, imported, reason: null, hint: null }
  })

  const counts = {
    rows: rows.length,
    home: rows.filter(each => each.action === 'home').length,
    secret: rows.filter(each => each.action === 'secret').length,
    skipped: rows.filter(each => each.action === 'skipped').length,
    conflict: rows.filter(each => each.action === 'conflict').length,
    imported: created.size,
  }
  yield* Effect.annotateCurrentSpan({ rows: counts.rows, home: counts.home, secret: counts.secret, skipped: counts.skipped })

  const attachable = counts.home + counts.secret
  return {
    source: file,
    applied: options.apply,
    rows: [...rows],
    counts,
    hint:
      attachable === 0
        ? 'No DSH row names a home or an existing secret notrecode can attach. Each row above says what it needs and what to run; nothing was written.'
        : options.apply
          ? `${counts.imported} account(s) imported from ${counts.rows} DSH row(s): \`notre accounts list\` shows them, \`notre accounts sign-in <id>\` signs one in through its official CLI.`
          : `${attachable} DSH row(s) can be attached (${counts.home} home(s), ${counts.secret} secret(s)); nothing was written. Re-run with \`notre accounts import-from dsh --apply\` to create them.`,
  } satisfies ImportResult
})

/** One row: reserve its id and home, take the owner's mapping, then DSH's own rule, then check the home is there. */
const place = Effect.fn('ai-accounts place')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly row: DshAccountRow
  readonly options: ImportAccountsOptions
  readonly knownSecrets: ReadonlySet<string>
  readonly takenIds: ReadonlyMap<string, Account>
  readonly takenHomes: ReadonlyMap<string, Account>
  readonly usedIds: Map<string, string>
  readonly usedHomes: Map<string, string>
  readonly seen: Set<string>
}): Effect.fn.Return<Planned> {
  const { row } = input
  // A row this run already named keeps base; a second row with the same slug takes a numeric suffix. An id an existing
  // account holds stays a conflict below: the import never overwrites an account.
  const base = accountIdOf(row)
  const account = input.usedIds.has(base) ? AccountSlug.unique(base, new Set([...input.takenIds.keys(), ...input.usedIds.keys()])) : base
  const done = (placement: Placement) => Effect.succeed({ row, account, placement })
  if (input.seen.has(row.instanceId))
    return yield* done(conflicted('this DSH row is listed twice in the store', 'Remove the duplicate row in DSH, then re-run.'))
  input.seen.add(row.instanceId)
  input.usedIds.set(account, row.instanceId)
  const chosen =
    explicitFor({ row, account, homes: input.options.homes, secrets: input.options.secrets, knownSecrets: input.knownSecrets }) ??
    placementFor(row, account, input.knownSecrets)
  // A CLI home is the account: a row naming a home an account of its kind already holds is that account, whatever id
  // DSH or detection minted for it, so it reads as already here instead of a conflict or a second id.
  const attachedAs = chosen._tag === 'home' ? input.takenHomes.get(chosen.profileDir) : undefined
  if (chosen._tag === 'home' && attachedAs !== undefined && attachedAs.kind === chosen.kind)
    return {
      row,
      account: attachedAs.id,
      placement: stayed(`already here as ${attachedAs.id}: its CLI home ${chosen.profileDir} is that account`, 'Nothing to do.'),
    }
  const held = input.takenIds.get(account)
  if (held !== undefined)
    return yield* done(
      conflicted(
        `an account named ${account} already exists here (a ${held.kind} account)`,
        `Keep it, or \`notre accounts remove ${account} --confirm\` first: an import never overwrites an account.`,
      ),
    )
  if (chosen._tag !== 'home') return yield* done(chosen)
  if (attachedAs !== undefined)
    return yield* done(
      conflicted(
        `the home ${chosen.profileDir} is already attached as ${attachedAs.id}, a ${attachedAs.kind} account`,
        'Attach this row to an official CLI home of its own with --homes, or remove the account that holds this one.',
      ),
    )
  const claimedBy = input.usedHomes.get(chosen.profileDir)
  if (claimedBy !== undefined)
    return yield* done(
      conflicted(
        `the home ${chosen.profileDir} is already attached by the DSH row ${claimedBy}`,
        'Give one of the two rows its own home (both DSH rows name the same directory), then re-run.',
      ),
    )
  input.usedHomes.set(chosen.profileDir, row.instanceId)
  const there = yield* input.fs.stat(chosen.profileDir).pipe(
    Effect.map(info => info.type === 'Directory'),
    Effect.orElseSucceed(() => false),
  )
  if (there) return yield* done(chosen)
  if (chosen.privateHome === true)
    return yield* done(
      stayed(
        `the private Codex home (DSH's shadow home) ${chosen.profileDir} does not exist yet`,
        `Sign that account in with \`CODEX_HOME=${chosen.profileDir} codex login\`, or attach the home you mean with --homes; notrecode never seeds a credential.`,
      ),
    )
  return yield* done(
    stayed(
      `the home ${chosen.profileDir} this row names does not exist`,
      `Sign the account in once in a profile of its own (${loginSteps(account, chosen.kind)}), or attach the home you mean with --homes.`,
    ),
  )
})

/**
 * The store names accounts and homes on this machine, so only the person at its keyboard reads it: an agent, a remote
 * caller, a guest, a project config or a shared profile is refused before a file is looked at or an account changes.
 */
const personOnly = Effect.gen(function* () {
  const participant = (yield* CurrentInvocation).participant
  if (!Participants.actsAsPerson(participant)) return yield* refusedCaller(participant)
  // The person at this machine (in process, or the owner's own session), or a person's credential the server granted
  // this owner-only operation by name: never a grant that only covers other operations.
  if (yield* callerRootedAtOwner) return
  if ((yield* CallerGrant)?.has(accountsImportFrom.id) === true) return
  return yield* refusedCaller(participant)
})

const refusedCaller = (participant: { readonly kind: string; readonly id: string }) =>
  failed(
    `only a person at this installation may import DSH accounts (${participant.kind} ${participant.id} asked)`,
    'Run `notre accounts import-from dsh` yourself (add --apply to create the accounts), or press Import from DSH in Settings › AI accounts; an agent, a remote caller or a project config cannot read the DSH store or attach a CLI home.',
  )

/** One environment variable, as the process the runtime booted in sees it; absent is absent, never a failure. */
const variable = (name: string) => Config.option(Config.String(name)).pipe(Effect.orElseSucceed((): Option.Option<string> => Option.none()))

/** The DSH home a run reads: the flag, then the one resolver (`$DSH_HOME`, else DSH's documented default). */
const dshHomeOf = Effect.fn('dsh accounts home')(function* (given: string | undefined) {
  const path = yield* Path.Path
  if (given !== undefined) return given
  const host = yield* Host
  const env = yield* InstallationDirectories.environment
  const dshHome = InstallationDirectories.harnessesOf({ env, platform: host.platform, path }).dsh
  if (dshHome === undefined || !path.isAbsolute(dshHome))
    return yield* failed('the DSH home could not be worked out', 'Pass --from <dir> (or set DSH_HOME) to name the DSH home whose accounts you mean.')

  return dshHome
})

const nothingToImport = (file: string): ImportResult => ({
  source: file,
  applied: false,
  rows: [],
  counts: { rows: 0, home: 0, secret: 0, skipped: 0, conflict: 0, imported: 0 },
  hint: `No DSH home on this machine (${file} is absent): nothing to import. Pass --from <dir> if DSH lives elsewhere.`,
})

/** `accounts.importFrom { source: 'dsh' }`: person-only, then the DSH home, then a preview or, with `apply`, the accounts. */
export const importFromDsh = Effect.fn('accounts import-from dsh')(function* (input: {
  readonly from?: string | undefined
  readonly apply?: boolean | undefined
  readonly only?: ReadonlyArray<string> | undefined
  readonly homes?: Readonly<Record<string, string>> | undefined
  readonly secrets?: Readonly<Record<string, string>> | undefined
}) {
  // Before the store is read and before any account changes: this names homes on this machine.
  yield* personOnly
  const dshHome = yield* dshHomeOf(input.from)
  // No DSH on this machine is nothing to bring over, not a failure: setup and doctor ask this preview on every run. A
  // home the caller named still fails when it holds no store, since that names a mistake.
  if (input.from === undefined) {
    const fs = yield* FileSystem.FileSystem
    const file = storePath(yield* Path.Path, dshHome)
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return nothingToImport(file)
  }
  const userHome = Option.getOrNull(Option.filter(yield* variable('HOME'), each => each.trim().startsWith('/')))
  return yield* importAccounts({
    dshHome,
    userHome: userHome === null ? null : userHome.trim(),
    apply: input.apply === true,
    only: input.only === undefined ? null : new Set(input.only),
    homes: input.homes ?? {},
    secrets: input.secrets ?? {},
  })
})

/** `notre accounts import-from dsh [--apply]`, the agent tool, the MCP tool and the palette row: one declaration. */
export const importFromExposure: Exposure = {
  _tag: 'Tool',
  operation: accountsImportFrom.id,
  title: 'Import AI accounts from DSH',
  render: {
    _tag: 'Table',
    rows: 'rows',
    columns: [
      { label: 'row', value: '{sourceId}' },
      { label: 'kind', value: '{sourceKind}' },
      { label: 'name', value: '{displayName}' },
      { label: 'on', value: '{enabled|yes:yes|no:no}' },
      { label: 'action', value: '{action}' },
      { label: 'account', value: '{account}[[ ({kind})]]' },
      { label: 'target', value: '{target}' },
      { label: 'imported', value: '{imported|yes:yes|no:no}' },
      { label: 'why not', value: '{reason}' },
      { label: 'next', value: '{hint|brief:60}' },
    ],
    after: [
      'imported {counts.imported} of {counts.rows} row(s): {counts.home} home(s), {counts.secret} secret(s), {counts.skipped} skipped, {counts.conflict} reserved',
      { status: '{hint}' },
    ],
  },
  cli: { positional: ['source'] },
}
