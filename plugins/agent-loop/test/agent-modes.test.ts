import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { goalsCreate } from '@notrecode/goals/contracts'
import { runsApprove } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { human as asHuman } from '@notrecode/kernel-test/invocation'
import { Deferred, Effect, type Scope } from 'effect'
import { agentContext, agentMode, agentPlanApprove, agentRun } from '../src/index.ts'
import { fixtureTools, scratch, session, settled } from './harness.ts'

const model = 'scripted/default'

/**
 * Every case boots a runtime with its SQLite files through `session`. They run one after another: a case is computation,
 * not waiting, so on one thread cases that run together finish no sooner and each is charged for all of them (the longest
 * 8.6 s against 1.7 s alone, on a loaded M4; on a loaded Linux host two of them passed 15 s and failed).
 */
const kernelBoot = 15_000

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

const toolNames = (request: ModelRequest | undefined) => (request?.tools ?? []).map(tool => tool.name)

const resultsOf = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message =>
    message.parts.flatMap(part => (part._tag === 'ToolResult' ? [{ callId: part.callId, output: part.output, isError: part.isError }] : [])),
  )

const human = (threadId: string) => withInvocation(asHuman('local', { scope: { thread: threadId }, correlationId: `note-${threadId}` }))

describe('agent modes, prompt prefix and context inspector', () => {
  live(
    'plan mode offers queries only and approving the plan switches to build, posts it and runs it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('a.txt', 'alpha\n')
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model },
            turns: [
              request => {
                requests.push(request)
                return { toolCalls: [{ id: 'read-1', name: 'fs_read', params: { path: 'a.txt' } }] }
              },
              request => {
                requests.push(request)
                return { text: ['## Plan\n1. Replace alpha with beta in a.txt.'] }
              },
              request => {
                requests.push(request)
                return { toolCalls: [{ id: 'edit-1', name: 'fs_write', params: { path: 'a.txt', content: 'beta\n' } }] }
              },
              request => {
                requests.push(request)
                return { text: ['Done.'] }
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Plan how to change a.txt.')
            assert.deepStrictEqual(yield* kernel.invoke(agentMode, { threadId }), { threadId, mode: 'build', previous: 'build' })
            assert.deepStrictEqual(yield* kernel.invoke(agentMode, { threadId, mode: 'plan' }), { threadId, mode: 'plan', previous: 'build' })
            const planned = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(planned.state, 'completed')

            const offered = toolNames(requests[0])
            assert.include(offered, 'fs_read')
            for (const mutation of ['fs_write', 'fs_edit', 'fs_applyPatch', 'shell_run'])
              assert.notInclude(offered, mutation, `${mutation} is not offered in plan mode`)
            assert.include(requests[0]?.system ?? '', 'You are in plan mode: read-only.')
            assert.isFalse(resultsOf(yield* messagesOf(threadId)).find(result => result.callId === 'read-1')?.isError)
            assert.strictEqual((yield* kernel.invoke(agentContext, { threadId })).mode, 'plan')

            const approved = yield* kernel.invoke(agentPlanApprove, { threadId })
            assert.strictEqual(approved.mode, 'build')
            assert.isNotNull(approved.runId)
            yield* settled(approved.runId ?? '')
            assert.include(toolNames(requests[2]), 'fs_write', 'build mode offers mutations again')
            assert.notInclude(requests[2]?.system ?? '', 'plan mode')
            const instruction = JSON.stringify(requests[2]?.messages.at(-1))
            assert.include(instruction, 'The plan below is approved')
            assert.include(instruction, 'Replace alpha with beta')
            assert.strictEqual(yield* dirs.read('a.txt'), 'beta\n')
            assert.strictEqual((yield* kernel.invoke(agentMode, { threadId })).mode, 'build')
          }),
        )
      }),
    kernelBoot,
  )

  live(
    'a mutation waiting for approval is refused with a hint once the thread switched to plan mode',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('a.txt', 'alpha\n')
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model, agents: [{ id: 'default', approvalMode: 'ask' }] },
            turns: [{ toolCalls: [{ id: 'write-1', name: 'fs_write', params: { path: 'a.txt', content: 'changed\n' } }] }, { text: ['## Plan\nAsk first.'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('change a.txt')
            const parked = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(parked.state, 'waitingApproval')
            yield* kernel.invoke(agentMode, { threadId, mode: 'plan' })
            const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId })
            assert.strictEqual(approved.run.state, 'completed')
            const refused = resultsOf(yield* messagesOf(threadId)).find(result => result.callId === 'write-1')
            assert.isTrue(refused?.isError)
            assert.include(JSON.stringify(refused?.output), 'plan mode is read-only')
            assert.strictEqual(yield* dirs.read('a.txt'), 'alpha\n', 'the refused write never ran')
          }),
        )
      }),
    kernelBoot,
  )

  live(
    'approving without a plan fails with a hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, config: true, agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('nothing yet')
            const missing = yield* Effect.flip(kernel.invoke(agentPlanApprove, { threadId }))
            assert.strictEqual(missing._tag, 'PlanNotFound')
            assert.include('hint' in missing ? missing.hint : '', 'plan mode')
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in): about 1 s alone, more under a loaded machine.
    kernelBoot,
  )

  live(
    'the prompt prefix stays byte-identical across steps while a note is saved mid-turn, and requests ask for caching',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const prefixes = (frozen: boolean) =>
          Effect.gen(function* () {
            const requests: Array<ModelRequest> = []
            yield* session(
              {
                home: `${dirs.home}-${String(frozen)}`,
                workspace: dirs.workspace,
                memory: {},
                agentLoop: { defaultModel: model, promptCache: { enabled: frozen } },
                turns: [
                  request => {
                    requests.push(request)
                    return { toolCalls: [{ id: 'note-1', name: 'memory_note', params: { scope: 'personal', kind: 'user', text: 'Tabs, not spaces.' } }] }
                  },
                  request => {
                    requests.push(request)
                    return { toolCalls: [{ id: 'read-1', name: 'fs_read', params: { path: 'a.txt' } }] }
                  },
                  request => {
                    requests.push(request)
                    return { text: ['done'] }
                  },
                ],
              },
              Effect.gen(function* () {
                const kernel = yield* Kernel
                yield* dirs.write('a.txt', 'alpha\n')
                const threadId = yield* startThread('remember my style, then read a.txt')
                yield* kernel.invoke(agentRun, { threadId, wait: true }).pipe(human(threadId))

                return threadId
              }),
            )

            return requests
          })

        const cached = yield* prefixes(true)
        assert.lengthOf(cached, 3)
        const bytes = cached.map(request => `${request.system ?? ''}\u0000${JSON.stringify(request.tools)}`)
        assert.strictEqual(bytes[1], bytes[0], 'step 2 sends the same prefix bytes as step 1')
        assert.strictEqual(bytes[2], bytes[0], 'step 3 too')
        assert.notInclude(cached[2]?.system ?? '', 'Tabs, not spaces.', 'the note saved mid-thread waits for the next compaction')
        assert.deepStrictEqual(cached[0]?.cache?.key !== undefined, true)
        assert.strictEqual(cached[0]?.cache?.key, cached[2]?.cache?.key)

        // The same turn without the frozen prefix: the digest is read every step and the note moves the prefix.
        const moving = yield* prefixes(false)
        assert.include(moving[1]?.system ?? '', 'Tabs, not spaces.')
        assert.notStrictEqual(moving[1]?.system, moving[0]?.system)
        assert.isUndefined(moving[0]?.cache)
      }),
    kernelBoot,
  )

  live(
    'the model edit format picks fs.applyPatch or fs.edit; an agent setting wins over the model pattern',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: {
              defaultModel: model,
              editFormats: { 'scripted/*': 'patch' },
              agents: [{ id: 'editor', editFormat: 'edit', tools: ['fs.read', 'fs.edit', 'fs.applyPatch'] }],
            },
            turns: [],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('hi')
            const patchModel = (yield* kernel.invoke(agentContext, { threadId })).tools.map(tool => tool.name)
            assert.include(patchModel, 'fs_applyPatch')
            assert.notInclude(patchModel, 'fs_edit')
            const editor = (yield* kernel.invoke(agentContext, { threadId, agent: 'editor' })).tools.map(tool => tool.name)
            assert.deepStrictEqual(editor, ['fs_read', 'fs_edit'])
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in): about 1 s alone, more under a loaded machine.
    kernelBoot,
  )

  live(
    'a profile without the MCP plugin boots: the exposure marks apply only when tools.exposed exists',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, without: ['mcp'], agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('hi')
            assert.strictEqual((yield* kernel.invoke(agentMode, { threadId })).mode, 'build')
            assert.isFalse((yield* kernel.operations).some(operation => operation.id === 'tools.exposed'))
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in): about 1 s alone, more under a loaded machine.
    kernelBoot,
  )

  live(
    'goal tools stay deferred, except goals.complete and goals.block on a thread whose goal is active',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, agents: [{ id: 'default', tools: ['fs.read'], deferredTools: ['goals.*'], deferred: 'always' }] },
            turns: [],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const plain = yield* startThread('no goal here')
            const working = yield* startThread('ship the feature')
            yield* kernel.invoke(goalsCreate, { threadId: working, objective: 'Ship the feature with tests.', start: false }).pipe(human(working))
            const names = (threadId: string) => Effect.map(kernel.invoke(agentContext, { threadId }), context => context.tools.map(tool => tool.name))
            assert.deepStrictEqual(yield* names(plain), ['fs_read', 'tools_search'])
            assert.deepStrictEqual(yield* names(working), ['fs_read', 'goals_complete', 'goals_block', 'tools_search'])
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in): about 1 s alone, more under a loaded machine.
    kernelBoot,
  )

  live(
    'agent.context breaks the prompt down by section, reports the cache hit rate and what compaction would drop',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('AGENTS.md', 'Always answer in English.\n')
        const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            plugins: [fixtureTools(gates)],
            agentLoop: {
              defaultModel: model,
              agents: [{ id: 'default', tools: ['fixture.big'] }],
              compaction: { contextWindow: 10_000, keepRecentTurns: 1, pruneMinChars: 1_000 },
            },
            turns: [
              { toolCalls: [{ id: 'big-1', name: 'fixture_big', params: { size: 4_000 } }], usage: { inputTokens: 1_000, outputTokens: 10, cachedTokens: 0 } },
              { text: ['first answer'], usage: { inputTokens: 2_000, outputTokens: 10, cachedTokens: 1_500 } },
              { text: ['second answer'], usage: { inputTokens: 1_000, outputTokens: 10, cachedTokens: 900 } },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('make something big')
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'and now?' }] })
            yield* kernel.invoke(agentRun, { threadId, wait: true })

            const context = yield* kernel.invoke(agentContext, { threadId })
            const sections = Object.fromEntries(context.breakdown.map(part => [part.section, part]))
            assert.deepStrictEqual(
              context.breakdown.map(part => part.section),
              ['system', 'instructions', 'memory', 'mode', 'threads', 'tools', 'history', 'attachments'],
            )
            assert.strictEqual(sections['threads']?.tokens, 0, 'a root thread has no lineage block')
            assert.strictEqual(context.prefix.ancestors, 0)
            assert.isAbove(sections['instructions']?.tokens ?? 0, 0)
            assert.isTrue(sections['tools']?.prefix)
            assert.isFalse(sections['history']?.prefix)
            assert.isAbove(sections['history']?.tokens ?? 0, 1_000, 'the 4 000-character tool result is history')
            assert.strictEqual(context.window.size, 10_000)
            assert.strictEqual(context.window.compactAt, 8_000)
            assert.closeTo(context.window.percent, (context.estimatedTokens / 10_000) * 100, 0.1)
            assert.strictEqual(context.prefix.tokens, Math.ceil(context.system.length / 4) + (sections['tools']?.tokens ?? 0))
            assert.match(context.prefix.hash, /^[0-9a-f]{8}$/)
            assert.deepStrictEqual(context.cache, { calls: 3, inputTokens: 4_000, cachedTokens: 2_400, cacheWriteTokens: 0, hitPercent: 60 })
            assert.deepInclude(context.compaction, { enabled: true, wouldRun: false })
            assert.strictEqual(context.compaction.prune.results, 1, 'the big result before the kept turn would be pruned')
            assert.isAbove(context.compaction.prune.tokens, 900)
            assert.isAbove(context.compaction.summarize.messages, 0)
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in): about 1 s alone, more under a loaded machine.
    kernelBoot,
  )

  live(
    "a child thread's lineage is sent after the cached prefix, so its system prompt and tools are the parent's bytes",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('AGENTS.md', 'Always answer in English.\n')
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, agents: [{ id: 'default', tools: ['fs.read'] }] },
            turns: [
              request => {
                requests.push(request)
                return { text: ['coordinator done'] }
              },
              request => {
                requests.push(request)
                return { text: ['child done'] }
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startThread('parent task')
            const child = yield* kernel.invoke(threadsCreate, { title: 'child task' }).pipe(human(parent))
            yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent, kind: 'delegation' }).pipe(human(parent))
            yield* Effect.forEach([parent, child.id], threadId =>
              Effect.gen(function* () {
                yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'do the task' }] })
                yield* kernel.invoke(agentRun, { threadId, wait: true })
              }),
            )

            const parentRequest = requests[0]
            const childRequest = requests[1]
            assert.isDefined(parentRequest)
            assert.isDefined(childRequest)
            assert.strictEqual(childRequest?.system, parentRequest?.system, 'the system prompt is shared byte for byte')
            assert.deepStrictEqual(childRequest?.tools, parentRequest?.tools, 'so are the tool schemas')
            assert.include(childRequest?.system ?? '', 'Always answer in English.', 'the instruction file is in the shared system prompt')
            const contentOf = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [message.content] : []))
            const lineage = contentOf(childRequest).filter(text => text.includes('<thread-lineage>'))
            assert.lengthOf(lineage, 1, 'the child identity is one conversation turn')
            assert.include(lineage[0], parent, 'it names the parent thread')
            const parentLineage = contentOf(parentRequest).filter(text => text.includes('<thread-lineage>'))
            assert.lengthOf(parentLineage, 0, 'a root thread carries no lineage turn')

            // Injection and role semantics: the lineage never reaches the system prompt, and it sits before the task it explains.
            const context = yield* kernel.invoke(agentContext, { threadId: child.id })
            assert.notInclude(context.system, '<thread-lineage>')
            assert.notInclude(context.system, 'You are working in a thread started from another thread.', 'the identity is not a system instruction')
            const childRoles = (childRequest?.messages ?? []).map(message => message.role)
            assert.deepStrictEqual(childRoles.slice(0, 2), ['user', 'user'], 'the lineage turn and then the task')
            const [firstTurn, taskTurn] = childRequest?.messages ?? []
            assert.include(firstTurn !== undefined && firstTurn.role === 'user' ? firstTurn.content : '', '<thread-lineage>')
            assert.strictEqual(taskTurn?.role === 'user' ? taskTurn.content : '', 'do the task', 'the task stays where it was')
          }),
        )
      }),
    // Boots the local runtime profile on a temp home (SQLite, every built-in) and runs two turns.
    15_000,
  )
})
