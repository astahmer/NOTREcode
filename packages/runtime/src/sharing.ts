import type { Participant } from '@notrecode/kernel/invocation'
import { Effect, FileSystem, type Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import type { BuiltinPlugin } from './builtins.ts'

/**
 * Solo by default (plans/work/solo-and-team.md M1, plans/work/multiplayer.md M34). A home nobody shares loads none of the
 * people built-ins (`BuiltinPlugin.people`): no members, invitations, comments or shared drafts, so one person pays
 * nothing for multiplayer at boot, in memory or in the page. The first Share writes `sharing: true`.
 *
 * Nothing is written at boot: an installation that already shares is recognised from what it holds, so an upgrade keeps
 * every plugin exactly as it was. In order, the first that answers wins:
 *
 * 1. `sharing` in the installation file, which a person or the first Share wrote;
 * 2. a people built-in a config layer switches on (`presence`, `share-links`… on the owner's live install);
 * 3. a server token for another human: someone else already signs in here;
 * 4. a row in a people table: an organization, a grant, an invitation, a share link, a comment or a shared draft.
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
  'draft_documents',
] as const

/** Signals 1–3: what the configuration alone says, or `null` when only the database can tell. */
export const sharingFromConfig = (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly config: SharingConfig }): SharingState | null => {
  const config = options.config
  if (config.sharing !== undefined) return { on: config.sharing, reason: 'setting' }
  const switched = options.catalog.find(entry => entry.people === true && config.plugins.builtin[entry.id]?.enabled === true)
  if (switched !== undefined) return { on: true, reason: 'plugin', detail: switched.id }
  const owner = config.participant?.id
  const other = (config.server?.tokens ?? []).find(token => token.participant.kind === 'human' && token.participant.id !== owner)
  if (other !== undefined) return { on: true, reason: 'tokens', detail: other.participant.id }
  return null
}

/** Signal 4: the first people table holding a row. An unreadable database answers "shares": a guess never hides data. */
const sharingFromData = (options: { readonly sqlite: string; readonly database: Layer.Layer<SqlClient.SqlClient, unknown> }) =>
  Effect.gen(function* () {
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
