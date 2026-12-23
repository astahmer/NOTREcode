import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { version as cliVersion } from '../src/version.ts'

const root = new URL('../../../', import.meta.url)

/** The built CLI under `node`: the claim is about the artifact, so this names the executable and nothing more. */
const node = (args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env: Record<string, string> }) =>
  runChild({ command: 'node', args, cwd: options.cwd, env: options.env })

/** Matches `import{…}from"./x.mjs"`, `import"./x.mjs"` and `export{…}from"./x.mjs"`, not `import(`./x.mjs`)`. */
const staticImport = /(?:import|export)\s*(?:[\w$*{},\s]*?from\s*)?["'`](\.\/[^"'`]+)["'`]/g

/** The chunk files of a build: `.builds` and `.current` beside them are the dist swap's own records, not chunks. */
const chunkFiles = (chunks: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(chunks)

    return names.filter(name => !name.startsWith('.'))
  })

/** The chunk files `entry` loads eagerly (its static import closure), by name; dynamic imports stay out. */
const eagerChunks = (options: { readonly chunks: string; readonly entry: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* chunkFiles(options.chunks)
    const sources = yield* Effect.forEach(names, name => Effect.map(fs.readFileString(path.join(options.chunks, name)), text => [name, text] as const), {
      concurrency: 'unbounded',
    })

    const importsOf = new Map(sources.map(([name, text]) => [name, [...text.matchAll(staticImport)].map(match => path.basename(match[1] ?? ''))]))
    const seen = new Set<string>()
    const queue = [options.entry]
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (seen.has(name)) continue
      seen.add(name)
      queue.push(...(importsOf.get(name) ?? []))
    }
    return [...seen]
  })

describe('notre bundle', () => {
  it.live(
    'builds dist/notre.mjs, runs `ops --json` from it, and keeps plugin-load warnings on stderr',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = yield* path.fromFileUrl(root)
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-bundle-' })
          // The test owns its bundle (`--out-dir`), so it never races another build writing `apps/cli/dist`.
          const dist = path.join(home, 'dist')

          const built = yield* node([path.join(project, 'apps/cli/build.ts'), '--out-dir', dist], { cwd: project, env: {} })
          assert.strictEqual(built.exitCode, 0, built.stderr)
          assert.isTrue(yield* fs.exists(path.join(dist, 'notre.mjs')))
          assert.isTrue(yield* fs.exists(path.join(dist, 'chunks')), 'dynamic imports are separate chunks, so lazy commands stay lazy')

          // Every kernel command loads the profile chunk: the runs engine's state machine (XState) loads only with the runs
          // built-in. The fetch client is checked by content below: its chunk name said `contracts-*` while the profile still
          // loaded it, so a name is no proof it stays out of the boot.
          const profile = (yield* fs.readDirectory(path.join(dist, 'chunks'))).find(name => name.startsWith('profile-'))
          assert.isDefined(profile, 'the profile is its own chunk')
          const eager = yield* eagerChunks({ chunks: path.join(dist, 'chunks'), entry: profile ?? '' })
          assert.deepStrictEqual(
            eager.filter(name => name.startsWith('xstate')),
            [],
            'the profile chunk loads XState eagerly',
          )

          // Provider SDKs, the HTML parser and the YAML parser load on first use, never at boot (plans/03-harness.md
          // "Performance budgets"): the chunk holding each marker stays out of the static closure of its caller's chunk.
          const chunksDir = path.join(dist, 'chunks')
          const texts = yield* Effect.forEach(
            yield* chunkFiles(chunksDir),
            name => Effect.map(fs.readFileString(path.join(chunksDir, name)), text => [name, text] as const),
            { concurrency: 'unbounded' },
          )
          const holding = (marker: string) => texts.filter(([, text]) => text.includes(marker)).map(([name]) => name)
          const lazyDependencies = [
            { callers: [profile ?? ''], marker: 'anthropic-version', what: '@effect/ai-anthropic' },
            { callers: [profile ?? ''], marker: 'api.openai.com', what: '@effect/ai-openai' },
            { callers: holding('html.duckduckgo.com'), marker: 'eof-in-tag', what: 'parse5 from web.search' },
            { callers: holding('plugins.builtin.web-tools.config.fetch'), marker: 'eof-in-tag', what: 'parse5 from web.fetch' },
            { callers: holding('notrecode.composition'), marker: 'YAMLMap', what: 'yaml from compositions' },
            // A capability entry reaches its plugin through `load`, so the profile imports the settings Schemas only.
            { callers: [profile ?? ''], marker: 'Check the account plugin, or configure models.accounts.', what: '@notrecode/models from the profile' },
            { callers: [profile ?? ''], marker: 'The planning turn is still running: wait for its plan', what: '@notrecode/agent-loop from the profile' },
            { callers: [profile ?? ''], marker: 'process-environment', what: '@notrecode/tools-core from the profile' },
            { callers: [profile ?? ''], marker: 'NOTRECODE_PORT_', what: '@notrecode/workspace from the profile' },
            // `@effect/platform-node/NodeHttpServer` imports the fetch client as a namespace for its test layer, so a static
            // import of that module anywhere in the boot drags it in; `transport/node-server.ts` imports it on demand.
            { callers: [profile ?? ''], marker: 'effect/http/FetchHttpClient/Fetch', what: 'the fetch client from @effect/platform-node NodeHttpServer' },
          ]
          for (const dependency of lazyDependencies) {
            assert.isNotEmpty(dependency.callers, `no chunk holds the caller of ${dependency.what}; pick a new caller marker`)
            assert.isNotEmpty(holding(dependency.marker), `no chunk holds ${dependency.what}; pick a new marker`)
            const eager = new Set((yield* Effect.forEach(dependency.callers, entry => eagerChunks({ chunks: chunksDir, entry }))).flat())
            assert.deepStrictEqual(
              holding(dependency.marker).filter(name => eager.has(name)),
              [],
              `${dependency.what} loads at boot`,
            )
          }

          // The shebang is the only place the V8 young-generation cap can be set: `v8.setFlagsFromString` at runtime does not
          // shrink an already-created new space (measured: it stays at its cap). The build copies the entry's shebang there.
          assert.strictEqual(
            (yield* fs.readFileString(path.join(dist, 'notre.mjs'))).split('\n')[0],
            '#!/usr/bin/env -S node --max-semi-space-size=2 --heap-growing-percent=50 --memory-saver-mode',
            'the bundle caps the V8 young generation (plans/03-harness.md Performance budgets)',
          )

          // `--version` loads no chunk: `notre.mjs` imports the build's own entry and nothing else, that entry imports none
          // statically, and the two answer it alone, without `chunks/`.
          const launcher = yield* fs.readFileString(path.join(dist, 'notre.mjs'))
          const [own = '', ...others] = Array.from(launcher.matchAll(staticImport), match => path.basename(match[1] ?? ''))
          assert.match(own, /^notre-[\w-]+\.mjs$/u)
          assert.deepStrictEqual(others, [], '`notre.mjs` imports more than its own entry')
          const entry = yield* fs.readFileString(path.join(dist, own))
          assert.deepStrictEqual([...entry.matchAll(staticImport)], [], 'the entry imports a chunk eagerly')
          const alone = path.join(home, 'entry-alone')
          yield* fs.makeDirectory(alone)
          for (const file of ['notre.mjs', own]) yield* fs.copyFile(path.join(dist, file), path.join(alone, file))
          const version = yield* node([path.join(alone, 'notre.mjs'), '--version'], { cwd: alone, env: { NOTRECODE_HOME: home } })
          assert.strictEqual(version.stderr, '')
          assert.strictEqual(version.exitCode, ChildProcessSpawner.ExitCode(0))
          assert.match(
            version.stdout,
            new RegExp(`^notre ${cliVersion} \\(source [0-9a-f]{12}\\)\\n$`, 'u'),
            'the entry answers --version with the commit it was built from',
          )

          const ran = yield* node([path.join(dist, 'notre.mjs'), 'ops', '--json'], {
            cwd: project,
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project },
          })
          assert.strictEqual(ran.exitCode, 0, ran.stderr)
          assert.include(ran.stdout, '"id": "threads.create"')
          assert.include(ran.stdout, '"id": "runs.start"')
          assert.include(ran.stdout, '"id": "agent.run"')

          // A plugin file that does not parse makes the plugin host keep the previous generation and the runtime log a
          // warning. Diagnostics belong on stderr: stdout is the command's result, so JSON stays decodable.
          const pluginHome = path.join(home, 'with-broken-plugin')
          yield* fs.makeDirectory(path.join(pluginHome, 'plugins'), { recursive: true })
          yield* fs.writeFileString(path.join(pluginHome, 'plugins', 'broken.plugin.ts'), 'export default {\n')
          const brokenEnv = { NOTRECODE_HOME: pluginHome, NOTRECODE_PROJECT: project }
          const Listed = Schema.Array(Schema.Struct({ id: Schema.String }))

          const ops = yield* node([path.join(dist, 'notre.mjs'), 'ops', '--json'], { cwd: project, env: brokenEnv })
          assert.strictEqual(ops.exitCode, 0, ops.stderr)
          const registry = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(ops.stdout)
          assert.include(
            registry.map(operation => operation.id),
            'threads.create',
          )

          // The command that boots the plugin host: its result is JSON, its warning is a stderr diagnostic.
          const listed = yield* node([path.join(dist, 'notre.mjs'), 'op', 'run', 'threads.list'], { cwd: project, env: brokenEnv })
          assert.strictEqual(listed.exitCode, 0, listed.stderr)
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Unknown) })))(listed.stdout)
          assert.notInclude(listed.stdout, 'plugin files were not loaded')
          assert.include(listed.stderr, 'plugin files were not loaded')
          assert.include(listed.stderr, 'Fix the plugin file')

          // Dogfooding F17: the bundle's `notre ps` waited 15 s for a supervisor it could not start, then pointed at a log
          // nobody wrote. The bundle now re-enters its own entry as `__supervisor` (bundle-processes.system.test.ts runs a
          // process through a copied bundle); a read still answers the empty table, and the supervisor it starts stops here.
          const psEnv = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project }
          const ps = yield* node([path.join(dist, 'notre.mjs'), 'ps'], { cwd: project, env: psEnv })
          assert.strictEqual(ps.exitCode, 0, ps.stderr)
          assert.include(ps.stdout, 'no processes yet')
          const psJson = yield* node([path.join(dist, 'notre.mjs'), 'ps', '--json'], { cwd: project, env: psEnv })
          assert.strictEqual(psJson.exitCode, 0, psJson.stderr)
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)))(psJson.stdout)
          const stoppedSupervisor = yield* node([path.join(dist, 'notre.mjs'), 'processes', 'shutdown', '--yes', '--json'], { cwd: project, env: psEnv })
          assert.strictEqual(stoppedSupervisor.exitCode, 0, stoppedSupervisor.stderr)

          // Dogfooding ([verification/README.md](../../../verification/README.md#dogfooding-a-pass)): `notre backlog start` answered a run id, exited, and `notre runs show` then said
          // "no run": without `wait` the turn is forked into the one-shot process, which ends before the run is recorded.
          const backlogHome = path.join(home, 'with-backlog')
          yield* fs.makeDirectory(backlogHome)
          yield* fs.writeFileString(path.join(backlogHome, 'config.json'), JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } } }))
          yield* fs.writeFileString(path.join(backlogHome, 'turns.json'), JSON.stringify([{ text: ['Done.'] }]))
          const backlogEnv = { NOTRECODE_HOME: backlogHome, NOTRECODE_PROJECT: backlogHome, NOTRECODE_SCRIPTED_MODEL: path.join(backlogHome, 'turns.json') }
          const created = yield* node([path.join(dist, 'notre.mjs'), 'backlog', 'create', '--title', 'Dogfood a start', '--json'], {
            cwd: backlogHome,
            env: backlogEnv,
          })
          assert.strictEqual(created.exitCode, 0, created.stderr)
          const item = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created.stdout)
          const started = yield* node([path.join(dist, 'notre.mjs'), 'backlog', 'start', item.id, '--model', 'scripted/default', '--json'], {
            cwd: backlogHome,
            env: backlogEnv,
          })
          assert.strictEqual(started.exitCode, 0, started.stderr)
          const start = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ runId: Schema.String })))(started.stdout)
          const shown = yield* node([path.join(dist, 'notre.mjs'), 'runs', 'show', start.runId, '--json'], { cwd: backlogHome, env: backlogEnv })
          assert.strictEqual(shown.exitCode, 0, shown.stderr)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Bundles every plugin with rolldown, then starts seven Node processes.
    120_000,
  )
})
