import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Selection } from '@notrecode/project-checks/contracts'
import { ChangedFiles } from '../changed.ts'

/** The unit files `--changed` and the preflight run for a given answer of the selector: in-process, no Vitest and no VCS. */
const guard = 'apps/cli/test/command-table.test.ts'
const rules = 'tooling/tree-rules/test/tree-rules.test.ts'
const read = 'packages/kernel/test/hash.test.ts'
const built = 'apps/web/test/styles.test.ts'
const near = 'plugins/a/test/near.test.ts'
const importer = 'apps/web/test/importer.test.ts'
const far = Array.from({ length: 700 }, (_, index) => `plugins/z/test/far-${String(index)}.test.ts`)
const guards = [guard, rules, read, built]
const universe = [...guards, near, importer, ...far]

const filesFor = (input: {
  readonly selection: Selection
  readonly changed: ReadonlyArray<string>
  readonly guards?: 'touched' | 'all'
  readonly seconds?: Readonly<Record<string, number>>
}) =>
  ChangedFiles.filesFor({
    selection: input.selection,
    changed: input.changed,
    universe: Effect.succeed([...universe, ...input.changed.filter(file => file.endsWith('.test.ts') && !universe.includes(file))]),
    durations: input.seconds ?? {},
    // Every test looks for its own snapshot, so that alone is no recorded input.
    traces: new Map([
      [read, { read: ['plugins/b/src/other.ts'], listed: [], probed: [] }],
      [built, { read: [], listed: [], probed: ['apps/web/test/__snapshots__/styles.test.ts.snap'] }],
    ]),
    text: file => Effect.succeed(file === importer ? "import { thing } from '../../../plugins/a/src/thing.ts'" : ''),
    guards: input.guards ?? 'touched',
  })

const selected = (files: ReadonlyArray<string>, unrecorded: ReadonlyArray<string> = []): Extract<Selection, { _tag: 'Selected' }> => ({
  _tag: 'Selected',
  files,
  recorded: files.length - unrecorded.length,
  unrecorded,
})

describe('the unit files a change needs', () => {
  it.effect('are exactly the selected ones when the record can answer', () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* filesFor({ selection: selected([near, far[0] ?? '']), changed: ['plugins/a/src/thing.ts'] }), {
        files: [near, far[0] ?? ''],
        left: undefined,
      })
    }),
  )

  it.effect('are the guards and the nearest tests when it cannot, a new test file always, and the rest is counted', () =>
    Effect.gen(function* () {
      const added = 'plugins/new/test/added.test.ts'
      const answer = yield* filesFor({
        selection: { _tag: 'Full', reason: 'added', paths: ['plugins/a/src/thing.ts'] },
        changed: ['plugins/a/src/thing.ts', added],
      })
      assert.deepEqual(answer.files, [...guards, importer, near, added].sort())
      assert.include(answer.left ?? '', '7 unit files in this run, 700 left')
      assert.include(answer.left ?? '', 'plugins/a/src/thing.ts is new')
    }),
  )

  it.effect('are the same when the record knows only a few files, plus those it connects to the change', () =>
    Effect.gen(function* () {
      const connected = far[3] ?? ''
      const answer = yield* filesFor({
        selection: selected(
          universe,
          universe.filter(file => file !== connected),
        ),
        changed: ['plugins/a/src/thing.ts'],
      })
      assert.deepEqual(answer.files, [...guards, importer, near, connected].sort())
      assert.include(answer.left ?? '', '699 left')
      assert.include(answer.left ?? '', 'no record of 705 unit files')
    }),
  )

  const because = (reasons: Readonly<Record<string, string>>): Selection => ({
    ...selected([...guards, ...Object.keys(reasons)].filter((file, at, all) => all.indexOf(file) === at)),
    why: Object.fromEntries([...guards, ...Object.keys(reasons)].map(file => [file, [...(reasons[file] === undefined ? [] : [reasons[file]]), 'tree-guard']])),
  })

  it.effect('hold the tree rules once and only the guards the change touches, and name the others', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({
        selection: because({ [guard]: 'imports plugins/a/src/thing.ts', [near]: 'imports plugins/a/src/thing.ts' }),
        changed: ['plugins/a/src/thing.ts'],
      })
      assert.deepEqual(answer.files, [guard, near, rules].sort())
      assert.include(answer.left ?? '', 'the change touches nothing they are recorded to read: packages/kernel/test: hash')
      assert.include(answer.left ?? '', 'no recorded input: apps/web/test: styles')
      assert.match(answer.left ?? '', /\nNarrowed: 3 unit files in this run, 2 left to the landing gate[^\n]*$/u)
    }),
  )

  it.effect('hold a guard with no recorded input when the change is in its own package, and an edited guard whatever it takes', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({ selection: because({}), changed: ['apps/web/src/web/shell/root.ts', read], seconds: { [read]: 400 } })
      assert.deepEqual(answer.files, [built, read, rules].sort())
    }),
  )

  it.effect('stop at the seconds an agent waits for, closest first, and name every file over them', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({
        selection: because({ [near]: 'imports plugins/a/src/thing.ts', [importer]: 'imports plugins/a/src/thing.ts', [far[0] ?? '']: 'imports x' }),
        changed: ['plugins/a/src/thing.ts'],
        seconds: { [near]: 30, [importer]: 20, [far[0] ?? '']: 15 },
      })
      assert.deepEqual(answer.files, [importer, near, rules].sort())
      assert.include(answer.left ?? '', 'the run would take too long: plugins/z/test: far-0')
    }),
  )

  it.effect('leave one slow file to the gate and name it, a guard the change touches too, but never the tree rules', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({
        selection: because({ [guard]: 'imports plugins/a/src/thing.ts', [near]: 'imports plugins/a/src/thing.ts' }),
        changed: ['plugins/a/src/thing.ts'],
        seconds: { [guard]: 71, [rules]: 62, [near]: 5 },
      })
      assert.deepEqual(answer.files, [near, rules].sort())
      assert.include(answer.left ?? '', 'the run would take too long: apps/cli/test: command-table')
    }),
  )

  it.effect('are never cut by guard for the preflight, which stands in for the gate', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({
        selection: because({ [near]: 'imports plugins/a/src/thing.ts', [importer]: 'imports plugins/a/src/thing.ts' }),
        changed: ['plugins/a/src/thing.ts'],
        guards: 'all',
        seconds: { [importer]: 95 },
      })
      assert.deepEqual(answer.files, [...guards, near].sort())
      assert.include(answer.left ?? '', '1 left')
    }),
  )

  it.effect('are counted, not listed, when a change reaches hundreds', () =>
    Effect.gen(function* () {
      const answer = yield* filesFor({ selection: selected(universe), changed: ['plugins/a/src/thing.ts'] })
      assert.isBelow(answer.files.length, 40)
      assert.includeMembers([...answer.files], [near, rules])
      assert.include(answer.left ?? '', 'node --run test:select')
      assert.notInclude(answer.left ?? '', 'far-699')
    }),
  )
})
