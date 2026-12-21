import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, type Scope, Schema } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'

/** `Schema.Any` lets a non-JSON value (NaN) pass the output codec and fail the JSON decode in the loop. */
const odd = defineOperation({
  id: 'fixture.odd',
  kind: 'query',
  description: 'Returns a value that is not JSON.',
  input: Schema.Struct({}),
  output: Schema.Any,
})

const city = defineOperation({
  id: 'fixture.city',
  kind: 'query',
  description: 'Looks up a city by name.',
  input: Schema.Struct({ city: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

const big = defineOperation({
  id: 'fixture.big',
  kind: 'query',
  description: 'Returns a large result.',
  input: Schema.Struct({ size: Schema.Int }),
  output: Schema.Struct({ text: Schema.String }),
})

const oddPlugin = definePlugin({
  id: 'fixture-odd',
  version: '1.0.0',
  operations: [odd, city, big],
  setup: Effect.succeed([
    contribute(odd).impl({ name: 'nan', run: () => Effect.succeed(Number.NaN) }),
    contribute(city).impl({ name: 'ok', run: () => Effect.succeed({ ok: true }) }),
    contribute(big).impl({ name: 'fill', run: input => Effect.succeed({ text: 'x'.repeat(input.size) }) }),
  ]),
})

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)))

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const toolResults = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page =>
      page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part] : []))),
    ),
  )

describe('tool failures', () => {
  live('a tool output that fails JSON encoding becomes an error result the model reads, never a dead turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [oddPlugin],
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.odd'] }] },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'fixture_odd', params: {} }] }
            },
            request => {
              requests.push(request)
              return { text: ['Recovered.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('call the odd tool')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const [result] = yield* toolResults(threadId)
          assert.strictEqual(result?.isError, true)
          const output = result?.output
          assert.isObject(output)
          assert.include(JSON.stringify(output), 'fixture.odd')
          assert.match(JSON.stringify(output), /could not be encoded/)
          assert.include(JSON.stringify(requests[1]?.messages.at(-1)), 'could not be encoded', 'the model sees the encode failure')
        }),
      )
    }),
  )

  live('a tool result past the size cap is truncated with its size, the limit and how far over it went', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [oddPlugin],
          agentLoop: { maxToolResultChars: 100, agents: [{ id: 'default', model, tools: ['fixture.big'] }] },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'fixture_big', params: { size: 500 } }] }
            },
            request => {
              requests.push(request)
              return { text: ['Read.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('get a big result')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const size = JSON.stringify({ text: 'x'.repeat(500) }).length
          const [result] = yield* toolResults(threadId)
          assert.strictEqual(result?.isError, false)
          assert.include(String(result?.output), `truncated: ${size} characters, limit 100, ${size - 100} over the limit`)
          assert.include(JSON.stringify(requests[1]?.messages.at(-1)), `limit 100, ${size - 100} over the limit`)
        }),
      )
    }),
  )

  live('a schema failure names the failing argument in the tool error the model reads', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [oddPlugin],
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.city'] }] },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'fixture_city', params: { city: 3 } }] }
            },
            request => {
              requests.push(request)
              return { text: ['Fixed.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('look up Paris')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const [result] = yield* toolResults(threadId)
          assert.strictEqual(result?.isError, true)
          assert.include(JSON.stringify(result?.output), '"path":["city"]')
          assert.include(JSON.stringify(result?.output), 'city')
          assert.include(JSON.stringify(requests[1]?.messages.at(-1)), '"path":["city"]')
        }),
      )
    }),
  )

  live('calling a tool that is not offered returns an unknown-tool error result to the model', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { toolCalls: [{ name: 'not_a_tool', params: {} }] }
            },
            request => {
              requests.push(request)
              return { text: ['Noted.'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('call a missing tool')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          const [result] = yield* toolResults(threadId)
          assert.strictEqual(result?.isError, true)
          assert.include(JSON.stringify(result?.output), 'unknown tool: not_a_tool')
          assert.include(JSON.stringify(requests[1]?.messages.at(-1)), 'unknown tool: not_a_tool')
        }),
      )
    }),
  )
})
