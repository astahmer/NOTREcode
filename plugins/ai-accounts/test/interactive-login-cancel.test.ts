import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Fiber, FileSystem, Option, Path, Schedule } from 'effect'
import { accountsAdd, accountsList, accountsSignIn } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

const spawns = { timeout: 20_000 }

const eventually = <A>(read: Effect.Effect<A>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(20)) }),
    Effect.timeoutOption(Duration.seconds(10)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

const alive = (pid: number) => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('a cancelled interactive login', () => {
  it.live(
    'kills its process group, records no sign-in and clears the pending login marker',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-login-cancel-' })
        const pidsFile = path.join(dir, 'pids')
        const script = path.join(dir, 'hang-login.mjs')
        // A login CLI that starts a helper of its own, as a browser hand-off would: both stay in its process group.
        yield* fs.writeFileString(
          script,
          [
            "import { spawn } from 'node:child_process'",
            "import { writeFileSync } from 'node:fs'",
            "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
            `writeFileSync(${JSON.stringify(pidsFile)}, String(process.pid) + '\\n' + String(helper.pid) + '\\n')`,
            'setInterval(() => {}, 1000)',
            '',
          ].join('\n'),
        )
        const readPids = Effect.map(Effect.option(fs.readFileString(pidsFile)), text =>
          Option.isNone(text)
            ? []
            : text.value
                .split('\n')
                .filter(line => line.trim() !== '')
                .map(Number),
        )
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: process.execPath, args: [script] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })

        const first = yield* Effect.forkChild(kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' }))
        const started = yield* eventually(readPids, pids => pids.length === 2, 'the interactive login never started its process group')
        const busy = yield* Effect.flip(kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' }))
        assert.strictEqual(busy._tag, 'InvalidAccount')
        assert.match(busy._tag === 'InvalidAccount' ? busy.message : '', /already in progress/)

        yield* Fiber.interrupt(first)
        for (const pid of started)
          yield* eventually(
            Effect.sync(() => alive(pid)),
            running => !running,
            `the cancelled login left process ${pid} running`,
          )
        const afterCancel = (yield* kernel.invoke(accountsList, {}))[0]
        assert.notStrictEqual(afterCancel?.auth?.state, 'authenticated', 'a cancelled login records nothing as signed in')

        const second = yield* Effect.forkChild(kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' }))
        const restarted = yield* eventually(
          readPids,
          pids => pids.length === 2 && pids[0] !== started[0],
          'the pending login marker was not cleared after the cancel',
        )
        yield* Fiber.interrupt(second)
        for (const pid of restarted)
          yield* eventually(
            Effect.sync(() => alive(pid)),
            running => !running,
            `the second cancelled login left process ${pid} running`,
          )
      }).pipe(Effect.provide(NodeServices.layer)),
    spawns,
  )
})
