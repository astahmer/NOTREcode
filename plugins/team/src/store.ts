import { type Migration, migrate } from '@notrecode/storage'
import { Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import {
  type TeamJoinPolicy,
  TeamJoinPolicy as TeamJoinPolicySchema,
  type TeamMember,
  type TeamRole,
  TeamRole as TeamRoleSchema,
  type TeamVisibilityLevel as TeamVisibilityLevelValue,
  TeamVisibilityLevel as TeamVisibilityLevelSchema,
  TeamFailure,
} from './contracts.ts'

/** One team row: the roster metadata, plus the signature over the roster version it names. */
export interface TeamRow {
  readonly team: string
  readonly owner: string
  /** True when this installation created the team: it holds the roster and signs every version. */
  readonly own: boolean
  readonly project: string | null
  readonly name: string
  readonly repoKey: string
  /** Every repository the roster shares, `repoKey` first; `null` on a row written before roster v2. */
  readonly repos: ReadonlyArray<string> | null
  /** Who may join; `null` on a row written before roster v2, which reads as `invite`. */
  readonly joinPolicy: TeamJoinPolicy | null
  readonly version: number
  readonly signature: string
  readonly issuedAt: number
  readonly createdAt: number
}

/** One visibility row: how much a team may see of one project or one thread on this installation. */
export interface TeamVisibilityRow {
  readonly team: string
  readonly scope: 'project' | 'thread'
  /** The local project path (`project`) or local thread id (`thread`) the row names. */
  readonly key: string
  readonly level: TeamVisibilityLevelValue
  readonly updatedAt: number
}

/**
 * One share this installation signed for a teammate, as the revocation watch reads it: `shares.list` answers it with the
 * thread's resource id and the capability behind it, and a revoked or expired one is gone from the list.
 */
export interface TeamGrantRow {
  /** The owner-keyed thread resource id the capability covers. */
  readonly thread: string
  /** The teammate participant did the capability is signed for. */
  readonly grantee: string
  readonly capabilityId: string
  readonly expiresAt: number
}

/** One comment a teammate left on a thread this installation hosts; never a thread message, so an agent never reads it. */
export interface TeamCommentRow {
  readonly id: string
  /** The owner-keyed thread resource id the comment belongs to. */
  readonly thread: string
  readonly author: string
  /**
   * The installation the author's call came from (this one's did for a local author), so their face is read for the right
   * person (M37). NULL on a comment left before it was recorded: nothing tells whose installation that one came from.
   */
  readonly installation: string | null
  readonly text: string
  readonly at: number
}

export interface TeamInviteRow {
  readonly codeHash: string
  readonly team: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly usedAt: number | null
}

const tables = [
  `CREATE TABLE IF NOT EXISTS teams (team TEXT PRIMARY KEY, owner TEXT NOT NULL, own INTEGER NOT NULL, project TEXT, name TEXT NOT NULL,
    repo_key TEXT NOT NULL, version INTEGER NOT NULL, signature TEXT NOT NULL, issued_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS team_members (team TEXT NOT NULL, installation TEXT NOT NULL, url TEXT NOT NULL, participant TEXT NOT NULL,
    name TEXT NOT NULL, role TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (team, installation)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS team_invites (code_hash TEXT PRIMARY KEY, team TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    used_at INTEGER)`,
]

/** The team-space tables: visibility rows and the comments teammates left here. The grants live in members. */
const teamSpaceTables = [
  `CREATE TABLE IF NOT EXISTS team_visibility (team TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, level TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (team, scope, key)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS team_comments (id TEXT PRIMARY KEY, thread TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)`,
]

/**
 * Roster v2 adds the repositories a team shares, the policy it joins on and the person a member acts for. Every column is
 * nullable on purpose: a row written before this version keeps NULL, which reads as `[repoKey]`, `invite` and the
 * member's own participant — the payload the old signature covers, so nothing is re-signed behind a person's back.
 */
const rosterV2Columns = [
  `ALTER TABLE teams ADD COLUMN repos TEXT`,
  `ALTER TABLE teams ADD COLUMN join_policy TEXT`,
  `ALTER TABLE team_members ADD COLUMN person TEXT`,
]

/** M37: where a comment's author came from, NULL on the comments written before, which stay without a face. */
const commentInstallationColumns = [`ALTER TABLE team_comments ADD COLUMN installation TEXT`]

/**
 * M39 (D105): the team each person last picked in the Team panel or `/team`, so one person on several teams finds the
 * one they work in again. One row per person; a team they left reads as no pick.
 */
const pickColumns = [`CREATE TABLE IF NOT EXISTS team_picks (participant TEXT PRIMARY KEY, team TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`]

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-team',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(tables, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
  {
    id: '002-team-space',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(teamSpaceTables, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
  {
    // A level is a preset of the rights `threads.share` grants, and the grant rows belong to members now: the table held
    // a copy of what the federation store already keeps, and nothing reads it again.
    id: '003-team-shares',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql.unsafe('DROP TABLE IF EXISTS team_grants').pipe(Effect.asVoid)),
  },
  {
    id: '004-team-roster-v2',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(rosterV2Columns, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
  {
    id: '005-team-comment-installation',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(commentInstallationColumns, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
  {
    id: '006-team-picks-m39',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.forEach(pickColumns, statement => sql.unsafe(statement), { discard: true, concurrency: 1 }),
    ),
  },
]

const TeamRowSchema = Schema.Struct({
  team: Schema.String,
  owner: Schema.String,
  own: Schema.Number,
  project: Schema.NullOr(Schema.String),
  name: Schema.String,
  repo_key: Schema.String,
  /** The shared repositories as a JSON array; null on a row written before roster v2. */
  repos: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
  join_policy: Schema.NullOr(TeamJoinPolicySchema),
  version: Schema.Number,
  signature: Schema.String,
  issued_at: Schema.Number,
  created_at: Schema.Number,
})

const MemberRowSchema = Schema.Struct({
  installation: Schema.String,
  url: Schema.String,
  participant: Schema.String,
  /** The person this installation acts for; null on a row written before roster v2. */
  person: Schema.NullOr(Schema.String),
  name: Schema.String,
  role: Schema.String,
  joined_at: Schema.Number,
})

const VisibilityRowSchema = Schema.Struct({
  team: Schema.String,
  scope: Schema.String,
  key: Schema.String,
  level: Schema.String,
  updated_at: Schema.Number,
})

const CommentRowSchema = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  author: Schema.String,
  installation: Schema.NullOr(Schema.String),
  text: Schema.String,
  at: Schema.Number,
})

const InviteRowSchema = Schema.Struct({
  code_hash: Schema.String,
  team: Schema.String,
  created_at: Schema.Number,
  expires_at: Schema.Number,
  used_at: Schema.NullOr(Schema.Number),
})

const failure = (what: string) => (error: SqlError) =>
  new TeamFailure({
    reason: 'storage',
    message: `the team roster could not ${what}: ${error.message}`,
    hint: 'Check that the NOTREcode data directory is writable and the SQLite file is intact, then retry; nothing was half-written.',
  })

const decodeFailure = (what: string) => (error: Schema.SchemaError) =>
  new TeamFailure({
    reason: 'storage',
    message: `${what} is unreadable: ${error.message}`,
    hint: 'The team rows were written by a newer version, or the database is damaged; update notrecode, or remove the team tables to start empty.',
  })

const toRow = (row: typeof TeamRowSchema.Type): TeamRow => ({
  team: row.team,
  owner: row.owner,
  own: row.own === 1,
  project: row.project,
  name: row.name,
  repoKey: row.repo_key,
  repos: row.repos,
  joinPolicy: row.join_policy,
  version: row.version,
  signature: row.signature,
  issuedAt: row.issued_at,
  createdAt: row.created_at,
})

const toVisibility = (row: typeof VisibilityRowSchema.Type): Effect.Effect<TeamVisibilityRow, TeamFailure> =>
  Effect.map(Schema.decodeUnknownEffect(TeamVisibilityLevelSchema)(row.level).pipe(Effect.mapError(decodeFailure('a visibility level'))), level => ({
    team: row.team,
    scope: row.scope === 'project' ? ('project' as const) : ('thread' as const),
    key: row.key,
    level,
    updatedAt: row.updated_at,
  }))

const toComment = (row: typeof CommentRowSchema.Type): TeamCommentRow => ({
  id: row.id,
  thread: row.thread,
  author: row.author,
  installation: row.installation,
  text: row.text,
  at: row.at,
})

const toMember = (row: typeof MemberRowSchema.Type): Effect.Effect<TeamMember, TeamFailure> =>
  Effect.map(Schema.decodeUnknownEffect(TeamRoleSchema)(row.role).pipe(Effect.mapError(decodeFailure('a member role'))), (role: TeamRole) =>
    // `person` stays absent rather than undefined: a v1 member carries no such key, and its signature covers exactly that.
    Object.assign(
      { installation: row.installation, url: row.url, participant: row.participant, name: row.name, role, joinedAt: row.joined_at },
      row.person === null ? undefined : { person: row.person },
    ),
  )

/** The team roster on one installation: the teams it owns and the ones it joined, plus the invite codes it minted. */
export const makeTeamStore = (options: { readonly sql: SqlClient.SqlClient }) => {
  const sql = options.sql
  return {
    teams: () =>
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT team, owner, own, project, name, repo_key, repos, join_policy, version, signature, issued_at, created_at FROM teams ORDER BY created_at, team`.pipe(
            Effect.mapError(failure('be listed')),
          )
        return yield* Effect.forEach(rows, row =>
          Effect.map(Schema.decodeUnknownEffect(TeamRowSchema)(row).pipe(Effect.mapError(decodeFailure('a team row'))), toRow),
        )
      }),
    team: (team: string) =>
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT team, owner, own, project, name, repo_key, repos, join_policy, version, signature, issued_at, created_at FROM teams WHERE team = ${team}`.pipe(
            Effect.mapError(failure('be read')),
          )

        const row = rows[0]
        if (row === undefined) return Option.none<TeamRow>()
        return Option.some(toRow(yield* Schema.decodeUnknownEffect(TeamRowSchema)(row).pipe(Effect.mapError(decodeFailure('a team row')))))
      }),
    members: (team: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT installation, url, participant, person, name, role, joined_at FROM team_members WHERE team = ${team}
          ORDER BY joined_at, installation`.pipe(Effect.mapError(failure('be read')))
        return yield* Effect.forEach(rows, row =>
          Effect.flatMap(Schema.decodeUnknownEffect(MemberRowSchema)(row).pipe(Effect.mapError(decodeFailure('a member row'))), toMember),
        )
      }),
    /** Writes one roster version and its members in one transaction: a reader never sees a version with the wrong members. */
    saveRoster: (options: { readonly row: TeamRow; readonly members: ReadonlyArray<TeamMember> }) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO teams (team, owner, own, project, name, repo_key, repos, join_policy, version, signature, issued_at, created_at)
              VALUES (${options.row.team}, ${options.row.owner}, ${options.row.own ? 1 : 0}, ${options.row.project}, ${options.row.name},
                ${options.row.repoKey}, ${options.row.repos === null ? null : JSON.stringify(options.row.repos)}, ${options.row.joinPolicy},
                ${options.row.version}, ${options.row.signature}, ${options.row.issuedAt}, ${options.row.createdAt})
              ON CONFLICT(team) DO UPDATE SET name = excluded.name, repo_key = excluded.repo_key, repos = excluded.repos,
                join_policy = excluded.join_policy, version = excluded.version, signature = excluded.signature,
                issued_at = excluded.issued_at`
            yield* sql`DELETE FROM team_members WHERE team = ${options.row.team}`
            yield* Effect.forEach(
              options.members,
              member =>
                sql`INSERT INTO team_members (team, installation, url, participant, person, name, role, joined_at)
                  VALUES (${options.row.team}, ${member.installation}, ${member.url}, ${member.participant}, ${member.person ?? null},
                    ${member.name}, ${member.role}, ${member.joinedAt})`,
              { discard: true, concurrency: 1 },
            )
          }),
        )
        .pipe(Effect.mapError(failure('be saved')), Effect.asVoid),
    /** Forgetting a team drops its roster and its unused invite codes with it. */
    deleteTeam: (team: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM team_invites WHERE team = ${team}`
            yield* sql`DELETE FROM team_members WHERE team = ${team}`
            yield* sql`DELETE FROM teams WHERE team = ${team}`
          }),
        )
        .pipe(Effect.mapError(failure('be removed')), Effect.asVoid),
    putInvite: (invite: TeamInviteRow) =>
      sql`INSERT OR REPLACE INTO team_invites (code_hash, team, created_at, expires_at, used_at)
        VALUES (${invite.codeHash}, ${invite.team}, ${invite.createdAt}, ${invite.expiresAt}, ${invite.usedAt})`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('mint an invite')),
      ),
    invite: (codeHash: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT code_hash, team, created_at, expires_at, used_at FROM team_invites WHERE code_hash = ${codeHash}`.pipe(
          Effect.mapError(failure('be read')),
        )
        const row = rows[0]
        if (row === undefined) return Option.none<TeamInviteRow>()
        const decoded = yield* Schema.decodeUnknownEffect(InviteRowSchema)(row).pipe(Effect.mapError(decodeFailure('an invite row')))

        return Option.some<TeamInviteRow>({
          codeHash: decoded.code_hash,
          team: decoded.team,
          createdAt: decoded.created_at,
          expiresAt: decoded.expires_at,
          usedAt: decoded.used_at,
        })
      }),
    /** Claims a code for one join: false when another join already used it. */
    useInvite: (options: { readonly codeHash: string; readonly at: number }) =>
      Effect.map(
        sql`UPDATE team_invites SET used_at = ${options.at} WHERE code_hash = ${options.codeHash} AND used_at IS NULL RETURNING code_hash`.pipe(
          Effect.mapError(failure('be claimed')),
        ),
        rows => rows.length === 1,
      ),
    /** Drops codes past their expiry, so a long-lived installation does not keep dead ones. */
    pruneInvites: (at: number) => sql`DELETE FROM team_invites WHERE expires_at <= ${at}`.pipe(Effect.mapError(failure('prune invites')), Effect.asVoid),

    visibility: (team: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT team, scope, key, level, updated_at FROM team_visibility WHERE team = ${team} ORDER BY scope, key`.pipe(
          Effect.mapError(failure('be read')),
        )
        return yield* Effect.forEach(rows, row =>
          Effect.flatMap(Schema.decodeUnknownEffect(VisibilityRowSchema)(row).pipe(Effect.mapError(decodeFailure('a visibility row'))), toVisibility),
        )
      }),
    setVisibility: (row: TeamVisibilityRow) =>
      sql`INSERT INTO team_visibility (team, scope, key, level, updated_at) VALUES (${row.team}, ${row.scope}, ${row.key}, ${row.level}, ${row.updatedAt})
        ON CONFLICT(team, scope, key) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save a visibility row')),
      ),
    /** The local project path a joined team adopted, so its own threads become visible without re-joining. */
    setProject: (options: { readonly team: string; readonly project: string }) =>
      sql`UPDATE teams SET project = ${options.project} WHERE team = ${options.team}`.pipe(Effect.asVoid, Effect.mapError(failure('record a project'))),

    /** Comments, oldest first: stored here and never turned into thread messages, so no agent reads them. */
    comments: (thread: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT id, thread, author, installation, text, at FROM team_comments WHERE thread = ${thread} ORDER BY at, id`.pipe(
          Effect.mapError(failure('be read')),
        )
        return yield* Effect.forEach(rows, row =>
          Effect.map(Schema.decodeUnknownEffect(CommentRowSchema)(row).pipe(Effect.mapError(decodeFailure('a comment row'))), toComment),
        )
      }),
    /** The team a person last picked (M39), if they picked one. */
    pickOf: (participant: string) =>
      sql`SELECT team FROM team_picks WHERE participant = ${participant}`.pipe(
        Effect.mapError(failure('read a pick')),
        Effect.map(rows => {
          const team = rows[0]?.['team']
          return typeof team === 'string' ? team : undefined
        }),
      ),
    setPick: (options: { readonly participant: string; readonly team: string; readonly at: number }) =>
      sql`INSERT INTO team_picks (participant, team, at) VALUES (${options.participant}, ${options.team}, ${options.at})
        ON CONFLICT(participant) DO UPDATE SET team = excluded.team, at = excluded.at`.pipe(Effect.asVoid, Effect.mapError(failure('save a pick'))),
    putComment: (row: TeamCommentRow) =>
      sql`INSERT INTO team_comments (id, thread, author, installation, text, at) VALUES (${row.id}, ${row.thread}, ${row.author}, ${row.installation}, ${row.text}, ${row.at})`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save a comment')),
      ),
  }
}

/** Applies the team plugin's own migrations; used by tests and the plugin alike. */
export const migrateTeam = migrate({ plugin: 'team', migrations })
