import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { scratch, session, type SessionOptions } from '@notrecode/agent-loop-test/harness'
import type { CheckDefinition } from '../src/contracts.ts'
import { checksRuns, projectChecksPlugin } from '../src/index.ts'

/**
 * `afterTurn: verify` sends a real agent-loop turn back (plans/17 AD6): a required check that fails before the turn can
 * stop hands the receipt to the loop as the reason to keep going, the loop posts it to the model as a user message, and
 * the turn the model gets there is an ordinary one — it can call tools, so the agent can fix what the check reported.
 * `after-turn-loop.test.ts` proves the receipt reaches a second model call; this proves the redriven turn does the work
 * and that the loop stops once the checks pass again, one redrive and not a loop.
 */

const model = 'scripted/default'

/**
 * What a scripted turn function receives: the model request the loop sent, as the session harness declares it. The
 * request type lives in `@notrecode/models`, which this plugin does not depend on, so it is read off the harness's turns.
 */
type TurnRequest = Parameters<Extract<SessionOptions['turns'][number], (...args: never[]) => void>>[0]

/** A check that runs `script` in /bin/sh (absolute, no PATH lookup) from the workspace. */
const sh = (id: string, script: string, extra: Partial<CheckDefinition> = {}): CheckDefinition => ({
  id,
  command: '/bin/sh',
  args: ['-c', script],
  ...extra,
})

const lastMessage = (request: TurnRequest | undefined) => JSON.stringify(request?.messages.at(-1) ?? null)

describe('afterTurn: verify redrives one real turn', () => {
  it.live(
    'the failing check buys one turn back, the agent fixes it there with a tool, and the loop stops once the check passes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<TurnRequest> = []
        const replies = [
          // The turn stops: the check finds no fixed.txt, so the loop posts the receipt and keeps going.
          () => ({ text: ['Done.'] }),
          // The redriven turn: an ordinary agent turn, with the tools it would have had anyway.
          () => ({ text: ['Fixing it.'], toolCalls: [{ name: 'fs_write', params: { path: 'fixed.txt', content: 'fixed\n' } }] }),
          () => ({ text: ['Fixed: the check passes now.'] }),
        ]
        const run = yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            plugins: [projectChecksPlugin({ checks: [sh('fixed', 'test -f fixed.txt', { label: 'Fixed file' })], afterTurn: 'verify' })],
            turns: replies.map(reply => (request: TurnRequest) => {
              requests.push(request)
              return reply()
            }),
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'checks' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'make the check pass' }] })
            const finished = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })

            return { threadId: thread.id, finished, receipts: yield* kernel.invoke(checksRuns, { threadId: thread.id }) }
          }),
        )

        assert.deepInclude(run.finished, { started: true, state: 'completed' })
        assert.strictEqual(requests.length, 3, 'the turn the check bought is one turn: three model calls, not a loop per check')
        assert.include(lastMessage(requests[1]), 'Project checks failed')
        assert.include(lastMessage(requests[1]), 'Fixed file (failed, exit 1)')
        assert.strictEqual(yield* dirs.read('fixed.txt'), 'fixed\n', 'the redriven turn ran the agent’s tool, as any turn does')
        assert.deepStrictEqual(
          run.receipts.map(receipt => receipt.status),
          ['passed', 'failed'],
          'the check ran once when the turn first stopped and once after the redrive, which passed',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile (SQLite files, every built-in), runs three model calls and two /bin/sh checks:
    // 3.9 s alone on an idle build-box, 10.8 s at load 13-25 where r98-ci and r103-why saw it time out while its sibling
    // case in after-turn-loop.test.ts passed. Waiting on signals already; this is the boot's budget on a busy host.
    60_000,
  )
})
