import { localParticipant, type Participant } from '@notrecode/kernel/invocation'
import { Clock, Effect, FileSystem, type Layer, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { BuiltinPlugin } from './builtins.ts'
import { ConfigFile } from './config-file.ts'

/**
 * Solo by default (plans/work/solo-and-team.md M1, plans/work/multiplayer.md M34). A home nobody shares loads none of the
 * people built-ins (`BuiltinPlugin.people`): no members, invitations or comments, so one person pays nothing for
 * multiplayer at boot, in memory or in the page. Only Share turns sharing on: `sharing start` writes `sharing: true` and
 * `sharing stop` writes `false`. Enabling one people plugin turns that plugin on and nothing else (PR #82 review 2,
 * point 1; multiplayer D181).
 *
 * Decided once (point 2, D183): an installation that already shared before this build is recognised from what it holds,
 * on the first boot that has to ask, and that answer is kept in `sharing-recognised.json` in the home. Later boots and
 * reloads read the kept answer, so a row a solo home writes afterwards (a private thread, an organization drop needed)
 * never flips it. The file is not config.json, so an older binary rolled back still decodes its installation file. In
 * order, the first that answers wins:
 *
 * 1. the team profile in effect (`profiles use team`, `sharing start --team`): it switches every people built-in on, so
 *    the home shares whatever else it says, and the way back drops it (D187);
 * 2. `sharing` in the installation file, which a person or a Share wrote;
 * 3. a server token for another human: someone else already signs in here (a deliberate config fact, read live, D184);
 * 4. the kept answer in `sharing-recognised.json`, for the database it was decided for;
 * 5. once: a row in a people table (an organization, a grant, an invitation, a share link or a comment), then, on a
 *    home whose database already exists (an older build ran it), a people built-in the installation's own configuration
 *    switches on, which shared the home before this build (D188). A project's switch does not count: the answer is the
 *    home's, and must not depend on which project boots first. A boot keeps the answer.
 *
 * Otherwise the installation is solo.
 */

/** Why the installation shares or not, for `sharing.status` and the boot trace. */
export type SharingReason = 'profile' | 'setting' | 'tokens' | 'plugin' | 'data' | 'solo'

export interface SharingState {
  readonly on: boolean
  readonly reason: SharingReason
  /** The profile, token holder, built-in or table that decided it. */
  readonly detail?: string
}

/** What `sharingFromConfig` reads: the profile in effect, the setting, the configured participant and the server's tokens. */
export interface SharingConfig {
  readonly profile?: { readonly name: string; readonly source: string }
  readonly sharing?: boolean
  readonly participant?: Participant
  readonly server?: { readonly tokens: ReadonlyArray<{ readonly participant: Participant }> }
}

/**
 * The tables people data lives in. A row in any of them is something a person shared or wrote for others, and turning
 * the built-in that owns it off would hide it: such a home keeps sharing. A thread's visibility (`members_threads`) is
 * not one: Keep private writes it on a solo home too, and it shares nothing alone (PR #82 review 2, point 2).
 */
export const peopleTables = ['members_orgs', 'members_memberships', 'members_grants', 'members_invitations', 'invites', 'share_links', 'comments'] as const

/** The other people a server token lets in: every human token holder but the configured participant, once each. */
const otherPeople = (config: SharingConfig) => {
  const owner = config.participant?.id
  return [
    ...new Set(
      (config.server?.tokens ?? []).filter(token => token.participant.kind === 'human' && token.participant.id !== owner).map(token => token.participant.id),
    ),
  ]
}

/** Signals 1–3: what the configuration alone says, or `null` when only the kept answer or the database can tell. */
export const sharingFromConfig = (options: { readonly config: SharingConfig }): SharingState | null => {
  const config = options.config
  if (config.profile?.name === 'team' && config.profile.source !== 'missing') return { on: true, reason: 'profile', detail: 'team' }
  if (config.sharing !== undefined) return { on: config.sharing, reason: 'setting' }
  const other = otherPeople(config)[0]
  if (other !== undefined) return { on: true, reason: 'tokens', detail: other }
  return null
}

/** The home file keeping what the one recognition found (signal 4): its own file, so config.json stays as older builds read it. */
const recognisedFile = 'sharing-recognised.json'

/** `database` is the one it was decided for; `reason` the signal that answered: a people switch an older build counted, or a row. */
const Recognised = Schema.Struct({
  database: Schema.String,
  on: Schema.Boolean,
  reason: Schema.optionalKey(Schema.Literals(['plugin', 'data'])),
  detail: Schema.optionalKey(Schema.String),
})
const RecognisedJson = Schema.fromJsonString(Recognised)

/** How the kept answer names a database: relative to the home when inside it, so a home restored elsewhere keeps its answer. */
const databaseKey = (path: Path.Path, home: string, sqlite: string) => {
  const relative = path.relative(path.resolve(home), path.resolve(sqlite))
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? path.resolve(sqlite) : relative
}

/**
 * Signal 4: the kept answer, or none when the file is missing, unreadable or was decided against another database (a
 * changed `sqlite`, or a file without one): the recognition then runs again, for the database the boot opens.
 */
const recognisedAnswer = Effect.fn('sharing recognised read')(function* (home: string, sqlite: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(home, recognisedFile)).pipe(Effect.option)
  if (Option.isNone(text)) return Option.none<SharingState>()

  return Schema.decodeUnknownOption(RecognisedJson)(text.value).pipe(
    Option.filter(kept => kept.database === databaseKey(path, home, sqlite)),
    Option.map((kept): SharingState =>
      kept.on ? { on: true, reason: kept.reason ?? 'data', ...(kept.detail === undefined ? {} : { detail: kept.detail }) } : { on: false, reason: 'solo' },
    ),
  )
})

/** Keeps what the recognition found for `sqlite`, written atomically (a temporary file renamed over it). */
const keepRecognised = Effect.fn('sharing recognised write')(function* (home: string, sqlite: string, state: SharingState) {
  const path = yield* Path.Path
  const database = databaseKey(path, home, sqlite)
  yield* ConfigFile.writeJson(
    path.join(home, recognisedFile),
    state.on
      ? { database, on: true, reason: state.reason === 'plugin' ? 'plugin' : 'data', ...(state.detail === undefined ? {} : { detail: state.detail }) }
      : { database, on: false },
  )
})

/** The switches the installation's own configuration (its file and default profile, no project) sets for each built-in. */
interface Switches {
  readonly plugins: { readonly builtin: Readonly<Record<string, { readonly enabled?: boolean | undefined }>> }
}

/**
 * Signal 5, the switch half: a people built-in the home switches on. An older build counted that as sharing, so a
 * home it ran that way shared without a `sharing` key or a people row (D95's "owner's live install"); this build reads it
 * once, at the upgrade, and keeps the answer. From then on enabling one plugin turns on that plugin alone (D181).
 */
const sharingFromSwitches = (options: { readonly catalog: ReadonlyArray<BuiltinPlugin>; readonly installation: Switches }): SharingState | null => {
  const switched = options.catalog.find(entry => entry.people === true && options.installation.plugins.builtin[entry.id]?.enabled === true)
  return switched === undefined ? null : { on: true, reason: 'plugin', detail: switched.id }
}

/** Signal 5, the data half: the first people table holding a row. An unreadable database answers "shares": a guess never hides data. */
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

/**
 * Whether the installation shares: its configuration, then the kept answer, then (once) what an older build left: its
 * database, read-only, then its people switches. With `keep`, a boot writes that answer to `sharing-recognised.json`, so
 * no later boot reads a switch or a row for it again; the CLI's pre-boot read leaves it to the boot. An unreadable
 * database is never kept: the next boot asks again.
 */
export const resolveSharing = Effect.fn('sharing resolve')(function* (options: {
  /** The entries whose `people` mark the switches an older build counted as sharing. */
  readonly catalog: ReadonlyArray<BuiltinPlugin>
  readonly config: SharingConfig & { readonly sqlite: string }
  /** The configuration without any project: its switches are the home's, as the kept answer is. */
  readonly installation: Switches
  /** The installation home, where the kept answer lives. */
  readonly home: string
  /** A read-only connection to the configured database, opened only when neither the configuration nor a kept answer says. */
  readonly database: Layer.Layer<SqlClient.SqlClient, unknown>
  /** Whether to keep what the database said: the boot does, a read before boot does not. */
  readonly keep: boolean
}) {
  const fs = yield* FileSystem.FileSystem
  const configured = sharingFromConfig(options)
  if (configured !== null) return configured
  const kept = yield* recognisedAnswer(options.home, options.config.sqlite)
  if (Option.isSome(kept)) return kept.value
  const data = yield* sharingFromData({ sqlite: options.config.sqlite, database: options.database })
  // A home whose database does not exist yet is new: no older build ran it, so nothing switched on there shared it.
  const upgraded = !data.on && (yield* fs.exists(options.config.sqlite).pipe(Effect.orElseSucceed(() => false)))
  const recognised = (upgraded ? sharingFromSwitches(options) : null) ?? data
  if (options.keep && recognised.detail !== 'unreadable')
    yield* keepRecognised(options.home, options.config.sqlite, recognised).pipe(
      Effect.catchCause(cause => Effect.logWarning('could not keep the sharing recognition; the next boot asks again', cause)),
    )

  return recognised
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
 * visibility row, which `peopleTables` leaves out: counting those would refuse the way back for good after the very steps
 * the refusal asks for. A thread's visibility shares nothing alone: the organization's memberships and the thread's grants
 * do, and they are counted.
 *
 * A comment holds only when someone else wrote it (multiplayer D114): a human other than the owner, or anyone on another
 * installation, resolved or not, since unloading comments would hide their words from them. The owner's own comments and
 * their agents' notes are nobody else's: they stay stored, hidden while solo and back on the next Share, so a home whose
 * only people data is its owner's comments may go back to solo (D111 said comments kept it shared forever).
 */
const stillShares = (options: { readonly now: number; readonly owner: string }) =>
  ({
    members_invitations: ['accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?', [options.now]],
    invites: ['revoked_at IS NULL AND expires_at > ?', [options.now]],
    share_links: ['revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', [options.now]],
    comments: [othersWrote(''), [options.owner]],
  }) satisfies Partial<Record<(typeof peopleTables)[number], readonly [string, ReadonlyArray<string | number>]>>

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
    const live: Partial<Record<(typeof peopleTables)[number], readonly [string, ReadonlyArray<string | number>]>> = stillShares({ now, owner })
    const holds = yield* Effect.forEach(peopleTables, table =>
      Effect.gen(function* () {
        const where = live[table]
        if (!present.has(table)) return []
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
