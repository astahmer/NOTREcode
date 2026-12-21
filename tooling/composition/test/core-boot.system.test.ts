import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { buildCoreBundle } from '../core-bundle.ts'
import { readDistribution, type Distribution } from '../distribution.ts'

/**
 * plans/work/cli-core-split.md C1: the set the release binary carries (S1 bootstrap + S15 offline set + what
 * `core-split.allow.json` still carries) boots with every other plugin package missing, and so does the bootstrap alone
 * (S1 + what it still carries). The forged bundle leaves their runtime code external and runs from a scratch directory
 * with no `node_modules`, so each one is exactly a plugin that is not installed (golden rule 18: scratch home, scratch
 * working directory).
 */
const Carried = Schema.Array(Schema.Struct({ package: Schema.String }))
const AllowFile = Schema.fromJsonString(Schema.Struct({ bootstrap: Carried, binary: Carried }))

/** Copies a pty to stdout, so a terminal UI draws as it does for a person; it ends with its CLI. */
const ptyRunner = [
  'import os, pty, sys',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  '    os.execv(sys.argv[1], sys.argv[1:])',
  'while True:',
  '    try:',
  '        data = os.read(fd, 65536)',
  '    except OSError:',
  '        break',
  '    if not data:',
  '        break',
  '    os.write(1, data)',
].join('\n')

/** A core-only bundle keeping what `keep` picks, built into a scratch directory, and its CLI run from there. */
const coreBuild = Effect.fn('core build')(function* (
  keep: (sets: { readonly distribution: Distribution; readonly allow: typeof AllowFile.Type }) => ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
  const distribution = yield* readDistribution({ root })
  const allow = yield* fs
    .readFileString(path.join(root, 'tooling/composition/core-split.allow.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(AllowFile)))
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-core-boot-' })
  const bundle = yield* buildCoreBundle({ root, outDir: path.join(scratch, 'dist'), keep: new Set(keep({ distribution, allow })), contracts: true })
  yield* fs.makeDirectory(path.join(scratch, 'cwd'))
  const entry = path.join(scratch, 'dist', 'notre.mjs')
  const options = { cwd: path.join(scratch, 'cwd'), env: { NOTRECODE_HOME: path.join(scratch, 'home'), NO_COLOR: '1' }, extendEnv: true }

  const notre = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make(globalThis.process.execPath, [entry, ...args], { ...options, stdin: 'ignore' }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode), all: `${stdout}\n${stderr}` }
      }),
    )

  /** Starts a long-lived surface, writes `input` and keeps stdin open, and answers what it printed once `until` matches; the scope stops it. */
  const surface = (surfaceOptions: { readonly args: ReadonlyArray<string>; readonly until: RegExp; readonly input?: string; readonly pty?: boolean }) =>
    Effect.gen(function* () {
      const node = globalThis.process.execPath
      // In process: a surface that started the shared server would leave it running past the scope.
      const surfaceProcess = {
        ...options,
        env: { ...options.env, NOTRECODE_SHARED_SERVER: 'off', TERM: 'xterm-256color' },
        stdin: 'pipe',
        killSignal: 'SIGTERM',
      } as const
      const child = yield* spawner.spawn(
        surfaceOptions.pty === true
          ? ChildProcess.make('python3', ['-B', '-c', ptyRunner, node, entry, ...surfaceOptions.args], surfaceProcess)
          : ChildProcess.make(node, [entry, ...surfaceOptions.args], surfaceProcess),
      )
      const output = yield* Ref.make('')
      yield* Stream.concat(Stream.make(new TextEncoder().encode(surfaceOptions.input ?? '')), Stream.never).pipe(Stream.run(child.stdin), Effect.forkScoped)
      for (const stream of [child.stdout, child.stderr])
        yield* stream.pipe(
          Stream.decodeText(),
          Stream.runForEach(text => Ref.update(output, current => current + text)),
          Effect.forkScoped,
        )
      const seen = yield* Ref.get(output).pipe(
        Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: text => surfaceOptions.until.test(text) }),
        Effect.timeoutOption('60 seconds'),
      )
      if (Option.isNone(seen))
        return assert.fail(`notre ${surfaceOptions.args.join(' ')} never printed ${surfaceOptions.until}; saw: ${(yield* Ref.get(output)).slice(-2000)}`)

      return seen.value
    })

  return { bundle, notre, surface }
})

describe('a core-only build', () => {
  // reason: bundles the CLI with rolldown (3.5 s on wsl-box), then boots it five times; a loaded host takes several times that
  it.live(
    'boots, explains itself and names a plugin it does not ship',
    () =>
      Effect.gen(function* () {
        const { bundle, notre } = yield* coreBuild(sets => [
          ...sets.distribution.bootstrap,
          ...sets.distribution.offline,
          ...sets.allow.binary.map(entry => entry.package),
        ])
        assert.deepStrictEqual(bundle.staticOutside, [], 'the bundle agrees with core-split.test.ts: no kept module imports a missing plugin statically')
        assert.isAbove(bundle.outside.length, 50, 'most plugin packages are missing from this build')

        const help = yield* notre(['--help'])
        assert.strictEqual(help.exitCode, 0, help.all)
        assert.include(help.stdout, 'USAGE')

        const doctor = yield* notre(['doctor'])
        assert.strictEqual(doctor.exitCode, 0, doctor.all)
        assert.notInclude(doctor.all, 'Cannot find package')

        const plugins = yield* notre(['plugins', 'list'])
        assert.strictEqual(plugins.exitCode, 0, plugins.all)
        assert.match(plugins.stdout, /threads\s+builtin\s+\S+\s+enabled/u)

        const typo = yield* notre(['pluginz'])
        assert.include(typo.stderr, 'Did you mean notre plugins?')

        const missing = yield* notre(['budgets', 'status'])
        assert.include(missing.stderr, 'the budgets plugin is not installed in this build of notre (@notrecode/budgets is missing)')

        assert.match(plugins.stdout, /triggers\s+builtin\s+\S+\s+not installed/u)
        assert.match(plugins.stdout, /goals\s+builtin\s+\S+\s+not installed/u, 'a plugin the build carries no entry for is listed too')
        const generated = yield* notre(['goals', 'list'])
        assert.notStrictEqual(generated.exitCode, 0, generated.all)
        assert.include(generated.stderr, 'the goals plugin is not installed in this build of notre')
        assert.notInclude(generated.all, 'plugins enable goals')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )

  // reason: bundles the CLI with rolldown (3.5 s on wsl-box), then boots the MCP server, the web server and the TUI
  it.live(
    'MCP, the web server and the TUI boot with only the bootstrap set',
    () =>
      Effect.gen(function* () {
        const { notre, surface } = yield* coreBuild(sets => [...sets.distribution.bootstrap, ...sets.allow.bootstrap.map(entry => entry.package)])

        const doctor = yield* notre(['doctor'])
        assert.strictEqual(doctor.exitCode, 0, doctor.all)

        const initialize = {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'core-boot', version: '1' } },
        }
        const requests = [initialize, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]
        const mcp = yield* Effect.scoped(
          surface({ args: ['mcp', 'serve'], input: requests.map(request => `${JSON.stringify(request)}\n`).join(''), until: /"id":2,"result":\{"tools":\[/u }),
        )
        assert.include(mcp, '"name":"threads.list"')

        const health = yield* Effect.scoped(
          Effect.gen(function* () {
            const printed = yield* surface({ args: ['serve', '--port', '0', '--no-hot', '--json'], until: /"url":"http[^"]+"/u })
            const url = /"url":"(?<url>http[^"]+)"/u.exec(printed)?.groups?.url ?? ''
            return yield* Effect.promise(() => fetch(`${url}/health`).then(response => response.status))
          }),
        )
        assert.strictEqual(health, 200)

        yield* Effect.scoped(surface({ args: ['tui', '--color', 'none'], pty: true, until: /● idle/u }))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000,
  )
})
