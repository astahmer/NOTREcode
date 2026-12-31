import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { GateClock } from '../gate-clock.ts'
import { Runner } from '../runner.ts'

/** `gate-clock.sh`: a run's limit counts the time it ran, not the time a landing gate held its host. */

const clocked = Effect.fnUntraced(function* (input: {
  readonly script: string
  readonly gate: boolean
  readonly total?: number
  readonly env?: Record<string, string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lock = yield* fs.makeTempDirectoryScoped()
  if (input.gate) yield* fs.writeFileString(path.join(lock, 'pid'), `${String(process.pid)}\n`)
  const [command = '', ...args] = GateClock.argv({ script: GateClock.localScript, lock, seconds: 2, total: input.total ?? 0 })

  return yield* Runner.capture({ command, args: [...args, 'bash', '-c', input.script], env: input.env })
}, Effect.scoped)

/** A folder first on PATH whose `cat` only notes that it was started: a look at the lock must start none. */
const catTrap = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = yield* fs.makeTempDirectoryScoped()
  const mark = path.join(bin, 'cat-started')
  yield* fs.writeFileString(path.join(bin, 'cat'), `#!/bin/sh\n: >'${mark}'\nexit 1\n`)
  yield* fs.chmod(path.join(bin, 'cat'), 0o755)

  return { env: { PATH: `${bin}:${process.env['PATH'] ?? ''}` }, started: fs.exists(mark) }
})

describe.concurrent('gate-clock', () => {
  it.effect('past its limit the command ends with its children, and the exit is 124', () =>
    Effect.gen(function* () {
      // The grandchild writes its pid: it must be gone with the command.
      const ran = yield* clocked({ gate: false, script: 'sleep 60 & echo "child $!"; wait' })
      assert.strictEqual(ran.code, 124, ran.stdout)
      assert.strictEqual(GateClock.waited(ran.stdout), 0)
      const child = /^child (\d+)$/mu.exec(ran.stdout)?.[1] ?? ''
      assert.notStrictEqual((yield* Runner.capture({ command: 'kill', args: ['-0', child] })).code, 0)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('time under a gate is told and not counted: a run longer than the limit ends with its own code', () =>
    Effect.gen(function* () {
      const ran = yield* clocked({ gate: true, script: 'sleep 4; exit 7' })
      assert.strictEqual(ran.code, 7, ran.stdout)
      assert.isAtLeast(GateClock.waited(ran.stdout), 3)
      assert.isFalse(GateClock.totalReached(ran.stdout))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the total limit counts the time under a gate: the command ends there, and the clock says which limit it was', () =>
    Effect.gen(function* () {
      const ran = yield* clocked({ gate: true, total: 3, script: 'echo started; sleep 60' })
      assert.strictEqual(ran.code, 124, ran.stdout)
      assert.isTrue(GateClock.totalReached(ran.stdout), ran.stdout)
      assert.match(ran.stdout, /^started$/mu)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a look at the gate lock starts no program: a gate held the whole run is still told (f7gat4xg)', () =>
    Effect.gen(function* () {
      const trap = yield* catTrap()
      const ran = yield* clocked({ gate: true, script: 'sleep 2.5; exit 7', env: trap.env })
      assert.strictEqual(ran.code, 7, ran.stdout)
      assert.isAtLeast(GateClock.waited(ran.stdout), 2)
      assert.isFalse(yield* trap.started, 'gate-clock started `cat` to read the lock')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
