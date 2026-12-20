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
      const before = { given: env['NOTIFY_SOCKET'], kept: env['NOTRECODE_NOTIFY_SOCKET'], unit: env['NOTRECODE_SERVE_UNIT'] }
      env['NOTIFY_SOCKET'] = '/run/user/0/systemd/notify-proof'
      delete env['NOTRECODE_NOTIFY_SOCKET']
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const [name, value] of [
            ['NOTIFY_SOCKET', before.given],
            ['NOTRECODE_NOTIFY_SOCKET', before.kept],
            ['NOTRECODE_SERVE_UNIT', before.unit],
          ] as const) {
            if (value === undefined) delete env[name]
            else env[name] = value
          }
        }),
      )

      yield* serviceUnit.holdUnitEnvironment
      const child = yield* captureProcess({ command: 'env', timeout: '10 seconds', maxBytes: 1 << 20 })
      const lines = child.stdout.split('\n')
      assert.isFalse(
        lines.some(line => line.startsWith('NOTIFY_SOCKET=') || line.startsWith('NOTRECODE_NOTIFY_SOCKET=')),
        'a process the server starts (an agent, a container) must not see the unit socket under any name',
      )
      assert.strictEqual(serviceUnit.successorEnvironment()['NOTRECODE_NOTIFY_SOCKET'], '/run/user/0/systemd/notify-proof', 'its successor still reaches it')

      // A second call (a successor, a reload) keeps what the first held.
      yield* serviceUnit.holdUnitEnvironment
      assert.strictEqual(serviceUnit.successorEnvironment()['NOTRECODE_NOTIFY_SOCKET'], '/run/user/0/systemd/notify-proof')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/**
 * 2026-12-19, the owner's machine (issue #61): an agent's scratch `notre serve --restart` for another home, run from a
 * shell the server started, inherited `NOTRECODE_SERVE_UNIT` and the kept socket. Its scratch server recorded the unit,
 * so `adoptServer` passed and sent `MAINPID=<scratch pid>` to the live unit. A server holds both in memory: nothing it
 * starts can claim the unit, and only its own successor is handed them.
 */
describe('serve unit: the unit label', () => {
  it.live('a server keeps NOTRECODE_SERVE_UNIT for itself and its successor, never for what else it starts', () =>
    Effect.gen(function* () {
      const env = globalThis.process.env
      const before = env['NOTRECODE_SERVE_UNIT']
      env['NOTRECODE_SERVE_UNIT'] = 'notrecode-serve.service'
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (before === undefined) delete env['NOTRECODE_SERVE_UNIT']
          else env['NOTRECODE_SERVE_UNIT'] = before
        }),
      )

      yield* serviceUnit.holdUnitEnvironment
      const child = yield* captureProcess({ command: 'env', timeout: '10 seconds', maxBytes: 1 << 20 })
      assert.isFalse(
        child.stdout.split('\n').some(line => line.startsWith('NOTRECODE_SERVE_UNIT=')),
        'a `notre serve` an agent starts must not record, or adopt for, the unit',
      )
      assert.strictEqual(yield* serviceUnit.current, 'notrecode-serve.service', 'the server still knows its unit')
      assert.strictEqual(serviceUnit.successorEnvironment()['NOTRECODE_SERVE_UNIT'], 'notrecode-serve.service', 'and hands it to its successor')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
