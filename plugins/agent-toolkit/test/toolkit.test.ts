import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit, Ref, type Scope } from 'effect'
import { scratch, session, type SessionOptions } from '@notrecode/agent-loop-test/harness'
import { toolkitDescribe } from '../src/index.ts'

/**
 * `toolkit.describe` on a real kernel: the local runtime profile with the agent loop, the file tools, memory and this
 * plugin, so every row is what `agent.tools`, `plugins.list`, `skills.list`, `mcp.servers.list`, `memory.list` and
 * `agent.context` answered, not a fixture of them. The plugin is a built-in on by default, so the profile loads it.
 */

const model = 'scripted/default'

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)))

const options = (dirs: { readonly home: string; readonly workspace: string }, extra: Partial<SessionOptions> = {}): SessionOptions => ({
  home: dirs.home,
  workspace: dirs.workspace,
  turns: [],
  agentLoop: { defaultModel: model },
  memory: {},
  ...extra,
})

const startThread = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Toolkit' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'What can you use?' }] })

  return thread.id
})

describe('toolkit.describe', () => {
  live('lists the tools a thread’s agent is offered, with their source, owner and whether they may write', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        options(dirs),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const report = yield* kernel.invoke(toolkitDescribe, { threadId })
          assert.strictEqual(report.threadId, threadId)
          const read = report.tools.find(tool => tool.name === 'fs_read')
          const write = report.tools.find(tool => tool.name === 'fs_write')
          assert.deepInclude(read, { operation: 'fs.read', source: 'native', owner: 'tools-core', kind: 'query', readOnly: true })
          assert.deepInclude(write, { operation: 'fs.write', source: 'native', kind: 'mutation', readOnly: false })
          assert.isAbove(read?.description.length ?? 0, 0, 'the description is the operation’s own')
          const names = report.tools.map(tool => tool.name)
          assert.deepStrictEqual(
            names,
            [...names].sort((left, right) => left.localeCompare(right)),
            'sorted by name',
          )
          // The rest of what the agent can use: skills, MCP servers, memory and the next turn's prompt. This profile
          // carries no plugin manager, but the core runtime's own `plugins.list` still answers the plugins part.
          assert.include(
            (report.skills ?? []).map(skill => `${skill.name}:${String(skill.pack)}`),
            'megacook:notrecode-skills',
            'the shipped skills pack is offered',
          )
          assert.deepStrictEqual(report.mcp, [])
          assert.deepInclude(
            report.plugins?.find(plugin => plugin.id === 'agent-toolkit'),
            { name: 'Agent toolkit', status: 'enabled' },
          )
          assert.isUndefined(report.gaps.find(gap => gap.part === 'plugins'))
          assert.isNotNull(report.memory)
          assert.deepInclude(report.context, { agent: 'default', model })
          assert.isAbove(report.context?.sections.find(section => section.section === 'tools')?.tokens ?? 0, 0)
        }),
      )
    }),
  )

  live('a thread a CLI answers is described from its newest messages, not its history', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const rows = yield* Ref.make(0)
      const counter = definePlugin({
        id: 'fixture-row-counter',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(messagesList).around({
            name: 'row-counter',
            band: 'innermost',
            wrap: next => input => Effect.tap(next(input), page => Ref.update(rows, count => count + page.messages.length)),
          }),
        ]),
      })
      yield* session(
        options(dirs, { plugins: [counter] }),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          yield* Effect.forEach(
            Array.from({ length: 80 }, (_, index) => `mirrored ${index}`),
            text => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }),
          )
          const step = { runId: 'cli-run', step: 1, promptThrough: 81, context: { tokens: 50_000, window: 200_000 } }
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Extension', kind: 'agent.step', data: step }] })
          yield* Ref.set(rows, 0)

          const report = yield* kernel.invoke(toolkitDescribe, { threadId })
          assert.isAtMost(yield* Ref.get(rows), 40, 'its tools and its next turn each read one page of 20')
          assert.deepInclude(report.context, { window: 200_000, estimatedTokens: 50_000 })
          assert.isTrue(report.tools.some(tool => tool.name === 'fs_read'))
        }),
      )
    }),
  )

  live('without a thread it answers the agent’s tools outside any thread, and no next turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        options(dirs),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const report = yield* kernel.invoke(toolkitDescribe, {})
          assert.isNull(report.threadId)
          assert.isNull(report.context)
          assert.isTrue(report.tools.some(tool => tool.name === 'fs_read'))
        }),
      )
    }),
  )

  live('a part whose plugin is off is unknown with the way to turn it on, and the tools still answer', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        options(dirs, { memory: false, without: ['mcp'] }),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const report = yield* kernel.invoke(toolkitDescribe, { threadId })
          assert.isNull(report.mcp)
          assert.isNull(report.memory)
          const mcp = report.gaps.find(gap => gap.part === 'mcp')
          assert.include(mcp?.hint, 'notre plugins enable mcp')
          assert.include(report.gaps.find(gap => gap.part === 'memory')?.hint, 'notre plugins enable memory')
          assert.isTrue(report.tools.some(tool => tool.name === 'fs_read'))
        }),
      )
    }),
  )

  live('an unknown thread fails with a next step instead of an empty toolkit', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        options(dirs),
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const exit = yield* Effect.exit(kernel.invoke(toolkitDescribe, { threadId: 'no-such-thread' }))
          assert.isTrue(Exit.isFailure(exit))
          assert.include(JSON.stringify(exit), 'ToolkitUnavailable')
        }),
      )
    }),
  )
})
