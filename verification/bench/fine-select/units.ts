/**
 * A module cut into top-level units, and the diff of two versions of it as the units that moved.
 *
 * A unit is one top-level statement, comments and types removed: `names` it declares, `reads` (every identifier inside it,
 * functions included), `functions` (each nested function's own text hash, by its place in the statement), `kind`:
 * `inert` runs nothing of ours at load, `value` runs code at load to compute its names, `effect` runs code and names nothing.
 */
import { createHash } from 'node:crypto'
import { parseSync, Visitor, type Statement, type Directive } from 'oxc-parser'

/** One nested function: its own text's hash, its span, and the names its own text (not its nested functions') reads. */
export interface Fun {
  readonly own: string
  readonly start: number
  readonly end: number
  readonly reads: ReadonlySet<string>
}
export interface Unit {
  readonly key: string
  readonly names: ReadonlyArray<string>
  readonly kind: 'inert' | 'value' | 'effect'
  /** The statement without its functions' bodies. */
  readonly head: string
  readonly functions: ReadonlyMap<string, Fun>
  readonly reads: ReadonlySet<string>
  /** The strings it spells, as written. */
  readonly words: ReadonlyArray<string>
  /** Reads outside any function body: what loading the module evaluates. */
  readonly loadReads: ReadonlySet<string>
}
export interface Import {
  readonly source: string
  /** `*` for a namespace. */
  readonly name: string
}
export interface Module {
  readonly units: ReadonlyMap<string, Unit>
  readonly imports: ReadonlyMap<string, Import>
  /** Exported name → local name, or a re-export. */
  readonly exports: ReadonlyMap<string, { readonly local: string } | Import>
  readonly stars: ReadonlyArray<string>
  /** Runtime sources, static and dynamic. */
  readonly sources: ReadonlyArray<string>
  readonly dynamic: ReadonlyArray<string>
  /** A dynamic import whose target is computed. */
  readonly computed: boolean
  /** `import './x.ts'`: loaded for what it does. */
  readonly bare: ReadonlyArray<string>
}
const hash = (text: string) => createHash('sha1').update(text).digest('base64url').slice(0, 14)
const nameOf = (node: { readonly name?: string; readonly value?: unknown }) => node.name ?? String(node.value)

const typeOnly = (statement: Statement | Directive): boolean =>
  statement.type === 'TSInterfaceDeclaration' ||
  statement.type === 'TSTypeAliasDeclaration' ||
  statement.type === 'TSDeclareFunction' ||
  (statement.type === 'ImportDeclaration' && statement.importKind === 'type') ||
  (statement.type === 'TSModuleDeclaration' && statement.declare) ||
  (statement.type === 'ExportNamedDeclaration' &&
    (statement.exportKind === 'type' || (statement.declaration !== null && typeOnly(statement.declaration))))

// oxlint-disable-next-line typescript/no-explicit-any -- a prototype walks the raw tree
type Any = any
const inertValue = (node: Any): boolean => {
  if (node === null) return true
  switch (node.type) {
    case 'Literal':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'Identifier':
      return true
    case 'TemplateLiteral':
      return node.expressions.length === 0
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return inertValue(node.expression)
    case 'ArrayExpression':
      return node.elements.every((element: Any) => element !== null && element.type !== 'SpreadElement' && inertValue(element))
    case 'ObjectExpression':
      return node.properties.every((property: Any) => property.type === 'Property' && !property.computed && inertValue(property.value))
    default:
      return false
  }
}
const pattern = (node: Any, out: Array<string>): Array<string> => {
  if (node === null) return out
  if (node.type === 'Identifier') out.push(node.name)
  else if (node.type === 'ObjectPattern') for (const property of node.properties) pattern(property.value ?? property.argument, out)
  else if (node.type === 'ArrayPattern') for (const element of node.elements) pattern(element, out)
  else if (node.type === 'AssignmentPattern') pattern(node.left, out)
  else if (node.type === 'RestElement') pattern(node.argument, out)
  return out
}

export const cut = (path: string, text: string): Module | undefined => {
  const parsed = parseSync(path, text, { lang: path.endsWith('x') ? 'tsx' : 'ts', preserveParens: false })
  if (parsed.errors.length > 0) return undefined
  const cuts: Array<readonly [number, number]> = parsed.comments.map(comment => [comment.start, comment.end] as const)
  interface Fn { readonly start: number; readonly end: number; readonly children: Array<Fn>; readonly reads: Set<string> }
  const tops: Array<Fn> = []
  const open: Array<Fn> = []
  const reads: Array<{ readonly name: string; readonly at: number; readonly inside: boolean }> = []
  const skip = new Set<object>()
  const enter = (node: Any) => {
    const fn: Fn = { start: node.start, end: node.end, children: [], reads: new Set() }
    if (node.body !== null) (open.at(-1)?.children ?? tops).push(fn)
    open.push(fn)
  }
  const exit = () => void open.pop()
  const type = (node: Any) => void cuts.push([node.start, node.end])
  const dynamic: Array<string> = []
  let computed = false
  // Text whose blanks are code: a string, a template, a regular expression, JSX text.
  const verbatim: Array<readonly [number, number]> = []
  const keep = (node: Any) => void verbatim.push([node.start, node.end])
  new Visitor({
    Literal: keep, TemplateElement: keep, JSXText: keep,
    FunctionDeclaration: enter, 'FunctionDeclaration:exit': exit,
    FunctionExpression: enter, 'FunctionExpression:exit': exit,
    ArrowFunctionExpression: enter, 'ArrowFunctionExpression:exit': exit,
    TSTypeAnnotation: type, TSTypeParameterDeclaration: type, TSTypeParameterInstantiation: type,
    MemberExpression: node => void (node.computed || skip.add(node.property)),
    Property: node => void (node.computed || node.shorthand || skip.add(node.key)),
    MethodDefinition: node => void (node.computed || skip.add(node.key)),
    PropertyDefinition: node => void (node.computed || skip.add(node.key)),
    Identifier: node => {
      if (skip.has(node)) return
      open.at(-1)?.reads.add(node.name)
      reads.push({ name: node.name, at: node.start, inside: open.length > 0 })
    },
    ImportExpression: (node: Any) => {
      const source = node.source.type === 'Literal' ? String(node.source.value) : node.source.type === 'TemplateLiteral' && node.source.expressions.length === 0 ? node.source.quasis[0].value.cooked : undefined
      if (source === undefined) computed = true
      else {
        dynamic.push(source)
        open.at(-1)?.reads.add(`import:${source}`)
        reads.push({ name: `import:${source}`, at: node.start, inside: open.length > 0 })
      }
    },
  }).visit(parsed.program)
  cuts.sort((left, right) => left[0] - right[0] || right[1] - left[1])
  verbatim.sort((left, right) => left[0] - right[0])
  const textOf = (start: number, end: number, holes: ReadonlyArray<Fn>) => {
    const spans = [...cuts.filter(([from, to]) => from >= start && to <= end).map(([from, to]) => [from, to, ''] as const), ...holes.map(hole => [hole.start, hole.end, '\u0000'] as const)]
    spans.sort((left, right) => left[0] - right[0] || right[1] - left[1])
    // Layout is not code: a reformatted statement hashes the same. What `verbatim` holds is kept as written.
    const layout = (code: string) => code.replace(/\s+/gu, ' ').replace(/ ?([(){}[\],;:=<>?]) ?/gu, '$1').replace(/,([)\]}])/gu, '$1')
    const kept = verbatim.filter(([from, to]) => from >= start && to <= end)
    const code = (from: number, to: number) => {
      let part = ''
      let place = from
      for (const [open, close] of kept) {
        if (open < place || close > to) continue
        part += `${layout(text.slice(place, open))}\u0001${text.slice(open, close)}\u0001`
        place = close
      }
      return part + layout(text.slice(place, to))
    }
    let out = ''
    let at = start
    for (const [from, to, mark] of spans) {
      if (from < at) continue
      out += code(at, from) + mark
      at = to
    }
    return out + code(at, end)
  }
  const units = new Map<string, Unit>()
  const imports = new Map<string, Import>()
  const exports = new Map<string, { readonly local: string } | Import>()
  const stars: Array<string> = []
  const sources: Array<string> = []
  const bare: Array<string> = []
  let anonymous = 0
  for (const raw of parsed.program.body as ReadonlyArray<Any>) {
    if (typeOnly(raw)) continue
    if (raw.type === 'ImportDeclaration') {
      const values = raw.specifiers.filter((specifier: Any) => specifier.importKind !== 'type')
      if (raw.specifiers.length > 0 && values.length === 0) continue
      sources.push(raw.source.value)
      if (raw.specifiers.length === 0) bare.push(raw.source.value)
      for (const specifier of values)
        imports.set(specifier.local.name, { source: raw.source.value, name: specifier.type === 'ImportSpecifier' ? nameOf(specifier.imported) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*' })
      continue
    }
    if (raw.type === 'ExportAllDeclaration') {
      if (raw.exportKind === 'type') continue
      sources.push(raw.source.value)
      if (raw.exported === null) stars.push(raw.source.value)
      else exports.set(nameOf(raw.exported), { source: raw.source.value, name: '*' })
      continue
    }
    if (raw.type === 'ExportNamedDeclaration' && raw.declaration === null) {
      const values = raw.specifiers.filter((specifier: Any) => specifier.exportKind !== 'type')
      if (raw.source !== null && values.length > 0) sources.push(raw.source.value)
      for (const specifier of values)
        exports.set(nameOf(specifier.exported), raw.source === null ? { local: nameOf(specifier.local) } : { source: raw.source.value, name: nameOf(specifier.local) })
      continue
    }
    const node: Any = raw.type === 'ExportNamedDeclaration' ? raw.declaration : raw.type === 'ExportDefaultDeclaration' ? raw.declaration : raw
    let names: Array<string> = []
    let kind: Unit['kind'] = 'effect'
    if (raw.type === 'ExportDefaultDeclaration') {
      names = ['default']
      kind = inertValue(node) || node.type === 'FunctionDeclaration' ? 'inert' : 'value'
    } else if (node.type === 'FunctionDeclaration') {
      names = [node.id.name]
      kind = 'inert'
    } else if (node.type === 'ClassDeclaration') {
      names = [node.id.name]
      kind = node.superClass === null && node.decorators.length === 0 && node.body.body.every((member: Any) => member.type === 'MethodDefinition') ? 'inert' : 'value'
    } else if (node.type === 'VariableDeclaration') {
      names = node.declarations.flatMap((declaration: Any) => pattern(declaration.id, []))
      kind = node.declarations.every((declaration: Any) => declaration.id.type === 'Identifier' && inertValue(declaration.init)) ? 'inert' : 'value'
    } else if (node.type === 'TSEnumDeclaration') {
      names = [node.id.name]
      kind = 'inert'
    }
    const key = names.length > 0 ? names.join(',') : `#${String(anonymous++)}`
    if (raw.type !== node.type || raw.type === 'ExportDefaultDeclaration') if (raw !== node) for (const name of names) exports.set(name, { local: name })
    const inside = tops.filter(fn => fn.start >= raw.start && fn.end <= raw.end)
    const functions = new Map<string, Fun>()
    const walk = (fns: ReadonlyArray<Fn>, prefix: string) =>
      fns.forEach((fn, index) => {
        const at = `${prefix}${String(index)}`
        functions.set(at, { own: hash(textOf(fn.start, fn.end, fn.children)), start: fn.start, end: fn.end, reads: fn.reads })
        walk(fn.children, `${at}.`)
      })
    walk(inside, '')
    const own = reads.filter(read => read.at >= raw.start && read.at < raw.end && !names.includes(read.name))
    units.set(key, {
      key, names, kind,
      head: hash(textOf(raw.start, raw.end, inside)),
      functions,
      reads: new Set(own.map(read => read.name)),
      words: verbatim.filter(([from, to]) => from >= raw.start && to <= raw.end && to - from < 400).map(([from, to]) => text.slice(from, to)),
      loadReads: new Set(own.filter(read => !read.inside).map(read => read.name)),
    })
  }
  sources.push(...dynamic)
  return { units, imports, exports, stars, sources: [...new Set(sources)], dynamic, computed, bare }
}

/** What moved between two versions of a module, by unit. */
export interface Moved {
  /** Names whose statement head changed, appeared or went: every reader of the name observes it. */
  readonly names: ReadonlySet<string>
  /** `unit key:function path` whose own text changed in a statement whose head did not. */
  readonly functions: ReadonlySet<string>
  /** Statements that run at load and name nothing: every loader observes them. */
  readonly effects: boolean
  /** Load-time code moved (a value statement, the import list): one loader is enough to see the module fail to load. */
  readonly load: boolean
  readonly whole: boolean
}
const none: ReadonlySet<string> = new Set()
export const wholeMoved: Moved = { names: none, functions: none, effects: true, load: true, whole: true }
export const diff = (before: Module | undefined, after: Module | undefined): Moved => {
  if (before === undefined || after === undefined) return wholeMoved
  const names = new Set<string>()
  const functions = new Set<string>()
  let effects = before.bare.join('\n') !== after.bare.join('\n')
  let load = before.sources.join('\n') !== after.sources.join('\n')
  for (const key of new Set([...before.units.keys(), ...after.units.keys()])) {
    const old = before.units.get(key)
    const now = after.units.get(key)
    const unit = now ?? old
    if (unit === undefined) continue
    const headMoved = old === undefined || now === undefined || old.head !== now.head || old.functions.size !== now.functions.size
    if (headMoved) {
      if (unit.kind === 'effect') effects = true
      for (const name of unit.names) names.add(name)
      if (unit.kind !== 'inert') load = true
      continue
    }
    for (const [at, fn] of now.functions) if (old.functions.get(at)?.own !== fn.own) functions.add(`${key}:${at}`)
  }
  for (const [name, from] of after.imports) {
    const old = before.imports.get(name)
    if (old !== undefined && (old.source !== from.source || old.name !== from.name)) names.add(name)
  }
  for (const name of new Set([...before.exports.keys(), ...after.exports.keys()]))
    if (JSON.stringify(before.exports.get(name)) !== JSON.stringify(after.exports.get(name))) names.add(name)
  if (before.stars.join() !== after.stars.join()) return { ...wholeMoved, names, functions }
  return { names, functions, effects, load, whole: false }
}
