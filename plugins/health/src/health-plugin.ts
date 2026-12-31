import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { type Participant } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { HealthTarget, HealthText } from '@notrecode/runtime-contracts/health'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Migration, migrate } from '@notrecode/storage'
import { Clock, Config, Effect, Option, Schema, Semaphore } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'
import { healthActivity } from './activity.ts'
import {
  pageStall,
  pageStalls,
  HealthEntry,
  healthDismiss,
  healthList,
  healthReport,
  type HealthReportInput,
  HealthStartError,
  healthStartThread,
  HealthStoreError,
  healthThreads,
} from './health-contracts.ts'
import { publishHealthFinding } from './notification.ts'
import { StartThreadText } from './start-thread-text.ts'
import { healthSettingsSection } from './ui-metadata.ts'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001_health_entries',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE health_entries (
        key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        problem TEXT NOT NULL,
        hint TEXT NOT NULL,
        state TEXT NOT NULL,
        count INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        last_error TEXT,
        notified_at INTEGER
      )`
      yield* sql`CREATE INDEX health_entries_last_at ON health_entries (last_at)`
    }),
  },
  {
    // The thread a failing row or a doctor check was started into: one link per target, replaced when its thread is gone.
    id: '002_health_threads',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE health_threads (
        target TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`
    }),
  },
  {
    id: '003_health_reporting_interval',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE health_entries ADD COLUMN expected_every_ms INTEGER`
    }),
  },
  {
    id: '004_page_stalls',
    run: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE health_page_stalls (id TEXT PRIMARY KEY, at INTEGER NOT NULL, report TEXT NOT NULL, frame_ms INTEGER NOT NULL)`
    }),
  },
]

const storedFreeze = Schema.fromJsonString(pageStall.input)

export interface HealthOptions {
  /** Only a serving process can establish the restart boundary. */
  readonly serverStartedAt?: number
  /** Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies. */
  readonly notifyAfter?: number
  /** Who the notification goes to. Default the local human (`local`). */
  readonly participant?: Participant
  /** Rows kept; the oldest beyond it are dropped. Default 500. */
  readonly maxEntries?: number
}

const Row = Schema.Struct({
  key: Schema.String,
  source: Schema.String,
  problem: Schema.String,
  hint: Schema.String,
  state: Schema.String,
  count: Schema.Int,
  firstAt: Schema.Int,
  lastAt: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
  notifiedAt: Schema.NullOr(Schema.Int),
  expectedEveryMillis: Schema.NullOr(Schema.Int),
})

const decodeEntry = Schema.decodeUnknownEffect(HealthEntry)

/** Project freshness at read time. Never write a recovery or reset a notification when a server restarts. */
const stateAt = (row: typeof Row.Type, started: number | undefined, now: number) => {
  if (row.state !== 'failing' || started === undefined || row.lastAt >= started || now < started) return row.state
  const overdue = row.expectedEveryMillis === null ? now - row.lastAt > 86_400_000 : now - started >= row.expectedEveryMillis
  return overdue ? 'unconfirmed' : row.state
}

/** The thread `threads.get` answers with, read for the link check; `threads.create` answers its `id` and `title` too. */
const ThreadRead = Schema.Struct({ id: Schema.String, title: Schema.String, archivedAt: Schema.NullOr(Schema.Number) })
const decodeThread = Schema.decodeUnknownEffect(ThreadRead)
const decodeCreated = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, title: Schema.String }))
const TaggedFailure = Schema.Struct({ _tag: Schema.String })

const toStoreError = (error: { readonly message: string }) => new HealthStoreError({ reason: `health store query failed: ${error.message}` })

/** The tag of a failure, the one word a reason names (`ThreadsStorageFailure`), else a plain phrase. */
const reasonOf = (error: unknown): string => {
  const tagged = Schema.decodeUnknownOption(TaggedFailure)(error)
  return Option.isSome(tagged) ? tagged.value._tag : 'an unexpected failure'
}

const keyOf = (input: { readonly source: string; readonly problem: string }) => `${input.source}|${input.problem}`

/**
 * `health.report`, `health.list` and `health.dismiss` over SQLite (gap P-3, no silent failures). A report folds into one
 * row per `source` + `problem`; the `notifyAfter`-th failure in a streak publishes one neutral `health.finding`, which a
 * notification center stores when one is loaded and nothing consumes when none is.
 */
export const healthPlugin = (options: HealthOptions = {}) => {
  const notifyAfter = Math.max(0, options.notifyAfter ?? 3)
  const maxEntries = Math.max(1, options.maxEntries ?? 500)
  const participant = options.participant ?? { id: 'local', kind: 'human' }
  return definePlugin({
    id: 'health',
    version: '1.0.0',
    operations: [healthReport, healthList, healthDismiss, healthStartThread, healthThreads, pageStall, pageStalls],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'observability-health', migrations })
      const columns = sql`key, source, problem, hint, state, count, first_at AS "firstAt", last_at AS "lastAt", last_error AS "lastError",
        notified_at AS "notifiedAt", expected_every_ms AS "expectedEveryMillis"`
      const findOne = SqlSchema.findAll({ Request: Schema.String, Result: Row, execute: key => sql`SELECT ${columns} FROM health_entries WHERE key = ${key}` })
      const toEntry = (row: typeof Row.Type, now: number) =>
        decodeEntry({
          ...row,
          state: stateAt(row, options.serverStartedAt, now),
          // A report written before the size limit can still hold an entire stack trace.
          lastError: row.lastError === null ? null : HealthText.error(row.lastError),
        }).pipe(Effect.mapError(error => toStoreError(error)))

      // A start reads the link, makes a thread and stores the link: one at a time, so two presses at once make one thread.
      const startGate = yield* Semaphore.make(1)
      const linkOf = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ threadId: Schema.String }),
        execute: target => sql`SELECT thread_id AS "threadId" FROM health_threads WHERE target = ${target}`,
      })
      const allLinks = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ target: Schema.String, threadId: Schema.String }),
        // whole-table-read: one link per target, replaced and never deleted, so the table is as big as the targets a person started a thread for; the page marks every row's and check's button from all of them at once.
        execute: () => sql`SELECT target, thread_id AS "threadId" FROM health_threads ORDER BY created_at, target`,
      })
      const saveLink = (target: string, threadId: string, at: number) =>
        sql`INSERT INTO health_threads (target, thread_id, created_at) VALUES (${target}, ${threadId}, ${at})
          ON CONFLICT (target) DO UPDATE SET thread_id = excluded.thread_id, created_at = excluded.created_at`
      /**
       * The thread when it exists and is not archived; `undefined` for an archived or a deleted one (`ThreadNotFound`). Any other
       * failure of the read is raised as it is: a thread that cannot be read is not a missing one, so the start stops instead.
       */
      const threadStatus = (kernel: KernelShape, threadId: string) =>
        kernel.invokeEncoded('threads.get', { thread: threadId }).pipe(
          Effect.flatMap(decodeThread),
          Effect.map(thread => (thread.archivedAt === null ? { id: thread.id, title: thread.title } : undefined)),
          Effect.catch(error =>
            reasonOf(error) === 'ThreadNotFound'
              ? Effect.succeed(undefined)
              : Effect.fail(
                  new HealthStartError({
                    reason: 'The linked thread could not be read. Nothing was changed.',
                    hint: 'Fix the threads store, then start again: `notre doctor` shows what it reports.',
                  }),
                ),
          ),
        )
      /** The read the list shows: a thread that cannot be read is left out of it, and the start says why. */
      const liveThread = (kernel: KernelShape, threadId: string) => threadStatus(kernel, threadId).pipe(Effect.catch(() => Effect.succeed(undefined)))

      const rowSubject = (key: string, home: string | undefined) =>
        Effect.gen(function* () {
          const [row] = yield* findOne(key).pipe(Effect.mapError(toStoreError))
          if (row === undefined)
            return yield* new HealthStartError({
              reason: `no health row has the key ${key}`,
              hint: 'Read the keys with `notre health list`, then start again.',
            })
          const entry = yield* toEntry(row, yield* Clock.currentTimeMillis)
          if (entry.state === 'recovered')
            return yield* new HealthStartError({
              reason: `the row ${entry.key} has recovered`,
              hint: 'Run `notre health list` to see which failures still need attention.',
            })

          return {
            target: HealthTarget.row(entry.key),
            title: StartThreadText.startedTitle(entry.problem, home),
            text: StartThreadText.rowThreadText(entry, home),
          }
        })

      const readDoctor = (kernel: KernelShape) =>
        kernel.invoke(installationDoctor, {}).pipe(
          Effect.mapError(
            error =>
              new HealthStartError({
                reason: `the doctor could not run: ${reasonOf(error)}`,
                hint: 'Run `notre doctor` to see what stops it, then start again.',
              }),
          ),
        )

      const checkSubject = (kernel: KernelShape, check: string, home: string | undefined) =>
        readDoctor(kernel).pipe(
          Effect.flatMap(report => {
            const finding = report.findings.find(each => each.check === check)
            if (finding === undefined)
              return Effect.fail(
                new HealthStartError({ reason: `the doctor has no check named ${check}`, hint: 'Read the check names with `notre doctor`, then start again.' }),
              )
            if (finding.status === 'ok' || finding.status === 'skipped')
              return Effect.fail(
                new HealthStartError({
                  reason: `the check ${check} has not failed`,
                  hint: 'Only a warning or a failing check starts a thread: `notre doctor` lists them.',
                }),
              )
            return Effect.succeed({
              target: HealthTarget.check(finding.check),
              title: StartThreadText.startedTitle(finding.summary, home),
              text: StartThreadText.checkThreadText(finding, home),
            })
          }),
        )

      const allSubject = (kernel: KernelShape, home: string | undefined) =>
        Effect.gen(function* () {
          const { entries } = yield* kernel.invoke(healthList, { limit: 1_000 }).pipe(Effect.mapError(toStoreError))
          const report = (yield* isLoaded(kernel, 'installation.doctor')) ? yield* readDoctor(kernel) : undefined
          const problems = [
            ...entries.filter(entry => entry.state !== 'recovered').map(entry => StartThreadText.rowThreadText(entry, home)),
            ...(report?.findings ?? [])
              .filter(finding => finding.status === 'warn' || finding.status === 'fail')
              .map(finding => StartThreadText.checkThreadText(finding, home)),
          ]
          if (problems.length === 0)
            return yield* new HealthStartError({
              reason: 'No outstanding Health problems were found.',
              hint: 'Re-check the list and run doctor to refresh the report.',
            })

          return {
            target: HealthTarget.all,
            title: 'Health: fix all reported problems',
            text: [
              'Please investigate and fix these Health problems together. Check unconfirmed failures before changing anything.',
              ...(report === undefined ? ['Doctor is unavailable. Only background failures are included.'] : []),
              ...(entries.length === 1_000 ? ['The list reached its limit. Check for additional failures after resolving these.'] : []),
              ...problems.map((problem, index) => `${index + 1}. ${problem}`),
            ].join('\n\n'),
          }
        })

      /** One start, in the gate: the live thread already linked, or a new one made, linked, and its message returned unsent. */
      const startThread = (input: { readonly key?: string | undefined; readonly check?: string | undefined; readonly all?: boolean | undefined }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const home = yield* Config.option(Config.String('HOME')).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          )
          if (!(yield* isLoaded(kernel, 'threads.create')))
            return yield* new HealthStartError({
              reason: 'no thread can be started: the threads plugin is off',
              hint: 'Turn it on with `notre plugins enable threads`, then start again.',
            })
          if ([input.all === true, input.key !== undefined, input.check !== undefined].filter(Boolean).length !== 1)
            return yield* new HealthStartError({
              reason: 'Choose one Health thread target.',
              hint: 'Use --all, a row key from `notre health list`, or a check from `notre doctor`.',
            })
          const subject =
            input.key !== undefined
              ? yield* rowSubject(input.key, home)
              : input.check !== undefined
                ? yield* checkSubject(kernel, input.check, home)
                : yield* allSubject(kernel, home)
          const [existing] = yield* linkOf(subject.target).pipe(Effect.mapError(toStoreError))
          if (existing !== undefined) {
            // Only a missing or archived thread lets a new one be made; a thread that cannot be read stops the start here.
            const live = yield* threadStatus(kernel, existing.threadId)
            if (live !== undefined) return { threadId: live.id, title: live.title, text: subject.text, existed: true }
          }
          const created = yield* kernel.invokeEncoded('threads.create', { title: subject.title }).pipe(
            Effect.flatMap(decodeCreated),
            Effect.mapError(
              error => new HealthStartError({ reason: `no thread was started: ${reasonOf(error)}`, hint: 'Nothing was changed. Fix that, then start again.' }),
            ),
          )
          const archiveCreated = Effect.option(kernel.invokeEncoded('threads.archive', { thread: created.id }))
          const at = yield* Clock.currentTimeMillis
          yield* saveLink(subject.target, created.id, at).pipe(
            Effect.onInterrupt(() => archiveCreated),
            Effect.catch(error =>
              Effect.flatMap(archiveCreated, archived =>
                Effect.fail(
                  new HealthStartError({
                    reason: `the thread made for it, ${created.id}, could not be linked (${reasonOf(error)}); ${Option.isSome(archived) ? 'it is archived' : 'it is still there, linked to nothing'}`,
                    hint: Option.isSome(archived)
                      ? 'Fix the health store, then start again.'
                      : `Archive it with \`notre threads archive ${created.id}\`, then start again.`,
                  }),
                ),
              ),
            ),
          )

          return { threadId: created.id, title: created.title, text: subject.text, existed: false }
        })

      const notify = (entry: HealthEntry, windowed: boolean) =>
        Effect.gen(function* () {
          // A windowed check reports a measured condition: its title is the problem and its detail is the measurement.
          const title = windowed ? `${entry.source}: ${entry.problem}` : `${entry.source} keeps failing (${entry.count}×)`
          const detail = windowed && entry.lastError !== null ? `${entry.lastError}\n\n` : ''
          // One neutral event: a center stores it if one is loaded, and nothing happens when it is not.
          const receipt = yield* publishHealthFinding({
            participant: participant.id,
            key: entry.key,
            count: entry.count,
            windowed,
            title,
            body: `${windowed ? '' : `${entry.problem}\n\n`}${detail}${entry.hint}\n\nSee every background failure with \`notre health list\`.`,
          })

          return receipt._tag === 'Accepted'
        }).pipe(
          // The notification is best effort: the entry stays in health.list either way.
          Effect.catchCause(cause =>
            Effect.as(Effect.logWarning(`health: the inbox notification for ${entry.key} failed; health.list still shows it`, cause), false),
          ),
        )

      const report = (input: HealthReportInput) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          const key = keyOf(input)
          const recovered = input.status === 'recovered'
          const [existing] = yield* findOne(key)
          if (existing === undefined && recovered) {
            return {
              entry: {
                key,
                source: input.source,
                problem: input.problem,
                hint: input.hint,
                state: 'recovered' as const,
                count: 0,
                firstAt: at,
                lastAt: at,
                lastError: null,
                notifiedAt: null,
              },
              notified: false,
            }
          }
          const streak = existing !== undefined && existing.state === 'failing'
          const next = {
            key,
            source: input.source,
            problem: input.problem,
            hint: input.hint,
            state: recovered ? 'recovered' : 'failing',
            count: recovered ? (existing?.count ?? 0) : streak ? (existing?.count ?? 0) + 1 : 1,
            firstAt: streak || recovered ? (existing?.firstAt ?? at) : at,
            lastAt: at,
            lastError: recovered ? (existing?.lastError ?? null) : input.error === undefined ? null : HealthText.error(input.error),
            notifiedAt: streak || recovered ? (existing?.notifiedAt ?? null) : null,
            expectedEveryMillis: input.expectedEveryMillis ?? null,
          }
          yield* sql`INSERT INTO health_entries (key, source, problem, hint, state, count, first_at, last_at, last_error, notified_at, expected_every_ms)
            VALUES (${next.key}, ${next.source}, ${next.problem}, ${next.hint}, ${next.state}, ${next.count}, ${next.firstAt}, ${next.lastAt},
              ${next.lastError}, ${next.notifiedAt}, ${next.expectedEveryMillis})
            ON CONFLICT (key) DO UPDATE SET source = excluded.source, problem = excluded.problem, hint = excluded.hint, state = excluded.state,
              count = excluded.count, first_at = excluded.first_at, last_at = excluded.last_at, last_error = excluded.last_error,
              notified_at = excluded.notified_at, expected_every_ms = excluded.expected_every_ms`
          yield* sql`DELETE FROM health_entries WHERE key NOT IN (SELECT key FROM health_entries ORDER BY last_at DESC LIMIT ${maxEntries})`
          const entry = yield* toEntry(next, at)
          const every = input.notifyEveryMillis
          const due =
            every === undefined ? entry.count >= notifyAfter && entry.notifiedAt === null : entry.notifiedAt === null || at - entry.notifiedAt >= every
          if (recovered || notifyAfter === 0 || !due) return { entry, notified: false }
          const notified = yield* notify(entry, every !== undefined)
          if (!notified) return { entry, notified }
          yield* sql`UPDATE health_entries SET notified_at = ${at} WHERE key = ${key}`

          return { entry: { ...entry, notifiedAt: at }, notified }
        }).pipe(Effect.mapError(error => (error._tag === 'HealthStoreError' ? error : toStoreError(error))))

      const list = SqlSchema.findAll({
        Request: Schema.Struct({ source: Schema.NullOr(Schema.String), includeRecovered: Schema.Boolean, limit: Schema.Int }),
        Result: Row,
        execute: query =>
          sql`SELECT ${columns} FROM health_entries
            WHERE (${query.source} IS NULL OR source = ${query.source}) AND (${query.includeRecovered ? 1 : 0} = 1 OR state = 'failing')
            ORDER BY last_at DESC, key LIMIT ${query.limit}`,
      })

      // Drafts contain report text and link targets contain failure keys. Ask the actual read as the
      // caller before looking up either, including on installations with their own health.list guard.
      const mayReadHealth = () =>
        Effect.flatMap(Kernel, kernel => kernel.invoke(healthList, { limit: 1 })).pipe(
          Effect.match({
            onSuccess: () => Verdict.allow,
            onFailure: () => Verdict.deny('Cannot read Health. Check access to health.list and retry.'),
          }),
        )

      return [
        contribute(pageStalls).admit({ name: 'read-health', guard: mayReadHealth }),
        contribute(pageStall).impl({
          name: 'store',
          run: input =>
            sql
              .withTransaction(
                Effect.gen(function* () {
                  const text = yield* Schema.encodeEffect(storedFreeze)(input)
                  // Browser retries and a late long-frame attribution refer to the same incident.
                  yield* sql`INSERT INTO health_page_stalls (id,at,report,frame_ms) VALUES (${input.id},${input.at},${text},${input.frame?.ms ?? 0})
 ON CONFLICT(id) DO UPDATE SET report=excluded.report, frame_ms=excluded.frame_ms
 WHERE excluded.at=health_page_stalls.at AND excluded.frame_ms>health_page_stalls.frame_ms`
                  yield* sql`DELETE FROM health_page_stalls WHERE id NOT IN (SELECT id FROM health_page_stalls ORDER BY at DESC,id DESC LIMIT 50)`

                  return {}
                }),
              )
              .pipe(Effect.mapError(toStoreError)),
        }),
        contribute(pageStalls).impl({
          name: 'store',
          run: () =>
            Effect.gen(function* () {
              const rows = yield* sql<{ report: string }>`SELECT report FROM health_page_stalls ORDER BY at DESC,id DESC LIMIT 50`

              return { reports: yield* Effect.forEach(rows, row => Schema.decodeEffect(storedFreeze)(row.report)) }
            }).pipe(Effect.mapError(toStoreError)),
        }),
        contribute(healthStartThread).admit({ name: 'read-health', guard: mayReadHealth }),
        contribute(healthThreads).admit({ name: 'read-health', guard: mayReadHealth }),
        contribute(healthReport).impl({ name: 'store', run: report }),
        contribute(healthList).impl({
          name: 'store',
          run: input =>
            list({ source: input.source ?? null, includeRecovered: input.includeRecovered ?? false, limit: input.limit ?? 100 }).pipe(
              Effect.mapError(toStoreError),
              Effect.flatMap(rows => Effect.flatMap(Clock.currentTimeMillis, now => Effect.forEach(rows, row => toEntry(row, now)))),
              Effect.map(entries => ({ entries })),
            ),
        }),
        contribute(healthDismiss).impl({
          name: 'store',
          run: input =>
            sql`DELETE FROM health_entries WHERE key = ${input.key} RETURNING key`.pipe(
              Effect.map(rows => ({ removed: rows.length > 0 })),
              Effect.mapError(toStoreError),
            ),
        }),
        contribute(healthStartThread).impl({ name: 'store', run: input => startGate.withPermits(1)(startThread(input)) }),
        contribute(healthThreads).impl({
          name: 'store',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              if (!(yield* isLoaded(kernel, 'threads.create'))) return { available: false, links: [] }
              const rows = yield* allLinks().pipe(Effect.mapError(toStoreError))
              const live = yield* Effect.forEach(rows, row =>
                Effect.map(liveThread(kernel, row.threadId), thread =>
                  thread === undefined ? [] : [{ target: row.target, threadId: thread.id, title: thread.title }],
                ),
              )

              return { available: true, links: live.flat() }
            }),
        }),
        ...healthActivity,
        contributeUi({ plugin: 'health', entries: [healthSettingsSection] }),
      ]
    }),
  })
}
