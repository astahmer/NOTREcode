import { assert, it } from '@effect/vitest'
import { platform, servedSession } from '@notrecode/web-testing'
import { Effect, Schedule, Schema } from 'effect'

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      reports: Schema.Array(Schema.Struct({ frame: Schema.NullOr(Schema.Struct({ script: Schema.String, fn: Schema.String })) })),
    }),
  ),
)

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'a blocked page reports its script to the server without opening the notice',
    () =>
      Effect.gen(function* () {
        const { call, loginLink, open } = yield* servedSession({ mintedOwner: true })
        const page = yield* open({ name: 'desktop', width: 1280, height: 800 }, 'freeze')
        const link = yield* loginLink('owner')
        const read = call('owner', 'health.pageStalls', {}).pipe(Effect.flatMap(decode))
        yield* Effect.promise(async () => {
          const started = page.waitForEvent('worker', worker => worker.url().includes('page-stall-worker'))
          await page.goto(link)
          const worker = await started
          await worker.evaluate(() => new Promise<void>(resolve => globalThis.addEventListener('message', () => resolve(), { once: true })))
          // One deliberate long frame. Keep the fixture in its own asset so Chromium attributes it.
          await page.route('**/assets/block-fixture.js', route =>
            route.fulfill({
              contentType: 'application/javascript',
              body: 'function blockFixture(){const until=performance.now()+6500;while(performance.now()<until){}} requestAnimationFrame(blockFixture)',
            }),
          )
          await page.addScriptTag({ url: '/assets/block-fixture.js' })
        })
        yield* read.pipe(
          Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: answer => answer.reports.some(report => report.frame?.fn === 'blockFixture') }),
          Effect.timeout('30 seconds'),
        )
        yield* Effect.promise(() => page.reload())
        const { reports } = yield* read
        assert.deepStrictEqual(reports, [{ frame: { script: 'block-fixture.js', fn: 'blockFixture' } }])
      }).pipe(Effect.scoped),
    300000,
  ) // Builds the bundled server and browser, then deliberately blocks one frame.
})
