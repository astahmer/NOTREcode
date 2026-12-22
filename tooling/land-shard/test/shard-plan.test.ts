import { assert, describe, it } from '@effect/vitest'
import { Option } from 'effect'
import { ShardPlan } from '../shard-plan.ts'

/**
 * main-check's whole-project record run, 2026-12-22: cachyos was landing and m1 is reserve, so emi alone got 2837 files
 * on 1 worker against SHARD_TIMEOUT 1500 s, timed out and was retried on itself with the same list. The plan must
 * say before the start that it cannot fit, and a timeout must never be retried on the host that timed out.
 */
const tree = '/w'
const listText = JSON.stringify(['a', 'b', 'c', 'd'].map(name => ({ file: `${tree}/${name}.test.ts` })))
const durationsText = JSON.stringify({
  projects: {
    unit: {
      files: { 'a.test.ts': { duration: 600_000 }, 'b.test.ts': { duration: 600_000 }, 'c.test.ts': { duration: 400_000 }, 'd.test.ts': { duration: 400_000 } },
    },
  },
})
const plan = (hostsText: string) => Option.getOrThrow(ShardPlan.planStatic({ listText, durationsText, hostsText, tree, only: '', picked: undefined }))

describe('shard plan fit', () => {
  it('names the host whose recorded seconds at its workers and speed overrun the timeout', () => {
    assert.deepStrictEqual(ShardPlan.unfit({ plan: plan('emi 1 1.0\n'), timeoutSeconds: 1500 }), [{ name: 'emi', seconds: 2000 }])
  })

  it('fits when the same list spreads over enough workers or speed', () => {
    assert.deepStrictEqual(ShardPlan.unfit({ plan: plan('emi 2 1.0\n'), timeoutSeconds: 1500 }), [])
    assert.deepStrictEqual(ShardPlan.unfit({ plan: plan('m1 1 4.8\n'), timeoutSeconds: 1500 }), [])
  })

  it('has no host to fit when no host answered', () => {
    assert.deepStrictEqual(plan('').hosts, [])
  })
})

describe('shard reserve steps', () => {
  const reserve = [
    { name: 'm1', maxWorkers: 4, landing: true },
    { name: 'spare', maxWorkers: 1, landing: false },
  ]

  it('keeps a landing reserve out while the record is fresh', () => {
    assert.deepStrictEqual(ShardPlan.reserveSteps({ reserve, fresh: true }), [{ name: 'spare', workers: 1, landing: false }])
  })

  it('tries each reserve at 2 workers, then at its most, once the record is old', () => {
    assert.deepStrictEqual(ShardPlan.reserveSteps({ reserve, fresh: false }), [
      { name: 'm1', workers: 2, landing: true },
      { name: 'm1', workers: 4, landing: true },
      { name: 'spare', workers: 1, landing: false },
    ])
  })
})

describe('shard retry host', () => {
  it('never retries a timeout on the host that timed out', () => {
    assert.isTrue(Option.isNone(ShardPlan.retryHost({ host: 'emi', firstRc: '124', complete: [] })))
  })

  it('moves a timeout to a host that completed its own list', () => {
    assert.deepStrictEqual(ShardPlan.retryHost({ host: 'emi', firstRc: '124', complete: ['cachyos'] }), Option.some('cachyos'))
  })

  it('retries any other failure on the same host when no other completed', () => {
    assert.deepStrictEqual(ShardPlan.retryHost({ host: 'emi', firstRc: '75', complete: [] }), Option.some('emi'))
  })
})
