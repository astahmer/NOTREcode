// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { DatabaseSizes } from '../src/backup-contracts.ts'
import { BackupMessage, BackupNoDeps, ReadSizes } from '../src/ui/backup.ts'

/**
 * Settings › Backup, Database size (`installation.databaseSizes`): what the last automatic backup measured, never a
 * measurement of its own. The page only ever sends that one query for it.
 */

const now = 1_800_000_000_000
const day = 86_400_000
const mib = 1024 ** 2

const table = (name: string, bytes: number, over: Partial<DatabaseSizes['tables'][number]> = {}): DatabaseSizes['tables'][number] => ({
  name,
  rows: 1_234_567,
  bytes,
  indexBytes: 0,
  bytesPerDay: 0,
  indexes: [],
  ...over,
})

const measured = (over: Partial<DatabaseSizes> = {}): DatabaseSizes => ({
  measuredAt: now - 3 * 3_600_000,
  since: now - 20 * day,
  fileBytes: 200 * mib,
  freeBytes: 50 * mib,
  tables: [
    table('run_events', 90 * mib, { indexBytes: 30 * mib, bytesPerDay: 2.5 * mib, indexes: [{ name: 'run_events_by_run', bytes: 30 * mib }] }),
    table('search_text', 20 * mib, { bytesPerDay: -mib }),
    table('drafts', 4_096, { rows: 1, bytesPerDay: 0 }),
  ],
  ...over,
})

const unmeasured: DatabaseSizes = {
  measuredAt: null,
  since: null,
  fileBytes: null,
  freeBytes: null,
  tables: [],
  next: 'Not measured yet: the next automatic backup does it. `notre backup recent --max-age-hours 1` takes one now, unless the newest is under an hour old.',
}

const read = (sizes: DatabaseSizes) => BackupMessage.ReadDatabaseSizes({ sizes, now })
const section = Locator.attr('data-database-sizes', '')
const row = (name: string) => Locator.attr('data-table', name)
const button = (name: string) => HtmlLocator.role('button', { name })

describe('the database sizes in Settings › Backup', () => {
  it.effect('scene: reads the last measurement on opening and says so while it waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.expectExact(ReadSizes.make({}))
        .expect(HtmlLocator.role('status', { name: 'Reading the last measurement' }))
        .toExist()
        .resolve(ReadSizes, read(measured()))
        .expect(HtmlLocator.role('status'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: shows the total and free size, when it was measured, and every table with its indexes, rows and growth', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, read(measured()))
        .expect(section)
        .toHaveText(/200\.0 MiB/u)
        .expect(section)
        .toHaveText(/50\.0 MiB \(25%\)/u)
        .expect(section)
        .toHaveText(/3h ago/u)
        .expect(row('run_events'))
        .toHaveText(/120\.0 MiB/u)
        .expect(row('run_events'))
        .toHaveText(/30\.0 MiB in indexes/u)
        .expect(row('run_events'))
        .toHaveText(/\+2\.5 MiB a day/u)
        .expect(row('run_events'))
        .toHaveText(/1,234,567 rows/u)
        .expect(row('run_events'))
        .toHaveText(/run_events_by_run/u)
        .expect(row('search_text'))
        .toHaveText(/−1\.0 MiB a day/u)
        .expect(row('drafts'))
        .toHaveText(/1 row/u)
        .expect(row('drafts'))
        .toHaveText(/no growth/u)
    }),
  )

  it.effect('scene: nothing measured yet says what measures it, with the command to copy and no button that measures', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, read(unmeasured))
        .expect(section)
        .toHaveText(/the next automatic backup does it/u)
        .expect(Locator.attr('data-copy-command', 'notre backup recent --max-age-hours 1'))
        .toExist()
        .expect(row('run_events'))
        .toBeAbsent()
        .expectNone()
    }),
  )

  it.effect('scene: one measurement shows the sizes and says when growth comes', () =>
    Effect.gen(function* () {
      const next = 'Growth per day shows once a second backup, at least half a day later, was measured.'
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, read(measured({ since: null, tables: [table('run_events', mib, { bytesPerDay: null })], next })))
        .expect(section)
        .toHaveText(/Growth per day shows once a second backup/u)
        .expect(row('run_events'))
        .toHaveText(/growth unknown/u)
    }),
  )

  it.effect('scene: a long list shows the ten largest until asked for all', () =>
    Effect.gen(function* () {
      const tables = Array.from({ length: 14 }, (_, index) => table(`table_${index}`, (20 - index) * mib))
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, read(measured({ tables })))
        .expect(row('table_9'))
        .toExist()
        .expect(row('table_10'))
        .toBeAbsent()
        .click(button('Show all 14 tables'))
        .expect(row('table_13'))
        .toExist()
        .click(button('Show the 10 largest'))
        .expect(row('table_10'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed read says why and reads again on Retry, and leaves the backup form alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, BackupMessage.FailedDatabaseSizes({ message: 'the file could not be read' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/The file could not be read\./u)
        .expect(button('Back up now'))
        .toBeDisabled(false)
        .click(button('Retry'))
        .expectExact(ReadSizes.make({}))
        .resolve(ReadSizes, read(measured()))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(row('run_events'))
        .toExist()
    }),
  )
})
