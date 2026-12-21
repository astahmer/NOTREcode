import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Drops } from '../src/ui/drop.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Drops panel from its scenes: the real island reading each scene's fake kernel, as the showcase and the screenshot
 * runner mount it. `drop.list` decodes through its own output Schema, so a drifted scene fails here.
 */

const panelOn = (id: string) =>
  Effect.gen(function* () {
    const scene = scenes.scenes.find(each => each.id === id)
    assert.isDefined(scene, `scene ${id} is declared`)
    const kernel = yield* SceneKernel.make({ scene: id, fixtures: scene.fixtures })
    return yield* HtmlPlay.make(Drops, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
  })

describe('the Drops panel from its scenes', () => {
  it('declares the four states plus a phone viewport', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      ['drop-empty empty desktop', 'drop-loading loading desktop', 'drop-error error desktop', 'drop-populated populated desktop', 'drop-phone phone phone'],
    )
  })

  it.effect('populated: one row per arrival, the screenshot with its thumbnail, and Send file beside the boxes', () =>
    Effect.gen(function* () {
      const play = yield* panelOn('drop-populated')
      yield* play.expect(Locator.attr('data-drop')).toHaveCount(4)
      yield* play.expect(Locator.attr('data-drop-thumb')).toHaveCount(1)
      yield* play.expect(Locator.attr('data-drop-action', 'send-file')).toHaveText('Send file')
    }),
  )

  it.effect('empty: says nothing arrived, and no list claims otherwise', () =>
    Effect.gen(function* () {
      const play = yield* panelOn('drop-empty')
      yield* play.expect(Locator.attr('data-drop-empty')).toHaveText(/Nothing arrived yet/)
      yield* play.expect(Locator.attr('data-drop')).toHaveCount(0)
    }),
  )

  it.effect('a picture row reads its thumbnail, and the opened picture reads the full image', () =>
    Effect.gen(function* () {
      const scene = scenes.scenes.find(each => each.id === 'drop-populated')
      assert.isDefined(scene)
      const picture = {
        id: 'drp_7p8q9r0s1t2v3w4x',
        from: 'Pixel 9',
        to: 'owner',
        kind: 'file',
        name: 'whiteboard.png',
        size: 4_194_304,
        risky: false,
        mediaType: 'image/png',
        artifact: 'art_whiteboard',
        note: null,
        thread: null,
        status: 'delivered',
        createdAt: 1_767_225_600_000,
        expiresAt: 1_767_312_000_000,
        viewOnce: false,
      }
      const thumbnail = {
        operation: 'artifacts.get',
        reply: {
          ok: true as const,
          output: {
            artifact: { mediaType: 'image/png' },
            base64: 'UklGRg==',
            thumbnail: { mediaType: 'image/webp', width: 256, height: 192, hint: null },
          },
        },
      }
      const kernel = yield* SceneKernel.make({
        scene: 'drop-picture',
        fixtures: [
          { operation: 'drop.list', reply: { ok: true, output: { drops: [picture] } } },
          ...scene.fixtures.filter(fixture => fixture.operation !== 'drop.list' && fixture.operation !== 'artifacts.get'),
          thumbnail,
        ],
      })
      const asked: Array<{ readonly operation: string; readonly input: unknown }> = []
      const recording: typeof kernel.client = {
        ...kernel.client,
        invokeById: (operation, input) => {
          asked.push({ operation, input })
          return kernel.client.invokeById(operation, input)
        },
      }
      const play = yield* HtmlPlay.make(Drops, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(recording)))
      yield* play.expect(Locator.attr('data-drop-thumb', picture.id)).toHaveAttribute('src', 'data:image/webp;base64,UklGRg==')
      assert.deepStrictEqual(
        asked.filter(call => call.operation === 'artifacts.get'),
        [{ operation: 'artifacts.get', input: { id: 'art_whiteboard', include: 'thumbnail' } }],
      )
      // Opened in the viewer, the picture is read whole: the thumbnail is only for the row.
      yield* play.click(Locator.inside(Locator.attr('data-drop', picture.id), Locator.attr('data-drop-action', 'view')))
      yield* play.expect(Locator.attr('data-drop-image', picture.id)).toHaveAttribute('src', 'data:image/png;base64,UklGRg==')
      assert.deepStrictEqual(
        asked.filter(call => call.operation === 'artifacts.get').map(call => call.input),
        [
          { id: 'art_whiteboard', include: 'thumbnail' },
          { id: 'art_whiteboard', include: 'base64' },
        ],
      )
    }),
  )

  it.effect('error: the read failure with its recovery, never the empty state', () =>
    Effect.gen(function* () {
      const play = yield* panelOn('drop-error')
      yield* play.expect(Locator.attr('id', 'drop-error')).toHaveText(/notre doctor/)
      yield* play.expect(Locator.attr('data-drop-empty')).toHaveCount(0)
    }),
  )
})
