import { assert, describe, it } from '@effect/vitest'
import { fill, openPanel, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { inBrowser, liveTimeout } from '@notrecode/web-testing/live'
import { Effect, Schema } from 'effect'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * An agent asks for a change to what agents may do, on the real app: its turn waits on the card that shows what holds now
 * beside what would hold, a person's yes makes that change, and Rights and changes takes it back. Nothing is changed
 * before the yes. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/rights-{desktop,phone}-0*-*.png`.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([
  { match: 'by default', toolCalls: [{ name: 'agentPresets_set', params: { preset: 'reviewer' } }] },
  { match: 'by default', text: ['Reviewer is the default now.'] },
])

const Preset = Schema.Struct({ value: Schema.NullOr(Schema.String) })

describe('web: an agent asks for a change to agents’ rights', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: the card shows the change, a yes makes it, and Take back undoes it',
      viewport =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openLiveSession(script)
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['agentPresets.set'] }] })
          const preset = invoke('config.resolve', { key: 'agent-presets.preset' }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Preset)),
            Effect.map(({ value }) => value),
          )
          const before = yield* preset
          const page = yield* open(viewport)

          yield* fill(page, '#message-draft', 'Review everything by default')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeVisible(page, '#approval-change', 30_000)
          yield* seeText(page, '#approval-title', 'Make "Reviewer" the default preset')
          yield* seeText(page, '#approval-change-notes', 'from the next turn on')
          assert.strictEqual(yield* preset, before, 'nothing changes before the yes')
          // The answers are on screen with the whole change above them, whatever the preset's role prompt holds. Only a browser lays them out.
          if (inBrowser)
            yield* Effect.promise(() =>
              page.waitForFunction(() => {
                const button = [...document.querySelectorAll('#approval button')].find(each => each.textContent === 'Allow this change')
                const box = button?.getBoundingClientRect()
                return box !== undefined && button?.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) === true
              }),
            )
          yield* paths.shoot(page, `rights-${viewport.name}-01-card.png`)

          yield* Effect.promise(() => page.getByRole('button', { name: 'Allow this change' }).first().click())
          yield* seeGone(page, '#approval')
          yield* seeText(page, '#messages', 'Reviewer is the default now.')
          assert.strictEqual(yield* preset, 'reviewer')

          yield* openPanel({ page, kind: 'rights' })
          yield* seeText(page, '[data-rights-change]', 'Make "Reviewer" the default preset')
          yield* paths.shoot(page, `rights-${viewport.name}-02-page.png`)
          yield* Effect.promise(() => page.locator('[data-rights-take-back]').click())
          yield* Effect.promise(() => page.locator('[role="alertdialog"], [role="dialog"]').getByRole('button', { name: 'Take back' }).click())
          yield* seeVisible(page, '[data-rights-taken-back]', 30_000)
          assert.strictEqual(yield* preset, before)
          yield* paths.shoot(page, `rights-${viewport.name}-03-taken-back.png`)
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )
  })
})
