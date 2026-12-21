// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { LoadSecrets, SecretsNoDeps } from '../src/ui/secrets.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Secrets page from its scenes: the real island reading each scene's fake kernel, as the showcase and the screenshot
 * runner mount it. The grants answer decodes through `secrets.grants.list`'s own output Schema, so a drifted scene fails.
 */

const pageOn = (id: string) =>
  Effect.gen(function* () {
    const scene = scenes.scenes.find(each => each.id === id)
    assert.isDefined(scene, `scene ${id} is declared`)
    const kernel = yield* SceneKernel.make({ scene: id, fixtures: scene.fixtures })
    const component = SecretsNoDeps.pipe(Component.provide([LoadSecrets.layer]))
    return yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
  })

describe('the Secrets page from its scenes', () => {
  it('declares the four states plus a phone viewport', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'secret-sharing-empty empty desktop',
        'secret-sharing-loading loading desktop',
        'secret-sharing-error error desktop',
        'secret-sharing-populated populated desktop',
        'secret-sharing-phone phone phone',
      ],
    )
  })

  it.effect('populated: one row per alias, its machines, and the grant an agent proposed waiting for approval', () =>
    Effect.gen(function* () {
      const play = yield* pageOn('secret-sharing-populated')
      yield* play.expect(Locator.attr('data-secret')).toHaveCount(4)
      yield* play.expect(Locator.inside(Locator.attr('data-secret', 'DISCORD_TOKEN'), Locator.attr('data-secret-grant'))).toHaveCount(2)
      yield* play
        .expect(Locator.attr('data-secret-approval', 'sgr_openaifleet'))
        .toHaveText(/claude asks to share OPENAI_API_KEY with build-box for fleet runs/)
    }),
  )

  it.effect('empty: says so and names the command that stores one', () =>
    Effect.gen(function* () {
      const play = yield* pageOn('secret-sharing-empty')
      yield* play.expect(Locator.attr('data-secrets-empty')).toHaveText(/notre secrets set/)
    }),
  )

  it.effect('error: the read failure with its recovery, never the empty state', () =>
    Effect.gen(function* () {
      const play = yield* pageOn('secret-sharing-error')
      yield* play.expect(Locator.attr('id', 'secrets-error')).toHaveText(/notre plugins enable secret-sharing/)
      yield* play.expect(Locator.attr('data-secrets-empty')).toHaveCount(0)
    }),
  )
})
