import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { buildCoreBundle } from '../core-bundle.ts'
import { readDistribution } from '../distribution.ts'

/**
 * plans/work/cli-core-split.md C1: the set the release binary carries (S1 bootstrap + S15 offline set + what
 * `core-split.allow.json` still carries) boots with every other plugin package missing. The forged bundle leaves their
 * runtime code external and runs from a scratch directory with no `node_modules`, so each one is exactly a plugin that is
 * not installed (golden rule 18: scratch home, scratch working directory).
 */
const AllowFile = Schema.fromJsonString(Schema.Struct({ binary: Schema.Array(Schema.Struct({ package: Schema.String })) }))

describe('a core-only build', () => {
  // reason: bundles the CLI with rolldown (3.5 s on wsl-box), then boots it five times; a loaded host takes several times that
  it.live(
    'boots, explains itself and names a plugin it does not ship',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const distribution = yield* readDistribution({ root })
        const carried = (yield* fs
          .readFileString(path.join(root, 'tooling/composition/core-split.allow.json'))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(AllowFile)))).binary
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-core-boot-' })
        const keep = new Set([...distribution.bootstrap, ...distribution.offline, ...carried.map(entry => entry.package)])
        const bundle = yield* buildCoreBundle({ root, outDir: path.join(scratch, 'dist'), keep, contracts: true })
        assert.deepStrictEqual(bundle.staticOutside, [], 'the bundle agrees with core-split.test.ts: no kept module imports a missing plugin statically')
        assert.isAbove(bundle.outside.length, 50, 'most plugin packages are missing from this build')

        yield* fs.makeDirectory(path.join(scratch, 'cwd'))
        const notre = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make(globalThis.process.execPath, [path.join(scratch, 'dist', 'notre.mjs'), ...args], {
                  cwd: path.join(scratch, 'cwd'),
                  env: { NOTRECODE_HOME: path.join(scratch, 'home'), NO_COLOR: '1' },
                  extendEnv: true,
                  stdin: 'ignore',
                }),
              )
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
                { concurrency: 'unbounded' },
              )

              return { stdout, stderr, exitCode: Number(exitCode), all: `${stdout}\n${stderr}` }
            }),
          )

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
        const generated = yield* notre(['goals', 'list'])
        assert.notStrictEqual(generated.exitCode, 0, generated.all)
        assert.include(generated.stderr, 'the goals plugin is not installed in this build of notre')
        assert.notInclude(generated.all, 'plugins enable goals')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )
})
