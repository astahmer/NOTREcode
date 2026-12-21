import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { WebAppMount } from '@notrecode/runtime-contracts/services'
import { uiModule } from '@notrecode/runtime-contracts/ui'
import { Effect, FileSystem, Option, Path, Ref } from 'effect'
import { WebAppOptions } from './settings.ts'

const frameInvocation: Invocation = { participant: { id: 'web-frame', kind: 'service' }, scope: {}, correlationId: 'web-frame' }

/**
 * The web UI this installation serves (VISION §5.14): `notre serve` answers `/` with its own build. On by default and free
 * until a request reaches `/`: the built-in registers the page into `WebAppMount`, and the server profile reads it per
 * request. How a browser signs in is the `web-auth` built-in's; the servers this installation signs into are
 * `paired-servers`'.
 *
 * Its own built-in id, `web-app`, because `web` already belongs to the UI's shared preferences (the theme).
 */
export const webAppBuiltin = {
  id: 'web-app',
  description: 'The web UI this installation serves at /.',
  enabledByDefault: true,
  config: WebAppOptions,
  manifest: {
    tags: ['ui', 'remote'] as const,
    area: 'general' as const,
    name: 'Web app',
    hosts: ['web'] as const,
    capabilities: { permissions: ['net'] as const },
  },
  load: async () => {
    const [{ webAppPlugin }, { webAppRoute }, { loadWebAssets }] = await Promise.all([
      import('./plugin.ts'),
      import('./route.ts'),
      import('./assets-source.ts'),
    ])
    // The page is not a contribution: it goes to the server profile through the mount, so one generation owns it.
    return [
      definePlugin({
        id: 'web-app',
        version: '0.1.0',
        setup: Effect.gen(function* () {
          const mount = yield* WebAppMount
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const contributed = yield* webAppPlugin().setup
          // One read for the whole server: the loader closes over the file system it is built in, and a build it cannot
          // read answers 500 with the rebuild the route names (an absent build stays the 503 page).
          const assets = yield* loadWebAssets.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
          // A plugin frame is served from its own route, through the same `ui.module` reader every plugin UI file uses,
          // so the built bundle's embedded folders answer too; only a missing file becomes a 404. The reader takes the
          // kernel the server hands the page factory, the same way every transport call does.
          yield* Ref.set(
            mount.app,
            Option.some((kernel: KernelShape) =>
              webAppRoute({
                assets,
                readUiFile: (input: { readonly plugin: string; readonly path: string }) =>
                  kernel.invoke(uiModule, input).pipe(
                    Effect.provideService(CurrentInvocation, frameInvocation),
                    Effect.catchTag('UiModuleUnavailable', () => Effect.succeed(null)),
                    Effect.map(file => (file === null ? null : { source: file.source, contentType: file.contentType })),
                  ),
              }),
            ),
          )

          return contributed
        }),
      }),
    ]
  },
}
