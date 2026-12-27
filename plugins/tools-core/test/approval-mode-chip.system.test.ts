import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, seeVisible, shootInto } from '@notrecode/web-plugin/testing'

/**
 * The composer's approval mode chip in Chromium: a desktop changes the mode from the message row, by keyboard too, and
 * full access waits for the confirmation; at 390 px the row keeps its room and ⋯ names the mode and opens the panel.
 *
 * Screenshots under `plugins/tools-core/artifacts/approval-mode/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Created = Schema.Struct({ id: Schema.String })
const Mode = Schema.Struct({ mode: Schema.String, source: Schema.String })

describe('web: the composer’s approval mode chip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'changes the thread’s mode from the message row at 1280, and from ⋯ at 390',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts', 'approval-mode') })
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'approval-mode-chip-' })
          const session = yield* openSession(JSON.stringify([]), { devArgs: ['--project', project], env: { NOTRECODE_WEB_OWNER: '1' } })
          const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* session.invoke('threads.create', { title: 'Port the settings page' }))
          const mode = session.invoke('approvals.getMode', { thread: id }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Mode)))
          const at = `/?view=thread&thread=${encodeURIComponent(id)}`
          const page = yield* session.openAt({ name: 'desktop', width: 1280, height: 800 }, at)
          const names = (label: string) =>
            Effect.promise(() => page.locator(`[data-approval-mode-chip="${label}"]`).waitFor({ state: 'visible', timeout: 15_000 }))

          yield* names('Ask')
          yield* shoot(page, 'chip-desktop.png')
          // By keyboard: the menu opens on the mode in effect, the next row is Auto-edit.
          yield* Effect.promise(() => page.locator('[data-approval-mode-chip]').focus())
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeVisible(page, '[data-approval-mode-option="auto-edit"]', 10_000)
          yield* shoot(page, 'chip-menu-desktop.png')
          yield* Effect.promise(() => page.locator('[data-approval-mode-option="auto-edit"]').click())
          yield* names('Auto-edit')
          assert.deepStrictEqual(yield* mode, { mode: 'auto-edit', source: 'thread' })

          yield* Effect.promise(() => page.locator('[data-approval-mode-chip]').click())
          yield* Effect.promise(() => page.locator('[data-approval-mode-option="full-access"]').click())
          const confirm = page.getByRole('button', { name: 'Turn on full access', exact: true })
          yield* Effect.promise(() => confirm.waitFor({ state: 'visible', timeout: 10_000 }))
          assert.strictEqual((yield* mode).mode, 'auto-edit', 'nothing is written before the person confirms')
          yield* shoot(page, 'chip-confirm-desktop.png')
          yield* Effect.promise(() => confirm.click())
          yield* names('Full access')
          assert.deepStrictEqual(yield* mode, { mode: 'full-access', source: 'thread' })
          yield* shoot(page, 'chip-full-access-desktop.png')

          // Written elsewhere (the CLI, another page): the chip follows without a reload.
          yield* session.invoke('approvals.setMode', { level: 'thread', id, mode: null })
          yield* names('Ask')

          const phone = yield* session.openAt({ name: 'phone', width: 390, height: 844, touch: true }, at)
          yield* Effect.promise(() => phone.locator('[data-approval-mode-chip]').waitFor({ state: 'attached', timeout: 30_000 }))
          assert.isFalse(yield* Effect.promise(() => phone.locator('[data-approval-mode-chip]').isVisible()), 'the phone row keeps its room')
          yield* Effect.promise(() => phone.locator('#composer-more').click())
          const entry = phone.locator('[data-more-entry="page:approval-mode"]')
          yield* Effect.promise(() => entry.waitFor({ state: 'visible', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => entry.innerText()), 'Approval mode: Ask')
          yield* shoot(phone, 'chip-phone.png')
          yield* Effect.promise(() => entry.click())
          yield* seeVisible(phone, '[data-approval-mode-choices]', 30_000)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process and one Chromium, opened at two widths.
      90_000,
    )
  })
})
