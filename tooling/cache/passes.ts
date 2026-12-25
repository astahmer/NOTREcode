import { Effect, Option } from 'effect'
import type { Links } from '@notrecode/project-checks/tracked-links'
import { closureParts, type Manifests } from './closure.ts'
import type { Installed } from './installed.ts'
import { digest, type Tree } from './inputs.ts'
import type { Listing } from './listing.ts'
import type { Outside } from './outside.ts'
import { type Entry, type Signer, type Store, Stores, type Trust, type TrustedKeys } from './store.ts'
import { Voids } from './voids.ts'

/**
 * One test file's pass, found without a record in the checkout that asks. A pass is stored with the closure its own run
 * recorded; an index entry per file and toolchain lists the last few closures, and a reader recomputes each one's key
 * against its own tree. The index is only a hint: the pass key hashes every path of the closure with its content, so an
 * index that names too few paths finds no pass rather than a wrong one.
 */

/** What one run saw a file depend on. A file whose reads were not all seen has none, so no pass of it is stored (`run-unit.ts`). */
export interface Closure {
  readonly read: ReadonlyArray<string>
  /** Folders it saw the names of, and folders it saw every path below (`listedBy`). */
  readonly listed: ReadonlyArray<string>
  readonly walked: ReadonlyArray<string>
  readonly probed: ReadonlyArray<string>
  /** Absolute paths outside the checkout it only asked about. One that read or listed there has no closure. */
  readonly outside: ReadonlyArray<string>
}

interface Shelf {
  readonly stores: ReadonlyArray<Store>
  readonly trust: Trust
  readonly trusted: TrustedKeys
}

/** What a key says about where it holds: the shared toolchain, or one checkout's own installation before it. */
export type Scopes = readonly [string, ...ReadonlyArray<string>]

const keptClosures = 4
const separator = ''

const linesOf = (closure: Closure) => [
  ...[...new Set(closure.read)].sort().map(path => `r ${path}`),
  ...[...new Set(closure.walked)].sort().map(path => `l ${path}`),
  ...[...new Set(closure.listed)].sort().map(path => `n ${path}`),
  ...[...new Set(closure.probed)].sort().map(path => `p ${path}`),
  ...[...new Set(closure.outside)].sort().map(path => `o ${path}`),
]

const closureOf = (lines: ReadonlyArray<string>): Closure => {
  const under = (kind: string) => lines.filter(line => line.startsWith(kind)).map(line => line.slice(2))
  return { read: under('r '), listed: under('n '), walked: under('l '), probed: under('p '), outside: under('o ') }
}

/** The closures an index entry's flat `deps` holds, newest first. */
const splitClosures = (lines: ReadonlyArray<string>) => {
  const closures: Array<Array<string>> = [[]]
  for (const line of lines) {
    if (line === separator) closures.push([])
    else closures.at(-1)?.push(line)
  }
  return closures.filter(closure => closure.length > 0)
}

const indexKeyOf = (input: { readonly file: string; readonly project: string }) => digest(['vitest closures v7', input.project, input.file])

/**
 * Every closure any store lists for a file under any of its scopes: one index never hides another's. `projects` are the
 * scopes a caller may read, its own first: that is where it writes. An index only a further store holds is copied into the
 * first one, as `Stores.lookup` does with the pass itself: a local pass nothing local leads to is lost with the network. An
 * index already there stays, and an unsigned one is not copied.
 */
const closuresOf = Effect.fn('cache pass closures')(function* (input: { readonly shelf: Shelf; readonly file: string; readonly projects: Scopes }) {
  const keys = yield* Effect.forEach(input.projects, project => indexKeyOf({ file: input.file, project }))
  const found = yield* Effect.forEach(
    keys.flatMap(key => input.shelf.stores.map(store => ({ key, store }))),
    ({ key, store }) =>
      Effect.map(
        Stores.lookup({ ...input.shelf, stores: [store], key }),
        Option.map(({ entry }) => ({ entry, store })),
      ),
    { concurrency: 'unbounded' },
  )
  const indexes = found.flatMap(Option.toArray)
  const [first] = input.shelf.stores
  if (first !== undefined) {
    for (const key of keys) {
      const held = indexes.filter(({ entry }) => entry.key === key)
      const further = held.find(({ entry }) => entry.signature !== undefined)
      if (further !== undefined && !held.some(({ store }) => store === first)) yield* first.put(further.entry)
    }
  }

  const closures = indexes.flatMap(({ entry }) => splitClosures(entry.deps ?? []))
  return [...new Map(closures.map(lines => [lines.join('\n'), lines])).values()]
})

/** What a key reads of the checkout, as one look saw it. */
export interface KeyView {
  readonly tree: Tree
  readonly links: Links
  readonly listing: Listing
  readonly installed: Installed
  readonly manifests: Manifests
  readonly outside: Outside
}

/** One line per input of a file's pass under one closure, as the key hashes them. */
const inputsOf = Effect.fn('cache pass inputs')(function* (input: KeyView & { readonly file: string; readonly closure: Closure }) {
  const { closure, file, tree } = input
  const parts = (yield* closureParts({
    file,
    tree,
    modules: closure.read,
    trace: { read: [], listed: closure.listed, walked: closure.walked, probed: closure.probed },
    links: input.links,
    listing: input.listing,
    installed: input.installed,
    manifests: input.manifests,
  })) ??
    // No pass is ever stored for such a file, so this key finds none.
    ['a link leaves the checkout']
  const outside = yield* Effect.forEach([...new Set(closure.outside)].sort(), path => Effect.map(input.outside(path), state => `outside ${path} ${state}`))

  return [`${file} ${tree.get(file) ?? 'missing'}`, ...recorder.map(path => `recorder ${path} ${tree.get(path) ?? 'missing'}`), ...parts, ...outside]
})

/** The keys of one file's pass under one closure, against one tree: one per scope, in their order. */
const passKeysOf = Effect.fn('cache pass keys')(function* (input: KeyView & { readonly file: string; readonly projects: Scopes; readonly closure: Closure }) {
  const inputs = yield* digest(yield* inputsOf(input))
  const [own, ...shared] = input.projects
  // v9: up to v8 a file that started a child or loaded a native addon had passes too, keyed by the tracked tree alone.
  const keyOf = (project: string) => digest(['vitest pass v9', project, inputs])

  return [yield* keyOf(own), ...(yield* Effect.forEach(shared, keyOf))] as const
})

/**
 * What records a test file's reads. A pass is only as true as its recording, so another recorder never serves it: a fix
 * there ends every pass the gap may have made wrong (a copied fixture was in no key until 2026-12-24).
 */
const recorder = ['tooling/vitest/trace-reads.ts', 'tooling/gate-cache/fs-calls.ts']

const redKeyOf = (key: string) => digest(['vitest red v6', key])

/**
 * The pass this tree already has for `file`; `None` as well when the same inputs once went red in a scope this caller
 * reads: a verdict that goes both ways is no verdict. Nor is a pass served that a red on main voided on this host.
 */
const find = Effect.fn('cache pass find')(function* (input: {
  readonly shelf: Shelf
  readonly file: string
  readonly projects: Scopes
  readonly tree: Tree
  readonly links: Links
  readonly listing: Listing
  readonly installed: Installed
  readonly manifests: Manifests
  readonly outside: Outside
}) {
  const servable = yield* Voids.servable({ stores: input.shelf.stores, file: input.file })
  for (const lines of yield* closuresOf(input)) {
    const keys = yield* passKeysOf({ ...input, closure: closureOf(lines) })
    const passes = yield* Effect.forEach(keys, key => Stores.lookup({ ...input.shelf, key }))
    const pass = passes.flatMap(Option.toArray).find(({ entry }) => servable(entry.at))
    if (pass === undefined) continue
    const reds = yield* Effect.forEach(keys, key => Effect.flatMap(redKeyOf(key), red => Stores.lookup({ ...input.shelf, key: red })))

    return reds.some(Option.isSome) ? Option.none<Entry>() : Option.some(pass.entry)
  }

  return Option.none<Entry>()
})

/** Stores one file's verdict under the closure its run recorded: a pass with its index line, or a red that voids an equal pass. */
const keep = Effect.fn('cache pass keep')(function* (input: {
  readonly shelf: Shelf
  readonly signer: Signer | undefined
  readonly file: string
  readonly projects: Scopes
  readonly tree: Tree
  readonly links: Links
  readonly closure: Closure
  readonly passed: boolean
  readonly millis: number
  readonly listing: Listing
  readonly installed: Installed
  readonly manifests: Manifests
  readonly outside: Outside
}) {
  const put = Effect.fn('cache pass put')(function* (fields: { readonly key: string; readonly task: string; readonly deps?: ReadonlyArray<string> }) {
    const entry: Entry = { version: 1, ok: true, millis: input.millis, at: new Date().toISOString(), log: '', ...fields }
    const signed = input.signer === undefined ? entry : yield* Stores.sign({ entry, signer: input.signer })
    yield* Effect.forEach(input.shelf.stores, store => store.put(signed), { concurrency: 'unbounded', discard: true })
  })
  const [key] = yield* passKeysOf(input)
  if (!input.passed) {
    // A red may have recorded other inputs than the pass it contradicts: it voids every pass this tree would be served.
    const served = yield* Effect.forEach(yield* closuresOf(input), lines => Effect.map(passKeysOf({ ...input, closure: closureOf(lines) }), ([own]) => own))
    for (const voided of new Set([key, ...served])) yield* put({ key: yield* redKeyOf(voided), task: `vitest-red ${input.file}` })
    return
  }
  yield* put({ key, task: `vitest ${input.file}` })
  const indexKey = yield* indexKeyOf({ file: input.file, project: input.projects[0] })
  const lines = linesOf(input.closure)
  const others = (yield* closuresOf(input)).filter(closure => closure.join('\n') !== lines.join('\n'))
  const kept = [lines, ...others].slice(0, keptClosures)
  yield* put({ key: indexKey, task: `vitest-closures ${input.file}`, deps: kept.flatMap((closure, at) => (at === 0 ? closure : [separator, ...closure])) })
})

export const Passes = { find, inputsOf, keep, passKeysOf } as const
