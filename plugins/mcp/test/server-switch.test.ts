import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { mcpServersAdd, mcpServersDisable, mcpServersEnable, mcpServersList } from '../src/contracts/servers.ts'
import { mcpPlugin } from '../src/index.ts'
import { services } from './harness.ts'

/**
 * An MCP server's switch (owner round 35 item 7, the council's Off state; dshfiles' enable switch): off disconnects it and
 * takes its tools away but keeps its configuration, an edit leaves it off, and on connects it again. `notre mcp disable` and
 * `notre mcp enable` are the same operations. A URL nothing listens on, so no process starts and the connect fails at once.
 */

const docs = { name: 'docs', transport: { _tag: 'Http' as const, url: 'http://127.0.0.1:9/mcp' } }

describe('the MCP server switch', () => {
  it.live('turns a server off and on: off keeps its configuration without its tools, an edit leaves it off, an unknown name is refused', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ connectTimeout: '1 second' })])
        const added = yield* kernel.invoke(mcpServersAdd, { server: docs })
        assert.isTrue(added.enabled)

        const off = yield* kernel.invoke(mcpServersDisable, { name: 'docs' })
        assert.deepInclude(off, { name: 'docs', enabled: false, state: 'disconnected', error: null, operations: [], target: 'http://127.0.0.1:9/mcp' })
        assert.deepStrictEqual(
          (yield* kernel.invoke(mcpServersList, {})).map(server => [server.name, server.enabled]),
          [['docs', false]],
        )

        // Saving it again (an edit) does not switch it back on behind the person's back.
        const edited = yield* kernel.invoke(mcpServersAdd, { server: { ...docs, transport: { _tag: 'Http', url: 'http://127.0.0.1:10/mcp' } }, replace: true })
        assert.deepInclude(edited, { enabled: false, target: 'http://127.0.0.1:10/mcp' })

        const on = yield* kernel.invoke(mcpServersEnable, { name: 'docs' })
        assert.isTrue(on.enabled)
        assert.strictEqual(on.state, 'failed', 'on, it connects again (and nothing answers on that port)')

        const missing = yield* Effect.flip(kernel.invoke(mcpServersDisable, { name: 'nope' }))
        assert.strictEqual(missing._tag, 'McpServerNotFound')
      }),
    ).pipe(Effect.provide(services())),
  )
})
