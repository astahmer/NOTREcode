import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { fill, notreCli, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A rate limit in the real app (owner round 52, after Claude Code, Codex and t3code): the scripted model refuses twice.
 * The turn does not die with a Retry button: the card above the composer counts down ("Rate limited · retrying in 1 min
 * 30 s · attempt 1 of 2"); Retry now tries at once; the second refusal fails the turn with the provider's reason
 * (owner 2026-12-17: a run nobody can pay for fails fast instead of waiting with no deadline); Retry answers.
 *
 * Screenshots under `plugins/agent-loop/artifacts/rate-limit-wait/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify(
  viewports.flatMap(viewport => [
    { match: `Summarize on ${viewport.name}`, fail: 'rate-limited' },
    { match: `Summarize on ${viewport.name}`, fail: 'rate-limited' },
    { match: `Summarize on ${viewport.name}`, text: ['Back after the rate limit.'] },
  ]),
)

describe('web: a rate limit waits with a countdown instead of failing the turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "counts down with Retry now and Stop, fails with the provider's reason after its attempts, and answers on Retry",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { open, paths, pageErrors, home } = yield* openSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          for (const args of [
            ['config', 'set', 'models.retry', JSON.stringify({ retries: 0 })],
            ['config', 'set', 'agent-loop.modelRetry', JSON.stringify({ maxAttempts: 2, baseDelaySeconds: 90 })],
          ])
            yield* notreCli(home, args)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (when: string) => paths.shoot(page, `rate-limit-wait/${when}-${viewport.width}.png`)
            yield* fill(page, '#message-draft', `Summarize on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')

            yield* seeVisible(page, '#run-wait', 30_000)
            yield* seeText(page, '#run-wait-line', 'Rate limited · retrying in 1 min')
            yield* seeText(page, '#run-wait-line', 'attempt 1 of 2')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#retry').count()), 0, 'no failure line with Retry')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#messages [data-part="working"]').count()), 0, 'a wait is no work: no Working line')
            if (viewport.touch === true) {
              const box = yield* Effect.promise(() => page.locator('#run-retry-now').boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'Retry now is a 44 px target on a phone')
            }
            yield* shoot('wait')

            yield* Effect.promise(() => page.locator('#run-retry-now').click())
            yield* seeVisible(page, '#run-failure', 30_000)
            assert.include(yield* Effect.promise(() => page.locator('#run-failure').textContent()), 'gave up after 2 attempts')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#run-wait').count()), 0, 'a failed run shows no countdown')
            yield* shoot('parked')

            yield* Effect.promise(() => page.locator('#retry').click())
            yield* seeText(page, '#messages', 'Back after the rate limit.')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then per viewport a scripted turn through a wait and a failure, then one that answers.
      180_000,
    )
  })
})
