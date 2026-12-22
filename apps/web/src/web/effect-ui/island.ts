import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Effect, Layer, Schema, Scope } from 'effect'

export { IslandEvents, IslandParams } from '@notrecode/web-plugin'

declare global {
  /** The Vite environment this page reads; the repository has no `vite/client` types (`tsconfig` `types: ["node"]`). */
  interface ImportMetaEnv {
    /** `true` while a dev server transforms the module, a literal `false` in a build. */
    readonly DEV: boolean
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

/**
 * An Effect UI component mounted as a root of its own, with its events handed to a callback: what a sandbox page or a
 * test uses to draw one view without the shell. In the page, a view is a child component of the shell root.
 */

export interface MountIslandOptions<Props, Events, R> {
  /** The component to mount: a root, so it must have events and props of its own rather than a parent's. */
  readonly component: Component.Mountable<Props, Events, R, never>
  /** The component's own events schema: every event it emits reaches `onEvent` typed, never as an opaque value. */
  readonly events: Schema.Codec<Events>
  readonly props: Props
  readonly element: Element
  /** What the component requires: the page's connection, and the panel's params for a view that names one. */
  readonly layer: Layer.Layer<R>
  readonly onEvent: (event: Events) => void
}

/**
 * The Effect UI devtools layer, for the shell root and an island, when `vite dev` runs with `NOTRECODE_EFFECT_UI_DEVTOOLS=1` (`src/vite-config.ts`
 * starts the loopback server and serves its `<meta name="effect-ui-devtools">` tag; the layer reads that tag itself).
 * A production build holds none of it: `import.meta.env.DEV` is a literal `false` there, so the bundler drops the
 * branch, the import and the chunk with it (`test/bundle-budget.test.ts`).
 */
export const islandDevtools = (): Effect.Effect<Layer.Layer<never>> => {
  if (!import.meta.env.DEV) return Effect.succeed(Layer.empty)
  if (document.querySelector('meta[name="effect-ui-devtools"]') === null) return Effect.succeed(Layer.empty)
  return Effect.promise(() => import('./devtools.ts')).pipe(Effect.map(module => module.islandDevtools))
}

/**
 * Mounts an Effect UI component into `element` for the life of the caller's Scope, and forwards its events to
 * `onEvent`. A component has no outward channel of its own (its events stop at `onEmit`), so the mount wraps it in a
 * one-message host whose update runs a Command that calls `onEvent`.
 */
export const mountIsland = Effect.fn('mount island')(function* <Props, Events, R>(
  options: MountIslandOptions<Props, Events, R>,
): Effect.fn.Return<void, never, Scope.Scope> {
  const devtools = yield* islandDevtools()
  const IslandMessage = UiSchema.TaggedEnum({ Emitted: { event: options.events } })
  const ForwardEvent = Command.make('ForwardIslandEvent', { args: { event: options.events } }, ({ event }) =>
    Effect.sync(() => options.onEvent(event)).pipe(Effect.as(Component.noop)),
  )
  const Island = Html.component({
    name: 'Island',
    model: Schema.Null,
    message: IslandMessage,
  }).make({
    init: () => null,
    update: { Emitted: ($, { event }) => $.run(ForwardEvent.make({ event })) },
    view: h => options.component(h, { props: options.props, onEmit: event => IslandMessage.Emitted({ event }) }),
  })
  return yield* BrowserHost.mountEffect(Island, {}, options.element, { head: false }).pipe(Effect.provide(Layer.merge(options.layer, devtools)), Effect.asVoid)
})
