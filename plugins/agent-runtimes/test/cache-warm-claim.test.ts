import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs/contracts'
import { Effect } from 'effect'
import { agentExternalCacheWarmClaim } from '../src/cache-warm-check.ts'
import { live, spawns, threadWith, withSession } from './harness.ts'

/**
 * The keep-warm claim against the real Claude Code plugin and the fake CLI: a finished turn's claim must succeed, or every
 * keep-warm call of every Claude turn would stop with only a debug line. The caller is the one `turn.ts` invokes the claim
 * as: the agent of the turn, in its thread. The claim names the external turn's own run, as the turn does.
 */
describe('keep-warm claim of a real Claude Code turn', () => {
  live(
    'the claim of a finished turn succeeds, and the same call is then refused as already claimed',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          const finished = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.strictEqual(finished.state, 'completed')

          const [turn] = yield* kernel.invoke(runsList, { kind: externalTurnKindOf('claude-code'), threadId, limit: 5 })
          assert.isDefined(turn, 'the finished turn is listed as an external Claude turn')
          if (turn === undefined) return

          const as = {
            participant: { id: 'agent:claude-code', kind: 'agent' as const },
            scope: { thread: threadId },
            correlationId: turn.runId,
          }
          const claim = { agent: 'claude-code', threadId, runId: turn.runId, call: 1 }
          yield* kernel.invoke(agentExternalCacheWarmClaim, claim).pipe(withInvocation(as))

          const refused = yield* Effect.flip(kernel.invoke(agentExternalCacheWarmClaim, claim).pipe(withInvocation(as)))
          assert.strictEqual(refused._tag, 'CacheWarmAlreadyClaimed')
        }),
      ),
    spawns(1),
  )
})
