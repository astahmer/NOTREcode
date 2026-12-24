import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import { expect } from 'vitest'
import { TestSelectCore } from '../src/test-select.ts'
import { VitestRecord } from '../src/vitest-record.ts'
import { moduleFile, recordPath, testFile, useTestSelectFixture } from './test-select-fixture.ts'

/**
 * The other `test-select` files write the record they need instead of running Vitest for it. This file holds that written
 * record to a real run: the same file at the same place, in the same format, with the same rows, also for a test file
 * that failed, was skipped or holds no test. A Vitest release that changes any of it turns this file red.
 */

const { fixture, selection } = useTestSelectFixture()

const checkout = new URL('../../../', import.meta.url).pathname

/** The whole format: a field this Schema does not know is an error, not something to skip. */
const strict = Schema.decodeUnknownEffect(Schema.fromJsonString(VitestRecord), { onExcessProperty: 'error' })

/** A record with its indices read as names, which is what it says: the order Vitest met the modules in is not part of it. */
const named = (record: VitestRecord) =>
  Record.map(record.projects, project => {
    const names = (row?: { readonly deps: ReadonlyArray<number> }) => row?.deps.map(index => project.modules[index]).toSorted()
    return { config: names(project.config), globalSetup: names(project.globalSetup), files: Record.map(project.files, names) }
  })

const recordText = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* fs.readFileString(path.join(fixture.root, recordPath))
})

describe('the record a real run leaves', () => {
  it.live(
    'is the one the cases write, also for a file that failed, was skipped or holds no test',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fixture.write('failed.test.ts', testFile('a').replace('toBeGreaterThan(0)', 'toBe(0)'))
        yield* fixture.write('skipped.test.ts', testFile('b').replace("it('b'", "it.skip('b'"))
        yield* fixture.write('empty.test.ts', `import { g } from './g.ts'\n\nvoid g\n`)
        yield* fixture.write('lib/one.ts', moduleFile('one', 1))
        yield* fixture.write('lib.test.ts', `import { it } from 'vitest'\n\nit('loads', async () => {\n  await import('./lib/one.ts')\n})\n`)
        yield* fixture.write(
          'glob.test.ts',
          `import { it } from 'vitest'\n\nit('loads', async () => {\n  await import.meta.glob('./lib/*.ts')['./lib/one.ts']()\n})\n`,
        )
        yield* fixture.next
        yield* fixture.run([], 1)
        const text = yield* recordText
        const real = yield* strict(text)
        yield* fs.remove(path.join(fixture.root, recordPath))
        yield* fixture.recorded({
          'failed.test.ts': ['a.ts'],
          'skipped.test.ts': ['b.ts'],
          'empty.test.ts': ['g.ts'],
          'lib.test.ts': ['lib/one.ts'],
          'glob.test.ts': ['lib/one.ts'],
        })
        expect(named(real)).toStrictEqual(named(yield* strict(yield* recordText)))

        // The selector's own reading of the file the run left.
        yield* fixture.write(recordPath, text)
        yield* fixture.write('b.ts', moduleFile('b', 3))
        expect(yield* selection()).toStrictEqual({ _tag: 'Selected', files: ['b.test.ts', 'skipped.test.ts'], recorded: 2, unrecorded: [] })

        for (const [change, changed] of [
          ['a new version', text.replace('"version":2', '"version":3')],
          ['a renamed field', text.replaceAll('"deps":', '"modules":')],
          ['a field nobody knows', text.replace('"at":', '"state":"pass","at":')],
        ] as const) {
          expect(changed, change).not.toBe(text)
          expect(yield* Effect.isFailure(strict(changed)), `${change} is refused`).toBe(true)
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})

/** The Vitest the catalog asks for, in `pnpm-workspace.yaml` and in the lockfile's own copy of the catalog. */
const catalogVitest = (yaml: string) => /^ {2}vitest: (\S+)$/mu.exec(yaml)?.[1]
const lockedVitest = (lockfile: string) => /^ {4}vitest:\n {6}specifier: \S+\n {6}version: (\S+)$/mu.exec(lockfile)?.[1]

describe('the Vitest that wrote it', () => {
  const read = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(`${checkout}${file}`))

  it.effect('is the installed one, the one the catalog names and the one the lockfile resolves', () =>
    Effect.gen(function* () {
      const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))(
        yield* read('node_modules/vitest/package.json'),
      )
      expect(catalogVitest(yield* read('pnpm-workspace.yaml'))).toBe(manifest.version)
      expect(lockedVitest(yield* read('pnpm-lock.yaml'))).toBe(manifest.version)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('gives the rows of the files that were asked for, and the inputs of all', () =>
    Effect.gen(function* () {
      const texts = [
        Schema.encodeSync(Schema.fromJsonString(VitestRecord))({
          version: 2,
          projects: {
            unit: {
              config: { at: 1, deps: [2] },
              modules: ['a.ts', 'b.ts', 'config.ts'],
              files: { 'a.test.ts': { at: 1, deps: [0] }, 'b.test.ts': { at: 1, deps: [1] } },
            },
          },
        }),
      ]
      const folded = yield* TestSelectCore.foldRecords({ cwd: '/checkout', texts, only: new Set(['b.test.ts']) })
      const { files, inputs } = Option.getOrThrow(folded)
      expect([...files]).toStrictEqual([['b.test.ts', new Set(['/checkout/b.ts'])]])
      expect([...inputs]).toStrictEqual(['/checkout/config.ts'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('brings this file first when its version moves', () =>
    Effect.gen(function* () {
      const self = 'plugins/project-checks/test/test-select-recording.test.ts'
      const other = 'packages/a/test/other.test.ts'
      const before = new Map([
        ['pnpm-lock.yaml', yield* read('pnpm-lock.yaml')],
        ['pnpm-workspace.yaml', yield* read('pnpm-workspace.yaml')],
      ])
      const installed = lockedVitest(before.get('pnpm-lock.yaml') ?? '') ?? ''
      const after = new Map([...before].map(([file, text]) => [file, text.replaceAll(installed, '99.0.0')]))
      const records = yield* TestSelectCore.foldRecords({
        cwd: '/checkout',
        texts: [
          Schema.encodeSync(Schema.fromJsonString(VitestRecord))({
            version: 2,
            projects: { unit: { modules: [self, other], files: { [self]: { at: 1, deps: [0] }, [other]: { at: 1, deps: [1] } } } },
          }),
        ],
      })
      const source = yield* read(self)
      const nothing = { listed: [], probed: [] }
      const traces = TestSelectCore.foldTraces({
        merged: Option.some(JSON.stringify({ version: 1, files: { [self]: { read: [...before.keys()], ...nothing }, [other]: { read: [], ...nothing } } })),
        files: [],
      })
      for (const paths of [['pnpm-lock.yaml'], ['pnpm-workspace.yaml'], [...before.keys()]]) {
        const answer = yield* TestSelectCore.answer({
          root: '/checkout',
          changes: paths.map(path => ({ status: 'M', path })),
          records,
          traces,
          universe: Effect.succeed([self, other]),
          text: file => Effect.succeed(file.endsWith(self) ? source : ''),
          before: file => Effect.succeed(Option.fromUndefinedOr(before.get(file))),
          after: file => Effect.succeed(Option.fromUndefinedOr(after.get(file))),
        })
        expect(Object.keys(answer.why ?? {}), paths.join(' and ')).toStrictEqual([self])
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
