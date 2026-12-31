import { Array, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import type { Selection } from './contracts.ts'
import { ModuleCut, type ModuleUnits, type Outline, type Taken, type Unit } from './module-units.ts'
import { loadParser } from './parser.ts'

/**
 * Which selected test files a change can reach by name. The record says a test file loaded a changed module; most of a
 * landing's files loaded it only because they boot the runtime, and read nothing that moved. This follows the names: the
 * top-level statements that differ between the base and the checkout, the statements that read them, through imports and
 * re-exports, up to the test files.
 *
 * It only ever takes a file away, and only one that every reason of the selector calls an import (`imports <path>`): a
 * file reached by a trace, a mark, a table, a guard or its own edit stays. An import-only file also stays when the names
 * cannot answer for it:
 *
 * - the change touched something it loaded that is not a module (`.css`, `.json`, `?raw`), or a module added, deleted or
 *   unreadable on one side, or a statement that runs at load and names nothing (`register(…)`);
 * - a statement like that, in a module it loaded, reads what moved (`seam.open = () => …` counts as `seam` moving);
 * - it loaded a moved module through a path neither its imports nor the runner's setup show (a computed `import()`), or a
 *   module this could not read or resolve.
 *
 * What it takes away is `unrelated` in the selection, never silent: main-check runs it after the push. What stays only
 * because of a computed `import()` is `far`: the budget runs it last. What is at most two imports away is `close`: the
 * budget runs it early.
 */

const Manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.optionalKey(Schema.String), exports: Schema.optionalKey(Schema.Json) }))
const Conditions = Schema.Record(Schema.String, Schema.Json)

/** A workspace package: where it is and what each subpath of its `exports` names. */
interface Workspace {
  readonly directory: string
  readonly exports: Readonly<Record<string, string>>
}

/** The first file an `exports` value names, through its conditions. */
const targetOf = (value: Schema.Json): string | undefined => {
  if (typeof value === 'string') return value
  const conditions = Schema.decodeUnknownOption(Conditions)(value)
  return Option.isNone(conditions)
    ? undefined
    : Object.values(conditions.value)
        .map(targetOf)
        .find(target => target !== undefined)
}

const workspaceOf = (directory: string, text: string): ReadonlyArray<readonly [string, Workspace]> => {
  const manifest = Schema.decodeUnknownOption(Manifest)(text)
  if (Option.isNone(manifest) || manifest.value.name === undefined) return []
  const { name, exports } = manifest.value
  const map = typeof exports === 'string' ? { '.': exports } : Option.getOrElse(Schema.decodeUnknownOption(Conditions)(exports), () => ({}))
  return [[name, { directory, exports: Record.getSomes(Record.map(map, value => Option.fromUndefinedOr(targetOf(value)))) }]]
}

const code = /\.(?:ts|tsx|mts|js|mjs)$/u
const isCode = (path: string) => code.test(path) && !path.endsWith('.d.ts')

/** Where a source points: a checkout path, a package outside the checkout, or a workspace name nothing here explains. */
type Resolved = { readonly _tag: 'Path'; readonly path: string } | { readonly _tag: 'External' } | { readonly _tag: 'Unknown' }

const resolver =
  (workspaces: ReadonlyMap<string, Workspace>) =>
  (from: string, source: string): Resolved => {
    if (source.startsWith('.')) {
      const parts = from.split('/').slice(0, -1)
      for (const part of source.replace(/\?.*$/u, '').split('/')) {
        if (part === '..') parts.pop()
        else if (part !== '.') parts.push(part)
      }
      return { _tag: 'Path', path: parts.join('/') }
    }
    const name = source
      .split('/')
      .slice(0, source.startsWith('@') ? 2 : 1)
      .join('/')
    const workspace = workspaces.get(name)
    if (workspace === undefined) return { _tag: name.startsWith('@notrecode/') ? 'Unknown' : 'External' }
    const subpath = `.${source.slice(name.length)}`
    const exact = workspace.exports[subpath]
    const targets =
      exact === undefined
        ? Object.entries(workspace.exports).flatMap(([pattern, target]) => {
            const [head = '', tail = ''] = pattern.split('*')
            return pattern.includes('*') && subpath.startsWith(head) && subpath.endsWith(tail)
              ? [target.replace('*', subpath.slice(head.length, subpath.length - tail.length))]
              : []
          })
        : [exact]
    const target = targets.at(-1)
    return target === undefined ? { _tag: 'Unknown' } : { _tag: 'Path', path: `${workspace.directory}/${target.replace(/^\.\//u, '')}` }
  }

/** One statement of one module, or one exported name of it (`path\0export name`). */
const node = (path: string, unit: string) => `${path}\u0000${unit}`

interface RelatedInput {
  /**
   * The changed modules each candidate was selected for, and every checkout module it loaded when it was recorded.
   * `stays`: something other than an import selected it too, so it is never `unrelated` or `far`; it can be `close`.
   * `joins`: it calls an operation the change joins or leaves, so it is `close` however it loads the change.
   * `runs`: it runs a changed program, itself or through one that names it, which no import shows: `close` as well.
   */
  readonly candidates: ReadonlyMap<
    string,
    {
      readonly imports: ReadonlyArray<string>
      readonly loaded: ReadonlySet<string>
      readonly stays: boolean
      readonly joins?: boolean
      readonly runs?: boolean
    }
  >
  /** What each module takes from others now; a path that is missing here could not be read or parsed. */
  readonly outlines: ReadonlyMap<string, Outline>
  /** The statements of a module as the base had it, and as it is now; `undefined` for one that is missing or does not parse. */
  readonly before: (path: string) => ModuleUnits | undefined
  readonly after: (path: string) => ModuleUnits | undefined
  readonly resolve: (from: string, source: string) => Resolved
  /** The modules the runner's configuration names: a test file loads those it lists as setup before its own imports. */
  readonly setup: ReadonlyArray<string>
  /** Recorded seconds, for the one file kept to load a module whose load-time code moved. */
  readonly secondsOf: (file: string) => number
}

/** Who takes what from each module, what each one loads, and the modules whose imports cannot all be followed. */
const takersOf = ({ outlines, resolve }: Pick<RelatedInput, 'outlines' | 'resolve'>) => {
  const takers = new Map<string, Array<Taken & { readonly path: string }>>()
  const loads = new Map<string, ReadonlyArray<string>>()
  const lost = new Set<string>()
  for (const [path, { taken, sources }] of outlines) {
    const targets = new Map([...sources].map(source => [source, resolve(path, source)] as const))
    const known = [...targets.values()]
    if (known.some(target => target._tag === 'Unknown' || (target._tag === 'Path' && isCode(target.path) && !outlines.has(target.path)))) lost.add(path)
    loads.set(
      path,
      known.flatMap(target => (target._tag === 'Path' ? [target.path] : [])),
    )
    for (const each of taken) {
      const target = targets.get(each.source)
      if (target?._tag !== 'Path') continue
      const list = takers.get(target.path) ?? []
      list.push({ ...each, path })
      takers.set(target.path, list)
    }
  }
  return { takers, loads, lost }
}

/**
 * Follows moved names outward, one module at a time: a statement that reads one is reached, so is every name it declares,
 * and every module that takes such a name. Only the modules on the way are cut into statements.
 */
const follow = (input: Pick<RelatedInput, 'after' | 'resolve'> & { readonly takers: ReturnType<typeof takersOf>['takers'] }) => {
  const seen = new Set<string>()
  const pending: Array<() => void> = []
  /** The modules with a statement reached, and those that hold one but could not be cut. */
  const reached = new Set<string>()
  const uncut = new Set<string>()
  /** The modules with a reached statement that runs at load, names nothing and hands nothing on. */
  const observed = new Set<string>()
  const once = (key: string, next: () => void) => {
    if (seen.has(key)) return
    seen.add(key)
    pending.push(next)
  }
  /** Names of `path` itself moved (its own, or what it imports as them): whoever reads one there, and its exports of them. */
  const moveLocal = (path: string, names: ReadonlySet<string>) => {
    const module = input.after(path)
    if (module === undefined) {
      uncut.add(path)
      return
    }
    for (const unit of module.units.values()) if ([...names].some(name => unit.reads.has(name))) moveUnit(path, unit)
    for (const [exported, entry] of module.exports) if ('local' in entry && names.has(entry.local)) moveExport(path, exported)
  }
  /** Where the object `name` of `path` is declared: the statement a function handed to it moves with. */
  const declared = (path: string, name: string) => {
    const from = input.after(path)?.imports.get(name)
    const target = from === undefined ? undefined : input.resolve(path, from.source)
    if (from === undefined || target?._tag !== 'Path') return undefined
    const module = input.after(target.path)
    const entry = module?.exports.get(from.name)
    const unit = entry !== undefined && 'local' in entry ? [...(module?.units.values() ?? [])].find(each => each.names.includes(entry.local)) : undefined
    return unit === undefined ? undefined : { path: target.path, unit }
  }
  const moveUnit = (path: string, unit: Pick<Unit, 'key' | 'names' | 'handsTo'>): void =>
    once(node(path, unit.key), () => {
      reached.add(path)
      moveLocal(path, new Set(unit.names))
      if (!unit.key.startsWith('#')) return
      const receiver = unit.handsTo === undefined ? undefined : declared(path, unit.handsTo)
      if (receiver === undefined) observed.add(path)
      else moveUnit(receiver.path, receiver.unit)
    })
  const moveExport = (path: string, name: string) =>
    once(node(path, `export ${name}`), () => {
      for (const taker of input.takers.get(path) ?? []) {
        if (taker.name !== name && taker.name !== '*') continue
        if (taker.local !== undefined) moveLocal(taker.path, new Set([taker.local]))
        else if (name !== 'default' || taker.exported !== undefined) moveExport(taker.path, taker.exported ?? name)
      }
    })
  return {
    moveExport,
    moveUnit,
    done: () => {
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) next()
      return { reached, uncut, observed }
    },
  }
}

/**
 * `unrelated`: the candidates no moved name reaches, unless they stay for another reason. `far`: those that stay and yet import no changed module by a written
 * path, however long: they loaded one through a computed `import()`, as every test that boots the built-in plugins does. A
 * file with an import nothing here resolves is not `far`: that import may be the path. `close`: those at most two written
 * imports from a changed module that a moved name reaches, whatever else selected them, and those that call an operation
 * the change joins or leaves.
 */
const split = (input: RelatedInput) => {
  const { takers, loads, lost } = takersOf(input)
  const names = follow({ after: input.after, resolve: input.resolve, takers })
  // Whoever loaded one of these stays: what moved in them has no name to follow.
  const unnamed = new Set(lost)
  const loadMoved: Array<string> = []
  for (const path of new Set([...input.candidates.values()].flatMap(candidate => candidate.imports))) {
    const after = isCode(path) ? input.after(path) : undefined
    const moved = after === undefined ? undefined : ModuleCut.moved(input.before(path), after)
    if (moved === undefined || after === undefined) {
      unnamed.add(path)
      continue
    }
    if (moved.effects) unnamed.add(path)
    if (moved.load) loadMoved.push(path)
    for (const name of moved.names) names.moveExport(path, name)
    for (const unit of after.units.values())
      if (unit.names.some(name => moved.names.has(name)) || [...unit.reads].some(name => after.imports.has(name) && moved.names.has(name)))
        names.moveUnit(path, unit)
  }
  const { reached, uncut, observed } = names.done()
  for (const path of uncut) unnamed.add(path)
  // A statement that names nothing, run at load: whoever loads its module may observe it.
  for (const path of observed) if (!input.candidates.has(path)) unnamed.add(path)
  const reachOf = (file: string) => {
    const seen = new Set([file])
    for (const path of seen) for (const next of loads.get(path) ?? []) seen.add(next)
    return seen
  }
  const setups = new Map(input.setup.map(path => [path, reachOf(path)]))
  /**
   * A file loads what the runner's setup names whether it uses it or not. That explains a module only when nothing else
   * can have brought it in: neither the file nor a module it loaded beside the setup has a computed `import()`.
   */
  const setupReach = (loaded: ReadonlySet<string>, reach: ReadonlySet<string>) => {
    const brought = new Set([...setups].flatMap(([path, modules]) => (loaded.has(path) ? [...modules] : [])))
    const own = [...reach, ...[...loaded].filter(path => !brought.has(path))]
    return own.some(path => input.outlines.get(path)?.computed === true) ? new Set<string>() : brought
  }
  // A row older than its file lacks what the file imports since: what its written imports lead to counts as loaded.
  const loadedBy = (file: string, { imports, loaded }: { readonly imports: ReadonlyArray<string>; readonly loaded: ReadonlySet<string> }) =>
    imports.every(path => loaded.has(path)) ? loaded : new Set([...loaded, ...imports, ...reachOf(file)])
  const unreached = new Set<string>()
  for (const [file, candidate] of input.candidates) {
    if (reached.has(file) || uncut.has(file) || lost.has(file) || !input.outlines.has(file)) continue
    const loaded = loadedBy(file, candidate)
    if ([...unnamed].some(path => loaded.has(path))) continue
    const hidden = [...reached].filter(path => loaded.has(path))
    if (hidden.length > 0) {
      const reach = reachOf(file)
      const beyond = hidden.filter(path => !reach.has(path))
      if (beyond.length > 0) {
        const brought = setupReach(loaded, reach)
        if (beyond.some(path => !brought.has(path))) continue
      }
    }
    unreached.add(file)
  }
  const out = new Set([...unreached].filter(file => input.candidates.get(file)?.stays === false))
  // A module whose load-time code moved still has to load once: its cheapest loader stays when none of them did.
  for (const path of loadMoved) {
    const loaders = [...input.candidates].filter(([, candidate]) => candidate.loaded.has(path)).map(([file]) => file)
    if (!loaders.every(file => out.has(file))) continue
    const cheapest = loaders.toSorted((left, right) => input.secondsOf(left) - input.secondsOf(right) || left.localeCompare(right))[0]
    if (cheapest === undefined) continue
    out.delete(cheapest)
    unreached.delete(cheapest)
  }

  const far = [...input.candidates].flatMap(([file, { imports, stays }]) => {
    if (stays || out.has(file) || !input.outlines.has(file)) return []
    const reach = reachOf(file)
    return imports.some(path => reach.has(path)) || [...lost].some(path => reach.has(path)) ? [] : [file]
  })
  // 1: the test file imports a changed module by a written path; 2: it imports a module that does, or runs a changed
  // program; 3: it only calls an
  // operation the change joins or leaves. A widely called one links a hundred files, which must not push out a 1 or a 2.
  const changed = new Set([...input.candidates.values()].flatMap(candidate => candidate.imports))
  const beside = new Set([...loads].flatMap(([path, targets]) => (targets.some(target => changed.has(target)) ? [path] : [])))
  const close = [...input.candidates.keys()].toSorted().flatMap((file): readonly (readonly [string, 1 | 2 | 3])[] => {
    const targets = unreached.has(file) ? [] : (loads.get(file) ?? [])
    if (targets.some(path => changed.has(path))) return [[file, 1]]
    if (targets.some(path => beside.has(path)) || input.candidates.get(file)?.runs === true) return [[file, 2]]
    return input.candidates.get(file)?.joins === true ? [[file, 3]] : []
  })
  return { unrelated: [...out].toSorted(), far: far.toSorted(), close: Object.fromEntries(close) }
}

type Selected = Extract<Selection, { _tag: 'Selected' }>

/** Where `pnpm-workspace.yaml` puts packages: the children of these folders and their `test`, and these alone. A name from anywhere else resolves to nothing, so its importer stays. */
const workspaceFolders = ['apps', 'packages', 'plugins'] as const
const alone = ['docs', 'deploy', 'verification', 'verification/acceptance', 'verification/evals'] as const

const importReason = 'imports '
/** A file that calls an operation the change joins or leaves (`joined-operations.ts`). */
const joinReason = 'joins '
/** A file that runs a changed program, itself or through one that names it (`program-readers.ts`). */
const runReason = 'runs '

/** A module of the checkout named in `vitest.config.ts`, such as `'./tooling/vitest/reset-url.ts'`. */
const namedModule = /'\.\/([^'\s]+\.ts)'/gu

/** How many modules are parsed between two collections. */
const parseBatch = 200

/**
 * The parser keeps about 140 KB outside the heap per module until a collection ran and the event loop turned after it,
 * and a small heap asks for neither: 1,500 modules in one go held 1.1 GB. `gc` exists under `node --expose-gc`, which is
 * how the landing gate starts the selector; without it the answer is the same and the memory stays until the process ends.
 */
const releaseParsed = Effect.suspend(() => {
  globalThis.gc?.()
  return Effect.sleep(0)
})

/**
 * `selection` without the files no moved name reaches, which it lists as `unrelated`; `far` names those that stay and that no
 * written import connects to the change. A bounded selection keeps every file and counts the unrelated ones as `far`. A
 * host without the parser and a checkout without a record come back as they were.
 */
const withoutUnrelated = Effect.fn('test-select unrelated')(function* <R>(input: {
  readonly root: string
  readonly selection: Selected
  /** Per unit test file, the checkout modules it loaded when it was recorded. */
  readonly loaded: ReadonlyMap<string, ReadonlyArray<string>>
  /** A file's text at the base. */
  readonly before: (file: string) => Effect.Effect<Option.Option<string>, never, R>
  readonly secondsOf: (file: string) => number
}) {
  const { selection } = input
  const candidates = new Map(
    selection.files.flatMap(file => {
      const reasons = selection.why?.[file] ?? []
      const loaded = input.loaded.get(file)
      const imports = reasons.flatMap(reason => (reason.startsWith(importReason) ? [reason.slice(importReason.length)] : []))
      const joins = reasons.some(reason => reason.startsWith(joinReason))
      const runs = reasons.some(reason => reason.startsWith(runReason))
      return loaded === undefined || (imports.length === 0 && !joins && !runs)
        ? []
        : [[file, { imports, loaded: new Set(loaded), stays: imports.length < reasons.length, joins, runs }] as const]
    }),
  )
  if (candidates.size === 0) return selection
  const parser = yield* Effect.promise(loadParser)
  if (parser === undefined) return selection
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = (file: string) => Effect.option(fs.readFileString(path.join(input.root, file)))
  const folders = yield* Effect.forEach(workspaceFolders, folder =>
    Effect.map(
      Effect.orElseSucceed(fs.readDirectory(path.join(input.root, folder)), () => []),
      names => names.flatMap(name => [`${folder}/${name}`, `${folder}/${name}/test`]),
    ),
  )
  const workspaces = new Map(
    (yield* Effect.forEach(
      [...folders.flat(), ...alone],
      folder => Effect.map(read(`${folder}/package.json`), text => (Option.isNone(text) ? [] : workspaceOf(folder, text.value))),
      {
        concurrency: 32,
      },
    )).flat(),
  )
  const resolve = resolver(workspaces)
  const outlines = new Map<string, Outline>()
  const texts = new Map<string, string>()
  const asked = new Set<string>()
  // What the candidates loaded, then whatever those import that the record is too old to know, until nothing is new.
  let wave = [...new Set([...candidates].flatMap(([file, { loaded }]) => [file, ...loaded]))].filter(file => isCode(file) && !file.includes('node_modules/'))
  while (wave.length > 0) {
    for (const file of wave) asked.add(file)
    const found = yield* Effect.forEach(wave, file => Effect.map(read(file), text => [file, text] as const), { concurrency: 64 })
    const next = new Set<string>()
    for (const [index, [file, text]] of found.entries()) {
      if (index % parseBatch === parseBatch - 1) yield* releaseParsed
      const outline = Option.isNone(text) ? undefined : ModuleCut.outline(parser, file, text.value)
      if (outline === undefined || Option.isNone(text)) continue
      outlines.set(file, outline)
      texts.set(file, text.value)
      for (const source of outline.sources) {
        const target = resolve(file, source)
        if (target._tag === 'Path' && isCode(target.path) && !asked.has(target.path)) next.add(target.path)
      }
    }
    wave = [...next]
  }
  yield* releaseParsed
  const touched = [...new Set([...candidates.values()].flatMap(candidate => candidate.imports))].filter(isCode)
  const before = new Map(
    yield* Effect.forEach(touched, file => Effect.map(input.before(file), text => [file, Option.getOrUndefined(text)] as const), { concurrency: 8 }),
  )
  const cutOf = (from: ReadonlyMap<string, string | undefined>) => {
    const done = new Map<string, ModuleUnits | undefined>()
    return (file: string) => {
      const text = from.get(file)
      if (text !== undefined && !done.has(file)) done.set(file, ModuleCut.cut(parser, file, text))
      return done.get(file)
    }
  }
  const setup = Option.match(yield* read('vitest.config.ts'), {
    onNone: () => [],
    onSome: text => [...text.matchAll(namedModule)].flatMap(([, name]) => (name === undefined ? [] : [name])),
  })
  const { unrelated: out, far, close } = split({ candidates, outlines, before: cutOf(before), after: cutOf(texts), resolve, setup, secondsOf: input.secondsOf })
  const ranked = {
    ...selection,
    ...(Array.isReadonlyArrayEmpty(far) ? {} : { far }),
    ...(Object.keys(close).length === 0 ? {} : { close }),
  }
  if (Array.isReadonlyArrayEmpty(out)) return ranked
  // A bounded selection is a sample of the whole project: nothing leaves it, what no name reaches only runs last.
  if (selection.bounded !== undefined) return { ...ranked, far: [...far, ...out].toSorted() }
  const left = new Set(out)

  return {
    ...ranked,
    files: selection.files.filter(file => !left.has(file)),
    recorded: selection.recorded - out.length,
    unrelated: { files: out, seconds: Math.round(out.reduce((sum, file) => sum + input.secondsOf(file), 0)) },
  }
})

/** The name-level filter of a selection (`test:select --related`): its pure core, and the one that reads a checkout. */
export class Related {
  static readonly resolver = resolver
  static readonly workspaceOf = workspaceOf
  static readonly joins = joinReason
  static readonly runs = runReason
  static readonly withoutUnrelated = withoutUnrelated
}
