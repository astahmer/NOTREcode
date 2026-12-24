import { Option, Schema } from 'effect'

/**
 * The tables a narrow test boot reads (`packages/runtime/src/test-boot.ts`). Every unit test that boots loads all of them,
 * so an import edge says "every test that boots" for any edit, while a boot only looks at the rows of its own file. This
 * compares the rows: which test files a table edit can reach.
 */

const Names = Schema.Array(Schema.String)
const BootIndex = Schema.Struct({
  entries: Names,
  owners: Schema.Record(Schema.String, Schema.String),
  contributors: Schema.Record(Schema.String, Names),
  needs: Schema.Record(Schema.String, Names),
})
type BootIndex = typeof BootIndex.Type

const Rows = Schema.Record(Schema.String, Schema.Json)
const Record = Schema.Record(Schema.String, Names)
const Also = Schema.Record(Schema.String, Schema.Struct({ plugins: Names }))
const Later = Schema.Record(Schema.String, Schema.Struct({ reaches: Names }))

const indexPath = 'packages/runtime/src/test-boot-index.gen.json'
/** Keyed by test file, or by package folder for a whole package. */
const alsoPath = 'tooling/test-boot/also.json'
const wholePath = 'tooling/test-boot/whole-set.json'
/** Operation → the operations it calls only when the timing asks for them, which a recording may have missed. */
const laterPath = 'tooling/test-boot/later.json'
const listPaths: ReadonlySet<string> = new Set([wholePath, alsoPath])
const recordPath = /^((?:apps|packages|plugins)\/[^/]+)\/test\/boot\.gen\.json$/u
const packageOf = (file: string) => /^(?:apps|packages|plugins)\/[^/]+(?=\/)/u.exec(file)?.[0]

const isTable = (path: string) => path === indexPath || path === laterPath || listPaths.has(path) || recordPath.test(path)

interface Rowed {
  /** The operations a test file is recorded to reach, with those they call later; undefined when no row names it. */
  readonly operations: (file: string) => ReadonlyArray<string> | undefined
  /** Named in `whole-set.json`, by file or by package: it boots every plugin, whatever its row says. */
  readonly whole: (file: string) => boolean
  /** The plugins `also.json` adds to its boots. */
  readonly also: (file: string) => ReadonlyArray<string>
}

interface Sides {
  readonly before: Option.Option<string>
  readonly after: Option.Option<string>
}

const decoded = <A>(schema: Schema.Codec<A, string>, { before, after }: Sides): Option.Option<readonly [A, A]> => {
  const decode = Schema.decodeUnknownOption(schema)
  return Option.all([Option.flatMap(before, decode), Option.flatMap(after, decode)])
}

const same = (left: Schema.Json | undefined, right: Schema.Json | undefined) => JSON.stringify(left) === JSON.stringify(right)

const participants = (index: BootIndex, operation: string) => [index.owners[operation] ?? '', ...(index.contributors[operation] ?? [])]

/**
 * An index edit reaches a file whose row names an operation with other participants, and one that composes the owner of
 * such an operation: it may reach it although its row predates it. An operation the edit adds is in no row, and whoever
 * calls it was edited too; only a file that boots every plugin may check the list of operations. A boot also keeps the
 * plugins its configuration asks for and those a plugin requires, which no table names: that matters for an old row only. The index does not hold what a plugin requires, so an entry with other needs may be in any boot.
 */
const indexReaches = (sides: Sides, rows: Rowed): Option.Option<(file: string) => boolean> =>
  Option.map(decoded(Schema.fromJsonString(BootIndex), sides), ([before, after]) => {
    const known = new Set(before.entries)
    if (after.entries.some(entry => known.has(entry) && !same(before.needs[entry], after.needs[entry]))) return () => true
    const operations = new Set([before, after].flatMap(index => [...Object.keys(index.owners), ...Object.keys(index.contributors)]))
    const moved = new Set([...operations].filter(operation => !same(participants(before, operation), participants(after, operation))))
    const movedOwners = new Set(
      [...moved].flatMap(operation => {
        const owner = after.owners[operation]
        return owner !== undefined && before.owners[operation] !== undefined ? [owner] : []
      }),
    )
    return file => {
      const row = rows.operations(file)
      if (row === undefined || rows.whole(file) || row.some(operation => moved.has(operation))) return true
      const kept = new Set([packageOf(file)?.split('/')[1] ?? '', ...rows.also(file), ...row.flatMap(operation => participants(after, operation))])
      // A set visits what is added while it is walked.
      for (const id of kept) for (const needed of after.needs[id] ?? []) kept.add(needed)
      return !kept.isDisjointFrom(movedOwners)
    }
  })

/**
 * Which test files an edit of the table at `path` can reach; `none` when a side does not read as that table, which leaves
 * the answer to the imports.
 */
const reaches = (path: string, sides: Sides, rows: Rowed): Option.Option<(file: string) => boolean> => {
  if (path === indexPath) return indexReaches(sides, rows)
  if (path === laterPath)
    return Option.map(
      decoded(Schema.fromJsonString(Rows), sides),
      ([before, after]) =>
        file =>
          rows.operations(file)?.some(operation => !same(before[operation], after[operation])) ?? true,
    )
  const directory = recordPath.exec(path)?.[1]
  const prefix = directory === undefined ? '' : `${directory}/`
  return Option.map(decoded(Schema.fromJsonString(directory === undefined ? Rows : Record), sides), ([before, after]) => file => {
    const changed = (key: string) => !same(before[key], after[key])
    const own = file.startsWith(prefix) && changed(file.slice(prefix.length))
    if (directory === undefined) return own || changed(packageOf(file) ?? '')
    // A file with no row boots from every row of its package.
    return own || rows.operations(file) === undefined
  })
}

/** A recorded row with what its operations call later, as the boot itself expands it. */
const withLater = (row: ReadonlyArray<string>, later: typeof Later.Type): ReadonlyArray<string> => {
  const operations = new Set(row)
  // A set visits what is added while it is walked, so an operation reached later brings its own later ones.
  for (const operation of operations) for (const after of later[operation]?.reaches ?? []) operations.add(after)
  return [...operations]
}

export class BootTables {
  static readonly isTable = isTable
  static readonly reaches = reaches
  static readonly packageOf = packageOf
  static readonly alsoPath = alsoPath
  static readonly wholePath = wholePath
  static readonly laterPath = laterPath
  static readonly withLater = withLater
  static readonly rowsOf = (text: string) => Schema.decodeUnknownOption(Schema.fromJsonString(Record))(text)
  static readonly wholeOf = (text: string) => Schema.decodeUnknownOption(Schema.fromJsonString(Rows))(text)
  static readonly alsoOf = (text: string) => Schema.decodeUnknownOption(Schema.fromJsonString(Also))(text)
  static readonly laterOf = (text: string) => Schema.decodeUnknownOption(Schema.fromJsonString(Later))(text)
}
