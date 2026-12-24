import { type Argument, type Expression, Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

const some = <Item>(found: ReadonlyArray<Item>) => (found.length === 0 ? undefined : found)

/**
 * One word per concept (owner 2026-12-18: "ensure we always use the same vocabulary/terminology for the same
 * concepts/features; should be a golden rule"). The words come from `PRINCIPLES.md` § One word per concept: every term
 * in backticks in its **Never** column is refused in what a person or an agent reads. That is any text of two words or
 * more, wherever the source writes it (a label a condition picks or a function builds is one too), and a single word
 * where it is shown: a `children` text, a label attribute, an announcement, and the value of a `title`, `label`,
 * `description`, `text`, `body`, `placeholder`, `summary`, `reason`, `hint` or `message` key. `keywords` is not read:
 * search may list a synonym so the other word still finds the feature. Nor is the name of an `Effect.fn`, which only a
 * trace shows, nor a span in backticks, a field or command name: the contract's word rather than the label's.
 */
const labelKeys = new Set(['title', 'label', 'description', 'text', 'body', 'placeholder', 'summary', 'reason', 'hint', 'message'])
const labelAttributes = new Set(['aria-label', 'title', 'data-tip', 'placeholder', 'alt'])

const textOf = (node: Argument | Expression | null | undefined): string | undefined => {
  if (node === undefined || node === null) return undefined
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type === 'TemplateLiteral') return node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join(' ')
  if (node.type === 'ArrayExpression') return node.elements.map(element => (element?.type === 'SpreadElement' ? undefined : textOf(element)) ?? '').join(' ')
  return undefined
}

/** Whether a text is prose, two words or more: a lone word may be an id, a tag or a key, and is read only where it is shown. */
const isProse = (text: string) => /\p{L}\S*\s+\S*\p{L}/u.test(text)

const labelsOf = (file: TreeFile): ReadonlyArray<string> => {
  const labels = new Set<string>()
  const unread: Array<{ readonly start: number; readonly end: number }> = []
  const prose: Array<{ readonly start: number; readonly text: string }> = []
  const push = (text: string | undefined) => {
    if (text !== undefined && text.trim() !== '') labels.add(text)
  }
  const pushProse = (node: Expression) => {
    const text = textOf(node)
    if (text !== undefined && isProse(text)) prose.push({ start: node.start, text })
  }
  new Visitor({
    CallExpression(node) {
      const callee = node.callee
      const name = callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : undefined
      if (name === 'children') for (const argument of node.arguments) push(textOf(argument))
      if (name === 'attr' && labelAttributes.has(textOf(node.arguments[0]) ?? '')) push(textOf(node.arguments[1]))
      if (callee.type === 'Identifier' && callee.name === 'announce') push(textOf(node.arguments[0]))
      const first = node.arguments[0]
      if (name === 'fn' && first !== undefined) unread.push(first)
    },
    Literal: pushProse,
    TemplateLiteral: pushProse,
    Property(node) {
      const key = node.key.type === 'Identifier' ? node.key.name : node.key.type === 'Literal' ? String(node.key.value) : undefined
      if (key === 'keywords') unread.push(node.value)
      const value = node.value
      const isText = value.type === 'Literal' || value.type === 'TemplateLiteral' || value.type === 'ArrayExpression'
      if (key !== undefined && labelKeys.has(key) && isText) push(textOf(value))
    },
  }).visit(parseOnce(file.path, file.text).program)
  for (const { start, text } of prose) if (!unread.some(range => start >= range.start && start < range.end)) push(text)

  return [...labels]
}

/** Every label a source writes; the words PRINCIPLES.md bans are matched against them on each run. */
export const labels = treeRule({
  id: 'labels',
  reads: path => /^(?:apps\/[^/]+\/src|packages\/[^/]+\/src|plugins\/[^/]+\/(?:src|ui))\/.*\.ts$/u.test(path) && !/\.(?:test|gen|d)\.ts$/u.test(path),
  scan: file => some(labelsOf(file)),
})

/**
 * One tooltip system on the page: a hint is `data-tip` (`src/web/shell/tips.ts`), which shows after macOS's and VS Code's
 * 650 ms rest and at once while the pointer moves between tipped controls. A native `title` waits the browser's own
 * second or so, draws the operating system's bubble and doubles a `data-tip` bubble where both are set.
 */
const titleCalls = (file: TreeFile): ReadonlyArray<number> => {
  const found: Array<number> = []
  const isTitle = (node: Argument | undefined): boolean =>
    (node?.type === 'Literal' && node.value === 'title') || (node?.type === 'ConditionalExpression' && (isTitle(node.consequent) || isTitle(node.alternate)))
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return
      const name = callee.property.name
      if ((name === 'attr' || name === 'setAttribute') && isTitle(node.arguments[0])) found.push(node.start)
      const first = node.arguments[0]
      if (name === 'attrs' && first?.type === 'ObjectExpression')
        for (const property of first.properties)
          if (property.type === 'Property' && !property.computed && property.key.type === 'Identifier' && property.key.name === 'title')
            found.push(property.start)
    },
  }).visit(parseOnce(file.path, file.text).program)
  return found
}

/** Every native `title` set in a module drawn inside the shell, whose tip host shows `data-tip`. */
export const nativeTitles = treeRule({
  id: 'native-titles',
  reads: path =>
    /^(?:apps\/web\/src\/web|plugins\/docklayout\/src|packages\/web-plugin\/src|plugins\/[^/]+\/(?:src\/)?ui)\/.*\.(?:ts|js)$/u.test(path) &&
    !path.endsWith('.gen.ts'),
  scan: file => {
    if (!file.text.includes('title')) return undefined
    const lineOf = lineReader(file.text)
    return some(titleCalls(file).map(at => `${file.path}:${lineOf(at)}`))
  },
})

/** YumCSS 0.1.0 folds private constants, but not imports or even constants exported from the calling module. */
const missedBindings = (file: TreeFile): ReadonlyArray<string> => {
  const program = parseOnce(file.path, file.text).program
  const exposed = new Set<string>()
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') for (const specifier of statement.specifiers) exposed.add(specifier.local.name)
    if (statement.type !== 'ExportNamedDeclaration' || statement.source) continue
    for (const specifier of statement.specifiers) if (specifier.local.type === 'Identifier') exposed.add(specifier.local.name)
    if (statement.declaration?.type === 'VariableDeclaration')
      for (const variable of statement.declaration.declarations) if (variable.id.type === 'Identifier') exposed.add(variable.id.name)
  }
  const found: Array<string> = []
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (
        (callee.type === 'Identifier' && callee.name === 'css') ||
        (callee.type === 'MemberExpression' &&
          callee.object.type === 'Identifier' &&
          callee.object.name === 'css' &&
          !callee.computed &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'class')
      ) {
        for (const arg of node.arguments)
          if (arg.type === 'Identifier' && exposed.has(arg.name)) found.push(`${file.path}:${file.text.slice(0, arg.start).split('\n').length} ${arg.name}`)
      }
    },
  }).visit(program)
  return found
}

/** Style objects a view passes to `css` from outside, which the extractor emits no rule for. */
export const cssBindings = treeRule({
  id: 'css-bindings',
  reads: path =>
    /^(?:apps\/web\/src|packages\/design\/src|plugins\/docklayout\/src|packages\/web-plugin\/src|plugins\/[^/]+\/src\/ui)\/.*\.[cm]?[jt]sx?$/u.test(path),
  scan: file => (file.text.includes('css') ? some(missedBindings(file)) : undefined),
})

export class WebScan {
  static readonly labels = labelsOf
  static readonly titleCalls = titleCalls
  static readonly missedBindings = missedBindings
}
