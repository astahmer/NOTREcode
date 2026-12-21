/**
 * Function-level carry: which test files a source edit can reach once we know which function bodies each test file
 * executed, not only which modules it loaded (land's "covered function bodies", ataraxy-labs/shipbench `CarrySound`).
 *
 * A module is cut into its **skeleton** (the text outside every function, comments and type-only statements removed) and
 * its **functions**, each named by its path in the nesting tree (`3`, `3.0`, `3.0.2`: the fourth top-level function, its
 * first nested function, …) and hashed by its own text with every nested function cut out. A test file that loaded the
 * module observed its skeleton and the functions V8 saw it call. An edit leaves that observation intact when the skeleton
 * hashes the same and every function it called still sits at the same path with the same own hash: the code that test
 * ran is byte for byte the code it would run now. An edit to a function it never called cannot change what it observed.
 *
 * Why paths stay stable: a top-level function's index only moves when the skeleton moves, and a nested function's index
 * only moves when its parent's own text moves, which the parent's hash catches (a nested function runs only after its
 * parent ran, so the parent is in the same observation). That is why the recording run must isolate test files: with
 * one module graph per worker a file can call a closure another file's run created, and its parent is then missing.
 *
 * Pure and synchronous (oxc-parser's `parseSync`), so the recording worker (tooling/vitest/trace-coverage.ts) and the
 * selector share one definition of "the same code".
 */
import { ContentHash } from '@notrecode/kernel/hash'
import { type ArrowFunctionExpression, type Directive, type Function as FunctionNode, parseSync, type Statement, Visitor } from 'oxc-parser'

/** One function of a module, in preorder: its nesting path, its span, and the hash of its own text. */
export interface FunctionEntry {
  readonly path: string
  readonly start: number
  readonly end: number
  readonly own: string
}

/** A module cut for comparison: the skeleton's hash and every function, or `undefined` when it does not parse. */
export interface EntityTable {
  readonly skeleton: string
  readonly functions: ReadonlyArray<FunctionEntry>
}

/** What a test file observed of one module: the skeleton it loaded and the own hashes of the functions it called. */
export interface ModuleObservation {
  readonly skeleton: string
  readonly called: Readonly<Record<string, string>>
}

/**
 * One module as a recording saw it: `blob` hashes its whole text, and either what the file observed of it or why its
 * functions could not be told apart (`opaque`: then only an identical text carries).
 */
export type ModuleRecord = { readonly blob: string } & (ModuleObservation | { readonly opaque: string })

/** One test file's recording (tooling/vitest/trace-coverage.ts): whether every test in it passed, and what it observed. */
export interface FileCoverage {
  readonly file: string
  readonly passed: boolean
  readonly modules: Readonly<Record<string, ModuleRecord>>
}

/** The files this cut answers for: the module sources Vite transforms. A JSON, a CSS or a `.md?raw` import is compared whole. */
const entityFile = (path: string): boolean => /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/u.test(path) && !/\.d\.[cm]?ts$/u.test(path)

/** Top-level statements that leave nothing at run time once types are stripped. */
const typeOnly = (statement: Statement | Directive): boolean => {
  switch (statement.type) {
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'TSDeclareFunction':
      return true
    case 'ImportDeclaration':
      return statement.importKind === 'type'
    case 'ExportNamedDeclaration':
      return statement.exportKind === 'type' || (statement.declaration !== null && typeOnly(statement.declaration))
    case 'TSModuleDeclaration':
      return statement.declare
    default:
      return false
  }
}

/** Comments a tool acts on stay part of the code (the same set `comment-only.ts` keeps). */
const actedOn = /[@#]__PURE__|__NO_SIDE_EFFECTS__|@vite-ignore|@vitest-environment|@jsx|@license|@preserve|webpack[A-Z]|sourceMappingURL|<reference/u

/** 64 bits of the workspace's content address: equality, not secrecy, is the question, and the worker hashes every function. */
const hash = ContentHash.long

interface Raw {
  readonly start: number
  readonly end: number
  readonly children: Array<Raw>
}

const langs: ReadonlyArray<readonly [string, 'tsx' | 'jsx' | 'js']> = [
  ['.tsx', 'tsx'],
  ['.jsx', 'jsx'],
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js'],
]
const lang = (path: string) => langs.find(([extension]) => path.endsWith(extension))?.[1] ?? 'ts'

/**
 * A module's skeleton and functions, or `undefined` when it does not parse (the caller then compares it whole). Offsets
 * are UTF-16 indices into `text`, the unit V8 and source maps count in.
 */
const entityTable = (path: string, text: string): EntityTable | undefined => {
  const parsed = parseSync(path, text, { lang: lang(path), range: false, preserveParens: false })
  if (parsed.errors.length > 0) return undefined
  const cuts: Array<readonly [number, number]> = []
  for (const comment of parsed.comments) if (!actedOn.test(comment.value)) cuts.push([comment.start, comment.end])
  for (const statement of parsed.program.body) if (typeOnly(statement)) cuts.push([statement.start, statement.end])
  // Every function with a body, nested as the source nests them: a function's children are the functions inside it.
  const tops: Array<Raw> = []
  const open: Array<{ readonly node: FunctionNode | ArrowFunctionExpression; readonly raw: Raw }> = []
  const enter = (node: FunctionNode | ArrowFunctionExpression) => {
    if (node.body === null) return
    const raw: Raw = { start: node.start, end: node.end, children: [] }
    ;(open.at(-1)?.raw.children ?? tops).push(raw)
    open.push({ node, raw })
  }
  const exit = (node: FunctionNode | ArrowFunctionExpression) => {
    if (open.at(-1)?.node === node) open.pop()
  }
  new Visitor({
    FunctionDeclaration: enter,
    'FunctionDeclaration:exit': exit,
    FunctionExpression: enter,
    'FunctionExpression:exit': exit,
    ArrowFunctionExpression: enter,
    'ArrowFunctionExpression:exit': exit,
  }).visit(parsed.program)
  cuts.sort((left, right) => left[0] - right[0])
  /** The text of [start, end) without the cuts and with each hole replaced by one NUL, so a moved hole moves the hash. */
  const textOf = (start: number, end: number, holes: ReadonlyArray<Raw>) => {
    const spans = cuts.filter(([from, to]) => from >= start && to <= end).map(([from, to]) => ({ from, to, mark: '' }))
    for (const hole of holes) spans.push({ from: hole.start, to: hole.end, mark: '\u0000' })
    spans.sort((left, right) => left.from - right.from)
    let out = ''
    let at = start
    for (const span of spans) {
      if (span.from < at) continue
      out += text.slice(at, span.from) + span.mark
      at = span.to
    }
    return out + text.slice(at, end)
  }
  const functions: Array<FunctionEntry> = []
  const walk = (nodes: ReadonlyArray<Raw>, prefix: string) =>
    nodes.forEach((node, index) => {
      const path = prefix === '' ? String(index) : `${prefix}.${String(index)}`
      functions.push({ path, start: node.start, end: node.end, own: hash(textOf(node.start, node.end, node.children)) })
      walk(node.children, path)
    })
  walk(tops, '')
  return { skeleton: hash(textOf(0, text.length, tops)), functions }
}

/**
 * The function V8 reported, found in the table by its span in this source. First the entry whose end is the reported end
 * (a source map points the closing brace exactly) and whose start is nearest the reported start (V8 starts a method at
 * its name and an `async` arrow at the keyword, the parser may not); then the entry that starts where V8 starts (an
 * expression-bodied arrow whose parentheses the transform dropped, a dynamic import Vite rewrote).
 * `undefined` when neither fits.
 */
const functionAt = (table: EntityTable, start: number, end: number): FunctionEntry | undefined => {
  let best: FunctionEntry | undefined
  for (const entry of table.functions) {
    if (Math.abs(entry.end - end) > 1) continue
    if (entry.start > end || start > entry.end) continue
    if (best === undefined || Math.abs(entry.start - start) < Math.abs(best.start - start)) best = entry
  }
  if (best !== undefined) return best
  // No two functions start at one offset, so a start alone names one; the end of a transformed body may map elsewhere.
  return table.functions.find(entry => entry.start === start)
}

/**
 * Whether what a test file observed of a module is intact in this version of it: same skeleton, and every function it
 * called still at its path with the same own hash. A module that no longer parses is never intact.
 */
const observationHolds = (observation: ModuleObservation, now: EntityTable | undefined): boolean => {
  if (now === undefined || now.skeleton !== observation.skeleton) return false
  const byPath = new Map(now.functions.map(entry => [entry.path, entry.own]))
  for (const [path, own] of Object.entries(observation.called)) if (byPath.get(path) !== own) return false
  return true
}

/**
 * Whether a selected test file's recorded pass still holds at head (land's carry, at the granularity of functions): it
 * passed when recorded, every changed path that reached it is a module it observed, and every module it observed is
 * either the same text at head or still holds its observation there. Comparing the recording with head, never with the
 * change's base, is what keeps it sound when main moved since the recording: everything the file ran is checked, not
 * only what this change touched.
 *
 * `head` reads a checkout path's text at head (`undefined` when it is gone); `table` parses one, and a caller that asks
 * for many files passes a cached one.
 */
const carries = (input: {
  readonly coverage: FileCoverage | undefined
  readonly reached: ReadonlyArray<string>
  readonly head: (path: string) => string | undefined
  readonly table: (path: string, text: string) => EntityTable | undefined
}): boolean => {
  const { coverage } = input
  if (coverage === undefined || !coverage.passed) return false
  if (input.reached.some(path => coverage.modules[path] === undefined)) return false
  for (const [path, module] of Object.entries(coverage.modules)) {
    const text = input.head(path)
    if (text === undefined) return false
    if (hash(text) === module.blob) continue
    if ('opaque' in module) return false
    if (!observationHolds(module, input.table(path, text))) return false
  }
  return true
}

/** Function-level carry: the cut a recording and a selection share, and the rule that drops a selected file. */
export class FunctionCarry {
  static readonly entityFile = entityFile
  static readonly entityTable = entityTable
  static readonly functionAt = functionAt
  static readonly observationHolds = observationHolds
  static readonly carries = carries
  static readonly hash = hash
}
