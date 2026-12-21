import { localParticipant, type Participant } from '@notrecode/kernel/invocation'
import { Clock, Effect, FileSystem, type Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { BuiltinPlugin } from './builtins.ts'

/**
 * Solo by default (plans/work/solo-and-team.md M1, plans/work/multiplayer.md M34). A home nobody shares loads none of the
 * people built-ins (`BuiltinPlugin.people`): no members, invitations or comments, so one person pays
 * nothing for multiplayer at boot, in memory or in the page. The first Share writes `sharing: true`.
 *
 * Nothing is written at boot: an installation that already shares is recognised from what it holds, so an upgrade keeps
 * every plugin exactly as it was. In order, the first that answers wins:
 *
 * 1. `sharing` in the installation file, which a person or the first Share wrote;
 * 2. a people built-in a config layer switches on (`presence`, `share-links`… on the owner's live install);
 * 3. a server token for another human: someone else already signs in here;
 * 4. a row in a people table: an organization, a grant, an invitation, a share link or a comment.
 *
 * Otherwise the installation is solo.
 */

/** Why the installation shares or not, for `sharing.status` and the boot trace. */
export type SharingReason = 'setting' | 'plugin' | 'tokens' | 'data' | 'solo'

export interface SharingState {
  readonly on: boolean
  readonly reason: SharingReason
  /** The built-in, token holder or table that decided it. */
  readonly detail?: string
}

/** What `sharingFromConfig` reads: the merged switches, the configured participant and the server's tokens. */
export interface SharingConfig {
  readonly sharing?: boolean
  readonly participant?: Participant
  readonly plugins: { readonly builtin: Readonly<Record<string, { readonly enabled?: boolean | undefined }>> }
  readonly server?: { readonly tokens: ReadonlyArray<{ readonly participant: Participant }> }
}

/**
 * The tables people data lives in. A row in any of them is something a person shared or wrote for others, and turning
 * the built-in that owns it off would hide it: such a home keeps sharing.
 */
export const peopleTables = [
  'members_orgs',
  'members_memberships',
  'members_grants',
  'members_invitations',
  'members_threads',
  'invites',
  'share_links',
  'comments',
] as const

/** The other people a server token lets in: every human token holder but the configured participant, once each. */
const otherPeople = (config: SharingConfig) => {
  const owner = config.participant?.id
  return [
    ...new Set(
      (config.server?.tokens ?? []).filter(token => token.participant.kind === 'human' && token.participant.id !== owner).map(token => token.participant.id),
    ),
  ]
}

/** Signals 1–3: what the configuration alone says, or `null` when only the database can tell. */
export const sharingFromConfig = (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly config: SharingConfig }): SharingState | null => {
  const config = options.config
  if (config.sharing !== undefined) return { on: config.sharing, reason: 'setting' }
  const switched = options.catalog.find(entry => entry.people === true && config.plugins.builtin[entry.id]?.enabled === true)
  if (switched !== undefined) return { on: true, reason: 'plugin', detail: switched.id }
  const other = otherPeople(config)[0]
  if (other !== undefined) return { on: true, reason: 'tokens', detail: other }
  return null
}

/** Signal 4: the first people table holding a row. An unreadable database answers "shares": a guess never hides data. */
const sharingFromData = Effect.fn('sharing data probe')(function* (options: {
  readonly sqlite: string
  readonly database: Layer.Layer<SqlClient.SqlClient, unknown>
}) {
  const fs = yield* FileSystem.FileSystem
  // A home that never opened its database holds nothing anyone shared, and the probe must not create the file.
  if (!(yield* fs.exists(options.sqlite).pipe(Effect.orElseSucceed(() => false)))) return { on: false, reason: 'solo' } satisfies SharingState
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const present = new Set(
      (yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND ${sql.in('name', peopleTables)}`).map(row => row.name),
    )
    for (const table of peopleTables) {
      if (!present.has(table)) continue
      if ((yield* sql.unsafe<{ readonly found: number }>(`SELECT 1 AS found FROM "${table}" LIMIT 1`)).length > 0)
        return { on: true, reason: 'data', detail: table } satisfies SharingState
    }

    return { on: false, reason: 'solo' } satisfies SharingState
  }).pipe(
    Effect.scoped,
    Effect.provide(options.database),
    Effect.catchCause(() => Effect.succeed({ on: true, reason: 'data', detail: 'unreadable' } satisfies SharingState)),
  )
})

/** Whether the installation shares, from its configuration and, when that says nothing, its database (read-only). */
export const resolveSharing = Effect.fn('sharing resolve')(function* (options: {
  readonly catalog: ReadonlyArray<BuiltinPlugin>
  readonly config: SharingConfig & { readonly sqlite: string }
  /** A read-only connection to the configured database, opened only when the configuration says nothing. */
  readonly database: Layer.Layer<SqlClient.SqlClient, unknown>
}) {
  return sharingFromConfig(options) ?? (yield* sharingFromData({ sqlite: options.config.sqlite, database: options.database }))
})

/**
 * One thing switching back to solo would strand (multiplayer M42): rows in a people table, another person's server token,
 * or a database the probe could not read. `sharing.stop` refuses while any is here, since unloading the plugin that owns
 * it would hide it from the people it was shared with, or lock a person out without saying so.
 */
export type SharingHold =
  | {
      readonly kind: 'data'
      readonly id: (typeof peopleTables)[number]
      readonly count: number
      /** Comments only: the discussions among them nobody resolved yet, which a refusal names apart. */
      readonly open?: number
    }
  | { readonly kind: 'token'; readonly id: string }
  | { readonly kind: 'unreadable'; readonly id: 'database' }

/**
 * Which rows of a people table still share something, where not every row does, with the values their `?` stand for.
 * Revoking an invitation or a share link and expiring one keep the row (for the audit trail), and Keep private writes a
 * visibility row: counting those would refuse the way back for good after the very steps the refusal asks for. A thread's
 * visibility shares nothing alone: the organization's memberships and the thread's grants do, and they are counted.
 *
 * A comment holds only when someone else wrote it (multiplayer D114): a human other than the owner, or anyone on another
 * installation, resolved or not, since unloading comments would hide their words from them. The owner's own comments and
 * their agents' notes are nobody else's: they stay stored, hidden while solo and back on the next Share, so a home whose
 * only people data is its owner's comments may go back to solo (D111 said comments kept it shared forever).
 */
const stillShares = (options: { readonly now: number; readonly owner: string }) =>
  ({
    members_invitations: ['accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?', [options.now]],
    members_threads: null,
    invites: ['revoked_at IS NULL AND expires_at > ?', [options.now]],
    share_links: ['revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', [options.now]],
    comments: [othersWrote(''), [options.owner]],
  }) satisfies Partial<Record<(typeof peopleTables)[number], readonly [string, ReadonlyArray<string | number>] | null>>

/** The comments someone other than `?` (the owner) wrote; `alias` prefixes the column for a join. */
const othersWrote = (alias: string) =>
  `(json_extract(${alias}author, '$.installation') IS NOT NULL OR (json_extract(${alias}author, '$.kind') = 'human' AND json_extract(${alias}author, '$.id') != ?))`

/** How many discussions someone else wrote in are still open: their root (the comment itself or its parent) is unresolved. */
const openDiscussions = `SELECT COUNT(DISTINCT root.id) AS count FROM comments c JOIN comments root ON root.id = COALESCE(c.parent, c.id)
  WHERE root.resolved_at IS NULL AND ${othersWrote('c.')}`

/**
 * Every hold, in `peopleTables` order then token order: unlike `resolveSharing`, which stops at the first signal, this
 * counts every table, so a refusal can list all of them at once. Only live rows count (`stillShares`). Read-only; a home
 * that never opened its database holds no row, and one that cannot be read is a hold, never a guess that it is empty.
 */
export const sharingHolds = Effect.fn('sharing holds')(function* (options: {
  readonly config: SharingConfig & { readonly sqlite: string }
  readonly database: Layer.Layer<SqlClient.SqlClient, unknown>
}) {
  const fs = yield* FileSystem.FileSystem
  const now = yield* Clock.currentTimeMillis
  // Local calls run as the configured participant, `local` unless the installation names one (config.ts).
  const owner = (options.config.participant ?? localParticipant).id
  const tokens = otherPeople(options.config).map((id): SharingHold => ({ kind: 'token', id }))
  if (!(yield* fs.exists(options.config.sqlite).pipe(Effect.orElseSucceed(() => false)))) return tokens
  const data = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const present = new Set(
      (yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND ${sql.in('name', peopleTables)}`).map(row => row.name),
    )
    const live: Partial<Record<(typeof peopleTables)[number], readonly [string, ReadonlyArray<string | number>] | null>> = stillShares({ now, owner })
    const holds = yield* Effect.forEach(peopleTables, table =>
      Effect.gen(function* () {
        const where = live[table]
        if (!present.has(table) || where === null) return []
        const [row] =
          where === undefined
            ? yield* sql.unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`)
            : yield* sql.unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM "${table}" WHERE ${where[0]}`, where[1])
        const count = Number(row?.count ?? 0)
        if (count === 0) return []
        if (table !== 'comments') return [{ kind: 'data', id: table, count } satisfies SharingHold]
        const [open] = yield* sql.unsafe<{ readonly count: number }>(openDiscussions, [owner])

        return [{ kind: 'data', id: table, count, open: Number(open?.count ?? 0) } satisfies SharingHold]
      }),
    )

    return holds.flat()
  }).pipe(
    Effect.scoped,
    Effect.provide(options.database),
    Effect.catchCause(() => Effect.succeed<ReadonlyArray<SharingHold>>([{ kind: 'unreadable', id: 'database' }])),
  )

  return [...data, ...tokens]
})
