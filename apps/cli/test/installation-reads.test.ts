import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Host } from '@notrecode/host'
import { LkgStatus, ServeStatus } from '@notrecode/runtime-contracts/installation-reads'
import { ConfigProvider, Effect, FileSystem, Path, Schema } from 'effect'
import { LkgStore } from '../src/lkg/store.ts'

/**
 * `serve.status` and `lkg.status` as an agent calls them: through the registry, on a scratch home whose files hold a
 * password and check output. The answers say what the commands say and carry neither.
 */

const password = 'home-password-that-must-not-travel'
const checkOutput = 'check output that must not travel'

const call = Effect.fn('installation read call')(function* <A, I>(input: {
  readonly dirs: { readonly home: string; readonly project: string }
  readonly operation: string
  readonly output: Schema.Codec<A, I>
}) {
  const run = yield* runCliIn({ home: input.dirs.home, project: input.dirs.project, args: ['ops', 'run', input.operation, '--json'] })
  assert.strictEqual(run.exitCode, 0, run.stderr)
  for (const secret of [password, checkOutput]) assert.notInclude(run.stdout, secret)

  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(input.output))(run.stdout)
})

describe('what an agent can read about this installation', () => {
  it.live('an installation with no server and no pinned build says so', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      assert.strictEqual((yield* call({ dirs, operation: 'serve.status', output: ServeStatus })).state, 'stopped')
      const lkg = yield* call({ dirs, operation: 'lkg.status', output: LkgStatus })
      assert.deepStrictEqual(lkg, { current: null, newerMigrations: [], autoFallback: false, launcherInstalled: false, versions: [] })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the server record is answered without its password', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { pid } = yield* Host
      const servers = path.join(dirs.home, 'servers')
      yield* fs.makeDirectory(servers, { recursive: true })
      // The lock names another live-looking pid, so the read reports the server and calls nothing.
      yield* fs.writeFileString(
        path.join(servers, 'served.json'),
        JSON.stringify({ schema: 3, pid, url: 'http://127.0.0.1:9', startedAt: 1, safe: false, safeHint: null, build: 'b1', version: 'v1', password }),
      )
      yield* fs.writeFileString(path.join(servers, 'serve.lock'), JSON.stringify({ pid: 2_000_000_000 }))
      const status = yield* call({ dirs, operation: 'serve.status', output: ServeStatus })
      assert.strictEqual(status.state, 'unverified')
      assert.strictEqual(status.pid, pid)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the pinned build names its checks without their output', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const paths = yield* LkgStore.paths({ home: dirs.home }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))))
      const at = '2026-12-26T10:00:00.000Z'
      yield* LkgStore.writeManifest({
        directory: `${paths.versions}/good`,
        manifest: {
          schemaVersion: 1,
          id: 'good',
          version: '0.0.1',
          hash: 'hash',
          builtAt: at,
          promotedAt: at,
          source: null,
          node: 'node',
          entries: { node: 'dist/notre.mjs', bun: null },
          migrations: [],
          checks: [{ name: 'boot', runtime: 'node', ok: true, detail: checkOutput }],
        },
      })
      yield* LkgStore.setCurrent({ paths, id: 'good' })
      const status = yield* call({ dirs, operation: 'lkg.status', output: LkgStatus })
      assert.deepStrictEqual(status.current, {
        id: 'good',
        version: '0.0.1',
        builtAt: at,
        promotedAt: at,
        commitId: null,
        checks: [{ name: 'boot', runtime: 'node', ok: true }],
      })
      assert.deepStrictEqual(status.versions, ['good'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
