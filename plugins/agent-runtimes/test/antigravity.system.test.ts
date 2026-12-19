import { assert, describe } from '@effect/vitest'
import { agentInterrupt, agentRun, agentsList } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsWatch } from '@notrecode/runs'
import { messagesSend, messagesWatch, type Message } from '@notrecode/threads/contracts'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'
import { detailOf, findPart, live, messagesOf, sessionMarkers, spawns, textOf, threadWith, withSession } from './harness.ts'

describe.concurrent('agy -p --output-format stream-json', () => {
  live(
    'runs in the thread workspace, posts the answer and tool messages, records usage and the conversation',
    () =>
      withSession('antigravity', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const threadId = yield* threadWith('read the readme')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
          assert.strictEqual(started.state, 'completed')
          assert.strictEqual((yield* detailOf(started.runId)).kind, 'agent.external.antigravity')

          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, 'prompt:read the readme resume:none')
          assert.include(text, `cwd:${yield* fs.realPath(dirs.workspace)}`)
          assert.include(text, `pwd:${dirs.workspace}`)
          // The default approval mode asks, so agy never gets its blanket tool approval.
          assert.include(text, 'skips:false')
          assert.include(text, 'done')
          assert.deepStrictEqual(findPart(messages, 'ToolCall'), { _tag: 'ToolCall', callId: 'conv-1#1', tool: 'run_command', input: { CommandLine: 'ls' } })
          assert.deepStrictEqual(findPart(messages, 'ToolResult'), {
            _tag: 'ToolResult',
            callId: 'conv-1#1',
            output: { output: 'README.md', error: null },
            isError: false,
          })
          assert.deepStrictEqual(sessionMarkers(messages), ['conv-1'])

          const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepInclude(
            usage.groups.find(entry => entry.key === 'antigravity'),
            { calls: 1, inputTokens: 140, cachedTokens: 20, outputTokens: 40, costMicros: 0 },
          )
          assert.include(
            (yield* kernel.invoke(agentsList, {})).map(agent => agent.id),
            'antigravity',
          )
        }),
      ),
    spawns(1),
  )

  live(
    'resumes the conversation on the next turn and sends only the new messages',
    () =>
      withSession('antigravity', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, 'prompt:first resume:none')
          assert.include(text, 'prompt:second resume:conv-1')
          assert.deepStrictEqual(sessionMarkers(messages), ['conv-1'], 'the conversation marker is written once, not per turn')
        }),
      ),
    spawns(2),
  )

  live(
    'skips the permission check (--dangerously-skip-permissions) only when the thread approval mode is full-access',
    () =>
      withSession(
        'antigravity',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('needs-a-tool please')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
            assert.strictEqual(started.state, 'completed')
            assert.include(textOf(yield* messagesOf(threadId)), 'skips:true')
          }),
        { plugins: [approvalsPlugin({ defaultMode: 'full-access' })] },
      ),
    spawns(1),
  )

  live(
    'fails a turn agy answered with nothing because it denied a tool, and the reason names the native agent',
    () =>
      withSession('antigravity', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('needs-a-tool please')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
          assert.strictEqual(started.state, 'failed')
          const reason = (yield* detailOf(started.runId)).reason ?? ''
          assert.include(reason, 'permission denied: headless agy cannot ask before run_command')
          assert.include(reason, 'Run that action with the native agent on the same thread')
        }),
      ),
    spawns(1),
  )

  live(
    'a quota refusal fails the run with the CLI message, which is what the account fallback reads',
    () =>
      withSession('antigravity', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('usage-limit please')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity', wait: true })
          assert.strictEqual(started.state, 'failed')
          assert.include((yield* detailOf(started.runId)).reason ?? '', 'Individual quota reached')
        }),
      ),
    spawns(1),
  )

  live(
    'agent.interrupt kills the CLI process group and the run ends cancelled',
    () =>
      withSession('antigravity-hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'antigravity' })
          assert.isTrue(started.started)
          const working = yield* Deferred.make<void>()
          const ranTool = (messages: ReadonlyArray<Message>) => messages.some(message => message.parts.some(part => part._tag === 'ToolResult'))
          const watch = yield* Effect.forkChild(
            kernel
              .stream(messagesWatch, { thread: threadId })
              .pipe(
                Stream.runForEach(event =>
                  ranTool(event._tag === 'Delta' ? [event.message] : event.messages) ? Deferred.succeed(working, undefined) : Effect.void,
                ),
              ),
            { startImmediately: true },
          )
          yield* Deferred.await(working)
          yield* Fiber.interrupt(watch)
          yield* kernel.invoke(agentInterrupt, { runId: started.runId })
          const cancelled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
            Stream.take(1),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(cancelled._tag === 'Some', 'the interrupted run reached cancelled')
        }),
      ),
    spawns(1) + 5_000,
  )
})
