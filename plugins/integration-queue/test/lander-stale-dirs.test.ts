import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A package directory the tree deleted keeps its ignored `node_modules` behind, and a walk over the tree then reads a
 * package that is not there (one-landing-path P16, `clean_checkout` in land-git.sh): the lander drops every
 * directory under apps, packages or plugins that git tracks no file in, and names them.
 */

const run = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(input.args[0] ?? 'git', input.args.slice(1), {
        cwd: input.cwd,
        stdin: 'ignore',
        env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
        extendEnv: true,
      }),
    )
    const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

    return { stdout, code }
  })

describe('lander clean-checkout', () => {
  it.effect('drops a package directory git tracks nothing in and keeps a live one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-stale-' })
      const repo = path.join(import.meta.dirname, '..', '..', '..')
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(work, file)), { recursive: true })
          yield* fs.writeFileString(path.join(work, file), text)
        })
      const lander = () => run({ args: ['node', path.join(repo, 'plugins', 'integration-queue', 'src', 'lander-main.ts'), 'clean-checkout'], cwd: work })

      yield* run({ args: ['git', 'init', '-q', '-b', 'main'], cwd: work })
      yield* write('.gitignore', 'node_modules\n')
      yield* write('apps/live/package.json', '{}\n')
      yield* write('apps/live/node_modules/x/index.js', '\n')
      yield* write('plugins/gone/node_modules/x/index.js', '\n')
      yield* write('packages/gone-too/node_modules/y/index.js', '\n')
      yield* run({ args: ['git', 'add', '-A'], cwd: work })
      yield* run({ args: ['git', 'commit', '-qm', 'base'], cwd: work })

      assert.deepStrictEqual(yield* lander(), { stdout: 'STALE_PKGDIR dropped: packages/gone-too plugins/gone\n', code: 0 })
      assert.isFalse(yield* fs.exists(path.join(work, 'plugins/gone')))
      assert.isFalse(yield* fs.exists(path.join(work, 'packages/gone-too')))
      assert.isTrue(yield* fs.exists(path.join(work, 'apps/live/node_modules/x/index.js')))
      assert.deepStrictEqual(yield* lander(), { stdout: '', code: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
