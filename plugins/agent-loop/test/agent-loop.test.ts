import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { errorHints } from '@notrecode/kernel/hints'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { fsRead } from '@notrecode/tools-core/contracts'
import type { ModelRequest } from '@notrecode/models/contracts'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsApprove, runsCancel, runsGet, runsReject, runsSignal, runsWatch } from '@notrecode/runs'
import { Runtime } from '@notrecode/runtime'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { memoryNote } from '@notrecode/memory/contracts'
import { Deferred, Effect, Fiber, Option, Ref, Result, type Scope, Stream } from 'effect'
import { agentContext, agentEvents, agentInterrupt, agentRun, agentsGet, agentsList, agentSteer, isAgentProgress } from '../src/index.ts'
import { countEdits, fixtureApproval, fixtureTools, modelHold, type RecordedCall, scratch, session, settled } from './harness.ts'

const model = 'scripted/default'

const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

const waitForState = (runId: string, states: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filterMap(entry =>
        entry.event._tag === 'Lifecycle' && states.includes(entry.event.state) ? Result.succeed(entry.event) : Result.fail(undefined),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  )

const denyReads = definePlugin({
  id: 'fixture-deny',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(fsRead).admit({
      name: 'no-secrets',
      match: { participant: 'agent' },
      guard: input => Effect.succeed(input.path === 'secret.txt' ? Verdict.deny('agents may not read secrets') : Verdict.allow),
    }),
  ]),
})

const lastText = (request: ModelRequest) => {
  const last = request.messages.at(-1)
  return last === undefined ? '' : JSON.stringify(last)
}

const kinds = (messages: ReadonlyArray<Message>) =>
  messages.map(message => `${message.author.id}:${message.parts.map(part => (part._tag === 'Extension' ? part.kind : part._tag)).join('+')}`)

/** Every test runs on the real platform (temp directories, SQLite files). */
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/**
 * The first local runtime boot in a worker loads every builtin plugin module through Vite: measured 444–1065 ms on a
 * loaded machine against 44–113 ms for the boots after it. Pay that once here, so each test's 2 s budget measures its
 * own turn; the 30 s hook timeout is only for this shared boot.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const dirs = yield* scratch
            yield* session({ home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] }, Effect.void)
          }),
          NodeServices.layer,
        ),
      ),
    ),
  30_000,
)

/**
 * Sequential, not concurrent: every test boots a full local runtime, and the twelve boots at once made this worker pay
 * ~2.1 s per test where ~0.5 s was the same boot alone (measured 2026-11-26 under a load-30 machine).
 */
describe('agent loop', () => {
  live(
    'runs a multi-step turn that reads and edits a file, streaming events, with instructions and usage per thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        yield* dirs.write('AGENTS.md', 'Always answer in English.')
        const requests: Array<ModelRequest> = []
        const record = (request: ModelRequest) => requests.push(request)
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: [
              request => {
                record(request)
                return {
                  reasoning: ['look first'],
                  text: ['Reading.'],
                  toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }],
                  usage: { inputTokens: 50, outputTokens: 5 },
                }
              },
              request => {
                record(request)
                return {
                  toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }],
                  usage: { inputTokens: 80, outputTokens: 9 },
                }
              },
              request => {
                record(request)
                return { text: ['Done: ', 'renamed.'], usage: { inputTokens: 90, outputTokens: 4 } }
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Say goodbye instead of hello in notes.txt')
            const events = yield* Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.map(delivery => delivery.event),
                Stream.takeUntil(event => event._tag === 'TurnFinished'),
                Stream.runCollect,
              ),
              { startImmediately: true },
            )
            const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.deepInclude(run, { started: true, state: 'completed' })
            assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')

            assert.include(requests[0]?.system ?? '', 'Always answer in English.', 'instructions for the workspace are in the system prompt')
            assert.notInclude(requests[0]?.system ?? '', 'Memory: durable notes', 'no memory plugin means no digest')
            assert.deepStrictEqual(
              requests[0]?.tools?.map(tool => tool.name),
              [
                'fs_read',
                'fs_write',
                'fs_edit',
                'fs_applyPatch',
                'fs_glob',
                'fs_grep',
                'shell_run',
                'shell_output',
                'shell_kill',
                // The runtime loads delegation and triggers by default, so the default agent can delegate and schedule wakes.
                'agent_delegate',
                'agent_children',
                'wake_me',
                // Agent messages (agent-mail) are on by default too.
                'agents_send',
                'agents_read',
                // Vision is off in the shipped default (it needs a model account), so it adds no tool here.
                'tools_search',
              ],
              'the exposed tools are deferred behind tools_search',
            )
            assert.include(lastText(requests[1] ?? { model, messages: [] }), 'hello world', 'the read result reaches the next model call')
            assert.include(lastText(requests[2] ?? { model, messages: [] }), '"exact":1')

            const messages = yield* messagesOf(threadId)
            assert.deepStrictEqual(kinds(messages), [
              'local:Text',
              'agent:default:agent.step+agent.model+agent.reasoning+Text+ToolCall',
              'agent:default:agent.step+ToolResult',
              'agent:default:agent.step+ToolCall',
              'agent:default:agent.step+ToolResult',
              'agent:default:agent.step+Text',
            ])
            assert.deepStrictEqual(
              messages[1]?.onBehalfOf,
              { id: 'local', kind: 'human', installation: null },
              'the agent acts for the user who started the turn',
            )
            assert.deepInclude(
              messages[1]?.parts.find(part => part._tag === 'ToolCall'),
              { tool: 'fs.read', input: { path: 'notes.txt' } },
            )

            const streamed = Array.from(yield* Fiber.join(events))
            assert.deepStrictEqual(
              streamed.flatMap(event => (event._tag === 'TextDelta' ? [event.delta] : [])),
              ['Reading.', 'Done: ', 'renamed.'],
            )
            assert.deepStrictEqual(
              streamed.flatMap(event => (event._tag === 'ToolCalled' ? [event.operationId] : [])),
              ['fs.read', 'fs.edit'],
            )
            assert.deepInclude(streamed.at(-1), { _tag: 'TurnFinished', stopReason: 'stop', step: 3 })

            const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: threadId })
            assert.deepInclude(usage.groups[0], { key: threadId, calls: 3, inputTokens: 220, outputTokens: 18 })

            const again = yield* Effect.flip(kernel.invoke(agentRun, { threadId }))
            assert.strictEqual(again._tag, 'NothingToRun', 'nothing pending once the agent answered')
          }),
        )
      }),
    // A five-step turn on a warm runtime: 0.35 s measured under a load-30 machine, 1.7 s on the run that still had to
    // load the module graph first. 10 s bounds it on a loaded runner.
    10_000,
  )

  live('memory in prompts: the bounded digest follows the instructions and memory tools join the default allowlist', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.write('AGENTS.md', 'Always answer in English.')
      const requests: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          memory: {},
          agentLoop: { defaultModel: model },
          turns: [
            request => {
              requests.push(request)
              return { text: ['noted'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          yield* kernel
            .invoke(memoryNote, { scope: 'personal', kind: 'user', text: 'The user prefers tabs over spaces.' })
            .pipe(withInvocation(human('local', { scope: { thread: threadId }, correlationId: 'note-1' })))
          const context = yield* kernel.invoke(agentContext, { threadId })
          assert.deepInclude(context.memory, { notes: 1, truncated: false })
          assert.include(context.system, 'The user prefers tabs over spaces.')
          assert.isBelow(
            context.system.indexOf('Always answer in English.'),
            context.system.indexOf('Memory: durable notes'),
            'the digest comes after the instruction files',
          )
          assert.deepStrictEqual(
            context.tools.map(tool => tool.name),
            [
              'fs_read',
              'fs_write',
              'fs_edit',
              'fs_applyPatch',
              'fs_glob',
              'fs_grep',
              'shell_run',
              'shell_output',
              'shell_kill',
              'memory_note',
              'memory_search',
              'agent_delegate',
              'agent_children',
              'wake_me',
              'agents_send',
              'agents_read',
              'tools_search',
            ],
            'the default allowlist gains the memory tools only because the plugin is loaded',
          )
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.include(requests[0]?.system ?? '', 'The user prefers tabs over spaces.')
        }),
      )
    }),
  )

  live('memory in prompts: the digest respects its byte budget and a disabled digest leaves the prompt alone', () =>
    Effect.gen(function* () {
      const long = `Note ${'x'.repeat(600)}`
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          memory: {},
          agentLoop: { defaultModel: model, memory: { maxBytes: 128 }, agents: [] },
          turns: [() => ({ text: ['ok'] })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          yield* kernel
            .invoke(memoryNote, { scope: 'personal', kind: 'user', text: long })
            .pipe(withInvocation(human('local', { scope: { thread: threadId }, correlationId: 'note-long' })))
          const bounded = yield* kernel.invoke(agentContext, { threadId })
          assert.isTrue(bounded.memory?.truncated)
          assert.isAtMost(bounded.memory?.bytes ?? Number.POSITIVE_INFINITY, 128)
          assert.notInclude(bounded.system, long)
        }),
      )

      const off = yield* scratch
      yield* session(
        {
          home: off.home,
          workspace: off.workspace,
          memory: {},
          agentLoop: { defaultModel: model, memory: { enabled: false } },
          turns: [request => ({ text: [JSON.stringify(request.messages.at(-1))] })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const context = yield* kernel.invoke(agentContext, { threadId })
          assert.isNull(context.memory)
          assert.notInclude(context.system, 'Memory: durable notes')
          assert.include(
            context.tools.map(tool => tool.name),
            'memory_search',
            'turning the prompt digest off keeps the memory tools available',
          )
        }),
      )
    }),
  )

  // Incident 2026-12-19 (trg_bd96f86b): a timer trigger meant to resume a turn that stopped on a spend limit called
  // agent.run with nothing pending and failed NothingToRun every time; `retry: true` runs the last turn again.
  live('agent.run with retry: true runs the last turn again when nothing is pending', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [{ text: ['first'] }, { text: ['again'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          yield* kernel.invoke(agentRun, { threadId, wait: true })
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId }))
          assert.strictEqual(refused._tag, 'NothingToRun', 'a plain run still needs new input')
          assert.include(refused.hint ?? '', 'retry: true', 'the refusal names the way to run the last turn again')

          const retried = yield* kernel.invoke(agentRun, { threadId, retry: true, wait: true })
          assert.isTrue(retried.started)
          assert.strictEqual(retried.state, 'completed')
          assert.deepStrictEqual(
            (yield* messagesOf(threadId)).flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))),
            ['hi', 'first', 'again'],
          )
        }),
      )

      const empty = yield* scratch
      yield* session(
        { home: empty.home, workspace: empty.workspace, agentLoop: { defaultModel: model }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'empty' })
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id, retry: true }))
          assert.strictEqual(refused._tag, 'NothingToRun', 'a thread with no input has no last turn to run')
        }),
      )
    }),
  )

  live('a turn naming no model is refused even when models.recommend names a usable one: nothing picks a model', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['hello back'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('hi')
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId, wait: true }))
          assert.strictEqual(refused._tag, 'TurnRouteMissing')
          assert.lengthOf(yield* messagesOf(threadId), 1, 'a refused turn answers nothing')
        }),
      )
    }),
  )

  live(
    'an unmatched model provider produces an actionable run failure',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('hi')
            const run = yield* kernel.invoke(agentRun, { threadId, model: 'missing-provider/example', wait: true })
            assert.strictEqual(run.state, 'failed')
            const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
            assert.include(detail.reason ?? '', 'missing-provider/example')
            assert.notInclude(detail.reason ?? '', 'operations.explain')
            assert.notInclude(detail.reason ?? '', 'ResolutionError')
          }),
        )
      }),
    15_000,
  )

  live('lists configured agents with their tools; a missing model or agent fails with a hint', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [],
          agentLoop: { agents: [{ id: 'reviewer', model, tools: ['fs.read', 'fs.missing', 'agent.events'], approvalMode: 'ask', systemPrompt: 'Review.' }] },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const agents = yield* kernel.invoke(agentsList, {})
          assert.deepStrictEqual(
            agents.map(agent => [agent.id, agent.isDefault, agent.model]),
            [
              ['default', true, null],
              ['reviewer', false, model],
            ],
          )
          const reviewer = yield* kernel.invoke(agentsGet, { id: 'reviewer' })
          assert.deepStrictEqual(reviewer.tools, [
            { operationId: 'fs.read', toolName: 'fs_read', available: true },
            { operationId: 'fs.missing', toolName: 'fs_missing', available: false },
            { operationId: 'agent.events', toolName: 'agent_events', available: false },
          ])
          const threadId = yield* startThread('hi')
          const unknown = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'nobody' }))
          assert.deepInclude(unknown, { _tag: 'AgentNotFound', known: ['default', 'reviewer'] })
          // A Claude Code or Codex agent is not an agent-loop setting: the recovery path names the plugin that adds it.
          assert.match(unknown.hint ?? '', /notre plugins enable agent-runtimes/)
          const context = yield* kernel.invoke(agentContext, { threadId, agent: 'reviewer' })
          assert.deepStrictEqual(
            context.tools.map(tool => tool.name),
            ['fs_read'],
          )
          assert.deepStrictEqual(context.messages, [{ role: 'user', content: 'hi' }])
        }),
      )
    }),
  )

  live('an approval guard parks the turn; runs.approve runs the tool and the turn continues; agents cannot approve', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          approvals: { defaultMode: 'ask' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'created' } }] }, request => ({ text: [`saw ${lastText(request)}`] })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('create new.txt')
          const parked = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          const detail = yield* kernel.invoke(runsGet, { runId: parked.runId })
          assert.include(detail.pendingApproval?.reason ?? '', 'fs.write')
          assert.isFalse(yield* dirs.exists('new.txt'), 'nothing written before the approval')

          const byAgent = yield* Effect.flip(
            kernel
              .invoke(runsApprove, { runId: parked.runId })
              .pipe(withInvocation(agent('agent:default', { scope: { thread: threadId }, correlationId: 'self-approve' }))),
          )
          assert.strictEqual(byAgent._tag, 'OperationDenied')

          const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId })
          assert.strictEqual(approved.run.state, 'completed')
          assert.strictEqual(yield* dirs.read('new.txt'), 'created')
          const messages = yield* messagesOf(threadId)
          const answer = messages.at(-1)?.parts.find(part => part._tag === 'Text')
          assert.include(answer?._tag === 'Text' ? answer.text : '', '"created":true', 'the model got the tool result after the approval')
        }),
      )
    }),
  )

  live('an approved call re-runs as the agent under an approval grant, so its provenance stays the agent', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<RecordedCall>>([])
      const after: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.record'] }] },
          plugins: [fixtureApproval(calls)],
          turns: [
            // Keys in the model's order, not the schema's: the grant must still match the call the kernel admits.
            { toolCalls: [{ name: 'fixture_record', params: { count: 1, note: 'one' } }] },
            request => {
              after.push(request)
              return { text: ['recorded'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('record one')
          const parked = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'the call does not run before the approval')

          const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId })
          assert.strictEqual(approved.run.state, 'completed')
          assert.deepStrictEqual(
            yield* Ref.get(calls),
            [{ participant: 'agent:default', kind: 'agent', onBehalfOf: 'local' }],
            'the approved call kept the agent as its participant, with the user it acts for',
          )
          assert.include(lastText(after[0] ?? { model, messages: [] }), 'agent:default', 'the model got the result of the agent-provenance call')
        }),
      )
    }),
  )

  live('a rejected call reaches the model as an error result and the turn continues', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<RecordedCall>>([])
      const after: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.record'] }] },
          plugins: [fixtureApproval(calls)],
          turns: [
            { toolCalls: [{ name: 'fixture_record', params: { note: 'one', count: 1 } }] },
            request => {
              after.push(request)
              return { text: ['understood, not recording'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('record one')
          const parked = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')

          const rejected = yield* kernel.invoke(runsReject, { runId: parked.runId, reason: 'not this time' })
          assert.strictEqual(rejected.run.state, 'completed', 'the turn continues instead of failing the run')
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'the rejected call never ran')

          const toolMessage = after[0]?.messages.at(-1)
          const result = toolMessage?.role === 'tool' ? toolMessage.content[0] : undefined
          assert.deepInclude(result, { name: 'fixture_record', isError: true })
          assert.include(JSON.stringify(result?.result), 'not this time', 'the model sees the reason')
          assert.include(JSON.stringify(result?.result), 'rejected', 'the model is told the call was rejected')

          const messages = yield* messagesOf(threadId)
          const part = messages.flatMap(message => message.parts).find(candidate => candidate._tag === 'ToolResult')
          assert.deepInclude(part, { _tag: 'ToolResult', isError: true, callId: 'call-0-0' })
          assert.include(JSON.stringify(part), 'not this time')
        }),
      )
    }),
  )

  live('a steering message posted while a tool runs reaches the next model call, after the tool result', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools({ reached, release })],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            request => {
              seen.push(request)
              return { text: ['ok, also doing that'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('start')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(reached)
          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'also update the docs' })
          assert.deepInclude(steer, { runId: run.runId, delivered: 'next-step' })
          const joined = yield* kernel.invoke(agentRun, { threadId })
          assert.deepInclude(joined, { runId: run.runId, started: false }, 'a second agent.run joins the active turn')
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepStrictEqual(
            seen[0]?.messages.map(message => message.role),
            ['user', 'assistant', 'tool', 'user'],
          )
          assert.deepStrictEqual(seen[0]?.messages.at(-1), { role: 'user', content: 'also update the docs' })
        }),
      )
    }),
  )

  live('interrupt cuts a model call in flight and cancels the run; a steer after it starts a new turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          plugins: [modelHold({ holdOnCall: 1, reached })],
          turns: [{ text: ['partial answer'] }, { text: ['fresh start'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('long task')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(reached)
          yield* kernel.invoke(agentInterrupt, { runId: run.runId, reason: 'user stopped it' })
          const final = yield* settled(run.runId)
          assert.deepInclude(final, { state: 'cancelled', reason: 'user stopped it' })
          const messages = yield* messagesOf(threadId)
          // The stop notice (`agent.interrupt`) may land after it: the partial answer is the newest message with text.
          assert.deepStrictEqual(
            messages.findLast(message => message.parts.some(part => part._tag === 'Text'))?.parts.filter(part => part._tag === 'Text'),
            [{ _tag: 'Text', text: 'partial answer' }],
            'the partial text is kept',
          )

          const steer = yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'try again' })
          assert.strictEqual(steer.delivered, 'new-run')
          assert.notStrictEqual(steer.runId, run.runId)
          assert.strictEqual((yield* settled(steer.runId)).state, 'completed')
          const answer = (yield* messagesOf(threadId)).at(-1)?.parts.find(part => part._tag === 'Text')
          assert.deepStrictEqual(answer, { _tag: 'Text', text: 'fresh start' })
        }),
      )
    }),
  )

  live('runs.cancel cuts a model call in flight', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          plugins: [modelHold({ holdOnCall: 1, reached })],
          turns: [{ text: ['partial answer'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('long task')
          const run = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(reached)
          yield* kernel.invoke(runsCancel, { runId: run.runId, reason: 'user stopped it' })
          const final = yield* settled(run.runId)
          assert.deepInclude(final, { state: 'cancelled', reason: 'user stopped it' })
          const messages = yield* messagesOf(threadId)
          assert.deepStrictEqual(
            messages.findLast(message => message.parts.some(part => part._tag === 'Text'))?.parts.filter(part => part._tag === 'Text'),
            [{ _tag: 'Text', text: 'partial answer' }],
            'the partial text is kept',
          )
        }),
      )
    }),
  )

  live('a restart on the same home resumes the turn without re-running the committed edit', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.write('notes.txt', 'one\n')
      const edits = yield* Ref.make(0)
      const reached = yield* Deferred.make<void>()
      const common = { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model } }
      const threadId = yield* session(
        {
          ...common,
          plugins: [modelHold({ holdOnCall: 2, reached }), countEdits(edits)],
          turns: [
            {
              toolCalls: [
                { name: 'fs_read', params: { path: 'notes.txt' } },
                { name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'one', new: 'one two' }] } },
              ],
            },
            { text: ['never delivered'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const id = yield* startThread('append two')
          const run = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: id, wait: true }))
          yield* Deferred.await(reached)
          // The process dies while the second model call is in flight: the run stays `running` in the journal.
          yield* Fiber.interrupt(run)

          return id
        }),
      )
      assert.strictEqual(yield* Ref.get(edits), 1)

      yield* session(
        {
          ...common,
          plugins: [modelHold({ reached }), countEdits(edits)],
          turns: [request => ({ text: [`resumed after ${lastText(request).length > 0 ? 'results' : 'nothing'}`] })],
        },
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const report = Option.getOrThrow(yield* runtime.recovery)
          assert.deepStrictEqual(
            report.resumed.map(run => run.state),
            ['completed'],
          )
          const messages = yield* messagesOf(threadId)
          assert.deepStrictEqual(kinds(messages), [
            'local:Text',
            'agent:default:agent.step+agent.model+ToolCall+ToolCall',
            'agent:default:agent.step+ToolResult+ToolResult',
            'agent:default:agent.step+Text',
          ])
        }),
      )
      assert.strictEqual(yield* Ref.get(edits), 1, 'the committed edit ran once')
      assert.strictEqual(yield* dirs.read('notes.txt'), 'one two\n')
    }),
  )
  live('a denied tool call comes back as an error result; a configured maxSteps runs one final tools-off summary step, then parks as resumable', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model, maxSteps: 2 },
          plugins: [denyReads],
          turns: [
            { toolCalls: [{ name: 'fs_read', params: { path: 'secret.txt' } }] },
            request => {
              seen.push(request)
              return { toolCalls: [{ name: 'fs_glob', params: { pattern: '*' } }] }
            },
            request => {
              seen.push(request)
              return { text: ['Step limit hit. Done: nothing changed. Left: nothing. Next: reply.'] }
            },
            () => ({ text: ['carried on after continue'] }),
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('read secret.txt')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
          assert.strictEqual(run.state, 'waiting', JSON.stringify(run))
          const denied = seen[0]?.messages.at(-1)
          assert.deepInclude(denied?.role === 'tool' ? denied.content[0] : undefined, {
            isError: true,
            result: {
              _tag: 'OperationDenied',
              operationId: 'fs.read',
              reason: 'agents may not read secrets',
              by: 'fixture-deny/no-secrets',
              hint: errorHints.denied('fs.read', 'fixture-deny/no-secrets'),
            },
          })
          assert.deepStrictEqual(seen[1]?.tools ?? [], [], 'the final summary step runs with tools off')
          assert.include(JSON.stringify(seen[1]?.messages.at(-1)), 'maxSteps')
          assert.include(JSON.stringify(seen[1]?.messages.at(-1)), 'what is done')

          const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
          assert.strictEqual(detail.state, 'waiting')
          assert.strictEqual(detail.pendingWait?.reason?.label, 'Step limit reached')
          assert.strictEqual(detail.pendingWait?.until, null, 'parked as resumable: nothing wakes it but a person')
          const retryNow = detail.pendingWait?.reason?.retryNow ?? null
          assert.isNotNull(retryNow)
          const messages = yield* messagesOf(threadId)
          assert.isTrue(messages.some(message => JSON.stringify(message).includes('Step limit hit. Done: nothing changed.')))
          assert.notInclude(JSON.stringify(messages), 'Stopped after 2 model calls', 'the flat stop notice is gone')

          yield* kernel.invoke(runsSignal, { runId: run.runId, event: retryNow ?? '' })
          const done = yield* waitForState(run.runId, ['completed', 'failed', 'cancelled'])
          assert.strictEqual(done.state, 'completed')
          const after = yield* messagesOf(threadId)
          assert.isTrue(after.some(message => JSON.stringify(message).includes('carried on after continue')))
        }),
      )
    }),
  )

  // No cap unless one is configured (owner decision 2026-12-06): spend is bounded by the budgets plugin, not by a step count.
  live(
    'a turn with no configured maxSteps runs past 50 model calls instead of stopping at a default cap',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: [
              // Different inputs, so the identical-call loop guard stays out of this test of the absent step cap.
              ...Array.from({ length: 51 }, (_, index) => ({ toolCalls: [{ name: 'fs_glob', params: { pattern: `*.md-${index}` } }] })),
              { text: ['finished after 51 tool calls'] },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('keep working')
            const run = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(run.state, 'completed')
            const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
            assert.deepInclude(detail.output, { steps: 52, stopReason: 'stop' })
            assert.notInclude(JSON.stringify(yield* messagesOf(threadId)), 'maxSteps')
          }),
        )
      }),
    30_000,
  )

  live("an agent with approvalMode 'ask' runs queries freely and asks before each mutation, even without approval guards", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'careful', model, approvalMode: 'ask' }] },
          turns: [
            {
              toolCalls: [
                { name: 'fs_glob', params: { pattern: '*' } },
                { name: 'fs_write', params: { path: 'out.txt', content: 'ok' } },
              ],
            },
            { text: ['written'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('write out.txt')
          const parked = yield* kernel.invoke(agentRun, { threadId, agent: 'careful', wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          const detail = yield* kernel.invoke(runsGet, { runId: parked.runId })
          assert.include(detail.pendingApproval?.reason ?? '', 'agent careful asks before every change')
          assert.includeMembers(
            detail.activities.map(entry => entry.name),
            ['step:1:model', 'step:1:tool:0:fs.glob', 'step:1:tool:1:fs.write'],
          )
          assert.isFalse(yield* dirs.exists('out.txt'))
          const approved = yield* kernel.invoke(runsApprove, { runId: parked.runId })
          assert.strictEqual(approved.run.state, 'completed')
          assert.strictEqual(yield* dirs.read('out.txt'), 'ok')
        }),
      )
    }),
  )
})
