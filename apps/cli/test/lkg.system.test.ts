import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { version as cliVersion } from '../src/version.ts'
import { recordOutput } from '@notrecode/cli-testing/recording'

interface Ran {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const exec = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd: options.cwd, env: options.env, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) } satisfies Ran
    }),
  )

const Status = Schema.fromJsonString(
  Schema.Struct({
    current: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        source: Schema.NullOr(Schema.Unknown),
        migrations: Schema.Array(Schema.Struct({ plugin: Schema.String, id: Schema.String })),
        checks: Schema.Array(Schema.Struct({ name: Schema.String, ok: Schema.Boolean })),
      }),
    ),
    versions: Schema.Array(Schema.String),
  }),
)
const Registry = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String })))

describe('notre lkg (built bundle, real processes)', () => {
  it.live(
    'promotes through the gate, refuses broken and too-old builds, rolls back, launches from the store and falls back on a boot crash',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lkg-' })
          const home = path.join(tmp, 'home')
          // Every command runs from a directory outside the checkout: nothing may resolve from the working tree.
          const elsewhere = path.join(tmp, 'elsewhere')
          yield* fs.makeDirectory(elsewhere, { recursive: true })
          const baseEnv = { NOTRECODE_PROJECT: elsewhere, NOTRECODE_LKG_ROOT: '', NOTRECODE_LKG_ID: '', NOTRE_PROJECT: '', NO_COLOR: '1' }
          // Long JSON results are cut after a few lines: the artifact shows the session, the assertions check the content.
          const clipped = (stdout: string) => {
            const lines = stdout.split('\n')
            return lines.length <= 12 ? stdout : `${lines.slice(0, 6).join('\n')}\n… (${lines.length - 7} more lines)\n`
          }

          // The run's bundle without the web UI: nothing here opens it, and `serve` prints its URL without it. A copy, because the
          // launcher step deletes it.
          const dist = path.join(tmp, 'dist')
          yield* fs.copy(yield* cliBundle, dist)
          const bin = path.join(tmp, 'bin')
          const nodeDirectory = path.dirname((yield* exec('node', ['-p', 'process.execPath'], { cwd: elsewhere, env: {} })).stdout.trim())

          /** One home with its own transcript: sessions run side by side, and the artifact keeps them apart and in order. */
          const session = (home: string) =>
            Effect.gen(function* () {
              const env = { ...baseEnv, NOTRECODE_HOME: home }
              const shimEnv = { ...env, PATH: `${nodeDirectory}:/usr/bin:/bin` }
              const transcript = yield* Ref.make('')
              const log = (shown: string, ran: Ran) =>
                Ref.update(
                  transcript,
                  text => `${text}$ ${shown}\n${clipped(ran.stdout)}${ran.stderr.replaceAll(/^\s+at .*\n/gmu, '')}[exit ${ran.exitCode}]\n\n`,
                )
              const runBundle = (bundle: string, args: ReadonlyArray<string>, label = 'notre') =>
                Effect.tap(exec('node', [path.join(bundle, 'notre.mjs'), ...args], { cwd: elsewhere, env }), ran => log(`${label} ${args.join(' ')}`, ran))

              return {
                env,
                shimEnv,
                transcript: Ref.get(transcript),
                runBundle,
                notre: (...args: ReadonlyArray<string>) => runBundle(dist, args),
                shim: (...args: ReadonlyArray<string>) =>
                  Effect.tap(exec(path.join(bin, 'notre-lkg'), args, { cwd: elsewhere, env: shimEnv }), ran => log(`notre-lkg ${args.join(' ')}`, ran)),
                /** The pointer the launcher itself reads: one file, so checking it costs no process. */
                current: Effect.map(fs.readFileString(path.join(home, 'lkg', 'current')), text => text.trim()),
                /** Migrates the home's data past every build here. */
                outgrow: Effect.flatMap(
                  Effect.service(SqlClient.SqlClient),
                  sql => sql`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('threads', '9999-from-a-newer-build', 0)`,
                ).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(home, 'data', 'notrecode.sqlite') }))),
              }
            })
          /** A copy of the working build with one more line in its entry: another hash, the same behaviour. */
          const variant = Effect.fn('variant')(function* (name: string, comment: string) {
            const target = path.join(tmp, name)
            yield* fs.copy(dist, target)
            yield* fs.writeFileString(path.join(target, 'notre.mjs'), `${yield* fs.readFileString(path.join(target, 'notre.mjs'))}\n// ${comment}\n`)

            return target
          })

          const main = yield* session(home)
          yield* main.notre('lkg', 'status')
          // Live data the gate must carry over: one thread, so the database and its migrations exist.
          assert.strictEqual((yield* main.notre('threads', 'new', 'kept across builds')).exitCode, 0)

          // 1. A working build passes every check and becomes current.
          const first = yield* main.notre('lkg', 'promote', '--from', dist)
          assert.strictEqual(first.exitCode, 0, first.stderr)
          const afterFirst = yield* Effect.flatMap(
            exec('node', [path.join(dist, 'notre.mjs'), 'lkg', 'status', '--json'], { cwd: elsewhere, env: main.env }),
            ran => Schema.decodeUnknownEffect(Status)(ran.stdout),
          )
          const id1 = afterFirst.current?.id ?? ''
          assert.match(id1, new RegExp(`^${cliVersion}-[0-9a-f]{12}$`, 'u'))
          assert.deepStrictEqual(
            afterFirst.current?.checks.map(check => `${check.name}:${check.ok}`),
            ['boots:true', 'ops:true', 'storage:true', 'serve:true', 'migrations:true'],
          )
          assert.isTrue((afterFirst.current?.migrations.length ?? 0) > 0, 'the manifest records the migrations the build knows')

          // The rest does not depend on each other, so each part takes a copy of this home, whose current build is the first
          // one, and they run side by side.
          const copyOfHome = Effect.fn('copy of home')(function* (name: string) {
            const target = path.join(tmp, name)
            yield* fs.copy(home, target)

            return yield* session(target)
          })
          const refusals = yield* copyOfHome('home-refusals')
          const fallback = yield* copyOfHome('home-fallback')
          const outgrown = yield* copyOfHome('home-outgrown')

          const brokenStart = path.join(tmp, 'broken-start')
          yield* fs.copy(dist, brokenStart)
          const startChunk = (yield* fs.readDirectory(path.join(brokenStart, 'chunks'))).find(name => name.startsWith('start-'))
          assert.isDefined(startChunk, 'the CLI loads from its own start chunk')
          yield* fs.writeFileString(path.join(brokenStart, 'chunks', startChunk ?? ''), "throw new Error('deliberately broken start')\n")

          const moveForwardAndBack = Effect.gen(function* () {
            yield* main.notre('lkg', 'status')

            // 2. A broken bundle never becomes LKG, even with autoFallback on: the gate runs it on a home without a store.
            assert.strictEqual((yield* main.notre('lkg', 'config', '--auto-fallback', 'on')).exitCode, 0)
            const broken = path.join(tmp, 'broken')
            yield* fs.makeDirectory(broken, { recursive: true })
            yield* fs.writeFileString(path.join(broken, 'notre.mjs'), "throw new Error('deliberately broken build')\n")
            const refused = yield* main.notre('lkg', 'promote', '--from', broken)
            assert.strictEqual(refused.exitCode, 5, refused.stderr)
            assert.include(refused.stderr, 'refused by the health gate: boots (node)')
            assert.include(refused.stderr, 'deliberately broken build')
            assert.strictEqual(yield* main.current, id1, 'current did not move')
            assert.lengthOf(yield* fs.readDirectory(path.join(home, 'lkg', 'logs')), 1, 'the refused gate left its log')
            assert.lengthOf(yield* fs.readDirectory(path.join(home, 'lkg', 'staging')), 0, 'the candidate was cleaned up')

            // 3. A second build moves current forward; rollback goes back, and forward again by id prefix.
            const second = yield* main.notre('lkg', 'promote', '--from', yield* variant('dist2', 'second build'))
            assert.strictEqual(second.exitCode, 0, second.stderr)
            const id2 = yield* main.current
            assert.notStrictEqual(id2, id1)
            yield* main.notre('lkg', 'list')
            assert.strictEqual((yield* main.notre('lkg', 'rollback')).exitCode, 0)
            assert.strictEqual(yield* main.current, id1)
            assert.strictEqual((yield* main.notre('lkg', 'rollback', id2.slice(0, 10))).exitCode, 0)
            assert.strictEqual(yield* main.current, id2)
            assert.strictEqual((yield* main.notre('lkg', 'install-shim', '--dir', bin)).exitCode, 0)

            return id2
          })

          const refuseHalfBroken = Effect.gen(function* () {
            // 2b. A build whose short commands work but whose server crashes is refused too (the Bun binary once did this).
            const brokenServe = path.join(tmp, 'broken-serve')
            yield* fs.copy(dist, brokenServe)
            // `serve-<8 character hash>.mjs` alone: `serve-control-…` and its neighbours load for other commands, and breaking the
            // one the directory happened to list first left a healthy server for the gate to pass.
            const serveChunks = (yield* fs.readDirectory(path.join(brokenServe, 'chunks'))).filter(name => /^serve-[\w-]{8}\.mjs$/u.test(name))
            assert.lengthOf(serveChunks, 1, '`notre serve` loads its own chunk')
            yield* fs.writeFileString(path.join(brokenServe, 'chunks', serveChunks[0] ?? ''), "throw new ReferenceError('deliberately broken serve')\n")
            const serveRefused = yield* refusals.notre('lkg', 'promote', '--from', brokenServe)
            assert.strictEqual(serveRefused.exitCode, 5, serveRefused.stderr)
            assert.include(serveRefused.stderr, 'refused by the health gate: serve (node)')
            assert.include(serveRefused.stderr, 'deliberately broken serve')
            assert.strictEqual(yield* refusals.current, id1, 'current did not move')

            // The entry answers `--version` without a chunk, so broken chunks pass `boots`: `ops`, the first check that loads
            // them, refuses the build.
            const startRefused = yield* refusals.notre('lkg', 'promote', '--from', brokenStart)
            assert.strictEqual(startRefused.exitCode, 5, startRefused.stderr)
            assert.include(startRefused.stderr, 'refused by the health gate: ops (node)')
            assert.strictEqual(yield* refusals.current, id1, 'current did not move')
          })

          const fallBackOnBootCrash = Effect.gen(function* () {
            // 4. A crash before dispatch re-runs the LKG with the same arguments when autoFallback is on…
            assert.strictEqual((yield* fallback.notre('lkg', 'config', '--auto-fallback', 'on')).exitCode, 0)
            const fellBack = yield* fallback.runBundle(brokenStart, ['ops', '--json'], 'notre (start chunk broken)')
            assert.strictEqual(fellBack.exitCode, 0, fellBack.stderr)
            assert.include(fellBack.stderr, 'deliberately broken start')
            assert.include(fellBack.stderr, `falling back to last known good ${id1}`)
            assert.include(
              (yield* Schema.decodeUnknownEffect(Registry)(fellBack.stdout)).map(operation => operation.id),
              'threads.create',
            )
            // …and only says how to run it when it is off.
            assert.strictEqual((yield* fallback.notre('lkg', 'config', '--auto-fallback', 'off')).exitCode, 0)
            const hinted = yield* fallback.runBundle(brokenStart, ['ops', '--json'], 'notre (start chunk broken)')
            assert.strictEqual(hinted.exitCode, 1)
            assert.strictEqual(hinted.stdout, '')
            assert.include(hinted.stderr, 'notre-lkg ops --json')
          })

          const refuseOlderThanData = Effect.gen(function* () {
            // 5. The gate refuses a healthy build that is older than the installation's data.
            yield* outgrown.outgrow
            const olderThanData = yield* outgrown.notre('lkg', 'promote', '--from', yield* variant('dist3', 'third build'))
            assert.strictEqual(olderThanData.exitCode, 5, olderThanData.stderr)
            assert.include(olderThanData.stderr, 'migrations (node) — older than the data: threads/9999-from-a-newer-build')
            assert.strictEqual(yield* outgrown.current, id1, 'current did not move')
          })

          const [id2] = yield* Effect.all([moveForwardAndBack, refuseHalfBroken, fallBackOnBootCrash, refuseOlderThanData], { concurrency: 'unbounded' })

          // 6. The launcher runs the stored copy: every build is deleted and PATH holds only node and sh.
          yield* Effect.forEach(['dist', 'dist2', 'dist3', 'broken-serve', 'broken-start'], name => fs.remove(path.join(tmp, name), { recursive: true }), {
            discard: true,
          })
          const version = yield* main.shim('--version')
          assert.strictEqual(version.exitCode, 0, version.stderr)
          assert.match(version.stdout.trim(), new RegExp(`^notre ${cliVersion} \\(source [0-9a-f]{12}\\)$`, 'u'), 'the LKG build names its own source commit')
          const threads = yield* main.shim('threads', 'list', '--json')
          assert.strictEqual(threads.exitCode, 0, threads.stderr)
          assert.include(threads.stdout, 'kept across builds', 'the LKG uses the same NOTRECODE_HOME')

          // 7. Data newer than the LKG: the launcher warns with a way out, and rollback refuses.
          yield* main.outgrow
          const warned = yield* main.shim('--version')
          assert.strictEqual(warned.exitCode, 0)
          assert.include(warned.stderr, "is older than this installation's data")
          assert.include(warned.stderr, 'threads/9999-from-a-newer-build')
          const tooOld = yield* main.shim('lkg', 'rollback', id1)
          assert.strictEqual(tooOld.exitCode, 5)
          assert.include(tooOld.stderr, '--force')
          const last = yield* exec(path.join(bin, 'notre-lkg'), ['lkg', 'status', '--json'], { cwd: elsewhere, env: main.shimEnv })
          assert.strictEqual((yield* Schema.decodeUnknownEffect(Status)(last.stdout)).current?.id, id2)
          const transcripts = yield* Effect.all([main, refusals, fallback, outgrown].map(one => one.transcript))

          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'lkg',
            command:
              'notre lkg … (promote, refuse, rollback, launcher; then, each on a copy of that home: refused builds, autoFallback, data newer than the LKG)',
            text: `\n${transcripts.join('')}`
              .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z/gu, '<stamp>')
              .replaceAll('promoted just now', 'promoted <time>')
              .replaceAll(/\(source [0-9a-f]{12}\)/gu, '(source <commit>)')
              .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<thread>')
              .replaceAll(id1, '0.0.1-<build1>')
              .replaceAll(id2, '0.0.1-<build2>')
              .replaceAll(id2.slice(0, 10), '<build2 prefix>')
              .replaceAll(/(gating |candidate |gate-)[0-9a-f]{12}/gu, '$1<hash>'),
            replace: [
              [tmp, '<tmp>'],
              [nodeDirectory, '<node>'],
            ],
          })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // The run's shared bundle (or the wait for the file building it), one full gate, then four sessions side by side; the
    // longest holds a second full gate.
    420_000,
  )
})
