import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { fill, notreCli, openSession, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A thread whose remembered route was lost (owner 2026-12-16, Q-B) is refused and named in the inbox. Its row opens that
 * thread on its model picker (`page.thread.open` with `picker`), where the person sets a new route.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) })

describe('web: a thread that lost its model', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'its inbox row opens the thread on its model picker',
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }]))
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Draft the release notes')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'First answer.')
          const lost = Schema.decodeUnknownSync(Schema.fromJsonString(Threads))(yield* notreCli(home, ['threads', 'list', '--json'])).threads[0]?.id ?? ''
          assert.notStrictEqual(lost, '', 'the thread whose route is lost')

          // A second thread on screen, so the row has to switch threads before the picker opens.
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* fill(page, '#message-draft', 'Check the login page')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Second answer.')

          const route = JSON.stringify({ model: 'scripted/default', account: 'gone', effort: null })
          yield* notreCli(home, ['config', 'set', 'agent-loop.modelRoute', route, '--thread', lost])
          // The turn is refused (exit 1) and the notice is what this test reads.
          yield* Effect.exit(notreCli(home, ['ops', 'run', 'agent.run', JSON.stringify({ threadId: lost, wait: true })]))

          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          // A refused turn is a failure the person decides on, so it waits under Needs action.
          yield* Effect.promise(() => page.locator('[data-inbox-popover] [data-inbox-filter="needs-action"]').click())
          const row = page.locator('[data-inbox-popover] [data-inbox-row]', { hasText: 'lost its model' })
          yield* Effect.promise(() => row.first().waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => row.first().click())
          yield* seeText(page, '#messages', 'Draft the release notes')
          yield* seeAttached(page, '#model-picker')
          yield* seeVisible(page, '#model-picker')
          yield* paths.shoot(page, 'chrome/route-lost-picker-desktop.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, two scripted turns and three CLI calls.
      150_000,
    )
  })
})
