import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type ModelPart, type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { Effect, Stream } from 'effect'
import { makeJudge } from '../src/judge.ts'
import { modelCall } from '../src/judge-call.ts'

/**
 * A judge model as the kernel serves one: an `impl` of `models.invoke` that answers like a reasoning model, spending its
 * thinking first and writing the verdict only when the output cap leaves room. DeepSeek Flash did exactly this on the
 * first real eval: under a 400-token cap the judge answered reasoning and no score.
 */
const reasoningJudge = (seen: Array<ModelRequest>) =>
  definePlugin({
    id: 'reasoning-judge',
    version: '0.0.0',
    operations: [modelsInvoke],
    setup: Effect.succeed([
      contribute(modelsInvoke).impl({
        name: 'reasoning-judge',
        run: (request: ModelRequest) => {
          seen.push(request)
          const thinking = request.reasoningEffort === 'low' ? 300 : 1_500
          const room = (request.maxOutputTokens ?? Number.POSITIVE_INFINITY) - thinking
          const parts: Array<ModelPart> = [
            { _tag: 'ReasoningDelta', delta: 'Weighing each rubric point…' },
            ...(room > 50 ? [{ _tag: 'TextDelta' as const, delta: '{"score": 0.6, "reason": "two points of five are missing"}' }] : []),
            {
              _tag: 'Finish',
              reason: room > 50 ? 'stop' : 'length',
              model: request.model,
              provider: 'test',
              account: null,
              usage: {
                inputTokens: 1_000,
                cachedTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: Math.min(thinking, request.maxOutputTokens ?? thinking),
                reasoningTokens: thinking,
              },
              costMicros: 120,
              measured: true,
            },
          ]
          return Stream.fromIterable(parts)
        },
      }),
    ]),
  })

const price = { inputPerMillion: 100_000, outputPerMillion: 400_000 }

describe('the eval judge', () => {
  it.effect('asks a reasoning model for low effort with room to answer, and reads its score', () =>
    Effect.gen(function* () {
      const seen: Array<ModelRequest> = []
      const kernel = yield* makeKernel([reasoningJudge(seen)])
      const bound = yield* makeJudge({ call: modelCall(kernel, 'test/judge'), label: 'test/judge', budgetMicros: 100_000, price })
      const verdict = yield* bound.judge({ prompt: 'Plan it.', rubric: 'Each chunk names its test.', submission: 'The plan.' })
      assert.deepStrictEqual(verdict, { score: 0.6, reason: 'two points of five are missing' })
      assert.strictEqual(seen[0]?.reasoningEffort, 'low')
      assert.isAtLeast(seen[0]?.maxOutputTokens ?? 0, 2_000)
      assert.strictEqual(yield* bound.spent, 120)
    }).pipe(Effect.scoped),
  )

  it.effect('a judge that runs out of output before its verdict scores 0 and says so', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        definePlugin({
          id: 'cut-judge',
          version: '0.0.0',
          operations: [modelsInvoke],
          setup: Effect.succeed([
            contribute(modelsInvoke).impl({
              name: 'cut-judge',
              run: (request: ModelRequest) =>
                Stream.fromIterable<ModelPart>([
                  { _tag: 'ReasoningDelta', delta: 'Thinking…' },
                  {
                    _tag: 'Finish',
                    reason: 'length',
                    model: request.model,
                    provider: 'test',
                    account: null,
                    usage: { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 10 },
                    costMicros: 5,
                    measured: true,
                  },
                ]),
            }),
          ]),
        }),
      ])
      const bound = yield* makeJudge({ call: modelCall(kernel, 'test/judge'), label: 'test/judge', budgetMicros: 100_000, price })
      const verdict = yield* bound.judge({ prompt: 'p', rubric: 'r', submission: 's' })
      assert.strictEqual(verdict.score, 0)
      assert.include(verdict.reason, 'ran out of output')
    }).pipe(Effect.scoped),
  )
})
