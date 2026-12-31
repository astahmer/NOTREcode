import { CurrentApproval, type ApprovalIssuerShape, withApproval } from '@notrecode/kernel/approval'
import { Codecs } from '@notrecode/kernel/codecs'
import { ProposedChange } from '@notrecode/kernel/errors'
import { CallerGrant, callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import {
  ApprovedChanges,
  type ApprovedChangesShape,
  ChangedSetting,
  ChangeNotApproved,
  type ChangeRecord,
  type ChangeStep,
  ChangeUndo,
} from '@notrecode/runtime-contracts/approved-changes'
import { usedYes } from '@notrecode/runtime-contracts/used-yes'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { type Migration, migrate } from '@notrecode/storage'
import { Cause, Clock, Effect, Equal, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ApprovedSetting } from './approved-setting.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-approved-changes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS approved_changes (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, operation_id TEXT NOT NULL, input TEXT NOT NULL, change TEXT NOT NULL,
        read_state TEXT NOT NULL, setting TEXT, undo TEXT NOT NULL, asked_by TEXT NOT NULL, asked_by_kind TEXT NOT NULL,
        thread_id TEXT, asked_at INTEGER NOT NULL, approved_by TEXT, used_at INTEGER, left_state TEXT, taken_back_at INTEGER
      )`
        yield* sql`CREATE INDEX IF NOT EXISTS approved_changes_state ON approved_changes (state, asked_at)`
        yield* sql`CREATE INDEX IF NOT EXISTS approved_changes_made ON approved_changes (used_at DESC, id) WHERE state <> 'asked'`
      }),
    ),
  },
]

/** How long a request waits for its yes: as long as its card does. */
const waitMillis = 24 * 60 * 60 * 1_000

const Row = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(['asked', 'used', 'takenBack']),
  operation_id: Schema.String,
  input: Schema.fromJsonString(Schema.Json),
  change: Schema.fromJsonString(ProposedChange),
  setting: Schema.NullOr(Schema.fromJsonString(ChangedSetting)),
  undo: Schema.fromJsonString(ChangeUndo),
  asked_by: Schema.String,
  asked_by_kind: Schema.String,
  thread_id: Schema.NullOr(Schema.String),
  asked_at: Schema.Int,
  approved_by: Schema.NullOr(Schema.String),
  used_at: Schema.NullOr(Schema.Int),
  left_state: Schema.NullOr(Schema.String),
  taken_back_at: Schema.NullOr(Schema.Int),
})
type Row = typeof Row.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const encodeChange = Schema.encodeEffect(Schema.fromJsonString(ProposedChange))
const encodeSetting = Schema.encodeEffect(Schema.fromJsonString(ChangedSetting))
const encodeUndo = Schema.encodeEffect(Schema.fromJsonString(ChangeUndo))
/** The stamp a yes covers: the request it was given for, then the state the guard read. */
const Stamp = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
const decodeStamp = Schema.decodeUnknownOption(Stamp)
const GrantChange = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
const decodeGrantChange = Schema.decodeUnknownOption(GrantChange)
const decodeValue = Schema.decodeUnknownOption(Schema.Struct({ value: Schema.Json }))

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const Said = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
})
const decodeSaid = Schema.decodeUnknownOption(Said)
/** What a failed step says: an operation's own failure arrives inside `error`, and a refusal has a `reason`, no message. */
const said = (failure: Option.Option<typeof Said.Type>): string => {
  const outer = Option.getOrUndefined(failure)
  const own = Option.getOrUndefined(decodeSaid(outer?.error))

  return [own?.message, own?.reason, outer?.reason, outer?.message, outer?._tag].find(text => text !== undefined && text !== '') ?? 'it failed without a reason'
}
/** The state of something that could not be read: two such answers do not prove that nothing changed. */
const unreadState = 'failed: '
/** What a change that failed after its yes was used left behind, and the one way on. */
const leftBehind = (options: { readonly before: string; readonly after: string }) =>
  `${options.before === options.after && !options.after.startsWith(unreadState) ? 'Nothing was changed' : 'Nothing or only a part of it was changed'}. ${usedYes}`

const askAgain = 'Ask for the change again: the person sees what holds now and answers that.'
const refused = (id: string, message: string, hint = askAgain) => new ChangeNotApproved({ id, message, hint })

const recordOf = (row: Row): ChangeRecord => ({
  id: row.id,
  state: row.state,
  operationId: row.operation_id,
  change: row.change,
  askedBy: { id: row.asked_by, kind: row.asked_by_kind },
  threadId: row.thread_id,
  askedAt: row.asked_at,
  approvedBy: row.approved_by,
  usedAt: row.used_at,
  takenBackAt: row.taken_back_at,
  undoable: row.undo.steps.length > 0,
  onlyThread: row.undo.onlyThread ?? null,
})

const make = Effect.fn('approved changes open')(function* (issuer: ApprovalIssuerShape) {
  const sql = yield* SqlClient.SqlClient
  let migrated = false
  /** The table is made by the first request, so a start that asks nobody anything writes nothing. */
  const ready = Effect.suspend(() =>
    migrated
      ? Effect.void
      : Effect.asVoid(
          Effect.tap(Effect.provideService(migrate({ plugin: 'approved-changes', migrations }), SqlClient.SqlClient, sql), () =>
            Effect.sync(() => {
              migrated = true
            }),
          ),
        ),
  )

  const stored = <A, E extends { readonly message: string }>(id: string, effect: Effect.Effect<A, E>) =>
    Effect.mapError(Effect.andThen(ready, effect), error =>
      refused(id, `the record of this change could not be read or written: ${error.message}`, 'Run `notre doctor`, then retry.'),
    )
  const rowOf = (id: string) =>
    Effect.gen(function* () {
      const row = (yield* stored(id, Effect.flatMap(sql`SELECT * FROM approved_changes WHERE id = ${id}`, decodeRows)))[0]
      if (row === undefined) return yield* refused(id, 'no such change was asked for')

      return row
    })
  const run = (step: ChangeStep) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded(step.operationId, step.input))
  /**
   * Runs the kept write under the yes the change itself was made with: a guard that asks before any write lets this one
   * pass, with this input, and still asks for every other. A guard that refuses, or that asks about a change of its own, wins.
   */
  const runUnder = (step: ChangeStep, by: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const { input: schema } = yield* kernel.operation(step.operationId)
      const input = yield* Schema.decodeUnknownEffect(Codecs.json(schema))(step.input)

      return yield* withApproval(issuer.issue({ operationId: step.operationId, input, by, person: true }))(run(step))
    })
  /** What a query answers now, as text; a query that fails answers its error, which is a state too (a deleted preset). */
  const stateOf = ({ read, only }: ChangeUndo) =>
    run(read).pipe(
      Effect.map(answer =>
        JSON.stringify(
          only === undefined ? answer : Option.getOrUndefined(Option.flatMap(decodeFields(answer), fields => Option.fromUndefinedOr(fields[only]))),
        ),
      ),
      Effect.catch(error => Effect.succeed(`${unreadState}${error._tag}`)),
    )

  const open: ApprovedChangesShape['open'] = ({ operationId, input, change, setting, undo }) =>
    Effect.gen(function* () {
      const { participant, scope } = yield* CurrentInvocation
      const now = yield* Clock.currentTimeMillis
      const threadId = scope['thread'] ?? null
      const text = JSON.stringify(input)
      yield* sql`DELETE FROM approved_changes WHERE state = 'asked' AND asked_at <= ${now - waitMillis}`
      const waiting = yield* sql<{ readonly id: string }>`SELECT id FROM approved_changes
        WHERE state = 'asked' AND operation_id = ${operationId} AND input = ${text} AND read_state = ${change.stamp}
          AND asked_by = ${participant.id} AND asked_by_kind = ${participant.kind} AND thread_id IS ${threadId}`
      const id = waiting[0]?.id ?? WallClock.randomId()
      const asked: ProposedChange = { ...change, stamp: JSON.stringify([id, change.stamp]) }
      if (waiting[0] !== undefined) return asked
      const encoded = {
        change: yield* encodeChange(asked),
        setting: setting === undefined ? null : yield* encodeSetting(setting),
        undo: yield* encodeUndo(undo),
      }
      yield* sql`INSERT INTO approved_changes (id, state, operation_id, input, change, read_state, setting, undo, asked_by, asked_by_kind, thread_id, asked_at)
        VALUES (${id}, 'asked', ${operationId}, ${text}, ${encoded.change}, ${change.stamp}, ${encoded.setting}, ${encoded.undo},
          ${participant.id}, ${participant.kind}, ${threadId}, ${now})`

      return asked
    }).pipe(effect => stored('', effect))

  const covered = Effect.map(Effect.service(CurrentApproval), grant =>
    Option.fromUndefinedOr(grant?.change).pipe(
      Option.flatMap(decodeGrantChange),
      Option.flatMap(([, stamp]) => decodeStamp(stamp)),
      Option.map(([id]) => id),
      Option.getOrUndefined,
    ),
  )

  /** Takes the request, once: its yes is a person's, covers what was kept, and is neither used nor a day old. */
  const take = (id: string) =>
    Effect.gen(function* () {
      const row = yield* rowOf(id)
      const grant = yield* CurrentApproval
      const by = issuer.approverOf(grant, { operationId: row.operation_id, input: row.input, change: row.change })
      if (by === undefined) return yield* refused(id, 'no yes covers this change as it was asked for')
      if (grant?.person !== true) return yield* refused(id, `only a person's yes makes this change, and ${by} is not a person`)
      const now = yield* Clock.currentTimeMillis
      if (row.asked_at <= now - waitMillis) return yield* refused(id, 'this change was asked for more than a day ago')
      // One statement decides who takes it, so two calls with the same yes cannot both go on.
      const taken = yield* stored(
        id,
        sql`UPDATE approved_changes SET state = 'used', approved_by = ${by}, used_at = ${now} WHERE id = ${id} AND state = 'asked' RETURNING id`,
      )
      if (taken.length === 0) return yield* refused(id, row.state === 'takenBack' ? 'this change was taken back' : 'this change was already made once')

      return { row, by }
    })

  /**
   * The request is taken before the change is made, and stays taken when the change fails: a crash in between costs a
   * second question, never a second change. The failure says what it left behind and that the agent has to ask again.
   */
  const made = <A, E, R>(id: string, row: Row, change: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const before = yield* stateOf(row.undo)
      const answer = yield* change.pipe(
        Effect.tapCause(() => Effect.ignore(sql`DELETE FROM approved_changes WHERE id = ${id}`)),
        Effect.catchCause(cause =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.flatMap(stateOf(row.undo), after =>
                refused(id, `${said(decodeSaid(Cause.squash(cause))).replace(/\.$/u, '')}. ${leftBehind({ before, after })}`),
              ),
        ),
      )
      const left = yield* stateOf(row.undo)
      // The change is made by now, so a record that cannot be written costs its Take back, not the answer.
      yield* Effect.ignore(sql`UPDATE approved_changes SET left_state = ${left} WHERE id = ${id}`)

      return answer
    })

  const save: ApprovedChangesShape['save'] = id =>
    Effect.gen(function* () {
      const { row, by } = yield* take(id)
      const { setting } = row
      if (setting === null) return yield* refused(id, 'this change is not a setting')
      yield* made(
        id,
        row,
        Effect.gen(function* () {
          const now = decodeValue(yield* run(setting.read))
          if (Option.isNone(now) || !Equal.equals(now.value.value, setting.before))
            return yield* refused(id, `${setting.key} changed after the person was asked`)
          yield* ApprovedSetting.allowing(setting)(runUnder(setting.write, by)).pipe(
            Effect.mapError(error => refused(id, `${setting.key} could not be saved: ${said(decodeSaid(error))}`)),
          )
        }),
      )
    })

  const once: ApprovedChangesShape['once'] = (id, change) => Effect.flatMap(take(id), ({ row }) => made(id, row, change))

  const list = Effect.map(
    stored(
      '',
      // whole-table-read: the newest changes in the order of their index, 200 rows read at most.
      Effect.flatMap(sql`SELECT * FROM approved_changes WHERE state <> 'asked' ORDER BY used_at DESC, id LIMIT 200`, decodeRows),
    ),
    rows => rows.map(recordOf),
  )

  const takeBack: ApprovedChangesShape['takeBack'] = id =>
    Effect.gen(function* () {
      const byHand = 'Change it by hand if you still want to.'
      if (!(yield* callerIsPerson)) return yield* refused(id, 'only a person takes a change back', 'Ask the person to take it back in Rights and changes.')
      const row = yield* rowOf(id)
      if (row.state !== 'used')
        return yield* refused(id, row.state === 'takenBack' ? 'this change is already taken back' : 'this change was never made', byHand)
      if (row.undo.steps.length === 0) return yield* refused(id, 'what it replaced was not kept, so it cannot be restored from here', byHand)
      const granted = yield* CallerGrant
      if (granted !== undefined && row.undo.steps.some(step => !granted.has(step.operationId)))
        return yield* refused(
          id,
          'this sign-in cannot make this change itself, so it cannot take it back',
          'Ask the owner of this installation to take it back.',
        )
      if (row.left_state === null || (yield* stateOf(row.undo)) !== row.left_state)
        return yield* refused(id, 'something changed this again since, so taking it back would undo that too', byHand)
      for (const step of row.undo.steps) yield* Effect.mapError(run(step), error => refused(id, `it could not be restored: ${said(decodeSaid(error))}`, byHand))
      const now = yield* Clock.currentTimeMillis
      yield* stored(id, sql`UPDATE approved_changes SET state = 'takenBack', taken_back_at = ${now} WHERE id = ${id}`)

      return recordOf({ ...row, state: 'takenBack', taken_back_at: now })
    })

  return { open, covered, save, once, list, takeBack } satisfies ApprovedChangesShape
})

/** `ApprovedChanges` in the installation's database, trusting the yes of the kernel's own `issuer` alone. */
export const approvedChangesLayer = (issuer: ApprovalIssuerShape) => Layer.effect(ApprovedChanges, make(issuer))
