import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { messagesSend, threadsTree } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { handoffList, threadsHandoff } from '../src/index.ts'
import { messagesOf, scratch, session, settled, textsOf, threadWith } from './harness.ts'

/** Spawns the fake Claude Code and Codex CLIs (Node) three times plus a cold SQLite boot: the claim is cross-process. */
const timeout = 12_000

const ExternalTurn = Schema.Struct({ agent: Schema.String })

describe('threads.handoff across runtimes', () => {
  it.live(
    'native → Claude Code (summarize: the brief is its prompt) → Codex (continue: the history is its prompt, later turns follow it)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            script: () => ({ text: ['native: the bug is in the cookie path'] }),
            external: { fakeCli: dirs.fakeCli, workspace: dirs.workspace },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const source = yield* threadWith(kernel, 'Why does login fail after the deploy?')
            yield* kernel.invoke(agentRun, { threadId: source.id, wait: true })

            const toClaude = yield* kernel.invoke(threadsHandoff, { threadId: source.id, to: { agent: 'claude-code' }, mode: 'summarize' })
            yield* settled(kernel, toClaude.runId ?? '')
            const claudeThread = toClaude.handoff.threadId
            const claudeTexts = textsOf(yield* messagesOf(kernel, claudeThread))
            const claudeAnswer = claudeTexts.find(text => text.startsWith('prompt:')) ?? ''
            assert.include(claudeAnswer, 'prompt:# Handoff: Fix the login bug', 'Claude Code read the brief as its first prompt')
            assert.include(claudeAnswer, 'Why does login fail after the deploy?')
            assert.include(claudeAnswer, 'agent:default: native: the bug is in the cookie path')
            assert.include(claudeAnswer, 'resume:none', 'a fresh CLI session')

            const toCodex = yield* kernel.invoke(threadsHandoff, {
              threadId: claudeThread,
              to: { agent: 'codex' },
              mode: 'continue',
              note: 'Codex, write the fix.',
            })
            assert.deepStrictEqual(toCodex.handoff.from, { agent: 'claude-code', model: null })
            yield* settled(kernel, toCodex.runId ?? '')
            const codexTexts = textsOf((yield* messagesOf(kernel, claudeThread)).filter(message => message.author.id === 'agent:codex'))
            const codexAnswer = codexTexts.find(text => text.includes('prompt:')) ?? ''
            assert.include(codexAnswer, '# Handoff: Fix the login bug', 'Codex got the brief from the thread history')
            assert.include(codexAnswer, '[agent:claude-code] done', 'and what Claude Code answered')
            assert.include(codexAnswer, 'Codex, write the fix.')

            yield* kernel.invoke(messagesSend, { thread: claudeThread, parts: [{ _tag: 'Text', text: 'And add a test.' }] })
            const followUp = yield* kernel.invoke(agentRun, { threadId: claudeThread, wait: true })
            const detail = yield* kernel.invoke(runsGet, { runId: followUp.runId })
            assert.strictEqual(detail.kind, 'agent.external.codex')
            assert.strictEqual(Schema.decodeUnknownSync(ExternalTurn)(detail.input).agent, 'codex', 'a turn without an agent goes to the owner')

            assert.deepStrictEqual((yield* kernel.invoke(handoffList, { threadId: claudeThread })).owner, { agent: 'codex', model: null })
            const tree = yield* kernel.invoke(threadsTree, { threadId: claudeThread })
            assert.deepStrictEqual(
              tree.nodes.map(node => node.parent?.kind ?? null),
              [null, 'handoff'],
            )
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    timeout,
  )
})
