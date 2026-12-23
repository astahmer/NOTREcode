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
const plan = (hostsText: string, hostDurationsText = '') =>
  Option.getOrThrow(ShardPlan.planStatic({ listText, durationsText, hostDurationsText, hostsText, tree, only: '', picked: undefined }))
/** `count` files both hosts ran, slow `ratio` times slower than fast, and `extra` only fast ran. */
const seen = (input: { readonly count: number; readonly ratio: number; readonly extra: Record<string, number> }) => {
  const both = Array.from({ length: input.count }, (_, at) => [`both-${String(at)}.test.ts`, 1000] as const)
  const files = (entries: ReadonlyArray<readonly [string, number]>) => Object.fromEntries(entries.map(([file, duration]) => [file, { duration }]))

  return JSON.stringify({
    version: 1,
    projects: { fast: { files: files([...both, ...Object.entries(input.extra)]) }, slow: { files: files(both.map(([file, ms]) => [file, ms * input.ratio])) } },
  })
}

describe('the split of a record run', () => {
  const extra = { 'a.test.ts': 600_000, 'b.test.ts': 600_000, 'c.test.ts': 400_000, 'd.test.ts': 400_000 }

  it('prices a file by the time it took on that host, and elsewhere by what the two hosts measured, not by the table', () => {
    // The table calls both hosts equal; the files both ran say slow takes three times as long.
    const { hosts } = plan('fast 1 1.0\nslow 1 1.0\n', seen({ count: 20, ratio: 3, extra }))
    assert.deepStrictEqual(
      hosts.map(({ name, files, seconds }) => ({ name, files, seconds })),
      [
        { name: 'fast', files: ['a.test.ts', 'b.test.ts', 'd.test.ts'], seconds: 1600 },
        { name: 'slow', files: ['c.test.ts'], seconds: 1200 },
      ],
    )
  })

  it('keeps the table while too few files ran on both hosts', () => {
    const { hosts } = plan('fast 1 1.0\nslow 1 1.0\n', seen({ count: 19, ratio: 3, extra }))
    assert.deepStrictEqual(
      hosts.map(({ seconds }) => seconds),
      [1000, 1000],
    )
  })

  it('starts the longest files first', () => {
    assert.deepStrictEqual(plan('emi 1 1.0\n').hosts[0]?.files, ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'])
  })
})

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
  const m1 = { name: 'm1', maxWorkers: 4, landing: true, spare: true }
  const cachyos = { name: 'cachyos', maxWorkers: 3, landing: true, spare: false }

  it('a landing host joins at 2 workers, then at its most, and the reserve joins last beside it', () => {
    assert.deepStrictEqual(ShardPlan.reserveSteps({ reserve: [m1, cachyos] }), [
      [{ name: 'cachyos', workers: 2, landing: true }],
      [{ name: 'cachyos', workers: 3, landing: true }],
      [
        { name: 'cachyos', workers: 3, landing: true },
        { name: 'm1', workers: 2, landing: true },
      ],
      [
        { name: 'cachyos', workers: 3, landing: true },
        { name: 'm1', workers: 4, landing: true },
      ],
    ])
  })

  it('a one-worker host has one step, and a host with none has no step', () => {
    const one = { name: 'one', maxWorkers: 1, landing: false, spare: true }
    assert.deepStrictEqual(ShardPlan.reserveSteps({ reserve: [{ ...m1, maxWorkers: 0 }, one] }), [[{ name: 'one', workers: 1, landing: false }]])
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
