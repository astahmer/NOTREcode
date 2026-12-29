// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { BackupResult, RestorePlan } from '../src/backup-contracts.ts'
import { AskConfirm, BackUp, BackupMessage, BackupNoDeps, PreviewRestore, ReadSizes, Restore } from '../src/ui/backup.ts'

/**
 * The Backup section (`plans/work/ui-parity.md` §4.12): back up the installation now (`installation.backup`), and restore an
 * archive only after `installation.restorePreview` showed what it would overwrite — then behind a confirmation, because
 * `installation.restore` replaces files and the database.
 */

const backedUp = (over: Partial<BackupResult> = {}): BackupResult => ({
  archive: '/p/home/backups/notrecode-20261126T201500Z.tar.gz',
  bytes: 48_213,
  sha256: 'a'.repeat(64),
  createdAt: 1_700_000_000_000,
  files: 12,
  database: { bytes: 1_048_576, migrations: 84 },
  artifacts: false,
  skipped: [],
  excluded: ['secret values: config keeps `secret:ALIAS` references and env var names only'],
  ...over,
})

const plan = (over: Partial<RestorePlan> = {}): RestorePlan => ({
  archive: '/p/home/backups/notrecode-20261126T201500Z.tar.gz',
  home: '/p/home',
  fresh: false,
  createdAt: 1_700_000_000_000,
  sourceHome: '/p/home',
  verified: true,
  database: { target: '/p/home/data/notrecode.sqlite', action: 'change', migrations: 84, atRestart: true },
  files: [
    { path: 'home/config.json', action: 'change' },
    { path: 'home/plugins/hello/plugin.ts', action: 'add' },
    { path: 'home/trust.json', action: 'unchanged' },
  ],
  skipped: [],
  excluded: [],
  applied: false,
  next: 'Restart the runtime; the staged database is swapped in at the next start.',
  ...over,
})

/** What the page reads as it opens: no backup measured the database yet. */
const unmeasured = BackupMessage.ReadDatabaseSizes({ sizes: { measuredAt: null, since: null, fileBytes: null, freeBytes: null, tables: [] }, now: 0 })

const button = (name: string) => HtmlLocator.role('button', { name })

describe('Backup on Effect UI', () => {
  it.effect('scene: before any backup it says where an archive goes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.expect(Locator.text('No backup written from here yet')).toExist()
    }),
  )

  it.effect('scene: a failed backup shows why as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.click(button('Back up now'))
        .expectExact(BackUp.make({}))
        .resolve(BackUp, BackupMessage.Failed({ message: 'BackupFailed: could not write the archive — check the free space of the target directory' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('BackupFailed: could not write the archive — check the free space of the target directory')
        .expect(Locator.text('No backup written from here yet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Back up now writes an archive and hands it to the restore field', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.click(button('Back up now'))
        .expectExact(BackUp.make({}))
        .resolve(BackUp, BackupMessage.BackedUp({ result: backedUp() }))
        .expect(Locator.attr('data-backup-result', ''))
        .toExist()
        .expect(Locator.text('12 file(s) · 47.1 KiB'))
        .toExist()
        .expect(Locator.text('/p/home/backups/notrecode-20261126T201500Z.tar.gz'))
        .toExist()
        .expect(HtmlLocator.label('Archive'))
        .toHaveValue('/p/home/backups/notrecode-20261126T201500Z.tar.gz')
    }),
  )

  it.effect('scene: Preview restore shows what it would change, and Restore asks first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.type(HtmlLocator.label('Archive'), '/p/home/backups/notrecode-20261126T201500Z.tar.gz')
        .click(button('Preview restore'))
        .expectExact(PreviewRestore.make({ archive: '/p/home/backups/notrecode-20261126T201500Z.tar.gz' }))
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan() }))
        .expect(Locator.attr('data-restore-plan', ''))
        .toExist()
        .expect(Locator.text('checksums verified'))
        .toExist()
        .expect(Locator.text('1 added, 1 changed, 1 unchanged'))
        .toExist()
        .expect(Locator.text('replaced at the next start'))
        .toExist()
        // The confirmation names the archive and the fact that files and the database are replaced.
        .click(button('Restore'))
        .expectExact(
          AskConfirm.make({
            title: 'Restore this archive?',
            body: '/p/home/backups/notrecode-20261126T201500Z.tar.gz: the files it lists are overwritten and its database replaces this one. Files it does not hold stay.',
            confirmLabel: 'Restore',
            danger: true,
          }),
        )
        .resolve(AskConfirm, BackupMessage.Confirmed())
        .expectExact(Restore.make({ archive: '/p/home/backups/notrecode-20261126T201500Z.tar.gz' }))
        .resolve(Restore, BackupMessage.Restored({ plan: plan({ applied: true }) }))
        .expect(Locator.text('Restart the runtime; the staged database is swapped in at the next start.'))
        .toExist()
    }),
  )

  it.effect('scene: Cancel runs nothing, and a later archive starts from no plan', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.type(HtmlLocator.label('Archive'), '/p/home/backups/a.tar.gz')
        .click(button('Preview restore'))
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan({ archive: '/p/home/backups/a.tar.gz' }) }))
        .click(button('Restore'))
        .resolve(AskConfirm, BackupMessage.Cancelled())
        .expectNone()
        // Typing another archive drops the plan it no longer describes.
        .type(HtmlLocator.label('Archive'), '/p/home/backups/b.tar.gz')
        .expect(Locator.attr('data-restore-plan', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Preview stays disabled until an archive is named', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.expect(button('Preview restore'))
        .toBeDisabled()
        .type(HtmlLocator.label('Archive'), '/p/home/backups/a.tar.gz')
        .expect(button('Preview restore'))
        .toBeDisabled(false)
    }),
  )

  it.effect('story: a refused restore keeps the plan it showed and says why', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.send(BackupMessage.Previewed({ plan: plan() }))
      s.send(BackupMessage.ClickedRestore({ archive: plan().archive }))
      s.resolve(AskConfirm, BackupMessage.Confirmed())
      s.resolve(Restore, BackupMessage.Failed({ message: 'ArchiveInvalid: not a readable notrecode backup — pass the .tar.gz installation.backup wrote' }))
      assert.strictEqual(s.model.plan?.verified, true)
      assert.strictEqual(s.model.error, 'ArchiveInvalid: not a readable notrecode backup — pass the .tar.gz installation.backup wrote')
      assert.isFalse(s.model.busy)
    }),
  )
})
