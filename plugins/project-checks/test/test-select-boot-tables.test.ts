import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { expect } from 'vitest'
import { TestSelectCore } from '../src/test-select.ts'

/**
 * Every unit test that boots loads the three tables a narrow boot reads, so one new operation, which rewrites the index,
 * selected all of them: 541 files and 4,697 recorded seconds on 2026-12-24. A boot looks only at the rows of its own file.
 */

const root = '/checkout'
const indexPath = 'packages/runtime/src/test-boot-index.gen.json'
const wholePath = 'tooling/test-boot/whole-set.json'
const alsoPath = 'tooling/test-boot/also.json'
const laterPath = 'tooling/test-boot/later.json'
const memoryRows = 'plugins/memory/test/boot.gen.json'
const setup = 'tooling/vitest/test-boot.ts'

/** Reaches `memory.add`, which `guard` takes part in. */
const memory = 'plugins/memory/test/add.test.ts'
/** Reaches `usage.read` of a plugin that needs `storage`. */
const usage = 'plugins/usage/test/read.test.ts'
/** Reaches `usage.read` and boots `inbox` beside it. */
const beside = 'plugins/usage/test/beside.test.ts'
/** Boots, and no row names it. */
const unrecorded = 'plugins/memory/test/new.test.ts'
/** Boots nothing. */
const plain = 'plugins/memory/test/plain.test.ts'
/** Boots every plugin and checks the list of operations; its row says less. */
const whole = 'plugins/usage/test/all.test.ts'
/** Reads the index itself. */
const reader = 'packages/runtime/test/scope.test.ts'

const booting = [memory, usage, beside, unrecorded, whole, reader]
const universe = [...booting, plain]

const sources = new Map([[reader, `import { TestBoot } from '../src/test-boot.ts'\n`]])

interface Index {
  readonly entries: ReadonlyArray<string>
  readonly owners: Readonly<Record<string, string>>
  readonly contributors: Readonly<Record<string, ReadonlyArray<string>>>
  readonly needs: Readonly<Record<string, ReadonlyArray<string>>>
}

const index: Index = {
  entries: ['guard', 'inbox', 'memory', 'storage', 'usage'],
  owners: { 'inbox.list': 'inbox', 'memory.add': 'memory', 'memory.drop': 'memory', 'storage.open': 'storage', 'usage.read': 'usage' },
  contributors: { 'memory.add': ['guard'] },
  needs: { usage: ['storage'] },
}
const tables = {
  [indexPath]: index,
  [wholePath]: { [whole]: 'compares every operation', 'plugins/whole': 'compares every plugin' },
  [alsoPath]: { [beside]: { plugins: ['inbox'], why: 'finds it in a listing' } },
  [laterPath]: { 'memory.add': { reaches: ['memory.keep'], why: 'after it answered' }, 'memory.keep': { reaches: ['inbox.post'], why: 'when it is long' } },
  [memoryRows]: { 'test/add.test.ts': ['memory.add'] },
  'plugins/usage/test/boot.gen.json': { 'test/read.test.ts': ['usage.read'], 'test/beside.test.ts': ['usage.read'], 'test/all.test.ts': ['usage.read'] },
}

const modules = [...universe, setup, indexPath, wholePath, alsoPath, laterPath]
const record = JSON.stringify({
  projects: {
    unit: {
      modules,
      files: Object.fromEntries(
        universe.map(file => [
          file,
          { deps: (booting.includes(file) ? [file, setup, indexPath, wholePath, alsoPath, laterPath] : [file]).map(path => modules.indexOf(path)) },
        ]),
      ),
    },
  },
})
/** Each boot reads its package's record. */
const traces = Option.some(
  JSON.stringify({
    version: 1,
    files: Object.fromEntries(
      universe.map(file => [
        file,
        { read: booting.includes(file) && file.startsWith('plugins/memory/') ? [memoryRows] : [], listed: [], probed: [], complete: true },
      ]),
    ),
  }),
)

/** The files an edit selects because they load or read the edited table. */
const selectedFor = Effect.fn('selectedFor')(function* (path: string, edited: string, before?: string) {
  const now = new Map(Object.entries(tables).map(([file, table]) => [file, JSON.stringify(table)]))
  if (before !== undefined) now.set(path, before)
  const selection = yield* TestSelectCore.answer({
    root,
    changes: [{ status: 'M', path }],
    records: yield* TestSelectCore.foldRecords({ cwd: root, texts: [record] }),
    traces: TestSelectCore.foldTraces({ merged: traces, files: [] }),
    universe: Effect.succeed(universe),
    text: file => Effect.succeed(sources.get(file.slice(root.length + 1)) ?? ''),
    before: file => Effect.succeed(Option.fromNullishOr(now.get(file))),
    after: file => Effect.succeed(Option.fromNullishOr(file === path ? edited : now.get(file))),
  }).pipe(Effect.provide(NodeServices.layer))

  return selection._tag === 'Selected' ? selection.files.toSorted() : ['FULL']
})

const indexWith = (edit: Partial<Index>) => selectedFor(indexPath, JSON.stringify({ ...index, ...edit }))
const always = [unrecorded, whole, reader]
const sorted = (...files: ReadonlyArray<string>) => [...always, ...files].toSorted()

describe('an edit of the boot tables', () => {
  it.effect('a new operation selects the tests that boot every plugin, and none whose row does not name it', () =>
    Effect.gen(function* () {
      expect(yield* indexWith({ owners: { ...index.owners, 'memory.count': 'memory' } })).toEqual(sorted())
    }),
  )

  it.effect('a guard added to a recorded operation selects the tests that reach it', () =>
    Effect.gen(function* () {
      expect(yield* indexWith({ contributors: { 'memory.add': ['guard', 'usage'] } })).toEqual(sorted(memory))
    }),
  )

  it.effect('a recorded operation that is gone selects the tests that reach it', () =>
    Effect.gen(function* () {
      const { 'usage.read': _, ...owners } = index.owners
      expect(yield* indexWith({ owners })).toEqual(sorted(usage, beside))
    }),
  )

  it.effect('a guard added to an unrecorded operation selects the tests that boot its owner', () =>
    Effect.gen(function* () {
      const guarded = (operation: string) => indexWith({ contributors: { ...index.contributors, [operation]: ['guard'] } })
      expect(yield* guarded('memory.drop')).toEqual(sorted(memory))
      expect(yield* guarded('storage.open')).toEqual(sorted(usage, beside))
      expect(yield* guarded('inbox.list')).toEqual(sorted(beside))
    }),
  )

  it.effect('a guard added to an operation another one calls later selects the tests that reach the first', () =>
    Effect.gen(function* () {
      const owners = { ...index.owners, 'inbox.post': 'inbox' }
      const before = JSON.stringify({ ...index, owners })
      const guarded = JSON.stringify({ ...index, owners, contributors: { ...index.contributors, 'inbox.post': ['guard'] } })
      expect(yield* selectedFor(indexPath, guarded, before)).toEqual(sorted(memory, beside))
    }),
  )

  it.effect('a row of the later calls selects the tests that reach its operation, and those without a row', () =>
    Effect.gen(function* () {
      const edited = { ...tables[laterPath], 'usage.read': { reaches: ['inbox.list'], why: 'when it is slow' } }
      expect(yield* selectedFor(laterPath, JSON.stringify(edited))).toEqual([unrecorded, reader, usage, beside, whole].toSorted())
    }),
  )

  it.effect('other needs of a plugin select every test that boots', () =>
    Effect.gen(function* () {
      expect(yield* indexWith({ needs: { usage: ['storage'], guard: ['inbox'] } })).toEqual(booting.toSorted())
    }),
  )

  it.effect('a table that does not decode selects every test that boots', () =>
    Effect.gen(function* () {
      expect(yield* selectedFor(indexPath, '{')).toEqual(booting.toSorted())
    }),
  )

  it.effect('a row selects its own test, and a row of a package every test in it', () =>
    Effect.gen(function* () {
      expect(yield* selectedFor(wholePath, JSON.stringify({ ...tables[wholePath], [usage]: 'lists every plugin' }))).toEqual([reader, usage].toSorted())
      expect(yield* selectedFor(wholePath, JSON.stringify({ ...tables[wholePath], 'plugins/usage': 'lists every plugin' }))).toEqual(
        [reader, usage, beside, whole].toSorted(),
      )
      expect(yield* selectedFor(alsoPath, JSON.stringify({ [beside]: { plugins: ['inbox', 'guard'], why: 'finds both' } }))).toEqual(
        [reader, beside].toSorted(),
      )
    }),
  )

  it.effect("a package's record selects the file of the changed row and the files without one", () =>
    Effect.gen(function* () {
      const rows = tables[memoryRows]
      expect(yield* selectedFor(memoryRows, JSON.stringify({ ...rows, 'test/gone.test.ts': [] }))).not.toContain(memory)
      expect(yield* selectedFor(memoryRows, JSON.stringify({ ...rows, 'test/gone.test.ts': [] }))).toContain(unrecorded)
      expect(yield* selectedFor(memoryRows, JSON.stringify({ 'test/add.test.ts': ['memory.add', 'memory.drop'] }))).toContain(memory)
    }),
  )
})
