import { type DefaultTreeAdapterTypes, defaultTreeAdapter as tree, parse } from 'parse5'

type Element = DefaultTreeAdapterTypes.Element
type Node = DefaultTreeAdapterTypes.Node

/** Deeper nesting than this is ignored: a hostile page cannot overflow the stack. */
const maxDepth = 200

const childrenOf = (node: Node): ReadonlyArray<Node> => ('childNodes' in node ? tree.getChildNodes(node) : [])

const attributeOf = (element: Element, name: string) => tree.getAttrList(element).find(attr => attr.name === name)?.value

const findElement = (node: Node, tagName: string, depth = 0): Element | undefined => {
  if (depth > maxDepth) return undefined
  for (const child of childrenOf(node)) {
    if (!tree.isElementNode(child)) continue
    if (tree.getTagName(child) === tagName) return child
    const found = findElement(child, tagName, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

const findPageMeta = (node: Node, depth = 0): Element | undefined => {
  if (depth > maxDepth) return undefined
  for (const child of childrenOf(node)) {
    if (!tree.isElementNode(child)) continue
    const tag = tree.getTagName(child)
    // Template content is not in the document's head, and the rest are text or skipped content.
    if (tag === 'template' || tag === 'script' || tag === 'style') continue
    if (tag === 'meta' && attributeOf(child, 'name')?.toLowerCase() === 'notre-page') return child
    const found = findPageMeta(child, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** The first `notre-page` meta in the document's head, as a browser parses it; body, comments, scripts and templates do not count. */
export const pageTagOf = (html: string): { name: string; continues: boolean } | undefined => {
  const document = parse(html)
  const head = findElement(document, 'head')
  if (head === undefined) return undefined
  const meta = findPageMeta(head)
  if (meta === undefined) return undefined
  return {
    name: (attributeOf(meta, 'content') ?? '').trim(),
    continues: attributeOf(meta, 'data-continues') !== undefined,
  }
}
