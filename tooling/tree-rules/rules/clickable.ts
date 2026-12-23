import { Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

const nonInteractiveTags = new Set(['div', 'li', 'span', 'section', 'article', 'tr', 'td', 'p', 'ul', 'ol', 'dl'])

const argText = (node: { readonly type?: string; readonly value?: unknown } | undefined): string | undefined =>
  node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined

const offendersIn = ({ path, text }: TreeFile): ReadonlyArray<string> => {
  const found: Array<string> = []
  const lineOf = lineReader(text)
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (
        callee.type !== 'MemberExpression' ||
        callee.computed ||
        callee.property.type !== 'Identifier' ||
        callee.property.name !== 'on' ||
        argText(node.arguments[0]) !== 'click'
      )
        return
      let current: typeof callee.object | undefined = callee.object
      let rootTag: string | undefined
      let hasRole = false
      let hasTabIndex = false
      let hidden = false
      for (;;) {
        if (current === undefined) break
        if (current.type === 'CallExpression' && current.callee.type === 'MemberExpression') {
          const method = current.callee.computed || current.callee.property.type !== 'Identifier' ? undefined : current.callee.property.name
          const first = argText(current.arguments[0])
          if (method === 'attr' && first === 'role') hasRole = true
          if (method === 'attr' && (first === 'tabindex' || first === 'tabIndex')) hasTabIndex = true
          if (method === 'attr' && first === 'aria-hidden' && argText(current.arguments[1]) === 'true') hidden = true
          if (method === 'role') hasRole = true
          current = current.callee.object
          continue
        }
        if (current.type === 'MemberExpression') {
          if (current.object.type === 'Identifier' && current.object.name === 'h' && !current.computed && current.property.type === 'Identifier')
            rootTag = current.property.name
          break
        }
        break
      }
      if (rootTag === undefined || !nonInteractiveTags.has(rootTag) || hasRole || hasTabIndex || hidden) return
      found.push(`${path}:${lineOf(node.start)} h.${rootTag}.on('click') without a role, tabindex or Link.on`)
    },
  }).visit(parseOnce(path, text).program)
  return found
}

/**
 * Clickable rows, cards and list items are links: they must be keyboard-reachable and use the shared `Link` helper
 * (`@notrecode/web-plugin/link`), or be a native interactive element. A clickable non-interactive element with neither a
 * role nor a tabindex is invisible to the keyboard; one with `aria-hidden="true"` is a dismiss backdrop and takes no
 * keyboard focus by design.
 */
export const clickable = treeRule({
  id: 'clickable',
  reads: path => /^(?:apps\/web\/src\/web|plugins\/[^/]+\/src\/ui)\/.*(?:\.tsx?|\.js)$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: file => {
    if (!file.text.includes(".on('click'")) return undefined
    const found = offendersIn(file)
    return found.length === 0 ? undefined : found
  },
})
