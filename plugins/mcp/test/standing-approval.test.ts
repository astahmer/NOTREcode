import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type AnyOperation, defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { McpProtocol, type McpSchema, McpTest } from 'effect/ai'
import { mcpApprovalsGrant, mcpApprovalsList, mcpApprovalsRevoke } from '../src/contracts/servers.ts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

const release = defineOperation({
  id: 'deploy.release',
  kind: 'mutation',
  description: 'Deploys a release to production. Runs only when the user asked.',
  input: Schema.Struct({ text: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

/** Its opt-in field is the destructive signal: no exposure marks it, the input asks for `confirm: true`. */
const rollback = defineOperation({
  id: 'deploy.rollback',
  kind: 'mutation',
  description: 'Rolls production back to the previous release. Runs only when the user asked.',
  input: Schema.Struct({ confirm: Schema.Literal(true) }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

/**
 * A plain opt-in (D171) is no confirm, so the CLI gives it a flag of its own and `--yes` never sets it; MCP still asks,
 * since shipping a thread unredacted is a person's call as much as a confirmed move.
 */
const ship = defineOperation({
  id: 'deploy.ship',
  kind: 'mutation',
  description: 'Ships the release bundle to a mirror. Runs only when the user asked.',
  input: Schema.Struct({ unredacted: Schema.optionalKey(PlainOptIn) }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

/** Its exposure is the destructive signal: the input carries no opt-in field. */
const purge = defineOperation({
  id: 'deploy.purge',
  kind: 'mutation',
  description: 'Purges every release artifact. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

const catalog: ReadonlyArray<AnyOperation> = [release, rollback, ship, purge]

const catalogPlugin = definePlugin({
  id: 'catalog',
  version: '1.0.0',
  operations: catalog,
  setup: Effect.succeed([
    ...catalog.map(operation => contribute(operation).impl({ name: 'ok', run: () => Effect.succeed({ ok: true }) })),
    exposeTools({
      name: 'catalog',
      entries: [
        { _tag: 'Tool' as const, operation: release.id },
        { _tag: 'Tool' as const, operation: rollback.id },
        { _tag: 'Tool' as const, operation: ship.id },
        { _tag: 'Tool' as const, operation: purge.id, destructive: true },
      ],
    }),
  ]),
})

const connect = (kernel: Parameters<typeof mcpRegistrations>[0]['kernel']) =>
  McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local }), { protocols: [McpProtocol.v2025_11_25] })

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

describe('a standing approval for one MCP client', () => {
  it.live('lets that client skip the ask, never on a destructive call', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), catalogPlugin])
        const client = yield* connect(kernel)

        // (a) By default the mutation still asks, and the refusal names the command that would stop the asking.
        const asked = yield* client.callTool({ name: release.id, arguments: {} })
        assert.isTrue(asked.isError)
        const grant = /notre mcp approvals grant (\S+) deploy\.release/u.exec(textOf(asked))
        assert.isNotNull(grant)
        const name = grant[1] ?? ''

        // (b) A person grants this client the pattern, named the way the caller reports itself.
        const person = { participant: local, scope: {}, correlationId: 'test' }
        const standing = yield* kernel.invoke(mcpApprovalsGrant, { client: name, operations: 'deploy.*' }).pipe(withInvocation(person))
        assert.strictEqual(standing.client, name)
        assert.strictEqual(standing.operations, 'deploy.*')
        assert.strictEqual(standing.grantedBy, local.id)

        // (c) The same call runs without asking.
        const ran = yield* client.callTool({ name: release.id, arguments: {} })
        assert.isNotTrue(ran.isError)

        // (d) A destructive operation asks anyway: the opt-in field, and the exposure's flag, are each enough.
        const rollbackAsk = yield* client.callTool({ name: rollback.id, arguments: { confirm: true } })
        assert.isTrue(rollbackAsk.isError)
        assert.include(textOf(rollbackAsk), 'is destructive, so MCP callers always ask')
        const shipAsk = yield* client.callTool({ name: ship.id, arguments: { unredacted: true } })
        assert.isTrue(shipAsk.isError, 'a plain opt-in field asks too, whatever its role on the command line')
        assert.include(textOf(shipAsk), 'is destructive, so MCP callers always ask')
        const purgeAsk = yield* client.callTool({ name: purge.id, arguments: {} })
        assert.isTrue(purgeAsk.isError)
        assert.include(textOf(purgeAsk), 'is destructive, so MCP callers always ask')

        // (e) It is listed as what it is, with the client name the MCP client reports.
        const listed = yield* kernel.invoke(mcpApprovalsList, {})
        assert.deepStrictEqual(
          listed.map(row => [row.client, row.operations]),
          [[name, 'deploy.*']],
        )

        // (f) Only a person may grant one: an MCP caller asking for itself is denied and writes nothing.
        const rogue = { id: 'mcp:rogue', kind: 'mcp' as const, onBehalfOf: local }
        const denied = yield* kernel
          .invoke(mcpApprovalsGrant, { client: 'rogue', operations: 'deploy.*' })
          .pipe(withInvocation({ participant: rogue, scope: {}, correlationId: 'test' }), Effect.flip)
        assert.strictEqual(denied._tag, 'OperationDenied')
        assert.deepStrictEqual((yield* kernel.invoke(mcpApprovalsList, {})).length, 1)

        // (g) Revoking it makes the next call ask again.
        const revoked = yield* kernel.invoke(mcpApprovalsRevoke, { id: standing.id })
        assert.deepStrictEqual(revoked, { id: standing.id, revoked: true })
        const askedAgain = yield* client.callTool({ name: release.id, arguments: {} })
        assert.isTrue(askedAgain.isError)
        assert.deepStrictEqual(yield* kernel.invoke(mcpApprovalsList, {}), [])

        // (h) A pattern that is neither an id nor `prefix.*` is refused.
        const invalid = yield* kernel.invoke(mcpApprovalsGrant, { client: name, operations: '*' }).pipe(Effect.flip)
        assert.strictEqual(invalid._tag, 'McpApprovalInvalid')
      }),
    ).pipe(Effect.provide(services())),
  )
})
