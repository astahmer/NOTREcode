import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { PluginIndexBuild } from '../../../tooling/composition/plugin-index-build.ts'
import { contributedLoaders } from '../src/contributed-loaders.gen.ts'

/**
 * `dist/plugin-index.json` is the release half of the plugin index the shipped build writes beside its bundle
 * (plans/work/composition-from-profiles.md §2.2). This reads the one a real `apps/cli/build.ts` wrote, so a build that
 * loses a built-in entry's chunk or ships a command with no closure fails here rather than in a release.
 */
const root = new URL('../../../', import.meta.url)

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

describe('the plugin index the CLI build writes', () => {
  it.live(
    'names a chunk beside the bundle for every built-in entry it embeds, and a known closure for every command',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-release-index-' })
          const dist = path.join(scratch, 'dist')
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--no-binaries', '--no-web'], { cwd: project })
          assert.strictEqual(built.exitCode, 0, `the CLI build failed:\n${built.stdout}\n${built.stderr}`)

          const index = Schema.decodeUnknownSync(Schema.fromJsonString(PluginIndexBuild.ReleaseIndex))(
            yield* fs.readFileString(path.join(dist, 'plugin-index.json')),
          )
          assert.includeMembers(
            index.entries.map(entry => entry.package),
            ['@notrecode/threads', '@notrecode/processes', '@notrecode/tools-core'],
          )
          for (const entry of index.entries) {
            assert.isNotNull(entry.chunk, `${entry.package} has no chunk`)
            if (entry.chunk !== null) assert.isTrue(yield* fs.exists(path.join(dist, entry.chunk)), `${entry.chunk} is in plugin-index.json but not in dist/`)
          }

          assert.deepStrictEqual(
            index.commands.map(row => row.command),
            [...contributedLoaders.keys()],
          )
          const unknown = index.commands.filter(row => row.closure.status === 'unknown')
          assert.deepStrictEqual(unknown, [], 'every shipped command resolves to a chunk')
          // A command's closure always carries its own package: the plugin that declared it. `packages` names plugins only, so
          // `notre tui`, which the terminal app's own manifest declares, has none of its own to carry.
          const app = '@notrecode/tui'
          assert.deepStrictEqual(
            index.commands.filter(row => row.package === app).map(row => row.command),
            ['tui'],
            'one command is an app’s, every other one a plugin’s',
          )
          for (const row of index.commands)
            if (row.package !== app && row.closure.status === 'known') assert.include(row.closure.packages, row.package, `notre ${row.command}`)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One real rolldown build of the CLI (about 2 s on an M4, more on a loaded CI runner).
    60_000,
  )
})
