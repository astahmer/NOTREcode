import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Clock, Effect, Layer } from 'effect'
import { analyticsSkills } from '../src/analytics.ts'
import type { FinishedSpan } from '../src/tracer-exporter.ts'
import { makeTraceStore } from '../src/trace-store.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'

/**
 * `analytics.skills` answers from the hourly totals the trace store keeps, so the proof is what it reads back: three
 * loads of one skill and two of another must total exactly, one failed load must count as a failure, a load by a person
 * must not count as one by an agent, and a `skills.loaded` span that names no skill must not be attributed to anything.
 * The spans arrive through the store's own exporter, the same path a traced process uses.
 */

const services = () => Layer.mergeAll(SqliteClient.layer({ filename: ':memory:' }))

const hour = 3_600_000

let sequence = 0

/** One span as the store receives it: an operation call that took `durationMs`, with the identities it names. */
const spanOf = (options: {
  readonly operation: string
  readonly startedAt: number
  readonly durationMs: number
  readonly failed?: boolean | undefined
  readonly attributes?: ReadonlyMap<string, string> | undefined
}): FinishedSpan => {
  sequence++
  const id = sequence.toString(16).padStart(16, '0')
  return {
    name: `op ${options.operation}`,
    traceId: 'a'.repeat(32),
    spanId: id,
    parentSpanId: undefined,
    startTimeNanos: BigInt(options.startedAt) * 1_000_000n,
    endTimeNanos: BigInt(options.startedAt + options.durationMs) * 1_000_000n,
    attributes: new Map([['operation.id', options.operation], ...(options.attributes ?? [])]),
    status: options.failed === true ? 'error' : 'ok',
  }
}

/** Spans written through the store's exporter, flushed when its scope closes: the same path a traced process uses. */
const seeded = (spans: ReadonlyArray<FinishedSpan>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* makeTraceStore()
      for (const span of spans) store.exporter.export(span)
    }),
  )

/** A skill load as `skills.loaded` records it: the skill's name and who loaded it, never its instructions. */
const loaded = (options: {
  readonly skill: string
  readonly startedAt: number
  readonly by: 'agent' | 'human'
  readonly failed?: boolean | undefined
}): FinishedSpan =>
  spanOf({
    operation: 'skills.loaded',
    startedAt: options.startedAt,
    durationMs: 2,
    failed: options.failed,
    attributes: new Map([
      ['usage.subject', options.skill],
      ['usage.caller', options.by],
    ]),
  })

const reader = () => makeKernel([makeTracingPlugin({ store: {} })])

describe('analytics.skills', () => {
  it.effect('totals skill loads from the stored spans, by skill, busiest first and never a payload', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* seeded([
        // Three loads of one skill: one by an agent, one by a person that failed, one by a person.
        loaded({ skill: 'verify-notrecode', startedAt: now - 5_000, by: 'agent' }),
        loaded({ skill: 'verify-notrecode', startedAt: now - 4_000, by: 'human', failed: true }),
        loaded({ skill: 'verify-notrecode', startedAt: now - 3_000, by: 'human' }),
        // Two loads of another, both by a person.
        loaded({ skill: 'unslop', startedAt: now - 10_000, by: 'human' }),
        loaded({ skill: 'unslop', startedAt: now - 9_000, by: 'human' }),
        // A load that names no skill, and an operation that is not a load: neither is a row.
        spanOf({ operation: 'skills.loaded', startedAt: now - 2_000, durationMs: 1 }),
        spanOf({ operation: 'skills.get', startedAt: now - 1_000, durationMs: 1, attributes: new Map([['usage.subject', 'ignored']]) }),
      ])
      const kernel = yield* reader()
      const { skills, countedSince } = yield* kernel.invoke(analyticsSkills, {})
      assert.deepStrictEqual(skills, [
        { skill: 'verify-notrecode', loads: 3, byAgents: 1, failures: 1, lastLoadedAt: now - 3_000 },
        { skill: 'unslop', loads: 2, byAgents: 0, failures: 0, lastLoadedAt: now - 9_000 },
      ])
      // A span's attributes are identities and counts: no instructions, no path, nothing else about the skill.
      assert.notInclude(JSON.stringify(skills), 'scripts/tag.sh')
      assert.strictEqual(countedSince, Math.floor((now - 10_000) / hour) * hour)
    }).pipe(Effect.provide(services())),
  )

  it.effect('keeps the most loaded first up to the limit and windows by since and until', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* seeded([
        loaded({ skill: 'verify-notrecode', startedAt: now - 5_000, by: 'agent' }),
        // The totals are hourly: the unslop loads sit three hours back, before the cutoff below.
        loaded({ skill: 'unslop', startedAt: now - 3 * hour, by: 'human' }),
        loaded({ skill: 'unslop', startedAt: now - 3 * hour + 1_000, by: 'human' }),
      ])
      const kernel = yield* reader()
      const limited = yield* kernel.invoke(analyticsSkills, { limit: 1 })
      assert.deepStrictEqual(
        limited.skills.map(row => [row.skill, row.loads]),
        [['unslop', 2]],
      )
      // Only the loads that started after the two unslop ones.
      const windowed = yield* kernel.invoke(analyticsSkills, { since: now - 2 * hour })
      assert.deepStrictEqual(
        windowed.skills.map(row => [row.skill, row.loads]),
        [['verify-notrecode', 1]],
      )
      // A past range ends at until: only the unslop loads, none of the later ones.
      const past = yield* kernel.invoke(analyticsSkills, { since: now - 4 * hour, until: now - 2 * hour })
      assert.deepStrictEqual(
        past.skills.map(row => [row.skill, row.loads]),
        [['unslop', 2]],
      )
    }).pipe(Effect.provide(services())),
  )
})
