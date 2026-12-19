import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { makeTailscalePlugin } from '@notrecode/tailscale'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fakeTailscale } from './fake-tailscale.ts'

/**
 * Every copied page link (pairing QR, Share, invitations) is built on `web.publicOrigin`. While `tailscale serve` proxies
 * this installation's port, the tailnet reaches it at that https URL, so the answer must name it instead of leaving the
 * links on the loopback address a phone cannot open. Fixtures are synthetic (`box-a.tail0000.ts.net`).
 */

/** web-auth's operation, by id and shape: this plugin selects it by id and never imports web-auth. */
const webPublicOrigin = defineOperation({
  id: 'web.publicOrigin',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ origin: Schema.NullOr(Schema.String) }),
})

const fixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)))
  })

const host = (options: { readonly serverPort: number; readonly publicUrl: string | null }) =>
  definePlugin({
    id: 'host-fixture',
    version: '1.0.0',
    operations: [configResolve, webPublicOrigin],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'fixture',
        run: input =>
          Effect.succeed({
            key: input.key,
            value: input.key === 'server.port' ? options.serverPort : null,
            source: 'installation' as const,
            apply: 'live' as const,
            threadScoped: false,
          }),
      }),
      contribute(webPublicOrigin).impl({ name: 'web', run: () => Effect.succeed({ origin: options.publicUrl }) }),
    ]),
  })

const originWith = (options: { readonly serverPort: number; readonly publicUrl: string | null }) =>
  Effect.gen(function* () {
    const fake = yield* fakeTailscale({ status: yield* fixture('status.json'), serveStatus: yield* fixture('serve-status.json') })
    const kernel = yield* makeKernel([host(options), makeTailscalePlugin({ binary: fake.binary, timeoutSeconds: 5 })])
    return (yield* kernel.invoke(webPublicOrigin, {})).origin
  })

describe('web.publicOrigin with tailscale serve', () => {
  it.live('names the tailnet https URL that serves this installation instead of nothing', () =>
    Effect.scoped(originWith({ serverPort: 7340, publicUrl: null })).pipe(
      Effect.map(origin => assert.strictEqual(origin, 'https://box-a.tail0000.ts.net:8444')),
      Effect.provide(NodeServices.layer),
    ),
  )

  it.live('leaves the answer alone when serve proxies another port', () =>
    Effect.scoped(originWith({ serverPort: 7341, publicUrl: null })).pipe(
      Effect.map(origin => assert.isNull(origin)),
      Effect.provide(NodeServices.layer),
    ),
  )

  it.live('keeps an origin the owner set by hand', () =>
    Effect.scoped(originWith({ serverPort: 7340, publicUrl: 'https://studio.example.com' })).pipe(
      Effect.map(origin => assert.strictEqual(origin, 'https://studio.example.com')),
      Effect.provide(NodeServices.layer),
    ),
  )
})
