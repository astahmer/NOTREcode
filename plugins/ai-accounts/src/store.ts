import { Kernel } from '@notrecode/kernel/kernel-service'
import { accountAnnouncement } from './contracts.ts'
import type { Migration } from '@notrecode/storage'
import { Clock, Effect, Option, PubSub, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { AccountSlug } from './account-slug.ts'
import { type ClaudeAllowRecord, ClaudeProfileSettings } from './claude-settings.ts'
import {
  Account,
  type AccountCards,
  type AccountChange,
  AccountKind,
  AccountStoreFailure,
  AuthStatus,
  Quota,
  type QuotaReadingSpan,
  QuotaWindow,
} from './contracts.ts'
import { makeOtherServers } from './other-servers.ts'

/**
 * Whether an id is one the old default derivation made, rather than one a person typed: a DSH import slug
 * (`claude_work_<32 hex>`, `opencode-go_work`), an adopted `<kind>-default`, an `<kind>-1` from `accounts.add`, or
 * the route `claude-work` a DSH instance named itself.
 */
const oldDefaultId = (id: string) =>
  id.includes('_') || id.endsWith('-default') || /^[a-z0-9]+-\d+$/u.test(id) || /^(claude|codex|opencode|copilot|vibe)-work$/u.test(id)

/** Whether another plugin's table exists yet (this plugin's migration may run before that plugin's own). */
const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`.pipe(Effect.map(found => found.length > 0))

/** Moves one account to its new id across its own tables and the two places that keep the id as a plain column. */
const renameAccount = Effect.fn('ai accounts rename account')(function* (options: {
  readonly sql: SqlClient.SqlClient
  readonly from: string
  readonly to: string
  readonly usage: boolean
  readonly receipts: boolean
}) {
  const sql = options.sql
  yield* sql`INSERT INTO ai_accounts (id, kind, display_name, host, profile_dir, profile_owned, secret, provider, enabled, priority, labels, allow_extra_usage, created_at)
      SELECT ${options.to}, kind, display_name, host, profile_dir, profile_owned, secret, provider, enabled, priority, labels, allow_extra_usage, created_at FROM ai_accounts WHERE id = ${options.from}`
  yield* sql`UPDATE ai_accounts_state SET account_id = ${options.to} WHERE account_id = ${options.from}`
  yield* sql`UPDATE ai_accounts_sticky SET account_id = ${options.to} WHERE account_id = ${options.from}`
  yield* sql`UPDATE ai_accounts_model_settings SET account_id = ${options.to} WHERE account_id = ${options.from}`
  if (options.usage) yield* sql`UPDATE usage_entries SET account = ${options.to} WHERE account = ${options.from}`
  if (options.receipts) yield* sql`UPDATE ai_provision_receipts SET account = ${options.to} WHERE account = ${options.from}`
  yield* sql`DELETE FROM ai_accounts WHERE id = ${options.from}`
  yield* sql`INSERT INTO ai_account_ids (old_id, new_id) VALUES (${options.from}, ${options.to})`
})

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-ai-accounts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE ai_accounts (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            display_name TEXT NOT NULL,
            host TEXT NOT NULL,
            profile_dir TEXT,
            profile_owned INTEGER NOT NULL,
            secret TEXT,
            provider TEXT,
            enabled INTEGER NOT NULL,
            priority INTEGER NOT NULL,
            labels TEXT NOT NULL,
            allow_extra_usage INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          )`,
          sql`CREATE TABLE ai_accounts_state (
            account_id TEXT PRIMARY KEY REFERENCES ai_accounts (id) ON DELETE CASCADE,
            auth TEXT,
            quota TEXT,
            exhausted_until INTEGER,
            exhausted_reason TEXT,
            last_used_at INTEGER
          )`,
          sql`CREATE TABLE ai_accounts_sticky (
            thread_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            account_id TEXT NOT NULL REFERENCES ai_accounts (id) ON DELETE CASCADE,
            PRIMARY KEY (thread_id, kind)
          )`,
        ]),
      ),
    ),
  },
  {
    // A person's choice of account for a thread ("Use this account for this thread"): routing takes it under every
    // strategy while it is usable, and a fallback never overwrites it.
    id: '008-ai-accounts-thread-pin',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts_sticky ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`),
  },
  {
    // The AI accounts panel's per-account model settings (shown, favourites, order, efforts, windows, custom models):
    // one JSON document per account, decoded through `StoredModelSettings` on every read.
    id: '009-ai-accounts-model-settings',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE ai_accounts_model_settings (
        account_id TEXT PRIMARY KEY REFERENCES ai_accounts (id) ON DELETE CASCADE,
        settings TEXT NOT NULL
      )`,
    ),
  },
  {
    // The default account id used to be the route it came from (`claude_work_<32 hex>`), which names every Claude
    // account "work" and says nothing a person can read. An id that derivation made becomes `<provider>-<label slug>`
    // (`claude-a`), unique with a numeric suffix; a person's own id is left alone. Every reference to the old ids follows
    // in the same boot (`./account-id-sweep.ts`), which consumes the mapping recorded here.
    id: '010-ai-accounts-slugs',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql<{
        readonly id: string
        readonly kind: string
        readonly display_name: string
        readonly provider: string | null
      }>`SELECT id, kind, display_name, provider FROM ai_accounts ORDER BY created_at ASC, id ASC`
      const taken = new Set(rows.map(row => row.id))
      const renames: Array<{ readonly from: string; readonly to: string }> = []
      for (const row of rows) {
        if (!oldDefaultId(row.id)) continue
        const account = { kind: Schema.is(AccountKind)(row.kind) ? row.kind : ('api' as const), provider: row.provider }
        const to = AccountSlug.unique(
          AccountSlug.of({ provider: AccountSlug.providerOf(account), label: AccountSlug.labelOf({ displayName: row.display_name, source: row.id, account }) }),
          taken,
        )
        if (to === row.id) continue
        taken.delete(row.id)
        taken.add(to)
        renames.push({ from: row.id, to })
      }
      if (renames.length === 0) return
      yield* sql`CREATE TABLE IF NOT EXISTS ai_account_ids (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)`
      const usage = yield* hasTable(sql, 'usage_entries')
      const receipts = yield* hasTable(sql, 'ai_provision_receipts')
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one account at a time: the child rows must move before its own row is deleted
      for (const rename of renames) yield* renameAccount({ sql, from: rename.from, to: rename.to, usage, receipts })
    }),
  },
  {
    // A CLI home is one account: an id folded into the account that holds its home (`accounts.mergeHomes`) keeps
    // answering as that account. The `ai_accounts` prefix keeps the id sweep from rewriting the alias itself.
    id: '011-ai-accounts-aliases',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`CREATE TABLE ai_accounts_aliases (alias TEXT PRIMARY KEY, account_id TEXT NOT NULL)`),
  },
  {
    // The models one API-key account may be routed for, as a JSON array of `<provider>/<model>` ids; NULL lets every
    // model of its provider through.
    id: '012-ai-accounts-model-allow-list',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts ADD COLUMN models TEXT`),
  },
  {
    // The identity an account must be signed in as (an email, an organization or a login): a login naming another one fails.
    id: '013-ai-accounts-expected-identity',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts ADD COLUMN expected_identity TEXT`),
  },
  {
    // Every quota reading, so a drained account shows when it moved (`accounts.quotaHistory`): equal readings in a row
    // stretch one span instead of adding a row each minute.
    id: '014-ai-accounts-quota-readings',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE ai_accounts_quota_readings (
        account_id TEXT NOT NULL REFERENCES ai_accounts (id) ON DELETE CASCADE,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        windows TEXT NOT NULL,
        PRIMARY KEY (account_id, first_at)
      ) WITHOUT ROWID`,
    ),
  },
  {
    // The accounts a person removed, so a profile's declaration does not create them again at the next start.
    id: '016-ai-accounts-removed',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE ai_accounts_removed (id TEXT PRIMARY KEY, profile_dir TEXT, removed_at INTEGER NOT NULL)`,
    ),
  },
  {
    // Whether a Mistral API-key account may spend its API credit (`accounts.update`): off until explicitly enabled.
    id: '016-ai-accounts-spend-credit',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts ADD COLUMN spend_credit INTEGER NOT NULL DEFAULT 0`),
  },
  {
    // What each Claude profile's `settings.json` held before this plugin wrote its own keys into it, so taking them away
    // gives a person their own values back instead of guessing (`ClaudeProfileSettings`).
    id: '017-ai-accounts-claude-settings',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE ai_accounts_claude_settings (
        profile_dir TEXT PRIMARY KEY,
        record TEXT NOT NULL,
        written_at INTEGER NOT NULL
      ) WITHOUT ROWID`,
    ),
  },
  {
    id: '018-ai-accounts-maximums',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts ADD COLUMN maximums TEXT`),
  },
  {
    id: '019-ai-accounts-reset-opt-in',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts ADD COLUMN use_before_reset INTEGER NOT NULL DEFAULT 0`),
  },
  {
    // A Mistral API-key account's Vibe lane (on unless a person switches it off) and whether the list draws its lanes apart.
    id: '018-ai-accounts-mistral-lanes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`ALTER TABLE ai_accounts ADD COLUMN run_vibe INTEGER NOT NULL DEFAULT 1`,
        sql`ALTER TABLE ai_accounts ADD COLUMN cards TEXT NOT NULL DEFAULT 'one'`,
      ),
    ),
  },
  {
    // When a person chose the thread's account: a turn that ran since says which account really answers.
    id: '018-ai-accounts-sticky-pinned-at',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE ai_accounts_sticky ADD COLUMN pinned_at INTEGER NOT NULL DEFAULT 0`),
  },
]

/** One account's own model settings as stored; `inherit` pauses the rest without dropping it. */
export const StoredModelSettings = Schema.Struct({
  inherit: Schema.Boolean,
  defaultEffort: Schema.NullOr(Schema.String),
  hidden: Schema.Array(Schema.String),
  favorites: Schema.Array(Schema.String),
  order: Schema.Array(Schema.String),
  efforts: Schema.Record(Schema.String, Schema.String),
  contextWindows: Schema.Record(Schema.String, Schema.Int),
  custom: Schema.Array(Schema.String),
})
export type StoredModelSettings = typeof StoredModelSettings.Type

/** A new account inherits the provider defaults, as DSH's do, with nothing of its own yet. */
export const defaultModelSettings: StoredModelSettings = {
  inherit: true,
  defaultEffort: null,
  hidden: [],
  favorites: [],
  order: [],
  efforts: {},
  contextWindows: {},
  custom: [],
}

const decodeModelSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredModelSettings))
const encodeModelSettings = Schema.encodeEffect(Schema.fromJsonString(StoredModelSettings))

const AccountRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  display_name: Schema.String,
  host: Schema.String,
  profile_dir: Schema.NullOr(Schema.String),
  profile_owned: Schema.Number,
  secret: Schema.NullOr(Schema.String),
  provider: Schema.NullOr(Schema.String),
  enabled: Schema.Number,
  priority: Schema.Number,
  labels: Schema.String,
  models: Schema.NullOr(Schema.String),
  use_before_reset: Schema.Number,
  maximums: Schema.NullOr(Schema.String),
  allow_extra_usage: Schema.Number,
  spend_credit: Schema.Number,
  run_vibe: Schema.Number,
  cards: Schema.String,
  expected_identity: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
})
type AccountRow = typeof AccountRow.Type

const StateRow = Schema.Struct({
  account_id: Schema.String,
  auth: Schema.NullOr(Schema.String),
  quota: Schema.NullOr(Schema.String),
  exhausted_until: Schema.NullOr(Schema.Number),
  exhausted_reason: Schema.NullOr(Schema.String),
  last_used_at: Schema.NullOr(Schema.Number),
})

const decodeAccount = Schema.decodeUnknownEffect(Account)
const decodeAuth = Schema.decodeUnknownEffect(Schema.fromJsonString(AuthStatus))
const decodeQuota = Schema.decodeUnknownEffect(Schema.fromJsonString(Quota))
const encodeAuth = Schema.encodeEffect(Schema.fromJsonString(AuthStatus))
const encodeQuota = Schema.encodeEffect(Schema.fromJsonString(Quota))

const encodeWindows = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(QuotaWindow)))

const decodeWindows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(QuotaWindow)))
const decodeLabels = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

export interface StoredAccount {
  readonly account: Account
  /** True when notrecode created the profile directory, so `deleteProfile` may remove it. */
  readonly profileOwned: boolean
}

export interface AccountState {
  readonly auth: AuthStatus | null
  readonly quota: Quota | null
  readonly exhaustedUntil: number | null
  readonly exhaustedReason: string | null
  readonly lastUsedAt: number | null
}

const emptyState: AccountState = { auth: null, quota: null, exhaustedUntil: null, exhaustedReason: null, lastUsedAt: null }

const storeFailure = (what: string) => () =>
  new AccountStoreFailure({
    message: `could not ${what} in the accounts table`,
    hint: 'Check that the NOTREcode database is writable and migrated (notre doctor), then retry.',
  })

const fromRow = Effect.fn('from row')(function* (row: AccountRow) {
  const labels = yield* decodeLabels(row.labels)
  const models = row.models === null ? null : yield* decodeLabels(row.models)
  const kernel = yield* Effect.serviceOption(Kernel)
  const announcement =
    row.kind === 'codex' && Option.isSome(kernel) ? yield* kernel.value.invoke(accountAnnouncement, {}).pipe(Effect.orElseSucceed(() => null)) : null
  const account = yield* decodeAccount({
    ...(announcement ? { announcement } : {}),
    ...(row.kind === 'codex' ? { useFullyBeforeAnnouncedReset: row.use_before_reset === 1 } : {}),
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    host: row.host,
    profileDir: row.profile_dir,
    secret: row.secret,
    provider: row.provider,
    enabled: row.enabled === 1,
    priority: row.priority,
    labels,
    ...(models === null ? {} : { models }),
    ...(row.maximums === null ? {} : { maximums: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(row.maximums) }),
    allowExtraUsage: row.allow_extra_usage === 1,
    ...(row.kind === 'api' && row.provider === 'mistral' ? { spendCredit: row.spend_credit === 1, runVibe: row.run_vibe === 1, cards: row.cards } : {}),
    ...(row.expected_identity === null ? {} : { expectedIdentity: row.expected_identity }),
    createdAt: row.created_at,
  })

  return { account, profileOwned: row.profile_owned === 1 }
})

const nullable = <A, E>(value: string | null, decode: (value: string) => Effect.Effect<A, E>) =>
  value === null ? Effect.succeed(null) : Effect.orElseSucceed(decode(value), () => null)

/** A reading without the times it was taken at. */
const untimed = <A extends { readonly checkedAt: number }>(reading: A): A => ({
  ...reading,
  checkedAt: 0,
  ...('fullReadAt' in reading ? { fullReadAt: 0 } : {}),
  ...('lowerSaidAt' in reading ? { lowerSaidAt: 0 } : {}),
})

/**
 * What a new reading tells a view: `state` when it says something the last one did not, `checked` when only its time
 * moved (a re-read that found the account as it was, which every minute's refresh of a stale reading mostly is).
 */
const readingChange = <A extends { readonly checkedAt: number }, E>(input: {
  readonly before: A | null
  readonly after: A
  readonly encode: (reading: A) => Effect.Effect<string, E>
}): Effect.Effect<AccountChange['change'], E> =>
  input.before === null
    ? Effect.succeed('state')
    : Effect.map(Effect.all([input.encode(untimed(input.before)), input.encode(untimed(input.after))]), ([before, after]) =>
        before === after ? 'checked' : 'state',
      )

/**
 * The accounts table and the per-account routing state, over the `SqlClient` the entry point provides. Every write that
 * changes an account is published on `changed` (`accounts.watch`), so every view of the accounts reads them again at once
 * instead of on its next poll; a write that changes nothing (the same route, the same exhaustion) is not, and a reading
 * that only moved its time is published as `checked`.
 */
export const makeStore = (options: { readonly sql: SqlClient.SqlClient; readonly changed: PubSub.PubSub<AccountChange> }) => {
  const sql = options.sql
  const otherServers = makeOtherServers(sql)
  const publish = (account: string, change: AccountChange['change']) =>
    Effect.andThen(otherServers.wroteHere([account]), PubSub.publish(options.changed, { account, change }))
  const announce =
    (account: string, change: AccountChange['change']) =>
    <A, E, R>(write: Effect.Effect<A, E, R>) =>
      Effect.tap(write, () => publish(account, change))
  const rows = (query: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
    Effect.flatMap(query, found => Effect.forEach(found, row => Effect.flatMap(Schema.decodeUnknownEffect(AccountRow)(row), fromRow)))

  const list = (filter: { readonly kind?: string; readonly host?: string; readonly enabled?: boolean }) =>
    rows(sql`SELECT * FROM ai_accounts ORDER BY priority ASC, created_at ASC, rowid ASC`).pipe(
      Effect.map(found =>
        found.filter(
          stored =>
            (filter.kind === undefined || stored.account.kind === filter.kind) &&
            (filter.host === undefined || stored.account.host === filter.host) &&
            (filter.enabled === undefined || stored.account.enabled === filter.enabled),
        ),
      ),
      Effect.mapError(storeFailure('read accounts')),
    )

  const get = (id: string) =>
    rows(
      sql`SELECT * FROM ai_accounts WHERE id = ${id} OR id = (SELECT account_id FROM ai_accounts_aliases WHERE alias = ${id}) ORDER BY id = ${id} DESC LIMIT 1`,
    ).pipe(
      Effect.map(found => Option.fromNullishOr(found[0])),
      Effect.mapError(storeFailure('read the account')),
    )

  const insert = (stored: StoredAccount) =>
    Effect.gen(function* () {
      const account = stored.account
      yield* sql`INSERT INTO ai_accounts (id, kind, display_name, host, profile_dir, profile_owned, secret, provider, enabled, priority, labels, models, allow_extra_usage, expected_identity, created_at)
        VALUES (${account.id}, ${account.kind}, ${account.displayName}, ${account.host}, ${account.profileDir}, ${stored.profileOwned ? 1 : 0}, ${account.secret},
          ${account.provider}, ${account.enabled ? 1 : 0}, ${account.priority}, ${JSON.stringify(account.labels)}, ${account.models === undefined ? null : JSON.stringify(account.models)}, ${account.allowExtraUsage ? 1 : 0}, ${account.expectedIdentity ?? null}, ${account.createdAt})`
      yield* sql`INSERT INTO ai_accounts_state (account_id) VALUES (${account.id})`
      yield* sql`DELETE FROM ai_accounts_removed WHERE id = ${account.id} OR profile_dir = ${account.profileDir}`
    }).pipe(sql.withTransaction, Effect.mapError(storeFailure('add the account')), announce(stored.account.id, 'added'))

  const setEnabled = (id: string, enabled: boolean) =>
    sql`UPDATE ai_accounts SET enabled = ${enabled ? 1 : 0} WHERE id = ${id}`.pipe(
      Effect.asVoid,
      Effect.mapError(storeFailure('update the account')),
      announce(id, 'updated'),
    )

  const update = (
    id: string,
    change: {
      readonly displayName: string
      readonly useFullyBeforeAnnouncedReset: boolean | undefined
      readonly maximumWindow: 'weekly' | 'session' | 'monthly' | undefined
      readonly maximumPercent: number | undefined
      readonly allowExtraUsage: boolean
      readonly spendCredit: boolean
      readonly runVibe: boolean
      readonly cards: AccountCards
      readonly models: ReadonlyArray<string> | null
      readonly labels: ReadonlyArray<string>
    },
  ) =>
    sql`UPDATE ai_accounts SET use_before_reset = COALESCE(${change.useFullyBeforeAnnouncedReset === undefined ? null : Number(change.useFullyBeforeAnnouncedReset)}, use_before_reset), maximums = CASE WHEN ${change.maximumWindow ?? null} IS NULL THEN maximums ELSE NULLIF(json_patch(COALESCE(maximums, '{}'), ${JSON.stringify({ [change.maximumWindow ?? '']: change.maximumPercent ?? null })}), '{}') END, display_name = ${change.displayName}, allow_extra_usage = ${change.allowExtraUsage ? 1 : 0}, spend_credit = ${change.spendCredit ? 1 : 0}, run_vibe = ${change.runVibe ? 1 : 0}, cards = ${change.cards}, models = ${change.models === null ? null : JSON.stringify(change.models)}, labels = ${JSON.stringify(change.labels)} WHERE id = ${id}`.pipe(
      Effect.asVoid,
      Effect.mapError(storeFailure('update the account')),
      announce(id, 'updated'),
    )

  /** Rewrites the priorities of `ids` to 0, 1, 2… in that order, in one transaction. */
  const reorder = (ids: ReadonlyArray<string>) =>
    Effect.forEach(ids, (id, index) => sql`UPDATE ai_accounts SET priority = ${index} WHERE id = ${id}`, { discard: true }).pipe(
      sql.withTransaction,
      Effect.mapError(storeFailure('reorder the accounts')),
      Effect.tap(() => otherServers.wroteHere(ids)),
      Effect.tap(() =>
        PubSub.publishAll(
          options.changed,
          ids.map(account => ({ account, change: 'updated' as const })),
        ),
      ),
    )

  /** The account's own model settings, or the defaults before it has any (a row that no longer decodes reads as defaults). */
  const modelSettings = (id: string) =>
    sql<{ readonly settings: string }>`SELECT settings FROM ai_accounts_model_settings WHERE account_id = ${id}`.pipe(
      Effect.mapError(storeFailure('read the model settings')),
      Effect.flatMap(found => {
        const row = found[0]
        return row === undefined ? Effect.succeed(defaultModelSettings) : Effect.orElseSucceed(decodeModelSettings(row.settings), () => defaultModelSettings)
      }),
    )

  const saveModelSettings = (id: string, settings: StoredModelSettings) =>
    Effect.flatMap(
      encodeModelSettings(settings),
      json => sql`INSERT INTO ai_accounts_model_settings (account_id, settings) VALUES (${id}, ${json})
        ON CONFLICT (account_id) DO UPDATE SET settings = excluded.settings`,
    ).pipe(Effect.asVoid, Effect.mapError(storeFailure('record the model settings')), announce(id, 'updated'))

  /** The accounts a person removed and did not add again, with the CLI home each one held. */
  const removed = () =>
    sql<{ readonly id: string; readonly profile_dir: string | null }>`SELECT id, profile_dir FROM ai_accounts_removed`.pipe(
      Effect.map(rows => rows.map(row => ({ id: row.id, profileDir: row.profile_dir }))),
      Effect.mapError(storeFailure('read the removed accounts')),
    )

  /** Doctor needs only the matching names and times. The profile paths used by reconciliation stay in this plugin. */
  const removalsFor = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed([])
      : sql<{ readonly id: string; readonly removedAt: number }>`SELECT id, removed_at AS "removedAt" FROM ai_accounts_removed
          WHERE ${sql.in('id', ids)} ORDER BY id`.pipe(Effect.mapError(storeFailure('read the removed accounts')))

  const remove = (id: string, removedAt: number) =>
    Effect.all([
      sql`INSERT OR REPLACE INTO ai_accounts_removed (id, profile_dir, removed_at) SELECT id, profile_dir, ${removedAt} FROM ai_accounts WHERE id = ${id}`,
      sql`DELETE FROM ai_accounts_model_settings WHERE account_id = ${id}`,
      sql`DELETE FROM ai_accounts_catalogs WHERE account_id = ${id}`,
      sql`DELETE FROM ai_accounts_sticky WHERE account_id = ${id}`,
      sql`DELETE FROM ai_accounts_state WHERE account_id = ${id}`,
      sql`DELETE FROM ai_accounts_aliases WHERE account_id = ${id}`,
      sql`DELETE FROM ai_accounts WHERE id = ${id}`,
    ]).pipe(sql.withTransaction, Effect.asVoid, Effect.mapError(storeFailure('remove the account')), announce(id, 'removed'))

  /**
   * Folds the account `from` into `into`, which holds the same CLI home: its thread pins, usage and provisioning
   * receipts move, its model settings move only when `into` has none, and `from` becomes an alias of `into`. The id
   * sweep (`rewriteAccountIdReferences`) then follows the `ai_account_ids` row recorded here into every other table and
   * the config files. Answers what moved, for the log.
   */
  const fold = (input: { readonly from: string; readonly into: string }) =>
    Effect.gen(function* () {
      const { from, into } = input
      const source = yield* get(from)
      if (Option.isSome(source) && source.value.account.maximums !== undefined)
        return yield* new AccountStoreFailure({
          message: `${from} has a usage maximum.`,
          hint: `Set the same maximum on ${into}, then clear it on ${from} in AI accounts before merging.`,
        })
      const count = (query: Effect.Effect<ReadonlyArray<{ readonly moved: number }>, unknown>) => Effect.map(query, found => found[0]?.moved ?? 0)
      const pins = yield* count(sql<{ readonly moved: number }>`SELECT COUNT(*) AS moved FROM ai_accounts_sticky WHERE account_id = ${from}`)
      yield* sql`UPDATE ai_accounts_sticky SET account_id = ${into} WHERE account_id = ${from}`
      yield* sql`UPDATE OR IGNORE ai_accounts_model_settings SET account_id = ${into} WHERE account_id = ${from}`
      yield* sql`DELETE FROM ai_accounts_model_settings WHERE account_id = ${from}`
      const usage = (yield* hasTable(sql, 'usage_entries'))
        ? yield* count(sql<{ readonly moved: number }>`SELECT COUNT(*) AS moved FROM usage_entries WHERE account = ${from}`)
        : 0
      if (usage > 0) yield* sql`UPDATE usage_entries SET account = ${into} WHERE account = ${from}`
      if (yield* hasTable(sql, 'ai_provision_receipts')) yield* sql`UPDATE ai_provision_receipts SET account = ${into} WHERE account = ${from}`
      // An account in use keeps being used: the kept id is enabled when either was.
      yield* sql`UPDATE ai_accounts SET enabled = MAX(enabled, (SELECT enabled FROM ai_accounts WHERE id = ${from})) WHERE id = ${into}`
      yield* sql`DELETE FROM ai_accounts_catalogs WHERE account_id = ${from}`
      yield* sql`DELETE FROM ai_accounts_state WHERE account_id = ${from}`
      yield* sql`DELETE FROM ai_accounts WHERE id = ${from}`
      yield* sql`UPDATE ai_accounts_aliases SET account_id = ${into} WHERE account_id = ${from}`
      yield* sql`INSERT INTO ai_accounts_aliases (alias, account_id) VALUES (${from}, ${into})`
      yield* sql`CREATE TABLE IF NOT EXISTS ai_account_ids (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)`
      yield* sql`INSERT OR REPLACE INTO ai_account_ids (old_id, new_id) VALUES (${from}, ${into})`

      return { pins, usage }
    }).pipe(
      sql.withTransaction,
      Effect.mapError(error => (error instanceof AccountStoreFailure ? error : storeFailure('fold the account')())),
      announce(input.from, 'removed'),
      announce(input.into, 'updated'),
    )

  const states = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const found = yield* sql`SELECT * FROM ai_accounts_state`
      const decoded = yield* Effect.forEach(found, raw =>
        Effect.gen(function* () {
          const row = yield* Schema.decodeUnknownEffect(StateRow)(raw)
          const state: AccountState = {
            auth: yield* nullable(row.auth, decodeAuth),
            quota: yield* nullable(row.quota, decodeQuota),
            exhaustedUntil: row.exhausted_until,
            exhaustedReason: row.exhausted_reason,
            lastUsedAt: row.last_used_at,
          }

          return [row.account_id, state] as const
        }),
      )

      const byId = new Map(decoded)
      return new Map(ids.map(id => [id, byId.get(id) ?? emptyState]))
    }).pipe(Effect.mapError(storeFailure('read account state')))

  const state = (id: string) => Effect.map(states([id]), found => found.get(id) ?? emptyState)

  const saveAuth = (status: AuthStatus) =>
    Effect.gen(function* () {
      const before = (yield* state(status.account)).auth
      yield* sql`UPDATE ai_accounts_state SET auth = ${yield* encodeAuth(status)} WHERE account_id = ${status.account}`
      return yield* readingChange({ before, after: status, encode: encodeAuth })
    }).pipe(
      Effect.mapError(storeFailure('record the auth status')),
      Effect.flatMap(change => publish(status.account, change)),
      Effect.asVoid,
    )

  /** Stretches the account's last reading span when the windows read the same, else opens a new one. */
  const keepReading = (quota: Quota) =>
    Effect.gen(function* () {
      if (quota.state !== 'known' || quota.windows.length === 0) return
      const windows = yield* encodeWindows(quota.windows)
      const [last] = yield* sql<{ readonly first_at: number; readonly windows: string }>`SELECT first_at, windows FROM ai_accounts_quota_readings
        WHERE account_id = ${quota.account} ORDER BY first_at DESC LIMIT 1`
      if (last !== undefined && last.windows === windows && last.first_at <= quota.checkedAt) {
        yield* sql`UPDATE ai_accounts_quota_readings SET last_at = MAX(last_at, ${quota.checkedAt}) WHERE account_id = ${quota.account} AND first_at = ${last.first_at}`
        return
      }
      yield* sql`INSERT INTO ai_accounts_quota_readings (account_id, first_at, last_at, windows) VALUES (${quota.account}, ${quota.checkedAt}, ${quota.checkedAt}, ${windows})
        ON CONFLICT (account_id, first_at) DO UPDATE SET last_at = excluded.last_at, windows = excluded.windows`
    })

  /** The reading in force at `from`, then every span that started inside `[from, to)`, oldest first. */
  const quotaHistory = (query: {
    readonly account: string
    readonly from: number
    readonly to: number
    readonly thin?: { readonly every: number; readonly before: number } | undefined
  }) =>
    Effect.gen(function* () {
      const range = sql`account_id = ${query.account} AND first_at < ${query.to} AND first_at >= COALESCE((SELECT MAX(first_at) FROM ai_accounts_quota_readings WHERE account_id = ${query.account} AND first_at <= ${query.from}), 0)`
      const rows =
        query.thin === undefined
          ? yield* sql<{ readonly first_at: number; readonly last_at: number; readonly windows: string }>`SELECT first_at, last_at, windows
              FROM ai_accounts_quota_readings WHERE ${range} ORDER BY first_at ASC`
          : yield* sql<{ readonly first_at: number; readonly last_at: number; readonly windows: string }>`SELECT first_at, last_at, windows
              FROM ai_accounts_quota_readings WHERE ${range}
                AND (first_at >= ${query.thin.before} OR first_at IN (
                  SELECT MAX(first_at) FROM ai_accounts_quota_readings WHERE ${range} AND first_at < ${query.thin.before}
                  GROUP BY CAST(first_at / ${query.thin.every} AS INTEGER)
                )) ORDER BY first_at ASC`
      return yield* Effect.forEach(rows, row =>
        Effect.map(decodeWindows(row.windows), (windows): QuotaReadingSpan => ({ firstAt: row.first_at, lastAt: row.last_at, windows })),
      )
    }).pipe(Effect.mapError(storeFailure('read the quota history')))

  const saveQuota = (quota: Quota) =>
    Effect.gen(function* () {
      const before = (yield* state(quota.account)).quota
      yield* sql`UPDATE ai_accounts_state SET quota = ${yield* encodeQuota(quota)} WHERE account_id = ${quota.account}`
      yield* keepReading(quota)
      return yield* readingChange({ before, after: quota, encode: encodeQuota })
    }).pipe(
      Effect.mapError(storeFailure('record the quota')),
      Effect.flatMap(change => publish(quota.account, change)),
      Effect.asVoid,
    )

  const markExhausted = (id: string, until: number | null, reason: string | null) =>
    Effect.gen(function* () {
      const before = yield* state(id)
      if (before.exhaustedUntil === until && before.exhaustedReason === reason) return false
      yield* sql`UPDATE ai_accounts_state SET exhausted_until = ${until}, exhausted_reason = ${reason} WHERE account_id = ${id}`

      return true
    }).pipe(
      Effect.mapError(storeFailure('record the exhaustion')),
      Effect.flatMap(changed => (changed ? publish(id, 'state') : Effect.void)),
      Effect.asVoid,
    )

  const touch = (id: string, at: number) =>
    sql`UPDATE ai_accounts_state SET last_used_at = ${at} WHERE account_id = ${id}`.pipe(Effect.asVoid, Effect.mapError(storeFailure('record the selection')))

  const sticky = (thread: string, kind: string) =>
    sql<{ readonly account_id: string }>`SELECT account_id FROM ai_accounts_sticky WHERE thread_id = ${thread} AND kind = ${kind}`.pipe(
      Effect.map(found => found[0]?.account_id ?? null),
      Effect.mapError(storeFailure('read the thread account')),
    )

  // Every turn routes again: a thread kept on its account, or held by a person's pin, changes nothing a view shows.
  const stick = (thread: string, kind: string, account: string) =>
    Effect.gen(function* () {
      const held = (yield* sql<{
        readonly account_id: string
        readonly pinned: number
      }>`SELECT account_id, pinned FROM ai_accounts_sticky WHERE thread_id = ${thread} AND kind = ${kind}`)[0]
      if (held !== undefined && (held.pinned === 1 || held.account_id === account)) return false
      yield* sql`INSERT INTO ai_accounts_sticky (thread_id, kind, account_id) VALUES (${thread}, ${kind}, ${account})
        ON CONFLICT (thread_id, kind) DO UPDATE SET account_id = excluded.account_id WHERE ai_accounts_sticky.pinned = 0`

      return true
    }).pipe(
      sql.withTransaction,
      Effect.mapError(storeFailure('record the thread account')),
      Effect.flatMap(changed => (changed ? publish(account, 'state') : Effect.void)),
      Effect.asVoid,
    )

  /** The account each of `threads` was last routed to, one row per thread and kind. */
  const routed = (threads: ReadonlyArray<string>) =>
    threads.length === 0
      ? Effect.succeed([])
      : sql<{
          readonly thread_id: string
          readonly kind: string
          readonly account_id: string
          readonly pinned: number
          readonly pinned_at: number
          readonly provider: string | null
        }>`SELECT s.thread_id, s.kind, s.account_id, s.pinned, s.pinned_at, a.provider FROM ai_accounts_sticky s JOIN ai_accounts a ON a.id = s.account_id
          WHERE ${sql.in('s.thread_id', threads)} ORDER BY s.thread_id, s.kind`.pipe(Effect.mapError(storeFailure('read the thread accounts')))

  /** Every kind's account `thread` was last routed to, and whether a person chose it. */
  const routedFor = (thread: string) =>
    sql<{
      readonly kind: string
      readonly account_id: string
      readonly pinned: number
      readonly pinned_at: number
    }>`SELECT kind, account_id, pinned, pinned_at FROM ai_accounts_sticky WHERE thread_id = ${thread} ORDER BY kind`.pipe(
      Effect.mapError(storeFailure('read the thread accounts')),
    )

  /** The account a person chose for `thread`'s turns of `kind`, or `null`. */
  const pinnedFor = (thread: string, kind: string) =>
    sql<{ readonly account_id: string }>`SELECT account_id FROM ai_accounts_sticky WHERE thread_id = ${thread} AND kind = ${kind} AND pinned = 1`.pipe(
      Effect.map(rows => rows[0]?.account_id ?? null),
      Effect.mapError(storeFailure('read the thread account')),
    )

  /** Pins `account` for `thread`'s turns of `kind`, or (`account: null`) lets routing choose again. */
  const pin = (thread: string, kind: string, account: string | null) =>
    (account === null
      ? sql`UPDATE ai_accounts_sticky SET pinned = 0 WHERE thread_id = ${thread} AND kind = ${kind}`
      : Effect.flatMap(
          Clock.currentTimeMillis,
          now => sql`INSERT INTO ai_accounts_sticky (thread_id, kind, account_id, pinned, pinned_at) VALUES (${thread}, ${kind}, ${account}, 1, ${now})
          ON CONFLICT (thread_id, kind) DO UPDATE SET account_id = excluded.account_id, pinned = 1, pinned_at = excluded.pinned_at`,
        )
    ).pipe(Effect.asVoid, Effect.mapError(storeFailure('record the thread account')), announce(account ?? '', 'state'))

  /** What the settings writer recorded for one Claude profile, or null when it never wrote there. */
  const claudeAllowRecord = (profileDir: string) =>
    sql<{ readonly record: string }>`SELECT record FROM ai_accounts_claude_settings WHERE profile_dir = ${profileDir}`.pipe(
      Effect.mapError(storeFailure('read the claude settings record')),
      Effect.map(found =>
        Option.flatMap(Option.fromUndefinedOr(found[0]), row => Option.fromNullishOr(ClaudeProfileSettings.recordFromStore(row.record))).pipe(Option.getOrNull),
      ),
    )

  const recordClaudeAllow = (profileDir: string, record: ClaudeAllowRecord) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(
        at =>
          sql`INSERT INTO ai_accounts_claude_settings (profile_dir, record, written_at) VALUES (${profileDir}, ${ClaudeProfileSettings.recordToStore(record)}, ${at})
            ON CONFLICT (profile_dir) DO UPDATE SET record = excluded.record, written_at = excluded.written_at`,
      ),
      Effect.asVoid,
      Effect.mapError(storeFailure('record the claude settings')),
    )

  const forgetClaudeAllow = (profileDir: string) =>
    sql`DELETE FROM ai_accounts_claude_settings WHERE profile_dir = ${profileDir}`.pipe(
      Effect.asVoid,
      Effect.mapError(storeFailure('forget the claude settings')),
    )

  return {
    changes: options.changed,
    followOtherServers: otherServers.follow,
    list,
    get,
    insert,
    setEnabled,
    update,
    reorder,
    modelSettings,
    saveModelSettings,
    remove,
    removed,
    removalsFor,
    fold,
    states,
    state,
    saveAuth,
    saveQuota,
    quotaHistory,
    markExhausted,
    touch,
    sticky,
    stick,
    routed,
    routedFor,
    pinnedFor,
    pin,
    claudeAllowRecord,
    recordClaudeAllow,
    forgetClaudeAllow,
  }
}

export type Store = ReturnType<typeof makeStore>
