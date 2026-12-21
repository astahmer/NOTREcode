import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ChatBridgeConfig } from '../src/config.ts'

/**
 * Multiplayer M66 (VISION §6 item 34): the relay token is a bearer token every pull carries, so a relay or hub address
 * over plain http to another machine would hand it to anyone on the path. The setting refuses it when the config loads,
 * naming https; loopback http stays allowed for tests and two servers on one machine.
 */
const decode = Schema.decodeUnknownResult(ChatBridgeConfig)

const problemOf = (relayUrl: string) => {
  const result = decode({ relayUrl })
  return result._tag === 'Failure' ? String(result.failure) : undefined
}

describe('chat-bridge.relayUrl (M66)', () => {
  it('refuses plain http to another machine, naming https', () => {
    for (const url of ['http://10.0.0.2:7385/chat-bridge/relay', 'http://hub.tailnet.ts.net/chat-bridge/relay', 'http://127.example.com/relay']) {
      const problem = problemOf(url)
      assert.isDefined(problem, `${url} is refused`)
      assert.include(problem, 'https://', 'the refusal names the repair')
      assert.include(problem, 'plain http')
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
      assert.isUndefined(problemOf(url), `${url} is kept`)
  })
})
