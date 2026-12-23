import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { platform, seeAttached, seeGone, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A brand-new installation (setup not complete, no thread yet) opens the setup page by itself on its first visit, and
 * once someone leaves it — Skip setup here, Open NOTREcode at its end — no visit opens it again, in this browser or any
 * other: the choice is the installation's `web.setupOpens`, written under its home, not this browser's storage.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 720 }

const HomeConfig = Schema.fromJsonString(
  Schema.Struct({
    plugins: Schema.Struct({ builtin: Schema.Struct({ web: Schema.Struct({ config: Schema.Struct({ setupOpens: Schema.optionalKey(Schema.String) }) }) }) }),
  }),
)

/** `<NOTRECODE_HOME>/config.json`'s `web.setupOpens`, as the page left it. */
const setupOpensInHome = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const config = yield* Schema.decodeUnknownEffect(HomeConfig)(yield* fs.readFileString(path.join(home, 'config.json')))

    return config.plugins.builtin.web.config.setupOpens
  })

describe('the setup page on a brand-new installation', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens by itself on the first visit, and never again once it was left',
      () =>
        Effect.gen(function* () {
          const { home, open, openAt, pageErrors } = yield* openLiveSession('[]', {
            // No model is set up yet: the scripted model would complete the checklist this test needs left to do.
            env: { NOTRECODE_WEB_SETUP_OPENS: 'first-visit', NOTRECODE_SCRIPTED_MODEL: undefined },
          })
          // Not `open`: that waits for the shell's connection chip, which the setup page does not draw.
          const page = yield* openAt(desktop, '/')
          yield* seeAttached(page, '#setup-page')
          assert.isTrue(new URL(page.url()).searchParams.has('setup'), 'the address names the setup page, so a reload stays on it')

          // Skip setup: the app, and the installation remembers it was left.
          yield* Effect.promise(() => page.locator('#setup-leave').click())
          yield* seeAttached(page, '#onboarding-title')
          yield* seeGone(page, '#setup-page')
          assert.strictEqual(yield* setupOpensInHome(home), 'never', 'leaving the page writes web.setupOpens under the home')

          // Another browser, nothing in its storage: the shell, whose first-run card is drawn once the check said no.
          const fresh = yield* open(desktop)
          yield* seeAttached(fresh, '#onboarding-title')
          assert.isFalse(new URL(fresh.url()).searchParams.has('setup'), 'a later first visit stays on the app')
          yield* seeGone(fresh, '#setup-page')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
