import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const root = new URL('../../../', import.meta.url)

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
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

const DoctorReport = Schema.fromJsonString(
  Schema.Struct({
    worst: Schema.Literals(['ok', 'warn', 'fail']),
    findings: Schema.Array(Schema.Struct({ check: Schema.String, status: Schema.String })),
  }),
)

/**
 * The bundle `notre-update` installs, smoke-tested the way the owner meets it first: the help screen, the doctor and the
 * web UI served from the bundle's embedded assets. The lander gate runs this file, because a source run passing says
 * nothing about generated tables, lazy chunks or embedded assets (AGENTS.md toolchain rule 10).
 */
describe('the Node bundle with its web UI, as notre-update installs it', () => {
  it.live(
    'prints its help, runs the doctor and serves the web UI from the bundle',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const project = yield* path.fromFileUrl(root)
          // Inside apps/cli like `apps/cli/dist`, so the bundle resolves its runtime packages from the same node_modules.
          const scratchParent = path.join(project, 'apps/cli/.tmp')
          yield* fs.makeDirectory(scratchParent, { recursive: true })
          const scratch = yield* fs.makeTempDirectoryScoped({ directory: scratchParent, prefix: 'bundle-smoke-' })
          const dist = path.join(scratch, 'dist')
          const home = path.join(scratch, 'home')
          yield* fs.makeDirectory(home, { recursive: true })
          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--no-binaries'], { cwd: project })
          assert.strictEqual(built.exitCode, 0, built.stderr)

          // An installed `notre` runs without pnpm's NODE_PATH, so the child must too.
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NODE_PATH: '' }
          const notre = (args: ReadonlyArray<string>) => run('node', [path.join(dist, 'notre.mjs'), ...args], { cwd: home, env })

          const help = yield* notre(['--help'])
          assert.strictEqual(help.exitCode, 0, help.stderr)
          assert.match(help.stdout, /^USAGE$/mu)
          assert.include(help.stdout, 'doctor')

          // `notre tui` is the TUI package's own row (`apps/tui/package.json` `notrecode.cli`): its help comes from the
          // generated table and its module loads as a lazy chunk of this bundle, so both are proven from the bundle and not
          // from a source run. A home with no pairing refuses `--url` in the row's own words (exit 2, `invalid_value`).
          const tuiHelp = yield* notre(['tui', '--help'])
          assert.strictEqual(tuiHelp.exitCode, 0, tuiHelp.stderr)
          assert.include(tuiHelp.stdout, '--token-env')
          const tuiRefused = yield* notre(['tui', '--url', 'http://127.0.0.1:1'])
          assert.strictEqual(tuiRefused.exitCode, 2, tuiRefused.stderr)
          assert.include(tuiRefused.stderr, 'needs a token: this installation has no pairing for that address')

          // The verdict depends on the host (a pnpm older than the pin is a `fail`); what the bundle owes is a report.
          const doctor = yield* notre(['doctor', '--json'])
          assert.oneOf(doctor.exitCode, [0, 1], doctor.stderr)
          const report = yield* Schema.decodeUnknownEffect(DoctorReport)(doctor.stdout)
          assert.isAbove(report.findings.length, 0)
          assert.include(
            report.findings.map(finding => finding.check),
            'home',
          )

          const serve = yield* spawner.spawn(
            ChildProcess.make('node', [path.join(dist, 'notre.mjs'), 'serve', '--port', '0'], { cwd: home, env, extendEnv: true, stdin: 'ignore' }),
          )
          const url = yield* serve.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter(line => line.startsWith('http://')),
            Stream.runHead,
            Effect.timeout(Duration.seconds(60)),
          )
          if (Option.isNone(url)) return yield* Effect.die(new Error('notre serve from the bundle printed no address'))
          const client = yield* HttpClient.HttpClient
          const page = yield* client.get(`${url.value}/`)
          const html = yield* page.text
          assert.strictEqual(page.status, 200, html.slice(0, 300))
          assert.match(html, /<script[^>]+type="module"/u, 'the page is the built web UI, not a placeholder')
          const asset = /<script[^>]+src="([^"]+)"/u.exec(html)?.[1]
          if (asset === undefined) return yield* Effect.die(new Error(`no module script in the served page: ${html.slice(0, 300)}`))
          const script = yield* client.get(new URL(asset, `${url.value}/`).href)
          assert.strictEqual(script.status, 200, `the entry chunk ${asset} is served from the bundle`)
        }),
      ).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
    // A rolldown build with the web UI, three CLI boots and one server boot.
    420_000,
  )
})
