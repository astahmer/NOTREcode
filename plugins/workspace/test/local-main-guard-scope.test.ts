import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runShellHook } from '@notrecode/agent-runtimes/shell-hook'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { shellGuard, shellRun } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { landingQueueMarker, localMainGuardContributions } from '../src/local-main-guard.ts'

/**
 * The local-main guard covers only a repository the landing queue lands into (its root carries the queue's
 * `landq.sh`); a repository of the owner's own, like a dotfiles checkout, keeps its `main` to move and push.
 */
const repositories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const landed = yield* fs.makeTempDirectoryScoped({ prefix: 'local-main-landed-' })
  const own = yield* fs.makeTempDirectoryScoped({ prefix: 'local-main-own-' })
  yield* fs.makeDirectory(path.join(landed, '.jj'))
  yield* fs.makeDirectory(path.join(landed, ...landingQueueMarker.slice(0, -1)), { recursive: true })
  yield* fs.writeFileString(path.join(landed, ...landingQueueMarker), '#!/bin/sh\n')
  yield* fs.makeDirectory(path.join(own, '.jj'))
  yield* fs.makeDirectory(path.join(own, 'modules'))

  return { landed, own, fs, path }
})

const kernelAt = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
    const localMain = definePlugin({ id: 'local-main-guard', version: '1.0.0', setup: Effect.succeed(localMainGuardContributions({ fs, path })) })

    return yield* makeKernel([toolsCorePlugin(), localMain]).pipe(Effect.provide(services))
  })

const claim = (kernel: Effect.Success<ReturnType<typeof kernelAt>>, command: string, cwd: string | undefined) =>
  runShellHook(
    JSON.stringify({
      session_id: 'session-1',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `call-${command}`,
      tool_input: { command },
      ...(cwd === undefined ? {} : { cwd }),
    }),
    {
      guard: input => kernel.invoke(shellGuard, input),
      explain: error => (error._tag === 'OperationDenied' ? { message: error.reason, hint: error.hint ?? '' } : { message: error._tag, hint: '' }),
    },
  ).pipe(Effect.map(answer => answer.printed))

describe('the local-main guard, per repository', () => {
  it.live(
    "refuses moving main in the queue's repository and allows it in another one",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repos = yield* repositories
          const kernel = yield* kernelAt(repos.landed)

          assert.include(yield* claim(kernel, 'jj git push -b main', repos.landed), 'landing queue')
          assert.include(yield* claim(kernel, 'jj bookmark set main -r @', repos.path.join(repos.landed, '.jj')), 'landing queue')
          assert.isUndefined(yield* claim(kernel, 'jj git push -b main', repos.own))
          assert.isUndefined(yield* claim(kernel, 'jj bookmark set main -r @', repos.path.join(repos.own, 'modules')))

          assert.isUndefined(yield* claim(kernel, `cd ${repos.own} && jj git push -b main`, repos.landed))
          assert.isUndefined(yield* claim(kernel, `jj -R ${repos.own} git push -b main`, repos.landed))
          assert.isUndefined(yield* claim(kernel, `git -C ${repos.own} push origin main`, repos.landed))
          assert.include(yield* claim(kernel, `cd ${repos.landed} && jj git push -b main`, repos.own), 'landing queue')
          assert.include(yield* claim(kernel, 'cd "$REPO" && jj git push -b main', repos.own), 'landing queue')
          // A session whose hook names no directory cannot be told apart from the queue's repository.
          assert.include(yield* claim(kernel, 'jj git push -b main', undefined), 'landing queue')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    20_000,
  )

  it.live(
    "shell.run reads the workspace's own repository",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const repos = yield* repositories
          const landedKernel = yield* kernelAt(repos.landed)
          const refused = yield* Effect.flip(landedKernel.invoke(shellRun, { command: 'jj bookmark set main -r @' }))
          assert.strictEqual(refused._tag, 'OperationDenied')

          // `--help` makes the move harmless to run; the guard reads the same text either way.
          const ownKernel = yield* kernelAt(repos.own)
          const ran = yield* ownKernel.invoke(shellRun, { command: 'jj --help bookmark set main' })
          assert.strictEqual(ran._tag, 'Completed')
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
    20_000,
  )
})
