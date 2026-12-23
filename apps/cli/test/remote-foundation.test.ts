import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runtimeInfo } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { withCaller } from '../src/caller.ts'
import { bufferedOutput } from '../src/output.ts'
import { runMainIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { remoteParity } from './parity.ts'

/**
 * The foundation the remote batches build on: one caller that hides where a call runs, and one parity helper that
 * proves a command prints the same locally and with `--remote-url`. Both are used by every later batch, so they are
 * proven here rather than left to the first migration.
 */

describe('the shared remote foundation', () => {
  it.live(
    'withCaller runs one handler both ways: locally in this process, remotely on the running serve',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        const buffered = yield* bufferedOutput
        const info = (target: { readonly _tag: 'Local' } | { readonly _tag: 'Remote'; readonly url: string | undefined }) =>
          withCaller(target, { capabilities: [] }, caller => caller.invoke(runtimeInfo, {})).pipe(
            // `withCaller` reads the home and resolves `secret:ME` from the environment, as a command's process does.
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                FetchHttpClient.layer,
                buffered.layer,
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SECRET_ME: 'me-token' },
                  }),
                ),
              ),
            ),
            Effect.mapError(error => new Error(error.message)),
          )

        const here = yield* info({ _tag: 'Local' })
        const there = yield* info({ _tag: 'Remote', url })
        assert.strictEqual(there.home, dirs.home, 'the remote call answers what the server read')
        assert.strictEqual(there.profile, 'server')
        assert.strictEqual(here.home, dirs.home)
        assert.notStrictEqual(here.profile, 'server')
        yield* server.stop
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` boots the whole CLI profile in this process, then one local and one remote call.
    120_000,
  )

  it.live(
    'remoteParity compares a command run locally with the same command sent to the server',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const parity = yield* remoteParity(dirs, { expose: ['@default'] })
        assert.match(parity.url, /^http:\/\//u)
        // `runs kinds` is a generated command over an operation `@default` already serves: identical both ways.
        yield* parity.check('runs-kinds', ['runs', 'kinds'])
        yield* parity.check('threads-list', ['threads', 'list'])
        yield* parity.check('threads-list-all', ['threads', 'list', '--all', '--limit', '1'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` plus six CLI boots, each opening this home's SQLite file: over 2 s at load 30.
    120_000,
  )
})

/**
 * One failure, one shape, wherever the call ran: a missing domain is the same failure locally and on the server, the
 * command classifies it the same way (exit 4 for a missing target) and `--json` answers one `schemaVersion: 1` document
 * on stderr with no `error:` line in front of it. OO4 keeps that equal while it rewrites the recovery hint.
 */
const Envelope = Schema.Struct({
  schemaVersion: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.Struct({ code: Schema.String, message: Schema.String, hint: Schema.String }),
})

describe('a domain failure reads the same here and on the server', () => {
  it.live(
    'a missing thread: one code, one JSON envelope on stderr, nothing on stdout',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // The same server a parity run would start: one `secret:ME` token and `@default` exposed to it.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }], expose: ['@default'] },
          }),
        )
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        const run = (args: ReadonlyArray<string>) => runMainIn({ home: dirs.home, project: dirs.project, args, env })
        const local = yield* run(['threads', 'show', 'nope', '--json'])
        const remote = yield* run(['threads', 'show', 'nope', '--json', '--remote-url', url])
        yield* server.stop

        const envelopeOf = (result: { readonly stdout: string; readonly stderr: string }) => {
          assert.strictEqual(result.stdout, '', 'a failed call writes its result nowhere')
          assert.notInclude(result.stderr, 'error: ', 'the envelope is the whole line, with no human prefix')
          assert.notInclude(result.stderr, 'hint: ')
          const lines = result.stderr.split('\n').filter(line => line !== '')
          assert.strictEqual(lines.length, 1, `one document, one line: ${result.stderr}`)
          return Schema.decodeUnknownSync(Envelope)(JSON.parse(lines[0] ?? '{}'))
        }
        const [here, there] = [envelopeOf(local), envelopeOf(remote)]
        assert.strictEqual(here.schemaVersion, 1)
        assert.strictEqual(here.ok, false)
        assert.strictEqual(there.error.code, here.error.code, 'the server classifies the failure the same way')
        assert.strictEqual(there.error.code, 'not_found')
        assert.strictEqual(remote.exitCode, local.exitCode, 'and exits the same')
        assert.strictEqual(local.exitCode, 4)
        assert.strictEqual(there.error.message, here.error.message)
        assert.strictEqual(there.error.hint, here.error.hint)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` plus two CLI boots in this process, each opening this home's SQLite file.
    120_000,
  )
})
