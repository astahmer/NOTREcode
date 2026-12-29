import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { openSession, openSettings, platform, pressKey, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Settings › Backup, Database size, on the running app: before any measurement it says what makes one, and after the
 * measurements a gate backup leaves (`backups/database-sizes.jsonl`, written here as that child writes it) it shows the
 * tables largest first, with their indexes one press away. Opening the page adds no measurement.
 *
 * `NOTRECODE_SCREENSHOTS=1` refreshes the pictures `plugins/backup/features.json` names.
 */

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

const mib = 1024 ** 2
const day = 86_400_000

/** One line of the file: twelve tables, the first with two indexes; `grown` is how much more `run_events` holds. */
const line = (at: number, grown: number): string =>
  `${JSON.stringify({
    at,
    fileBytes: 800 * mib + grown,
    freeBytes: 200 * mib,
    entries: [
      { name: 'run_events', table: 'run_events', rows: 1_250_000, bytes: 300 * mib + grown },
      { name: 'run_events_by_run', table: 'run_events', rows: null, bytes: 60 * mib },
      { name: 'run_events_by_kind', table: 'run_events', rows: null, bytes: 20 * mib },
      ...Array.from({ length: 11 }, (_, index) => ({ name: `sample_table_${index}`, table: `sample_table_${index}`, rows: index, bytes: (20 - index) * mib })),
    ],
  })}\n`

const section = '[data-database-sizes]'

describe('the database sizes in Settings › Backup on the running app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'says what measures the database, then shows its tables largest first with their indexes, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const { home, open, pageErrors, paths } = yield* openSession('[]', { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const folder = path.join(home, 'backups')
          const file = path.join(folder, 'database-sizes.jsonl')
          const now = yield* Clock.currentTimeMillis
          const written = line(now - 11 * day, 0) + line(now - day, 100 * mib)
          for (const viewport of variants) {
            yield* fs.remove(file, { force: true })
            const empty = yield* open(viewport)
            yield* openSettings(empty, viewport)
            yield* settingsTab(empty, 'Backup')
            yield* seeText(empty, section, 'the next automatic backup does it')
            yield* seeAttached(empty, `${section} [data-copy-command="notre backup recent --max-age-hours 1"]`)
            yield* paths.shoot(empty, `database-sizes-empty-${viewport.name}.png`)
            yield* Effect.promise(() => empty.close())

            yield* fs.makeDirectory(folder, { recursive: true })
            yield* fs.writeFileString(file, written)
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Backup')
            yield* seeText(page, section, '900.0 MiB')
            yield* seeText(page, section, '200.0 MiB (22%)')
            const first = page.locator(`${section} [data-table]`).first()
            assert.strictEqual(yield* Effect.promise(() => first.getAttribute('data-table')), 'run_events')
            yield* seeText(page, '[data-table="run_events"]', '+10.0 MiB')

            // The keyboard opens a row's indexes: its summary is the control.
            yield* Effect.promise(() => first.locator('summary').focus())
            yield* pressKey(page, 'Enter')
            yield* Effect.promise(() => first.getByText('run_events_by_kind').waitFor({ state: 'visible', timeout: 5_000 }))
            const box = yield* Effect.promise(() => first.locator('summary').boundingBox())
            if (viewport.touch === true) assert.isAtLeast(box?.height ?? 0, 44, 'a row is a touch target on a phone')
            yield* Effect.promise(() => first.evaluate(element => element.scrollIntoView({ block: 'center' })))
            yield* paths.shoot(page, `database-sizes-${viewport.name}.png`)

            yield* Effect.promise(() => page.locator(`${section} [data-action="all-tables"]`).click())
            yield* seeAttached(page, '[data-table="sample_table_10"]')
            const wide = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
            assert.strictEqual(wide, 0, 'the page never scrolls sideways')
            yield* Effect.promise(() => page.close())
          }
          assert.strictEqual(yield* fs.readFileString(file), written, 'opening the page measured nothing')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium once, then four page loads.
      180_000,
    )
  })
})
