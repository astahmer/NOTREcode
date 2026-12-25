import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveUnit, type ServiceCommand } from '../src/commands/serve-install.ts'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * plans/17 SEC3: `notre serve install` writes a launchd agent on macOS, and nothing ever made launchd start one. The unit
 * shape was asserted as text (`serve-install.test.ts`); here the agent is generated for an argv whose paths hold spaces
 * and `&`, handed to Apple's own parser (`plutil`), and — behind `NOTRECODE_SERVE_INSTALL_LIVE=1` — bootstrapped under a
 * label unique to this run in the caller's own `gui/$UID` domain, on a scratch home and an ephemeral port, then booted
 * out and checked gone.
 *
 * Two lanes, because they answer different questions: the parser lane runs on any macOS and proves the escaping, so a
 * wrong `&` is red everywhere; the service lane needs a machine whose launchd may register an agent, so it is opt-in and
 * reports the `/health` answer and the cleanup as its own evidence. Neither writes to `~/Library/LaunchAgents`, and no
 * lane names the production label or the default port: the fixture replaces only the plist `Label`.
 */

const darwin = globalThis.process.platform === 'darwin'
const optedIn = globalThis.process.env.NOTRECODE_SERVE_INSTALL_LIVE === '1'

/** One finished command: what it wrote and how it exited; a command the platform cannot spawn is exit 1 with its message. */
const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  ).pipe(Effect.catchTag('PlatformError', error => Effect.succeed({ stdout: '', stderr: error.message, exitCode: 1 })))

/** What `plutil -convert json` gives back, typed: the same keys the generated plist writes. */
const Parsed = Schema.Struct({
  Label: Schema.String,
  ProgramArguments: Schema.Array(Schema.String),
  WorkingDirectory: Schema.String,
  StandardOutPath: Schema.String,
  EnvironmentVariables: Schema.Record(Schema.String, Schema.String),
})
const parsePlist = Schema.decodeUnknownSync(Schema.fromJsonString(Parsed))

/** `plutil -lint`: Apple's parser accepting the file, or the line that says why not. */
const lint = (file: string, cwd: string) => run('plutil', ['-lint', file], cwd)

/** `plutil -convert json -o -`: the plist as data, so an argument can be compared to the argv it came from. */
const asJson = (file: string, cwd: string) => run('plutil', ['-convert', 'json', '-o', '-', file], cwd)

/** A label nothing else on this machine holds, so a stale registration or a real install can never be touched. */
const uniqueLabel = () => `dev.notrecode.launchd-proof.${WallClock.randomId().slice(0, 8)}`

/** The generated agent, with only its `Label` replaced: the production label would boot the owner's own service. */
const agentFor = (options: Parameters<typeof serveUnit.launchdAgent>[0], label: string) =>
  serveUnit.launchdAgent(options).replaceAll('com.notrecode.serve', label)

/**
 * The escaping proof, run against one plist: Apple's parser accepts it, every argument decodes back to the exact string
 * the generator was handed, and one unescaped `&` — the mutation — is refused. The last step is what makes the first two
 * mean something: a parser that accepted both files would prove nothing about `xmlEscape`.
 */
const escapeProof = (input: { readonly file: string; readonly text: string; readonly command: ServiceCommand; readonly cwd: string }) =>
  Effect.gen(function* () {
    const accepted = yield* lint(input.file, input.cwd)
    assert.strictEqual(accepted.exitCode, 0, `launchd would refuse this plist: ${accepted.stderr}${accepted.stdout}`)
    assert.include(accepted.stdout, 'OK')

    const decoded = yield* asJson(input.file, input.cwd)
    assert.strictEqual(decoded.exitCode, 0, decoded.stderr)
    const plist = parsePlist(decoded.stdout)
    assert.deepStrictEqual(plist.ProgramArguments, [input.command.executable, ...input.command.args], 'argv round-trips through launchd’s own parser')

    // The mutation, applied in memory and never installed: `&` where the generator writes `&amp;`. This is the shape a
    // generator that forgot to escape would write, and launchd's parser (hence `plutil`) must reject it.
    const unescaped = input.text.replace('&amp;', '&')
    assert.notStrictEqual(unescaped, input.text, 'the fixture carries a `&`, so there is an escape to mutate')
    const mutated = `${input.file}.mutated.plist`
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(mutated, unescaped)
    const rejected = yield* lint(mutated, input.cwd)

    assert.notStrictEqual(rejected.exitCode, 0, `plutil accepted an unescaped \`&\`, so the lint above proves nothing:\n${unescaped}`)
    return { accepted: accepted.stdout.trim(), rejected: `${rejected.stderr}${rejected.stdout}`.trim().split('\n')[0] ?? '', plist }
  })

/** Waits for a probe to hold, polling a signal (a file line, a registration) rather than sleeping a fixed time. */
const waitFor = <R>(probe: Effect.Effect<boolean, never, R>, attempts: number) =>
  probe.pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: held => held, times: attempts - 1 }))

/** The `http://127.0.0.1:<port>` line `notre serve` prints once it is bound; launchd redirects it into the agent's log. */
const boundAddress = (logFile: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const readLine = Effect.gen(function* () {
      if (!(yield* fs.exists(logFile))) return Option.none<string>()
      const written = yield* fs.readFileString(logFile)

      return Option.fromNullishOr(/^http:\/\/127\.0\.0\.1:\d+$/mu.exec(written)?.[0])
    })
    return yield* readLine.pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: Option.isSome, times: 159 }))
  })

/** `GET <url>`: the status and body a caller would see, as a failure when the connection is refused. */
const get = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(url))

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.provide(FetchHttpClient.layer))

describe.skipIf(!darwin)('notre serve install: the launchd agent', () => {
  it.live(
    'parses under plutil and gives back the argv it was generated from, with spaces and & intact',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // A path a person can produce (`/opt/notre proof & co`): both characters that break a naive generator, in the
          // executable, in an argument, in the home and in the working directory.
          const space = path.join(dirs.root, 'notre proof & co')
          const command: ServiceCommand = {
            executable: path.join(space, 'bin', 'node copy'),
            args: [path.join(space, 'dist', 'notre bundle.mjs'), 'serve', '--host', '127.0.0.1', '--port', '7340'],
          }
          const label = uniqueLabel()
          const text = agentFor(
            {
              command,
              home: path.join(space, 'home & data'),
              workingDirectory: path.join(space, 'project & notes'),
              host: '127.0.0.1',
              port: 7340,
            },
            label,
          )
          const file = path.join(dirs.root, `${label}.plist`)
          yield* fs.writeFileString(file, text)

          const proof = yield* escapeProof({ file, text, command, cwd: dirs.root })
          assert.strictEqual(proof.plist.Label, label, 'only the label moved: the rest is the generator’s own output')
          assert.strictEqual(proof.plist.WorkingDirectory, path.join(space, 'project & notes'))
          assert.strictEqual(proof.plist.EnvironmentVariables['NOTRECODE_HOME'], path.join(space, 'home & data'))
          assert.include(proof.plist.StandardOutPath, 'home & data/logs/serve.log')
          for (const argument of proof.plist.ProgramArguments)
            assert.notInclude(argument, '&amp;', 'a decoded argument carries the `&` a person wrote, never the escape')
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      ),
    // Two `plutil` runs on a file this test wrote; a loaded machine is the only reason it would need more than a second.
    30_000,
  )

  it.live.skipIf(!optedIn)(
    'starts under a unique label in the caller’s own launchd domain, answers /health and boots out',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.resolve(import.meta.dirname, '..', '..', '..')
          const entry = path.join(project, 'apps', 'cli', 'src', 'main.ts')
          // The same two characters, now in front of a real binary: a symlink to this process's own Node keeps the agent
          // runnable from a path with a space and `&` (launchd starts it with no PATH of the caller's).
          const space = path.join(dirs.root, 'notre proof & co')
          const bin = path.join(space, 'bin')
          const home = path.join(space, 'home & data')
          const working = path.join(space, 'project & notes')
          yield* fs.makeDirectory(bin, { recursive: true })
          yield* fs.makeDirectory(home, { recursive: true })
          yield* fs.makeDirectory(working, { recursive: true })
          const executable = path.join(bin, 'node copy')
          yield* fs.symlink(globalThis.process.execPath, executable)

          const label = uniqueLabel()
          const command: ServiceCommand = { executable, args: [entry, 'serve', '--port', '0'] }
          const text = agentFor({ command, home, workingDirectory: working, host: '127.0.0.1', port: 0 }, label)
          const file = path.join(dirs.root, `${label}.plist`)
          yield* fs.writeFileString(file, text)
          const proof = yield* escapeProof({ file, text, command, cwd: dirs.root })

          const uid = (yield* run('id', ['-u'], dirs.root)).stdout.trim()
          const domain = `gui/${uid}`
          // Never leave a registration behind, even when an assertion below fails.
          yield* Effect.addFinalizer(() => run('launchctl', ['bootout', `${domain}/${label}`], dirs.root).pipe(Effect.ignore))
          yield* Effect.addFinalizer(() => run('launchctl', ['bootout', domain, file], dirs.root).pipe(Effect.ignore))

          const bootstrapped = yield* run('launchctl', ['bootstrap', domain, file], dirs.root)
          assert.strictEqual(bootstrapped.exitCode, 0, `launchctl bootstrap refused the generated agent: ${bootstrapped.stderr}`)

          const registered = yield* waitFor(run('launchctl', ['print', `${domain}/${label}`], dirs.root).pipe(Effect.map(result => result.exitCode === 0)), 40)
          assert.isTrue(registered, `launchd never registered ${label}`)

          const logFile = path.join(home, 'logs', 'serve.log')
          const address = yield* boundAddress(logFile)
          assert.isTrue(Option.isSome(address), `the agent never printed a bound address; its log at ${logFile} holds what it said`)
          const url = Option.getOrThrow(address)
          const port = new URL(url).port

          const health = yield* waitFor(
            get(`${url}/health`).pipe(
              Effect.map(answer => answer.status === 200),
              Effect.orElseSucceed(() => false),
            ),
            80,
          )
          assert.isTrue(health, `${url}/health never answered 200 under launchd`)
          const answer = yield* get(`${url}/health`)
          assert.strictEqual(answer.status, 200)
          assert.strictEqual(answer.body, '{"status":"ok"}')

          // `install --now` run again over an agent that is still loaded: launchd itself refuses the second load.
          const pidOf = run('launchctl', ['print', `${domain}/${label}`], dirs.root).pipe(Effect.map(result => /^\s*pid = (\d+)$/mu.exec(result.stdout)?.[1]))
          const firstPid = yield* pidOf
          assert.isDefined(firstPid)
          const twice = yield* run('launchctl', ['bootstrap', domain, file], dirs.root)
          assert.notStrictEqual(twice.exitCode, 0, 'launchd takes a loaded label again, so loadAgent has nothing to repair')
          yield* serveUnit.loadAgent({ uid, label, file })
          const replaced = yield* waitFor(pidOf.pipe(Effect.map(pid => pid !== undefined && pid !== firstPid)), 40)
          assert.isTrue(replaced, 'the agent was not loaded again with a new process')

          const bootedOut = yield* run('launchctl', ['bootout', `${domain}/${label}`], dirs.root)
          assert.strictEqual(bootedOut.exitCode, 0, `launchctl bootout answered ${bootedOut.exitCode}: ${bootedOut.stderr}`)
          const unregistered = yield* waitFor(
            run('launchctl', ['print', `${domain}/${label}`], dirs.root).pipe(Effect.map(result => result.exitCode !== 0)),
            40,
          )
          assert.isTrue(unregistered, `${label} is still registered after bootout`)
          const gone = yield* waitFor(
            get(`${url}/health`).pipe(
              Effect.as(false),
              Effect.orElseSucceed(() => true),
            ),
            40,
          )
          assert.isTrue(gone, `${url}/health still answers after bootout: the agent outlived its label`)

          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'serve-install-launchd',
            command: 'NOTRECODE_SERVE_INSTALL_LIVE=1 pnpm exec vitest run apps/cli/test/serve-install-launchd.system.test.ts',
            text: [
              `launchd agent for ${command.executable}`,
              `argv: ${String(proof.plist.ProgramArguments.length)} arguments, spaces and & included`,
              `plutil -lint: ${proof.accepted}`,
              'plutil -convert json: ProgramArguments round-trips to the argv it was generated from',
              `one unescaped &amp; → &: ${proof.rejected}`,
              `launchctl bootstrap ${domain} <plist>: exit 0`,
              `launchctl print ${domain}/<label>: registered`,
              `GET ${url}/health: 200 ${answer.body}`,
              `launchctl bootout ${domain}/<label>: exit 0`,
              `launchctl print ${domain}/<label>: not found`,
              `GET ${url}/health: connection refused`,
              '',
              '# The label is unique to this run and lives in the caller’s own gui/$UID domain: no line here names the',
              '# production label, the default port, or the owner’s LaunchAgents directory. The scratch home is removed with',
              '# the run, so a stale plutil or launchctl state is not what a later refresh records.',
              '# Only the opt-in lane writes this file: refresh it with NOTRECODE_SERVE_INSTALL_LIVE=1 NOTRECODE_SCREENSHOTS=1.',
              '',
            ].join('\n'),
            replace: [
              [dirs.root, '<scratch>'],
              [file, '<plist>'],
              [label, '<label>'],
              [uid, '<uid>'],
              [port, '<port>'],
            ],
          })
        }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
      ),
    // A serve boot from source under launchd (Node starts `main.ts`), the migrations on a fresh home and two bootout
    // polls; 40 attempts of 250 ms on each signal is the ceiling, not the expectation.
    120_000,
  )
})
