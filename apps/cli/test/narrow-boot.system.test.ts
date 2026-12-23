import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { writeFixtureHome } from '../../../plugins/sessions/test/fixtures.ts'

const root = new URL('../../../', import.meta.url)

const node = (args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env: Record<string, string> }) =>
  runChild({ command: 'node', args, cwd: options.cwd, env: options.env })

/** What V8 writes per process under `NODE_V8_COVERAGE`: one entry per script it compiled, so every chunk the run loaded. */
const Coverage = Schema.fromJsonString(Schema.Struct({ result: Schema.Array(Schema.Struct({ url: Schema.String })) }))

describe('narrowed query boot from the bundle', () => {
  it.live(
    '`threads list` loads only the chunks of its plan’s built-ins, `threads new` every one, `--version` and `help` boot none, and the manifest stays as written',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const fs = yield* FileSystem.FileSystem
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-narrow-bundle-' })
          const dist = yield* cliBundle

          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'project')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: work, NOTRECODE_SHARED_SERVER: 'off' }
          const notre = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
            Effect.tap(node([path.join(dist, 'notre.mjs'), ...args], { cwd: work, env: { ...env, ...extra } }), ran =>
              Effect.sync(() => assert.strictEqual(ran.exitCode, 0, `notre ${args.join(' ')}: ${ran.stderr}`)),
            )
          /** The chunk names one run loaded, read from its V8 coverage. */
          const loadedBy = (args: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const coverage = yield* fs.makeTempDirectoryScoped({ directory: scratch, prefix: 'coverage-' })
              const ran = yield* notre(args, { NODE_V8_COVERAGE: coverage })
              const files = yield* fs.readDirectory(coverage)
              const reports = yield* Effect.forEach(files, file =>
                Effect.flatMap(fs.readFileString(path.join(coverage, file)), Schema.decodeUnknownEffect(Coverage)),
              )

              const chunks = new Set(
                reports
                  .flatMap(report => report.result.map(script => script.url))
                  .filter(url => url.includes('/chunks/'))
                  .map(url => path.basename(url)),
              )
              return { ran, chunks }
            })

          // The participants built-in is on by default and plays no part in `threads.list`'s plan.
          const chunks = path.join(dist, 'chunks')
          // `.builds` is the folder of earlier builds' compile caches (471f4e0ea), not a chunk.
          const names = (yield* fs.readDirectory(chunks)).filter(name => !name.startsWith('.'))
          const holding = yield* Effect.filter(names, name =>
            Effect.map(fs.readFileString(path.join(chunks, name)), text => text.includes('Split the page, or read one profile with participants.get.')),
          )
          assert.lengthOf(holding, 1, 'one chunk holds the participants plugin; pick a new marker')
          const participants = holding[0] ?? ''
          const shareRoutes = yield* Effect.filter(names, name =>
            Effect.map(fs.readFileString(path.join(chunks, name)), text => text.includes('share links are GET pages')),
          )
          assert.lengthOf(shareRoutes, 1, 'one chunk holds the server share route; pick a new marker')

          // The first read of an untouched installation: the shipped command table already names this command and the
          // entries its query boots, so the read dispatches on it and boots nothing else. It used to boot every built-in
          // first, only to write the manifest it needed to learn a list it already had.
          const manifests = path.join(home, 'cache', 'cli-commands')
          const first = yield* loadedBy(['threads', 'list'])
          assert.include(first.ran.stdout, 'no threads yet')
          assert.isFalse(first.chunks.has(participants), 'the first read on a fresh installation booted the participants built-in')
          assert.isFalse(yield* fs.exists(manifests), 'a read wrote the command manifest')

          // A write nobody compared boots every built-in, also one its plan does not name.
          const created = yield* loadedBy(['threads', 'new', 'Narrowed boot', '--json'])
          assert.isTrue(created.chunks.has(participants), 'threads new left the participants built-in out')

          // The session archive reads threads by id, outside any plan: a boot narrowed to `sessions` answered "no sessions
          // matched" for this very thread, and stopped an import after it began.
          // `CODEX_HOME` is named too: a machine that sets it would have its own sessions read instead of the fixture's.
          yield* writeFixtureHome(home)
          const archive = (args: ReadonlyArray<string>) => notre(['sessions', ...args], { HOME: home, CODEX_HOME: path.join(home, '.codex') })
          assert.match((yield* archive(['search', 'narrowed boot'])).stdout, /^notrecode:\S+\t.*\tNarrowed boot$/m)
          yield* archive(['enable', 'codex'])
          yield* archive(['index', '--source', 'codex'])
          assert.match((yield* archive(['import', 'codex:codex-1'])).stdout, /^imported codex:codex-1 as thread \S+: /m)

          // The names on the contracts hold everything these commands look up: none had to start over on every built-in.
          assert.isFalse(yield* fs.exists(path.join(home, 'cache', 'cli-boot-widened.json')), 'a sessions command looked up an operation it does not name')

          yield* notre(['ops', 'exposed', '--refresh'])
          const manifestFile = path.join(manifests, (yield* fs.readDirectory(manifests))[0] ?? '')
          const manifestBefore = yield* fs.readFileString(manifestFile)
          const listed = yield* loadedBy(['threads', 'list'])
          assert.include(listed.ran.stdout, 'Narrowed boot')
          for (const adapter of [
            { name: 'child process spawner', marker: 'The shell option cannot be combined with arguments' },
            { name: 'interactive terminal', marker: 'Failed to write prompt to stdout' },
          ]) {
            const implementations = yield* Effect.filter(names, name =>
              Effect.map(fs.readFileString(path.join(chunks, name)), text => text.includes(adapter.marker)),
            )
            assert.isNotEmpty(implementations, `no chunk holds the ${adapter.name}; pick a new marker`)
            assert.deepStrictEqual(
              implementations.filter(name => listed.chunks.has(name)),
              [],
              `threads list loaded the ${adapter.name}`,
            )
          }
          assert.isFalse(listed.chunks.has(participants), 'threads list booted the participants built-in')
          assert.isFalse(listed.chunks.has(shareRoutes[0] ?? ''), 'threads list loaded server-only routes')
          assert.strictEqual(yield* fs.readFileString(manifestFile), manifestBefore, 'a narrowed boot never rewrites the manifest')

          const status = yield* loadedBy(['status'])
          // The block opens with its verdict; `Installation` is the first section every profile prints.
          assert.include(status.ran.stdout, 'Installation')
          const generatedMachinery = yield* Effect.filter(names, name =>
            Effect.map(fs.readFileString(path.join(chunks, name)), text => text.includes('Set by --yes.') || text.includes('cli manifest refresh')),
          )
          assert.isNotEmpty(generatedMachinery, 'the bundle holds the generated schema and manifest modules')
          assert.deepStrictEqual(
            generatedMachinery.filter(name => status.chunks.has(name)),
            [],
            'status loaded generated-command machinery',
          )

          const accounts = yield* loadedBy(['accounts', 'list'])
          assert.include(accounts.ran.stdout, 'no accounts;')
          assert.isFalse(
            [...accounts.chunks].some(name => name.startsWith('context-env-')),
            'accounts list loaded the CLI shell tools plugin',
          )

          // A hand-written query derives its boot set from the operations its command-table row names: the same sources,
          // booting every built-in, answer it identically, and the trace counts the plugins each boot set up.
          const traced = { ...env, NOTRECODE_BOOT_TRACE: '1' }
          const derived = yield* notre(['config', 'get', '--json'], { NOTRECODE_BOOT_TRACE: '1' })
          const full = yield* node([path.join(project, 'apps/cli/src/main.ts'), 'config', 'get', '--json'], { cwd: work, env: traced })
          assert.strictEqual(full.exitCode, 0, full.stderr)
          assert.strictEqual(derived.stdout, full.stdout, 'a derived boot answers like the full one')
          const setups = (stderr: string) => stderr.split('\n').filter(line => line.includes('plugin setup')).length
          assert.isBelow(setups(derived.stderr), setups(full.stderr) / 5, 'config get booted only the entries it derived')

          // A write: `config set` boots every built-in the full boot does. Named, not counted: the live apply after the
          // write resolves each of them a second time in the same process.
          const resolved = (stderr: string) => stderr.split('\n').filter(line => line.includes('plugin resolve ')).length
          const entries = (stderr: string) => [...new Set(stderr.split('\n').flatMap(line => /plugin resolve\s+[\d.]+\s+(\S+)/.exec(line)?.[1] ?? []))]
          const set = yield* notre(['config', 'set', 'runs.pollIntervalMillis', '1500', '--json'], { NOTRECODE_BOOT_TRACE: '1' })
          assert.isNotEmpty(entries(full.stderr))
          assert.sameMembers(entries(set.stderr), entries(full.stderr), 'config set boots what a full config get boots')

          // A bare argv answer boots nothing at all.
          for (const args of [['--version'], ['help'], ['--help']]) {
            const ran = yield* notre(args, { NOTRECODE_BOOT_TRACE: '1' })
            assert.strictEqual(resolved(ran.stderr), 0, `notre ${args.join(' ')} resolved a plugin`)
            assert.notInclude(ran.stderr, 'registry build', `notre ${args.join(' ')} built a generation`)
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Bundles every plugin with rolldown, then exercises real CLI processes.
    120_000,
  )
})
