import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { questionsAnswer, questionsList } from '@notrecode/agent-loop/questions'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { CardApprovals } from '@notrecode/mcp/card-approvals'
import { runsWatch } from '@notrecode/runs'
import type { ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Effect, Ref, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol } from '../src/index.ts'
import { type CliAnswer, runExternalProcess } from '../src/process.ts'
import { live, messagesOf, scratch, session, spawns, textOf, threadWith } from './harness.ts'

/**
 * A form an MCP server asks for in the middle of a Claude Code turn. The CLI waits for its answer without an end, so every
 * turn answers it: one field becomes a question on the thread, anything else is declined at once.
 */
describe('a form an MCP server asks for in a Claude Code turn', () => {
  /** What the CLI was told after `prompt` made it ask, and the calls that were put to a person as a permission. */
  const reply = (options: {
    readonly prompt: string
    readonly approvalMode: ApprovalMode
    readonly askQuestion?: (() => Effect.Effect<ReadonlyArray<CliAnswer>>) | undefined
  }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dirs = yield* scratch
      const seen = yield* Ref.make<ReadonlyArray<ExternalEvent>>([])
      const permissions = yield* Ref.make(0)
      yield* runExternalProcess(spawner, {
        binary: process.execPath,
        extraArgs: [dirs.fakeCli],
        cwd: dirs.workspace,
        environment: {},
        protocol: claudeCodeProtocol,
        prompt: options.prompt,
        sessionId: null,
        model: null,
        exportDir: null,
        approvalMode: options.approvalMode,
        askPermission:
          options.approvalMode === 'full-access'
            ? undefined
            : () =>
                Effect.as(
                  Ref.update(permissions, count => count + 1),
                  true,
                ),
        askQuestion: options.askQuestion,
        register: () => {},
        unregister: () => {},
        onEvents: events => Ref.update(seen, all => [...all, ...events]),
      })
      const text = (yield* Ref.get(seen)).flatMap(event => (event._tag === 'Text' ? [event.text] : [])).join('\n')

      return { text, permissions: yield* Ref.get(permissions) }
    })
  const declined = { text: 'form:{"action":"decline"}', permissions: 0 }

  live(
    'is declined at once when it has more than one field, on a full-access thread too, and nobody is asked',
    () =>
      Effect.gen(function* () {
        const askQuestion = () => Effect.die('no question can fill this form')
        for (const approvalMode of ['ask', 'full-access'] satisfies ReadonlyArray<ApprovalMode>)
          assert.deepStrictEqual(yield* reply({ prompt: 'two-field form', approvalMode, askQuestion }), declined, approvalMode)
      }),
    spawns(2),
  )

  live(
    'is declined at once when no question can reach a person, and never becomes an approval card',
    () => Effect.flatMap(reply({ prompt: 'one-field form', approvalMode: 'ask' }), told => Effect.sync(() => assert.deepStrictEqual(told, declined))),
    spawns(1),
  )

  live(
    'is a question on the thread, whose answer fills the form and approves no NOTREcode call',
    () =>
      Effect.flatMap(scratch, dirs =>
        session(
          { ...dirs, mode: 'claude', plugins: [approvalsPlugin({ defaultMode: 'ask' })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('one-field form')
            const { runId } = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
            const until = (state: string) =>
              kernel.stream(runsWatch, { runId }).pipe(
                Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === state),
                Stream.take(1),
                Stream.runDrain,
              )
            yield* until('waitingApproval')
            const [open] = yield* kernel.invoke(questionsList, { threadId })
            assert.strictEqual(open?.question, 'claude-code asks: notes asks: Approve this call?')
            const call = { operationId: 'notes.add', input: { text: 'mine' }, shown: { text: 'mine' }, reason: 'needs a person' }
            // The turn takes the call, but its program is never asked about it: a yes on the question must not stand in for that.
            const approve = CardApprovals.approve({ threadId, call: Effect.succeed(call), ask: () => Effect.void })
            assert.isUndefined(yield* approve)

            yield* kernel.invoke(questionsAnswer, { id: open?.id ?? '', selected: ['true'] })
            assert.isUndefined(yield* approve, 'the yes on the question is no approval')
            yield* until('completed')
            assert.include(textOf(yield* messagesOf(threadId)), 'form:{"action":"accept","content":{"approve":true}}')
          }),
        ),
      ),
    spawns(1),
  )
})
