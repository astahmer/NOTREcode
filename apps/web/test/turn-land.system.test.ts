import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * VISION 5.18 on the real dev app: a turn that finished with revisions to land ends with dshfiles' turn-end offer, and
 * its Land asks the header Land's question and runs the same write; once landed, Own workspace reads "on main" too.
 * Screenshots under `apps/web/artifacts/turn-land/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** A real JJ repository with `main` on its base and an empty working copy above it. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-turn-land-' })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server: server ?? '', token: token ?? '', operation, input })
  })

const CreatedWorkspace = Schema.Struct({ path: Schema.String })

const offer = '[data-part="turn-footer"] [data-turn-land="offer"]'

describe('web: Land from the end of the turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the newest finished turn offers Land, which asks the header question and lands',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }, { text: ['Done: the app is ready.'] }]), {
            devArgs: ['--project', project],
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'turn-land'), { recursive: true })
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Make the app ready')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')
          const thread = (yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))) ?? ''
          assert.notStrictEqual(thread, '')

          // The thread's own workspace, with one described revision and edits in the working copy: two to land.
          const call = yield* door(page)
          const created = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CreatedWorkspace))(yield* call('workspaces.create', { thread, project }))
          yield* fs.writeFileString(path.join(created.path, 'app.ts'), 'export const ready = true\n')
          yield* jj({ args: ['describe', '-m', 'feat: the app is ready'], cwd: created.path })
          yield* jj({ args: ['new'], cwd: created.path })
          yield* fs.writeFileString(path.join(created.path, 'notes.md'), '# Notes\n')

          yield* fill(page, '#message-draft', 'Ship it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Done: the app is ready.')
          yield* seeText(page, `${offer} [data-turn-land-summary]`, '2 revisions to land into main')
          // Only the newest turn offers it.
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-turn-land="offer"]').count()), 1)
          // Beside the conversation the column's Changes card has Land (one home per fact), so the header draws none.
          yield* seeAttached(page, '[data-part="context-column"] [data-context-card="workspace.changes"] [data-context-action="land"]')
          assert.strictEqual(yield* Effect.promise(() => page.locator('header [data-land]').count()), 0, 'the header leaves Land to the Changes card')
          yield* paths.shoot(page, 'turn-land/desktop-01-offer.png')
          yield* Effect.promise(() => page.locator(`${offer} [data-turn-land-summary]`).click())
          yield* seeText(page, `${offer} ul`, 'feat: the app is ready')
          yield* paths.shoot(page, 'turn-land/desktop-02-revisions.png')

          const small = yield* open(phone)
          // A phone shows one panel: the Threads list's row (bottom bar) opens the thread in it.
          yield* Effect.promise(() => small.locator('#phone-nav-threads').click())
          yield* Effect.promise(() => small.locator(`#threads li[data-thread="${thread}"] button`).first().click())
          yield* seeText(small, `${offer} [data-turn-land-summary]`, '2 revisions to land into main')
          const box = yield* Effect.promise(() => small.locator(`${offer} [data-turn-land-button]`).boundingBox())
          assert.isAtLeast(Math.round(box?.height ?? 0), 44, 'Land is a 44 px target on a phone')
          const toggle = yield* Effect.promise(() => small.locator(`${offer} [data-turn-land-summary]`).boundingBox())
          assert.isAtLeast(Math.round(toggle?.height ?? 0), 44, 'the list toggle is a 44 px target on a phone')
          yield* paths.shoot(small, 'turn-land/phone-01-offer.png')
          yield* Effect.promise(() => small.close())

          // The header's question, then the same write; the Changes card follows the turn's Land.
          yield* Effect.promise(() => page.locator(`${offer} [data-turn-land-button]`).click())
          yield* seeText(page, '#page-dialog', 'Rebases onto main, then moves it. Nothing is pushed.')
          yield* paths.shoot(page, 'turn-land/desktop-03-confirm.png')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* seeText(page, '[data-turn-land="landed"]', 'Landed 2 revisions into main')
          yield* waitStep({
            page,
            step: 'the Changes card has nothing left to land',
            locator: page.locator('[data-context-card="workspace.changes"] [data-context-action="land"]'),
            state: 'detached',
          })
          yield* paths.shoot(page, 'turn-land/desktop-04-landed.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process on a scratch jj repository, Chromium, two viewports and two scripted turns.
      180_000,
    )
  })
})
