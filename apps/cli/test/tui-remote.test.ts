import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The token a pairing stores: a value this installation keeps, never something the person must export. */
const pairedToken = 'paired-session-token'
const alias = 'SERVER_VPS'

/**
 * `notre tui --url` against a server `notre servers add` paired (QA remote #2): the pairing's own token is used, so no
 * `NOTRECODE_TOKEN` is needed, and a refused credential or an absent server reads as the command's own words instead of a
 * stack trace. The pairing lives in `paired-servers.servers` (the one `notre servers add` writes) and its token in the secret
 * store, exactly as that command leaves them.
 */
const pairedHome = (options: { readonly url: string; readonly token: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify(
        {
          plugins: {
            builtin: { 'paired-servers': { enabled: true, config: { servers: [{ name: 'vps', url: options.url, token: `secret:${alias}` }] } } },
          },
        },
        null,
        2,
      ),
    )

    return { ...dirs, env: { [`NOTRECODE_SECRET_${alias}`]: options.token } }
  })

describe('notre tui drives a paired server without an exported token', () => {
  live(
    'a paired --url uses the stored token, and a server that does not answer says so in its own words',
    () =>
      Effect.gen(function* () {
        // Nothing listens on this port: the pairing's token is what makes the command reach the connection at all.
        const dead = 'http://127.0.0.1:1'
        const dirs = yield* pairedHome({ url: `${dead}/`, token: pairedToken })
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tui', '--url', dead], env: dirs.env })
        assert.isFalse(result.success, 'a server nobody answers for cannot open a session')
        assert.notInclude(result.output, 'needs a token', 'the pairing answered, so no variable is asked for')
        assert.include(result.failure?.message ?? '', 'did not answer', 'the address and what happened')
        assert.include(result.failure?.message ?? '', dead)
        assert.strictEqual(result.failure?.code, 'server_unreachable')
        assert.notInclude(result.failure?.message ?? '', pairedToken, 'the credential never appears')
        assert.notInclude(result.failure?.hint ?? '', pairedToken)
      }),
    // One in-process `notre` command: the pairing read, then a connection attempt the OS refuses at once.
    30_000,
  )

  live(
    'an address this installation never paired is refused, naming the command that pairs it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const unpaired = 'http://127.0.0.1:2'
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tui', '--url', unpaired] })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'is not a server this installation is paired with')
        assert.include(result.failure?.message ?? '', unpaired)
        assert.include(result.failure?.hint ?? '', 'notre servers add')
        assert.include(result.failure?.hint ?? '', 'notre web sign-in')
        assert.strictEqual(result.failure?.code, 'invalid_value')
      }),
    // One in-process `notre` command that reads the pairing store (there is no pairing) before it calls anything.
    30_000,
  )

  live(
    'a token the server refuses reads as a refused credential, and never as a rejection',
    () =>
      Effect.gen(function* () {
        const server = yield* scratch
        const remote = yield* startCli({ home: server.home, project: server.project, args: ['serve', '--port', '0'] })
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)
        // A pairing whose stored value the server does not know: the shape of a link paired months ago.
        const dirs = yield* pairedHome({ url, token: 'a-token-this-server-never-minted' })
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tui', '--url', url], env: dirs.env })
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'refused the token this command sent')
        assert.include(result.failure?.hint ?? '', 'notre servers add')
        assert.notInclude(result.output, 'a-token-this-server-never-minted', 'the credential never appears')
        assert.notInclude(result.output, 'unexpected: a defect', 'a refusal is not a defect')
      }),
    // One `notre serve`-sized boot, then one `notre tui` the server refuses before any frame is drawn.
    180_000,
  )
})
