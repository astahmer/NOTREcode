import { defineOperation } from '@notrecode/kernel/operation'
import { type Effect, Schema } from 'effect'

/**
 * Two reads of this installation a person had as commands (`notre serve status`, `notre lkg status`) and an agent had no
 * tool for. Each answer names its own fields, so nothing else of the files behind it can travel: not the password in the
 * server's record, not a line of a log.
 */

export class InstallationReadFailed extends Schema.TaggedError<InstallationReadFailed>()('InstallationReadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The serving process of this home, as its record and its lock name it. */
export const ServeStatus = Schema.Struct({
  home: Schema.String,
  /** `unverified`: the record names a live process the lock does not (a takeover in progress, or a reused pid). */
  state: Schema.Literals(['stopped', 'serving', 'unverified']),
  pid: Schema.NullOr(Schema.Int),
  url: Schema.NullOr(Schema.String),
  /** Whether it answers its health check; null unless it is serving. */
  answers: Schema.NullOr(Schema.Boolean),
  build: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  /** The service unit that runs it; null when a terminal, an agent or the guard started it. */
  unit: Schema.NullOr(Schema.String),
  /** `guard` when the guard on a Mac started it. */
  startedBy: Schema.NullOr(Schema.String),
  /** 0 is a normal priority, above it lowered; null when unknown. */
  niceness: Schema.NullOr(Schema.Int),
})
export type ServeStatus = typeof ServeStatus.Type

export const serveStatus = defineOperation({
  id: 'serve.status',
  kind: 'query',
  exposure: ['admin'],
  description:
    "The `notre serve` of this home: stopped, serving or unverified, with its pid, address, build, version, what started it, its priority and whether it answers. Never the server's password or its log. Read-only.",
  input: Schema.Struct({}),
  output: ServeStatus,
  error: InstallationReadFailed,
})

export const LkgStatus = Schema.Struct({
  /** The build the launcher falls back to; null when none was promoted. */
  current: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      version: Schema.String,
      builtAt: Schema.String,
      promotedAt: Schema.String,
      /** The revision it was built from; null when it was promoted from a folder. */
      commitId: Schema.NullOr(Schema.String),
      /** The checks it passed. Their output stays in the store. */
      checks: Schema.Array(Schema.Struct({ name: Schema.String, runtime: Schema.String, ok: Schema.Boolean })),
    }),
  ),
  /** Database migrations that build does not know, as `<plugin>/<id>`: any here means the data is newer than the build. */
  newerMigrations: Schema.Array(Schema.String),
  autoFallback: Schema.Boolean,
  launcherInstalled: Schema.Boolean,
  /** Every stored build, newest promotion first. */
  versions: Schema.Array(Schema.String),
})
export type LkgStatus = typeof LkgStatus.Type

export const lkgStatus = defineOperation({
  id: 'lkg.status',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The last known good build of this installation: its version, revision, promotion time and checks, the database migrations it does not know, whether the launcher and the automatic fallback are on, and the other stored builds. Read-only.',
  input: Schema.Struct({}),
  output: LkgStatus,
  error: InstallationReadFailed,
})

/** What the readers need to know about the installation the runtime booted on. */
export interface InstallationPlace {
  readonly home: string
  readonly sqlite: string
}

/** The readers behind the two operations. The CLI owns the files they read, so it hands them to the runtime. */
export interface InstallationReads {
  readonly serve: (place: InstallationPlace) => Effect.Effect<ServeStatus, InstallationReadFailed>
  readonly lkg: (place: InstallationPlace) => Effect.Effect<LkgStatus, InstallationReadFailed>
}
