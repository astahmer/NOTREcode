import { parseSync, Visitor } from 'oxc-parser'

/**
 * Whether a line changed what a system test does, or only where it lives and which modules it names. A line's own system
 * files run in its gate before anything else; a move of a package edits one import in dozens of them (2026-12-23, line
 * 3151: 70 own files, 662 s), and those are files the line reaches, not files it wrote.
 *
 * Two texts are the same test when their imports bind the same names (module, order and grouping aside) and the rest is
 * the same, character for character, once the specifiers of `export … from`, `import(…)` and `import('…').T` are left out.
 * Anything else, a parse error included, counts as changed.
 */

interface Span {
  readonly start: number
  readonly end: number
}

/** What a test file is apart from its module specifiers; undefined when it does not parse. */
const shapeOf = (text: string) => {
  const parsed = parseSync('test.ts', text)
  if (parsed.errors.length > 0) return undefined
  const bindings: Array<string> = []
  const specifiers: Array<Span> = []
  const imports: Array<Span> = []
  const nameAt = (span: Span) => text.slice(span.start, span.end)
  new Visitor({
    ImportDeclaration: node => {
      imports.push(node)
      const how = JSON.stringify([node.phase ?? '', ...node.attributes.map(nameAt)])
      if (node.specifiers.length === 0) bindings.push(`${how} side effect`)
      for (const specifier of node.specifiers) {
        const typed = node.importKind === 'type' || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')
        const imported = specifier.type === 'ImportSpecifier' ? nameAt(specifier.imported) : specifier.type
        bindings.push(`${how} ${typed ? 'type ' : ''}${imported} as ${specifier.local.name}`)
      }
    },
    ExportNamedDeclaration: node => {
      if (node.source !== null) specifiers.push(node.source)
    },
    ExportAllDeclaration: node => {
      specifiers.push(node.source)
    },
    ImportExpression: node => {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') specifiers.push(node.source)
    },
    TSImportType: node => {
      specifiers.push(node.source)
    },
  }).visit(parsed.program)
  let body = ''
  let from = 0
  const cuts = [...imports.map(span => ({ span, left: '' })), ...specifiers.map(span => ({ span, left: "''" }))]
  for (const { span, left } of cuts.toSorted((a, b) => a.span.start - b.span.start)) {
    body += text.slice(from, span.start) + left
    from = span.end
    // The line an import stood on goes with it, so one import split in two leaves the same rest.
    if (left === '') while (text[from] === '\n' || text[from] === '\r') from += 1
  }

  return { body: body + text.slice(from), bindings: bindings.toSorted().join('\n') }
}

/** True only when both texts parse and differ in nothing but their module specifiers. */
const onlySpecifiers = (before: string, after: string) => {
  if (before === after) return true
  const [was, is] = [shapeOf(before), shapeOf(after)]

  return was !== undefined && is !== undefined && was.body === is.body && was.bindings === is.bindings
}

export const SystemOwn = { onlySpecifiers }
