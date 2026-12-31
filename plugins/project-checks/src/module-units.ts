import type { BindingPattern, Directive, Expression, Statement } from 'oxc-parser'

/**
 * A module as the statements that make it up, for `related.ts`: what each top-level statement declares and reads, and
 * which of them differ between two versions of the module. A `const list = defineOperation(…)` is a name of its own, because
 * the question is who reads it.
 */

type Parser = typeof import('oxc-parser')

/** An imported or re-exported name: `*` is the whole module. */
interface Imported {
  readonly source: string
  readonly name: string
}

/**
 * One top-level statement. `text` is its code without comments, types and layout. `kind` says what loading it does:
 * `inert` runs nothing, `value` runs code to compute the names it declares, `effect` runs code and declares none.
 * `reads` holds every identifier in it, functions included, and `import:<source>` for a dynamic import.
 */
export interface Unit {
  readonly key: string
  readonly names: ReadonlyArray<string>
  readonly kind: 'inert' | 'value' | 'effect'
  readonly text: string
  readonly reads: ReadonlySet<string>
  /** `seam.open = () => …` runs nothing but hands a function to `seam`: whoever reads that name may call it. */
  readonly handsTo?: string
}

export interface ModuleUnits {
  readonly units: ReadonlyMap<string, Unit>
  readonly imports: ReadonlyMap<string, Imported>
  readonly exports: ReadonlyMap<string, { readonly local: string } | Imported>
  /** The sources of `export * from`. */
  readonly stars: ReadonlyArray<string>
  /** Every source it loads at run time, static and literal dynamic. */
  readonly sources: ReadonlyArray<string>
}

/** What moved between two versions of a module. */
interface Moved {
  /** Declared, imported or exported names whose meaning may differ. */
  readonly names: ReadonlySet<string>
  /** A statement that runs at load and names nothing moved: whoever loads the module may observe it. */
  readonly effects: boolean
  /** Code that runs at load moved: one loader is enough to see the module fail to load. */
  readonly load: boolean
}

/**
 * One name a module takes from another: `name` as `source` exports it (`*` for all of them), and where it goes: a name
 * of its own (`local`), a name it exports (`exported`), or every name of `export *` under itself (neither).
 */
export interface Taken extends Imported {
  readonly local?: string
  readonly exported?: string
}

/** What a module takes from others, read from the parser's own import records: no syntax tree, about 0.1 ms a module. */
export interface Outline {
  readonly taken: ReadonlyArray<Taken>
  /** Every source it loads at run time, static and literal dynamic. */
  readonly sources: ReadonlySet<string>
  /** It has an `import()` whose source is computed, so what it loads is not all in `sources`. */
  readonly computed: boolean
}

const typeOnly = (statement: Statement | Directive): boolean => {
  switch (statement.type) {
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'TSDeclareFunction':
      return true
    case 'ImportDeclaration':
      return statement.importKind === 'type'
    case 'ExportAllDeclaration':
      return statement.exportKind === 'type'
    case 'ExportNamedDeclaration':
      return statement.exportKind === 'type' || (statement.declaration !== null && typeOnly(statement.declaration))
    case 'TSModuleDeclaration':
      return statement.declare
    default:
      return false
  }
}

/** A value whose evaluation runs no code: a literal, a function, a name, or an array or object of those. */
const inert = (expression: Expression | null): boolean => {
  if (expression === null) return true
  switch (expression.type) {
    case 'Literal':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'Identifier':
      return true
    case 'TemplateLiteral':
      return expression.expressions.length === 0
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return inert(expression.expression)
    case 'ArrayExpression':
      return expression.elements.every(element => element === null || (element.type !== 'SpreadElement' && inert(element)))
    case 'ObjectExpression':
      return expression.properties.every(property => property.type === 'Property' && !property.computed && inert(property.value))
    default:
      return false
  }
}

/** The object a statement hands a function to, `seam` in `seam.open = () => …`. */
const receiverOf = (statement: Statement | Directive): string | undefined => {
  if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') return undefined
  const { operator, left, right } = statement.expression
  if (operator !== '=' || left.type !== 'MemberExpression' || left.computed || left.object.type !== 'Identifier') return undefined
  return right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression' ? left.object.name : undefined
}

const declaredBy = (pattern: BindingPattern): ReadonlyArray<string> => {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name]
    case 'AssignmentPattern':
      return declaredBy(pattern.left)
    case 'ArrayPattern':
      return pattern.elements.flatMap(element => (element === null ? [] : declaredBy(element.type === 'RestElement' ? element.argument : element)))
    case 'ObjectPattern':
      return pattern.properties.flatMap(property => declaredBy(property.type === 'RestElement' ? property.argument : property.value))
  }
}

const nameOf = (node: { readonly type: string; readonly name?: string; readonly value?: unknown }) => node.name ?? String(node.value)

/** The names a statement declares and what loading it does. */
const declares = (statement: Statement | Directive): Pick<Unit, 'names' | 'kind'> => {
  switch (statement.type) {
    case 'ExportNamedDeclaration':
      return statement.declaration === null ? { names: [], kind: 'effect' } : declares(statement.declaration)
    case 'ExportDefaultDeclaration':
      // `export default function run` is read as `run` inside its own module.
      return {
        names: [
          'default',
          ...((statement.declaration.type === 'FunctionDeclaration' || statement.declaration.type === 'ClassDeclaration') && statement.declaration.id !== null
            ? [statement.declaration.id.name]
            : []),
        ],
        kind: 'value',
      }
    case 'FunctionDeclaration':
      return { names: statement.id === null ? [] : [statement.id.name], kind: 'inert' }
    case 'TSEnumDeclaration':
      return { names: [statement.id.name], kind: 'value' }
    case 'ClassDeclaration':
      return {
        names: statement.id === null ? [] : [statement.id.name],
        kind:
          statement.superClass === null && statement.decorators.length === 0 && statement.body.body.every(member => member.type === 'MethodDefinition')
            ? 'inert'
            : 'value',
      }
    case 'VariableDeclaration':
      return {
        names: statement.declarations.flatMap(declarator => declaredBy(declarator.id)),
        kind: statement.declarations.every(declarator => declarator.id.type === 'Identifier' && inert(declarator.init)) ? 'inert' : 'value',
      }
    default:
      return { names: [], kind: 'effect' }
  }
}

const language = (path: string) => (path.endsWith('x') ? 'tsx' : path.endsWith('.js') || path.endsWith('.mjs') ? 'js' : 'ts')
const layout = (code: string) =>
  code
    .replace(/\s+/gu, ' ')
    .replace(/ ?([(){}[\],;:=<>?]) ?/gu, '$1')
    .replace(/,([)\]}])/gu, '$1')

const literal = /^(['"`])([^'"`$\\]*)\1$/u

/** What a module takes from others, or `undefined` when it does not parse. */
const outline = (parser: Parser, path: string, text: string): Outline | undefined => {
  const parsed = parser.parseSync(path, text, { lang: language(path) })
  if (parsed.errors.length > 0) return undefined
  const { staticImports, staticExports, dynamicImports } = parsed.module
  const taken: Array<Taken> = []
  const sources = new Set<string>()
  for (const { moduleRequest, entries } of staticImports) {
    const source = moduleRequest.value
    const values = entries.filter(entry => !entry.isType)
    if (entries.length === 0 || values.length > 0) sources.add(source)
    for (const { importName, localName } of values)
      taken.push({ source, name: importName.name ?? (String(importName.kind) === 'Default' ? 'default' : '*'), local: localName.value })
  }
  for (const { moduleRequest, importName, exportName, isType } of staticExports.flatMap(({ entries }) => entries)) {
    if (moduleRequest === null || isType) continue
    const source = moduleRequest.value
    sources.add(source)
    const exported = exportName.name ?? (String(exportName.kind) === 'Default' ? 'default' : undefined)
    taken.push({ source, name: importName.name ?? (String(importName.kind) === 'Default' ? 'default' : '*'), ...(exported === undefined ? {} : { exported }) })
  }
  let computed = false
  for (const { moduleRequest } of dynamicImports) {
    const source = literal.exec(text.slice(moduleRequest.start, moduleRequest.end))?.[2]
    if (source === undefined) {
      computed = true
      continue
    }
    sources.add(source)
    taken.push({ source, name: '*', local: `import:${source}` })
  }
  return { taken, sources, computed }
}

/** A module's statements, or `undefined` when it does not parse. */
const cut = (parser: Parser, path: string, text: string): ModuleUnits | undefined => {
  const parsed = parser.parseSync(path, text, { lang: language(path), preserveParens: false })
  if (parsed.errors.length > 0) return undefined
  const dropped: Array<readonly [number, number]> = parsed.comments.map(comment => [comment.start, comment.end])
  // Strings, templates, regular expressions and JSX text: their blanks are code, so they are kept as written.
  const verbatim: Array<readonly [number, number]> = []
  const keys = new Set<object>()
  const reads: Array<readonly [number, string]> = []
  const dynamic: Array<string> = []
  const type = (node: { readonly start: number; readonly end: number }) => void dropped.push([node.start, node.end])
  const keep = (node: { readonly start: number; readonly end: number }) => void verbatim.push([node.start, node.end])
  const read = (node: { readonly start: number; readonly name: string }) => {
    if (!keys.has(node)) reads.push([node.start, node.name])
  }
  const key = (node: { readonly computed: boolean; readonly key: object }) => {
    if (!node.computed) keys.add(node.key)
  }
  new parser.Visitor({
    Literal: keep,
    TemplateElement: keep,
    JSXText: keep,
    TSTypeAnnotation: type,
    TSTypeParameterDeclaration: type,
    TSTypeParameterInstantiation: type,
    MemberExpression: node => {
      if (!node.computed) keys.add(node.property)
    },
    Property: node => {
      if (!node.shorthand) key(node)
    },
    MethodDefinition: key,
    PropertyDefinition: key,
    Identifier: read,
    JSXIdentifier: read,
    ImportExpression: node => {
      const source = node.source
      const named =
        source.type === 'Literal' && typeof source.value === 'string'
          ? source.value
          : source.type === 'TemplateLiteral' && source.expressions.length === 0
            ? (source.quasis[0]?.value.cooked ?? undefined)
            : undefined
      if (named === undefined) return
      dynamic.push(named)
      reads.push([node.start, `import:${named}`])
    },
  }).visit(parsed.program)
  const spans = [...dropped.map(([start, end]) => ({ start, end, keep: false })), ...verbatim.map(([start, end]) => ({ start, end, keep: true }))].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  )
  const textOf = (start: number, end: number) => {
    let out = ''
    let at = start
    for (const span of spans) {
      if (span.start < at || span.end > end) continue
      out += layout(text.slice(at, span.start)) + (span.keep ? `\u0001${text.slice(span.start, span.end)}\u0001` : '')
      at = span.end
    }
    return out + layout(text.slice(at, end))
  }
  const units = new Map<string, Unit>()
  let unnamed = 0
  const imports = new Map<string, Imported>()
  const exports = new Map<string, { readonly local: string } | Imported>()
  const stars: Array<string> = []
  const sources: Array<string> = []
  for (const statement of parsed.program.body) {
    if (typeOnly(statement)) continue
    if (statement.type === 'ImportDeclaration') {
      const source = statement.source.value
      const values = statement.specifiers.filter(specifier => specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type')
      if (statement.specifiers.length > 0 && values.length === 0) continue
      sources.push(source)
      for (const specifier of values)
        imports.set(specifier.local.name, {
          source,
          name: specifier.type === 'ImportSpecifier' ? nameOf(specifier.imported) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*',
        })
      continue
    }
    if (statement.type === 'ExportAllDeclaration') {
      sources.push(statement.source.value)
      if (statement.exported === null) stars.push(statement.source.value)
      else exports.set(nameOf(statement.exported), { source: statement.source.value, name: '*' })
      continue
    }
    if (statement.type === 'ExportNamedDeclaration' && statement.declaration === null) {
      const values = statement.specifiers.filter(specifier => specifier.exportKind !== 'type')
      if (statement.source !== null && values.length > 0) sources.push(statement.source.value)
      for (const specifier of values) {
        const local = nameOf(specifier.local)
        exports.set(nameOf(specifier.exported), statement.source === null ? { local } : { source: statement.source.value, name: local })
      }
      continue
    }
    const { names, kind } = declares(statement)
    const handsTo = receiverOf(statement)
    if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration')
      for (const name of statement.type === 'ExportDefaultDeclaration' ? ['default'] : names) exports.set(name, { local: name })
    // A statement that names nothing is told apart by its place, so one more before it moves the rest: they run in order.
    const unitKey = names.length > 0 && !units.has(names.join(',')) ? names.join(',') : `#${String(unnamed++)}`
    units.set(unitKey, {
      key: unitKey,
      names,
      kind,
      text: textOf(statement.start, statement.end),
      reads: new Set(reads.flatMap(([at, name]) => (at >= statement.start && at < statement.end && !names.includes(name) ? [name] : []))),
      ...(handsTo === undefined ? {} : { handsTo }),
    })
  }
  return { units, imports, exports, stars, sources: [...new Set([...sources, ...dynamic])] }
}

const differs = <A>(left: A, right: A) => JSON.stringify(left) !== JSON.stringify(right)

/** What moved between two versions of a module; `undefined` when a side is missing or unreadable, so everything may have. */
const moved = (before: ModuleUnits | undefined, after: ModuleUnits | undefined): Moved | undefined => {
  if (before === undefined || after === undefined || differs(before.stars, after.stars)) return undefined
  const names = new Set<string>()
  let effects = false
  let load = differs(before.sources, after.sources)
  for (const key of new Set([...before.units.keys(), ...after.units.keys()])) {
    const [old, now] = [before.units.get(key), after.units.get(key)]
    if (old !== undefined && now !== undefined && old.text === now.text) continue
    for (const unit of [old, now]) {
      if (unit === undefined) continue
      for (const name of unit.names) names.add(name)
      if (unit.kind !== 'inert') load = true
      if (unit.kind === 'effect') effects = true
    }
  }
  // Statements run in order: the same ones in another order may read what does not exist yet.
  const shared = (left: ModuleUnits, right: ModuleUnits) =>
    [...left.units.values()].filter(unit => unit.kind !== 'inert' && right.units.has(unit.key)).map(unit => unit.key)
  if (differs(shared(before, after), shared(after, before)))
    return { names: new Set([...before.units.keys(), ...after.units.keys()]), effects: true, load: true }
  for (const name of new Set([...before.imports.keys(), ...after.imports.keys()]))
    if (differs(before.imports.get(name), after.imports.get(name))) names.add(name)
  for (const name of new Set([...before.exports.keys(), ...after.exports.keys()]))
    if (differs(before.exports.get(name), after.exports.get(name))) names.add(name)
  return { names, effects, load }
}

export class ModuleCut {
  static readonly outline = outline
  static readonly cut = cut
  static readonly moved = moved
}
