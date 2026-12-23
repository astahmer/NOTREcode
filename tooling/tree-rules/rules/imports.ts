import { Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

/** Every directory the workspace keeps sources in. */
const sourceRoots = /^(?:apps|packages|plugins|tooling|deploy|poc|docs|verification)\//u
const module = /\.tsx?$/u

/** One module specifier a file writes: a static import, a re-export, a literal `import()` or a type's `import('x')`. */
interface ImportFact {
  readonly specifier: string
  /** The line its string sits on, which differs from the statement's in a clause that spans lines. */
  readonly line: number
  /** The line its statement starts on. */
  readonly statement: number
  /** The clause binds nothing at runtime. */
  readonly typeOnly: boolean
  readonly dynamic: boolean
}

/** A clause that names nothing leaves no entry in the module record, so its own text says what it is. */
const emptyTypeClause = /^import\s+type\s*\{/u
/** A string that needs no decoding, a template without a placeholder included. */
const stringLiteral = /^(['"`])((?:(?!\1|\$\{)[^\\\n])*)\1$/u
/** `export {}` with nothing in its braces, comments aside: with a `from`, the record does not list it. */
const namesNothing =
  /\bexport(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*(?:type(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*)?\{(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*\}/u
/** A string or template that holds an escape, whose value the raw text does not give. */
const escaped = /^['"`][^]*\\/u
/** `import(`: a lazy import, a type position, or text that only looks like one. */
const importCall = /\bimport\s*\(/gu

/**
 * Read from the parser's module record: building the syntax tree of every file costs several times the parse itself, and
 * this rule reads every module of the repository. The record leaves out `export {} from 'x'` and a type's `import('x')`,
 * and gives the raw text of a lazy import's string, so a file that may hold one of the three reads them from its tree.
 */
const importsIn = (file: TreeFile): ReadonlyArray<ImportFact> => {
  // A file without either keyword cannot import anything.
  if (!file.text.includes('import') && !file.text.includes('export')) return []
  const lineOf = lineReader(file.text)
  const found: Array<ImportFact & { readonly start: number }> = []
  const record = (options: {
    readonly start: number
    readonly source: { readonly value: string; readonly start: number }
    readonly typeOnly: boolean
    readonly dynamic: boolean
  }) =>
    found.push({
      start: options.start,
      specifier: options.source.value,
      line: lineOf(options.source.start),
      statement: lineOf(options.start),
      typeOnly: options.typeOnly,
      dynamic: options.dynamic,
    })
  // An all-`type` clause binds nothing at runtime; a default or namespace entry is a type only under `import type`.
  const typeOnly = (statement: { readonly start: number; readonly end: number }, entries: ReadonlyArray<{ readonly isType: boolean }>) =>
    entries.length === 0 ? emptyTypeClause.test(file.text.slice(statement.start, statement.end)) : entries.every(entry => entry.isType)
  const { staticImports, staticExports, dynamicImports } = parseOnce(file.path, file.text).module
  for (const statement of staticImports)
    record({ start: statement.start, source: statement.moduleRequest, typeOnly: typeOnly(statement, statement.entries), dynamic: false })
  for (const statement of staticExports) {
    // `import { a } from 'x'` and a later `export { a }` is listed as a re-export too, at the import's own position.
    if (!file.text.startsWith('export', statement.start)) continue
    const [source] = statement.entries.flatMap(entry => (entry.moduleRequest === null ? [] : [entry.moduleRequest]))
    if (source !== undefined) record({ start: statement.start, source, typeOnly: typeOnly(statement, statement.entries), dynamic: false })
  }
  // The record lists every lazy import, so one `import(` more than it holds may be a type position.
  let needsTree = namesNothing.test(file.text) || (file.text.match(importCall)?.length ?? 0) > dynamicImports.length
  for (const call of dynamicImports) {
    const raw = file.text.slice(call.moduleRequest.start, call.moduleRequest.end)
    const literal = stringLiteral.exec(raw)
    needsTree ||= escaped.test(raw)
    if (literal?.[2] !== undefined)
      record({ start: call.start, source: { value: literal[2], start: call.moduleRequest.start }, typeOnly: false, dynamic: true })
  }
  if (needsTree)
    new Visitor({
      ExportNamedDeclaration: node => {
        if (node.source !== null && node.specifiers.length === 0)
          record({ start: node.start, source: node.source, typeOnly: node.exportKind === 'type', dynamic: false })
      },
      ImportExpression: ({ source, start }) => {
        if (stringLiteral.test(file.text.slice(source.start, source.end))) return
        const template = source.type === 'TemplateLiteral' && source.expressions.length === 0 ? source.quasis[0]?.value.cooked : undefined
        const value = source.type === 'Literal' ? source.value : template
        if (typeof value === 'string') record({ start, source: { value, start: source.start }, typeOnly: false, dynamic: true })
      },
      TSImportType: ({ source, start }) => {
        record({ start, source, typeOnly: true, dynamic: false })
      },
    }).visit(parseOnce(file.path, file.text).program)
  return found.toSorted((left, right) => left.start - right.start).map(({ start: _start, ...fact }) => fact)
}

/** What the import guards judge: plugin boundaries, plugin contracts, cross-root paths and an app's plugin imports. */
export const imports = treeRule({
  id: 'imports',
  reads: path => sourceRoots.test(path) && module.test(path),
  scan: file => {
    const found = importsIn(file)
    return found.length === 0 ? undefined : found
  },
})

/**
 * The modules one file loads at runtime: value imports, value re-exports and literal lazy imports. `import type` and
 * `export type` load nothing; `import { type X }` does, because `verbatimModuleSyntax` keeps the statement.
 */
const edgesIn = (file: TreeFile, options: { readonly lazy: boolean } = { lazy: true }): ReadonlyArray<string> => {
  if (!/\b(?:import|export)\b/u.test(file.text)) return []
  const parsed = parseOnce(file.path, file.text)
  const typeOnly = (start: number, keyword: 'import' | 'export') => new RegExp(`^${keyword}\\s+type\\s`, 'u').test(file.text.slice(start, start + 16))
  const statics = parsed.module.staticImports.filter(entry => !typeOnly(entry.start, 'import')).map(entry => entry.moduleRequest.value)
  const reexports = parsed.module.staticExports
    .filter(entry => !typeOnly(entry.start, 'export'))
    .flatMap(entry => entry.entries.flatMap(exported => (exported.moduleRequest === null ? [] : [exported.moduleRequest.value])))
  const lazy = options.lazy
    ? parsed.module.dynamicImports.flatMap(entry => {
        const literal = /^\s*['"`]([^'"`$]+)['"`]\s*$/u.exec(file.text.slice(entry.moduleRequest.start, entry.moduleRequest.end))
        return literal?.[1] === undefined ? [] : [literal[1]]
      })
    : []

  return [...new Set([...statics, ...reexports, ...lazy])]
}

/** The import graph's edges, before they are resolved: what fan-in counts. */
export const edges = treeRule({
  id: 'edges',
  reads: path => sourceRoots.test(path) && module.test(path) && !path.endsWith('.d.ts'),
  scan: file => {
    const found = edgesIn(file)
    return found.length === 0 ? undefined : found
  },
})

export class ImportScan {
  static readonly of = importsIn
  static readonly edges = edgesIn
}
