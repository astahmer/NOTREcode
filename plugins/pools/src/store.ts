import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  Capacity,
  CapacityGrant,
  type Lease,
  LeaseLimits,
  type Member,
  type Offer,
  Pool,
  PoolsFailure,
  Reciprocity,
  type Receipt,
  ReceiptBody,
} from './contracts.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-pools',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE pools (id TEXT PRIMARY KEY, resource TEXT, name TEXT NOT NULL, coordinator TEXT NOT NULL, owner TEXT NOT NULL, agent TEXT,
            policy TEXT NOT NULL, reciprocity TEXT, max_lease_ms INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
          sql`CREATE TABLE pool_remotes (resource TEXT PRIMARY KEY, pool TEXT NOT NULL, joined_at INTEGER NOT NULL)`,
          sql`CREATE TABLE pool_members (pool TEXT NOT NULL, member TEXT NOT NULL, installation TEXT, joined_at INTEGER NOT NULL, left_at INTEGER,
            PRIMARY KEY (pool, member)) WITHOUT ROWID`,
          sql`CREATE TABLE pool_offers (id TEXT PRIMARY KEY, pool TEXT NOT NULL, owner TEXT NOT NULL, installation TEXT NOT NULL, capacity TEXT NOT NULL,
            concurrency INTEGER NOT NULL, price REAL NOT NULL, state TEXT NOT NULL, warning TEXT, offered_at INTEGER NOT NULL)`,
          sql`CREATE INDEX pool_offers_pool ON pool_offers (pool, state)`,
          sql`CREATE TABLE pool_leases (id TEXT PRIMARY KEY, pool TEXT NOT NULL, resource TEXT, offer TEXT NOT NULL, holder TEXT NOT NULL,
            issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, limits TEXT NOT NULL, used_units INTEGER NOT NULL, used_calls INTEGER NOT NULL,
            state TEXT NOT NULL, signature TEXT)`,
          sql`CREATE INDEX pool_leases_pool ON pool_leases (pool, state)`,
          sql`CREATE INDEX pool_leases_offer ON pool_leases (offer, state)`,
          sql`CREATE TABLE pool_receipts (id TEXT PRIMARY KEY, pool TEXT NOT NULL, lease TEXT NOT NULL, giver TEXT NOT NULL, taker TEXT NOT NULL,
            units INTEGER NOT NULL, body TEXT NOT NULL, signature TEXT, verified INTEGER NOT NULL, at INTEGER NOT NULL)`,
          sql`CREATE INDEX pool_receipts_pool ON pool_receipts (pool, at)`,
          sql`CREATE TABLE pool_owner_usage (lease TEXT PRIMARY KEY, units INTEGER NOT NULL, calls INTEGER NOT NULL) WITHOUT ROWID`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    id: '002-pool-grants',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE pool_grants (id TEXT PRIMARY KEY, pool TEXT NOT NULL, offer TEXT NOT NULL, member TEXT NOT NULL, grant TEXT NOT NULL,
            created_at INTEGER NOT NULL)`,
          sql`CREATE INDEX pool_grants_offer ON pool_grants (offer, member)`,
          // The ledger of what a grant's borrower spent: one row per spend, naming the grant it counted against.
          sql`CREATE TABLE pool_grant_spends (grant TEXT NOT NULL, at INTEGER NOT NULL, units INTEGER NOT NULL)`,
          sql`CREATE INDEX pool_grant_spends_grant ON pool_grant_spends (grant, at)`,
        ],
        { discard: true },
      ),
    ),
  },
]

const PoolRow = Schema.Struct({
  id: Schema.String,
  resource: Schema.NullOr(Schema.String),
  name: Schema.String,
  coordinator: Schema.String,
  owner: Schema.String,
  agent: Schema.NullOr(Schema.String),
  policy: Schema.String,
  reciprocity: Schema.NullOr(Schema.fromJsonString(Reciprocity)),
  max_lease_ms: Schema.Number,
  created_at: Schema.Number,
})
const RemoteRow = Schema.Struct({ resource: Schema.String, pool: Schema.fromJsonString(Pool) })
const MemberRow = Schema.Struct({ pool: Schema.String, member: Schema.String, installation: Schema.NullOr(Schema.String), joined_at: Schema.Number })
const OfferRow = Schema.Struct({
  id: Schema.String,
  pool: Schema.String,
  owner: Schema.String,
  installation: Schema.String,
  capacity: Schema.fromJsonString(Capacity),
  concurrency: Schema.Number,
  price: Schema.Number,
  state: Schema.Literals(['open', 'withdrawn']),
  warning: Schema.NullOr(Schema.String),
  offered_at: Schema.Number,
  active: Schema.Number,
})
const LeaseState = Schema.Literals(['active', 'released', 'expired', 'exhausted'])
const LeaseRow = Schema.Struct({
  id: Schema.String,
  pool: Schema.String,
  resource: Schema.NullOr(Schema.String),
  offer: Schema.String,
  holder: Schema.String,
  issued_at: Schema.Number,
  expires_at: Schema.Number,
  limits: Schema.fromJsonString(LeaseLimits),
  used_units: Schema.Number,
  used_calls: Schema.Number,
  state: LeaseState,
  signature: Schema.NullOr(Schema.String),
})
const ReceiptRow = Schema.Struct({ body: Schema.fromJsonString(ReceiptBody), signature: Schema.NullOr(Schema.String), verified: Schema.Number })
const TotalRow = Schema.Struct({ member: Schema.String, units: Schema.Number })
const UsageRow = Schema.Struct({ units: Schema.Number, calls: Schema.Number })
const GrantRow = Schema.Struct({
  id: Schema.String,
  pool: Schema.String,
  offer: Schema.String,
  member: Schema.String,
  grant: Schema.fromJsonString(CapacityGrant),
  created_at: Schema.Number,
})
const SpentRow = Schema.Struct({ units: Schema.Number })
const SpendRow = Schema.Struct({ at: Schema.Number, units: Schema.Number })

/** A capacity grant as the coordinator keeps it: what it bounds, for whom, and how its capacity runs out. */
export interface StoredGrant {
  readonly id: string
  readonly pool: string
  /** The offer whose capacity it lends. */
  readonly offer: string
  /** The member allowed to spend it. */
  readonly member: string
  readonly grant: CapacityGrant
  readonly createdAt: number
}

/**
 * The lender's plan window a `Percent` grant lends from, as `accounts.quota` reports it: the window's size in units.
 * The grant lends a share of that size, never of what happens to be left of it.
 */
export interface GrantWindow {
  readonly limit: number
}

/**
 * What a grant admits of one spend. `Refused` names why and the next step, and records nothing, so the borrower is
 * never charged for a unit the grant did not lend.
 */
export type GrantVerdict =
  | { readonly _tag: 'Admitted'; readonly allowance: number; readonly spent: number; readonly remaining: number }
  | { readonly _tag: 'Refused'; readonly reason: 'unknown-grant' | 'window' | 'spent'; readonly message: string }

const day = 86_400_000

/** The UTC start of the period a recurring grant counts from: days and weeks floor, a month starts on the 1st. */
const periodStart = (every: Extract<CapacityGrant, { readonly _tag: 'Recurring' }>['every'], at: number) => {
  if (every === 'day') return Math.floor(at / day) * day
  if (every === 'week') {
    // 1970-01-01 was a Thursday: weeks start on Monday, as everywhere else in notrecode.
    return Math.floor(at / day) * day - ((Math.floor(at / day) + 3) % 7) * day
  }
  const date = new Date(at)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

const failed = (what: string) => (cause: unknown) =>
  new PoolsFailure({
    message: `pools could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    hint: 'Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry.',
  })

const decodeAll = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema))
  return (rows: ReadonlyArray<unknown>) => decode(rows)
}

const encodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S['Type']) => Schema.encodeSync(Schema.fromJsonString(schema))(value)

const toPool = (row: typeof PoolRow.Type): Pool => ({
  id: row.id,
  resource: row.resource,
  name: row.name,
  coordinator: row.coordinator,
  owner: row.owner,
  agent: row.agent,
  policy: row.policy,
  reciprocity: row.reciprocity,
  maxLeaseMs: row.max_lease_ms,
  createdAt: row.created_at,
})

const toOffer = (row: typeof OfferRow.Type): Offer => ({
  id: row.id,
  pool: row.pool,
  owner: row.owner,
  installation: row.installation,
  capacity: row.capacity,
  concurrency: row.concurrency,
  price: row.price,
  active: row.active,
  state: row.state,
  warning: row.warning,
  offeredAt: row.offered_at,
})

const toGrant = (row: typeof GrantRow.Type): StoredGrant => ({
  id: row.id,
  pool: row.pool,
  offer: row.offer,
  member: row.member,
  grant: row.grant,
  createdAt: row.created_at,
})

const toLease = (row: typeof LeaseRow.Type): Lease => ({
  id: row.id,
  pool: row.pool,
  resource: row.resource,
  offer: row.offer,
  holder: row.holder,
  issuedAt: row.issued_at,
  expiresAt: row.expires_at,
  limits: row.limits,
  used: { units: row.used_units, calls: row.used_calls },
  state: row.state,
  signature: row.signature,
})

/** The pools plugin's own tables; the ledger is a sum over receipts, never a separate balance that could drift. */
export const makeStore = Effect.gen(function* () {
  yield* migrate({ plugin: 'pools', migrations })
  const sql = yield* SqlClient.SqlClient

  const active = sql`(SELECT COUNT(*) FROM pool_leases l WHERE l.offer = o.id AND l.state = 'active') AS active`
  const toOffers = (rows: ReadonlyArray<unknown>) => Effect.map(decodeAll(OfferRow)(rows), decoded => decoded.map(toOffer))

  return {
    putPool: (pool: Pool) =>
      sql`INSERT INTO pools (id, resource, name, coordinator, owner, agent, policy, reciprocity, max_lease_ms, created_at)
        VALUES (${pool.id}, ${pool.resource}, ${pool.name}, ${pool.coordinator}, ${pool.owner}, ${pool.agent}, ${pool.policy},
        ${pool.reciprocity === null ? null : encodeJson(Reciprocity, pool.reciprocity)}, ${pool.maxLeaseMs}, ${pool.createdAt})`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('store the pool')),
      ),
    pools: sql`SELECT * FROM pools ORDER BY id`.pipe(
      Effect.flatMap(decodeAll(PoolRow)),
      Effect.map(rows => rows.map(toPool)),
      Effect.mapError(failed('read pools')),
    ),
    /** By local id or resource id. */
    pool: (ref: string) =>
      sql`SELECT * FROM pools WHERE id = ${ref} OR resource = ${ref}`.pipe(
        Effect.flatMap(decodeAll(PoolRow)),
        Effect.map(rows => rows.map(toPool)[0]),
        Effect.mapError(failed('read the pool')),
      ),
    /** Whether a lease, over by now or not, ran at this time. */
    leasedAt: (at: number) =>
      sql`SELECT 1 FROM pool_leases WHERE issued_at <= ${at} AND expires_at >= ${at} LIMIT 1`.pipe(
        Effect.map(found => found.length > 0),
        Effect.mapError(failed('look for leases')),
      ),
    /** A pool coordinated elsewhere that a participant here joined, as its coordinator described it. */
    putRemote: (pool: Pool, at: number) =>
      sql`INSERT INTO pool_remotes (resource, pool, joined_at) VALUES (${pool.resource}, ${encodeJson(Pool, pool)}, ${at})
        ON CONFLICT (resource) DO UPDATE SET pool = excluded.pool`.pipe(Effect.asVoid, Effect.mapError(failed('remember the remote pool'))),
    removeRemote: (resource: string) =>
      sql`DELETE FROM pool_remotes WHERE resource = ${resource}`.pipe(Effect.asVoid, Effect.mapError(failed('forget the remote pool'))),
    remotes: sql`SELECT resource, pool FROM pool_remotes ORDER BY resource`.pipe(
      Effect.flatMap(decodeAll(RemoteRow)),
      Effect.map(rows => rows.map(row => row.pool)),
      Effect.mapError(failed('read remote pools')),
    ),
    putMember: (member: Member) =>
      sql`INSERT INTO pool_members (pool, member, installation, joined_at) VALUES (${member.pool}, ${member.member}, ${member.installation}, ${member.joinedAt})
        ON CONFLICT (pool, member) DO UPDATE SET left_at = NULL, installation = excluded.installation`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('store the member')),
      ),
    leave: (pool: string, member: string, at: number) =>
      sql`UPDATE pool_members SET left_at = ${at} WHERE pool = ${pool} AND member = ${member}`.pipe(Effect.asVoid, Effect.mapError(failed('record leaving'))),
    members: (pool: string) =>
      sql`SELECT pool, member, installation, joined_at FROM pool_members WHERE pool = ${pool} AND left_at IS NULL ORDER BY joined_at, member`.pipe(
        Effect.flatMap(decodeAll(MemberRow)),
        Effect.map(rows => rows.map((row): Member => ({ pool: row.pool, member: row.member, installation: row.installation, joinedAt: row.joined_at }))),
        Effect.mapError(failed('read members')),
      ),
    putOffer: (offer: Offer) =>
      sql`INSERT INTO pool_offers (id, pool, owner, installation, capacity, concurrency, price, state, warning, offered_at)
        VALUES (${offer.id}, ${offer.pool}, ${offer.owner}, ${offer.installation}, ${encodeJson(Capacity, offer.capacity)}, ${offer.concurrency},
        ${offer.price}, ${offer.state}, ${offer.warning}, ${offer.offeredAt})`.pipe(Effect.asVoid, Effect.mapError(failed('store the offer'))),
    withdraw: (id: string) =>
      sql`UPDATE pool_offers SET state = 'withdrawn' WHERE id = ${id}`.pipe(Effect.asVoid, Effect.mapError(failed('withdraw the offer'))),
    offers: (pool: string) =>
      sql`SELECT o.*, ${active} FROM pool_offers o WHERE o.pool = ${pool} ORDER BY o.offered_at, o.id`.pipe(
        Effect.flatMap(toOffers),
        Effect.mapError(failed('read offers')),
      ),
    offer: (id: string) =>
      sql`SELECT o.*, ${active} FROM pool_offers o WHERE o.id = ${id}`.pipe(
        Effect.flatMap(toOffers),
        Effect.map(rows => rows[0]),
        Effect.mapError(failed('read the offer')),
      ),
    /** Insert, or replace the copy an owner keeps of a coordinator's lease. */
    putLease: (lease: Lease) =>
      sql`INSERT OR REPLACE INTO pool_leases (id, pool, resource, offer, holder, issued_at, expires_at, limits, used_units, used_calls, state, signature)
        VALUES (${lease.id}, ${lease.pool}, ${lease.resource}, ${lease.offer}, ${lease.holder}, ${lease.issuedAt}, ${lease.expiresAt},
        ${encodeJson(LeaseLimits, lease.limits)}, ${lease.used.units}, ${lease.used.calls}, ${lease.state}, ${lease.signature})`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('store the lease')),
      ),
    lease: (id: string) =>
      sql`SELECT * FROM pool_leases WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeAll(LeaseRow)),
        Effect.map(rows => rows.map(toLease)[0]),
        Effect.mapError(failed('read the lease')),
      ),
    leases: (pool: string) =>
      sql`SELECT * FROM pool_leases WHERE pool = ${pool} ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, issued_at DESC`.pipe(
        Effect.flatMap(decodeAll(LeaseRow)),
        Effect.map(rows => rows.map(toLease)),
        Effect.mapError(failed('read leases')),
      ),
    setLeaseState: (id: string, state: typeof LeaseState.Type) =>
      sql`UPDATE pool_leases SET state = ${state} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.mapError(failed('update the lease'))),
    /** Expires every active lease past its end in one statement; returns nothing, readers see the new state. */
    expireDue: (now: number) =>
      sql`UPDATE pool_leases SET state = 'expired' WHERE state = 'active' AND expires_at <= ${now}`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('expire leases')),
      ),
    addUse: (id: string, units: number) =>
      sql`UPDATE pool_leases SET used_units = used_units + ${units}, used_calls = used_calls + 1 WHERE id = ${id}`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('count the use')),
      ),
    putReceipt: (receipt: Receipt) =>
      sql`INSERT INTO pool_receipts (id, pool, lease, giver, taker, units, body, signature, verified, at)
        VALUES (${receipt.id}, ${receipt.pool}, ${receipt.lease}, ${receipt.giver}, ${receipt.taker}, ${receipt.units},
        ${encodeJson(ReceiptBody, receipt)}, ${receipt.signature}, ${receipt.verified ? 1 : 0}, ${receipt.at}) ON CONFLICT (id) DO NOTHING`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('store the receipt')),
      ),
    receipts: (options: { readonly pool: string; readonly lease?: string | undefined; readonly limit: number }) =>
      (options.lease === undefined
        ? sql`SELECT body, signature, verified FROM pool_receipts WHERE pool = ${options.pool} ORDER BY at DESC, id LIMIT ${options.limit}`
        : sql`SELECT body, signature, verified FROM pool_receipts WHERE pool = ${options.pool} AND lease = ${options.lease} ORDER BY at DESC, id LIMIT ${options.limit}`
      ).pipe(
        Effect.flatMap(decodeAll(ReceiptRow)),
        Effect.map(rows => rows.map((row): Receipt => ({ ...row.body, signature: row.signature, verified: row.verified === 1 }))),
        Effect.mapError(failed('read receipts')),
      ),
    /** Units given and taken per member, from verified receipts only; using your own offer counts as neither. */
    totals: (pool: string) =>
      Effect.all({
        given: sql`SELECT giver AS member, SUM(units) AS units FROM pool_receipts WHERE pool = ${pool} AND verified = 1 AND giver != taker GROUP BY giver`.pipe(
          Effect.flatMap(decodeAll(TotalRow)),
        ),
        taken: sql`SELECT taker AS member, SUM(units) AS units FROM pool_receipts WHERE pool = ${pool} AND verified = 1 AND giver != taker GROUP BY taker`.pipe(
          Effect.flatMap(decodeAll(TotalRow)),
        ),
      }).pipe(Effect.mapError(failed('read the ledger'))),
    /** The owner's own count of what it ran under a lease, independent of the coordinator's. */
    ownerUsage: (lease: string) =>
      sql`SELECT units, calls FROM pool_owner_usage WHERE lease = ${lease}`.pipe(
        Effect.flatMap(decodeAll(UsageRow)),
        Effect.map(rows => rows[0] ?? { units: 0, calls: 0 }),
        Effect.mapError(failed('read the owner usage')),
      ),
    addOwnerUsage: (lease: string, units: number) =>
      sql`INSERT INTO pool_owner_usage (lease, units, calls) VALUES (${lease}, ${units}, 1)
        ON CONFLICT (lease) DO UPDATE SET units = units + ${units}, calls = calls + 1`.pipe(Effect.asVoid, Effect.mapError(failed('count the owner usage'))),
    /** Bounds what the borrower may spend from an offer: the lease the pool issues against it carries the grant. */
    putGrant: (grant: StoredGrant) =>
      sql`INSERT INTO pool_grants (id, pool, offer, member, grant, created_at) VALUES (${grant.id}, ${grant.pool}, ${grant.offer}, ${grant.member},
        ${encodeJson(CapacityGrant, grant.grant)}, ${grant.createdAt})
        ON CONFLICT (id) DO UPDATE SET offer = excluded.offer, member = excluded.member, grant = excluded.grant`.pipe(
        Effect.asVoid,
        Effect.mapError(failed('store the capacity grant')),
      ),
    grant: (id: string) =>
      sql`SELECT * FROM pool_grants WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeAll(GrantRow)),
        Effect.map(rows => rows.map(toGrant)[0]),
        Effect.mapError(failed('read the capacity grant')),
      ),
    /** The spends recorded against one grant, oldest first: which grant each unit counted against, and when. */
    grantSpends: (id: string) =>
      sql`SELECT at, units FROM pool_grant_spends WHERE grant = ${id} ORDER BY rowid`.pipe(
        Effect.flatMap(decodeAll(SpendRow)),
        Effect.mapError(failed('read what a grant spent')),
      ),
    /**
     * Admits one spend of `units` against a grant, recording it against that grant, or refuses it without charging
     * anything. `Percent` needs the lender's plan window (`GrantWindow`, read with `accounts.quota`); a `Recurring`
     * grant counts only the spends since its period began, so the allowance comes back at the boundary.
     */
    useGrant: (options: { readonly id: string; readonly units: number; readonly window?: GrantWindow | undefined }) =>
      Effect.gen(function* () {
        const stored = yield* sql`SELECT * FROM pool_grants WHERE id = ${options.id}`.pipe(
          Effect.flatMap(decodeAll(GrantRow)),
          Effect.map(rows => rows.map(toGrant)[0]),
          Effect.mapError(failed('read the capacity grant')),
        )
        if (stored === undefined)
          return {
            _tag: 'Refused',
            reason: 'unknown-grant',
            message: `no capacity grant ${options.id} is stored here: issue the lease against it first (pools.lease), then spend it.`,
          } as const
        const at = yield* Clock.currentTimeMillis
        const grant = stored.grant
        if (grant._tag === 'Percent' && options.window === undefined)
          return {
            _tag: 'Refused',
            reason: 'window',
            message: `grant ${stored.id} lends ${grant.percent}% of a plan window whose size the account did not report: read the account again (accounts.quota) or lend a Fixed amount instead.`,
          } as const
        const allowance =
          grant._tag === 'Fixed' ? grant.amount : grant._tag === 'Recurring' ? grant.amount : Math.floor((options.window?.limit ?? 0) * (grant.percent / 100))
        const since = grant._tag === 'Recurring' ? periodStart(grant.every, at) : stored.createdAt
        const spent = yield* sql`SELECT COALESCE(SUM(units), 0) AS units FROM pool_grant_spends WHERE grant = ${options.id} AND at >= ${since}`.pipe(
          Effect.flatMap(decodeAll(SpentRow)),
          Effect.map(rows => rows[0]?.units ?? 0),
          Effect.mapError(failed('read what the grant spent')),
        )
        if (spent + options.units > allowance)
          return {
            _tag: 'Refused',
            reason: 'spent',
            message:
              grant._tag === 'Percent'
                ? `grant ${stored.id} lends ${grant.percent}% of the account's ${options.window?.limit ?? 0}-unit window (${allowance} units): ${spent} are spent and ${options.units} more were asked for. Wait for the window to reset (accounts.quota shows when) or lease another offer.`
                : grant._tag === 'Recurring'
                  ? `grant ${stored.id} lends ${grant.amount} units every ${grant.every}: ${spent} are spent this ${grant.every} and ${options.units} more were asked for. The allowance comes back at the next ${grant.every} boundary (UTC), or lease another offer.`
                  : `grant ${stored.id} lends ${grant.amount} units once: ${spent} are spent and ${options.units} more were asked for. A Fixed grant does not renew: agree a Recurring or Percent grant, or lease another offer.`,
          } as const
        yield* sql`INSERT INTO pool_grant_spends (grant, at, units) VALUES (${options.id}, ${at}, ${options.units})`.pipe(
          Effect.mapError(failed('record what the grant spent')),
        )

        return { _tag: 'Admitted', allowance, spent: spent + options.units, remaining: allowance - spent - options.units } as const
      }),
  }
})
