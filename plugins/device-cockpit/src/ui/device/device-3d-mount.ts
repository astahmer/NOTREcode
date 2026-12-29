import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'
import { createDevice3DRenderer } from './device-3d-renderer.ts'
import { InputControlSchema, PictureSourceSchema } from './device-workspace-types.ts'

type ThreeDMountEvent = { readonly _tag: 'ContextLost' } | { readonly _tag: 'Hinge'; readonly shape: 'closed' | 'open' }

const ThreeDArgs = {
  deviceName: Schema.String,
  platform: Schema.Literals(['ios', 'android']),
  orientation: Schema.Literals(['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right']),
  restoreSeq: Schema.Finite,
  visible: Schema.Boolean,
  pictureSource: Schema.optionalKey(Schema.NullOr(PictureSourceSchema)),
  control: Schema.optionalKey(InputControlSchema),
}

export const ThreeDCanvasMount = Mount.makeStream('ThreeDCanvasMount', { args: ThreeDArgs }, (canvas: HTMLCanvasElement, initialArgs, changes) =>
  Stream.callback<ThreeDMountEvent>(queue =>
    Effect.gen(function* () {
      const renderer = yield* Effect.sync(() => {
        const created = createDevice3DRenderer(canvas, {
          onContextLost: () => {
            Queue.offerUnsafe(queue, { _tag: 'ContextLost' })
          },
          onHinge: shape => {
            Queue.offerUnsafe(queue, { _tag: 'Hinge', shape })
          },
        })
        created?.update(initialArgs)
        return created
      })
      if (renderer === null) {
        return
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          renderer.dispose()
        }),
      )
      yield* Effect.forkScoped(
        Stream.runForEach(changes, next =>
          Effect.sync(() => {
            renderer.update(next)
          }),
        ),
      )
    }),
  ),
)
