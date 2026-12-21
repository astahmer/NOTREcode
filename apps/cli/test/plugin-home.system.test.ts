import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const root = new URL('../../../', import.meta.url)

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd: options.cwd, env: options.env, extendEnv: true }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode }
      }),
    )
  })

/**
 * The plugin a user drops in: it imports only the public API the plugin-author guide declares as peers of a plugin
 * (`@notrecode/kernel`, `@notrecode/mcp`, `@notrecode/runtime`, `effect`), which the installation provides from its own
 * copies. `PluginControl` proves the runtime copy is the running installation's, not a second install beside the file.
 */
const pluginSource = `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Schema } from 'effect'

const greet = defineOperation({
  id: 'greet.say',
  kind: 'query',
  description: 'Greets someone by name. Read-only.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'greet',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.gen(function* () {
    const control = yield* Effect.serviceOption(PluginControl)
    const from = Option.isSome(control) ? 'the installation' : 'nowhere'
    return [
      contribute(greet).impl({ name: 'greet', run: input => Effect.succeed({ text: 'hi ' + input.name + ' from ' + from }) }),
      exposeTools({ name: 'greet', entries: [{ _tag: 'Tool', operation: 'greet.say' }] }),
    ]
  }),
})
`

describe('a plugin dropped in the installation home', () => {
  it.live(
    'its public-API imports resolve under the built bundle and the compiled binary: `notre tools` lists it and `notre ops run` calls it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = yield* path.fromFileUrl(root)
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-plugin-home-' })
          const dist = path.join(scratch, 'dist')
          // The real build artifact, not the sources: a plugin file's imports resolved through the repo only before.
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--no-web', '--out-dir', dist], { cwd: project, env: {} })
          assert.strictEqual(built.exitCode, 0, built.stderr)

          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'project')
          yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
          yield* fs.makeDirectory(work)
          yield* fs.writeFileString(path.join(home, 'plugins', 'greet.plugin.ts'), pluginSource)
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: work, NOTRECODE_SHARED_SERVER: 'off' }

          const sees = (command: string, base: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              // `notre tools` prints one page of the sorted ids; `--query` reaches the plugin's namespace on any page.
              const listed = yield* run(command, [...base, 'tools', '--query', 'greet.'], { cwd: work, env })
              assert.strictEqual(listed.exitCode, 0, `${command} tools: ${listed.stderr}`)
              assert.include(listed.stdout, 'greet.say', 'the dropped-in plugin is not among the tools')
              assert.notInclude(listed.stderr, 'plugin files were not loaded', 'the plugin host refused the file')
              const called = yield* run(command, [...base, 'ops', 'run', 'greet.say', '{"name":"Ada"}', '--json'], { cwd: work, env })
              assert.strictEqual(called.exitCode, 0, `${command} ops run: ${called.stderr}`)
              assert.deepStrictEqual(JSON.parse(called.stdout), { text: 'hi Ada from the installation' })
            })

          yield* sees(globalThis.process.execPath, [path.join(dist, 'notre.mjs')])
          // The same bundle Bun compiles is what the binary embeds; `notre-bun-bytecode` is absent when bun is not on PATH.
          const binary = path.join(dist, 'notre-bun-bytecode')
          if (yield* fs.exists(binary)) yield* sees(binary, [])
          else yield* Effect.logWarning('bun is not on PATH, so the compiled binary was not built: this run checked the Node bundle only')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Builds the whole CLI with rolldown and Bun, then boots it four times.
    240_000,
  )
})
