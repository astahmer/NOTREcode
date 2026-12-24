import { Effect, FileSystem, Path, Result, Schema } from 'effect'
import type { BootScope, BootScopeRequest } from './boot-scope.ts'
import index from './test-boot-index.gen.json' with { type: 'json' }

/**
 * Which built-ins a boot in a test composes: the package under test, and whatever takes part in the operations its test
 * file is recorded to reach.
 *
 * A record names operations, never plugins: who takes part is read from the current index at every boot, so a guard
 * somebody adds tomorrow to a recorded operation boots in these tests with no new recording. A call that reaches an
 * operation with a participant left out is a `Miss`, and the setup file fails the test with it: a narrow boot is never
 * quietly different from the full one there.
 */

/** Who takes part in each operation of a default installation, written by `node tooling/test-boot/index-main.ts`. */
const BootIndex = Schema.Struct({
  /** Every built-in entry the index was read from. One it does not name always boots. */
  entries: Schema.Array(Schema.String),
  /** Operation → the entry that defines it. */
  owners: Schema.Record(Schema.String, Schema.String),
  /** Operation → the other entries whose contributions run in its calls. */
  contributors: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** Entry → the entries whose operations it contributes to unconditionally: without them its generation is rejected. */
  needs: Schema.Record(Schema.String, Schema.Array(Schema.String)),
})
type BootIndex = typeof BootIndex.Type

/** Test file, relative to its package → the operations it reaches. */
const BootRecord = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.String)))
type BootRecord = typeof BootRecord.Type
const recordFile = 'test/boot.gen.json'

/**
 * An operation a test reached although an entry that takes part in it was left out of the boot. Without an operation: the
 * file booted everything because its package has no record, and nobody wrote down why it should.
 */
interface Miss {
  readonly file: string
  readonly operation: string | undefined
  readonly entries: ReadonlyArray<string>
}

/** The entries a boot keeps: those the entry point brought, those the configuration asks for, `subject`, `also`, and every participant of `operations`. */
const scopeOf = (options: {
  readonly index: BootIndex
  readonly request: BootScopeRequest
  readonly subject: string | undefined
  readonly operations: Iterable<string>
  /** Entries the test needs without calling them (`TestBootOptions.also`). */
  readonly also?: ReadonlyArray<string>
}): ReadonlySet<string> => {
  const { index, request } = options
  const known = new Set(index.entries)
  const byId = new Map(request.entries.map(entry => [entry.id, entry]))
  const always = (entry: BootScopeRequest['entries'][number]) =>
    !entry.distributed || !known.has(entry.id) || entry.id === options.subject || request.asked.has(entry.id)
  const kept = new Set([...request.entries.filter(always).map(entry => entry.id), ...(options.also ?? [])])
  for (const operation of options.operations) {
    const owner = index.owners[operation]
    if (owner !== undefined) kept.add(owner)
    for (const entry of index.contributors[operation] ?? []) kept.add(entry)
  }
  // A set visits what is added while it is walked, so this closes over the requirements of requirements.
  for (const id of kept) for (const needed of [...(byId.get(id)?.requires ?? []), ...(index.needs[id] ?? [])]) kept.add(needed)

  return new Set([...kept].filter(id => request.enabled.has(id)))
}

const decodeRecord = Schema.decodeUnknownResult(BootRecord)

/** The workspace package a test file belongs to: a package keeps its record there, whatever `package.json` lies deeper. */
const packageOf = (file: string): string | undefined => /^(?:apps|packages|plugins)\/[^/]+(?=\/)/u.exec(file)?.[0]

/** Reads each package's record once per worker. */
const recordReader = () => {
  const records = new Map<string, BootRecord | undefined>()

  return Effect.fn('test boot record')(function* (directory: string) {
    if (records.has(directory)) return records.get(directory)
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(directory, recordFile)
    if (!(yield* fs.exists(file))) {
      records.set(directory, undefined)
      return undefined
    }
    const decoded = decodeRecord(yield* fs.readFileString(file))
    if (Result.isFailure(decoded)) return yield* Effect.die(new Error(`${file} does not decode: ${decoded.failure.message}. Record it again.`))
    records.set(directory, decoded.success)

    return decoded.success
  })
}

interface TestBootOptions {
  /** The repository root. */
  readonly root: string
  /** The test file running now; undefined outside a test. */
  readonly testFile: () => string | undefined
  /** Test file or package folder → why its boots compose every built-in (`tooling/test-boot/whole-set.json`). */
  readonly wholeSet: Readonly<Record<string, string>>
  /**
   * Test file → the built-ins it needs though no call of it reaches them: one that acts on its own, or one the test finds
   * in a listing (`tooling/test-boot/also.json`).
   */
  readonly also?: Readonly<Record<string, { readonly plugins: ReadonlyArray<string>; readonly why: string }>>
  /**
   * Operation → the operations it calls by id only when the timing asks for them, such as a shell command's record once it
   * outlives its call (`tooling/test-boot/later.json`). A recording sees them in some runs only, so a file that reaches the
   * first boots who takes part in the others too.
   */
  readonly later?: Readonly<Record<string, { readonly reaches: ReadonlyArray<string>; readonly why: string }>>
  /** `record`: boot from what `learned` answers instead of the package's record. */
  readonly learned?: (file: string) => Effect.Effect<Iterable<string>>
}

/**
 * The boots of one test worker. `choose` is what `bootScope` calls; `takeMisses` answers and forgets what the tests since
 * the last call reached without all its participants; `reached` holds the operations each file called, for a recording.
 */
const make = (options: TestBootOptions) => {
  const table: BootIndex = Schema.decodeUnknownSync(BootIndex)(index)
  const recordOf = recordReader()
  const reached = new Map<string, Set<string>>()
  const misses: Array<Miss> = []

  const choose = Effect.fn('test boot scope')(function* (request: BootScopeRequest) {
    const path = yield* Path.Path
    const file = options.testFile()
    if (file === undefined) return undefined
    const relative = path.relative(options.root, file)
    const owner = packageOf(relative)
    if (owner === undefined || options.wholeSet[relative] !== undefined || options.wholeSet[owner] !== undefined) return undefined
    const directory = path.join(options.root, owner)
    const recorded = options.learned === undefined ? yield* recordOf(directory) : undefined
    if (options.learned === undefined && recorded === undefined) {
      misses.push({ file, operation: undefined, entries: [] })
      return undefined
    }
    // A file nobody recorded yet starts from what its package's other files reach; what it needs beyond that is a miss.
    const operations = new Set(
      options.learned === undefined ? (recorded?.[path.relative(directory, file)] ?? Object.values(recorded ?? {}).flat()) : yield* options.learned(file),
    )
    // A set visits what is added while it is walked, so an operation reached later brings its own later ones.
    for (const operation of operations) for (const after of options.later?.[operation]?.reaches ?? []) operations.add(after)
    const kept = scopeOf({ index: table, request, subject: path.basename(directory), operations, also: options.also?.[relative]?.plugins ?? [] })
    const leftOut = (ids: ReadonlyArray<string>) => ids.filter(id => request.enabled.has(id) && !kept.has(id))
    const calls = reached.get(file) ?? new Set<string>()
    reached.set(file, calls)
    const told = new Set<string>()
    const note = (operation: string) => {
      // Asked once per operation and boot: this runs in every kernel call of a test.
      if (told.has(operation)) return
      told.add(operation)
      const owner = table.owners[operation]
      if (owner === undefined) return
      calls.add(operation)
      // The owner may be off while a test's own copy of the plugin serves the operation: who else takes part still counts.
      const entries = leftOut([owner, ...(table.contributors[operation] ?? [])])
      if (entries.length > 0) misses.push({ file, operation, entries })
    }
    const scope: BootScope = { only: [...kept], watch: { reached: note, absent: note } }

    return scope
  })

  return {
    choose,
    reached,
    takeMisses: (): ReadonlyArray<Miss> => misses.splice(0),
  }
}

/** What a test that reached a left-out entry fails with: each operation, who was missing, and the command that fixes it. */
const describe = (misses: ReadonlyArray<Miss>, directory: string): string => {
  const command = `node --run test:boot -- ${directory}`
  const left = misses.filter(miss => miss.operation !== undefined)
  if (left.length === 0)
    return `${directory} boots every built-in, because nobody recorded what its tests use. Record it: ${command}\nA test about the whole set goes in tooling/test-boot/whole-set.json, with its reason.`

  return [
    'This test reached operations whose plugins its boot left out, so its answer may differ from the product:',
    ...left.map(miss => `  ${miss.operation}: ${miss.entries.join(', ')}`),
    `Record what it uses now: ${command}`,
  ].join('\n')
}

export class TestBoot {
  static readonly make = make
  static readonly packageOf = packageOf
  static readonly scopeOf = scopeOf
  static readonly describe = describe
  static readonly recordFile = recordFile
  /** Every built-in entry the index names. */
  static readonly entries: ReadonlyArray<string> = index.entries
  /** Every operation the index names. */
  static readonly operations: ReadonlyArray<string> = Object.keys(index.owners)
}
