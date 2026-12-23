import { type Node, Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

/**
 * A layer that reads its panel's params (`IslandParams`, `islandParams(...)`) is provided with `{ local: true }`.
 * `Component.provide` builds a Layer passed as a value once and shares it between the instances that resolve from it,
 * so a second panel of the same kind reads the first one's params: "Open in Questions" on a thread beside an open
 * unscoped Questions tab opened unscoped (2026-12-09), two thread meters drew the first thread's figures.
 *
 * The check reads each module's top-level declarations: one whose source reads the params is a reader, and a provide
 * that names a reader, in the same module or through a relative import, must pass `local: true`. A provide by a
 * function of props or a keyed provide already builds per instance.
 */

/** A read of the params, once the host's own provides (`Layer.succeed(IslandParams, …)`, `IslandParams.of`) are set aside. */
const readsParams = (source: string) =>
  /\bIslandParams\b|\bislandParams\(/u.test(
    source
      .replaceAll(/\b(?:Layer\.succeed|provideService)\(\s*IslandParams\b/gu, '')
      .replaceAll(/\bIslandParams\.of\b/gu, '')
      .replaceAll(/import[^;]*from\s*'[^']*'/gu, ''),
  )

interface Module {
  /** Top-level names whose declaration reads the params. */
  readonly readers: ReadonlySet<string>
  /** Local name → [relative specifier, imported name]. */
  readonly imports: ReadonlyMap<string, readonly [string, string]>
  /** Top-level variable name → its initializer, to follow `Component.provide(commandLayers)`. */
  readonly variables: ReadonlyMap<string, Node>
  readonly provides: ReadonlyArray<{ readonly at: number; readonly layers: Node }>
}

/** The names a node's source mentions: enough to follow a provide to its layers, its variables and its imports. */
const identifiersIn = (text: string, node: Node): ReadonlyArray<string> => text.slice(node.start, node.end).match(/[A-Za-z_$][\w$]*/gu) ?? []

const isLocalOption = (node: Node | undefined) =>
  node?.type === 'ObjectExpression' &&
  node.properties.some(
    property =>
      property.type === 'Property' &&
      property.key.type === 'Identifier' &&
      property.key.name === 'local' &&
      property.value.type === 'Literal' &&
      property.value.value === true,
  )

const perInstance = (layers: Node) =>
  layers.type === 'ArrowFunctionExpression' ||
  layers.type === 'FunctionExpression' ||
  (layers.type === 'ObjectExpression' &&
    layers.properties.some(property => property.type === 'Property' && property.key.type === 'Identifier' && property.key.name === 'key'))

interface IslandFact {
  /** Top-level names whose declaration reads the params. */
  readonly readers: ReadonlyArray<string>
  /** Each provide shared between instances: whether its layers name a reader here, and the relative imports they reach. */
  readonly provides: ReadonlyArray<{
    readonly line: number
    readonly reads: boolean
    readonly imports: ReadonlyArray<{ readonly specifier: string; readonly name: string }>
  }>
}

const parseModule = ({ path, text }: TreeFile): Module => {
  const program = parseOnce(path, text).program
  const readers = new Set<string>()
  const imports = new Map<string, readonly [string, string]>()
  const variables = new Map<string, Node>()
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration' ? statement.declaration : statement
    if (declaration === null || declaration === undefined) continue
    if (declaration.type === 'ImportDeclaration' && declaration.source.value.startsWith('.'))
      for (const specifier of declaration.specifiers)
        if (specifier.type === 'ImportSpecifier')
          imports.set(specifier.local.name, [
            declaration.source.value,
            specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value,
          ])
    const reads = readsParams(text.slice(declaration.start, declaration.end))
    if (declaration.type === 'ClassDeclaration' && declaration.id !== null && reads) readers.add(declaration.id.name)
    if (declaration.type === 'FunctionDeclaration' && declaration.id !== null && reads) readers.add(declaration.id.name)
    if (declaration.type === 'VariableDeclaration')
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== 'Identifier' || declarator.init === null) continue
        variables.set(declarator.id.name, declarator.init)
        if (readsParams(text.slice(declarator.init.start, declarator.init.end))) readers.add(declarator.id.name)
      }
  }
  // The service tag is what a host provides, not a layer that reads it.
  readers.delete('IslandParams')
  const provides: Array<{ at: number; layers: Node }> = []
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier' || callee.property.name !== 'provide') return
      const object = callee.object
      const named =
        object.type === 'Identifier' ? object.name : object.type === 'MemberExpression' && object.property.type === 'Identifier' ? object.property.name : ''
      if (named !== 'Component') return
      const [first, second, third] = node.arguments
      if (first === undefined || first.type === 'SpreadElement') return
      // Curried `provide(layers, options?)`, or `provide(component, layers, options?)`.
      const curried = second === undefined || second.type === 'ObjectExpression'
      const layers = curried ? first : second
      if (layers === undefined || layers.type === 'SpreadElement') return
      if (isLocalOption(curried ? second : third) || perInstance(layers)) return
      provides.push({ at: node.start, layers })
    },
  }).visit(program)
  return { readers, imports, variables, provides }
}

const islandFact = (file: TreeFile): IslandFact | undefined => {
  if (!file.text.includes('provide(') && !/\bIslandParams\b|\bislandParams\(/u.test(file.text)) return undefined
  const module = parseModule(file)
  const lineOf = lineReader(file.text)
  const provides = module.provides.map(provide => {
    const seen = new Set<string>()
    const pending = [...identifiersIn(file.text, provide.layers)]
    const imports: Array<{ readonly specifier: string; readonly name: string }> = []
    let reads = false
    for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
      if (seen.has(name)) continue
      seen.add(name)
      if (module.readers.has(name)) reads = true
      const imported = module.imports.get(name)
      if (imported !== undefined) imports.push({ specifier: imported[0], name: imported[1] })
      const init = module.variables.get(name)
      if (init !== undefined) pending.push(...identifiersIn(file.text, init))
    }
    return { line: lineOf(provide.at), reads, imports }
  })
  return module.readers.size === 0 && provides.length === 0 ? undefined : { readers: [...module.readers], provides }
}

export const islandParams = treeRule({
  id: 'island-params',
  reads: path =>
    /^(?:apps\/web\/src|plugins\/[^/]+\/(?:src|ui)|packages\/[^/]+\/src)\/.*\.(?:ts|js)$/u.test(path) && !path.endsWith('.d.ts') && !path.endsWith('.gen.ts'),
  scan: islandFact,
})

/** `Component.provide` calls that share a params-reading layer between instances, as `file:line`. */
export const sharedReaders = (facts: ReadonlyMap<string, IslandFact>): ReadonlyArray<string> => {
  const resolve = (from: string, specifier: string) => new URL(specifier, `file:///${from}`).pathname.slice(1)
  return [...facts].flatMap(([file, fact]) =>
    fact.provides
      .filter(provide => provide.reads || provide.imports.some(entry => facts.get(resolve(file, entry.specifier))?.readers.includes(entry.name) === true))
      .map(provide => `${file}:${provide.line}`),
  )
}
