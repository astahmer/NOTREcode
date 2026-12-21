import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { makeTailscalePlugin } from '@notrecode/tailscale'
import { pairedServersPlugin } from '@notrecode/paired-servers'
import { serversSuggest } from '@notrecode/paired-servers/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { fakeTailscale } from './fake-tailscale.ts'

/**
 * Add a machine… offers this tailnet's computers through web-app's generic `servers.suggest`: tailscale wraps it, so the
 * dialog never names Tailscale. Fixtures are synthetic (`box-a.tail0000.ts.net`, `100.64.0.x`).
 */

const fixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)))
  })

describe('tailscale › servers.suggest', () => {
  it.live(
    'tailscale appends online macOS/Linux/Windows peers as `http://<dnsName>:7340`, phones left out, and a missing binary becomes one note, not a failure',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* fakeTailscale({ status: yield* fixture('status.json') })
          const kernel = yield* makeKernel([pairedServersPlugin(), makeTailscalePlugin({ binary: fake.binary, timeoutSeconds: 5 })])
          const answer = yield* kernel.invoke(serversSuggest, {})
          assert.deepStrictEqual(answer.notes, [])
          assert.deepStrictEqual(
            answer.machines.map(machine => [machine.name, machine.url, machine.os, machine.online, machine.source]),
            [
              ['box-b', 'http://box-b.tail0000.ts.net:7340', 'linux', true, 'tailscale'],
              ['box-c', 'http://box-c.tail0000.ts.net:7340', 'windows', true, 'tailscale'],
            ],
            'phone-a (iOS) and this machine (box-a) are not offered',
          )

          const missing = yield* makeKernel([pairedServersPlugin(), makeTailscalePlugin({ binary: '/nonexistent/tailscale', timeoutSeconds: 5 })])
          const degraded = yield* missing.invoke(serversSuggest, {})
          assert.deepStrictEqual(degraded.machines, [])
          assert.strictEqual(degraded.notes.length, 1)
          assert.strictEqual(degraded.notes[0]?.source, 'tailscale')
          assert.include(degraded.notes[0]?.message ?? '', 'tailscale.binary')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('the port comes from `tailscale.notrePort`', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeTailscale({ status: yield* fixture('status.json') })
        const kernel = yield* makeKernel([pairedServersPlugin(), makeTailscalePlugin({ binary: fake.binary, notrePort: 7444 })])
        const answer = yield* kernel.invoke(serversSuggest, {})
        assert.isTrue(answer.machines.length > 0 && answer.machines.every(machine => machine.url.endsWith(':7444')))
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
