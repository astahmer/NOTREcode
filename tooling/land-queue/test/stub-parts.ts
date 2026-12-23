import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it, vi } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** A bound for a gate that hangs: a part takes a tenth of it on a loaded host. */
const timeout = 120_000

interface Part {
  readonly part: string
  /** How many checks the part makes: one that ran fewer is red. */
  readonly checks: number
}

/** One test per part of a stub beside this file that runs `land-git.sh`: the parts share nothing, so call it in `describe.concurrent`: they start in one round. */
export const stubParts = (stub: string, parts: Readonly<Record<string, Part>>) => {
  vi.setConfig({ maxConcurrency: Object.keys(parts).length })
  for (const [title, { part, checks }] of Object.entries(parts))
    it.effect(
      title,
      () =>
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const handle = yield* spawner.spawn(
            ChildProcess.make('bash', [new URL(stub, import.meta.url).pathname, '-', part], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'pipe',
              extendEnv: true,
            }),
          )
          const [code, stdout, stderr] = yield* Effect.all(
            [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
            { concurrency: 'unbounded' },
          )
          assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
          assert.include(stdout, `pass=${checks} fail=0`)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      timeout,
    )
}
