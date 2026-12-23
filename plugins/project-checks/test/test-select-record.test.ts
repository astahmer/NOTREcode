import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { expect } from 'vitest'
import { moduleFile, testFile, useTestSelectFixture } from './test-select-fixture.ts'

/**
 * `test-select.ts` answers "which test files must run" from Vitest's own record of what each file loaded
 * (`experimental.recordDependencies`), and refuses that answer when the record cannot carry it: a toolchain file, a file
 * added or deleted, or no record at all.
 *
 * Real processes, because that is the tool's contract: `jj diff` names what changed, and the record in the fixture's own
 * `node_modules/.vitest` is what the change is matched against. The scratch repository, the one recording run and the
 * `selection` helper are in `test-select-fixture.ts`; this file is the record integrity concern.
 */

/** The scratch repository this file shares: `write` one fixture file, `next` a jj change, `record` the runtime map. */
const { fixture, selection, explained } = useTestSelectFixture()

/**
 * Vitest's record, as the cases below rewrite it: the same JSON, one dependency index pointed at a module its own list
 * does not have. Everything else in the file is kept, so what a case leaves behind is the record a crash or a partial
 * write produces, not a second format this tool invented.
 */
const StoredRecord = Schema.Struct({
  version: Schema.Number,
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      modules: Schema.optionalKey(Schema.Array(Schema.String)),
      config: Schema.optionalKey(Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })),
      globalSetup: Schema.optionalKey(Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })),
      files: Schema.Record(Schema.String, Schema.Struct({ at: Schema.optionalKey(Schema.Number), deps: Schema.Array(Schema.Number) })),
    }),
  ),
})
type StoredRecord = typeof StoredRecord.Type

const decodeRecord = (text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(StoredRecord))(text)
const encodeRecord = (record: StoredRecord) => Schema.encodeSync(Schema.fromJsonString(StoredRecord))(record)

/** The `unit` project of one decoded record, the only project every corruption below touches. */
const unitOf = (record: StoredRecord) => {
  const unit = record.projects['unit']
  if (unit === undefined) throw new Error('the recorded fixture has no unit project')
  return unit
}

/**
 * One whole `unit` run recorded from a cache this file emptied first, so a case reads the record it just made: `next`
 * opens a change, the recording run writes the record, and the change stays empty.
 */
const freshRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fixture.next
  yield* fs.remove(path.join(fixture.root, 'node_modules/.vitest'), { recursive: true, force: true })
  yield* fixture.record
})

/** The one record the last run wrote, with the directory that holds it: its hash is Vitest's, never this file's. */
const onlyRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(fixture.root, 'node_modules/.vitest/vitest')
  const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const found: Array<{ readonly directory: string; readonly text: string }> = []
  for (const entry of entries) {
    const text = yield* fs.readFileString(path.join(directory, entry, 'dependencies.json')).pipe(Effect.option)
    if (Option.isSome(text)) found.push({ directory: path.join(directory, entry), text: text.value })
  }
  const [record] = found
  if (found.length !== 1 || record === undefined)
    return yield* Effect.die(new Error(`the recording run wrote ${found.length} records under ${directory}, not one`))

  return record
})

/**
 * The record with one row's edge moved: every dependency index that named the module `from` now names `index`, which
 * the module list does not hold. `row` is `config`, `globalSetup`, or a test file's path — the three tables a record's
 * indices live in. Nothing else about the file changes.
 */
const withPointedEdge = (input: { readonly directory: string; readonly text: string; readonly row: string; readonly from: string; readonly index: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const stored = decodeRecord(input.text)
    const unit = unitOf(stored)
    const from = (unit.modules ?? []).indexOf(input.from)
    if (from === -1) return yield* Effect.die(new Error(`the recorded fixture has no \`${input.from}\` module`))
    const point = (deps: ReadonlyArray<number>) => deps.map(value => (value === from ? input.index : value))
    const named = input.row === 'config' ? unit.config : input.row === 'globalSetup' ? unit.globalSetup : unit.files[input.row]
    if (named === undefined) return yield* Effect.die(new Error(`the recorded fixture has no \`${input.row}\` row`))
    const row = { ...named, deps: point(named.deps) }
    const corrupted =
      input.row === 'config'
        ? { ...unit, config: row }
        : input.row === 'globalSetup'
          ? { ...unit, globalSetup: row }
          : { ...unit, files: { ...unit.files, [input.row]: row } }
    yield* fs.writeFileString(path.join(input.directory, 'dependencies.json'), encodeRecord({ ...stored, projects: { ...stored.projects, unit: corrupted } }))
  })

/**
 * A record with one dependency index a row cannot carry is a record a crash or a partial write left behind. Read as
 * "this row loaded no such module", it turns every unit whose edge it lost into a file that looks recorded and is never
 * selected — the change touched exactly the edge that was dropped, so the answer must run that unit, not trust the row.
 */

describe('record integrity', () => {
  it.live(
    'drops a record whose file dependency index is not a module, and runs that unit as unrecorded',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A second test that loads `b.ts`, then the record of the fixture as it stands: two files name `b.ts`, and
        // only one of their records is damaged below.
        yield* fixture.write('e.test.ts', testFile('b'))
        yield* freshRecord
        // `e.test.ts` loses the edge to `b.ts` (an index one and a half modules in, which no module list has),
        // `b.test.ts` keeps it.
        const written = yield* onlyRecord
        yield* withPointedEdge({ directory: written.directory, text: written.text, row: 'e.test.ts', from: 'b.ts', index: 1.5 })
        // A second namespace the cache holds, complete and independent: it answers for `b.test.ts` alone, so the answer
        // cannot be "the whole record is gone" — the valid rows must survive the damaged one.
        const independent = path.join(fixture.root, 'node_modules/.vitest/vitest/independent')
        yield* fs.makeDirectory(independent, { recursive: true })
        yield* fs.writeFileString(
          path.join(independent, 'dependencies.json'),
          encodeRecord({ version: 2, projects: { unit: { modules: ['b.test.ts', 'b.ts'], files: { 'b.test.ts': { deps: [0, 1] } } } } }),
        )
        yield* fixture.next
        yield* fixture.write('b.ts', moduleFile('b', 23))
        expect(yield* explained()).toStrictEqual({
          _tag: 'Selected',
          files: ['a.test.ts', 'b.test.ts', 'data.test.ts', 'e.test.ts'],
          recorded: 1,
          unrecorded: ['a.test.ts', 'data.test.ts', 'e.test.ts'],
          why: { 'a.test.ts': ['unrecorded'], 'b.test.ts': ['imports b.ts'], 'data.test.ts': ['unrecorded'], 'e.test.ts': ['unrecorded'] },
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole project when the only record names a module its list does not have',
    () =>
      Effect.gen(function* () {
        yield* freshRecord
        // `e.test.ts` would still name `b.ts`, so the damaged row alone decides nothing: the record is dropped whole,
        // and a checkout whose only record cannot answer runs everything rather than nothing.
        const written = yield* onlyRecord
        const modules = (unitOf(decodeRecord(written.text)).modules ?? []).length
        yield* withPointedEdge({ directory: written.directory, text: written.text, row: 'b.test.ts', from: 'b.ts', index: modules + 4 })
        yield* fixture.next
        yield* fixture.write('b.ts', moduleFile('b', 29))
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'no-record', paths: [] })
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'runs the whole project when a global setup index is negative, because the toolchain inputs it names are incomplete',
    () =>
      Effect.gen(function* () {
        yield* freshRecord
        // The project's global setup decides which files run; a negative index for it means the record cannot name the
        // toolchain, so its rows are not a pass either.
        const written = yield* onlyRecord
        yield* withPointedEdge({ directory: written.directory, text: written.text, row: 'globalSetup', from: 'global-setup.ts', index: -1 })
        yield* fixture.next
        yield* fixture.write('a.ts', moduleFile('a', 31))
        expect(yield* selection()).toStrictEqual({ _tag: 'Full', reason: 'no-record', paths: [] })
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'reads the copy LAND_TEST_RECORD names, whatever a run beside it wrote into the cache directory',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* freshRecord
        const written = yield* onlyRecord
        const copy = path.join(fixture.root, 'node_modules/.land-record/vitest/copy')
        yield* fs.makeDirectory(copy, { recursive: true })
        yield* fs.writeFileString(path.join(copy, 'dependencies.json'), written.text)
        // What the lander's first tests would leave: a record that knows one test file.
        yield* fs.writeFileString(
          path.join(written.directory, 'dependencies.json'),
          encodeRecord({ version: 2, projects: { unit: { modules: ['data.test.ts'], files: { 'data.test.ts': { deps: [0] } } } } }),
        )
        yield* fixture.next
        yield* fixture.write('a.ts', moduleFile('a', 37))
        // That record names no reader of `a.ts`, so read as it stands it refuses to select at all.
        expect(yield* selection()).toMatchObject({ _tag: 'Full' })
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { LAND_TEST_RECORD: 'node_modules/.land-record' } }))
        const answer = yield* explained().pipe(Effect.provide(environment))
        expect(answer).toMatchObject({ _tag: 'Selected', files: ['a.test.ts'], unrecorded: [], why: { 'a.test.ts': ['imports a.ts'] } })
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )
})
