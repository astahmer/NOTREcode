import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Runner } from '../../land-shard/runner.ts'

/**
 * `give-way.sh`: work beside the landing gates ends when a gate takes the lock. It looks once a second for as long as the
 * command runs, so a look starts no program (f7gat4xg): before, `$(cat lock/pid)` was a subshell and a `cat` each second.
 */

const script = `${import.meta.dirname}/../give-way.sh`
/** The keys `land-git.sh` refuses to start without; `give-way.sh` sources it for its process functions only. */
const landerKeys = ['CLONE', 'WT', 'MAIN_WT', 'GATES', 'GATE_LOGS', 'TEST_MAP', 'KNOWN_REDS', 'FLAKES', 'GATES_FILE', 'SHARD_HOSTS']

const givingWay = Effect.fnUntraced(function* (input: { readonly gate: boolean; readonly command: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const bin = path.join(root, 'bin')
  const lock = path.join(root, 'lock')
  const out = path.join(root, 'out')
  for (const dir of [bin, lock, out]) yield* fs.makeDirectory(dir, { recursive: true })
  // A `cat` that only notes it was started, first on PATH.
  const mark = path.join(root, 'cat-started')
  yield* fs.writeFileString(path.join(bin, 'cat'), `#!/bin/sh\n: >'${mark}'\nexit 1\n`)
  yield* fs.chmod(path.join(bin, 'cat'), 0o755)
  const config = path.join(root, 'lander.conf')
  yield* fs.writeFileString(config, landerKeys.map(key => `LANDER_${key}=${root}/unused/${key}\n`).join(''))
  if (input.gate) yield* fs.writeFileString(path.join(lock, 'pid'), `${String(process.pid)}\n`)
  const ran = yield* Runner.capture({
    command: 'bash',
    args: [script, '--out', out, '--owner', String(process.pid), '--lock', lock, '--', ...input.command],
    env: { LANDER_CONFIG: config, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
  })

  return { ...ran, catStarted: yield* fs.exists(mark) }
}, Effect.scoped)

describe.concurrent('give-way', () => {
  it.effect('a command beside no gate runs to its end, and its looks start no program', () =>
    Effect.gen(function* () {
      const ran = yield* givingWay({ gate: false, command: ['bash', '-c', 'sleep 2.5; exit 7'] })
      assert.strictEqual(ran.code, 7, ran.stderr)
      assert.isFalse(ran.catStarted, 'give-way started `cat` to read the lock')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a gate that holds the lock is still seen: the command never starts and the exit is 75', () =>
    Effect.gen(function* () {
      const ran = yield* givingWay({ gate: true, command: ['bash', '-c', 'exit 7'] })
      assert.strictEqual(ran.code, 75, ran.stderr)
      assert.match(ran.stderr, /^give-way: ended for gate$/mu)
      assert.isFalse(ran.catStarted)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
