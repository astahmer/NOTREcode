import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { pluginsConfigure } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

const boots = 30_000
const relay = (relayUrl: string) => ({ transport: 'relay', relayUrl })

/**
 * Multiplayer M67 (D161): `config set` refuses a plain-http relay address to another machine when it is written, but
 * `plugins configure chat-bridge --config …` writes the same `plugins.builtin.chat-bridge.config` without the config
 * service, so it took the address the bridge then refuses at load. A built-in's `writeProblems` holds on that path too,
 * and, as there, a value config.json already held is not refused again.
 */
describe('plugins.configure and a built-in’s writeProblems (M67)', () => {
  it.live(
    'a plain-http relay address to another machine is refused, and one already written does not block another change',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const installation = path.join(dirs.home, 'config.json')
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const refused = yield* Effect.flip(
              kernel.invoke(pluginsConfigure, { id: 'chat-bridge', config: relay('http://hub.example.com:7340/chat-bridge/relay') }),
            )
            assert.strictEqual(refused._tag, 'PluginConfigInvalid')
            if (refused._tag !== 'PluginConfigInvalid') return
            assert.include(refused.message, 'plain http')
            assert.include(refused.hint, 'https://')
            assert.deepStrictEqual(
              refused.issues.map(issue => issue.path),
              ['relayUrl'],
            )
            assert.isFalse(yield* fs.exists(installation), 'nothing written')
            yield* kernel.invoke(pluginsConfigure, { id: 'chat-bridge', config: relay('http://127.0.0.1:7385/chat-bridge/relay') })
            yield* kernel.invoke(pluginsConfigure, { id: 'chat-bridge', config: relay('https://hub.example.com/chat-bridge/relay') })
          }),
        })

        // An address an older binary wrote stays configurable around it; a new plain-http one is still refused.
        yield* fs.writeFileString(
          installation,
          JSON.stringify({ plugins: { builtin: { 'chat-bridge': { config: relay('http://hub.example.com/chat-bridge/relay') } } } }),
        )
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(pluginsConfigure, { id: 'chat-bridge', config: { ...relay('http://hub.example.com/chat-bridge/relay'), routing: 'routed' } })
            const changed = yield* Effect.flip(
              kernel.invoke(pluginsConfigure, { id: 'chat-bridge', config: relay('http://other.example.com/chat-bridge/relay') }),
            )
            assert.strictEqual(changed._tag, 'PluginConfigInvalid', 'a new plain-http address is still refused')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
