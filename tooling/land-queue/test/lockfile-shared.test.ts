import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Two lines that both change pnpm-lock.yaml can merge without a conflict into a lockfile neither tree installs: on
 * 2026-12-21 the effect 4.2 bump and a line adding an importer on effect 4.1.7 merged cleanly, the batch's lockfile kept
 * `@effect/platform-node@4.1.7` with no entry for it, and the frozen install refused #2861. `stage` in land-git.sh flags
 * such a batch for the lockfile rebuild the conflict path already gets; this drives the real `stage` on a fixture origin.
 */

const identity = { GIT_AUTHOR_NAME: 'lander', GIT_AUTHOR_EMAIL: 'land@test', GIT_COMMITTER_NAME: 'lander', GIT_COMMITTER_EMAIL: 'land@test' }

const run = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: identity, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

const lockfile = (input: { readonly importers: string; readonly packages: string }) =>
  `lockfileVersion: '9.0'\n\nimporters:\n${input.importers}\npackages:\n${input.packages}`

const mainImporters =
  '  apps/a:\n    dependencies:\n      effect:\n        version: 4.1.7\n\n  apps/b:\n    dependencies:\n      left-pad:\n        version: 1.3.0\n'
const mainPackages = "  effect@4.1.7: {}\n\n  left-pad@1.3.0: {}\n\n  '@effect/platform-node@4.1.7': {}\n"

const nodeImporter = "  apps/c:\n    dependencies:\n      '@effect/platform-node':\n        version: 4.1.7\n"

const fixture = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const join = (...parts: ReadonlyArray<string>) => path.join(root, ...parts)
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const ran = yield* run({ command: 'git', args, cwd })
        assert.strictEqual(ran.exitCode, 0, `git ${args.join(' ')}: ${ran.stderr}`)
      })
    const seed = join('seed')
    const commit = (files: Record<string, string>, message: string) =>
      Effect.gen(function* () {
        for (const [file, text] of Object.entries(files)) yield* fs.writeFileString(path.join(seed, file), text)
        yield* git(seed, 'add', '-A')
        yield* git(seed, 'commit', '-qm', message)
      })
    yield* git(root, 'init', '-q', '--bare', '-b', 'main', join('origin.git'))
    yield* git(root, 'clone', '-q', join('origin.git'), seed)
    yield* git(seed, 'checkout', '-q', '-b', 'main')
    yield* commit({ 'pnpm-lock.yaml': lockfile({ importers: mainImporters, packages: mainPackages }), 'notes.md': 'main\n' }, 'base')
    yield* git(seed, 'push', '-q', 'origin', 'main')
    // The effect bump rewrites apps/a's entry and drops the 4.1.7 snapshots.
    yield* git(seed, 'checkout', '-q', '-b', 'bump', 'main')
    yield* commit(
      {
        'pnpm-lock.yaml': lockfile({
          importers: mainImporters.replace('version: 4.1.7', 'version: 4.2.1'),
          packages: "  effect@4.2.1: {}\n\n  left-pad@1.3.0: {}\n\n  '@effect/platform-node@4.2.1': {}\n",
        }),
      },
      'bump effect',
    )
    // The other line adds an importer on main's platform-node, far from the bump's hunks: git merges both cleanly.
    yield* git(seed, 'checkout', '-q', '-b', 'node', 'main')
    yield* commit({ 'pnpm-lock.yaml': lockfile({ importers: `${mainImporters}\n${nodeImporter}`, packages: mainPackages }) }, 'add apps/c')
    yield* git(seed, 'checkout', '-q', '-b', 'docs', 'main')
    yield* commit({ 'notes.md': 'docs\n' }, 'docs only')
    yield* git(seed, 'push', '-q', 'origin', 'bump', 'node', 'docs')
    yield* git(root, 'clone', '-q', join('origin.git'), join('clone'))
    const keys = [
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
    yield* fs.writeFileString(
      config,
      [`LANDER_CLONE=${join('clone')}`, `LANDER_WT=${join('gate')}`, ...keys.map(key => `${key}=${join(key)}`)].join('\n') + '\n',
    )

    return { config, worktree: join('gate') }
  })

/** Sources the lander (`LAND_SOURCE_ONLY=1` stops before any gate) and stages the branches as one batch. */
const stageBatch = (input: { readonly config: string; readonly root: string; readonly branches: ReadonlyArray<string> }) =>
  run({
    command: 'bash',
    args: [
      '-c',
      'LANDER_CONFIG=$1 LAND_SOURCE_ONLY=1 . "$2"; shift 2; stage "$@" >/dev/null; echo "MEMBERS=${MEMBERS[*]} LOCKFILE=$LOCKFILE LOCKWHY=${LOCKWHY-}"',
      'land',
      input.config,
      `${import.meta.dirname}/../land-git.sh`,
      ...input.branches,
    ],
    cwd: input.root,
  })

describe('the lander rebuilds a lockfile two lines of a batch changed', () => {
  it.effect(
    'flags the rebuild when two members change pnpm-lock.yaml without a conflict, and not for one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectory({ prefix: 'notrecode-lockfile-shared-' })
        const body = Effect.gen(function* () {
          const { config, worktree } = yield* fixture(root)

          const one = yield* stageBatch({ config, root, branches: ['bump', 'docs'] })
          assert.strictEqual(one.exitCode, 0, one.stderr)
          assert.strictEqual(one.stdout.trim(), 'MEMBERS=bump docs LOCKFILE=0 LOCKWHY=')

          const two = yield* stageBatch({ config, root, branches: ['bump', 'node'] })
          assert.strictEqual(two.exitCode, 0, two.stderr)
          assert.strictEqual(two.stdout.trim(), 'MEMBERS=bump node LOCKFILE=1 LOCKWHY=changed by 2 lines')
          // The clean text merge is the broken lockfile: apps/c still resolves platform-node 4.1.7, which the bump removed.
          const merged = yield* fs.readFileString(`${worktree}/pnpm-lock.yaml`)
          assert.include(merged, nodeImporter)
          assert.include(merged, "'@effect/platform-node@4.2.1': {}")
          assert.notInclude(merged, "'@effect/platform-node@4.1.7'")
        })

        return yield* body.pipe(Effect.ensuring(fs.remove(root, { recursive: true }).pipe(Effect.ignore)))
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
