import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { layerStaticTokens, type Authenticated } from '@notrecode/transport'
import { Effect, Schema } from 'effect'
import { HttpEffect } from 'effect/http'
import { makeHttpApp, mcpPlugin } from '../src/index.ts'
import { extraPlugin, notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

const token = 'test-token-bob'
const bob = { participant: { id: 'bob', kind: 'human' as const }, scope: {} }
const ownerToken = 'test-token-owner'
const guestToken = 'test-token-guest'
const credentials = new Map<string, Authenticated>([
  [token, bob],
  [ownerToken, { participant: { id: 'owner', kind: 'human' as const }, scope: {}, owner: true }],
  // Granted the tools but capped by a ceiling that leaves out notes.list, the read behind notrecode://notes.
  [guestToken, { participant: { id: 'guest:limited', kind: 'human' as const }, scope: {}, ceiling: new Set(['notes.add']) }],
])

const JsonReply = Schema.Struct({
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
})
const ToolNames = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
const CountResult = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
})

/**
 * The MCP endpoint of one installation, served in process: no port, no socket. `makeHttpApp` is the product's own
 * Streamable HTTP app, so its session table is the one a rebind would keep.
 */
const serving = (kernel: KernelShape, bearer = token) =>
  Effect.gen(function* () {
    const app = yield* makeHttpApp({ kernel, onBehalfOf: { id: 'owner', kind: 'human' }, path: '/mcp' }).pipe(Effect.provide(layerStaticTokens(credentials)))

    const handler = HttpEffect.toWebHandler(app)
    const headers = {
      authorization: `Bearer ${bearer}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    }
    return {
      post: (message: typeof Schema.Json.Type, session: string | undefined) =>
        Effect.promise(() =>
          handler(
            new Request('http://notrecode.local/mcp', {
              method: 'POST',
              headers: session === undefined ? headers : { ...headers, 'mcp-session-id': session },
              body: JSON.stringify(message),
            }),
          ),
        ).pipe(
          Effect.flatMap(response =>
            Effect.promise(() => response.text()).pipe(
              Effect.map(body => ({ status: response.status, session: response.headers.get('mcp-session-id') ?? undefined, body })),
            ),
          ),
        ),
    }
  })

const initialize = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'notrecode', version: '0' } },
}

const initialized = { jsonrpc: '2.0' as const, method: 'notifications/initialized' }

const listTools = (id: number) => ({ jsonrpc: '2.0' as const, id, method: 'tools/list' })

/** The decoded list of tool names in one `tools/list` answer. */
const namesOf = (body: string) => {
  const reply = Effect.runSync(Schema.decodeUnknownEffect(JsonReply)(JSON.parse(body)))
  const result = Effect.runSync(Schema.decodeUnknownEffect(ToolNames)(reply.result))
  return result.tools.map(tool => tool.name)
}

describe('MCP over Streamable HTTP', () => {
  it.live('a session keeps its Mcp-Session-Id across a reload and lists the tool the reload installed', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const server = yield* serving(kernel)
        const opened = yield* server.post(initialize, undefined)
        assert.strictEqual(opened.status, 200)
        const session = opened.session
        assert.isDefined(session)
        if (session === undefined) return
        yield* server.post(initialized, session)
        assert.deepStrictEqual(namesOf((yield* server.post(listTools(2), session)).body), ['notes.add', 'notes.list'])

        yield* kernel.reload([mcpPlugin({ defaultExposures: false }), notesPlugin, extraPlugin])

        // Same session, no second initialize: the app is built once, so its session table outlives the generation.
        const listed = yield* server.post(listTools(3), session)
        assert.strictEqual(listed.session, undefined)
        assert.deepStrictEqual(namesOf(listed.body), ['notes.add', 'notes.list', 'notes.count'])
        const called = yield* server.post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'notes.count', arguments: {} } }, session)
        const result = Effect.runSync(Schema.decodeUnknownEffect(CountResult)(JSON.parse(called.body)))
        assert.isNotTrue(result.result.isError)
        assert.deepStrictEqual(result.result.content, [{ type: 'text', text: '0' }])
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('without the mcp plugin the endpoint still starts and lists nothing, and enabling the plugin brings its tools', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The notes plugin contributes to `tools.exposed`, which the mcp plugin defines: it joins with it.
        const kernel = yield* makeKernel([])
        const server = yield* serving(kernel)
        const session = (yield* server.post(initialize, undefined)).session
        yield* server.post(initialized, session)
        const before = JSON.parse((yield* server.post(listTools(2), session)).body)
        assert.deepStrictEqual(before.result?.tools ?? [], [], JSON.stringify(before))

        yield* kernel.reload([mcpPlugin({ defaultExposures: false }), notesPlugin])

        assert.deepStrictEqual(namesOf((yield* server.post(listTools(3), session)).body), ['notes.add', 'notes.list'])
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('a request without the session id is refused, so a session is what carries the catalog', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const server = yield* serving(kernel)
        yield* server.post(initialize, undefined)
        const refused = yield* server.post(listTools(2), undefined)
        assert.strictEqual(refused.status, 400)
        assert.match(refused.body, /MCP-Session-Id header is required/)
      }),
    ).pipe(Effect.provide(services())),
  )

  it.live('resources/read checks the key’s grant: a limited key is refused a resource outside it, the owner key reads it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const read = (bearer: string) =>
          Effect.gen(function* () {
            const server = yield* serving(kernel, bearer)
            const session = (yield* server.post(initialize, undefined)).session
            yield* server.post(initialized, session)
            const answer = yield* server.post({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'notrecode://notes' } }, session)

            return Effect.runSync(Schema.decodeUnknownEffect(JsonReply)(JSON.parse(answer.body)))
          })
        const refused = yield* read(guestToken)
        assert.isUndefined(refused.result, 'a key whose grant leaves out notes.list must not read notrecode://notes')
        assert.match(refused.error?.message ?? '', /notes\.list/u)
        const owned = yield* read(ownerToken)
        assert.isUndefined(owned.error)
        assert.isDefined(owned.result)
      }),
    ).pipe(Effect.provide(services())),
  )
})
