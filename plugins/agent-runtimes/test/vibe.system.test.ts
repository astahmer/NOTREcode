import { assert, describe } from '@effect/vitest'
import { agentEvents, agentInterrupt, agentRun, agentsList, isAgentProgress } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsGet, runsWatch } from '@notrecode/runs'
import { messagesSend, messagesWatch, type Message } from '@notrecode/threads/contracts'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'
import { agentExternalAccountFailed } from '@notrecode/agent-runtime-contracts/accounts'
import { vibeDefaultModel } from '../src/index.ts'
import { accountIn, detailOf, findPart, live, messagesOf, partsOf, sessionMarkers, spawns, textOf, threadWith, type Scratch, withSession } from './harness.ts'

/** What ai-accounts registers next to the router: a refusal is recorded, and nothing else is tried here. */
const refusals = () =>
  definePlugin({
    id: 'test-vibe-account-refusals',
    version: '1.0.0',
    operations: [agentExternalAccountFailed],
    setup: Effect.succeed([
      contribute(agentExternalAccountFailed).impl({
        name: 'vibe-account-refusals',
        strength: 'normal',
        run: () => Effect.succeed({ retry: false }),
      }),
    ]),
  })

describe.concurrent('vibe -p --output streaming', () => {
  live(
    'oidc mode forces subscription authentication for the fake CLI',
    () =>
      withSession(
        'vibe',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('hello')
            yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.include(textOf(yield* messagesOf(threadId)), 'oidc:true inheritedMistralKey:false')
          }),
        {
          auth: 'oidc',
          account: dirs => [
            accountIn({
              runtime: 'vibe',
              account: 'vibe-mine',
              profileDir: `${dirs.home}/vibe-mine`,
              environment: dir => ({ VIBE_HOME: dir, MISTRAL_API_KEY: 'synthetic-key', VIBE_CLI_OIDC_ENABLED: '0' }),
            }),
          ],
        },
      ),
    30_000,
  )

  live(
    'publishes tool progress to the live agent event stream',
    () =>
      withSession('vibe', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('read the readme')
          const progress = yield* Effect.forkChild(
            kernel.stream(agentEvents, { threadId }).pipe(
              Stream.filter(isAgentProgress),
              Stream.filter(delivery => delivery.event._tag === 'ToolCalled'),
              Stream.runHead,
              Effect.timeoutOption('5 seconds'),
            ),
            { startImmediately: true },
          )
          const run = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          assert.strictEqual(run.state, 'completed')
          const event = yield* Fiber.join(progress)
          assert.strictEqual(event._tag, 'Some')
          if (event._tag === 'Some') assert.strictEqual(event.value._tag, 'Some')
        }),
      ),
    30_000,
  )

  live(
    'runs in the thread workspace in the leased profile, posts text, reasoning and the tool pair, reads the session and the usage from its report, and asks for DeepSeek V4.1 Flash',
    () =>
      withSession(
        'vibe',
        dirs =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const threadId = yield* threadWith('read the readme')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.isTrue(started.started)
            assert.strictEqual(started.state, 'completed')
            // The restricted policy is journaled once, before the CLI's first tool, rather than logged as a warning
            // (1c4c75f52).
            const journal = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.takeUntil(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runCollect,
            )
            const policy = [...journal]
              .flatMap(event => (event.event._tag === 'Progress' ? [event.event] : []))
              .flatMap((event, index) => (event.key === 'external-approval-policy' ? [[index, event.label, event.phase] as const] : []))
            assert.deepStrictEqual(policy, [[0, 'read-only', 'succeeded']], 'one policy entry, first in the journal')
            assert.strictEqual((yield* detailOf(started.runId)).kind, 'agent.external.vibe')

            const messages = yield* messagesOf(threadId)
            const text = textOf(messages)
            assert.include(text, `prompt:read the readme resume:none model:${vibeDefaultModel}`)
            // The CLI ran in the thread's workspace root, and PWD names it too.
            assert.include(text, `cwd:${yield* fs.realPath(dirs.workspace)}`)
            assert.include(text, `pwd:${dirs.workspace}`)
            // The account's `VIBE_HOME`, not the server's own login.
            assert.include(text, `profile:${dirs.home}/vibe-mine`)
            assert.include(text, 'oidc:false inheritedMistralKey:true output:streaming export:true')
            // The default approval mode asks, so Vibe never gets its blanket tool approval.
            assert.include(text, 'autoApprove:false')
            assert.include(text, 'done')

            const reasoning = partsOf(messages).find(part => part._tag === 'Extension' && part.kind === 'agent.reasoning')
            assert.deepInclude(reasoning, { _tag: 'Extension', kind: 'agent.reasoning', data: { text: 'weighing the request' } })
            assert.deepStrictEqual(findPart(messages, 'ToolCall'), { _tag: 'ToolCall', callId: 'call-1', tool: 'bash', input: { command: 'ls' } })
            assert.deepStrictEqual(findPart(messages, 'ToolResult'), {
              _tag: 'ToolResult',
              callId: 'call-1',
              output: { output: { stdout: 'README.md' }, error: null },
              isError: false,
            })
            // The entry stream names no session: the marker comes from `export.json`.
            assert.deepStrictEqual(sessionMarkers(messages), ['vibe-sess-1'])

            const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
            assert.deepInclude(
              usage.groups.find(entry => entry.key === vibeDefaultModel),
              { calls: 1, inputTokens: 100, cachedTokens: 10, outputTokens: 20, costMicros: 1200 },
            )

            assert.include(
              (yield* kernel.invoke(agentsList, {})).map(agent => agent.id),
              'vibe',
            )
            const empty = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true }))
            assert.strictEqual(empty._tag, 'NothingToRun')
          }),
        {
          account: dirs => [
            accountIn({
              runtime: 'vibe',
              account: 'vibe-mine',
              profileDir: `${dirs.home}/vibe-mine`,
              environment: dir => ({ VIBE_HOME: dir, MISTRAL_API_KEY: 'synthetic-key', VIBE_CLI_OIDC_ENABLED: '0' }),
            }),
          ],
        },
      ),
    spawns(1),
  )

  live(
    'resumes the session its report named, asks for no model on it, and sends only the new messages',
    () =>
      withSession('vibe', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, `prompt:first resume:none model:${vibeDefaultModel}`)
          // Vibe refuses `--model` on a resumed session: its model is the one the session already ran.
          assert.include(text, 'prompt:second resume:vibe-sess-1 model:none')
          assert.deepStrictEqual(sessionMarkers(messages), ['vibe-sess-1'], 'the session marker is written once, not per turn')
        }),
      ),
    spawns(2),
  )

  live(
    'approves every tool (--auto-approve) only when the thread approval mode is full-access',
    () =>
      withSession(
        'vibe',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('needs-a-tool please')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(started.state, 'completed')
            // Full access restricts nothing, so no read-only policy is journaled (the restricted turn above writes one).
            const journal = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.takeUntil(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
              Stream.runCollect,
            )
            assert.deepStrictEqual(
              [...journal].filter(event => event.event._tag === 'Progress' && event.event.key === 'external-approval-policy'),
              [],
              'a full-access turn journals no approval policy',
            )
            assert.include(textOf(yield* messagesOf(threadId)), 'autoApprove:true')
          }),
        { plugins: [approvalsPlugin({ defaultMode: 'full-access' })] },
      ),
    spawns(1),
  )

  live(
    'an oidc turn whose login is an API key fails naming agent-runtimes.auth cli',
    () =>
      Effect.gen(function* () {
        // The account's login is an API key: `VIBE_HOME` and `MISTRAL_API_KEY`, no browser sign-in.
        const apiKeyLogin = (dirs: Scratch) => [
          accountIn({
            runtime: 'vibe',
            account: 'vibe-api-key',
            profileDir: `${dirs.home}/vibe-api-key`,
            environment: dir => ({ VIBE_HOME: dir, MISTRAL_API_KEY: 'synthetic-key' }),
          }),
        ]
        yield* withSession(
          'vibe-api-key',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('hello')
              const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
              assert.strictEqual(started.state, 'failed')
              const reason = (yield* detailOf(started.runId)).reason ?? ''
              assert.include(reason, 'Missing MISTRAL_API_KEY environment variable for mistral provider')
              // The way out names the setting, not a sign-in the login does not need.
              assert.include(reason, 'notre config set agent-runtimes.auth cli')
            }),
          { auth: 'oidc', account: apiKeyLogin },
        )
        // The same login runs once the CLI keeps its own environment.
        yield* withSession(
          'vibe-api-key',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('hello')
              const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
              assert.strictEqual(started.state, 'completed')
              assert.include(textOf(yield* messagesOf(threadId)), 'inheritedMistralKey:true')
            }),
          { auth: 'cli', account: apiKeyLogin },
        )
      }),
    spawns(2),
  )

  live(
    'agent.interrupt kills the CLI process group and the run ends cancelled',
    () =>
      withSession('vibe-hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe' })
          assert.isTrue(started.started)
          const working = yield* Deferred.make<void>()
          // The watch subscribes after the run starts, so a message the CLI already wrote arrives in its snapshot, not
          // as a delta: both say the CLI is awake.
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
          const progress = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(event => String(event.event._tag) === 'Progress'),
            Stream.take(3),
            Stream.runCollect,
            Effect.timeoutOption('5 seconds'),
          )
          assert.strictEqual(progress._tag, 'Some', 'tool progress is journaled before the run settles')
          if (progress._tag === 'Some') {
            const events = Array.from(progress.value)
            assert.lengthOf(events, 3)
            assert.deepStrictEqual(
              events.map(event => event.event),
              [
                // The restricted thread's policy, journaled before the CLI starts (1c4c75f52).
                { _tag: 'Progress', key: 'external-approval-policy', label: 'read-only', phase: 'succeeded' },
                { _tag: 'Progress', key: 'call-1', label: 'bash', phase: 'started' },
                { _tag: 'Progress', key: 'call-1', label: null, phase: 'succeeded' },
              ],
            )
            assert.notInclude(JSON.stringify(events), 'README.md')
            assert.notInclude(JSON.stringify(events), 'command')
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'running')
            const resumed = yield* kernel.stream(runsWatch, { runId: started.runId, after: events[1]!.cursor }).pipe(
              Stream.filter(event => String(event.event._tag) === 'Progress'),
              Stream.runHead,
              Effect.timeout('5 seconds'),
            )
            assert.strictEqual(resumed._tag, 'Some')
            if (resumed._tag === 'Some') assert.deepStrictEqual(resumed.value.event, events[2]!.event)
          }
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
    // The fake Vibe child loads Effect's platform layer to write its report, so its spawn costs more than the other CLIs'.
    spawns(1) + 10_000,
  )

  live(
    'a quota refusal fails the run with the report message, which is what the account fallback reads',
    () =>
      withSession(
        'vibe',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('read the readme')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
            assert.strictEqual(started.state, 'failed')
            assert.include((yield* detailOf(started.runId)).reason ?? '', 'You have reached your usage limit.')
          }),
        {
          account: dirs => [
            accountIn({
              runtime: 'vibe',
              account: 'vibe-mine',
              profileDir: `${dirs.home}/exhausted`,
              environment: dir => ({ VIBE_HOME: dir, MISTRAL_API_KEY: 'synthetic-key', VIBE_CLI_OIDC_ENABLED: '0' }),
            }),
          ],
          plugins: [refusals()],
        },
      ),
    spawns(1),
  )

  // The stop Vibe takes itself (run 0e2208a5, thread 8d5f1805, 2026-12-20): its answer was written and mailed before
  // the group was stopped, its report named no failure, and the exit code said 3. The thread read failed although the
  // child's work was done.
  live(
    'a turn the CLI stopped after writing its answer settles completed, not failed',
    () =>
      withSession('vibe-stop', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('report to the coordinator')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          assert.strictEqual(started.state, 'completed', (yield* detailOf(started.runId)).reason ?? '')
          assert.include(textOf(yield* messagesOf(threadId)), 'done', 'the answer the CLI wrote before it stopped stands')
        }),
      ),
    spawns(1) + 10_000,
  )

  live(
    'a turn the CLI stopped before it answered still fails, and names the stop',
    () =>
      withSession('vibe-stop-silent', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('report to the coordinator')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'vibe', wait: true })
          assert.strictEqual(started.state, 'failed')
          const reason = (yield* detailOf(started.runId)).reason ?? ''
          assert.include(reason, 'was stopped before it answered (terminated)', 'the reason names the stop, not exit 3')
        }),
      ),
    spawns(1) + 10_000,
  )
})
