import { assert, describe } from '@effect/vitest'
import { agentExternalModelAllowed } from '@notrecode/agent-runtime-contracts/accounts'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { detailOf, live, messagesOf, partsOf, spawns, threadWith, withSession } from './harness.ts'

/**
 * A CLI may move a session onto a model of its own accord — Claude Code's fast mode "switches the session" to a model that
 * takes fast mode when the one asked for does not — and the account that pays must never run a model the installation did
 * not bless. The owner's rule (2026-12-26): on a Claude account only `claude-opus-5-6` and `claude-haiku-5-5` are ever
 * selectable or enabled. So the answer the CLI reported is not adopted: the thread keeps the model it asked for, no
 * `selected` change names the other model, and the turn ends on the switch instead of answering as it.
 */

/** The account plugin's answer, as ai-accounts gives it from `ai-accounts.cli.claude.only`. */
const onlyOpusAndHaiku = definePlugin({
  id: 'test-model-allow-list',
  version: '1.0.0',
  operations: [agentExternalModelAllowed],
  setup: Effect.succeed([
    contribute(agentExternalModelAllowed).impl({
      name: 'only-opus-and-haiku',
      run: request =>
        Effect.succeed(
          ['claude-opus-5-6', 'claude-haiku-5-5'].includes(request.model)
            ? { allowed: true, message: '' }
            : {
                allowed: false,
                message: `${request.model} is not one of the models this installation allows on the claude account ${request.account ?? '(own login)'} (ai-accounts.cli.claude.only holds claude-opus-5-6, claude-haiku-5-5).`,
              },
        ),
    }),
  ]),
})

/** Every model a message names: the changes and the step stamps a picker reads a thread's model from. */
const namedModels = (parts: ReadonlyArray<{ readonly _tag: string; readonly kind?: string; readonly data?: unknown }>) =>
  parts.flatMap(part =>
    part._tag === 'Extension' && (part.kind === 'agent.model' || part.kind === 'agent.step') && typeof part.data === 'object' && part.data !== null
      ? JSON.stringify(part.data)
      : [],
  )

describe('a CLI that reports a model the installation does not allow', () => {
  live(
    'the thread keeps the model it asked for, no selected change names the other one, and the turn fails on the switch',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('switch-model:claude-opus-4-8 read the readme')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            const detail = yield* detailOf(run.runId)
            assert.strictEqual(detail.state, 'failed', 'the turn ends on the switch, it does not answer as the other model')
            assert.include(detail.reason ?? '', 'claude-opus-4-8', 'the reason names the model the CLI reported')
            assert.include(detail.reason ?? '', 'ai-accounts.cli.claude.only', 'and the list that leaves it out')
            const named = namedModels(partsOf(yield* messagesOf(threadId)))
            assert.isEmpty(
              named.filter(entry => entry.includes('claude-opus-4-8')),
              'no model change and no step stamp names the model nobody picked',
            )
            assert.isTrue(
              named.some(entry => entry.includes('claude-opus-5-6')),
              'the thread and its steps keep the model it asked for',
            )
          }),
        { plugins: [onlyOpusAndHaiku] },
      ),
    spawns(1),
  )

  /**
   * Claude Code names the session's model once at its start and again on every answer: a switch in the middle of a turn
   * (`switchModelsOnFlag` moving a flagged request onto an older fallback model) shows only on the answers after it, and
   * the turn ends on it all the same.
   */
  live(
    'a switch in the middle of a turn, seen only on an answer, fails the turn too',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('switch-model:claude-opus-5-6 midturn-model:claude-opus-5 read the readme')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            const detail = yield* detailOf(run.runId)
            assert.strictEqual(detail.state, 'failed', 'the turn ends on the switch, it does not go on as the fallback model')
            assert.include(detail.reason ?? '', 'claude-opus-5 is not', 'the reason names the model the answer came from')
          }),
        { plugins: [onlyOpusAndHaiku] },
      ),
    spawns(1),
  )

  live(
    'a model the list allows is adopted as it always was',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('switch-model:claude-haiku-5-5 read the readme')
            const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', model: 'claude-code/claude-opus-5-6', wait: true })
            const detail = yield* detailOf(run.runId)
            assert.strictEqual(detail.state, 'completed', detail.reason ?? '')
            const named = namedModels(partsOf(yield* messagesOf(threadId)))
            assert.isTrue(
              named.some(entry => entry.includes('claude-haiku-5-5')),
              'a model the list names is the one the thread records',
            )
          }),
        { plugins: [onlyOpusAndHaiku] },
      ),
    spawns(1),
  )
})
