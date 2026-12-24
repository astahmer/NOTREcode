import { assert, describe } from '@effect/vitest'
import { agentInterrupt, agentRun, agentsList } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsWatch } from '@notrecode/runs'
import { messagesSend, messagesWatch, type Message } from '@notrecode/threads/contracts'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Path, Stream } from 'effect'
import { detailOf, findPart, live, messagesOf, partsOf, sessionMarkers, spawns, textOf, threadWith, withSession } from './harness.ts'

describe.concurrent('pi --mode json', () => {
  // Owner 2026-12-24: "allow any size". Linux refuses one argument of 128 KiB and macOS a command line of 1 MiB.
  live(
    'a message longer than a command line reaches pi whole, in a file that is removed after the turn',
    () =>
      withSession('pi', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const text = `${'x'.repeat(2_000_000)}<the end>`
          const threadId = yield* threadWith(text)
          const run = yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })
          assert.strictEqual(run.state, 'completed')
          const answer = (yield* messagesOf(threadId)).slice(1)
          assert.include(textOf(answer), `prompt:[from file, ${text.length} characters, ends with xxx<the end>]`)
          assert.isFalse(yield* fs.exists(path.join(dirs.workspace, '.tmp', 'notrecode-prompt', run.runId)))
        }),
      ),
    spawns(1),
  )

  live(
    'runs in the thread workspace with read-only tools, posts text, reasoning and tool messages, records usage and the session',
    () =>
      withSession('pi', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('read the readme')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })
          assert.isTrue(started.started)
          assert.strictEqual(started.state, 'completed')
          assert.strictEqual((yield* detailOf(started.runId)).kind, 'agent.external.pi')

          const messages = yield* messagesOf(threadId)
          // pi starts in `process.env.PWD` when it is set, not in the process cwd: the runtime must point it here. A
          // thread that is not full-access gets pi's read-only tools and never `--approve`, which pi cannot narrow.
          assert.include(textOf(messages), `prompt:read the readme session:none dir:${dirs.workspace} tools:read,grep,find,ls approve:false`)
          const reasoning = partsOf(messages).find(part => part._tag === 'Extension' && part.kind === 'agent.reasoning')
          assert.deepInclude(reasoning, { _tag: 'Extension', kind: 'agent.reasoning', data: { text: 'weighing the request' } })
          assert.deepStrictEqual(findPart(messages, 'ToolCall'), {
            _tag: 'ToolCall',
            callId: 'call-1',
            tool: 'bash',
            input: { command: 'ls' },
          })
          assert.deepStrictEqual(findPart(messages, 'ToolResult'), {
            _tag: 'ToolResult',
            callId: 'call-1',
            output: { content: [{ type: 'text', text: 'README.md' }], details: {} },
            isError: false,
          })
          assert.deepStrictEqual(sessionMarkers(messages), ['pi-sess-1'])

          const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepInclude(
            usage.groups.find(entry => entry.key === 'fake-pi-model'),
            {
              calls: 1,
              inputTokens: 120,
              cachedTokens: 20,
              outputTokens: 30,
              costMicros: 12_300,
            },
          )

          assert.include(
            (yield* kernel.invoke(agentsList, {})).map(agent => agent.id),
            'pi',
          )
          const empty = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true }))
          assert.strictEqual(empty._tag, 'NothingToRun')
        }),
      ),
    spawns(1),
  )

  live(
    'resumes the pi session on the next turn and sends only the new messages',
    () =>
      withSession('pi', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })
          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, 'prompt:first session:none')
          assert.include(text, 'prompt:second session:pi-sess-1')
          assert.deepStrictEqual(sessionMarkers(messages), ['pi-sess-1'], 'the session marker is written once, not per turn')
        }),
      ),
    spawns(2),
  )

  live(
    'passes --approve and every tool when the thread approval mode is full-access',
    () =>
      withSession(
        'pi',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('read the readme')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })
            assert.strictEqual(started.state, 'completed')
            assert.include(textOf(yield* messagesOf(threadId)), 'tools:all approve:true')
          }),
        { plugins: [approvalsPlugin({ defaultMode: 'full-access' })] },
      ),
    spawns(2),
  )

  live(
    'starts pi with the limit of a command that names no timeout, and without it when the setting is 0',
    () =>
      Effect.gen(function* () {
        const answer = Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('read the readme')
          yield* kernel.invoke(agentRun, { threadId, agent: 'pi', wait: true })

          return textOf(yield* messagesOf(threadId))
        })
        yield* withSession('pi', dirs => Effect.map(answer, text => assert.include(text, `extension:${dirs.home}/shell/pi-command-limit-1800.ts`)), {
          keepers: true,
        })
        yield* withSession('pi', () => Effect.map(answer, text => assert.include(text, 'extension:none')), {
          keepers: true,
          runtimeOptions: { piCommandLimitMs: 0 },
        })
      }),
    spawns(4),
  )

  live(
    'agent.interrupt kills pi and the run ends cancelled',
    () =>
      withSession('pi-hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'pi' })
          assert.isTrue(started.started)
          const working = yield* Deferred.make<void>()
          // The watch subscribes after the run starts, so a message pi already wrote arrives in its snapshot, not as a
          // delta: both say the CLI is awake.
          const saysWorking = (messages: ReadonlyArray<Message>) =>
            messages.some(message => message.parts.some(part => part._tag === 'Text' && part.text.includes('working')))
          const watch = yield* Effect.forkChild(
            kernel
              .stream(messagesWatch, { thread: threadId })
              .pipe(
                Stream.runForEach(event =>
                  saysWorking(event._tag === 'Delta' ? [event.message] : event.messages) ? Deferred.succeed(working, undefined) : Effect.void,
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

  live(
    'an errored assistant message fails the run with pi’s own text',
    () =>
      withSession('pi', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('usage-limit please')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'pi' })
          const failed = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'failed'),
            Stream.take(1),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(failed._tag === 'Some', 'the run failed instead of completing on the error message')
          assert.include((yield* detailOf(started.runId)).reason ?? '', 'pi: 429 usage limit reached')
        }),
      ),
    spawns(1),
  )
})
