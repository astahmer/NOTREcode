import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { webOrigins } from '../src/contracts.ts'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'

/** What `web.origins` hands the pairing QR: only addresses another machine opens, never loopback, the safest first. */

const interfaces = Effect.succeed([
  { address: '127.0.0.1', family: 'IPv4' as const, internal: true },
  { address: '192.168.1.44', family: 'IPv4' as const, internal: false },
  { address: '100.101.102.103', family: 'IPv4' as const, internal: false },
  { address: 'fe80::1', family: 'IPv6' as const, internal: false },
])

const originsOf = (options: WebAuthPluginOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([webAuthPlugin(options)])
      return yield* kernel.invoke(webOrigins, {})
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('web.origins', () => {
  it.effect('a loopback bind lists nothing a phone could open, and offers to listen on the local network', () =>
    Effect.gen(function* () {
      const answer = yield* originsOf({ address: Effect.succeed(Option.some('127.0.0.1:7340')), networkAddresses: interfaces })
      assert.deepStrictEqual(answer, { origins: [], enable: [{ reach: 'lan', operation: 'web.listenOnLan' }] })
    }),
  )

  it.effect('LAN listening the owner turned on lists the Wi-Fi address with no allowInsecureOrigins, and offers nothing more', () =>
    Effect.gen(function* () {
      const answer = yield* originsOf({
        address: Effect.succeed(Option.some('0.0.0.0:7340')),
        server: Effect.succeed({ host: '0.0.0.0', port: 7340, lan: { enabled: true, host: '0.0.0.0' } }),
        networkAddresses: interfaces,
      })
      assert.deepStrictEqual(answer, {
        origins: [
          { reach: 'tailnet', origin: 'http://100.101.102.103:7340' },
          { reach: 'lan', origin: 'http://192.168.1.44:7340' },
        ],
        enable: [],
      })
    }),
  )

  it.effect('a wildcard bind lists the tailnet address, and a Wi-Fi address only once its plain http is allowed', () =>
    Effect.gen(function* () {
      const bound = { address: Effect.succeed(Option.some('0.0.0.0:7340')), networkAddresses: interfaces }
      assert.deepStrictEqual((yield* originsOf(bound)).origins, [{ reach: 'tailnet', origin: 'http://100.101.102.103:7340' }])
      const allowed = yield* originsOf({ ...bound, allowInsecureOrigins: ['192.168.1.44:7340'] })
      assert.deepStrictEqual(allowed.origins, [
        { reach: 'tailnet', origin: 'http://100.101.102.103:7340' },
        { reach: 'lan', origin: 'http://192.168.1.44:7340' },
      ])
    }),
  )

  it.effect('a public URL comes first, before what the bind answers on', () =>
    Effect.gen(function* () {
      const answer = yield* originsOf({
        publicUrl: 'https://studio.example.com/',
        address: Effect.succeed(Option.some('100.101.102.103:7340')),
        networkAddresses: interfaces,
      })
      assert.deepStrictEqual(answer.origins, [
        { reach: 'internet', origin: 'https://studio.example.com' },
        { reach: 'tailnet', origin: 'http://100.101.102.103:7340' },
      ])
    }),
  )
})
