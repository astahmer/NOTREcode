import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `tooling/test-remote/worker.sh` runs one shard in a scratch snapshot: the sender's tracked files and nothing else — no
 * `.git`, no `.jj`, no `node_modules`. A test that asks the VCS for the tree (`tooling/cache` reads `git ls-files`,
 * `git status` and `git rev-parse HEAD`) answered `not a git repository` there, so it went red only on the worker and
 * every full run carried those phantom reds (2026-12-14). The worker now commits exactly the files it was sent, as its
 * own repository, and this drives the real script with a stub `node`/`pnpm`/`flock` so only the git step is under test.
 */
const script = 'tooling/test-remote/worker.sh'

/** What the fleet worker would print: `node -p` answers the fingerprint, and the shard prints vitest's own summary. */
const stubNode = [
  '#!/usr/bin/env bash',
  'if [ "$1" = "-p" ]; then echo v24.0.0; exit 0; fi',
  'case "$*" in',
  '  *vitest.mjs*) printf " Test Files  1 passed (1)\\n      Tests  1 passed (1)\\n"; exit 0 ;;',
  'esac',
  'exit 0',
  '',
].join('\n')

/** `--version` answers worker.sh's fingerprint, `install` writes nothing: the test is about the snapshot, not pnpm. */
const stubPnpm = ['#!/usr/bin/env bash', 'if [ "$1" = "--version" ]; then echo 12.0.0; fi', 'exit 0', ''].join('\n')

/** The script's locks are Linux's flock; macOS only reaches this step through a host that has it, so the test stubs it. */
const stubFlock = ['#!/usr/bin/env bash', 'exit 0', ''].join('\n')

const fixture = {
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'pnpm-workspace.yaml': 'packages: []\n',
  'package.json': '{"name":"fixture","private":true}\n',
  '.gitignore': 'node_modules\n',
  'packages/thing/package.json': '{"name":"thing","private":true}\n',
  'node_modules/thing/index.js': 'module.exports = 1\n',
} satisfies Record<string, string>

const runWorker = <A>(
  input: { readonly files?: Record<string, string>; readonly argv?: ReadonlyArray<string>; readonly git?: 'prepare' | 'failing' },
  body: (result: {
    readonly code: number
    readonly stdout: string
    readonly stderr: string
    readonly git: (args: ReadonlyArray<string>) => Effect.Effect<{ code: number; stdout: string }>
  }) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    // The child's PATH finds the script's own tools (`bash`, `git`, `sha256sum`, `tar`) and nothing the stubs shadow: a
    // runner whose PATH is thin left `spawn bash` with ENOENT on m1, and the shard failed to start there (2026-12-22).
    const searchPath = yield* Config.String('PATH').pipe(Config.withDefault('/usr/bin:/bin'))
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-worker-' })
    const workspace = path.join(root, 'workspace')
    const bin = path.join(root, 'bin')
    yield* fs.makeDirectory(workspace)
    yield* fs.makeDirectory(bin)
    for (const [name, content] of Object.entries({ ...fixture, ...input.files })) {
      const file = path.join(workspace, name)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, content)
    }
    for (const [name, content] of Object.entries({ node: stubNode, pnpm: stubPnpm, flock: stubFlock })) {
      const file = path.join(bin, name)
      yield* fs.writeFileString(file, content)
      yield* fs.chmod(file, 0o755)
    }
    if (input.git === 'failing') {
      const file = path.join(bin, 'git')
      yield* fs.writeFileString(file, '#!/usr/bin/env bash\nexit 128\n')
      yield* fs.chmod(file, 0o755)
    }
    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..')
    const spawn = (binary: string, args: ReadonlyArray<string>, cwd = workspace) =>
      spawner.spawn(
        ChildProcess.make(binary, args, {
          cwd,
          env: { HOME: path.join(root, 'home'), XDG_CACHE_HOME: path.join(root, 'cache'), PATH: `${bin}:${searchPath}` },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
    if (input.git === 'prepare') {
      const init = yield* spawn('git', ['init', '-q'])
      yield* init.exitCode
      const seed = yield* spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'seeded'])
      yield* seed.exitCode
    }
    const handle = yield* spawn('bash', [path.join(repoRoot, script), ...(input.argv ?? ['unit', '--shard=1/1'])])
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )
    /** `git <args>` in the workspace, read the way a test reads the tree it was given. Scoped and provided here so the
     * body only sees the plain answer. */
    const git = (args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* spawn('git', args)
          const [gitCode, out] = yield* Effect.all([reader.exitCode, Stream.mkString(Stream.decodeText(reader.stdout))], { concurrency: 'unbounded' })

          return { code: Number(gitCode), stdout: out }
        }),
      ).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
    return yield* body({ code: Number(code), stdout, stderr, git })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('test:remote worker snapshot', () => {
  it.effect(
    'commits the snapshot it was sent, so a test that reads the VCS has a repository to ask',
    () =>
      Effect.gen(function* () {
        yield* runWorker({}, result =>
          Effect.gen(function* () {
            assert.strictEqual(result.code, 0, result.stderr)
            assert.include(result.stderr, 'a scratch commit holds the tree')
            const head = yield* result.git(['rev-parse', 'HEAD'])
            assert.strictEqual(head.code, 0, 'the worker must leave a commit to read')
            const tracked = yield* result.git(['ls-files'])
            assert.include(tracked.stdout, 'pnpm-lock.yaml')
            assert.include(tracked.stdout, 'packages/thing/package.json')
            const status = yield* result.git(['status', '--porcelain'])
            assert.strictEqual(status.stdout.trim(), '', 'the scratch commit must hold the whole working tree')
            // The shard still ran: the commit is a step of the worker, not a replacement for it.
            assert.include(result.stdout, 'Test Files  1 passed')
          }),
        )
      }),
    60_000,
  )

  it.effect(
    'keeps the installed node_modules out of the commit even when the workspace does not ignore it',
    () =>
      Effect.gen(function* () {
        yield* runWorker({ files: { '.gitignore': 'dist\n' } }, result =>
          Effect.gen(function* () {
            assert.strictEqual(result.code, 0, result.stderr)
            const tracked = yield* result.git(['ls-files'])
            assert.notInclude(tracked.stdout, 'node_modules')
            assert.include(tracked.stdout, 'pnpm-lock.yaml')
          }),
        )
      }),
    60_000,
  )

  it.effect(
    'leaves an existing checkout alone: a snapshot that already has history is not rewritten',
    () =>
      Effect.gen(function* () {
        yield* runWorker({ git: 'prepare' }, result =>
          Effect.sync(() => {
            assert.strictEqual(result.code, 0, result.stderr)
            assert.include(result.stderr, 'the snapshot already is a git checkout')
            assert.notInclude(result.stderr, 'a scratch commit holds the tree')
          }),
        )
      }),
    60_000,
  )

  it.effect(
    'says so loudly when git cannot make the commit, and still runs the shard',
    () =>
      Effect.gen(function* () {
        yield* runWorker({ git: 'failing' }, result =>
          Effect.sync(() => {
            assert.strictEqual(result.code, 0, result.stderr)
            assert.include(result.stderr, 'a scratch git commit could not be made here')
            assert.include(result.stdout, 'Test Files  1 passed')
          }),
        )
      }),
    60_000,
  )
})
