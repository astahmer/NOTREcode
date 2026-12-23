import { Visitor } from 'oxc-parser'
import { parseOnce } from '../parse.ts'
import { treeRule } from '../rule.ts'

/**
 * Owner round 28 #3: the board's rail item drew a generic panel square. A plugin names its glyph as data (`icon:
 * 'kanban'`); a name the page has no mask for silently draws the fallback, so every declared name must be a mask, and
 * the panels the rail shows side by side must not share one.
 */

/** One entry as a plugin's source declares it: its tag (`PanelKind`), its id and the glyph it names, if any. */
interface DeclaredEntry {
  readonly tag: string
  readonly id: string
  readonly icon: string | undefined
}

/**
 * The fields of one entry: what it declares before its body's `source`, its own `actions` or the next entry begins. A
 * `PanelKind` writes its `icon` before those, so an action's glyph or a body's tag never counts as the view's own.
 */
const ownFields = (block: string): string => {
  const cuts = ['source:', 'actions:', "_tag: '"].map(marker => block.indexOf(marker)).filter(index => index >= 0)
  return block.slice(0, cuts.length === 0 ? block.length : Math.min(...cuts))
}

/**
 * Every entry a source declares, with the panel kind or entry id it sits on. Every module is read, not only
 * `ui-metadata.ts`: a plugin may declare its panel beside its operations (`task-collab/src/plugin.ts`), and a declaration
 * the scan skips is exactly the one that reaches the page without a glyph.
 */
const entriesIn = (text: string): ReadonlyArray<DeclaredEntry> =>
  text
    .split(/_tag: '/u)
    .slice(1)
    .flatMap(block => {
      const own = ownFields(block)
      // A quoted `id` is what tells a declaration from a type listing (`readonly _tag: 'PanelKind'`) in a comment or an
      // interface, which names its id as `string`.
      const id = /\bid: '([^']+)'/u.exec(own)?.[1]
      return id === undefined ? [] : [{ tag: block.slice(0, block.indexOf("'")), id, icon: /\bicon: '([^']+)'/u.exec(own)?.[1] }]
    })

/** The slash commands a source declares without an icon. */
const iconlessCommands = (text: string): ReadonlyArray<string> =>
  text
    .split("_tag: 'ComposerCommand',")
    .slice(1)
    .map(declaration => declaration.slice(0, declaration.indexOf('run:')))
    .filter(declaration => !/\bicon: /u.test(declaration))
    .map(declaration => /slash: ['`]([^'`]+)/u.exec(declaration)?.[1] ?? '?')

/** The web's own sources: the page, the shared plugin kit, the runtime's built-ins and every plugin's `src`. */
const web = /^(?:apps\/web|packages\/(?:web-plugin|runtime)|plugins\/[^/]+)\/src\//u
const plugin = /^plugins\//u

/** The glyphs a source declares, writes and draws. A generated table declares entries, and draws nothing itself. */
export const glyphs = treeRule({
  id: 'glyphs',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/src\/.*\.ts$/u.test(path),
  scan: ({ path, text }) => {
    const written = !path.endsWith('.gen.ts')
    const fact = {
      entries: plugin.test(path) ? entriesIn(text) : [],
      iconless: written ? iconlessCommands(text) : [],
      names: written && web.test(path) ? [...text.matchAll(/\bicon: '([^']+)'/gu)].map(match => match[1] ?? '') : [],
      sideColumn: written && web.test(path) ? [...text.matchAll(/icon: '(?:sidebar|panel)'|iconMasks\.(?:sidebar|panel)\b|glyph\('sidebar'\)/gu)].length : 0,
    }
    return fact.entries.length + fact.iconless.length + fact.names.length + fact.sideColumn === 0 ? undefined : fact
  },
})

/** Where the page's masks are declared. */
export const masksFile = 'packages/web-plugin/src/icons.ts'

/** The names `iconMasks` declares, read from its object literal; a spread there hides names, so it answers nothing. */
export const maskNames = treeRule({
  id: 'mask-names',
  reads: path => path === masksFile,
  scan: file => {
    let found: ReadonlySet<string> | undefined
    new Visitor({
      VariableDeclarator: node => {
        if (node.id.type !== 'Identifier' || node.id.name !== 'iconMasks') return
        const value = node.init?.type === 'TSAsExpression' || node.init?.type === 'TSSatisfiesExpression' ? node.init.expression : node.init
        if (value?.type !== 'ObjectExpression') return
        const names = value.properties.flatMap(property => {
          if (property.type !== 'Property' || property.computed) return []
          if (property.key.type === 'Identifier') return [property.key.name]
          return property.key.type === 'Literal' && typeof property.key.value === 'string' ? [property.key.value] : []
        })
        if (names.length === value.properties.length) found = new Set(names)
      },
    }).visit(parseOnce(file.path, file.text).program)
    return found
  },
})
