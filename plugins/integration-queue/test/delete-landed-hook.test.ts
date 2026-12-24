import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LaneGate } from '../src/landing-lane.ts'

/**
 * The delete-landed hook ended in `; true` (2026-12-20): a hook that crashed or could not delete a branch exited 0, so
 * landed branches piled up on origin with nothing in land-queue.log.
 */
const runHook = (body: string, refused: ReadonlyArray<string> = ['l-red', 'l-stuck']) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped()
    const script = path.join(dir, 'delete-landed.ts')
    const log = path.join(dir, 'delete-landed.log')
    yield* fs.writeFileString(script, body)
    const argv = LaneGate.deleteLandedArgv({
      script,
      repo: dir,
      base: 'main',
      log,
      jjRepo: '',
      keep: ['l-open', 'l-held'],
      refused,
      withdrawn: ['l-gone:1700000000'],
      replaced: 'delete',
      localNames: 'off',
      untouched: ['l-cutoff', 'l-cache'],
      branches: ['l-one', 'l-two'],
    })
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
      assert.strictEqual(ran.code, 1)
    }),
  )

  it.effect('hands the hook the open lines, and tells too many branches apart from a failure', () =>
    Effect.gen(function* () {
      const ran = yield* runHook('console.log(`OVER_BUDGET origin holds 21 branches, over 20: ${process.env.DELETE_LANDED_KEEP}`)\n')
      assert.strictEqual(ran.code, LaneGate.overBudgetExit)
      assert.match(ran.log, /OVER_BUDGET origin holds 21 branches, over 20: l-open l-held\n$/u)
    }),
  )

  it.effect('hands the hook the refused lines apart from the open ones, the names nothing deletes, and the landed names after them', () =>
    Effect.gen(function* () {
      const ran = yield* runHook(
        'console.log(`${process.env.DELETE_LANDED_REFUSED} | ${process.env.DELETE_LANDED_REPLACED} | ${process.env.DELETE_LANDED_LOCAL} | ${process.env.DELETE_LANDED_WITHDRAWN} | ${process.env.DELETE_LANDED_UNTOUCHED} | ${process.argv.slice(2).join(" ")}`)\n',
      )
      assert.match(ran.log, /l-red l-stuck \| delete \| off \| l-gone:1700000000 \| l-cutoff l-cache \| origin l-one l-two\n$/u)
    }),
  )

  it.effect('says that no line is refused, since an empty variable reads as not known', () =>
    Effect.gen(function* () {
      const ran = yield* runHook('console.log(`refused=${process.env.DELETE_LANDED_REFUSED}`)\n', [])
      assert.match(ran.log, /refused=-\n$/u)
    }),
  )
})
