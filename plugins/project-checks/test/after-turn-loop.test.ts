import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { scratch, session, type SessionOptions } from '@notrecode/agent-loop-test/harness'
import type { CheckDefinition } from '../src/contracts.ts'
import { projectChecksPlugin } from '../src/index.ts'

/**
 * `afterTurn: verify` through a real agent-loop turn (plans/17 AD6): the plugin's `agent.stopCheck` `finalize` runs the
 * declared checks when a turn is about to stop and, with a failing required check, hands the receipt back as the reason
 * the turn is kept going — which the loop posts to the model as a user message. `project-checks.test.ts` proves the seam
 * on a fixture stop check; this proves the turn the user actually gets, on the scripted model.
 */

const model = 'scripted/default'

/**
 * What a scripted turn function receives: the model request the loop sent, as the session harness declares it. The
 * request type lives in `@notrecode/models`, which this plugin does not depend on, so it is read off the harness's turns.
 */
type TurnRequest = Parameters<Extract<SessionOptions['turns'][number], (...args: never[]) => void>>[0]

/** A check that runs `script` in /bin/sh (absolute, no PATH lookup). */
const sh = (id: string, script: string, extra: Partial<CheckDefinition> = {}): CheckDefinition => ({
  id,
  command: '/bin/sh',
  args: ['-c', script],
  ...extra,
})

const lastMessage = (request: TurnRequest | undefined) => JSON.stringify(request?.messages.at(-1) ?? null)

/** One scripted turn for `checks` on a fresh home, with every request the model received, in call order. */
const turnsWith = (checks: ReadonlyArray<CheckDefinition>, replies: ReadonlyArray<() => object>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const requests: Array<TurnRequest> = []
    const run = yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { defaultModel: model },
        plugins: [projectChecksPlugin({ checks, afterTurn: 'verify' })],
        turns: replies.map(reply => (request: TurnRequest) => {
          requests.push(request)
          return reply()
        }),
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'checks' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'finish the task' }] })
        return yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
      }),
    )

    assert.deepInclude(run, { started: true, state: 'completed' })
    return requests
  })

describe('afterTurn: verify through a real turn', () => {
  it.live(
    'a failing check keeps the turn going with the receipt: the second model call reads "Project checks failed" and names the check',
    () =>
      Effect.gen(function* () {
        const requests = yield* turnsWith([sh('test', 'exit 1', { label: 'Unit tests' })], [() => ({ text: ['Done.'] }), () => ({ text: ['Fixing it.'] })])
        assert.strictEqual(requests.length, 2, 'the failing check bought exactly one more model call')
        const second = lastMessage(requests[1])
        assert.include(second, 'Project checks failed')
        assert.include(second, 'Unit tests (failed, exit 1)')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile (SQLite files, every built-in) and runs two model calls: about 2 s on a loaded machine.
    10_000,
  )

  it.live(
    'a passing check sends nothing back: the turn stops after one model call',
    () =>
      Effect.gen(function* () {
        const requests = yield* turnsWith([sh('test', 'true', { label: 'Unit tests' })], [() => ({ text: ['Done.'] })])
        assert.strictEqual(requests.length, 1, 'the model is not asked again when the checks pass')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile (SQLite files, every built-in) and runs one model call.
    10_000,
  )
})
