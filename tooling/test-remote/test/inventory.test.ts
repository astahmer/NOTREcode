import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { inventory } from '../inventory.ts'

/**
 * A gate and a fleet host judge the tree in a git worktree, which has no `.jj` (2026-12-14: the inventory answered
 * `There is no jj repo in "."` there). The fallback lists the same files a jj workspace does — the index plus the untracked files `.gitignore` does not cover.
 */
const git = (args: ReadonlyArray<string>, root: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdin: 'ignore', stderr: 'ignore' }),
    )

    return Number(yield* handle.exitCode)
  })

const write = (root: string, name: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(root, name)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, content)
  })

describe('test:remote inventory', () => {
  it.effect('lists a git checkout the way jj lists a workspace, ignored files left out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-inventory-' })
      yield* write(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
      yield* write(root, 'tooling/test-remote/host.sh', '#!/usr/bin/env bash\n')
      yield* write(root, 'README.md', 'x\n')
      yield* write(root, '.gitignore', 'ignored.txt\n')
      assert.strictEqual(yield* git(['init', '-q'], root), 0)
      assert.strictEqual(yield* git(['add', '-A'], root), 0)
      assert.strictEqual(yield* git(['commit', '-qm', 'one'], root), 0)
      // An untracked file the workspace owns is listed; an ignored one is not.
      yield* write(root, 'new.txt', 'n\n')
      yield* write(root, 'ignored.txt', 'i\n')

      const files = yield* inventory(root).pipe(Effect.provide(NodeServices.layer))
      assert.include(files, 'pnpm-lock.yaml')
      assert.include(files, 'tooling/test-remote/host.sh')
      assert.include(files, 'README.md')
      assert.include(files, 'new.txt')
      assert.notInclude(files, 'ignored.txt')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.effect('refuses a directory that is neither a jj workspace nor a git checkout, naming both', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-inventory-' })
      const failure = yield* inventory(root).pipe(Effect.provide(NodeServices.layer), Effect.flip)
      assert.include(failure.message, 'cannot inventory the NOTREcode workspace')
      assert.include(failure.hint, 'git checkout')
      assert.include(failure.hint, 'jj workspace')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})
