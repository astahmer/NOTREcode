import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { PluginIndexBuild } from '../plugin-index-build.ts'

const root = new URL('../../../', import.meta.url)

const ProbeLine = Schema.fromJsonString(Schema.Unknown)
const Routes = Schema.Array(Schema.String)
const Loaded = Schema.Struct({ tableOnly: Schema.Array(Schema.String), loaded: Schema.Array(Schema.String) })
const decodeIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginIndexBuild.ReleaseIndex))

const byName = (left: string, right: string) => left.localeCompare(right)

const node = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make('node', [...options.args], { cwd: options.cwd, env: options.env, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/**
 * The boot-set check (plans/work/composition-from-profiles.md A22, VISION 118): `dist/plugin-index.json` records, per
 * command, the bundle files that command loads before its own code runs. Each command is loaded here from the built
 * bundle through the bundle's own loader table, in a process of its own, and the files Node loaded must be exactly the
 * recorded closure: a closure that names too few files is the short list a reader must never trust. A command whose
 * closure is `unknown` carries no list at all (the index Schema has none to read), so a reader can only boot the full
 * profile for it.
 */
describe('the release plugin index against the bundle it describes', () => {
  it.live(
    'loads each command of the bundle and finds exactly the files its recorded closure names',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-boot-set-' })
          const dist = path.join(scratch, 'dist')
          const built = yield* node({
            args: [path.join(project, 'apps/cli/build.ts'), '--no-binaries', '--no-web', '--out-dir', dist],
            cwd: project,
          })
          assert.strictEqual(built.exitCode, 0, built.stderr)
          const index = yield* decodeIndex(yield* fs.readFileString(path.join(dist, 'plugin-index.json')))

          const tables = (yield* fs.readDirectory(path.join(dist, 'chunks'))).filter(name => name.startsWith('contributed-loaders.gen-'))
          assert.strictEqual(tables.length, 1, 'the bundle has one chunk for the generated command loader table')
          const bundleUrl = (yield* path.toFileUrl(dist)).href
          const tableUrl = (yield* path.toFileUrl(path.join(dist, 'chunks', tables[0] ?? ''))).href

          const home = path.join(scratch, 'home')
          yield* fs.makeDirectory(home)
          const probe = (route: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const ran = yield* node({
                args: [path.join(project, 'tooling/composition/test/boot-set-probe.ts'), `${bundleUrl}/`, tableUrl, ...route],
                cwd: home,
                env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_LKG_ID: '' },
              })
              assert.strictEqual(ran.exitCode, 0, `probe ${route.join(' ')}: ${ran.stderr}`)
              const line = ran.stdout.split('\n').find(text => text.startsWith('boot-set\t'))
              assert.isDefined(line, `probe ${route.join(' ')} printed no boot-set line: ${ran.stdout}`)
              return yield* Schema.decodeUnknownEffect(ProbeLine)(line?.slice('boot-set\t'.length) ?? '')
            })

          const routes = yield* Effect.flatMap(probe([]), Schema.decodeUnknownEffect(Routes))
          assert.deepStrictEqual(
            index.commands.map(row => row.command).sort(byName),
            [...routes].sort(byName),
            'the index names a command the bundle does not route, or misses one',
          )

          const known = index.commands.flatMap(row => (row.closure.status === 'known' ? [{ command: row.command, chunks: row.closure.chunks }] : []))
          assert.isNotEmpty(known, 'the bundle has no command with a known closure')
          const differences = yield* Effect.forEach(
            known,
            row =>
              Effect.gen(function* () {
                const run = yield* Effect.flatMap(probe([row.command]), Schema.decodeUnknownEffect(Loaded))
                const loaded = new Set([...run.tableOnly, ...run.loaded])
                // The loader table chunk is what the CLI already holds when it picks a command; it is in no closure.
                for (const file of run.tableOnly) if (!row.chunks.includes(file)) loaded.delete(file)
                const recorded = new Set(row.chunks)
                const unrecorded = [...loaded].filter(file => !recorded.has(file)).sort(byName)
                const unloaded = row.chunks.filter(file => !loaded.has(file))

                return unrecorded.length === 0 && unloaded.length === 0
                  ? []
                  : [`${row.command}: loads ${unrecorded.join(', ') || 'nothing'} unrecorded; never loads ${unloaded.join(', ') || 'nothing'} recorded`]
              }),
            { concurrency: 8 },
          )
          assert.deepStrictEqual(differences.flat(), [], 'a command loads files its recorded closure does not name, or the closure names files it never loads')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Bundles every plugin with rolldown, then starts one Node process per command.
    240_000,
  )
})
