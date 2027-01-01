import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { pluginsList, pluginsSuggest, suggestionPartKind } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

// Each test boots a runtime: seconds.
const boots = 30_000

const person: Invocation = { participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'suggest-person' }
const agent: Invocation = { participant: { id: 'agent:planner', kind: 'agent' }, scope: {}, correlationId: 'suggest-agent' }

describe('plugins.suggest', () => {
  it.live(
    'posts one message with the part, refuses an unknown or enabled id with a next step, and installs nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Suggestions' }).pipe(withInvocation(person))
            const sent = yield* kernel
              .invoke(pluginsSuggest, { thread: thread.id, plugin: 'presence', reason: 'See who is here while we edit.' })
              .pipe(withInvocation(agent))
            assert.isAbove(sent.messageId.length, 0)

            const page = yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(person))
            assert.lengthOf(page.messages, 1, 'one suggestion message, nothing else')
            const part = page.messages[0]?.parts.find(entry => entry._tag === 'Extension' && entry.kind === suggestionPartKind)
            assert.isDefined(part)
            if (part?._tag === 'Extension') assert.deepStrictEqual(part.data, { plugin: 'presence', reason: 'See who is here while we edit.' })

            const listed = yield* kernel.invoke(pluginsList, {}).pipe(withInvocation(person))
            assert.strictEqual(listed.find(plugin => plugin.id === 'presence')?.status, 'disabled', 'nothing was enabled or installed')

            const unknown = yield* Effect.flip(
              kernel.invoke(pluginsSuggest, { thread: thread.id, plugin: 'no-such-plugin', reason: 'It does not exist.' }).pipe(withInvocation(agent)),
            )
            assert.strictEqual(unknown._tag, 'PluginSuggestionRefused')
            if (unknown._tag === 'PluginSuggestionRefused') {
              assert.strictEqual(unknown.reason, 'not-in-catalog')
              assert.include(unknown.hint, 'notre plugins discover')
            }

            const enabled = yield* Effect.flip(
              kernel.invoke(pluginsSuggest, { thread: thread.id, plugin: 'threads', reason: 'It is already on.' }).pipe(withInvocation(agent)),
            )
            assert.strictEqual(enabled._tag, 'PluginSuggestionRefused')
            if (enabled._tag === 'PluginSuggestionRefused') {
              assert.strictEqual(enabled.reason, 'enabled')
              assert.include(enabled.hint, 'Settings › Plugins')
            }
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'is a tool on every channel by default, and setting plugin-manager.suggestions.enabled off removes it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const offered = Effect.flatMap(Kernel, kernel => kernel.invoke(toolsExposed, {}))
        const on = yield* session({ home: dirs.home, use: offered })
        assert.isDefined(on.find(entry => entry._tag === 'Tool' && entry.operation === pluginsSuggest.id))

        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { suggestions: { enabled: false } } } } } }),
        )
        const off = yield* session({ home: dirs.home, use: offered })
        assert.isUndefined(off.find(entry => entry._tag === 'Tool' && entry.operation === pluginsSuggest.id))
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
