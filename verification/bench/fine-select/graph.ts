/**
 * The checkout at one revision as a graph of top-level units, read from git blobs and cached by blob, and what a set of
 * moved units reaches: symbol by symbol, through re-exports, never through a whole file.
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench: synchronous git calls keep the replay loop flat
import { execFileSync } from 'node:child_process'
import { cut, type Module, type Moved } from './units.ts'

const root = process.cwd()
const git = (args: ReadonlyArray<string>, input?: string) => execFileSync('git', [...args], { cwd: root, maxBuffer: 1 << 30, ...(input === undefined ? {} : { input }), stdio: ['pipe', 'pipe', 'ignore'] })
const cache = new Map<string, Module | undefined>()
const texts = new Map<string, string>()
export const isCode = (path: string) => /\.(ts|tsx|mts|js|mjs)$/u.test(path) && !path.endsWith('.d.ts')

export interface Tree {
  readonly blobs: ReadonlyMap<string, string>
  readonly module: (path: string) => Module | undefined
  readonly text: (path: string) => string
  readonly parsed: number
}
/** Drops what no given tree holds, so a long replay keeps the texts and cuts of one pair and not of every pair before it. */
export const forget = (...trees: ReadonlyArray<Tree>) => {
  const live = new Set(trees.flatMap(each => [...each.blobs.values()]))
  for (const map of [cache, texts]) for (const blob of [...map.keys()]) if (!live.has(blob)) map.delete(blob)
}
/** `cuts: false` reads the texts alone: the cuts of a whole checkout hold most of a gigabyte. */
export const tree = (sha: string, cuts = true): Tree => {
  const blobs = new Map<string, string>()
  for (const line of git(['ls-tree', '-r', sha]).toString('utf8').split('\n')) {
    const [meta = '', path = ''] = line.split('\t')
    if (isCode(path) || path.endsWith('package.json')) blobs.set(path, meta.split(' ')[2] ?? '')
  }
  const wanted = [...new Set(blobs.values())].filter(blob => !texts.has(blob))
  const out = wanted.length === 0 ? Buffer.alloc(0) : git(['cat-file', '--batch'], wanted.join('\n'))
  let at = 0
  for (const blob of wanted) {
    const end = out.indexOf(10, at)
    const size = Number(out.subarray(at, end).toString('utf8').split(' ')[2])
    texts.set(blob, out.subarray(end + 1, end + 1 + size).toString('utf8'))
    at = end + 1 + size + 1
  }
  let parsed = 0
  for (const [path, blob] of blobs) {
    if (!cuts || !isCode(path) || cache.has(blob)) continue
    cache.set(blob, cut(path, texts.get(blob) ?? ''))
    parsed++
  }
  return { blobs, module: path => cache.get(blobs.get(path) ?? ''), text: path => texts.get(blobs.get(path) ?? '') ?? '', parsed }
}

const join = (from: string, source: string) => {
  const parts = from.split('/').slice(0, -1)
  for (const part of source.split('/')) if (part === '..') parts.pop(); else if (part !== '.') parts.push(part)
  return parts.join('/')
}
export interface Graph {
  /** `path\0unit` → the units that read it. */
  readonly readers: ReadonlyMap<string, ReadonlySet<string>>
  /** module → modules it imports, static and literal dynamic imports. */
  readonly loads: ReadonlyMap<string, ReadonlySet<string>>
  readonly resolve: (from: string, source: string) => string | undefined
  /** Where `name` exported by `path` is declared. */
  readonly target: (path: string, name: string) => ReadonlyArray<string>
  readonly binding: (path: string, name: string) => ReadonlyArray<string>
}
export const graph = (at: Tree): Graph => {
  const packages = new Map<string, { readonly dir: string; readonly exports: Record<string, unknown> }>()
  for (const path of at.blobs.keys()) {
    if (!/^(apps|packages|plugins|packs|tooling|verification)\/([^/]+\/)*package\.json$/u.test(path) || path.includes('/fixtures/')) continue
    try {
      const manifest = JSON.parse(at.text(path))
      if (typeof manifest.name === 'string' && !packages.has(manifest.name)) packages.set(manifest.name, { dir: path.slice(0, -'/package.json'.length), exports: typeof manifest.exports === 'string' ? { '.': manifest.exports } : (manifest.exports ?? {}) })
    } catch {}
  }
  const pick = (value: unknown): string | undefined => (typeof value === 'string' ? value : value !== null && typeof value === 'object' ? Object.values(value).map(pick).find(found => found !== undefined) : undefined)
  const known = new Map<string, string | undefined>()
  const resolve = (from: string, source: string) => {
    const relative = source.startsWith('.')
    const key = relative ? join(from, source.replace(/\?.*$/u, '')) : source
    if (relative) return at.blobs.has(key) ? key : undefined
    if (known.has(key)) return known.get(key)
    const parts = source.split('/')
    const name = source.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '')
    const found = packages.get(name)
    let path: string | undefined
    if (found !== undefined) {
      const sub = source === name ? '.' : `.${source.slice(name.length)}`
      let target = pick(found.exports[sub])
      if (target === undefined)
        for (const [pattern, value] of Object.entries(found.exports)) {
          const [head = '', tail = ''] = pattern.split('*')
          if (pattern.includes('*') && sub.startsWith(head) && sub.endsWith(tail)) target = pick(value)?.replace('*', sub.slice(head.length, sub.length - tail.length))
        }
      if (target !== undefined) path = `${found.dir}/${target.replace(/^\.\//u, '')}`
    }
    known.set(key, path)
    return path
  }
  const targets = new Map<string, ReadonlyArray<string>>()
  const everything = (path: string): ReadonlyArray<string> => {
    const module = at.module(path)
    return module === undefined ? [] : [...module.exports.keys(), ...(module.stars.length > 0 ? ['*'] : [])].flatMap(name => (name === '*' ? module.stars.flatMap(star => { const to = resolve(path, star); return to === undefined ? [] : [...target(to, '*')] }) : target(path, name)))
  }
  function target(path: string, name: string): ReadonlyArray<string> {
    const key = `${path}\0${name}`
    const done = targets.get(key)
    if (done !== undefined) return done
    targets.set(key, [])
    const module = at.module(path)
    let found: ReadonlyArray<string> = []
    // Every hop is a node of its own (`path\0export name`), so an export that moved reaches its readers too.
    if (module !== undefined) {
      const entry = module.exports.get(name)
      if (name === '*') found = [...new Set(everything(path))]
      else if (entry !== undefined && 'local' in entry) found = binding(path, entry.local)
      else if (entry !== undefined) {
        const to = resolve(path, entry.source)
        found = to === undefined ? [`pkg\0${entry.source}`] : target(to, entry.name)
      } else for (const star of module.stars) {
        const to = resolve(path, star)
        if (to !== undefined && found.length === 0) found = target(to, name)
      }
      if (name !== '*') found = [...found, `${path}\0export ${name}`]
    }
    targets.set(key, found)
    return found
  }
  const locals = new Map<string, ReadonlyMap<string, string>>()
  const localsOf = (path: string) => {
    let names = locals.get(path)
    if (names === undefined) {
      const made = new Map<string, string>()
      for (const unit of at.module(path)?.units.values() ?? []) for (const name of unit.names) made.set(name, unit.key)
      locals.set(path, (names = made))
    }
    return names
  }
  const bound = new Map<string, ReadonlyArray<string>>()
  function binding(path: string, name: string): ReadonlyArray<string> {
    const key = `${path}\0${name}`
    const done = bound.get(key)
    if (done !== undefined) return done
    const module = at.module(path)
    const unit = localsOf(path).get(name)
    const from = name.startsWith('import:') ? { source: name.slice(7), name: '*' } : module?.imports.get(name)
    let found: ReadonlyArray<string> = []
    if (unit !== undefined) found = [`${path}\0${unit}`]
    else if (from !== undefined) {
      const to = resolve(path, from.source)
      found = to === undefined ? [`pkg\0${from.source}`] : target(to, from.name)
    }
    bound.set(key, found)
    return found
  }
  const readers = new Map<string, Set<string>>()
  const loads = new Map<string, Set<string>>()
  for (const path of at.blobs.keys()) {
    const module = at.module(path)
    if (module === undefined) continue
    loads.set(path, new Set(module.sources.flatMap(source => resolve(path, source) ?? [])))
    for (const unit of module.units.values()) {
      const self = `${path}\0${unit.key}`
      for (const name of unit.reads) for (const to of binding(path, name)) {
        if (to === self) continue
        let set = readers.get(to)
        if (set === undefined) readers.set(to, (set = new Set()))
        set.add(self)
      }
    }
  }
  return { readers, loads, resolve, target, binding }
}
export const closure = (loads: Graph['loads'], start: string) => {
  const seen = new Set([start])
  for (const path of seen) for (const next of loads.get(path) ?? []) seen.add(next)
  return seen
}
export const spread = (readers: Graph['readers'], seeds: Iterable<string>) => {
  const seen = new Set(seeds)
  for (const node of seen) for (const next of readers.get(node) ?? []) seen.add(next)
  return seen
}
/** The graph nodes one module's diff moves. */
export const seedsOf = (path: string, moved: Moved, module: Module | undefined): ReadonlyArray<string> => {
  if (moved.whole) return [...(module?.units.keys() ?? []), ...[...(module?.exports.keys() ?? [])].map(name => `export ${name}`)].map(unit => `${path}\0${unit}`)
  const units = new Set<string>()
  for (const unit of module?.units.values() ?? []) if (unit.names.some(name => moved.names.has(name))) units.add(unit.key)
  for (const name of moved.names) units.add(`export ${name}`)
  for (const at of moved.functions) units.add(at.slice(0, at.lastIndexOf(':')))
  return [...units].map(unit => `${path}\0${unit}`)
}
