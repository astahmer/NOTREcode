import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { EvalResult } from '../src/contracts.ts'
import { makeStore, migrations } from '../src/store.ts'

/** The stored row as the results query answers it, so a column this test forgets fails loudly. */
const row = (overrides: Partial<typeof EvalResult.Type>): typeof EvalResult.Type => ({
  evalId: 'ev-1',
  at: 1_000,
  task: 'demo',
  config: 'auto',
  model: 'opencode-go/deepseek-v4.1-flash',
  preset: null,
  role: null,
  taskHash: 'task-hash',
  roleHash: null,
  skillHash: null,
  skill: null,
  skillMode: null,
  skillsLoaded: [],
  submission: null,
  attempt: 0,
  dry: false,
  pass: true,
  score: 1,
  threshold: 1,
  scores: [],
  detail: '',
  costMicros: 12,
  costEstimated: false,
  judgeModel: null,
  judgeCostMicros: 0,
  inputTokens: 1_000,
  cachedTokens: 900,
  outputTokens: 100,
  reasoningTokens: 40,
  toolCalls: 3,
  subagents: 0,
  millis: 5_000,
  budgetMicros: 1_000_000,
  stopped: null,
  ...overrides,
})

const database = SqliteClient.layer({ filename: ':memory:' })

describe('the eval results store', () => {
  it.effect('keeps cache reads and reasoning tokens beside the tokens they came from', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'evals', migrations })
      const store = makeStore(sql)
      yield* store.record(row({}), 0)
      yield* store.record(row({ attempt: 1, cachedTokens: 0, reasoningTokens: 5, costMicros: 3 }), 1)
      const results = yield* store.results('ev-1')
      assert.deepStrictEqual(
        results.map(result => ({
          attempt: result.attempt,
          inputTokens: result.inputTokens,
          cachedTokens: result.cachedTokens,
          outputTokens: result.outputTokens,
          reasoningTokens: result.reasoningTokens,
        })),
        [
          { attempt: 0, inputTokens: 1_000, cachedTokens: 900, outputTokens: 100, reasoningTokens: 40 },
          { attempt: 1, inputTokens: 1_000, cachedTokens: 0, outputTokens: 100, reasoningTokens: 5 },
        ],
      )
      // The contract decodes what the store wrote: a column that never reaches EvalResult fails here.
      yield* Schema.decodeUnknownEffect(EvalResult)(results[0])
    }).pipe(Effect.provide(database)),
  )
})
