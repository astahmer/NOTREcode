// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Slider, SliderEvents } from '@effect/ui-kit'
import { it } from '@effect/vitest'
import { Effect } from 'effect'
import { Message, PoolControl, Save } from '../src/ui/pool-control.ts'

const opened = Effect.map(HtmlScene.make(PoolControl, {}), scene => scene.subscription('bounds', Message.Read({ saved: { minimum: 2, maximum: 8 } })))
const summary = Locator.attr('data-running-value')
const thumb = Locator.attr('aria-label', 'Maximum')
it.effect('reads equal and open limits as one value', () =>
  Effect.gen(function* () {
    const scene = yield* opened
    scene
      .subscription('bounds', Message.Read({ saved: {} }))
      .expect(summary)
      .toHaveText('No limits')
      .subscription('bounds', Message.Read({ saved: { minimum: 1, maximum: 1 } }))
      .expect(summary)
      .toHaveText('Exactly 1')
      .subscription('bounds', Message.Read({ saved: { minimum: 3 } }))
      .expect(summary)
      .toHaveText('At least 3')
      .subscription('bounds', Message.Read({ saved: { maximum: 5 } }))
      .expect(summary)
      .toHaveText('At most 5')
  }).pipe(Effect.scoped),
)

it.effect('holds a drag through a read and keeps the committed summary before the settings echo', () =>
  Effect.gen(function* () {
    const scene = yield* opened
    const other = yield* opened
    scene
      .childEmit(Slider, 'running', SliderEvents.Moved({ value: [2, 9] }))
      .subscription('bounds', Message.Read({ saved: { minimum: 3, maximum: 10 } }))
      .expect(summary)
      .toHaveText('2 – 9')
      .expect(thumb)
      .toHaveAttribute('aria-valuenow', '9')
      .childEmit(Slider, 'running', SliderEvents.Committed({ value: [2, 9] }))
      .resolve(Save, Message.Finished({ failed: false }))
      .expect(summary)
      .toHaveText('3 – 9')
      .expect(thumb)
      .toHaveAttribute('aria-valuenow', '9')

    other.expect(summary).toHaveText('2 – 8')
  }).pipe(Effect.scoped),
)
