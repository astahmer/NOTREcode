/**
 * Function-level carry: which test files a source edit can reach once we know which function bodies each test file
 * executed, not only which modules it loaded (land's "covered function bodies", ataraxy-labs/shipbench `CarrySound`).
 *
 * A module is cut three ways, comments and type-only statements removed first:
 *
 * - its **bindings**: every top-level statement that only declares names and runs none of this checkout's code when the
 *   module loads (an import, a function or method-only class declaration, a `const` or `let` whose value is a literal,
 *   a function, a name already bound, a Schema or a lazy Effect built by `effect`'s constructors, or an object or array
 *   of those; see `pure`). Each binding is hashed by its statement's text with its functions cut out, and keeps how
 *   many skeleton statements precede it (moving it across one changes what the module may read before it exists).
 * - its **skeleton**: every other top-level statement (what loading the module runs), in order, with its functions cut
 *   out, and the ordered list of modules it imports (a new import loads a module the recording never saw).
 * - its **functions**, each named by the statement that holds it and its path in the nesting tree under it (`@limit:0`,
 *   the first function in the declaration of `limit`; `#3:0.1`, the second function nested in the first one of the
 *   fourth skeleton statement), hashed by its own text with every nested function cut out.
 *
 * A test file that loaded the module observed its skeleton, the functions V8 saw it call, and every name the code it ran
 * reads (the names in the skeleton and the called functions, then the names in the bindings those name, until none is
 * new): the binding's hash, or that no top-level binding had that name. An edit leaves that observation intact when the
 * skeleton hashes the same, every called function still sits at its path with its own hash, and every name it read
 * still resolves to the same binding at the same place, or still to none. That is the code the test ran, byte for byte:
 * an edit to a function it never called, or a binding nothing it ran names, cannot change what it observed.
 *
 * Names are compared as names, not resolved through scopes: a local that shares a top-level binding's name only makes
 * the observation larger. Across modules, a binding another observed module imports by name is read by that module, so
 * the recorder adds those names to what each module observed, and every export when a module is reached by a namespace,
 * a re-export or a dynamic import (see `observe`).
 *
 * Why paths stay stable: a function's index under its statement only moves when that statement's text moves, which its
 * binding hash or the skeleton catches, and a nested function's index only moves when its parent's own text moves,
 * which the parent's hash catches (a nested function runs only after its parent ran, so the parent is in the same
 * observation). That is why the recording run must isolate test files: with one module graph per worker a file can
 * call a closure another file's run created, and its parent is then missing.
 *
 * Pure and synchronous but for `loadParser` (the cut is oxc-parser's `parseSync`), so the recording worker
 * (tooling/vitest/trace-coverage.ts) and the selector share one definition of "the same code".
 */
import { ContentHash } from '@notrecode/kernel/hash'
import type { ArrowFunctionExpression, Directive, Expression, Function as FunctionNode, Statement } from 'oxc-parser'

/**
 * The parser, reached through a load of this module rather than imported by it: `oxc-parser` is a native addon kept out of
 * every bundle (`tooling/build-externals.ts`), and a Bun-compiled binary resolves each *static* import of its bundle at
 * startup, where no `node_modules` sits — every `notre` command stopped there with "Cannot find package 'oxc-parser'"
 * (2026-12-22, the release binary `apps/cli/test/serve-install.test.ts` builds). Only the selector and the recorder load
 * this module, and each loads the parser once and hands it to `entityTable`; a host without it gets none: `entityTable`
 * then cuts nothing and answers `undefined`, which every caller already reads as "compare the module whole".
 *
 * Not a top-level await: Rolldown stops merging shared chunks in a whole bundle as soon as one of its modules has one, and
 * the CLI's entry then opened extra files on every start (`apps/cli/test/entry-chunk.test.ts`).
 */
const loadParser = (): Promise<typeof import('oxc-parser') | undefined> =>
  import('oxc-parser').then(
    module => module,
    () => undefined,
  )

/** One function of a module, in preorder: its nesting path, its span, and the hash of its own text. */
export interface FunctionEntry {
  readonly path: string
  readonly start: number
  readonly end: number
  readonly own: string
}

/**
 * One top-level binding: how many skeleton statements precede it and its statement's hash, the names it reads, and for
 * an import the name it imports.
 */
interface Binding {
  readonly signature: string
  readonly reads: ReadonlyArray<string>
  readonly imports: string | undefined
  /** The names it imports from this checkout and reads while the module loads (a Schema built from another module's). */
  readonly loads: ReadonlyArray<string>
}

/** A module cut for comparison (see the top of this file). */
export interface EntityTable {
  readonly skeleton: string
  readonly functions: ReadonlyArray<FunctionEntry>
  readonly bindings: ReadonlyMap<string, Binding>
  /** The names the skeleton reads, and the names each function's own text reads, by path. */
  readonly skeletonReads: ReadonlyArray<string>
  readonly functionReads: ReadonlyMap<string, ReadonlyArray<string>>
  /** The local names of the bindings this module exports. */
  readonly exported: ReadonlyArray<string>
  /** The names this module re-exports from another module. */
  readonly reexported: ReadonlyArray<string>
  /** The modules whose exports this one reaches whole (a namespace, a dynamic import), and whether it reaches one it cannot name. */
  readonly wholeTargets: ReadonlyArray<string>
  readonly whole: boolean
}

/**
 * What a test file observed of one module: its skeleton, the functions it called, what each name it read resolved to,
 * and the imported names loading it read (`loads`: one a cycle leaves unbound throws, so no binding may start reading a
 * new one).
 */
interface ModuleObservation {
  readonly skeleton: string
  readonly called: Readonly<Record<string, string>>
  readonly bindings: Readonly<Record<string, string>>
  readonly loads: ReadonlyArray<string>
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

/**
 * The names a declaration's value may read while the module loads, and the imports it may call: every import and
 * function declaration (both bound before any statement runs) and every binding an earlier statement declared, so
 * reading one never throws; `trusted` maps the local names of `effect`'s `Schema` and `Effect` to which one they are.
 */
interface Scope {
  readonly known: (name: string) => boolean
  readonly trusted: ReadonlyMap<string, 'Schema' | 'Effect'>
}

/** The methods of a Schema or an Effect value that only build another value (`pipe` only with built arguments). */
const building = new Set(['pipe', 'annotate', 'annotations'])

/** A `Schema.x` or `Effect.x` reference (no `Effect.run*`: running an effect runs code), with the root it names. */
const trustedMember = (expression: Expression, scope: Scope): 'Schema' | 'Effect' | undefined => {
  if (expression.type !== 'MemberExpression' || expression.computed || expression.object.type !== 'Identifier') return undefined
  const root = scope.trusted.get(expression.object.name)
  return root === 'Effect' && expression.property.name.startsWith('run') ? undefined : root
}

/**
 * Whether a call only builds a value: a `Schema` or `Effect` constructor (`Schema.Struct(…)`, `Effect.gen(…)`), the
 * function `Effect.fn(…)` returns applied to its body, or `pipe`/`annotate` on such a value, with pure arguments.
 * Trusted, not proven: `effect`'s constructors build descriptions and run none of the code handed to them, and the
 * gate's typecheck keeps their arguments well typed.
 */
const buildingCall = (expression: Expression, scope: Scope): boolean => {
  if (expression.type !== 'CallExpression') return false
  if (!expression.arguments.every(argument => argument.type !== 'SpreadElement' && pure(argument, scope))) return false
  const callee = expression.callee
  if (trustedMember(callee, scope) !== undefined) return true
  if (callee.type === 'CallExpression') {
    const inner = callee.callee
    return (
      inner.type === 'MemberExpression' &&
      !inner.computed &&
      trustedMember(inner, scope) === 'Effect' &&
      (inner.property.name === 'fn' || inner.property.name === 'fnUntraced') &&
      buildingCall(callee, scope)
    )
  }
  if (callee.type !== 'MemberExpression' || callee.computed || !building.has(callee.property.name) || !built(callee.object, scope)) return false
  // `pipe` calls each argument with the value: only one that is itself a Schema or Effect value runs no checkout code.
  return callee.property.name !== 'pipe' || expression.arguments.every(argument => argument.type !== 'SpreadElement' && built(argument, scope))
}

/** A Schema or Effect value: a trusted member (`Schema.String`) or what a building call returns. */
const built = (expression: Expression, scope: Scope): boolean => trustedMember(expression, scope) !== undefined || buildingCall(expression, scope)

/**
 * A value whose evaluation runs none of this checkout's code and cannot throw: a literal, a function, a name `scope`
 * knows is bound, a Schema or Effect value, or an object or array of those.
 */
const pure = (expression: Expression | null, scope: Scope): boolean => {
  if (expression === null) return true
  switch (expression.type) {
    case 'Literal':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return true
    case 'Identifier':
      return scope.known(expression.name)
    case 'TemplateLiteral':
      return expression.expressions.length === 0
    case 'UnaryExpression':
      return (expression.operator === '-' || expression.operator === '+') && expression.argument.type === 'Literal'
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'TSTypeAssertion':
      return pure(expression.expression, scope)
    case 'ArrayExpression':
      return expression.elements.every(element => element === null || (element.type !== 'SpreadElement' && pure(element, scope)))
    case 'ObjectExpression':
      return expression.properties.every(
        property => property.type === 'Property' && !property.computed && property.kind === 'init' && pure(property.value, scope),
      )
    default:
      return built(expression, scope)
  }
}

/**
 * The names a top-level statement declares when it only declares (see the top of this file), with the sources an import
 * names; `undefined` for a statement loading the module runs. A binding's value is the text that defines it here.
 */
const declares = (
  statement: Statement | Directive,
  scope: Scope,
): ReadonlyArray<readonly [string, { readonly source: string; readonly name: string } | undefined]> | undefined => {
  const declaration = statement.type === 'ExportNamedDeclaration' && statement.source === null ? statement.declaration : statement
  if (declaration === null) return undefined
  switch (declaration.type) {
    case 'ImportDeclaration':
      if (declaration.specifiers.length === 0) return undefined
      return declaration.specifiers.flatMap(specifier =>
        specifier.type === 'ImportSpecifier' && specifier.importKind === 'type'
          ? []
          : [
              [
                specifier.local.name,
                {
                  source: declaration.source.value,
                  name: specifier.type === 'ImportSpecifier' ? moduleName(specifier.imported) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*',
                },
              ] as const,
            ],
      )
    case 'FunctionDeclaration':
      return declaration.id === null || declaration.body === null ? undefined : [[declaration.id.name, undefined]]
    case 'ClassDeclaration':
      return declaration.id !== null &&
        declaration.superClass === null &&
        declaration.decorators.length === 0 &&
        declaration.body.body.every(
          member => (member.type === 'MethodDefinition' && !member.computed && member.decorators.length === 0) || member.type === 'TSIndexSignature',
        )
        ? [[declaration.id.name, undefined]]
        : undefined
    case 'VariableDeclaration':
      return (declaration.kind === 'const' || declaration.kind === 'let') &&
        declaration.declarations.every(declarator => declarator.id.type === 'Identifier' && pure(declarator.init, scope))
        ? declaration.declarations.flatMap(declarator => (declarator.id.type === 'Identifier' ? [[declarator.id.name, undefined] as const] : []))
        : undefined
    default:
      return undefined
  }
}

const moduleName = (name: { readonly type: string; readonly name?: string; readonly value?: unknown }) => name.name ?? String(name.value)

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

/** Whether an import source names a module of this checkout, whose exports a namespace or a re-export reaches whole. */
const local = (source: string) => source.startsWith('.') || source.startsWith('@notrecode/') || source.startsWith('/')

/**
 * A module's cut (see the top of this file), or `undefined` when it does not parse — or when this host has no parser, so
 * nothing is cut (the caller then compares it whole). Offsets are UTF-16 indices into `text`, the unit V8 and source maps
 * count in.
 */
const entityTable = (parser: typeof import('oxc-parser') | undefined, path: string, text: string): EntityTable | undefined => {
  if (parser === undefined) return undefined
  const parsed = parser.parseSync(path, text, { lang: lang(path), range: false, preserveParens: false })
  if (parsed.errors.length > 0) return undefined
  const cuts: Array<readonly [number, number]> = []
  for (const comment of parsed.comments) if (!actedOn.test(comment.value)) cuts.push([comment.start, comment.end])
  for (const statement of parsed.program.body) if (typeOnly(statement)) cuts.push([statement.start, statement.end])
  cuts.sort((left, right) => left[0] - right[0])
  // Every function with a body, nested as the source nests them, and every name read, with where it is read.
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
  // A property name after a dot or before a colon is not a read of a binding.
  const keys = new Set<object>()
  const reads: Array<{ readonly name: string; readonly at: number; readonly in: Raw | undefined }> = []
  const read = (node: { readonly name: string; readonly start: number }) => {
    if (!keys.has(node)) reads.push({ name: node.name, at: node.start, in: open.at(-1)?.raw })
  }
  let whole = false
  const wholeTargets: Array<string> = []
  const reexported: Array<string> = []
  new parser.Visitor({
    FunctionDeclaration: enter,
    'FunctionDeclaration:exit': exit,
    FunctionExpression: enter,
    'FunctionExpression:exit': exit,
    ArrowFunctionExpression: enter,
    'ArrowFunctionExpression:exit': exit,
    MemberExpression: node => {
      if (!node.computed) keys.add(node.property)
    },
    Property: node => {
      if (!node.computed && !node.shorthand) keys.add(node.key)
    },
    MethodDefinition: node => {
      if (!node.computed) keys.add(node.key)
    },
    PropertyDefinition: node => {
      if (!node.computed) keys.add(node.key)
    },
    Identifier: read,
    JSXIdentifier: read,
    ImportExpression: node => {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') wholeTargets.push(node.source.value)
      else if (node.source.type === 'TemplateLiteral' && node.source.expressions.length === 0) wholeTargets.push(node.source.quasis[0]?.value.cooked ?? '')
      else whole = true
    },
    ImportDeclaration: node => {
      if (node.specifiers.some(specifier => specifier.type === 'ImportNamespaceSpecifier')) wholeTargets.push(node.source.value)
    },
    ExportNamedDeclaration: node => {
      if (node.source !== null) for (const specifier of node.specifiers) reexported.push(moduleName(specifier.local))
    },
    ExportAllDeclaration: node => {
      // `export * from` passes each name on as itself, which the names other modules read already cover; `export * as`
      // hands out the namespace.
      if (node.exported !== null) wholeTargets.push(node.source.value)
    },
  }).visit(parsed.program)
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
  const functionReads = new Map<string, Array<string>>()
  const pathOf = new Map<Raw, string>()
  const walk = (nodes: ReadonlyArray<Raw>, prefix: string, separator: string) =>
    nodes.forEach((node, index) => {
      const path = `${prefix}${separator}${String(index)}`
      pathOf.set(node, path)
      functionReads.set(path, [])
      functions.push({ path, start: node.start, end: node.end, own: hash(textOf(node.start, node.end, node.children)) })
      walk(node.children, path, '.')
    })
  const bindings = new Map<string, Binding>()
  const exported: Array<string> = []
  const skeletonParts: Array<string> = []
  const sources: Array<string> = []
  const skeletonReads: Array<string> = []
  const readsIn = (start: number, end: number) => reads.filter(entry => entry.in === undefined && entry.at >= start && entry.at < end).map(entry => entry.name)
  // Bound before any statement runs: every import and function declaration. `local` imports are the ones a cycle can
  // leave unbound while this module loads, so a binding reading one at load records it (`loads`).
  const hoisted = new Set<string>()
  const localImports = new Set<string>()
  const trusted = new Map<string, 'Schema' | 'Effect'>()
  for (const statement of parsed.program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (declaration?.type === 'FunctionDeclaration' && declaration.id !== null && declaration.body !== null) hoisted.add(declaration.id.name)
    if (declaration?.type !== 'ImportDeclaration' || declaration.importKind === 'type') continue
    for (const specifier of declaration.specifiers) {
      if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue
      hoisted.add(specifier.local.name)
      if (local(declaration.source.value)) localImports.add(specifier.local.name)
      const imported = specifier.type === 'ImportSpecifier' ? moduleName(specifier.imported) : undefined
      if (declaration.source.value === 'effect' && (imported === 'Schema' || imported === 'Effect')) trusted.set(specifier.local.name, imported)
    }
  }
  const scope: Scope = { known: name => hoisted.has(name) || bindings.has(name), trusted }
  for (const statement of parsed.program.body) {
    if (typeOnly(statement)) continue
    if (
      statement.type === 'ImportDeclaration' ||
      ((statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration') && statement.source !== null)
    )
      sources.push(String(statement.source?.value))
    const inside = tops.filter(node => node.start >= statement.start && node.end <= statement.end)
    const names = declares(statement, scope)
    if (names === undefined || names.length === 0) {
      walk(inside, `#${String(skeletonParts.length)}`, ':')
      skeletonParts.push(textOf(statement.start, statement.end, inside))
      skeletonReads.push(...readsIn(statement.start, statement.end))
      continue
    }
    walk(inside, `@${names.map(([name]) => name).join(',')}`, ':')
    const own = hash(textOf(statement.start, statement.end, inside))
    const statementReads = readsIn(statement.start, statement.end).filter(name => !names.some(([declared]) => declared === name))
    // An import is bound before any statement runs; anything else exists only once the statements before it ran.
    const place = statement.type === 'ImportDeclaration' ? 'import' : String(skeletonParts.length)
    for (const [name, from] of names)
      bindings.set(name, {
        signature: `${place}:${from === undefined ? own : hash(`${from.source}\u0000${from.name}`)}`,
        reads: statementReads,
        imports: from?.name,
        loads: statementReads.filter(read => localImports.has(read)),
      })
    if (statement.type === 'ExportNamedDeclaration') exported.push(...names.map(([name]) => name))
  }
  walk(
    tops.filter(node => !pathOf.has(node)),
    '#',
    ':',
  )
  for (const entry of reads) {
    if (entry.in === undefined) continue
    const path = pathOf.get(entry.in)
    if (path !== undefined) functionReads.get(path)?.push(entry.name)
  }
  return {
    skeleton: hash(`${sources.join('\n')}\u0001${skeletonParts.join('\u0002')}`),
    functions,
    bindings,
    skeletonReads: [...new Set(skeletonReads)],
    functionReads,
    exported,
    reexported: [...new Set(reexported)],
    wholeTargets: [...new Set(wholeTargets)].filter(local),
    whole,
  }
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

/** The imported names loading a module reads through its bindings, sorted. */
const loadsOf = (table: EntityTable): ReadonlyArray<string> => [...new Set([...table.bindings.values()].flatMap(binding => binding.loads))].toSorted()

/** What a name resolves to in a module: its binding's place and hash, or `free` when no top-level binding has it. */
const resolved = (table: EntityTable, name: string) => table.bindings.get(name)?.signature ?? 'free'

/**
 * What a test file observed of a module it loaded, given the functions V8 saw it call and the names other observed
 * modules import (`all` when one reaches a module's exports whole): the skeleton, the called functions' own hashes, and
 * what every name the run could read resolved to, followed through the bindings it reaches.
 */
const observe = (table: EntityTable, called: ReadonlyArray<string>, importedElsewhere: ReadonlySet<string> | 'all'): ModuleObservation => {
  const own = new Map(table.functions.map(entry => [entry.path, entry.own]))
  const calledHashes: Record<string, string> = {}
  for (const path of called) calledHashes[path] = own.get(path) ?? ''
  const loads = loadsOf(table)
  const pending = [
    ...loads,
    ...table.skeletonReads,
    ...called.flatMap(path => table.functionReads.get(path) ?? []),
    ...table.exported.filter(name => importedElsewhere === 'all' || importedElsewhere.has(name)),
  ]
  const bindings: Record<string, string> = {}
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (Object.hasOwn(bindings, name)) continue
    bindings[name] = resolved(table, name)
    pending.push(...(table.bindings.get(name)?.reads ?? []))
  }
  return { skeleton: table.skeleton, called: calledHashes, bindings, loads }
}

/** The names a module's observation reads from other modules: its imports the run reached, and what it re-exports. */
const importsRead = (table: EntityTable, observation: ModuleObservation): ReadonlyArray<string> => [
  ...table.reexported,
  ...Object.keys(observation.bindings).flatMap(name => {
    const imports = table.bindings.get(name)?.imports
    return imports === undefined ? [] : [imports]
  }),
]

/**
 * What a test file observed of every module it loaded, given the functions V8 saw it call in each: an export is read
 * when a module's observation reads it by name, which can make another export read, so this runs until no name is
 * new. A module another one reaches as a namespace or a dynamic import has every export read: `resolve` names it from
 * the importer's path and the specifier, and for an import whose specifier is computed, `loaded` names every module the
 * importer loaded in this run (the module runner's record, static imports included). `whole` (a module it could not
 * cut, a target it cannot name) reads every export of every module.
 */
const observeAll = (
  modules: ReadonlyArray<{ readonly path: string; readonly table: EntityTable; readonly called: ReadonlyArray<string> }>,
  graph: {
    readonly resolve: (from: string, specifier: string) => string | undefined
    readonly loaded: (from: string) => ReadonlyArray<string> | undefined
  },
  whole: boolean,
): ReadonlyArray<ModuleObservation> => {
  const all = () => modules.map(module => observe(module.table, module.called, 'all'))
  if (whole) return all()
  const reachedWhole = new Set<string>()
  for (const module of modules) {
    if (module.table.whole) {
      const loaded = graph.loaded(module.path)
      if (loaded === undefined) return all()
      for (const target of loaded) reachedWhole.add(target)
    }
    for (const specifier of module.table.wholeTargets) {
      const target = graph.resolve(module.path, specifier)
      if (target === undefined) return all()
      reachedWhole.add(target)
    }
  }
  const read = new Set<string>()
  for (;;) {
    const observations = modules.map(module => observe(module.table, module.called, reachedWhole.has(module.path) ? 'all' : read))
    const before = read.size
    for (const [index, module] of modules.entries()) {
      const observation = observations[index]
      if (observation !== undefined) for (const name of importsRead(module.table, observation)) read.add(name)
    }
    if (read.size === before) return observations
  }
}

/**
 * Whether what a test file observed of a module is intact in this version of it: same skeleton, every function it
 * called still at its path with the same own hash, and every name it read resolving as it did. A module that no longer
 * parses is never intact.
 */
const observationHolds = (observation: ModuleObservation, now: EntityTable | undefined): boolean => {
  if (now === undefined || now.skeleton !== observation.skeleton) return false
  const byPath = new Map(now.functions.map(entry => [entry.path, entry.own]))
  for (const [path, own] of Object.entries(observation.called)) if (byPath.get(path) !== own) return false
  for (const [name, signature] of Object.entries(observation.bindings)) if (resolved(now, name) !== signature) return false
  return loadsOf(now).every(name => observation.loads.includes(name))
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
  static readonly loadParser = loadParser
  static readonly entityFile = entityFile
  static readonly entityTable = entityTable
  static readonly functionAt = functionAt
  static readonly observe = observe
  static readonly observeAll = observeAll
  static readonly observationHolds = observationHolds
  static readonly carries = carries
  static readonly hash = hash
}
