import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, seeVisible, shootInto } from '@notrecode/web-plugin/testing'

/**
 * The auto-retry chip in Chromium: a switch on the meter line of a wide page, on by default, off once pressed and written
 * to the thread, so a reload finds it off. Screenshots under `plugins/agent-loop/artifacts/auto-retry/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

const Created = Schema.Struct({ id: Schema.String })
const toggle = '[data-part="meter-line"] [data-quota-toggle][role="switch"]'

describe('web: the auto-retry switch', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'turns off from the meter line at 1280',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts', 'auto-retry') })
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'auto-retry-switch-' })
          const session = yield* openSession(JSON.stringify([{ text: ['Answered.'] }]), { devArgs: ['--project', project], env: { NOTRECODE_WEB_OWNER: '1' } })
          // The setting is agent-runtimes', off by default: the chip reads it only while that plugin runs.
          for (const plugin of ['ai-accounts', 'agent-runtimes']) yield* session.invoke('plugins.enable', { id: plugin })
          const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* session.invoke('threads.create', { title: 'Port the settings page' }))
          const page = yield* session.openAt({ name: 'desktop', width: 1280, height: 800 }, `/?view=thread&thread=${encodeURIComponent(id)}`)

          yield* seeVisible(page, `${toggle}[aria-checked="true"]`, 30_000)
          // The switch alone says on: the chip around it keeps no tint of its own.
          const chipFill = yield* Effect.promise(() => page.locator(toggle).evaluate(el => getComputedStyle(el).backgroundColor))
          assert.strictEqual(chipFill, 'rgba(0, 0, 0, 0)', 'an on chip is not tinted')
          yield* shoot(page, 'switch-on.png')
          yield* Effect.promise(() => page.locator(toggle).click())
          yield* seeVisible(page, `${toggle}[aria-checked="false"]`, 10_000)
          yield* shoot(page, 'switch-off.png')
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, `${toggle}[aria-checked="false"]`, 30_000)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      60_000,
    )
  })
})
