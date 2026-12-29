import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { agentPresetsResolve, PresetResolveFailed, type PresetOverlay, type PresetToolPolicy } from '@notrecode/runtime-contracts/tool-policy'
import { Effect, Schema } from 'effect'
import { McpProtocol, type McpSchema, McpTest } from 'effect/ai'
import { mcpPlugin, mcpRegistrations } from '../src/index.ts'
import { services } from './harness.ts'

const release = defineOperation({
  id: 'deploy.release',
  kind: 'mutation',
  description: 'Deploys a release. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})
const status = defineOperation({
  id: 'deploy.status',
  kind: 'query',
  description: 'What is deployed.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})
const wake = defineOperation({
  id: 'wake.me',
  kind: 'mutation',
  description: 'Wakes a thread.',
  input: Schema.Struct({
    on: Schema.optionalKey(Schema.String),
    agent: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})
const sendMail = defineOperation({
  id: 'agents.send',
  kind: 'mutation',
  description: 'Sends mail.',
  input: Schema.Struct({
    to: Schema.optionalKey(Schema.String),
    wake: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

const fixture = (
  ran: Array<string>,
  resolve: (input: typeof agentPresetsResolve.input.Type) => Effect.Effect<typeof agentPresetsResolve.output.Type, PresetResolveFailed>,
) =>
  definePlugin({
    id: 'fixture',
    version: '1.0.0',
    operations: [release, status, wake, sendMail, agentPresetsResolve],
    setup: Effect.succeed([
      ...[release, status, wake, sendMail].map(operation =>
        contribute(operation).impl({
          name: 'ok',
          run: () =>
            Effect.sync(() => {
              ran.push(operation.id)
              return { ok: true }
            }),
        }),
      ),
      contribute(agentPresetsResolve).impl({ name: 'fixture', run: resolve }),
      exposeTools({
        name: 'fixture',
        entries: [release, status, wake, sendMail].map(operation => ({ _tag: 'Tool' as const, operation: operation.id })),
      }),
    ]),
  })

const overlay = (id: string, tools: PresetToolPolicy): PresetOverlay => ({
  id,
  name: id,
  instructions: '',
  model: null,
  tools,
  approvals: 'inherit',
  memory: 'shared',
  maxSteps: null,
})

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

type Resolution = PresetToolPolicy | 'failed' | null

const setup = (options: {
  readonly thread: string
  readonly byThread?: ReadonlyMap<string, Resolution>
  readonly byAgentPreset?: ReadonlyMap<string, PresetToolPolicy>
  readonly preset?: string
  readonly agent?: string
}) =>
  Effect.gen(function* () {
    const ran: Array<string> = []
    const resolve = (input: typeof agentPresetsResolve.input.Type) =>
      Effect.gen(function* () {
        const direct = options.byThread?.get(input.threadId ?? '')
        if (direct === 'failed') return yield* new PresetResolveFailed({ preset: '', message: 'the preset file is damaged', hint: 'restore it' })
        const chosen: PresetToolPolicy | null =
          direct !== undefined ? direct : input.agentPreset === undefined ? null : (options.byAgentPreset?.get(input.agentPreset) ?? null)

        return chosen === null
          ? { threadId: input.threadId ?? null, preset: null, selectedBy: 'none' as const, source: null }
          : { threadId: input.threadId ?? null, preset: overlay('limited', chosen), selectedBy: 'thread' as const, source: 'home' }
      })
    // Writes are left to the other guards: only the preset decides here.
    const kernel = yield* makeKernel([
      mcpPlugin({ callerWrites: 'guards', surfaces: { mcp: { mode: 'progressive', core: [release.id, status.id, wake.id, sendMail.id] } } }),
      fixture(ran, resolve),
    ])
    const client = yield* McpTest.makeClient(
      mcpRegistrations({
        kernel,
        onBehalfOf: { id: 'alice', kind: 'human' },
        scope: { thread: options.thread },
        ...(options.preset === undefined ? {} : { preset: options.preset }),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      }),
      { protocols: [McpProtocol.v2025_11_25] },
    )

    return { client, ran }
  })

describe('MCP calls under a preset tool list', () => {
  it.live('refuses an unlisted tool directly and as a tools.call target before it runs, and runs a listed one', () =>
    Effect.gen(function* () {
      const { client, ran } = yield* setup({ thread: 'denied', byThread: new Map([['denied', { allow: ['deploy.status'], deny: [] }]]) })
      const direct = yield* client.callTool({ name: release.id, arguments: {} })
      assert.isTrue(direct.isError)
      assert.include(textOf(direct), 'preset limited does not allow deploy.release')
      const meta = yield* client.callTool({ name: 'tools.call', arguments: { operation: release.id, input: {} } })
      assert.isTrue(meta.isError)
      assert.include(textOf(meta), 'preset limited does not allow deploy.release')
      assert.lengthOf(ran, 0)
      assert.isNotTrue((yield* client.callTool({ name: status.id, arguments: {} })).isError)
      assert.deepStrictEqual(ran, [status.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('refuses when the preset cannot be resolved, failing closed', () =>
    Effect.gen(function* () {
      const { client, ran } = yield* setup({ thread: 'failed', byThread: new Map([['failed', 'failed']]) })
      const refused = yield* client.callTool({ name: release.id, arguments: {} })
      assert.isTrue(refused.isError)
      assert.include(textOf(refused), 'could not be resolved')
      assert.include(textOf(refused), 'notre presets resolve failed')
      assert.lengthOf(ran, 0)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('does not bind a helper thread by its parent’s list', () =>
    Effect.gen(function* () {
      const byThread = new Map<string, Resolution>([['parent', { allow: ['deploy.status'], deny: [] }]])
      const parent = yield* setup({ thread: 'parent', byThread })
      assert.isTrue((yield* parent.client.callTool({ name: release.id, arguments: {} })).isError)
      assert.lengthOf(parent.ran, 0)
      const helper = yield* setup({ thread: 'helper', byThread })
      assert.isNotTrue((yield* helper.client.callTool({ name: release.id, arguments: {} })).isError)
      assert.deepStrictEqual(helper.ran, [release.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('uses the claim’s preset when the thread chose none, and lets the thread’s own choice win', () =>
    Effect.gen(function* () {
      const byAgentPreset = new Map<string, PresetToolPolicy>([['limited', { allow: ['deploy.status'], deny: [] }]])
      const claimed = yield* setup({ thread: 'claim', preset: 'limited', byAgentPreset })
      assert.isTrue((yield* claimed.client.callTool({ name: release.id, arguments: {} })).isError)
      assert.deepStrictEqual(claimed.ran, [])
      assert.isNotTrue((yield* claimed.client.callTool({ name: status.id, arguments: {} })).isError)
      const own = yield* setup({
        thread: 'own',
        preset: 'limited',
        byThread: new Map([['own', { allow: null, deny: [] }]]),
        byAgentPreset,
      })
      assert.isNotTrue((yield* own.client.callTool({ name: release.id, arguments: {} })).isError)
      assert.deepStrictEqual(own.ran, [release.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('refuses wake.me naming another agent or running a command the list leaves out, and allows the rest', () =>
    Effect.gen(function* () {
      const listed = new Map<string, Resolution>([['wake', { allow: ['wake.me', 'agent.delegate'], deny: [] }]])
      const { client, ran } = yield* setup({ thread: 'wake', byThread: listed, agent: 'agent:coordinator' })
      assert.isNotTrue((yield* client.callTool({ name: wake.id, arguments: { on: 'timer' } })).isError)
      assert.isNotTrue((yield* client.callTool({ name: wake.id, arguments: { on: 'timer', agent: 'coordinator' } })).isError)
      const other = yield* client.callTool({ name: wake.id, arguments: { on: 'timer', agent: 'other' } })
      assert.isTrue(other.isError)
      assert.include(textOf(other), 'names agent other')
      for (const on of ['poll', 'script']) {
        const refused = yield* client.callTool({ name: wake.id, arguments: { on } })
        assert.isTrue(refused.isError, on)
        assert.include(textOf(refused), `source ${on} runs a command`)
      }
      assert.deepStrictEqual(ran, [wake.id, wake.id])
      const shell = yield* setup({ thread: 'wake', byThread: new Map([['wake', { allow: ['wake.me', 'shell.run'], deny: [] }]]) })
      assert.isNotTrue((yield* shell.client.callTool({ name: wake.id, arguments: { on: 'poll' } })).isError)
      assert.deepStrictEqual(shell.ran, [wake.id])
      const mail = yield* setup({ thread: 'mail', byThread: new Map([['mail', { allow: ['agents.send'], deny: [] }]]) })
      const toRun = yield* mail.client.callTool({ name: sendMail.id, arguments: { to: 'run:r-1' } })
      assert.isTrue(toRun.isError)
      assert.include(textOf(toRun), 'a run address')
      assert.isNotTrue((yield* mail.client.callTool({ name: sendMail.id, arguments: { to: 'run:r-1', wake: false } })).isError)
      assert.isNotTrue((yield* mail.client.callTool({ name: sendMail.id, arguments: { to: 'thread:t-1' } })).isError)
      assert.deepStrictEqual(mail.ran, [sendMail.id, sendMail.id])
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.live('refuses a call the list rule reads when another field is malformed, and own-field errors never run either', () =>
    Effect.gen(function* () {
      const listed = new Map<string, Resolution>([['listed', { allow: ['wake.me', 'agents.send'], deny: [] }]])
      const { client, ran } = yield* setup({ thread: 'listed', byThread: listed, agent: 'agent:coordinator' })
      const wakePoll = yield* client.callTool({ name: wake.id, arguments: { on: 'poll', wake: 'x' } })
      assert.isTrue(wakePoll.isError)
      assert.include(textOf(wakePoll), 'source poll runs a command')
      const sendRun = yield* client.callTool({ name: sendMail.id, arguments: { to: 'run:r-1', agent: 5 } })
      assert.isTrue(sendRun.isError)
      assert.include(textOf(sendRun), 'a run address')
      for (const call of [
        { name: wake.id, arguments: { on: 'timer', agent: 5 } },
        { name: wake.id, arguments: { on: 5 } },
        { name: sendMail.id, arguments: { to: 5 } },
        { name: sendMail.id, arguments: { to: 'run:r-1', wake: 'no' } },
      ]) {
        const refused = yield* client.callTool(call)
        assert.isTrue(refused.isError, JSON.stringify(call))
      }
      assert.lengthOf(ran, 0)
    }).pipe(Effect.scoped, Effect.provide(services())),
  )
})
