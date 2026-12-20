/*
 * notrecode repo rules: an Oxlint JS plugin adopted from the user's dshfiles repository (same author, no LICENSE file):
 *   - Effect rules from `tooling/antislop/effect/repo-rules/index.mjs` (the `effect-migration` plugin), with the
 *     DSH-only rules (Host files, Cordis, dshx plugin factories) left out and the path scope rewritten for
 *     packages/plugins/apps;
 *   - ast-grep rules from emilint (`tooling/antislop/ast-grep/rules/*.yml`) ported to Oxlint so notrecode keeps one
 *     checker (the antislop skill: one implementation per rule);
 *   - `use-null-for-a-model-without-state` from effect-traits (`oxlint/effect-ui/`, rule adopted in the
 *     effect-traits pick list §4 item 1; that repository has no LICENSE file, so the rule is reimplemented here on
 *     notrecode's helpers from its published source, with the source URL and commit recorded next to the rule);
 *   - `dispatch-unions-exhaustively` ported from effect-traits `oxlint/effect/dispatch-unions-exhaustively.ts`
 *     (https://github.com/devinjameson/effect-traits, commit b85cebc), which reports every `switch`; narrowed here to
 *     switches whose discriminant reads a tagged union's `_tag`, so only union dispatch is banned. effect-traits is
 *     unpublished and ships no LICENSE file, so this derivation keeps the upstream rule's name and intent, and the
 *     adopt/adapt/reject reasoning lives in research/lead-tools/effect-traits-2026-12-12.md (pick list item 8).
 * Adopt/adapt/reject log: .agents/skills/adopt-from-reference/references/dshfiles-lint.md.
 * Fixtures: tooling/antislop/notrecode/fixtures/{bad,good}; check with `pnpm run lint:repo-rules`.
 */

import barrelAllowList from './no-barrel.allow.json' with { type: 'json' }
import compatAllowList from './no-compat-name.allow.json' with { type: 'json' }

const normalizePath = value => String(value).replaceAll('\\', '/')

const memberName = node => {
  if (node?.computed) return undefined
  return node?.property?.type === 'Identifier' ? node.property.name : undefined
}

const perFile = compute => {
  const cache = new WeakMap()
  return context => {
    const key = context.sourceCode.ast
    if (!cache.has(key)) cache.set(key, compute(context))
    return cache.get(key)
  }
}

const effectImports = perFile(context => {
  const imports = new Map()
  for (const statement of context.sourceCode.ast.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'effect') continue
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        imports.set(specifier.local.name, '*')
        continue
      }
      if (specifier.type !== 'ImportSpecifier') continue
      const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value
      imports.set(specifier.local.name, imported)
    }
  }
  return imports
})

const effectNamespaceName = (object, imports) => {
  if (object?.type === 'Identifier') return imports.get(object.name) ?? object.name
  if (object?.type === 'MemberExpression' && object.object?.type === 'Identifier' && imports.get(object.object.name) === '*') return memberName(object)
  return undefined
}

const isMemberCall = (node, objectName, methodNames, imports = new Map()) => {
  if (node?.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return false
  const method = memberName(node.callee)
  const namespace = effectNamespaceName(node.callee.object, imports)
  return (namespace === objectName || (namespace === '*' && objectName === 'Effect' && methodNames.has(method))) && methodNames.has(method)
}

const visit = (node, predicate, { crossFunctions = true } = {}) => {
  if (node === null || typeof node !== 'object') return false
  if (predicate(node)) return true
  if (!crossFunctions && ['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression'].includes(node.type)) return false
  return Object.entries(node).some(([key, value]) => {
    if (key === 'parent') return false
    return Array.isArray(value) ? value.some(child => visit(child, predicate, { crossFunctions })) : visit(value, predicate, { crossFunctions })
  })
}

const testFilePattern = /(?:\.test|\.spec|\.bench)\.[cm]?[jt]sx?$/u
const testDirectoryPattern = /\/(?:test|tests|bench|fixtures)\//u
const fixturesPath = '/tooling/antislop/notrecode/fixtures/'
const importsEffect = context => /from\s*['"]effect(?:\/[^'"]*)?['"]/u.test(context.sourceCode.text)

/** Product source that imports Effect: packages, plugins and apps `src/`, never tests, benches or fixtures. */
const isOwnedEffectSource = perFile(context => {
  const filename = normalizePath(context.getFilename())
  const owned = /\/(?:packages|plugins|apps)\/[^/]+\/src\//u.test(filename) || filename.includes(fixturesPath)
  return owned && importsEffect(context) && !testFilePattern.test(filename)
})

/** Product source of any kind (for the ported ast-grep rules, which do not need Effect). */
const isOwnedSource = perFile(context => {
  const filename = normalizePath(context.getFilename())
  if (filename.includes(fixturesPath)) return true
  return /\/(?:packages|plugins|apps)\/[^/]+\/src\//u.test(filename) && !testFilePattern.test(filename) && !testDirectoryPattern.test(filename)
})

/**
 * Effect source where a named unit should carry a span: product source, plus the tooling and verification scripts whose
 * long runs (land, gates, checks) a trace has to attribute. The proof directories are not long runs a trace attributes:
 * `acceptance`, `eval` benchmarks and benches were their own top-level roots and outside this rule before they moved under
 * `verification/` (2026-12-13, plans/work/repo-layout.md), so the move must not widen the rule's scope.
 */
const proofScriptPattern = /\/(?:verification\/)?(?:acceptance|evals)\//u
const isNamedUnitSource = perFile(context => {
  const filename = normalizePath(context.getFilename())
  if (filename.includes(fixturesPath)) return importsEffect(context)
  if (proofScriptPattern.test(filename)) return false
  const owned = /\/(?:packages|plugins|apps)\/[^/]+\/src\//u.test(filename) || /\/(?:tooling|verification)\//u.test(filename)
  return owned && importsEffect(context) && !testFilePattern.test(filename) && !testDirectoryPattern.test(filename)
})

/** Code that runs in a browser tab: the web shell's client half. */
/**
 * Code a page runs: the web shell, the page-side plugin API (`@notrecode/web-plugin`, whose `Intent.fresh` crashed a
 * plain-HTTP send through `globalThis.crypto.randomUUID`) and every plugin's or package's UI modules.
 */
const browserSourcePattern = /\/(?:apps\/web\/src\/web|packages\/web-plugin\/src|(?:plugins|packages)\/[^/]+\/(?:src\/)?ui)\//u
const isBrowserSource = perFile(context => {
  const filename = normalizePath(context.getFilename())
  return browserSourcePattern.test(filename) || filename.includes(`${fixturesPath}bad/browser-`) || filename.includes(`${fixturesPath}good/browser-`)
})

/**
 * A built-in plugin's server code: what `notre serve` reloads by importing it afresh (`packages/runtime/src/hot-plugins.ts`).
 * Views (`ui/`), the TUI (`tui/`) and vendored code run elsewhere; tests are not reloaded.
 */
const isHotPluginSource = perFile(context => {
  const filename = normalizePath(context.getFilename())
  if (filename.includes(fixturesPath)) return true
  if (!/\/plugins\/[^/]+\/src\//u.test(filename) || /\/src\/(?:.+\/)?(?:ui|tui|vendor)\//u.test(filename)) return false
  return !testFilePattern.test(filename) && !testDirectoryPattern.test(filename)
})

const mutableCollections = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])

const unwrapTypeAssertion = node => (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(node?.type) ? unwrapTypeAssertion(node.expression) : node)

const isReadonlyAnnotation = annotation => {
  const type = annotation?.typeAnnotation
  if (type?.type === 'TSTypeOperator') return type.operator === 'readonly'
  return type?.type === 'TSTypeReference' && type.typeName?.type === 'Identifier' && type.typeName.name.startsWith('Readonly')
}

/** What a module-level declarator starts holding that a fresh copy of the module would start over: undefined when nothing. */
const mutableModuleState = (kind, declarator) => {
  if (kind !== 'const') return `a module-level \`${kind}\``
  const init = unwrapTypeAssertion(declarator.init)
  if (init?.type === 'NewExpression' && init.callee?.type === 'Identifier' && mutableCollections.has(init.callee.name) && init.arguments.length === 0)
    return `an empty \`${init.callee.name}\``
  if (init?.type === 'ArrayExpression' && init.elements.length === 0 && !isReadonlyAnnotation(declarator.id.typeAnnotation)) return 'an empty array'
  if (init?.type === 'CallExpression' && init.callee?.type === 'MemberExpression' && memberName(init.callee) === 'makeUnsafe') return 'a value made with `makeUnsafe`'
  return undefined
}

const effectProgramMethods = new Set(['fn', 'gen', 'sync', 'try', 'promise', 'tryPromise', 'fail', 'failSync', 'map', 'flatMap', 'catch', 'catchTag', 'catchIf', 'mapError', 'tapError'])
const isEffectProgram = (node, context) => isMemberCall(node, 'Effect', effectProgramMethods, effectImports(context))
const isRun = (node, context) => isMemberCall(node, 'Effect', new Set(['runPromise', 'runPromiseExit', 'runSync', 'runSyncExit']), effectImports(context))
const isEffectCall = (node, methods, context) => isMemberCall(node, 'Effect', new Set(methods), effectImports(context))

const effectMethods = new Set(['fail', 'failSync', 'fn', 'flatMap', 'gen', 'map', 'promise', 'runPromise', 'sleep', 'succeed', 'sync', 'try', 'tryPromise'])

const hasEffectApiCall = (node, context) => {
  const imports = effectImports(context)
  return visit(node, child => {
    if (child.type !== 'CallExpression' || child.callee?.type !== 'MemberExpression') return false
    const namespace = effectNamespaceName(child.callee.object, imports)
    return ['Effect', 'Stream', 'DateTime', 'Duration'].includes(namespace) || (namespace === '*' && effectMethods.has(memberName(child.callee)))
  })
}

const declaratorInitializers = perFile(context => {
  const initializers = new Map()
  visit(context.sourceCode.ast, node => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') initializers.set(node.id.name, node.init)
    return false
  })
  return initializers
})

const insideEffectTryBody = (node, context) => {
  let current = node.parent
  while (current !== undefined && current !== null) {
    if (isEffectCall(current, ['try', 'tryPromise'], context)) {
      const options = current.arguments[0]
      if (options?.type !== 'ObjectExpression') return false
      const tryProperty = options.properties.find(property => property.type === 'Property' && property.key?.type === 'Identifier' && property.key.name === 'try')
      return tryProperty?.value?.start <= node.start && node.end <= tryProperty.value.end
    }
    current = current.parent
  }
  return false
}

const insideEffectProgram = (node, context) => {
  let current = node.parent
  while (current !== undefined && current !== null) {
    if (isEffectProgram(current, context)) return true
    current = current.parent
  }
  return false
}

const taggedErrorCallee = (node, context) => {
  let callee = node.callee
  if (callee?.type === 'TSInstantiationExpression') callee = callee.expression
  return (
    callee?.type === 'MemberExpression' &&
    callee.object?.type === 'Identifier' &&
    (effectImports(context).get(callee.object.name) ?? callee.object.name) === 'Schema' &&
    memberName(callee) === 'TaggedError'
  )
}

const isTimerResourceRelease = release => {
  const parameter = release?.type === 'ArrowFunctionExpression' || release?.type === 'FunctionExpression' ? release.params[0] : undefined
  if (parameter?.type !== 'Identifier') return false
  return visit(
    release,
    child =>
      child.type === 'CallExpression' &&
      child.callee?.type === 'Identifier' &&
      ['clearTimeout', 'clearInterval'].includes(child.callee.name) &&
      child.arguments[0]?.type === 'Identifier' &&
      child.arguments[0].name === parameter.name,
  )
}

const insideEffectResourceScope = (node, context) => {
  let current = node.parent
  while (current !== undefined && current !== null) {
    if (isEffectCall(current, ['acquireRelease', 'acquireUseRelease'], context)) {
      const acquisition = current.arguments[0]
      const release = current.arguments[current.callee.property.name === 'acquireRelease' ? 1 : 2]
      if (acquisition?.start <= node.start && node.end <= acquisition.end && isTimerResourceRelease(release)) return true
    }
    current = current.parent
  }
  return false
}

const isFunctionNode = node => node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression'

const functionTypes = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'])

const isFunction = node => node !== undefined && node !== null && functionTypes.has(node.type)

/** The function whose body holds `node`, or `undefined` at module scope. */
const enclosingFunction = node => {
  let current = node.parent
  while (current !== undefined && current !== null) {
    if (isFunction(current)) return current
    current = current.parent
  }
  return undefined
}

/** Every name a pattern binds: `{ id }`, `[first, ...rest]`, `value = 1`. */
const patternNames = (pattern, names) => {
  if (pattern === undefined || pattern === null) return names
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name)
      break
    case 'ObjectPattern':
      for (const property of pattern.properties) patternNames(property.type === 'RestElement' ? property : property.value, names)
      break
    case 'ArrayPattern':
      for (const element of pattern.elements) patternNames(element, names)
      break
    case 'AssignmentPattern':
      patternNames(pattern.left, names)
      break
    case 'RestElement':
      patternNames(pattern.argument, names)
      break
    default:
      break
  }
  return names
}

/** The names a function binds: its own parameters, and every declaration inside its body (nested functions included). */
const boundInFunction = fn => {
  const names = new Set()
  visit(fn, child => {
    if (child.type === 'VariableDeclarator') patternNames(child.id, names)
    else if (isFunction(child)) for (const parameter of child.params) patternNames(parameter, names)
    else if (child.type === 'CatchClause') patternNames(child.param, names)
    else if (child.type === 'ClassDeclaration' && child.id !== null) names.add(child.id.name)
    return false
  })
  return names
}

/** `Schema` reached as the imported binding, or as a member of `import * as effect from 'effect'`. */
const isSchemaObject = (object, imports) => {
  if (object?.type === 'Identifier') return (imports.get(object.name) ?? object.name) === 'Schema'
  if (object?.type === 'MemberExpression' && memberName(object) === 'Schema') return effectNamespaceName(object.object, imports) === '*'
  return false
}

/** `Schema.decode*`, `Schema.encode*`, `Schema.is`: the calls that compile a schema into a parser or a printer. */
const schemaCodecMethod = /^(?:decode\w*|encode\w*|is)$/u

/** A key of a non-computed property is a name in the object, not a reference to a variable of that name. */
const isPropertyKey = node => node.parent?.type === 'Property' && node.parent.key === node && !node.parent.computed

const objectProperty = (object, name) =>
  object?.type === 'ObjectExpression'
    ? object.properties.find(
        property =>
          property.type === 'Property' &&
          ((property.key?.type === 'Identifier' && property.key.name === name) || (property.key?.type === 'Literal' && property.key.value === name)),
      )
    : undefined

const returnedExpression = fn => {
  if (!isFunctionNode(fn)) return undefined
  if (fn.body?.type !== 'BlockStatement') return fn.body
  const statements = fn.body.body
  return statements.length === 1 && statements[0].type === 'ReturnStatement' ? statements[0].argument : undefined
}

const leadingVerbs = new Set(
  'add apply attach await build check clean close collect compute connect create decode delete detect drain encode ensure fetch find flush get handle init install launch list load lookup make merge open parse persist poll prepare probe publish pull push read record refresh register reload remove render repair replay report request require resolve restore run save scan select send serve set spawn start stop subscribe sync update upgrade validate verify wait watch write'.split(' '),
)

/** `makeBrowserSupervisor` → `browser supervisor make`; a one-word name takes its package as the subject. */
const spanNameOf = ({ name, filename }) => {
  const words = (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/gu) ?? []).map(word => word.toLowerCase())
  if (words.length === 0) return undefined
  const ordered = words.length > 1 && leadingVerbs.has(words[0]) ? [...words.slice(1), words[0]] : words
  if (ordered.length > 1) return ordered.join(' ')
  const owner = /\/(?:packages|plugins|apps|tooling|verification)\/([a-z][a-z0-9-]*)\//u.exec(normalizePath(filename))?.[1] ?? 'notrecode'
  return `${owner} ${ordered[0]}`
}

/**
 * The `Effect.fn` rewrite of `const name = (…) => Effect.gen(function* () { … })`, or `undefined` when a mechanical
 * rewrite could change the meaning: a function expression (`this`), an `async` arrow, an arrow return type other than
 * `Effect.Effect<…>` (which becomes `Effect.fn.Return<…>`), a wrapped or `this`-bound `Effect.gen`, or a generator that
 * takes parameters. Type parameters move onto the generator, and Effect.fn keeps them generic.
 */
const effectFnReplacement = ({ context, name, arrow, gen }) => {
  if (arrow.type !== 'ArrowFunctionExpression' || arrow.async) return undefined
  if (gen?.type !== 'CallExpression' || gen.arguments.length !== 1) return undefined
  const body = gen.arguments[0]
  if (body.type !== 'FunctionExpression' || !body.generator || body.async || body.params.length > 0 || body.typeParameters) return undefined
  const spanName = spanNameOf({ name, filename: context.getFilename() })
  if (spanName === undefined || !spanNamePattern.test(spanName)) return undefined
  const source = context.sourceCode
  const effect = source.getText(gen.callee.object)
  const params = arrow.params.length === 0 ? '' : source.text.slice(arrow.params[0].start, arrow.params.at(-1).end)
  const arrowReturn = arrow.returnType ? /^:\s*([A-Za-z_$][\w$]*)\.Effect<([\s\S]*)>$/u.exec(source.getText(arrow.returnType)) : undefined
  if (arrow.returnType && (arrowReturn === null || arrowReturn[1] !== effect || body.returnType)) return undefined
  const returnType = arrowReturn ? `: ${effect}.fn.Return<${arrowReturn[2]}>` : body.returnType ? source.getText(body.returnType) : ''
  const typeParameters = arrow.typeParameters ? source.getText(arrow.typeParameters) : ''
  return `${effect}.fn('${spanName}')(function* ${typeParameters}(${params})${returnType} ${source.getText(body.body)})`
}

const referencesIdentifier = (node, name) => visit(node, child => child.type === 'Identifier' && child.name === name)

const catchDropsCause = fn => {
  if (!isFunctionNode(fn)) return false
  const parameter = fn.params[0]
  if (parameter === undefined) return true
  if (parameter.type !== 'Identifier') return false
  const returned = returnedExpression(fn)
  if (returned?.type === 'Identifier' && returned.name === parameter.name) return true
  return !referencesIdentifier(fn.body, parameter.name)
}

const unwrapExpression = node => {
  let current = node
  while (current?.type === 'TSAsExpression' || current?.type === 'TSSatisfiesExpression' || current?.type === 'ParenthesizedExpression') current = current.expression
  return current
}

const fallibleLifts = ['try', 'tryPromise', 'promise']
const recoveringPipeSteps = new Set([
  'catch',
  'catchCause',
  'catchTag',
  'catchTags',
  'catchIf',
  'catchReason',
  'catchReasons',
  'catchDefect',
  'ignore',
  'ignoreCause',
  'orElseSucceed',
  'retry',
  'exit',
  'result',
  'option',
  'either',
  'sandbox',
])

const isRecoveringStep = (node, context) => {
  const step = node?.type === 'CallExpression' ? node.callee : node
  if (step?.type !== 'MemberExpression') return false
  return effectNamespaceName(step.object, effectImports(context)) === 'Effect' && recoveringPipeSteps.has(memberName(step))
}

const isUncaughtFallible = (expression, context, depth = 0) => {
  const node = unwrapExpression(expression)
  if (node === undefined || node === null || depth > 3) return false
  if (isEffectCall(node, fallibleLifts, context)) return true
  if (node.type === 'Identifier') return isUncaughtFallible(declaratorInitializers(context).get(node.name), context, depth + 1)
  if (node.type === 'CallExpression' && node.callee?.type === 'Identifier') {
    const initializer = declaratorInitializers(context).get(node.callee.name)
    return isFunctionNode(initializer) && isUncaughtFallible(returnedExpression(initializer), context, depth + 1)
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && memberName(node.callee) === 'pipe') {
    if (node.arguments.some(argument => isRecoveringStep(argument, context))) return false
    return isUncaughtFallible(node.callee.object, context, depth + 1)
  }
  return false
}

const repeatingSteps = new Set(['repeat', 'forever', 'repeatOrElse'])
const spanNamePattern = /^[a-z][a-z0-9-]*(?: [a-z0-9][a-z0-9.-]*)+$/u

const staticString = node => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked
  return undefined
}

const isThenChain = node => {
  let current = unwrapExpression(node)
  while (current?.type === 'CallExpression' && current.callee?.type === 'MemberExpression') {
    if (memberName(current.callee) === 'then') return true
    current = unwrapExpression(current.callee.object)
  }
  return false
}

const repeatMessage =
  'A repeated/forever Effect stops at its first failure; recover inside the loop (Effect.catch/catchCause/ignore) or retry so the background work keeps running.'

/** `// pin: sorted` (D2 of plans/work/deterministic.md): a review pin saying every entry is in byte order. */
const pinSortedComment = comment => comment?.type === 'Line' && comment.value.trim() === 'pin: sorted'

/** The entries a pin sorts: a list's elements, or an object literal's properties. Spreads and holes have no key, so they opt out. */
const pinnedEntries = node => {
  if (node.type === 'ArrayExpression') return node.elements.some(element => element === null) ? undefined : node.elements
  if (node.type === 'ObjectExpression') return node.properties.every(property => property.type === 'Property') ? node.properties : undefined
  return undefined
}

/** The comment block that leads the statement holding `node`: the marker sits above `export const grants = [...]`, not on the literal. */
const leadingComments = (node, sourceCode) => {
  let current = node
  while (current !== undefined && current !== null) {
    const comments = sourceCode.getCommentsBefore(current)
    if (comments.length > 0) return comments
    current = current.parent
  }
  return []
}

/**
 * `notrecode/keep-effect-import-names`: ported from `effect/keep-effect-import-names` in devinjameson/effect-traits,
 * <https://github.com/devinjameson/effect-traits/blob/b85cebc/oxlint/effect/keep-effect-import-names.ts> (read at commit
 * `b85cebc`, 2026-12-12), from the trait of the same name. Provenance and license: upstream ships no LICENSE file, so
 * this port keeps the rule's behaviour only, rewritten in this plugin's style, and records the source here; ask upstream
 * for a license before copying more of its rules (research/lead-tools/effect-traits-2026-12-12.md, risk 1).
 * Why: in a file that imports Effect's `Array`, `String` or `Record`, the bare name must mean the Effect module, so the
 * native one is written `globalThis.Array`; one name never means two things two files apart.
 */
const effectSharedNames = new Set(['Array', 'BigInt', 'Boolean', 'Function', 'Iterable', 'Number', 'Record', 'RegExp', 'Request', 'String', 'Symbol'])

/** Effect's `Iterable` and `Record` are types here: a type position is out of scope (upstream reads it the same way). */
const effectTypeOnlyNames = new Set(['Iterable', 'Record'])

const isEffectModuleSource = source => typeof source === 'string' && /^effect(?:\/|$)/u.test(source)

const effectModuleOf = source => source.split('/').at(-1) ?? source

const expressionWrappers = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression'])

const isInTypePosition = node => {
  const parent = node.parent
  if (parent === undefined || parent === null) return false
  if (expressionWrappers.has(parent.type)) return false
  return parent.type.startsWith('TS')
}

const isPropertyNameNode = node => {
  const parent = node.parent
  if (parent?.type === 'MemberExpression') return parent.property === node && !parent.computed
  if (parent?.type === 'Property' || parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') return parent.key === node && !parent.computed
  return false
}

/** A local binding of that name (a parameter, a `const String = …`) is the binding's, not the global's. */
const isDeclaredInScope = (context, node, name) => {
  for (let scope = context.sourceCode.getScope(node); scope !== null && scope !== undefined; scope = scope.upper) {
    const variable = scope.set.get(name)
    if (variable !== undefined && variable.defs.length > 0) return true
  }
  return false
}

const importedNameOf = specifier => (specifier.imported.type === 'Identifier' ? specifier.imported.name : `${specifier.imported.value}`)

/** Byte order of the entry source text: the same key a reviewer reads, and the one an autofix can move without decoding it. */
const pinnedKey = (sourceCode, entry) => sourceCode.getText().slice(entry.start, entry.end).replaceAll(/\s+/gu, ' ').trim()

/**
 * `notrecode/no-barrel`: a module that forwards values from two or more modules, or a whole module with `export *`, makes
 * every importer load all of them: the deleted kernel root's 23 re-exports put 1,841 of 2,313 unit test files on every kernel module
 * (research/lead-tools/fanout/report.md, 2026-12-13). Type-only forwards load nothing and stay free. The frozen offenders and
 * their reasons live in `no-barrel.allow.json`, which only shrinks (`tooling/antislop/test/no-barrel.test.ts`).
 */
const barrelScopePattern = /\/(?:packages|plugins)\/[^/]+\/src\//u
const isBarrelScope = perFile(context => {
  const filename = normalizePath(context.getFilename())
  if (filename.includes(fixturesPath)) return true
  return barrelScopePattern.test(filename) && !testFilePattern.test(filename)
})
const allowedBarrel = filename => Object.keys(barrelAllowList.offenders).some(path => filename.endsWith(`/${path}`))

const plugin = {
  meta: { name: 'notrecode' },
  rules: {
    'no-barrel': {
      meta: { schema: [{ type: 'object', properties: { frozen: { type: 'boolean' } }, additionalProperties: false }] },
      create(context) {
        if (!isBarrelScope(context)) return {}
        const filename = normalizePath(context.getFilename())
        // `{ frozen: false }` judges the frozen files too: the shrink-only test proves each one still offends.
        if (context.options?.[0]?.frozen !== false && allowedBarrel(filename)) return {}
        const forwarded = []
        const add = (node, source) => forwarded.push({ node, source })
        return {
          ExportAllDeclaration(node) {
            if (node.exportKind === 'type') return
            add(node, node.source.value)
            context.report({
              node,
              message: `\`export * from '${node.source.value}'\` forwards a whole module: every importer of this file loads it. Import from that module (or its package subpath) where it is used (no-barrel).`,
            })
          },
          ExportNamedDeclaration(node) {
            if (node.source === null || node.source === undefined || node.exportKind === 'type') return
            if (node.specifiers.every(specifier => specifier.exportKind === 'type')) return
            add(node, node.source.value)
          },
          'Program:exit'() {
            const sources = new Set(forwarded.map(entry => entry.source))
            if (sources.size < 2) return
            context.report({
              node: forwarded[1].node,
              message: `This file forwards values from ${sources.size} modules (a barrel): every importer loads all of them. Give each module its own package subpath in \`exports\` and import it there (no-barrel).`,
            })
          },
        }
      },
    },
    'no-wall-clock-in-tests': {
      create(context) {
        if (!/(?:^|\/)test\//u.test(normalizePath(context.getFilename()))) return {}
        const report = node => context.report({ node, message: 'Use a fixed timestamp, TestClock, or a readiness signal instead of wall-clock time or fixed sleeps in tests.' })
        const nameOf = node => {
          if (node?.type === 'Identifier') return node.name
          if (node?.type !== 'MemberExpression') return undefined
          const name = node.computed ? staticString(node.property) : memberName(node)
          const owner = nameOf(node.object)
          if (owner === 'globalThis' || owner === 'global' || owner === 'window' || owner === 'self') return name
          return owner === undefined || name === undefined ? undefined : `${owner}.${name}`
        }
        const timers = new Set(['setTimeout', 'sleep', 'Bun.sleep', 'timers.setTimeout', 'timers.sleep'])
        const sleeps = new Set(['sleep'])
        const check = node => {
          const name = nameOf(node.callee)
          if (node.type === 'NewExpression') {
            if (name === 'Date' && node.arguments.length === 0) report(node)
            return
          }
          if (name === 'Date.now' || timers.has(name) || isEffectCall(node, sleeps, context) || isMemberCall(node, 'Clock', sleeps, effectImports(context))) report(node)
        }
        return { CallExpression: check, NewExpression: check }
      },
    },
    'no-stat-time-into-utimes': {
      create(context) {
        if (!/(?:^|\/)test\//u.test(normalizePath(context.getFilename()))) return {}
        const statTimes = new Set(['mtime', 'atime', 'ctime', 'birthtime', 'mtimeMs', 'atimeMs', 'ctimeMs', 'birthtimeMs'])
        const initOf = node => {
          for (let scope = context.sourceCode.getScope(node); scope !== null && scope !== undefined; scope = scope.upper) {
            const variable = scope.set.get(node.name)
            const declarator = variable?.defs[0]?.node
            if (declarator !== undefined) return declarator.type === 'VariableDeclarator' && declarator.id.type === 'Identifier' ? declarator.init : undefined
          }
          return undefined
        }
        const statCalls = new Set(['stat', 'lstat', 'fstat', 'statSync', 'lstatSync', 'fstatSync'])
        const isStatResult = (node, depth) => {
          if (node === undefined || node === null || depth > 6) return false
          if (node.type === 'Identifier') return isStatResult(initOf(node), depth + 1)
          if (node.type === 'YieldExpression' || node.type === 'AwaitExpression') return isStatResult(node.argument, depth + 1)
          if (node.type !== 'CallExpression') return false
          const name = node.callee.type === 'Identifier' ? node.callee.name : memberName(node.callee)
          return statCalls.has(name) || node.arguments.some(argument => isStatResult(argument, depth + 1))
        }
        const fromStat = (node, depth) => {
          if (node === undefined || node === null || depth > 6) return false
          if (node.type === 'MemberExpression') return (statTimes.has(memberName(node)) && isStatResult(node.object, 0)) || fromStat(node.object, depth + 1)
          if (node.type === 'Identifier') return fromStat(initOf(node), depth + 1)
          if (node.type === 'CallExpression' || node.type === 'NewExpression') return fromStat(node.callee, depth + 1) || node.arguments.some(argument => fromStat(argument, depth + 1))
          if (node.type === 'BinaryExpression') return fromStat(node.left, depth + 1) || fromStat(node.right, depth + 1)
          if (node.type === 'YieldExpression' || node.type === 'AwaitExpression') return fromStat(node.argument, depth + 1)
          return false
        }
        return {
          CallExpression(node) {
            const name = node.callee.type === 'Identifier' ? node.callee.name : memberName(node.callee)
            if (name !== 'utimes' && name !== 'utimesSync' && name !== 'lutimes') return
            const time = node.arguments.slice(1).find(argument => fromStat(argument, 0))
            if (time === undefined) return
            context.report({
              node: time,
              message:
                'utimes takes float seconds and the file system keeps whole nanoseconds, so a time read back from stat can return 1 ms off. Set a whole-second constant (`new Date(1_700_000_000_000)`) before the read instead of restoring the stat time (no-stat-time-into-utimes).',
            })
          },
        }
      },
    },
    'no-effect-unstable-import': {
      create(context) {
        const check = (node, source) => {
          if (typeof source !== 'string' || !source.startsWith('effect/unstable/')) return
          context.report({ node, message: 'effect/unstable/* does not exist in Effect 4.1; import from effect, effect/process, effect/http, effect/sql or effect/rpc.' })
        }
        return {
          ImportDeclaration(node) {
            check(node, node.source.value)
          },
          ExportNamedDeclaration(node) {
            check(node, node.source?.value)
          },
          ExportAllDeclaration(node) {
            check(node, node.source.value)
          },
          ImportExpression(node) {
            check(node, staticString(node.source))
          },
        }
      },
    },
    'require-curried-tagged-error': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || !taggedErrorCallee(node, context) || node.arguments.length === 0) return
            context.report({ node, message: 'Construct Schema.TaggedError with the curried form Schema.TaggedError<T>()("Tag", fields).' })
          },
        }
      },
    },
    'no-effect-api-promise-lift': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || !isEffectCall(node, ['promise', 'tryPromise'], context)) return
            if (!hasEffectApiCall(node.arguments[0], context)) return
            context.report({
              node,
              message: 'Do not lift an existing Effect API through Effect.promise/tryPromise; compose its Effect directly so interruption and typed failures are preserved.',
            })
          },
        }
      },
    },
    'no-try-catch-around-effect': {
      create(context) {
        return {
          TryStatement(node) {
            if (!isOwnedEffectSource(context) || node.handler === null) return
            if (!visit(node.block, child => isRun(child, context) || (child.type === 'YieldExpression' && child.delegate), { crossFunctions: false })) return
            context.report({ node, message: 'Do not use try/catch to handle an Effect failure; compose with Effect.catch/catchTag and keep the failure typed.' })
          },
        }
      },
    },
    'no-raw-error-in-effect': {
      create(context) {
        return {
          NewExpression(node) {
            if (!isOwnedEffectSource(context) || node.callee?.type !== 'Identifier' || node.callee.name !== 'Error') return
            if (!insideEffectProgram(node, context) || insideEffectTryBody(node, context)) return
            context.report({ node, message: 'Avoid ad-hoc new Error inside an Effect; use a Schema.TaggedError with a hint so failures stay typed and say how to recover.' })
          },
        }
      },
    },
    'no-module-state': {
      create(context) {
        if (!isHotPluginSource(context)) return {}
        const check = statement => {
          const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
          if (declaration?.type !== 'VariableDeclaration') return
          for (const declarator of declaration.declarations) {
            const held = mutableModuleState(declaration.kind, declarator)
            if (held === undefined) continue
            context.report({
              node: declarator,
              message: `This module holds ${held}: \`notre serve\` reloads a built-in plugin by importing its files afresh, so the reloaded copy starts it over while the copy loaded at boot keeps the old one. Hold it in \`processState({ key, make })\` from @notrecode/kernel/process-state, or in a service; a cache a fresh copy may rebuild, or a file that runs in its own child process, says so in an oxlint-disable comment.`,
            })
          }
        }
        return { Program: program => program.body.forEach(check) }
      },
    },
    'no-unscoped-timer': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || node.callee?.type !== 'Identifier' || !['setTimeout', 'setInterval'].includes(node.callee.name)) return
            if (!insideEffectProgram(node, context) || insideEffectResourceScope(node, context)) return
            context.report({
              node,
              message:
                'Timers inside Effect programs escape interruption and TestClock; use Effect.sleep/Schedule/Clock, or pair Effect.acquireRelease with its clearTimeout/clearInterval release.',
            })
          },
        }
      },
    },
    'no-cause-dropping-catch': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || !isEffectCall(node, ['try', 'tryPromise'], context)) return
            const handler = objectProperty(node.arguments[0], 'catch')?.value
            if (!catchDropsCause(handler)) return
            context.report({
              node: handler,
              message: 'This Effect.try/tryPromise catch drops or leaks the raw cause; map it into a Schema.TaggedError carrying the cause (or its message) and a hint.',
            })
          },
        }
      },
    },
    'no-gen-inside-fn': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || !isEffectCall(node.callee, ['fn'], context)) return
            const body = node.arguments[0]
            if (!isEffectCall(unwrapExpression(returnedExpression(body)), ['gen'], context)) return
            context.report({ node: body, message: 'Effect.fn already runs a generator; pass function* (params) { … } directly instead of wrapping Effect.gen in an arrow.' })
          },
        }
      },
    },
    'no-effect-gen-arrow': {
      meta: { fixable: 'code' },
      create(context) {
        return {
          VariableDeclarator(node) {
            if (!isNamedUnitSource(context) || node.id.type !== 'Identifier' || !isFunctionNode(node.init)) return
            const owner = node.parent?.parent
            if (owner?.type !== 'Program' && owner?.type !== 'ExportNamedDeclaration') return
            const returned = returnedExpression(node.init)
            if (!isEffectCall(unwrapExpression(returned), ['gen'], context)) return
            const replacement = effectFnReplacement({ context, name: node.id.name, arrow: node.init, gen: returned })
            context.report({
              node: node.id,
              message: `\`${node.id.name}\` is a named effect written as an arrow returning Effect.gen, so a trace cannot name it: write \`Effect.fn('<subject> <verb>')(function* (…) { … })\` (Effect.fnUntraced only on a hot pure path).`,
              ...(replacement === undefined ? {} : { fix: fixer => fixer.replaceText(node.init, replacement) }),
            })
          },
        }
      },
    },
    'no-inline-schema-decode': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || node.callee?.type !== 'MemberExpression') return
            if (!schemaCodecMethod.test(memberName(node.callee) ?? '')) return
            const imports = effectImports(context)
            if (!isSchemaObject(node.callee.object, imports)) return
            const schema = unwrapExpression(node.arguments[0])
            if (schema?.type !== 'CallExpression' || schema.callee?.type !== 'MemberExpression') return
            const constructor = memberName(schema.callee)
            if (constructor === undefined || !/^[A-Z]/u.test(constructor) || !isSchemaObject(schema.callee.object, imports)) return
            const fn = enclosingFunction(node)
            if (fn === undefined) return
            const bound = boundInFunction(fn)
            if (visit(schema, child => child.type === 'Identifier' && bound.has(child.name) && !isPropertyKey(child))) return
            context.report({
              node,
              message: `\`Schema.${constructor}(…)\` built inside a function body is compiled on every call: hoist it to a module constant next to the function (leave it inline only when it closes over a per-call value).`,
            })
          },
        }
      },
    },
    'no-repeat-over-uncaught-effect': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context)) return
            if (isEffectCall(node, [...repeatingSteps], context) && node.arguments.length > 0 && isUncaughtFallible(node.arguments[0], context)) {
              context.report({ node, message: repeatMessage })
              return
            }
            if (node.callee?.type !== 'MemberExpression' || memberName(node.callee) !== 'pipe') return
            const repeatIndex = node.arguments.findIndex(argument => {
              const step = argument?.type === 'CallExpression' ? argument.callee : argument
              return step?.type === 'MemberExpression' && effectNamespaceName(step.object, effectImports(context)) === 'Effect' && repeatingSteps.has(memberName(step))
            })
            if (repeatIndex === -1) return
            if (node.arguments.slice(0, repeatIndex).some(argument => isRecoveringStep(argument, context))) return
            if (!isUncaughtFallible(node.callee.object, context)) return
            context.report({ node, message: repeatMessage })
          },
        }
      },
    },
    'no-void-then': {
      create(context) {
        return {
          UnaryExpression(node) {
            if (node.operator !== 'void' || !importsEffect(context) || testFilePattern.test(normalizePath(context.getFilename()))) return
            if (!isThenChain(node.argument)) return
            context.report({ node, message: 'Do not fire and forget a Promise chain with void p.then(…); fork the work as an Effect in the owning scope (Effect.forkScoped / FiberMap).' })
          },
        }
      },
    },
    'effect-span-name-format': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedEffectSource(context) || !isEffectCall(node, ['fn', 'withSpan'], context)) return
            const name = node.arguments
              .slice(0, 2)
              .map(staticString)
              .find(value => value !== undefined)
            if (name === undefined || spanNamePattern.test(name)) return
            context.report({
              node,
              message: `Span name '${name}' must read '<subject> <verb>': lowercase words separated by single spaces, for example 'jj run' or 'memory notes list'.`,
            })
          },
        }
      },
    },
    'no-compat-name': {
      create(context) {
        if (!isOwnedSource(context)) return {}
        const filename = normalizePath(context.getFilename())
        if (Object.keys(compatAllowList.offenders).some(path => filename.endsWith(`/${path}`))) return {}
        const check = id => {
          if (id?.type !== 'Identifier' || !/legacy|back(?:ward)?compat|deprecated/iu.test(id.name)) return
          context.report({
            node: id,
            message: `\`${id.name}\` names a compatibility path: notrecode is pre-release, so migrate every caller and delete the old path (AGENTS.md "Pre-release"). An external format is named for what it reads.`,
          })
        }
        return {
          VariableDeclarator: node => check(node.id),
          FunctionDeclaration: node => check(node.id),
          ClassDeclaration: node => check(node.id),
          TSTypeAliasDeclaration: node => check(node.id),
          TSInterfaceDeclaration: node => check(node.id),
        }
      },
    },
    'no-direct-json-parse': {
      create(context) {
        return {
          CallExpression(node) {
            if (!isOwnedSource(context) || node.callee?.type !== 'MemberExpression') return
            if (node.callee.object?.type !== 'Identifier' || node.callee.object.name !== 'JSON' || memberName(node.callee) !== 'parse') return
            context.report({ node, message: 'Decode JSON once at the boundary with Schema.fromJsonString(<Schema>) instead of JSON.parse, so a bad payload fails typed instead of flowing on as any.' })
          },
        }
      },
    },
    'no-raw-response-json-assertion': {
      create(context) {
        return {
          TSAsExpression(node) {
            if (!isOwnedSource(context)) return
            const inner = unwrapExpression(node.expression)
            const call = inner?.type === 'AwaitExpression' ? unwrapExpression(inner.argument) : undefined
            if (call?.type !== 'CallExpression' || call.callee?.type !== 'MemberExpression' || memberName(call.callee) !== 'json') return
            context.report({ node, message: 'Decode response JSON with a Schema instead of asserting its raw type.' })
          },
        }
      },
    },
    'no-database-row-spread': {
      create(context) {
        return {
          ReturnStatement(node) {
            if (!isOwnedSource(context)) return
            const returned = unwrapExpression(node.argument)
            if (returned?.type !== 'ObjectExpression' || returned.properties[0]?.type !== 'SpreadElement') return
            const spread = returned.properties[0].argument
            if (spread?.type !== 'Identifier' || !/^(row|record|rows?|raw|data|payload|body|input|params)$/iu.test(spread.name)) return
            context.report({ node, message: 'Do not spread a database row or caller-controlled record into an output; enumerate the fields that cross the boundary.' })
          },
        }
      },
    },
    'no-deeply-nested-ternary': {
      create(context) {
        const depth = node => (node?.type === 'ConditionalExpression' ? 1 + depth(unwrapExpression(node.alternate)) : 0)
        return {
          ConditionalExpression(node) {
            if (!isOwnedSource(context)) return
            const parent = node.parent?.type === 'ParenthesizedExpression' ? node.parent.parent : node.parent
            if (parent?.type === 'ConditionalExpression' && unwrapExpression(parent.alternate) === node) return
            if (depth(node) < 3) return
            context.report({ node, message: 'Replace three-or-more-level cascading ternaries with a lookup Record, a switch or early returns.' })
          },
        }
      },
    },
    'no-secure-context-api': {
      create(context) {
        const report = node =>
          context.report({
            node,
            message:
              'crypto.randomUUID, crypto.subtle and navigator.clipboard exist only in a secure context: they are missing when the web UI is opened over plain HTTP from a phone or LAN address. Use a fallback (crypto.getRandomValues) or a guarded helper.',
          })
        return {
          MemberExpression(node) {
            if (!isBrowserSource(context)) return
            const name = memberName(node)
            const object = node.object?.type === 'MemberExpression' ? memberName(node.object) : node.object?.type === 'Identifier' ? node.object.name : undefined
            if (object === 'crypto' && (name === 'randomUUID' || name === 'subtle')) report(node)
            if (object === 'navigator' && name === 'clipboard') report(node)
          },
        }
      },
    },
    /**
     * A component with no state gives its Model `Schema.Null` and has `init` return `null`: `Schema.Struct({})` types
     * the Model as `{}`, which accepts any value but `null` and `undefined`, so it checks nothing.
     * Source: effect-traits `oxlint/effect-ui/use-null-for-a-model-without-state.ts` at `b85cebc`
     * (https://github.com/devinjameson/effect-traits/blob/b85cebc/oxlint/effect-ui/use-null-for-a-model-without-state.ts).
     * License: the upstream repository ships no LICENSE file (research note
     * `research/lead-tools/effect-traits-2026-12-12.md` §6.1), so this is a reimplementation on notrecode's own AST helpers, not
     * a verbatim copy, and it reports the same shape the upstream rule reports.
     */
    'use-null-for-a-model-without-state': {
      create(context) {
        const check = property => {
          const key = property.computed ? staticString(property.key) : property.key?.type === 'Identifier' ? property.key.name : undefined
          if (key !== 'model') return
          const model = property.value
          if (model.type !== 'CallExpression' || model.callee.type !== 'MemberExpression' || memberName(model.callee) !== 'Struct') return
          const [fields, ...rest] = model.arguments
          if (rest.length > 0 || fields?.type !== 'ObjectExpression' || fields.properties.length > 0) return
          context.report({
            node: model,
            message:
              'A component without state has `model: Schema.Null` and `init` returning `null`, not `Schema.Struct({})`: `{}` accepts any value, so it checks nothing (use-null-for-a-model-without-state).',
          })
        }
        return {
          ObjectExpression(node) {
            for (const property of node.properties) if (property.type === 'Property') check(property)
          },
        }
      },
    },
    'keep-effect-import-names': {
      create(context) {
        const importedFromEffect = new Set()
        return {
          Program(program) {
            for (const statement of program.body) {
              if (statement.type !== 'ImportDeclaration' || !isEffectModuleSource(statement.source.value)) continue
              for (const specifier of statement.specifiers) {
                if (specifier.type === 'ImportSpecifier') importedFromEffect.add(importedNameOf(specifier))
                else if (specifier.type === 'ImportNamespaceSpecifier') importedFromEffect.add(effectModuleOf(statement.source.value))
              }
            }
          },
          ImportDeclaration(node) {
            const source = node.source.value
            if (!isEffectModuleSource(source)) return
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier') {
                const name = importedNameOf(specifier)
                if (!effectSharedNames.has(name) || specifier.local.name === name) continue
                context.report({
                  node: specifier,
                  message: `Import Effect's \`${name}\` as \`${name}\`, not \`${specifier.local.name}\`: write the native one as \`globalThis.${name}\` (keep-effect-import-names).`,
                })
              } else if (specifier.type === 'ImportNamespaceSpecifier') {
                const name = effectModuleOf(source)
                if (!effectSharedNames.has(name) || specifier.local.name === name) continue
                context.report({
                  node: specifier,
                  message: `Import "${source}" as \`${name}\`, not \`${specifier.local.name}\`: write the native one as \`globalThis.${name}\` (keep-effect-import-names).`,
                })
              }
            }
          },
          Identifier(node) {
            if (!importedFromEffect.has(node.name) || effectTypeOnlyNames.has(node.name)) return
            if (isInTypePosition(node) || isPropertyNameNode(node)) return
            if (node.parent?.type === 'ImportSpecifier' || node.parent?.type === 'ImportNamespaceSpecifier') return
            if (isDeclaredInScope(context, node, node.name)) return
            context.report({ node, message: `This file imports Effect's \`${node.name}\`, so write the native one as \`globalThis.${node.name}\` (keep-effect-import-names).` })
          },
        }
      },
    },
    'dispatch-unions-exhaustively': {
      create(context) {
        return {
          SwitchStatement(node) {
            if (!isOwnedSource(context)) return
            const discriminant = unwrapExpression(node.discriminant)
            if (discriminant?.type !== 'MemberExpression') return
            const tag = discriminant.computed ? staticString(discriminant.property) : memberName(discriminant)
            if (tag !== '_tag') return
            const tagText = context.sourceCode.getText(discriminant)
            context.report({
              node,
              message: `\`switch (${tagText})\` dispatches a tagged union by hand: give it the union's own matcher (Match.valueTags) or a handler record, so a new tag cannot fall through unnoticed.`,
            })
          },
        }
      },
    },
    'no-user-filesystem-literals': {
      create(context) {
        const filename = normalizePath(context.getFilename())
        // A test writes its own scratch home, and a bench harness reads one it made: nothing there is a default a person
        // inherits. The one resolver is where the names are allowed to live; every other file goes through it.
        if (testFilePattern.test(filename) || /(?:^|\/)(?:test|tests|bench)\//u.test(filename)) return {}
        if (filename.endsWith('/packages/runtime-contracts/src/installation-directories.ts')) return {}
        // Screenshot scene data: a made-up persona's folder, drawn in a capture, never resolved or read. The demo path is
        // the point of the scene, so a placeholder would make the picture show something the product cannot print.
        if (/(?:^|\/)ui\/scenes\.ts$/u.test(filename)) return {}
        const forbidden = [
          { pattern: /~\/\.dsh(?![\w-])/gu, what: "another harness's home (`~/.dsh`)" },
          { pattern: /\/Users\/[A-Za-z0-9._-]+/gu, what: 'one machine\'s home (`/Users/<name>`)' },
          { pattern: /\/home\/[A-Za-z0-9._-]+/gu, what: "one machine's home (`/home/<name>`)" },
        ]
        return {
          Program(node) {
            const text = context.sourceCode.getText()
            for (const each of forbidden) {
              for (const match of text.matchAll(each.pattern)) {
                const line = text.slice(0, match.index).split('\n').length
                context.report({
                  node,
                  message: `${each.what} is a user-filesystem assumption: a default must resolve through @notrecode/runtime-contracts/installation-directories (env var first, then the platform layout), a harness home through its documented variable, and a document uses <home>. Line ${line}.`,
                })
              }
            }
          },
        }
      },
    },
    'sorted-pin': {
      meta: { fixable: 'code' },
      create(context) {
        const sourceCode = context.sourceCode
        const check = node => {
          const entries = pinnedEntries(node)
          if (entries === undefined || entries.length < 2) return
          const marker = leadingComments(node, sourceCode).at(-1)
          if (!pinSortedComment(marker)) return
          const keys = entries.map(entry => pinnedKey(sourceCode, entry))
          const outOfOrder = keys.findIndex((key, index) => index > 0 && key < keys[index - 1])
          if (outOfOrder < 0) return
          const current = keys[outOfOrder]
          const previous = keys[outOfOrder - 1]
          const fix = sorter(sourceCode, entries, keys, marker)
          context.report({
            node: entries[outOfOrder],
            message: `A list marked \`// pin: sorted\` is not in byte order: ${current} comes before ${previous}. Move ${current} into place instead of dropping an entry, and drop the marker only if the order carries a reason.`,
            ...(fix === undefined ? {} : { fix }),
          })
        }
        return { ArrayExpression: check, ObjectExpression: check }
      },
    },
  },
}

/**
 * The reorder an autofix applies, or `undefined` when moving an entry would leave a comment explaining the wrong entry.
 * Entries are permuted into the gaps they already sit in, so indentation, quotes and trailing commas stay put.
 */
const sorter = (sourceCode, entries, keys, marker) => {
  const text = sourceCode.getText()
  const raw = entries.map(entry => text.slice(entry.start, entry.end))
  const first = entries[0]
  const last = entries[entries.length - 1]
  if (raw.some(entry => entry.includes('\n'))) return undefined
  if (sourceCode.getAllComments().some(comment => comment.start > marker.end && comment.end <= last.end)) return undefined
  const gaps = entries.slice(1).map((entry, index) => text.slice(entries[index].end, entry.start))
  const order = entries.map((_, index) => index).sort((left, right) => (keys[left] < keys[right] ? -1 : keys[left] > keys[right] ? 1 : 0))
  const sorted = order.map((index, position) => (position === 0 ? '' : gaps[position - 1]) + raw[index]).join('')
  return fixer => fixer.replaceTextRange([first.start, last.end], sorted)
}

export default plugin
