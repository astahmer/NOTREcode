import { ProposedChange } from '@notrecode/kernel/errors'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { SandboxUnavailable } from './contracts.ts'
import type { CallReply } from './sandbox.ts'

const Reply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Json }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({ tag: Schema.String, operationId: Schema.String, message: Schema.String, data: Schema.Json }),
  }),
])

const JournalEntry = Schema.Struct({ operationId: Schema.String, input: Schema.String, reply: Reply })
export type JournalEntry = typeof JournalEntry.Type

/** A program stopped at a call that needs approval: the calls that completed before it, and the call that asked. */
const PausedProgram = Schema.Struct({
  entries: Schema.Array(JournalEntry),
  pending: Schema.Struct({ operationId: Schema.String, input: Schema.String, change: Schema.optionalKey(ProposedChange) }),
})
export type PausedProgram = typeof PausedProgram.Type

const encodePaused = Schema.encodeEffect(Schema.fromJsonString(PausedProgram))
const decodePaused = Schema.decodeUnknownEffect(Schema.fromJsonString(PausedProgram))

/** One program run: who ran it, under which correlation (the agent turn's run id), and its exact source. */
export interface ProgramKey {
  readonly participant: string
  readonly correlation: string
  readonly code: string
}

const journalFailure = (error: { readonly message: string }) =>
  new SandboxUnavailable({
    message: `the codemode replay journal failed: ${error.message}`,
    hint: 'The installation database could not be read or written; check disk space and permissions of the NOTREcode home, then run the program again.',
  })

/**
 * Remembers paused programs so a resumed program does not repeat its completed calls. A re-run of the same program
 * (same participant, correlation and source) answers those calls from the journal, in any order, each at most once.
 */
export const makeJournal = Effect.fn('journal make')(function* (options: { readonly retentionMs: number }) {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({
    plugin: 'codemode',
    migrations: [
      {
        id: '001-paused-programs',
        run: Effect.asVoid(
          sql`CREATE TABLE codemode_paused (participant TEXT NOT NULL, correlation TEXT NOT NULL, code TEXT NOT NULL, journal TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (participant, correlation, code))`,
        ),
      },
    ],
  })

  const load = (key: ProgramKey) =>
    Effect.gen(function* () {
      const rows = yield* sql<{
        readonly journal: string
      }>`SELECT journal FROM codemode_paused WHERE participant = ${key.participant} AND correlation = ${key.correlation} AND code = ${key.code}`

      const row = rows[0]
      if (row === undefined) return Option.none<PausedProgram>()
      return Option.some(yield* decodePaused(row.journal))
    }).pipe(Effect.mapError(journalFailure))

  const save = (key: ProgramKey, paused: PausedProgram) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const journal = yield* encodePaused(paused)
      yield* sql`DELETE FROM codemode_paused WHERE updated_at < ${now - options.retentionMs}`
      yield* sql`INSERT INTO codemode_paused (participant, correlation, code, journal, updated_at) VALUES (${key.participant}, ${key.correlation}, ${key.code}, ${journal}, ${now}) ON CONFLICT (participant, correlation, code) DO UPDATE SET journal = excluded.journal, updated_at = excluded.updated_at`
    }).pipe(Effect.mapError(journalFailure))

  const clear = (key: ProgramKey) =>
    sql`DELETE FROM codemode_paused WHERE participant = ${key.participant} AND correlation = ${key.correlation} AND code = ${key.code}`.pipe(
      Effect.asVoid,
      Effect.mapError(journalFailure),
    )

  return { load, save, clear }
})

/** Answers calls a paused run already made: matched by operation and exact input, each entry used once. */
export const makeReplay = (paused: Option.Option<PausedProgram>) => {
  const queues = new Map<string, Array<CallReply>>()
  for (const entry of Option.match(paused, { onNone: () => [], onSome: program => program.entries })) {
    const key = `${entry.operationId}\u0000${entry.input}`
    queues.set(key, [...(queues.get(key) ?? []), entry.reply])
  }
  return {
    take: (operationId: string, input: string): CallReply | undefined => queues.get(`${operationId}\u0000${input}`)?.shift(),
  }
}
