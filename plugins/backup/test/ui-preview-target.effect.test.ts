// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { RestorePlan } from '../src/backup-contracts.ts'
import { AskConfirm, BackupMessage, BackupNoDeps, PreviewRestore, ReadSizes, Restore } from '../src/ui/backup.ts'

/**
 * A restore preview belongs to the exact archive the reader asked for
 * (`plans/work/ui-parity.md` §4.12). Editing the field replaces that archive, so the
 * plan it showed — and any confirmation armed from it — must not survive, and a
 * late answer for the replaced archive must not paint over the new one. The
 * comparison uses the requested input, not the canonical path the server may
 * return differently.
 */

const plan = (over: Partial<RestorePlan> = {}): RestorePlan => ({
  archive: '/scratch/A',
  home: '/scratch/home',
  fresh: false,
  createdAt: 1_700_000_000_000,
  sourceHome: '/scratch/home',
  verified: true,
  database: { target: '/scratch/home/data/notrecode.sqlite', action: 'change', migrations: 84, atRestart: true },
  files: [{ path: 'home/config.json', action: 'change' }],
  skipped: [],
  excluded: [],
  applied: false,
  next: 'Restart the runtime; the staged database is swapped in at the next start.',
  ...over,
})

/** What the page reads as it opens: no backup measured the database yet. */
const unmeasured = BackupMessage.ReadDatabaseSizes({ sizes: { measuredAt: null, since: null, fileBytes: null, freeBytes: null, tables: [] }, now: 0 })

const button = (name: string) => HtmlLocator.role('button', { name })
const field = HtmlLocator.label('Archive')

describe('Backup restore preview targets one archive', () => {
  it.effect('scene: a late plan for the replaced archive never offers Restore', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.type(field, '/scratch/A')
        .click(button('Preview restore'))
        .expectExact(PreviewRestore.make({ archive: '/scratch/A' }))
        .type(field, '/scratch/B')
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan() }))
        .expect(Locator.attr('data-restore-plan', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-action', 'restore'))
        .toBeAbsent()
    }),
  )

  it.effect('story: a confirmation armed for the replaced archive emits no Restore', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.send(BackupMessage.TypedArchive({ value: '/scratch/A' }))
        .send(BackupMessage.ClickedPreview())
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan() }))
        .send(BackupMessage.ClickedRestore({ archive: '/scratch/A' }))
        .keepPending(AskConfirm)
        // The archive changes while the question is open: a yes to it restores nothing.
        .send(BackupMessage.TypedArchive({ value: '/scratch/B' }))
        .resolve(AskConfirm, BackupMessage.Confirmed())
        .expectNone()
      assert.isNull(s.model.pending)
    }),
  )

  it.effect('scene: the plan and confirmation name the approved archive, and Restore sends it once', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      // The server may answer with a canonical path: the plan still belongs to the input it was asked for.
      s.type(field, '/scratch/A')
        .click(button('Preview restore'))
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan({ archive: '/scratch/A/' }) }))
        .expect(Locator.attr('data-restore-archive', ''))
        .toHaveText('/scratch/A/')
        .click(button('Restore'))
        .expectExact(
          AskConfirm.make({
            title: 'Restore this archive?',
            body: '/scratch/A/: the files it lists are overwritten and its database replaces this one. Files it does not hold stay.',
            confirmLabel: 'Restore',
            danger: true,
          }),
        )
        .resolve(AskConfirm, BackupMessage.Confirmed())
        .expectExact(Restore.make({ archive: '/scratch/A/' }))
        .resolve(Restore, BackupMessage.Restored({ plan: plan({ archive: '/scratch/A/', applied: true }) }))
    }),
  )

  it.effect('scene: after the replaced plan is dropped, a preview of the new archive restores it once', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.type(field, '/scratch/A')
        .click(button('Preview restore'))
        .type(field, '/scratch/B')
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan() }))
        .expect(Locator.attr('data-restore-plan', ''))
        .toBeAbsent()
        .click(button('Preview restore'))
        .expectExact(PreviewRestore.make({ archive: '/scratch/B' }))
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan({ archive: '/scratch/B' }) }))
        .expect(Locator.attr('data-action', 'restore'))
        .toExist()
        .click(button('Restore'))
        .resolve(AskConfirm, BackupMessage.Confirmed())
        .expectExact(Restore.make({ archive: '/scratch/B' }))
        .resolve(Restore, BackupMessage.Restored({ plan: plan({ archive: '/scratch/B', applied: true }) }))
    }),
  )

  it.effect('story: typing another archive keeps the requested input comparable to the canonical one', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(BackupNoDeps, {})
      s.resolve(ReadSizes, unmeasured)
      s.send(BackupMessage.TypedArchive({ value: '/scratch/A' }))
        .send(BackupMessage.ClickedPreview())
        .resolve(PreviewRestore, BackupMessage.Previewed({ plan: plan({ archive: '/scratch/A/' }) }))
      assert.strictEqual(s.model.plan?.archive, '/scratch/A/')
      // The same file, written differently: the plan was asked for '/scratch/A', which the field no longer names.
      s.send(BackupMessage.TypedArchive({ value: '/scratch/A/' }))
      assert.isNull(s.model.plan)
    }),
  )
})
