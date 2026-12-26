import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { sessionSpentKind } from '@notrecode/agent-runtime-contracts/ids'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Plugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { UsageCheck } from '../src/usage-check.ts'
import { makeUsagePlugin } from '../src/usage-plugin.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'

export const day = '2026-12-24'
export const noon = Date.parse(`${day}T12:00:00Z`)
export const second = 1000

export interface Amounts {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly costMicros: number
}
/** Amounts with input, output and cost in the proportions a turn has. */
export const amounts = (output: number, input = output * 10): Amounts => ({
  inputTokens: input,
  outputTokens: output,
  cachedTokens: Math.floor(input / 2),
  cacheWriteTokens: Math.floor(input / 4),
  costMicros: output * 25,
})
export const plus = (left: Amounts, right: Amounts): Amounts => ({
  inputTokens: left.inputTokens + right.inputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  cachedTokens: left.cachedTokens + right.cachedTokens,
  cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  costMicros: left.costMicros + right.costMicros,
})
export const nothing = amounts(0)

export const database = Layer.mergeAll(Layer.provideMerge(sqlUsageStore, temporaryDatabase('usage-check.db')), NodeFileSystem.layer, NodePath.layer)

/** One made-up installation, and ways to store what a turn stores: its session's total, then its call. */
export const installationWith = Effect.fnUntraced(function* (plugins: ReadonlyArray<Plugin> = []) {
  yield* TestClock.setTime(noon)
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeUsagePlugin({ archiveDaily: false }), ...plugins])
  const sql = yield* SqlClient.SqlClient
  const thread = (yield* kernel.invoke(threadsCreate, { title: 'Made up' }).pipe(withInvocation(human('local')))).id
  let seq = 0
  const marker = (options: { readonly at: number; readonly run: string; readonly total: Amounts; readonly session?: string; readonly prompt?: number }) => {
    seq += 1
    const lastCall = options.prompt === undefined ? {} : { lastCall: { tokens: options.prompt, lifetimeMs: 1, at: null, account: null, model: null } }
    const data = { agent: 'claude-code', sessionId: options.session ?? 'session-1', spent: { ...options.total, ...lastCall } }

    return sql`INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
      VALUES (${`m-${seq}`}, ${thread}, ${seq}, ${JSON.stringify([{ _tag: 'Extension', kind: sessionSpentKind, data }])},
        '{"id":"claude-code","kind":"agent","installation":null}', NULL, NULL, ${options.run}, ${options.at})`
  }
  const call = (options: {
    readonly at: number
    readonly run: string | null
    readonly spent: Amounts
    readonly purpose?: string
    readonly durationMs?: number
    readonly participant?: string
  }) =>
    sql`INSERT INTO usage_entries (provider, model, participant, thread, run_id, purpose, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
        cost_micros, measured, duration_ms, at)
      VALUES ('anthropic', 'opus', ${options.participant ?? 'agent:claude-code'}, ${thread}, ${options.run}, ${options.purpose ?? 'agent'}, ${options.spent.inputTokens},
        ${options.spent.outputTokens}, ${options.spent.cachedTokens}, ${options.spent.cacheWriteTokens}, ${options.spent.costMicros}, 1,
        ${options.durationMs ?? 60 * second}, ${options.at})`
  const check = (days = day) => UsageCheck.run({ days, pause: 0 }).pipe(Effect.provideService(Kernel, kernel))
  /** What the check says, without ids and proofs. */
  const found = (days?: string) =>
    Effect.map(check(days), ({ wrong }) => wrong.map(({ at, fault, certainty, should }) => ({ after: (at - noon) / second, fault, certainty, should })))

  return { kernel, sql, thread, marker, call, check, found }
})

export const installation = installationWith()

export const normal = amounts(800)
/** A resumed session's total: 4 million tokens nobody wrote in a minute. */
export const restored = amounts(4_000_000)
