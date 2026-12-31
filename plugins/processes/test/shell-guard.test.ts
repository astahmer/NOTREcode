import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellKill, shellRun } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Layer } from 'effect'
import { processesPlugin } from '../src/index.ts'
import type { CommandLimit } from '../src/limits.ts'

const workspace = (limits: ReadonlyArray<CommandLimit>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'shell-guard-' })
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'shell-guard-home-' })
    const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
    const kernel = yield* makeKernel([processesPlugin({ home, limits }), toolsCorePlugin()]).pipe(Effect.provide(services))

    return { kernel }
  }).pipe(Effect.provide(NodeServices.layer))

describe('shell spawn limits', () => {
  it.live(
    'refuses a second matching shell command with a clear notice and lets the next one run once the slot is freed',
    () =>
      workspace([{ command: 'sleep', max: 1 }]).pipe(
        Effect.flatMap(({ kernel }) =>
          Effect.gen(function* () {
            const started = yield* kernel.invoke(shellRun, { command: '/bin/sleep 30', background: true })
            if (started._tag !== 'Started') return assert.fail('expected a background job id')

            const refused = yield* Effect.flip(kernel.invoke(shellRun, { command: '/bin/sleep 30', background: true }))
            assert.strictEqual(refused._tag, 'CommandLimitReached')
            if (refused._tag !== 'CommandLimitReached') return
            assert.include(refused.message, 'sleep is limited to 1 at a time')
            assert.include(refused.hint, 'notre machine end-surplus')

            const killed = yield* kernel.invoke(shellKill, { jobId: started.jobId })
            assert.strictEqual(killed.status, 'killed')
            const next = yield* kernel.invoke(shellRun, { command: '/bin/sleep 0' })
            assert.strictEqual(next._tag, 'Completed')
            if (next._tag === 'Completed') assert.strictEqual(next.exitCode, 0)
          }),
        ),
      ),
    20_000,
  )
})
