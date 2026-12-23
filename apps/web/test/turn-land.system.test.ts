import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * VISION 5.18 on the real dev app: a turn that finished with revisions to land ends with dshfiles' turn-end offer, and
 * its Land asks the header Land's question and queues the thread through `landing.enqueue`, which answers with the
 * queued entry. Screenshots under `apps/web/artifacts/turn-land/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** A real JJ repository with `main` on its base and an empty working copy above it. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-turn-land-' })
  // A thread workspace defaults to the sibling `<project>-threads`, outside this scoped directory.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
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
const QueuedEntry = Schema.Struct({ id: Schema.String, thread: Schema.String, status: Schema.String })

const offer = '[data-part="turn-footer"] [data-turn-land="offer"]'

describe('web: Land from the end of the turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the newest finished turn offers Land, which asks the header question and queues through landing.enqueue',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, paths, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }, { text: ['Done: the app is ready.'] }]), {
            devArgs: ['--project', project],
            // The landing queue is off by default: Land queues through it once it is enabled.
            env: { NOTRECODE_WEB_ENABLE: 'integration-queue' },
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

          // The header's question, then the same write: the page queues it and says so.
          yield* Effect.promise(() => page.locator(`${offer} [data-turn-land-button]`).click())
          yield* seeText(page, '#page-dialog', 'Queues it for main: rebased, checked, then landed.')
          yield* paths.shoot(page, 'turn-land/desktop-03-confirm.png')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          // The page says what the run did, in the plugin's words: the toast, since the offer asked through it.
          yield* seeText(page, '#toast', 'Queued')
          const queued = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(QueuedEntry)))(yield* call('integrations.list', { thread }))
          assert.strictEqual(queued.length, 1, 'the turn Land queued exactly one entry through landing.enqueue')
          assert.strictEqual(queued[0]?.thread, thread)
          yield* paths.shoot(page, 'turn-land/desktop-04-queued.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
