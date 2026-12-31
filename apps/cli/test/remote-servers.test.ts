import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it, vi } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

// A cancelled test (--bail, a timeout) is interrupted inside a 2 s hook. Its in-process `notre serve` then finishes the
// handlers a `--server` call it was answering had started, before the listener closes: 0.3-2.0 s measured on two pinned
// cores (taskset -c 0,1, 2026-12-02) once the server stopped waiting on the client's idle sockets. The hook gets that
// drain.
vi.setConfig({ hookTimeout: 6_000 })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The client's own installation token: wrong for the server, so `--remote-url` must fail where `--server` succeeds. */
const clientToken = 'client-installation-token'
const clientEnv = { NOTRECODE_SECRET_CLIENT_OWN: clientToken }

/** A fresh client home whose secret store is the plain 0600 file (never this machine's keyring) and whose own server
 * token is a value the remote server does not accept: `--server` must use the paired server's token instead. */
const clientHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify(
      {
        server: { tokens: [{ token: 'secret:CLIENT_OWN', participant: { id: 'local', kind: 'human' } }] },
        plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
      },
      null,
      2,
    ),
  )

  return dirs
})

/** The server home, and the address it bound with its own minted owner credential. */
const serving = (dirs: Scratch) => startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'] })

const notre = (dirs: Scratch, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  runCliIn({ home: dirs.home, project: dirs.project, args, env: { ...clientEnv, ...env } })

const Servers = Schema.fromJsonString(Schema.Struct({ servers: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String })) }))
const Status = Schema.fromJsonString(Schema.Struct({ mode: Schema.String, home: Schema.String, project: Schema.NullOr(Schema.String) }))

/** The one-time code `notre web sign-in` prints; the link itself stays out of the logs. */
const codeIn = (output: string): string => {
  const match = /#login=([A-Za-z0-9_-]{20,})/u.exec(output)
  assert.isDefined(match, `a login link is printed: ${output}`)
  return match?.[1] ?? ''
}

describe('notre servers: pairing a remote serve instead of hand-building a home', () => {
  live(
    'add stores the redeemed token in the secret store, list prints the servers, --server calls with that token, remove forgets both',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const server = yield* scratch
        const client = yield* clientHome
        const remote = yield* serving(server)
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)

        // The server mints the one-use link itself, exactly as the trial's operator had to run by hand.
        const login = yield* notre(server, ['web', 'sign-in', '--json'])
        assert.isTrue(login.success, login.output)
        const code = codeIn(login.stdout)
        assert.include(login.stdout, '#login=')

        const paired = yield* notre(client, ['servers', 'add', 'vps', url, '--code', code])
        assert.isTrue(paired.success, paired.output)
        assert.include(paired.stdout, 'paired vps')
        assert.include(paired.output, 'secret:SERVER_VPS')
        assert.notInclude(paired.output, code, 'the one-time code is never echoed back')
        // The token was written through the secret store, and no output printed its value.
        const stored = yield* fs.readFileString(path.join(client.home, 'secrets', 'store.json'))
        assert.include(stored, 'SERVER_VPS')
        const token = /"SERVER_VPS"\s*:\s*"([^"]+)"/u.exec(stored)?.[1] ?? ''
        assert.isAbove(token.length, 20)
        assert.notInclude(paired.output, token, 'the session token never appears in output')
        assert.notInclude(login.output, token)

        const listed = yield* notre(client, ['servers', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        assert.deepStrictEqual(Schema.decodeUnknownSync(Servers)(listed.stdout).servers, [{ name: 'vps', url }])

        // The human read is one row per server, name in one column and the address whole beside it: a tab has no width,
        // so a tab-separated row lines up on no terminal (plans/work/cli-output.md).
        const listedHuman = yield* notre(client, ['servers', 'list'])
        assert.isTrue(listedHuman.success, listedHuman.output)
        assert.include(listedHuman.stdout, `vps ${url}`)
        assert.notInclude(listedHuman.stdout, '\t')

        // The bug the trial hit: a home that already has its own token would send that one to another host. `--server`
        // must send the paired server's token instead; `--remote-url` from this home sends the wrong one and is refused.
        const here = yield* notre(client, ['status', '--server', 'vps', '--json'])
        assert.isTrue(here.success, here.output)
        const status = Schema.decodeUnknownSync(Status)(here.stdout)
        assert.strictEqual(status.home, server.home)
        assert.strictEqual(status.mode, 'server')
        const wrongToken = yield* notre(client, ['status', '--remote-url', url, '--json'])
        assert.isFalse(wrongToken.success, 'the client installation token is not the server’s')
        assert.include(wrongToken.failure?.message ?? '', '401')

        // A generated command and a hand-written one both take it.
        assert.isTrue((yield* notre(client, ['threads', 'list', '--server', 'vps'])).success)
        const created = yield* notre(client, ['threads', 'new', 'paired thread', '--server', 'vps', '--json'])
        assert.isTrue(created.success, created.output)

        // A generated command whose input field is named `server` keeps that flag (as `--server-value`, beside the
        // paired-server alias): the whole tree must still build.
        const webOpen = yield* notre(client, ['web', 'open', '--help'])
        assert.isTrue(webOpen.success, webOpen.output)
        assert.include(webOpen.stdout, '--server-value')
        assert.include(webOpen.stdout, '--remote-url')

        const removed = yield* notre(client, ['servers', 'remove', 'vps', '--yes'])
        assert.isTrue(removed.success, removed.output)
        assert.deepStrictEqual(Schema.decodeUnknownSync(Servers)((yield* notre(client, ['servers', 'list', '--json'])).stdout).servers, [])
        const gone = yield* notre(client, ['servers', 'list'])
        assert.match(gone.stdout, /^no server is paired/u)
        assert.match(gone.stdout, /\nnext: `notre servers add` — the `#login=` code/u)
        const unknown = yield* notre(client, ['status', '--server', 'vps'])
        assert.isFalse(unknown.success)
        assert.include(unknown.failure?.message ?? '', 'no server is named vps')
        assert.include(unknown.failure?.hint ?? '', 'notre servers add')
      }),
    // Two `notre serve`-sized boots (one server, the owner minting), then ten CLI boots on two fresh homes.
    180_000,
  )

  live(
    'add rejects a bad code and refuses an unknown name, leaving no server behind',
    () =>
      Effect.gen(function* () {
        const client = yield* clientHome
        const server = yield* scratch
        const remote = yield* serving(server)
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)

        const refused = yield* notre(client, ['servers', 'add', 'bad', url, '--code', 'not-a-real-code'])
        assert.isFalse(refused.success)
        assert.include(refused.failure?.message ?? '', 'refused the code')
        assert.include(refused.failure?.hint ?? '', 'notre web sign-in')
        const listed = yield* notre(client, ['servers', 'list', '--json'])
        assert.deepStrictEqual(Schema.decodeUnknownSync(Servers)(listed.stdout).servers, [])

        const noCode = yield* notre(client, ['servers', 'add', 'bad', url])
        assert.isFalse(noCode.success)
        assert.include(noCode.failure?.message ?? '', 'no one-time code')
        // A one-time code is opaque: half of them start with a dash, and one whose letters held `h` set the help flag
        // instead, so the command printed its own help and exited 0 without pairing anything (main check 2026-12-22).
        const dashed = yield* notre(client, ['servers', 'add', 'dashed', url, '--code', '-hnotacode0123456789abcdef'])
        assert.isFalse(dashed.success, dashed.output)
        assert.include(dashed.failure?.message ?? '', 'refused the code')
        assert.notInclude(dashed.stdout, 'DESCRIPTION', 'the code reaches its flag, so no help is printed')
        assert.deepStrictEqual(Schema.decodeUnknownSync(Servers)((yield* notre(client, ['servers', 'list', '--json'])).stdout).servers, [])
        const unknown = yield* notre(client, ['servers', 'remove', 'nope', '--yes'])
        assert.isFalse(unknown.success)
        assert.include(unknown.failure?.message ?? '', 'no server is named nope')
      }),
    // One server boot, then four CLI boots.
    120_000,
  )
})

describe('an unreachable server is reported as the server it is', () => {
  // The QA session, with the server killed: `--server vps` answered "could not reach the installation's server at
  // http://…" and told the reader to start it on that address "or pass --url", a flag no command takes, and to look at
  // `config server.host/server.port`, which is not where a pairing's address lives. The server is a different machine:
  // nothing here can start it, and the address is the pairing's.
  live(
    'a paired server that does not answer is named, with the pairing commands that repair it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // A token the thin path can read (the home's own `secrets/<ALIAS>` file), so the call reaches the socket and
        // fails on the connection rather than on the credential.
        yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_VPS'), 'a-token-this-test-never-prints')
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify(
            {
              plugins: { builtin: { 'paired-servers': { config: { servers: [{ name: 'vps', url: 'http://127.0.0.1:49998', token: 'secret:SERVER_VPS' }] } } } },
            },
            null,
            2,
          ),
        )
        const refused = yield* notre(dirs, ['threads', 'list', '--server', 'vps'])
        assert.isFalse(refused.success)
        assert.include(refused.failure?.message ?? '', 'paired server vps')
        assert.include(refused.failure?.message ?? '', 'http://127.0.0.1:49998')
        assert.notInclude(refused.failure?.message ?? '', "installation's server")
        assert.include(refused.failure?.hint ?? '', 'notre servers list')
        assert.include(refused.failure?.hint ?? '', 'notre servers add vps')
        assert.notInclude(refused.failure?.hint ?? '', 'server.host')
        assert.notInclude(refused.failure?.hint ?? '', '`--url`')
      }),
    // One CLI boot on one scratch home: it fails on a closed port, so nothing listens.
    60_000,
  )
})

describe('an address a pairing already holds is reachable advice, not a config edit', () => {
  /** A client home that paired one server by hand and holds no `server.tokens` of its own. */
  const pairedOnly = (url: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      yield* fs.writeFileString(
        path.join(dirs.home, 'config.json'),
        JSON.stringify(
          {
            plugins: {
              builtin: {
                'secret-stores': { config: { writeTo: 'file' } },
                'paired-servers': { config: { servers: [{ name: 'vps', url, token: 'secret:SERVER_VPS' }] } },
              },
            },
          },
          null,
          2,
        ),
      )

      return dirs
    })

  // The QA session's dead end: `--help` documents `--remote-url` as the way to reach a `notre serve --port 0` address, and
  // on a home whose only token is a pairing it answered "this installation has no server token … add one with
  // `notre config edit`", which is the one thing the user must not do. Two boots, no server.
  live(
    '--remote-url names the paired server that holds that address, and stays quiet about a stranger',
    () =>
      Effect.gen(function* () {
        const client = yield* pairedOnly('http://127.0.0.1:49999')
        const refused = yield* notre(client, ['threads', 'list', '--remote-url', 'http://127.0.0.1:49999'])
        assert.isFalse(refused.success)
        assert.include(refused.failure?.message ?? '', 'no server token')
        assert.include(refused.failure?.hint ?? '', '--server vps')
        assert.notInclude(refused.failure?.hint ?? '', 'notre config edit')

        // An address nothing knows keeps the pairing advice it had: no `--server` to name.
        const stranger = yield* notre(client, ['threads', 'list', '--remote-url', 'http://127.0.0.1:49998'])
        assert.isFalse(stranger.success)
        assert.include(stranger.failure?.hint ?? '', 'notre servers add')
        assert.notInclude(stranger.failure?.hint ?? '', '--server vps')
      }),
    // Two CLI boots on one scratch home.
    60_000,
  )
})

/** `notre server status --json`, whose shape `--json` keeps even when the human form changed (`plans/work/cli-output.md`). */
const ServerStatus = Schema.fromJsonString(Schema.Struct({ home: Schema.String, servers: Schema.Array(Schema.Unknown) }))

describe('an empty read says what is empty, where, and the one command that fills it', () => {
  // Two CLI boots each, on a home that holds nothing.
  live(
    'notre servers list names the command that pairs one, in one column per value',
    () =>
      Effect.gen(function* () {
        const client = yield* clientHome
        const listed = yield* notre(client, ['servers', 'list'])
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /^no server is paired on this installation\nnext: `notre servers add` — the `#login=` code/u)
        assert.deepStrictEqual(Schema.decodeUnknownSync(Servers)((yield* notre(client, ['servers', 'list', '--json'])).stdout).servers, [])
      }),
    60_000,
  )

  live(
    'notre server status reports the idle home and the command that starts one, in 80 cells',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const shown = yield* notre(dirs, ['server', 'status'])
        assert.isTrue(shown.success, shown.output)
        const lines = shown.stdout.trimEnd().split('\n')
        assert.deepStrictEqual(lines.slice(0, 2), [
          `· no shared server for ${dirs.home}`,
          'next: `notre server restart` — starts one now (or run `notre` in a project)',
        ])
        // The vocabulary holds at the narrowest width the recorder drives, once the scratch path reads as a person's own
        // home (`~/s` is what the recorder substitutes): no line needs a second row to say its piece.
        for (const line of lines) assert.isAtMost(presentation.cellWidth(line.replaceAll(dirs.home, '~/s')), 80, `80 cells: ${line}`)
        assert.deepStrictEqual(Schema.decodeUnknownSync(ServerStatus)((yield* notre(dirs, ['server', 'status', '--json'])).stdout), {
          home: dirs.home,
          servers: [],
        })
      }),
    60_000,
  )
})

describe('two names for one address are shown as two, and the list says which flag picks one', () => {
  /**
   * A home that paired the same server under two names, one pasted with the trailing slash and one without, plus a third
   * at an address of its own. Nothing about the pairing is wrong: the two names may carry different permissions, so the
   * read keeps both rows and only has to say that `--server` is what chooses between them.
   */
  const duplicated = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify(
        {
          plugins: {
            builtin: {
              'secret-stores': { config: { writeTo: 'file' } },
              'paired-servers': {
                config: {
                  servers: [
                    { name: 'box2', url: 'http://127.0.0.1:49997', token: 'secret:SERVER_BOX2' },
                    { name: 'box', url: 'http://127.0.0.1:49997/', token: 'secret:SERVER_BOX' },
                    { name: 'elsewhere', url: 'http://127.0.0.1:49996', token: 'secret:SERVER_ELSEWHERE' },
                  ],
                },
              },
            },
          },
        },
        null,
        2,
      ),
    )

    return dirs
  })

  // The remote #6 finding: two names for one address listed as two plain rows, so nothing said which `--server` to pass.
  live(
    'the list keeps both names, warns once for the shared address, and never prints a token reference',
    () =>
      Effect.gen(function* () {
        const dirs = yield* duplicated
        const listed = yield* notre(dirs, ['servers', 'list'])
        assert.isTrue(listed.success, listed.output)
        for (const name of ['box', 'box2', 'elsewhere']) assert.include(listed.stdout, name, `every paired name is still listed: ${listed.stdout}`)
        assert.include(listed.stdout, 'http://127.0.0.1:49997', 'the shared address reads whole beside each name')
        assert.include(listed.stdout, 'http://127.0.0.1:49996')

        // One warning for the duplicated address, the two names sorted so the line does not depend on the stored order,
        // and nothing for the third.
        const warnings = listed.stderr.split('\n').filter(line => line.startsWith('warning:'))
        assert.deepStrictEqual(warnings, ['warning: http://127.0.0.1:49997 is paired as box, box2; use --server <name> to choose.'])
        assert.notInclude(listed.output, 'secret:', 'a read names no token reference')

        // Display-only: `--json` still answers the three rows it answered before, with no warning field.
        const json = yield* notre(dirs, ['servers', 'list', '--json'])
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(
          Schema.decodeUnknownSync(Servers)(json.stdout).servers.map(entry => entry.name),
          ['box2', 'box', 'elsewhere'],
        )
        const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(json.stdout)
        assert.deepStrictEqual(Object.keys(decoded), ['servers'], 'no warning field joined the JSON shape')
        assert.notInclude(json.stdout, 'warning')

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'servers-duplicate-address',
          command: 'notre servers list # box and box2 were paired at one address, one pasted with a trailing slash',
          text: listed.output,
          replace: [
            [dirs.home, '<scratch>'],
            [dirs.project, '<scratch>'],
          ],
        })
      }),
    // Three in-process CLI boots on one scratch home: no server, no connection.
    60_000,
  )
})
