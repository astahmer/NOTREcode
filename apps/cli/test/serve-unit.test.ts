import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect } from 'effect'
import { serviceUnit } from '../src/serve-unit.ts'

/**
 * 2026-12-14, the owner's machine: an agent's `podman run` inside `notrecode-serve.service` inherited `NOTIFY_SOCKET`
 * from the server, conmon sent its own `MAINPID=`, and the container's exit failed the unit while the server served on
 * unsupervised. A server keeps the socket under its own name, so what it starts cannot reach it, and `handMainPid` still
 * can. The whole restart (a transient unit, an impostor main pid, `already running`) is in the change description.
 */
describe('serve unit: the notification socket', () => {
  it.live('a server moves NOTIFY_SOCKET out of what its children inherit, and keeps it for itself', () =>
    Effect.gen(function* () {
      const env = globalThis.process.env
      const before = { given: env['NOTIFY_SOCKET'], kept: env['NOTRECODE_NOTIFY_SOCKET'] }
      env['NOTIFY_SOCKET'] = '/run/user/0/systemd/notify-proof'
      delete env['NOTRECODE_NOTIFY_SOCKET']
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const [name, value] of [
            ['NOTIFY_SOCKET', before.given],
            ['NOTRECODE_NOTIFY_SOCKET', before.kept],
          ] as const) {
            if (value === undefined) delete env[name]
            else env[name] = value
          }
        }),
      )

      yield* serviceUnit.keepNotifySocket
      const child = yield* captureProcess({ command: 'env', timeout: '10 seconds', maxBytes: 1 << 20 })
      const lines = child.stdout.split('\n')
      assert.isFalse(
        lines.some(line => line.startsWith('NOTIFY_SOCKET=')),
        'a process the server starts (an agent, a container) must not see the unit socket',
      )
      assert.include(lines, 'NOTRECODE_NOTIFY_SOCKET=/run/user/0/systemd/notify-proof', 'the server and its successor still reach it')

      // A second call (a successor, a reload) keeps what the first kept.
      yield* serviceUnit.keepNotifySocket
      assert.strictEqual(env['NOTRECODE_NOTIFY_SOCKET'], '/run/user/0/systemd/notify-proof')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
