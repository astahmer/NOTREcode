import { assert, describe, it } from '@effect/vitest'
import { Option } from 'effect'
import { ShardPlan } from '../shard-plan.ts'

const tree = '/w'
const listText = JSON.stringify(['a', 'b', 'c', 'd'].map(name => ({ file: `${tree}/${name}.test.ts` })))
const durationsText = JSON.stringify({
  projects: {
    unit: {
      files: { 'a.test.ts': { duration: 600_000 }, 'b.test.ts': { duration: 600_000 }, 'c.test.ts': { duration: 400_000 }, 'd.test.ts': { duration: 400_000 } },
    },
  },
})
/** What each selected file costs on each of two hosts the table calls equal, in seconds. */
const costs = (hostDurationsText: string) =>
  Option.getOrThrow(
    ShardPlan.planQueue({
      listText,
      durationsText,
      hostDurationsText,
      hostsText: 'fast 1 1.0\nslow 1 1.0\n',
      tree,
      only: '',
      picked: undefined,
      bound: new Set(),
      first: new Set(),
    }),
  ).files.map(({ file, on }) => [file, ...[...on.values()].map(ms => ms / 1000)])
/** `count` files both hosts ran, slow `ratio` times slower than fast, and `extra` only fast ran. */
const seen = (input: { readonly count: number; readonly ratio: number; readonly extra: Record<string, number> }) => {
  const both = Array.from({ length: input.count }, (_, at) => [`both-${String(at)}.test.ts`, 1000] as const)
  const files = (entries: ReadonlyArray<readonly [string, number]>) => Object.fromEntries(entries.map(([file, duration]) => [file, { duration }]))

  return JSON.stringify({
    version: 1,
    projects: { fast: { files: files([...both, ...Object.entries(input.extra)]) }, slow: { files: files(both.map(([file, ms]) => [file, ms * input.ratio])) } },
  })
}

describe('the price of a file on a host', () => {
  const extra = { 'a.test.ts': 600_000, 'b.test.ts': 600_000, 'c.test.ts': 400_000, 'd.test.ts': 400_000 }

  it('is the time it took there, and elsewhere what the two hosts measured, not what the table says', () => {
    // The table calls both hosts equal; the files both ran say slow takes three times as long.
    assert.deepStrictEqual(costs(seen({ count: 20, ratio: 3, extra })), [
      ['a.test.ts', 600, 1800],
      ['b.test.ts', 600, 1800],
      ['c.test.ts', 400, 1200],
      ['d.test.ts', 400, 1200],
    ])
  })

  it('follows the table while too few files ran on both hosts', () => {
    assert.deepStrictEqual(costs(seen({ count: 19, ratio: 3, extra })), [
      ['a.test.ts', 600, 600],
      ['b.test.ts', 600, 600],
      ['c.test.ts', 400, 400],
      ['d.test.ts', 400, 400],
    ])
  })
})

describe('the queue of a gate', () => {
  const host = (name: string, over: { readonly workers?: number; readonly freeIn?: number; readonly roundCost?: number; readonly load?: number } = {}) => ({
    name,
    workers: 1,
    freeIn: 0,
    roundCost: 0,
    load: 1,
    ...over,
  })
  const priced = (file: string, fast: number, slow: number, home?: string) => ({
    file,
    on: new Map([
      ['fast', fast * 1000],
      ['slow', slow * 1000],
    ]),
    home,
  })
  /** One round: a claim is the host's whole share. */
  const all = 1

  it('a slow host is not given a file that ends after the fast one could have run it', () => {
    const files = [priced('long', 40, 100), priced('short', 10, 30)]
    const hosts = [host('fast'), host('slow')]
    assert.deepStrictEqual(ShardPlan.claim({ files, hosts, host: 'slow', rounds: all }).files, ['short'])
    assert.deepStrictEqual(ShardPlan.claim({ files, hosts, host: 'fast', rounds: all }).files, ['long'])
    // The fast host runs something else for longer than the slow one takes: now the slow one ends it sooner.
    const busy = [host('fast', { freeIn: 80_000 }), host('slow')]
    assert.deepStrictEqual(ShardPlan.claim({ files, hosts: busy, host: 'slow', rounds: all }), { files: ['long'], ms: 100_000 })
  })

  it('a host takes nothing when a round there costs more than the others need', () => {
    const files = [priced('a', 4, 4), priced('b', 4, 4)]
    assert.deepStrictEqual(ShardPlan.claim({ files, hosts: [host('fast'), host('slow', { roundCost: 12_000 })], host: 'slow', rounds: 2 }).files, [])
  })

  it('a claim fills every worker and leaves the later part of a long share for another plan', () => {
    const files = Array.from({ length: 12 }, (_, at) => priced(`f${String(at).padStart(2, '0')}`, 20, 2000))
    const hosts = [host('fast', { workers: 2 }), host('slow')]
    const first = ShardPlan.claim({ files, hosts, host: 'fast', rounds: 2 })
    assert.deepStrictEqual(first, { files: ['f00', 'f01', 'f02', 'f03', 'f04', 'f05'], ms: 60_000 })
    const short = ShardPlan.claim({ files: files.slice(0, 3), hosts: [host('fast', { workers: 4 }), host('slow')], host: 'fast', rounds: 2 })
    assert.deepStrictEqual(short.files, ['f00', 'f01', 'f02'])
  })

  it('a likely-red file is in the first claim however short it is, and every file still runs once', () => {
    const files = [...Array.from({ length: 12 }, (_, at) => priced(`f${String(at).padStart(2, '0')}`, 20, 2000)), priced('short', 1, 100)]
    const hosts = [host('fast', { workers: 2 }), host('slow')]
    const claimOf = (from: typeof files) => ShardPlan.claim({ files: from, hosts, host: 'fast', rounds: 2 }).files
    assert.notInclude(claimOf(files), 'short')
    const led = files.map(entry => ({ ...entry, first: entry.file === 'short' }))
    const claimed = claimOf(led)
    assert.strictEqual(claimed[0], 'short')
    const after = claimOf(led.filter(({ file }) => !claimed.includes(file)))
    assert.strictEqual(new Set([...claimed, ...after]).size, claimed.length + after.length)
  })

  it('the last host takes everything left in one run, unless that run could reach the limit of a batch', () => {
    const files = Array.from({ length: 30 }, (_, at) => priced(`f${String(at).padStart(2, '0')}`, 20, 20))
    const alone = (over: Parameters<typeof host>[1]) => ShardPlan.claim({ files, hosts: [host('fast', over)], host: 'fast', rounds: 2 })
    assert.deepStrictEqual(alone({ workers: 2 }), { files: files.map(({ file }) => file), ms: 300_000 })
    // One worker would need 600 s: half of it, then the rest is short enough for one run.
    assert.strictEqual(alone({ workers: 1 }).files.length, 15)
    // The same files on a host twice as slow as its record says.
    assert.strictEqual(alone({ workers: 2, load: 2 }).files.length, 16)
  })

  it('the first files are claimed before longer ones, and a host they do not need takes the others', () => {
    const files = [priced('long', 90, 90), priced('direct', 20, 200)]
    const hosts = [host('fast'), host('slow')]
    const claimed = (name: string, over: { readonly hosts?: typeof hosts; readonly ordered?: boolean } = {}) =>
      ShardPlan.claimFirst({ files, hosts: over.hosts ?? hosts, host: name, rounds: 1, first: new Set(['direct']), ordered: over.ordered ?? false }).files
    assert.deepStrictEqual(claimed('fast'), ['direct'])
    assert.deepStrictEqual(claimed('slow', { hosts: [host('fast', { freeIn: 5_000 }), host('slow')] }), ['long'])
    assert.deepStrictEqual(claimed('fast', { hosts: [host('fast')], ordered: true }).toSorted(), ['direct', 'long'])
  })

  it('a likely-red file leads the direct ones, however short, and both are claimed before the others', () => {
    const files = [
      priced('long', 90, 9000),
      ...Array.from({ length: 12 }, (_, at) => priced(`direct${String(at).padStart(2, '0')}`, 20, 2000)),
      { ...priced('red', 1, 100), first: true },
    ]
    const claimed = ShardPlan.claimFirst({
      files,
      hosts: [host('fast', { workers: 2 }), host('slow')],
      host: 'fast',
      rounds: 2,
      first: new Set(files.map(({ file }) => file).filter(file => file !== 'long')),
      ordered: true,
    }).files
    assert.strictEqual(claimed[0], 'red')
    assert.notInclude(claimed, 'long')
    assert.isAbove(claimed.length, 1)
  })

  it('claims in any order run every file once, also after a host dropped', () => {
    const everything = Array.from({ length: 30 }, (_, at) => priced(`f${String(at)}`, 1 + (at % 7) * 9, 2 + (at % 5) * 17, at === 3 ? 'slow' : undefined))
    const left = new Map(everything.map(entry => [entry.file, entry]))
    const ran: Array<string> = []
    let hosts = [host('fast', { workers: 3 }), host('slow', { workers: 2 })]
    for (let turn = 0; left.size > 0 && turn < 100; turn++) {
      if (turn === 4) hosts = hosts.filter(({ name }) => name === 'fast')
      const { files } = ShardPlan.claim({ files: [...left.values()], hosts, host: turn % 2 === 0 ? 'slow' : 'fast', rounds: 2 })
      for (const file of files) left.delete(file)
      ran.push(...files)
    }
    assert.deepStrictEqual(ran.toSorted(), everything.map(({ file }) => file).toSorted())
  })

  it('a batch is taken back once it is late by what running it again costs on the free host', () => {
    const files = [priced('a', 20, 40), priced('b', 10, 40)]
    const free = host('fast', { workers: 2, roundCost: 1500 })
    assert.isFalse(ShardPlan.late({ files, host: free, overdueMs: -5000 }))
    assert.isFalse(ShardPlan.late({ files, host: free, overdueMs: 21_499 }))
    assert.isTrue(ShardPlan.late({ files, host: free, overdueMs: 21_500 }))
    // A busier host needs longer for them, so it waits longer.
    assert.isFalse(ShardPlan.late({ files, host: { ...free, load: 2 }, overdueMs: 21_500 }))
  })

  it('a host whose files take longer than recorded gets less of the next round', () => {
    assert.strictEqual(ShardPlan.measuredLoad({ load: 1, expectedMs: 20_000, tookMs: 50_000, stored: false }), 2.5)
    assert.strictEqual(ShardPlan.measuredLoad({ load: 1, expectedMs: 1000, tookMs: 9000, stored: false }), 1)
    assert.strictEqual(ShardPlan.measuredLoad({ load: 2, expectedMs: 10_000, tookMs: 90_000, stored: false }), 4)
    assert.strictEqual(ShardPlan.measuredLoad({ load: 1, expectedMs: 20_000, tookMs: 1000, stored: false }), 0.5)
    // Served from the store: a short batch says nothing about the host, a long one still does.
    assert.strictEqual(ShardPlan.measuredLoad({ load: 1, expectedMs: 20_000, tookMs: 1000, stored: true }), 1)
    assert.strictEqual(ShardPlan.measuredLoad({ load: 1, expectedMs: 20_000, tookMs: 50_000, stored: true }), 2.5)
    const files = Array.from({ length: 8 }, (_, at) => priced(`f${String(at)}`, 10, 10))
    const share = (load: number) => ShardPlan.claim({ files, hosts: [host('fast', { load }), host('slow')], host: 'fast', rounds: all }).files.length
    assert.deepStrictEqual([share(1), share(4)], [4, 1])
  })

  it('a file with host-bound tests has the host that runs them for home, and any host once that one is gone', () => {
    const files = (a: number, b: number) => ({ 'a.test.ts': { duration: a }, 'b.test.ts': { duration: b } })
    const queue = Option.getOrThrow(
      ShardPlan.planQueue({
        listText,
        durationsText,
        hostDurationsText: JSON.stringify({ projects: { fast: { files: files(2000, 2000) }, slow: { files: files(30_000, 100) } } }),
        hostsText: 'fast 1 1.0\nslow 1 1.0\n',
        tree,
        only: '',
        picked: ['a.test.ts', 'b.test.ts', 'c.test.ts'],
        bound: new Set(['a.test.ts', 'b.test.ts']),
        first: new Set(['c.test.ts']),
      }),
    )
    assert.deepStrictEqual(
      queue.files.map(({ file, home }) => [file, home]),
      [
        ['a.test.ts', 'slow'],
        ['b.test.ts', 'fast'],
        ['c.test.ts', undefined],
      ],
    )
    assert.deepStrictEqual(
      queue.files.map(({ first }) => first),
      [false, false, true],
    )
    // Priced by its own recorded time on each host, whatever the hosts' speeds say.
    assert.deepStrictEqual(
      [...(queue.files[0]?.on ?? [])],
      [
        ['fast', 2000],
        ['slow', 30_000],
      ],
    )
    const bound = [priced('bound', 1, 30, 'slow')]
    assert.deepStrictEqual(ShardPlan.claim({ files: bound, hosts: [host('fast'), host('slow')], host: 'fast', rounds: 2 }).files, [])
    assert.deepStrictEqual(ShardPlan.claim({ files: bound, hosts: [host('fast')], host: 'fast', rounds: 2 }).files, ['bound'])
  })
})

describe('what a host lacks', () => {
  it('names the program a host lacks, also beside a line of many million characters', () => {
    const picture = 'A'.repeat(12 * 1024 * 1024)
    assert.strictEqual(ShardPlan.lacks(`${picture}\nbash: line 1: node: command not found\n`), 'node: command not found')
    assert.isUndefined(ShardPlan.lacks(picture))
  })
})
