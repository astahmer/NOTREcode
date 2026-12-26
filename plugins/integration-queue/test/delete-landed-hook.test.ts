import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LaneGate } from '../src/landing-lane.ts'
import { fileHolds, readOrEmpty } from './file-holds.ts'

/**
 * The delete-landed hook ended in `; true` (2026-12-20): a hook that crashed or could not delete a branch exited 0, so
 * landed branches piled up on origin with nothing in land-queue.log.
 */
interface RunOptions {
  readonly refused?: ReadonlyArray<string>
  readonly waitSeconds?: number
  /** `body` is a shell script, not TypeScript. */
  readonly shell?: boolean
}

const hookFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const dir = yield* fs.makeTempDirectoryScoped()
  const log = path.join(dir, 'delete-landed.log')
  const queueLog = path.join(dir, 'land-queue.log')
  // Origin's branches are what the file `tips` holds; `asked` says they were read.
  const bin = path.join(dir, 'bin')
  yield* fs.makeDirectory(bin)
  yield* fs.writeFileString(path.join(bin, 'git'), `#!/bin/sh\ncat '${dir}/tips' || exit 1\necho "$*" >>'${dir}/asked'\n`)
  yield* fs.chmod(path.join(bin, 'git'), 0o755)
  /** One run of the hook to its end; answers its exit code. */
  const run = Effect.fnUntraced(function* (body: string, options: RunOptions = {}) {
    const script = path.join(dir, options.shell === true ? 'delete-landed.sh' : 'delete-landed.ts')
    yield* fs.writeFileString(script, body)
    const argv = LaneGate.deleteLandedArgv({
      script,
      repo: dir,
      base: 'main',
      log,
      queueLog,
      ledger: '/queue/ledger.tsv',
      jjRepo: '',
      keep: ['l-open', 'l-held'],
      refused: options.refused ?? ['l-red', 'l-stuck'],
      withdrawn: ['l-gone:1700000000'],
      replaced: 'delete',
      localNames: 'off',
      untouched: ['l-cutoff', 'l-cache'],
      branches: ['l-one', 'l-two'],
      ...(options.waitSeconds === undefined ? {} : { waitSeconds: options.waitSeconds }),
    })
    const searched = yield* Config.String('PATH')
    const handle = yield* spawner.spawn(
      ChildProcess.make('bash', argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', extendEnv: true, env: { PATH: `${bin}:${searched}` } }),
    )

    return yield* handle.exitCode
  })

  return { fs, path, dir, log, queueLog, run }
})

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const runHook = (body: string, refused?: ReadonlyArray<string>) =>
  live(
    Effect.gen(function* () {
      const t = yield* hookFixture
      const code = yield* t.run(body, refused === undefined ? {} : { refused })

      return { code, log: yield* t.fs.readFileString(t.log), queue: yield* readOrEmpty(t.queueLog) }
    }),
  )

describe('delete-landed hook', () => {
  it.effect('runs the TypeScript hook with node on the landed branches and succeeds when it deleted them', () =>
    Effect.gen(function* () {
      const ran = yield* runHook("console.log(`DELETED ${process.argv.slice(2).join(' ')}`)\n")
      assert.strictEqual(ran.code, 0)
      assert.match(ran.log, /DELETED origin l-one l-two\n$/u)
      assert.strictEqual(ran.queue, '')
    }),
  )

  it.effect('fails when the hook crashes', () =>
    Effect.gen(function* () {
      const ran = yield* runHook("throw new Error('hook broke')\n")
      assert.notStrictEqual(ran.code, 0)
      assert.include(ran.log, 'hook broke')
      assert.match(ran.queue, /^=== delete-landed FAILED \(exit 1\) for l-one l-two; see .*delete-landed\.log\n$/u)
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
      assert.match(ran.queue, /^=== origin holds more branches than its budget; the last OVER_BUDGET line of .*delete-landed\.log names them\n$/u)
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

  /** Runs until the test writes `go`, or its folder is gone. */
  const held = (dir: string) =>
    `echo 'first begins' >>'${dir}/order'; until [ -e '${dir}/go' ] || [ ! -d '${dir}' ]; do sleep 0.05; done; echo 'first ends' >>'${dir}/order'\n`

  // Planted faults: run the hook without the lock; read the tips once the lock is there.
  it.live('one run at a time: the next one waits, with the branches as they were when its lines had just landed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* hookFixture
        const { dir, fs, run } = t
        yield* fs.writeFileString(`${dir}/tips`, 'old\trefs/heads/l-one\n')
        const first = yield* Effect.forkChild(run(held(dir), { shell: true }))
        assert.isTrue(yield* fileHolds(`${dir}/order`, 'first begins', 5), 'the first run never began')
        yield* fs.remove(`${dir}/asked`)
        const second = yield* Effect.forkChild(run(`echo "second: $DELETE_LANDED_TIPS $DELETE_LANDED_LEDGER" >>'${dir}/order'\n`, { shell: true }))
        assert.isTrue(yield* fileHolds(`${dir}/asked`, 'ls-remote --heads origin', 5), 'the second run read the tips only after its wait')
        yield* fs.writeFileString(`${dir}/tips`, 'new\trefs/heads/l-one\n')
        yield* fs.writeFileString(`${dir}/go`, '')
        assert.deepStrictEqual([yield* Fiber.join(first), yield* Fiber.join(second)], [0, 0])
        assert.strictEqual(yield* fs.readFileString(`${dir}/order`), 'first begins\nfirst ends\nsecond: old\trefs/heads/l-one /queue/ledger.tsv\n')
      }),
    ),
  )

  it.live('a run that waited too long gives up and says so in the queue log, and unreadable tips are told as not known', () =>
    live(
      Effect.gen(function* () {
        const { dir, fs, log, queueLog, run } = yield* hookFixture
        const first = yield* Effect.forkChild(run(held(dir), { shell: true }))
        assert.isTrue(yield* fileHolds(`${dir}/order`, 'first begins', 5), 'the first run never began')
        const says = 'echo "tips=$DELETE_LANDED_TIPS"\n'
        assert.strictEqual(yield* run(says, { shell: true, waitSeconds: 1 }), LaneGate.stillBusyExit)
        assert.match(yield* fs.readFileString(queueLog), /^=== delete-landed did not run for l-one l-two: the run before it was not done after 1 s; [^\n]+\n$/u)
        yield* fs.writeFileString(`${dir}/go`, '')
        assert.strictEqual(yield* Fiber.join(first), 0)
        assert.strictEqual(yield* run(says, { shell: true, waitSeconds: 1 }), 0, 'the lock is free again')
        assert.match(yield* fs.readFileString(log), /tips=\?\n$/u)
      }),
    ),
  )
})
