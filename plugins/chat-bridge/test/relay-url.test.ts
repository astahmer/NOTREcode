import { assert, describe, it } from '@effect/vitest'
import { plainHttpRelayProblem } from '@notrecode/chat-relay/relay-url'
import { Schema } from 'effect'
import { ChatBridgeConfig } from '../src/config.ts'

/**
 * Multiplayer M66 (VISION §6 item 34): the relay token is a bearer token every pull carries, so a relay or hub address
 * over plain http to another machine would hand it to anyone on the path. The bridge refuses it when it loads, naming
 * https; loopback http stays allowed for tests and two servers on one machine. The schema keeps accepting it, so an
 * installation that already had one still starts (packages/runtime/test/chat-bridge-builtin.test.ts).
 */
const decode = Schema.decodeUnknownResult(ChatBridgeConfig)

describe('chat-bridge.relayUrl (M66)', () => {
  it('refuses plain http to another machine, naming https', () => {
    for (const url of ['http://10.0.0.2:7385/chat-bridge/relay', 'http://hub.tailnet.ts.net/chat-bridge/relay', 'http://127.example.com/relay']) {
      const problem = plainHttpRelayProblem(url)
      assert.isDefined(problem, `${url} is refused`)
      assert.include(problem, 'https://', 'the refusal names the repair')
      assert.include(problem, 'plain http')
      assert.strictEqual(decode({ relayUrl: url })._tag, 'Success', 'the configuration still loads; the bridge refuses it')
    }
  })

  it('keeps https anywhere and plain http to this machine', () => {
    for (const url of [
      'https://hub.tailnet.ts.net/chat-bridge/relay',
      'https://notrecode-chat-bridge.example.workers.dev',
      'http://127.0.0.1:7385/chat-bridge/relay',
      'http://localhost:7385/chat-bridge/relay',
      'http://[::1]:7385/chat-bridge/relay',
    ])
      assert.isUndefined(plainHttpRelayProblem(url), `${url} is kept`)
  })
})

/**
 * Multiplayer M70 (D166 PROPOSED): Slack routes beside Discord on one installation, so the `routing` description users
 * read in `notre config` and docs/reference/config.md must stop saying Slack routes only when it is the one platform.
 */
describe('chat-bridge.routing (M70)', () => {
  const description = String(ChatBridgeConfig.fields.routing.ast.annotations?.['description'] ?? '')

  it('says Slack routes beside Discord, not only alone', () => {
    assert.include(description, 'routed')
    assert.notInclude(description, 'only when it is the one platform')
    assert.include(description, 'beside Discord')
  })
})
