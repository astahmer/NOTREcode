import { type DefaultTreeAdapterTypes, defaultTreeAdapter as tree, parse } from 'parse5'

/**
 * Deterministic HTML → markdown: the same bytes always give the same text, with no heuristics that score nodes.
 * Readable content comes from the first `<main>`, else the first `<article>`, else `<body>`; scripts, styles, forms,
 * navigation, asides, footers and hidden nodes are dropped. Headings, paragraphs, lists, block quotes, code, tables,
 * links and images become markdown; `plain` drops the markup and keeps the words. An element this file does not know is
 * a block when it holds any of those structures, else part of the sentence around it.
 *
 * Parsing is parse5 (MIT, the WHATWG algorithm browsers use), so malformed HTML is repaired the way a browser would.
 */

type Element = DefaultTreeAdapterTypes.Element
type Node = DefaultTreeAdapterTypes.Node

interface Context {
  readonly base: URL | undefined
  readonly plain: boolean
  readonly depth: number
  /** Elements that hold a heading, paragraph, list, quote, table or code block somewhere inside: see `wrappersIn`. */
  readonly wrappers: ReadonlySet<Node>
}

/** Deeper nesting than this is dropped: a hostile page cannot overflow the stack. */
const maxDepth = 200

const dropped = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'canvas',
  'head',
  'nav',
  'footer',
  'aside',
  'form',
  'button',
  'select',
  'input',
  'textarea',
  'dialog',
  'audio',
  'video',
  'map',
  'link',
  'meta',
])

const blocks = new Set([
  'address',
  'article',
  'blockquote',
  'body',
  'caption',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'html',
  'li',
  'main',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'ul',
])

/** What makes the element around it a part of the page, not of a sentence. */
const structural = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'ul', 'ol', 'dl', 'table', 'blockquote'])

/** Inline elements that become markdown of their own, so their content stays one run of text. */
const marked = new Set(['a', 'b', 'strong', 'i', 'em', 's', 'del', 'strike', 'code', 'kbd', 'samp'])

const attribute = (element: Element, name: string) => tree.getAttrList(element).find(attr => attr.name === name)?.value

const isHidden = (element: Element) => attribute(element, 'hidden') !== undefined || attribute(element, 'aria-hidden') === 'true'

const childrenOf = (node: Node): ReadonlyArray<Node> => ('childNodes' in node ? tree.getChildNodes(node) : [])

const elementsOf = (node: Node) => childrenOf(node).filter(child => tree.isElementNode(child))

const findFirst = (node: Node, name: string, depth = 0): Element | undefined => {
  if (depth > maxDepth) return undefined
  for (const child of childrenOf(node)) {
    if (!tree.isElementNode(child)) continue
    if (tree.getTagName(child) === name) return child
    const found = findFirst(child, name, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** Raw text, `<br>` as a newline: what `<pre>` and `<code>` keep. */
const rawText = (node: Node, depth = 0): string => {
  if (depth > maxDepth) return ''
  if (tree.isTextNode(node)) return tree.getTextNodeContent(node)
  if (tree.isElementNode(node) && tree.getTagName(node) === 'br') return '\n'
  return childrenOf(node)
    .map(child => rawText(child, depth + 1))
    .join('')
}

/**
 * Every element with structure inside. A name alone does not say whether an element is a block: GitHub wraps its whole
 * page in `<turbo-frame>` and `<react-app>`, other sites use `<center>` or their own tags, and `<relative-time>` sits in
 * a sentence. One pass over the page, and each ancestor is added once, so nested wrappers cost nothing extra.
 */
const wrappersIn = (root: Node): ReadonlySet<Node> => {
  const wrappers = new Set<Node>()
  const parents = new Map<Node, Node>()
  const stack: Array<Node> = [root]
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    for (const child of elementsOf(node)) {
      const name = tree.getTagName(child)
      if (dropped.has(name) || isHidden(child)) continue
      parents.set(child, node)
      if (structural.has(name)) {
        for (let above: Node | undefined = node; above !== undefined && !wrappers.has(above); above = parents.get(above)) wrappers.add(above)
      }
      stack.push(child)
    }
  }
  return wrappers
}

const collapse = (text: string) => text.replace(/[\t\n\f\r ]+/gu, ' ')

/** Spaces collapsed inside each line, lines trimmed: what an inline run becomes once it is a paragraph. */
const tidy = (text: string) =>
  text
    .split('\n')
    .map(line => line.replace(/ {2,}/gu, ' ').trim())
    .join('\n')
    .trim()

const resolve = (href: string, base: URL | undefined) => (URL.canParse(href.trim(), base) ? new URL(href.trim(), base).toString() : undefined)

const wrap = (marker: string, text: string) => {
  const trimmed = text.trim()
  return trimmed === '' ? text : `${text.startsWith(' ') ? ' ' : ''}${marker}${trimmed}${marker}${text.endsWith(' ') ? ' ' : ''}`
}

const inline = (node: Node, context: Context): string => {
  if (tree.isTextNode(node)) return collapse(tree.getTextNodeContent(node))
  if (!tree.isElementNode(node)) return ''
  if (context.depth > maxDepth) return ''
  const name = tree.getTagName(node)
  if (dropped.has(name) || isHidden(node)) return ''
  const inner = () =>
    childrenOf(node)
      .map(child => inline(child, { ...context, depth: context.depth + 1 }))
      .join('')
  if (name === 'br') return '\n'
  if (blocks.has(name)) return ` ${inner()} `
  if (context.plain) return name === 'img' ? (attribute(node, 'alt') ?? '') : inner()
  switch (name) {
    case 'a': {
      const text = inner()
      const href = attribute(node, 'href')
      const target = href === undefined || href.startsWith('#') || /^\s*javascript:/iu.test(href) ? undefined : resolve(href, context.base)
      return target === undefined || text.trim() === '' ? text : `[${text.trim()}](${target.replaceAll(' ', '%20').replaceAll(')', '%29')})`
    }
    case 'img': {
      const src = attribute(node, 'src')
      const target = src === undefined || src.startsWith('data:') ? undefined : resolve(src, context.base)
      return target === undefined ? '' : `![${collapse(attribute(node, 'alt') ?? '').trim()}](${target})`
    }
    case 'strong':
    case 'b':
      return wrap('**', inner())
    case 'em':
    case 'i':
      return wrap('*', inner())
    case 's':
    case 'del':
    case 'strike':
      return wrap('~~', inner())
    case 'code':
    case 'kbd':
    case 'samp': {
      const code = collapse(rawText(node))
      if (code.trim() === '') return code
      const fence = code.includes('`') ? '``' : '`'
      return `${fence}${code.trim()}${fence}`
    }
    default:
      return inner()
  }
}

const languageOf = (element: Element) => {
  const code = elementsOf(element).find(child => tree.getTagName(child) === 'code')
  const classes = `${attribute(element, 'class') ?? ''} ${code === undefined ? '' : (attribute(code, 'class') ?? '')}`
  return /(?:^|\s)(?:language|lang)-([\w+#-]+)/u.exec(classes)?.[1] ?? ''
}

const indent = (text: string, first: string) => {
  const rest = ' '.repeat(first.length)
  return text
    .split('\n')
    .map((line, index) => (index === 0 ? `${first}${line}` : line === '' ? '' : `${rest}${line}`))
    .join('\n')
}

const rowsOf = (table: Element, depth = 0): ReadonlyArray<Element> =>
  depth > 3
    ? []
    : elementsOf(table).flatMap(child => {
        const name = tree.getTagName(child)
        if (name === 'tr') return [child]
        if (name === 'thead' || name === 'tbody' || name === 'tfoot') return rowsOf(child, depth + 1)
        return []
      })

const tableBlock = (table: Element, context: Context): string => {
  const rows = rowsOf(table).map(row =>
    elementsOf(row)
      .filter(cell => tree.getTagName(cell) === 'td' || tree.getTagName(cell) === 'th')
      .map(cell => tidy(inline(cell, { ...context, depth: context.depth + 1 })).replaceAll('\n', ' ')),
  )
  const width = Math.max(0, ...rows.map(row => row.length))
  if (width === 0) return ''
  if (context.plain) return rows.map(row => row.join(' | ')).join('\n')
  const line = (cells: ReadonlyArray<string>) => `| ${Array.from({ length: width }, (_, index) => (cells[index] ?? '').replaceAll('|', '\\|')).join(' | ')} |`
  const [head = [], ...body] = rows
  return [line(head), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.map(line)].join('\n')
}

const listBlock = (list: Element, context: Context): string => {
  const ordered = tree.getTagName(list) === 'ol'
  const start = Number.parseInt(attribute(list, 'start') ?? '1', 10)
  const items = elementsOf(list).filter(child => tree.getTagName(child) === 'li')
  return items
    .map((item, index) => {
      const marker = ordered ? `${(Number.isFinite(start) ? start : 1) + index}. ` : '- '
      const body = blockList(childrenOf(item), { ...context, depth: context.depth + 1 }).join('\n')
      return indent(body, marker)
    })
    .join('\n')
}

const block = (element: Element, context: Context): ReadonlyArray<string> => {
  const name = tree.getTagName(element)
  const nested = { ...context, depth: context.depth + 1 }
  const heading = /^h([1-6])$/u.exec(name)
  if (heading !== null) {
    const text = tidy(inline(element, context)).replaceAll('\n', ' ')
    if (text === '') return []
    return [context.plain ? text : `${'#'.repeat(Number(heading[1]))} ${text}`]
  }
  switch (name) {
    case 'pre': {
      const code = rawText(element).replace(/^\n/u, '').replace(/\s+$/u, '')
      if (code === '') return []
      if (context.plain) return [code]
      const fence = code.includes('```') ? '````' : '```'
      return [`${fence}${languageOf(element)}\n${code}\n${fence}`]
    }
    case 'hr':
      return context.plain ? [] : ['---']
    case 'ul':
    case 'ol': {
      const list = listBlock(element, context)
      return list === '' ? [] : [list]
    }
    case 'table': {
      const table = tableBlock(element, context)
      return table === '' ? [] : [table]
    }
    case 'blockquote': {
      const inner = blockList(childrenOf(element), nested).join('\n\n')
      if (inner === '') return []
      return [
        context.plain
          ? inner
          : inner
              .split('\n')
              .map(line => (line === '' ? '>' : `> ${line}`))
              .join('\n'),
      ]
    }
    default:
      return blockList(childrenOf(element), nested)
  }
}

/** Children in document order: inline runs become paragraphs, block elements their own blocks. */
const blockList = (nodes: ReadonlyArray<Node>, context: Context): ReadonlyArray<string> => {
  if (context.depth > maxDepth) return []
  const out: Array<string> = []
  let run = ''
  const flush = () => {
    const text = tidy(run)
    if (text !== '') out.push(text)
    run = ''
  }
  for (const node of nodes) {
    if (tree.isTextNode(node)) {
      run += collapse(tree.getTextNodeContent(node))
      continue
    }
    if (!tree.isElementNode(node)) continue
    const name = tree.getTagName(node)
    if (dropped.has(name) || isHidden(node)) continue
    if (!blocks.has(name) && (marked.has(name) || !context.wrappers.has(node))) {
      run += inline(node, context)
      continue
    }
    flush()
    out.push(...block(node, context))
  }
  flush()
  return out
}

export interface Extracted {
  readonly title: string | null
  readonly content: string
}

/** `base` resolves relative links and images; `plain` returns text without markdown syntax. */
export const htmlToMarkdown = (options: { readonly html: string; readonly base?: string; readonly plain?: boolean }): Extracted => {
  const document = parse(options.html)
  const titleElement = findFirst(document, 'title')
  const root = findFirst(document, 'main') ?? findFirst(document, 'article') ?? findFirst(document, 'body') ?? document
  const base = options.base === undefined ? undefined : URL.canParse(options.base) ? new URL(options.base) : undefined
  const context: Context = { base, plain: options.plain === true, depth: 0, wrappers: wrappersIn(root) }
  const content = blockList(childrenOf(root), context)
    .join('\n\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  const titleText = titleElement === undefined ? '' : collapse(rawText(titleElement)).trim()
  const heading = titleText === '' ? findFirst(root, 'h1') : undefined
  const title = titleText !== '' ? titleText : heading === undefined ? '' : collapse(rawText(heading)).trim()
  return { title: title === '' ? null : title, content }
}
