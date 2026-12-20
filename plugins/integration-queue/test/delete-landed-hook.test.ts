import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LaneGate } from '../src/landing-lane.ts'

/**
 * The delete-landed hook ended in `; true` (2026-12-20): a hook that crashed or could not delete a branch exited 0, so
 * landed branches piled up on origin with nothing in land-queue.log.
 */
const runHook = (body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped()
    const script = path.join(dir, 'delete-landed.ts')
    const log = path.join(dir, 'delete-landed.log')
    yield* fs.writeFileString(script, body)
    const argv = LaneGate.deleteLandedArgv({ script, repo: dir, log, jjRepo: '', branches: ['l-one', 'l-two'] })
    const handle = yield* spawner.spawn(ChildProcess.make('bash', argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
    const code = yield* handle.exitCode

    return { code, log: yield* fs.readFileString(log) }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('delete-landed hook', () => {
  it.effect('runs the TypeScript hook with node on the landed branches and succeeds when it deleted them', () =>
    Effect.gen(function* () {
      const ran = yield* runHook("console.log(`DELETED ${process.argv.slice(2).join(' ')}`)\n")
      assert.strictEqual(ran.code, 0)
      assert.match(ran.log, /DELETED origin l-one l-two\n$/u)
    }),
  )

  it.effect('fails when the hook crashes', () =>
    Effect.gen(function* () {
      const ran = yield* runHook("throw new Error('hook broke')\n")
      assert.notStrictEqual(ran.code, 0)
      assert.include(ran.log, 'hook broke')
    }),
  )

  it.effect('fails when the hook could not delete a branch, even though it exited 0', () =>
    Effect.gen(function* () {
      const ran = yield* runHook("console.log('DELETE_FAILED l-two')\n")
      assert.notStrictEqual(ran.code, 0)
    }),
  )
})
