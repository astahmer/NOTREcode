import { Visitor } from 'oxc-parser'
import { parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

const isSource = (path: string) => /\.tsx?$/u.test(path) && !path.endsWith('.d.ts')

/** Every string literal one file writes but its import sources: what G2 and G8 look for names in. */
const stringLiterals = (file: TreeFile): ReadonlyArray<string> => {
  const sources = new Set<number>()
  const literals: Array<{ readonly start: number; readonly value: string }> = []
  new Visitor({
    ImportDeclaration: node => void sources.add(node.source.start),
    ExportNamedDeclaration: node => void (node.source === null ? undefined : sources.add(node.source.start)),
    ExportAllDeclaration: node => void sources.add(node.source.start),
    ImportExpression: node => void sources.add(node.source.start),
    Literal: node => {
      if (typeof node.value === 'string') literals.push({ start: node.start, value: node.value })
    },
  }).visit(parseOnce(file.path, file.text).program)
  return literals.filter(literal => !sources.has(literal.start)).map(literal => literal.value)
}

const literals = (options: { readonly id: string; readonly reads: (path: string) => boolean }) =>
  treeRule({
    ...options,
    scan: file => {
      const found = stringLiterals(file)
      return found.length === 0 ? undefined : found
    },
  })

/** G2 */
export const appLiterals = literals({
  id: 'app-literals',
  reads: path => /^apps\/[^/]+\/src\//u.test(path) && isSource(path) && !path.endsWith('.gen.ts'),
})

/** G16: what a library writes, generated tables apart. */
export const packageLiterals = literals({
  id: 'package-literals',
  reads: path => /^packages\/[^/]+\/src\//u.test(path) && isSource(path) && !path.endsWith('.gen.ts') && !path.includes('/generated/'),
})

/**
 * The names one file uses as plugin ids: a key of the built-in configuration, a test of what is on, a `plugin:` field, and
 * every string of a list of two or more. A list of other words is found too: the guard keeps the ids of real plugins.
 */
const pluginIdUses = (text: string): ReadonlyArray<ReadonlyArray<string>> => {
  const code = text.replaceAll(/\/\*[\s\S]*?\*\//gu, '').replaceAll(/^\s*\/\/.*$/gmu, '')
  const single = [
    /\b(?:builtins?|configs)(?:\?\.)?\[['"]([\w-]+)['"]\]/gu,
    /\b(?:builtins?|configs)\??\.([a-z][a-z0-9]*)\b(?!\()/gu,
    /\b\w*(?:[pP]lugins?|[bB]uiltins?|[eE]nabled)\w*\.(?:has|includes|get)\(['"]([\w-]+)['"]\)/gu,
    /\bplugin(?::|\s*[!=]==)\s*['"]([\w-]+)['"]/gu,
  ].flatMap(pattern => [...code.matchAll(pattern)].map(match => [match[1] ?? '']))
  const lists = [...code.matchAll(/\[\s*((?:['"][\w-]+['"]\s*,\s*)+(?:['"][\w-]+['"]\s*,?\s*)?)\]/gu)].map(match =>
    [...(match[1] ?? '').matchAll(/['"]([\w-]+)['"]/gu)].map(name => name[1] ?? ''),
  )
  return [...single, ...lists.filter(list => list.length > 1)]
}

/** G21 */
export const pluginIds = treeRule({
  id: 'plugin-id-uses',
  reads: path => /^(?:apps|packages)\/[^/]+\/src\//u.test(path) && isSource(path) && !path.endsWith('.gen.ts') && !path.includes('/generated/'),
  scan: file => {
    const found = pluginIdUses(file.text)
    return found.length === 0 ? undefined : found
  },
})

/** G21: the ids the built-in entries declare, which differ from the package's name for some (`tools` is `tools-core`). */
export const builtinIds = treeRule({
  id: 'builtin-ids',
  reads: path => /^plugins\/[^/]+\/src\/[\w-]*builtins?\.ts$/u.test(path),
  scan: file => {
    const found = [...file.text.matchAll(/^\s*id:\s*['"]([\w-]+)['"],\n\s*description:/gmu)].map(match => match[1] ?? '')
    return found.length === 0 ? undefined : found
  },
})

/** G8: the core exposure tables, which name no plugin operation id. */
export const coreExposure = literals({ id: 'exposure-ids', reads: path => path === 'packages/runtime-contracts/src/exposure-groups.ts' })

/** The operation ids a plugin defines (`defineOperation({ id: 'nextPrompt.read'`). */
export const operationIds = treeRule({
  id: 'operation-ids',
  reads: path => path.startsWith('plugins/') && path.includes('/src/') && isSource(path),
  scan: file => {
    const found = [...file.text.matchAll(/defineOperation\(\s*\{\s*id:\s*['"]([^'"]+)['"]/gu)].map(match => match[1] ?? '')
    return found.length === 0 ? undefined : found
  },
})

const counted = (options: { readonly id: string; readonly reads: (path: string) => boolean; readonly count: (text: string) => number }) =>
  treeRule({
    id: options.id,
    reads: options.reads,
    scan: file => {
      const count = options.count(file.text)
      return count === 0 ? undefined : count
    },
  })

/** G5, second half */
export const frameSources = counted({
  id: 'no-frame-source',
  reads: operationIds.reads,
  count: text => [...text.matchAll(/_tag:\s*['"]Frame['"]/gu)].length,
})

/** G14 */
export const systemBoots = counted({
  id: 'system-boots',
  reads: path => path.startsWith('apps/web/test/') && isSource(path),
  count: text => [...text.matchAll(/\b(?:openSession|startServe)\(|\bchromium\.launch\(/gu)].length,
})

/** G17 */
export const directPictures = counted({
  id: 'direct-pictures',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/test\//u.test(path) && isSource(path),
  count: text => [...text.matchAll(/\.screenshot\(/gu)].length,
})

/** G10: the comment-only line runs of one file longer than `limit`, as their first line numbers. */
const longCommentBlocks = (options: { readonly text: string; readonly limit: number }): ReadonlyArray<number> => {
  const found: Array<number> = []
  let inBlock = false
  let runStart = 0
  let runLength = 0
  const close = () => {
    if (runLength > options.limit) found.push(runStart)
    runLength = 0
  }
  options.text.split('\n').forEach((raw, index) => {
    const line = raw.trim()
    const comment = inBlock || line.startsWith('//') || line.startsWith('/*')
    if (line.startsWith('/*')) inBlock = !line.includes('*/', 2)
    else if (inBlock && line.includes('*/')) inBlock = false
    if (!comment || line === '') return close()
    if (runLength === 0) runStart = index + 1
    runLength++
  })
  close()
  return found
}

/** G10 */
export const commentBlocks = counted({
  id: 'comment-blocks',
  reads: path => /^(?:apps|packages|plugins|tooling)\/[^/]+\/src\//u.test(path) && isSource(path),
  count: text => longCommentBlocks({ text, limit: 40 }).length,
})

export class CompositionScan {
  static readonly stringLiterals = stringLiterals
  static readonly longCommentBlocks = longCommentBlocks
  static readonly pluginIdUses = pluginIdUses
}
