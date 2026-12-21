import { Schema } from 'effect'

/**
 * The answers of code-intel's `code.*` navigation as this page reads them. The viewer calls them by id (it takes no
 * dependency on the code-intel plugin, which may be disabled), so it decodes the fields it draws with its own Schemas:
 * a field it does not read is ignored, and an answer of another shape reads as a failure, never as a wrong card.
 */

const Positive = Schema.Int.check(Schema.isGreaterThan(0))

/** Why an answer is empty and the one next step, on every navigation answer. */
const Explained = {
  note: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
  /** The answer may point at other dependency versions than the commit's: the card marks it partial, not precise. */
  partial: Schema.optionalKey(Schema.Boolean),
}

export const DefinitionAnswer = Schema.Struct({
  ...Explained,
  locations: Schema.Array(Schema.Struct({ path: Schema.String, external: Schema.Boolean, line: Positive, col: Positive })),
})

export const ReferencesAnswer = Schema.Struct({
  ...Explained,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      external: Schema.Boolean,
      references: Schema.Array(Schema.Struct({ line: Positive, col: Positive, endCol: Schema.optionalKey(Positive), preview: Schema.String })),
    }),
  ),
  total: Schema.Int,
  truncated: Schema.Boolean,
})

export const HoverAnswer = Schema.Struct({ ...Explained, markdown: Schema.NullOr(Schema.String) })

interface OutlineNode {
  readonly name: string
  readonly kind: string
  readonly detail?: string | null
  readonly line: number
  readonly col: number
  readonly children: ReadonlyArray<OutlineNode>
}

const OutlineNode: Schema.Codec<OutlineNode> = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  detail: Schema.optionalKey(Schema.NullOr(Schema.String)),
  line: Positive,
  col: Positive,
  children: Schema.Array(Schema.suspend((): Schema.Codec<OutlineNode> => OutlineNode)),
})

export const OutlineAnswer = Schema.Struct({ ...Explained, symbols: Schema.Array(OutlineNode) })

/** One row of a list the sheet draws: a definition, a reference or an outline symbol. */
export const SheetRow = Schema.Struct({
  path: Schema.String,
  line: Schema.Int,
  col: Schema.Int,
  /** What the row reads: a reference's line, a symbol's name. */
  text: Schema.String,
  /** Nesting, for an outline; 0 otherwise. */
  depth: Schema.Int,
  /** Outside the repository (a library's declaration file): listed, not opened. */
  external: Schema.Boolean,
  /** An outline symbol's kind (`function`, `class`…), or `definition` for the reference that declares the symbol; '' otherwise. */
  kind: Schema.String,
  /** Where the match sits in `text`, 0-based and end-exclusive; both 0 when unknown. */
  matchFrom: Schema.Int,
  matchTo: Schema.Int,
})
export type SheetRow = typeof SheetRow.Type

/** The kinds that hold code, whose children are locals an outline leaves out (VS Code's "Outline: show locals" off). */
const bodies = new Set(['function', 'method', 'constructor'])

/** `const total = (…) => …` or `= function`: a variable that is a function, as the outline shows it. */
const arrowFunction = /=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>)/u

/**
 * The outline flattened in file order, each symbol with its depth. A `const` holding an arrow function reads as a
 * function, and the symbols inside a function body (its locals) are left out. `lineText` is the file's line, 1-based.
 */
export const flattenOutline = (
  path: string,
  symbols: ReadonlyArray<OutlineNode>,
  lineText: (line: number) => string = () => '',
  depth = 0,
): ReadonlyArray<SheetRow> =>
  symbols.flatMap(symbol => {
    const variable = symbol.kind === 'variable' || symbol.kind === 'constant'
    const kind = variable && (arrowFunction.test(lineText(symbol.line)) || arrowFunction.test(symbol.detail ?? '')) ? 'function' : symbol.kind
    const row: SheetRow = { path, line: symbol.line, col: symbol.col, text: symbol.name, depth, external: false, kind, matchFrom: 0, matchTo: 0 }
    return bodies.has(kind) ? [row] : [row, ...flattenOutline(path, symbol.children, lineText, depth + 1)]
  })

/** The longest a reference's snippet reads before it is cut around its match. */
const snippetMax = 80

/** A reference row's text and the match inside it, as offsets into that text. */
export interface ReferenceSnippet {
  readonly text: string
  readonly from: number
  readonly to: number
}

/**
 * A reference's line as its row shows it: the match found near its column (the preview is the line trimmed, so the
 * column is searched for, not trusted), cut around the match when the line is long.
 */
export const referenceSnippet = (preview: string, word: string, col: number): ReferenceSnippet => {
  const hits: Array<number> = []
  if (word !== '') for (let at = preview.indexOf(word); at !== -1; at = preview.indexOf(word, at + 1)) hits.push(at)
  const lead = preview.length - preview.trimStart().length
  const near = hits.reduce<number | undefined>(
    (best, at) => (best === undefined || Math.abs(at - (col - 1 - lead)) < Math.abs(best - (col - 1 - lead)) ? at : best),
    undefined,
  )
  if (near === undefined) return { text: preview.length > snippetMax ? `${preview.slice(0, snippetMax - 1)}…` : preview, from: 0, to: 0 }
  const end = near + word.length
  if (preview.length <= snippetMax) return { text: preview, from: near, to: end }
  const start = Math.max(0, Math.min(near - 24, preview.length - snippetMax))
  const head = start > 0 ? '…' : ''
  const stop = start + snippetMax
  const tail = stop < preview.length ? '…' : ''
  return { text: `${head}${preview.slice(start, stop)}${tail}`, from: near - start + head.length, to: end - start + head.length }
}
