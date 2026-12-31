import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { webRedeem } from '../src/contracts.ts'
import { Effect, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { runCliIn, runMainIn, startCli } from '@notrecode/cli-testing'
import { checkout } from '@notrecode/cli-testing/checkout'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const post = (options: { readonly url: string; readonly body: string; readonly headers?: Readonly<Record<string, string>> | undefined }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(options.url).pipe(HttpClientRequest.bodyText(options.body, 'application/json'))
    const sent = Object.entries(options.headers ?? {}).reduce((each, [name, value]) => HttpClientRequest.setHeader(each, name, value), request)
    const response = yield* client.execute(sent)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

/**
 * Waits until what the command wrote on stderr holds `text`: a server prints its endpoints before it announces the way in,
 * so a test that asserts the announcement reads stderr only once it is there.
 */
const untilStderr = (stream: { readonly stderr: Effect.Effect<string> }, text: string) =>
  stream.stderr.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: written => written.includes(text) }), Effect.timeoutOption('20 seconds'))

/** Reads stdout lines until one starts with `prefix`: a server prints its address, its ws URL and then the web UI link. */
const untilLine = (stream: { readonly nextLine: Effect.Effect<string> }, prefix: string) =>
  Effect.gen(function* () {
    for (;;) {
      const line = yield* stream.nextLine
      if (line.startsWith(prefix)) return line
    }
  }).pipe(Effect.timeout('20 seconds'))

describe('notre serve with an empty server.tokens', () => {
  live(
    'refuses a public bind at once, naming the one-line fixes and writing nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['serve', '--host', '0.0.0.0'] })
        assert.strictEqual(result.exitCode, 1)
        assert.include(result.stderr, 'neither loopback nor a tailnet address')
        assert.include(result.stderr, 'notre serve --host 127.0.0.1')
        assert.include(result.stderr, 'notre setup')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'secrets')), 'no token was minted')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-public-refusal',
          command: 'notre serve --host 0.0.0.0',
          text: result.output,
          replace: [],
        })
      }),
    15_000,
  )

  live(
    'LAN listening turned on with no token refuses too: it mints nothing for an address the whole network reaches',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const configFile = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(configFile, JSON.stringify({ server: { lan: { enabled: true } } }))
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['serve'] })
        assert.strictEqual(result.exitCode, 1, 'server.lan with an empty server.tokens refuses')
        assert.include(result.stderr, '0.0.0.0 is neither loopback nor a tailnet address')
        assert.include(result.stderr, 'notre serve --host 127.0.0.1')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'secrets')), 'no token was minted')
      }),
    15_000,
  )

  live(
    'an unauthenticated LAN bind points at explicit token setup',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const configFile = path.join(dirs.home, 'config.json')
        const before = yield* fs.readFileString(configFile).pipe(Effect.orElseSucceed(() => ''))
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['serve', '--host', '192.0.2.1'] })
        assert.strictEqual(result.exitCode, 1, 'a LAN address with no token still refuses')
        assert.include(result.stderr, 'neither loopback nor a tailnet address')
        // The copyable credential path, and the README heading that holds it in full.
        assert.include(result.stderr, 'apps/cli/README.md#serving-on-a-lan-or-a-tailnet', 'the hint names the heading')
        assert.include(result.stderr, 'notre secrets set LAN_SERVE_TOKEN')
        assert.include(result.stderr, 'notre config set server.tokens')
        // The less privileged route, for someone only enrolling a fleet worker: loopback here, the LAN address in fleet.listen.
        assert.include(result.stderr, 'notre serve --host 127.0.0.1')
        assert.include(result.stderr, 'fleet.listen')
        assert.include(result.stderr, 'notre fleet enroll')
        assert.include(result.stderr, 'notre setup')
        // A refusal, not a repair: nothing was minted, written or bound.
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'secrets')), 'no token was minted')
        assert.strictEqual(yield* fs.readFileString(configFile).pipe(Effect.orElseSucceed(() => '')), before, 'no config was written')
      }),
    15_000,
  )

  live(
    'the token setup it names works on an empty server.tokens, and the value is never printed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const placeholder = 'placeholder-lan-bind-token'
        const stored = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'set', 'LAN_SERVE_TOKEN'], stdin: placeholder })
        assert.isTrue(stored.success, stored.output)
        assert.include(stored.stdout, 'secret:LAN_SERVE_TOKEN')
        assert.notInclude(stored.output, placeholder, 'a stored value is never printed back')
        const entry = [{ token: 'secret:LAN_SERVE_TOKEN', participant: { id: 'lan-operator', kind: 'human' } }]
        const written = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'server.tokens', JSON.stringify(entry)] })
        assert.isTrue(written.success, written.output)
        const read = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'get', 'server.tokens'] })
        assert.isTrue(read.success, read.output)
        assert.include(read.stdout, 'secret:LAN_SERVE_TOKEN', 'config holds the reference, never the value')
        assert.notInclude(read.output, placeholder)
        // The heading the refusal points at carries the same commands, so the hint and the README cannot drift apart.
        const readme = yield* fs.readFileString(path.join((yield* checkout).cli, 'README.md'))
        assert.include(readme, '## Serving on a LAN or a tailnet')
        assert.include(readme, 'notre secrets set LAN_SERVE_TOKEN')
        assert.include(readme, JSON.stringify(entry), 'the entry is copyable as it is, for an empty token list')
        assert.include(readme, 'notre config set server.tokens')
        assert.include(readme, 'fleet.listen')
      }),
    30_000,
  )

  live(
    'mints the owner token on loopback, prints a login link, and the redeemed session calls threads.list',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ server: { host: '127.0.0.1', port: 0, expose: ['@default', '@ui'] } }))
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve'], terminal: true })
        const lines: Array<string> = []
        const line = yield* untilLine(cli, 'web UI: ')
        lines.push(line)
        const link = line.slice('web UI: '.length).split('  (one use')[0] ?? ''
        assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#login=/u)
        const at = link.indexOf('#login=')
        const code = link.slice(at + '#login='.length)
        const origin = new URL(link).origin

        const exchanged = yield* post({
          url: `${origin}/web/login`,
          body: JSON.stringify({ code }),
          headers: { origin, 'content-type': 'application/json' },
        })
        assert.strictEqual(exchanged.status, 200, exchanged.body)
        const session = Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(exchanged.body)
        const listed = yield* post({ url: `${origin}/invoke/threads.list`, body: '{}', headers: { authorization: `Bearer ${session.token}` } })
        assert.strictEqual(listed.status, 200, listed.body)
        assert.include(listed.body, '"threads"')

        // The minted value is in the home (0600), never in the output.
        const secret = yield* fs.readFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'))
        assert.match(secret, /^[0-9a-f]{64}$/u)
        assert.notInclude((yield* cli.stderr) + lines.join('\n'), secret)
        const config = yield* fs.readFileString(path.join(dirs.home, 'config.json'))
        assert.include(config, '"token": "secret:SERVER_OWNER"')
        assert.notInclude(config, secret)
        const stderr = yield* cli.stderr
        yield* cli.stop
        const minted = stderr.split('\n').find(line => line.includes('server: minted'))
        assert.isDefined(minted, stderr)
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-owner-token',
          command: 'notre serve (loopback, empty server.tokens)',
          text: `${minted ?? ''}\nweb UI: <link printed on the terminal>\n`,
          replace: [[dirs.home, '<home>']],
        })
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // One in-process server profile: runtime boot, plugin load, a bind and a login round trip.
    60_000,
  )

  live(
    'with web-auth off it refuses a bind other machines reach, and on loopback prints the address with no link',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const signInOff = { plugins: { builtin: { 'web-auth': { enabled: false } } } }
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify(signInOff))
        const refused = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['serve', '--host', '0.0.0.0'] })
        assert.strictEqual(refused.exitCode, 1)
        assert.include(refused.stderr, 'web-auth is off, so binding 0.0.0.0 would let every machine')
        assert.include(refused.stderr, 'notre plugins enable web-auth')
        assert.include(refused.stderr, 'notre config set server.host 127.0.0.1')
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'secrets')), 'nothing was minted for a refused bind')

        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: true })
        const line = yield* untilLine(cli, 'web UI: ')
        assert.match(line, /^web UI: http:\/\/127\.0\.0\.1:\d+ {2}\(this machine only; sign-in is off\)$/u)
        assert.notInclude(line, '#login=', 'nobody signs in, so there is no link to print')
        yield* cli.stop
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-sign-in-off',
          command: 'notre serve --host 0.0.0.0 (web-auth off)',
          text: refused.output,
          replace: [],
        })
      }),
    // A refused start, then one runtime boot, plugin load and bind.
    60_000,
  )

  live(
    'prints the one-use link itself on loopback even without a terminal, and it redeems',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: false })
        const line = yield* untilLine(cli, 'web UI: ')
        assert.include(line, '#login=', `a loopback bind prints its link, not a second command: ${line}`)
        const link = line.slice('web UI: '.length).split('  (one use')[0] ?? ''
        assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#login=/u)
        const at = link.indexOf('#login=')
        const code = link.slice(at + '#login='.length)
        const origin = new URL(link).origin
        const exchanged = yield* post({
          url: `${origin}/web/login`,
          body: JSON.stringify({ code }),
          headers: { origin, 'content-type': 'application/json' },
        })
        assert.strictEqual(exchanged.status, 200, exchanged.body)
        yield* cli.stop
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // A runtime boot, plugin load, a bind and a login round trip: the same budget as the terminal path above.
    60_000,
  )

  live(
    'under a service unit its stdout is serve.log, so a loopback bind prints the address and `notre web sign-in`, never a code',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const cli = yield* startCli({
          home: dirs.home,
          project: dirs.project,
          args: ['serve', '--port', '0'],
          terminal: false,
          env: { NOTRECODE_SERVE_UNIT: 'notrecode-serve.service' },
        })
        const line = yield* untilLine(cli, 'web UI: ')
        assert.match(line, /^web UI: http:\/\/127\.0\.0\.1:\d+ — sign in with: notre web sign-in$/u)
        assert.notInclude(line + (yield* cli.stderr), '#login=', 'a code written into serve.log is a credential in a file')
        yield* cli.stop
      }),
    // One runtime boot, plugin load and bind.
    60_000,
  )

  live(
    'on a fresh home the minted owner credential serves the page: ui.contributions and threads.list, and no @ui hint',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: true })
        const line = yield* untilLine(cli, 'web UI: ')
        const link = line.slice('web UI: '.length).split('  (one use')[0] ?? ''
        assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/#login=/u)
        const at = link.indexOf('#login=')
        const code = link.slice(at + '#login='.length)
        const origin = new URL(link).origin

        const exchanged = yield* post({
          url: `${origin}/web/login`,
          body: JSON.stringify({ code }),
          headers: { origin, 'content-type': 'application/json' },
        })
        assert.strictEqual(exchanged.status, 200, exchanged.body)
        const session = Schema.decodeUnknownSync(Schema.fromJsonString(webRedeem.output))(exchanged.body)
        for (const operation of ['ui.contributions', 'threads.list']) {
          const answer = yield* post({ url: `${origin}/invoke/${operation}`, body: '{}', headers: { authorization: `Bearer ${session.token}` } })
          assert.strictEqual(answer.status, 200, `${operation} over the owner session: ${answer.body}`)
        }

        // The zero-config path never rewrites the exposure list: the minted owner credential itself carries @ui and @admin.
        const config = yield* fs.readFileString(path.join(dirs.home, 'config.json'))
        assert.notInclude(config, '"expose"', config)
        const stderr = yield* cli.stderr
        yield* cli.stop
        assert.notInclude(stderr, 'server.expose', 'no @ui hint on the path that now works out of the box')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-owner-ui',
          command: 'notre serve --port 0 (fresh home)',
          text: `${stderr.split('\n').find(line => line.includes('server: minted')) ?? ''}\nweb UI: <link printed on the terminal>\nui.contributions: 200\nthreads.list: 200\n`,
          replace: [[dirs.home, '<home>']],
        })
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // A full runtime boot, plugin load, a bind, a login round trip and two calls: the same budget as the test above.
    60_000,
  )
})

/** The two endpoints `notre serve` binds: what `--json` declares for it (`{url, wsUrl} once bound`). */
const Endpoints = Schema.Struct({ url: Schema.String, wsUrl: Schema.String })
const decodeEndpoints = Schema.decodeUnknownSync(Schema.fromJsonString(Endpoints))

/** A scratch home with LAN listening turned on and the one token entry a LAN bind needs. */
const lanHome = Effect.gen(function* () {
  const dirs = yield* scratch
  const stored = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'set', 'LAN_SERVE_TOKEN'], stdin: 'placeholder-lan-bind-token' })
  assert.isTrue(stored.success, stored.output)
  const entry = [{ token: 'secret:LAN_SERVE_TOKEN', participant: { id: 'lan-operator', kind: 'human' } }]
  for (const [key, value] of [
    ['server.tokens', JSON.stringify(entry)],
    ['server.lan.enabled', 'true'],
  ] as const) {
    const written = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', key, value] })
    assert.isTrue(written.success, written.output)
  }

  return dirs
})

/** What a non-terminal `notre serve` (serve.log) prints up to its `web UI:` line. */
const linesUntilWebUi = (cli: { readonly nextLine: Effect.Effect<string> }) =>
  Effect.gen(function* () {
    const lines: Array<string> = []
    for (;;) {
      const line = yield* cli.nextLine.pipe(Effect.timeout('20 seconds'))
      lines.push(line)
      if (line.startsWith('web UI: ')) return lines
    }
  })

describe('notre serve: the endpoints it bound, read by a person and by a script', () => {
  live(
    '--json prints the declared {url, wsUrl} for an ephemeral bind, and the one-use link stays off the stream',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0', '--json'], terminal: false })
        const bound = decodeEndpoints(yield* cli.nextLine)
        assert.match(bound.url, /^http:\/\/127\.0\.0\.1:\d+$/u, 'one JSON line carries the http endpoint')
        const port = new URL(bound.url).port
        assert.isAbove(Number(port), 1024, '--port 0 binds an ephemeral port instead of server.port')
        assert.strictEqual(new URL(bound.wsUrl).port, port, 'the socket endpoint is the same bind as the page')
        assert.match(bound.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+(?:\/|$)/u, 'the socket URL is the same bind')

        // The address answers once it is printed: the record and the line land after the socket is bound.
        const refused = yield* post({
          url: `${bound.url}/web/login`,
          body: JSON.stringify({ code: 'not-a-real-code' }),
          headers: { origin: bound.url, 'content-type': 'application/json' },
        })
        assert.isAtLeast(refused.status, 400, `the bound address serves HTTP: ${refused.body}`)

        const announced = yield* untilStderr(cli, 'web UI: ')
        assert.isTrue(Option.isSome(announced), 'the serve log names the way in')
        const stderr = Option.getOrElse(announced, () => '')
        assert.notInclude(stderr, '#login=', 'a machine stream never carries a one-use link')
        assert.include(stderr, 'notre web sign-in', 'it names the command that mints one instead')
        yield* cli.stop
        // Interrupting goes through the same finalizer Ctrl-C does: the recorded address is gone, so `notre web sign-in`
        // cannot point at a dead port.
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'servers', 'served.json')), 'an interrupted serve forgets its address')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-json-endpoints',
          command: 'notre serve --port 0 --json',
          text: `${JSON.stringify(bound)}\n`,
          replace: [
            [bound.url, '<url>'],
            [bound.wsUrl, '<ws url>'],
          ],
        })
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // A full runtime boot, a bind, an HTTP round trip, then the same run stopped.
    60_000,
  )

  live(
    'names the endpoints on a terminal, so a person reads which address is the page and which is the socket',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: true })
        const http = yield* cli.nextLine
        assert.match(http, /^http {4}http:\/\/127\.0\.0\.1:\d+$/u, `the page endpoint is named: ${http}`)
        const socket = yield* cli.nextLine
        assert.match(socket, /^ws {6}ws:\/\/127\.0\.0\.1:\d+(?:\/|$)/u, `the socket endpoint is named: ${socket}`)
        assert.strictEqual(socket.slice('ws      '.length).replace(/^ws/u, 'http'), http.slice('http    '.length), 'one bind, two protocols')
        const link = yield* untilLine(cli, 'web UI: ')
        assert.include(link, '#login=', 'a terminal still gets its way in')
        yield* cli.stop
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // A runtime boot and a bind: the same budget as the JSON path above.
    60_000,
  )

  live(
    'a LAN bind prints the Wi-Fi address a phone opens, not the wildcard it bound, into serve.log',
    () =>
      Effect.gen(function* () {
        const dirs = yield* lanHome
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: false })
        const lines = yield* linesUntilWebUi(cli)
        yield* cli.stop
        const printed = lines.join('\n')
        const lan = lines.find(line => line.startsWith('lan '))
        assert.isDefined(lan, `this machine has a non-loopback IPv4 address to announce: ${printed}`)
        const wifi = new URL((lan ?? '').slice('lan '.length).trim()).host
        assert.notInclude(printed, '0.0.0.0', 'no printed link names the wildcard a phone cannot open')
        assert.strictEqual(new URL(lines[0] ?? '').host, wifi, 'the page endpoint is the Wi-Fi address')
        assert.include(lines.find(line => line.startsWith('web UI: ')) ?? '', `http://${wifi}`)
        assert.notInclude(printed, '#login=', 'serve.log still carries no one-use code')
      }),
    60_000,
  )

  live(
    'a successor binds the LAN when its predecessor recorded no --host of its own, whatever --host an older build forwarded',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* lanHome
        // An older build restarted with `--host <its own bind>` every time: that word is no owner's pin.
        const cli = yield* startCli({
          home: dirs.home,
          project: dirs.project,
          args: ['serve', '--successor', '--host', '127.0.0.1', '--port', '0'],
          terminal: false,
        })
        const lines = yield* linesUntilWebUi(cli)
        const record = yield* fs.readFileString(path.join(dirs.home, 'servers', 'served.json'))
        yield* cli.stop
        assert.notMatch(lines[0] ?? '', /^http:\/\/127\.0\.0\.1:/u, `server.lan.enabled binds the LAN: ${lines.join('\n')}`)
        assert.notInclude(record, '127.0.0.1', 'the record pins no host for the next restart')
      }),
    60_000,
  )
})

const LoginLink = Schema.Struct({ link: Schema.String })

const webSignIn = (dirs: { readonly home: string; readonly project: string }) =>
  runCliIn({ home: dirs.home, project: dirs.project, args: ['web', 'sign-in', '--json'] }).pipe(
    Effect.map(result => ({
      result,
      link: result.success ? Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(LoginLink))(result.stdout.trim())) : undefined,
    })),
  )

describe('notre web sign-in', () => {
  live(
    'refuses when no `notre serve` runs, naming the command that serves the page, and prints no link',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const { result, link } = yield* webSignIn(dirs)
        assert.isFalse(result.success, 'a link nothing answers is a refusal')
        assert.isUndefined(link, 'no login link is printed')
        assert.notInclude(result.stdout, '#login=', 'stdout never holds a dead link')
        assert.include(result.failure?.message ?? '', 'no `notre serve` is running', 'the refusal says what is missing')
        assert.include(result.failure?.hint ?? '', 'notre serve', 'the hint names the command that starts the server')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-login-no-server',
          command: 'notre web sign-in (no server)',
          text: `error: ${result.failure?.message ?? ''}\nhint: ${result.failure?.hint ?? ''}\n`,
          replace: [[dirs.home, '<home>']],
        })
      }),
    20_000,
  )

  live(
    'points at the address the running server bound, and the code redeems there',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], terminal: true })
        const line = yield* cli.nextLine
        assert.match(line, /^http {4}http:\/\/127\.0\.0\.1:\d+$/u, 'serve names the address it bound')
        const served = line.slice('http    '.length)
        yield* untilLine(cli, 'web UI: ')

        const { result, link } = yield* webSignIn(dirs)
        assert.isTrue(result.success, result.stderr)
        const minted = link?.link ?? ''
        assert.match(minted, /^http:\/\/127\.0\.0\.1:\d+\/#login=/u)
        assert.strictEqual(new URL(minted).origin, served, 'the link points at the server that answers, not at config default port 7340')
        const code = minted.slice(minted.indexOf('#login=') + '#login='.length)
        const exchanged = yield* post({
          url: `${served}/web/login`,
          body: JSON.stringify({ code }),
          headers: { origin: served, 'content-type': 'application/json' },
        })
        assert.strictEqual(exchanged.status, 200, `the minted link redeems at the served address: ${exchanged.body}`)
        yield* cli.stop
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    // One in-process server plus one one-shot CLI runtime boot (SQLite shared with the server).
    60_000,
  )
})
