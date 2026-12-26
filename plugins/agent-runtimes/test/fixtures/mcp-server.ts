import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { makeKernel } from '@notrecode/kernel/kernel'
import { makeHttpApp, mcpPlugin } from '@notrecode/mcp'
import { layerStaticTokens, makeNodeHttpServer } from '@notrecode/transport'
import { Config, Effect, FileSystem, Path } from 'effect'
import { HttpServer } from 'effect/http'
import { withHealth } from '../../../mcp/test/fixtures/health.ts'
import { journalPlugin } from '../../../mcp/test/fixtures/journal.ts'
import { services } from '../../../mcp/test/harness.ts'

/**
 * A server process a test kills: the real `/mcp` endpoint, recorded in the home as `notre serve` records itself. Each
 * call appends a line to `<home>/writes` or `<home>/reads` and never answers while `<home>/hold` exists.
 */
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* Config.String('TEST_HOME')
  const call = (ledger: string, answer: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(home, ledger), 'call\n', { flag: 'a' })
      if (yield* fs.exists(path.join(home, 'hold'))) return yield* Effect.never

      return answer
    }).pipe(Effect.orDie)
  const kernel = yield* makeKernel([
    mcpPlugin({ defaultExposures: false, callerWrites: 'guards' }),
    journalPlugin({ read: call('reads', `read by ${process.pid}`), write: call('writes', 'written') }),
  ])
  const owner = { id: 'owner', kind: 'human' as const }
  const password = `server-password-${globalThis.crypto.randomUUID()}`
  const tokens = layerStaticTokens(new Map([[password, { participant: owner, scope: {}, owner: true }]]))
  const app = yield* makeHttpApp({ kernel, onBehalfOf: owner, path: '/mcp' }).pipe(Effect.provide(tokens))
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(withHealth(password, app))
  const served = path.join(home, 'servers', 'served.json')
  yield* fs.writeFileString(`${served}.next`, JSON.stringify({ url: HttpServer.formatAddress(server.address), pid: process.pid, password }))
  yield* fs.rename(`${served}.next`, served)
  return yield* Effect.never
})

NodeRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(services())))
