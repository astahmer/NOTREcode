import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { desktop, notreCli, openSession, phone, platform, seeAttached, seeGone, stubCli } from '@notrecode/web-plugin/testing'

/**
 * The model picker offers the reasoning efforts the selected model takes, as its own CLI reports them, never a fixed
 * list: a model with nine levels shows nine, one with two shows two, one with none shows no effort row. The levels
 * come from the model cache a Codex run leaves in its profile, so no CLI runs here. Screenshots under
 * `plugins/models/artifacts/picker-efforts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

const cached = (slug: string, efforts: ReadonlyArray<string>) => ({
  slug,
  visibility: 'list',
  // Codex spells no thinking `none`.
  supported_reasoning_levels: efforts.map(effort => ({ effort: effort === 'off' ? 'none' : effort })),
})

const row = (model: string) => `#picker-list [data-value="choice:codex:${model}"]`

const efforts = (page: Page) =>
  Effect.promise(() => page.locator('#picker-efforts [data-effort]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-effort') ?? '')))

const openPicker = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#model-chip').click())
    yield* seeAttached(page, '#model-picker')
    yield* Effect.promise(() => page.locator(row('deep-model')).waitFor({ state: 'visible', timeout: 30_000 }))
  })

/** Every effort button is whole: inside the picker, its label not cut, at least `height` tall. */
const wholeButtons = (page: Page, height: number) =>
  Effect.gen(function* () {
    const buttons = yield* Effect.promise(() =>
      page.locator('#picker-efforts [data-effort]').evaluateAll(nodes =>
        nodes.map(node => {
          const box = node.getBoundingClientRect()
          const frame = document.querySelector('#model-picker')?.getBoundingClientRect()
          return {
            label: node.textContent,
            height: box.height,
            cut: node.scrollWidth > node.clientWidth,
            inside: frame !== undefined && box.left >= frame.left && box.right <= frame.right,
          }
        }),
      ),
    )
    for (const button of buttons) {
      assert.isFalse(button.cut, `${button.label} is not cut`)
      assert.isTrue(button.inside, `${button.label} is inside the picker`)
      assert.isAtLeast(button.height, height, `${button.label} is ${height} px tall`)
    }
  })

describe('web: the efforts the model picker offers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "lists the selected model's own levels on a desktop and a phone, and no effort row for a model that takes none; a pick above the next model's highest drops to it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, home, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* notreCli(home, ['config', 'set', 'ai-accounts.enabled', 'true'])
          yield* notreCli(home, ['config', 'set', 'agent-runtimes.enabled', 'true'])
          yield* notreCli(home, ['config', 'set', 'ai-accounts.cli', JSON.stringify({ codex: { binary: yield* stubCli('codex') } })])
          const added = yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id: 'codex-1', kind: 'codex' })])
          const profile = /"profileDir":\s*"([^"]+)"/u.exec(added)?.[1]
          assert.isDefined(profile, `accounts.add names the profile: ${added}`)
          yield* fs.writeFileString(
            path.join(profile ?? '', 'models_cache.json'),
            JSON.stringify({
              fetched_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
              models: [cached('deep-model', levels), cached('small-model', ['low', 'medium']), cached('plain-model', [])],
            }),
          )

          const large = yield* open(desktop)
          yield* openPicker(large)
          yield* Effect.promise(() => large.locator(row('small-model')).hover())
          yield* seeGone(large, '#picker-efforts [data-effort="high"]')
          assert.deepStrictEqual(yield* efforts(large), ['default', 'low', 'medium'])
          yield* Effect.promise(() => large.locator(row('plain-model')).hover())
          yield* seeGone(large, '#picker-efforts')
          yield* Effect.promise(() => large.locator(row('deep-model')).hover())
          yield* seeAttached(large, '#picker-efforts [data-effort="persistent"]')
          assert.deepStrictEqual(yield* efforts(large), ['default', ...levels])
          yield* wholeButtons(large, 32)
          yield* paths.shoot(large, 'picker-efforts/desktop.png')

          const small = yield* open(phone)
          yield* openPicker(small)
          // A tap picks the model and closes the sheet; reopened, its details are the picked model's.
          yield* Effect.promise(() => small.locator(row('deep-model')).click())
          yield* seeGone(small, '#model-picker')
          yield* openPicker(small)
          yield* seeAttached(small, '#picker-efforts [data-effort="persistent"]')
          assert.deepStrictEqual(yield* efforts(small), ['default', ...levels])
          yield* wholeButtons(small, 44)
          yield* Effect.promise(() => small.locator('#picker-efforts [data-effort="ultra"]').click())
          yield* seeAttached(small, '#picker-efforts [data-effort="ultra"][aria-checked="true"]')
          yield* paths.shoot(small, 'picker-efforts/phone.png')
          // Ultra is above what the next model takes: it runs at its highest, and the picker says so.
          yield* Effect.promise(() => small.locator(row('small-model')).click())
          yield* seeGone(small, '#model-picker')
          yield* openPicker(small)
          yield* seeAttached(small, '#picker-efforts [data-effort="medium"][aria-checked="true"]')
          assert.deepStrictEqual(yield* efforts(small), ['default', 'low', 'medium'])
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, four CLI writes, two viewports.
      90_000,
    )
  })
})
