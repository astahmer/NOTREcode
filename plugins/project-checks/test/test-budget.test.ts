import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect } from 'vitest'
import { budgeted, TestShards } from '../src/test-budget.ts'

const { boundedFrom, parseHosts, planShards, startupSeconds } = TestShards
import { whyLines } from '../src/test-select.ts'

/**
 * A landing's unit run under a budget: the files closest to the change run, the rest is deferred to main's full run, and
 * no file over the per-file cap runs in a gate. In-process: the selection, the recorded times and the sources are given.
 */

const seconds = new Map([
  ['plugins/a/test/a.test.ts', 2],
  ['apps/cli/test/command-table.test.ts', 11],
  ['plugins/a/test/b.test.ts', 5],
  ['apps/web/test/imports-thing.test.ts', 4],
  ['apps/web/test/far.test.ts', 6],
  ['docs/test/catalog-projection.test.ts', 296],
])

const sources = new Map([
  ['apps/web/test/imports-thing.test.ts', `import { thing } from '../../../plugins/a/src/thing.ts'\n`],
  ['apps/web/test/far.test.ts', `import { boot } from '@notrecode/runtime'\n`],
])

const selection = {
  _tag: 'Selected' as const,
  files: [...seconds.keys()].sort(),
  recorded: seconds.size,
  unrecorded: [],
  added: ['tree-guards' as const],
}

const cut = (input: {
  readonly budgetSeconds: number
  readonly changed?: ReadonlyArray<string>
  readonly fileOverheadSeconds?: number
  readonly redBefore?: ReadonlySet<string>
  readonly deferOthers?: boolean
  readonly wall?: Parameters<typeof budgeted>[0]['wall']
}) =>
  budgeted({
    selection,
    wall: input.wall,
    redBefore: input.redBefore,
    changed: input.changed ?? ['plugins/a/src/thing.ts', 'plugins/a/test/a.test.ts'],
    durations: { seconds, unknownSeconds: 3 },
    budgetSeconds: input.budgetSeconds,
    maxFileSeconds: 90,
    fileOverheadSeconds: input.fileOverheadSeconds ?? 0,
    deferOthers: input.deferOthers,
    text: file => Effect.succeed(sources.get(file) ?? ''),
  })

describe('a budgeted landing run', () => {
  it.effect('runs the touched test, the tree guards, the package and the direct importers before the rest, until the budget is spent', () =>
    Effect.gen(function* () {
      const answer = yield* cut({ budgetSeconds: 10 })
      expect(answer.files).toEqual([
        'apps/cli/test/command-table.test.ts',
        'apps/web/test/imports-thing.test.ts',
        'plugins/a/test/a.test.ts',
        'plugins/a/test/b.test.ts',
      ])
      expect(answer.deferred).toEqual({
        files: ['apps/web/test/far.test.ts', 'docs/test/catalog-projection.test.ts'],
        seconds: 302,
        slow: ['docs/test/catalog-projection.test.ts'],
        budgetSeconds: 10,
      })
    }),
  )

  it.effect('spends the budget first on what an earlier gate saw red, and never runs a file the change did not select for it', () =>
    Effect.gen(function* () {
      const redBefore = new Set(['apps/web/test/far.test.ts', 'docs/test/catalog-projection.test.ts', 'plugins/z/test/not-selected.test.ts'])
      const answer = yield* cut({ budgetSeconds: 10, redBefore })
      // The far file (6 s) goes before the package's (5 s) and the importer (4 s): the first fits no more, the second does.
      expect(answer.files).toEqual([
        'apps/cli/test/command-table.test.ts',
        'apps/web/test/far.test.ts',
        'apps/web/test/imports-thing.test.ts',
        'plugins/a/test/a.test.ts',
      ])
      expect(answer.deferred?.files).toEqual(['docs/test/catalog-projection.test.ts', 'plugins/a/test/b.test.ts'])
    }),
  )

  it.effect('never runs a file over the per-file cap, also when the change touched it, and names it', () =>
    Effect.gen(function* () {
      const answer = yield* cut({ budgetSeconds: 10_000, changed: ['docs/test/catalog-projection.test.ts'] })
      expect(answer.files).not.toContain('docs/test/catalog-projection.test.ts')
      expect(answer.deferred?.slow).toEqual(['docs/test/catalog-projection.test.ts'])
      expect(answer.deferred?.files).toEqual(['docs/test/catalog-projection.test.ts'])
    }),
  )

  it.effect('charges every budgeted file its overhead beyond the recorded time, so many tiny files cannot fill a gate', () =>
    Effect.gen(function* () {
      // b (5 s) fits 10 recorded seconds alone, but not with 6 s of import and setup on top of it.
      const answer = yield* cut({ budgetSeconds: 10, fileOverheadSeconds: 6 })
      expect(answer.files).toEqual(['apps/cli/test/command-table.test.ts', 'apps/web/test/imports-thing.test.ts', 'plugins/a/test/a.test.ts'])
      expect(answer.deferred?.files).toEqual(['apps/web/test/far.test.ts', 'docs/test/catalog-projection.test.ts', 'plugins/a/test/b.test.ts'])
      expect(answer.deferred?.seconds).toBe(307)
    }),
  )

  it.effect('bounds the whole run by wall time over the hosts, touched files and guards included, and estimates the split', () =>
    Effect.gen(function* () {
      // One host at 1 worker × 1.5 speed delivers 1 recorded s per wall s: 10 s of wall after startup holds 10 recorded s.
      const hosts = [{ name: 'solo', workers: 1, speed: 1.5 }]
      const answer = yield* cut({ budgetSeconds: 10_000, wall: { seconds: startupSeconds + 10, hosts } })
      // The touched test (2 s) fits, the 11 s guard does not; then the package's other test (5 s), and nothing after it.
      expect(answer.files).toEqual(['plugins/a/test/a.test.ts', 'plugins/a/test/b.test.ts'])
      expect(answer.deferred?.files).toContain('apps/cli/test/command-table.test.ts')
      expect(answer.estimate).toEqual({ wallSeconds: startupSeconds + 7, hosts: [{ name: 'solo', workers: 1, files: 2, seconds: 7 }] })
    }),
  )

  it('splits files over hosts by duration so the slowest host sets the wall', () => {
    const hosts = parseHosts('# name target port cores max-workers speed\nfast local 22 10 3 1\nslow ssh 22 4 3 0.5\nbroken x\n')
    expect(hosts).toEqual([
      { name: 'fast', workers: 3, speed: 1 },
      { name: 'slow', workers: 3, speed: 0.5 },
    ])
    const costs = new Map([
      ['a', 8],
      ['b', 4],
      ['c', 2],
      ['d', 2],
    ])
    const plan = planShards({ files: [...costs.keys()], costOf: file => costs.get(file) ?? 0, hosts })
    expect(plan.hosts.map(host => host.seconds)).toEqual([12, 4])
    expect(plan.wallSeconds).toBe(startupSeconds + 6)
  })

  it.effect('says why each deferred file was selected and why it was deferred', () =>
    Effect.gen(function* () {
      const answer = yield* budgeted({
        selection: { ...selection, why: { 'apps/web/test/far.test.ts': ['imports plugins/a/src/thing.ts'] } },
        changed: ['plugins/a/src/thing.ts'],
        durations: { seconds, unknownSeconds: 3 },
        budgetSeconds: 0,
        maxFileSeconds: 90,
        fileOverheadSeconds: 0,
        text: () => Effect.succeed(''),
      })
      expect(whyLines(answer)).toContain('deferred apps/web/test/far.test.ts: over the bound (selected by imports plugins/a/src/thing.ts)')
      expect(whyLines(answer)).toContain('deferred docs/test/catalog-projection.test.ts: over the per-file cap (selected by ?)')
    }),
  )

  it.effect('a refusal is never the whole project: the touched test and the guards run, the rest is deferred with the reason', () =>
    Effect.gen(function* () {
      const answer = yield* budgeted({
        selection: boundedFrom({ refused: { _tag: 'Full', reason: 'toolchain', paths: ['vitest.config.ts'] }, universe: [...seconds.keys()] }),
        changed: ['vitest.config.ts', 'plugins/a/test/a.test.ts'],
        durations: { seconds, unknownSeconds: 3 },
        budgetSeconds: 0,
        maxFileSeconds: 90,
        fileOverheadSeconds: 0,
        text: () => Effect.succeed(''),
      })
      expect(answer.files).toEqual(['apps/cli/test/command-table.test.ts', 'plugins/a/test/a.test.ts'])
      expect(answer.bounded).toEqual({ reason: 'toolchain', paths: ['vitest.config.ts'] })
      expect(whyLines(answer)).toContain('deferred apps/web/test/far.test.ts: over the bound (selected by bounded toolchain vitest.config.ts)')
    }),
  )

  it.effect('leaves the files nothing connects to the change out when asked, however much budget is left', () =>
    Effect.gen(function* () {
      expect((yield* cut({ budgetSeconds: 10_000 })).files).toContain('apps/web/test/far.test.ts')
      const answer = yield* cut({ budgetSeconds: 10_000, deferOthers: true })
      expect(answer.files).toEqual([
        'apps/cli/test/command-table.test.ts',
        'apps/web/test/imports-thing.test.ts',
        'plugins/a/test/a.test.ts',
        'plugins/a/test/b.test.ts',
      ])
      expect(answer.deferred?.files).toContain('apps/web/test/far.test.ts')
    }),
  )

  it.effect('drops no file: every selected file either runs or is deferred, never both', () =>
    Effect.gen(function* () {
      for (const budgetSeconds of [0, 5, 10, 20, 10_000]) {
        const answer = yield* cut({ budgetSeconds })
        const deferred = answer.deferred?.files ?? []
        expect([...answer.files, ...deferred].sort()).toEqual(selection.files)
        expect(answer.files.filter(file => deferred.includes(file))).toEqual([])
        expect(answer.recorded).toBe(answer.files.length)
      }
    }),
  )
})
