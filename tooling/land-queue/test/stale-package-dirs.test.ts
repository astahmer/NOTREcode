import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A package directory the tree deleted keeps its ignored content behind (`git clean -fd` never removes an ignored file),
 * and the tree walk then reads a package that is not there: `plugins/price-tag/` left one on both landers, and the notes'
 * backticked `plugins/price-tag/test/quote.test.ts` became a live path with a missing file, refusing four lines at once on
 * 2026-12-08. `land-git.sh` drops every directory under apps, packages and plugins that git tracks no file in, before the
 * gate reads the tree; this drives the real function on a fixture package that holds only `node_modules` and `test`.
 */

interface Ran {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/** Runs one command and collects its streams: the fixture's `git` calls and the lander's own function both go through it. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd?: string } = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            cwd: options.cwd ?? process.cwd(),
            env: { ...process.env },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
      }),
    )
  })

const mustRun = (command: string, args: ReadonlyArray<string>, options: { readonly cwd?: string } = {}) =>
  Effect.gen(function* () {
    const ran = yield* run(command, args, options)

    assert.strictEqual(ran.exitCode, 0, `${command} ${args.join(' ')} exited ${ran.exitCode}: ${ran.stderr}`)
    return ran
  })

/**
 * The fixture: a git tree with one live package (`apps/live`, tracked) and two the tree no longer owns (`apps/stale`
 * holding only `node_modules` and an empty `test/`, `packages/gone` holding only `node_modules`), plus the lander.conf
 * `land-git.sh` reads its paths from. `node_modules` is gitignored, as in this repository.
 */
const fixture = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const join = (...parts: ReadonlyArray<string>) => path.join(root, ...parts)
    yield* fs.makeDirectory(join('apps', 'live', 'src'), { recursive: true })
    yield* fs.writeFileString(join('apps', 'live', 'src', 'keep.ts'), "export const keep = 'live'\n")
    yield* fs.writeFileString(join('apps', 'live', 'package.json'), '{"name":"live","version":"0.0.0"}\n')
    yield* fs.makeDirectory(join('apps', 'stale', 'node_modules', 'dep'), { recursive: true })
    yield* fs.makeDirectory(join('apps', 'stale', 'test'), { recursive: true })
    yield* fs.writeFileString(join('apps', 'stale', 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    yield* fs.makeDirectory(join('packages', 'gone', 'node_modules', 'dep'), { recursive: true })
    yield* fs.writeFileString(join('packages', 'gone', 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    // The lander's own config and folders sit in the fixture root: ignored, so the checkout's `git clean` keeps them.
    yield* fs.writeFileString(join('.gitignore'), 'node_modules\nlander.conf\nLANDER_*\n')
    yield* mustRun('git', ['init', '-q'], { cwd: root })
    yield* mustRun('git', ['add', '-f', '.gitignore', 'apps/live'], { cwd: root })
    yield* mustRun('git', ['-c', 'user.email=land@test', '-c', 'user.name=lander', 'commit', '-qm', 'fixture'], { cwd: root })
    const keys = [
      'LANDER_CLONE',
      'LANDER_WT',
      'LANDER_MAIN_WT',
      'LANDER_GATES',
      'LANDER_GATE_LOGS',
      'LANDER_TEST_MAP',
      'LANDER_KNOWN_REDS',
      'LANDER_FLAKES',
      'LANDER_GATES_FILE',
      'LANDER_SHARD_HOSTS',
    ]
    const config = join('lander.conf')
    yield* fs.writeFileString(config, `${keys.map(key => `${key}=${join(key)}`).join('\n')}\n`)

    return { config }
  })

/**
 * Sources the lander (as the gate replay does: `LAND_SOURCE_ONLY=1` defines the functions and stops before any gate runs)
 * inside the fixture worktree, then calls the drop `stage` calls before the gate reads the tree.
 */
const landerDrops = (input: { readonly config: string; readonly worktree: string; readonly land: string }) =>
  run('bash', [
    '-c',
    'cd "$2" || exit 1; LANDER_CONFIG=$1 LAND_W=$2 LAND_SOURCE_ONLY=1 . "$3"; clean_checkout',
    'land',
    input.config,
    input.worktree,
    input.land,
  ])

const caseOfStaleDirs = (input: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }) =>
  Effect.gen(function* () {
    const { fs, path, root } = input
    const { config } = yield* fixture(root)
    const land = path.join(import.meta.dirname, '..', 'land-git.sh')
    const ran = yield* landerDrops({ config, worktree: root, land })
    assert.strictEqual(ran.exitCode, 0, `the lander function failed: ${ran.stderr}`)
    assert.include(ran.stdout, 'STALE_PKGDIR dropped:')
    assert.include(ran.stdout, 'apps/stale')
    assert.include(ran.stdout, 'packages/gone')
    assert.isFalse(yield* fs.exists(path.join(root, 'apps', 'stale')), 'the package holding only node_modules and test survived')
    assert.isFalse(yield* fs.exists(path.join(root, 'packages', 'gone')), 'the package with no tracked file survived')
    assert.isTrue(yield* fs.exists(path.join(root, 'apps', 'live', 'src', 'keep.ts')), 'a package with tracked files was removed too')
    // A second pass finds nothing left to drop: the step is idempotent and prints nothing.
    const again = yield* landerDrops({ config, worktree: root, land })
    assert.strictEqual(again.exitCode, 0, `the second pass failed: ${again.stderr}`)
    assert.strictEqual(again.stdout.trim(), '', 'a cleaned tree still printed a drop')
  })

describe('the lander drops a package directory the tree no longer owns', () => {
  it.effect(
    'a directory holding only node_modules and test is removed, and one with a tracked file stays',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-stale-pkgdirs-' })
        // A failed assertion must not leave the fixture tree behind: the leak check names it and the next run pays for it.
        return yield* caseOfStaleDirs({ fs, path, root }).pipe(Effect.ensuring(fs.remove(root, { recursive: true }).pipe(Effect.ignore)))
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
