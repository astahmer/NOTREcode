import { type Argument, type ArrayExpressionElement, type CallExpression, type Expression, type ObjectExpression, Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

/** The three tells, in the order a line reports them. */
type Tell = 'backtick' | 'id' | 'config-key'

/** A dotted identifier: an operation (`artifacts.put`), a config key (`reviews.mode`) or a nested one. */
const dottedId = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)+\b/gu

/** A config key anywhere in the prose, `plugins.builtin.<plugin>.config.<setting>` or a bare `plugins.<plugin>`. */
const configKey = /\bplugins\.[a-z]/u

/** What one line of copy tells about the machine behind it, with the id it names. */
const tellsOf = (line: string): ReadonlyArray<{ readonly tell: Tell; readonly example?: string }> => {
  const tells: Array<{ tell: Tell; example?: string }> = []
  if (line.includes('`')) tells.push({ tell: 'backtick' })
  const dotted = [...new Set(line.match(dottedId) ?? [])]
  if (dotted.length > 0) tells.push({ tell: 'id', example: dotted.join(', ') })
  if (configKey.test(line)) tells.push({ tell: 'config-key' })
  return tells
}

/** One copy string: where it is drawn from, the line it starts on, and its text. */
interface Copy {
  readonly where: string
  readonly line: number
  readonly text: string
}

/** A static string: a literal whatever its quotes, a template with no substitution. A computed value is not read. */
const staticText = (node: Argument | ArrayExpressionElement | Expression | undefined): string | undefined => {
  if (node === undefined || node === null || node.type === 'SpreadElement') return undefined
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type !== 'TemplateLiteral' || node.expressions.length > 0) return undefined
  return node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join('')
}

/** A property's name, read from an identifier or a string key (`'description'`), and nothing from a computed one. */
const propertyName = (property: ObjectExpression['properties'][number]): string | undefined => {
  if (property.type !== 'Property') return undefined
  const key = property.key
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal') return typeof key.value === 'string' ? key.value : undefined
  return undefined
}

/** The value of a named property, or none. */
const propertyValue = (properties: ReadonlyArray<ObjectExpression['properties'][number]>, name: string): Expression | undefined => {
  const named = properties.find(property => propertyName(property) === name)
  return named?.type === 'Property' ? named.value : undefined
}

/** The contribution kinds whose `title`, `description` and `paletteLabel` are copy about a view. */
const entryTags: ReadonlyArray<string> = ['PanelKind', 'SettingsSection', 'SlotItem']

/** The class names that make a `children` line a note, a notice, a hint or a subtitle. */
const noteNames: ReadonlyArray<string> = ['note', 'notice', 'hint', 'subtitle', 'sectionNote', 'settingsNote', 'loading']

/**
 * Whether a module's text names any position the visitor reads: an entry tag, an `empty` builder, or a `children` call
 * beside a note class. Turning 18 MB of source into a JS syntax tree is what the walk spends its time on, so a module that
 * names none of them is never parsed; the names are the visitor's own, so the two cannot drift.
 */
const mayHoldCopy = (text: string) =>
  entryTags.some(tag => text.includes(tag)) || /\bempty\b/u.test(text) || (text.includes('children') && noteNames.some(name => text.includes(name)))

/** The `<tag>` of a contribution object, or none: only the kinds that carry copy about a view are read. */
const tagOf = (properties: ReadonlyArray<ObjectExpression['properties'][number]>): string | undefined => staticText(propertyValue(properties, '_tag'))

/** A class name: a string, or the token of a `styles.note` / `panelClasses.note` member or a `settingsNote` identifier. */
const classNameOf = (argument: Argument | Expression): string | undefined => {
  const literal = staticText(argument)
  if (literal !== undefined) return literal
  if (argument.type === 'Identifier') return argument.name
  if (argument.type === 'MemberExpression' && argument.property.type === 'Identifier') return argument.property.name
  return undefined
}

/** The class names a builder chain ends with, so a note line is told apart from a paragraph. */
const noteClass = new RegExp(`(?:^|\\.)(?:${noteNames.join('|')})$`, 'u')

/** The class chain a `children` call hangs off: `h.p.class(styles.note)` and every `class` before it. */
const classNamesOf = (call: CallExpression): ReadonlyArray<string> => {
  const names: Array<string> = []
  let callee = call.callee
  while (callee.type === 'MemberExpression') {
    const chainCall = callee.object
    if (chainCall.type !== 'CallExpression') break
    const builder = chainCall.callee
    if (builder.type === 'MemberExpression' && builder.property.type === 'Identifier' && builder.property.name === 'class') {
      for (const argument of chainCall.arguments) {
        const name = classNameOf(argument)
        if (name !== undefined) names.push(name)
      }
    }
    callee = chainCall.callee
  }
  return names
}

/** Every copy string in one module, with the position and line it is drawn from. */
const copyOf = ({ path, text }: TreeFile): ReadonlyArray<Copy> => {
  if (!mayHoldCopy(text)) return []
  const found: Array<Copy> = []
  const lineOf = lineReader(text)
  const metadataModule = path.endsWith('ui-metadata.ts')
  const add = (where: string, start: number, value: string | undefined) => {
    if (value === undefined || value.trim() === '') return
    found.push({ where, line: lineOf(start), text: value })
  }
  new Visitor({
    ObjectExpression(node) {
      const tag = tagOf(node.properties)
      const entry = tag !== undefined && entryTags.includes(tag) && (tag !== 'SlotItem' || metadataModule)
      if (!entry) return
      for (const key of ['title', 'description', 'paletteLabel']) {
        const value = propertyValue(node.properties, key)
        if (value !== undefined) add(`${tag}.${key}`, value.start, staticText(value))
      }
    },
    CallExpression(node) {
      const callee = node.callee
      const builder =
        callee.type === 'Identifier'
          ? callee.name
          : callee.type === 'MemberExpression' && callee.property.type === 'Identifier'
            ? callee.property.name
            : undefined
      if (builder === 'empty') {
        for (const argument of node.arguments) {
          if (argument.type !== 'ObjectExpression') continue
          for (const key of ['title', 'text']) {
            const value = propertyValue(argument.properties, key)
            if (value !== undefined) add(`empty.${key}`, value.start, staticText(value))
          }
        }
        return
      }
      if (builder !== 'children' || node.arguments.length !== 1) return
      // One rendered label, and only on a line that is a note, a notice, a hint or a subtitle.
      const argument = node.arguments[0]
      const label = staticText(argument)
      if (label === undefined || argument === undefined) return
      if (!classNamesOf(node).some(name => noteClass.test(name))) return
      add('note', argument.start, label)
    },
  }).visit(parseOnce(path, text).program)
  return found
}

/** Internals the scanner's own cases read. */
export class CopyScan {
  static readonly tellsOf = tellsOf
  static readonly copyOf = copyOf
  static readonly mayHoldCopy = mayHoldCopy
}

/**
 * The UI's copy belongs to the person reading it (owner round 14, PP6; r14-img1). The Deliverables panel said a view
 * "names it with its `threadId` parameter" and its empty state said an agent "stores one with artifacts.put": the
 * harness talking to itself, in a parameter name and an operation id, where the person needs to know what they are
 * looking at and what they can do next.
 *
 * The guard reads the copy a plugin or the shell shows *about* a view, in the three positions it sits in:
 *
 * 1. a contribution entry's `title`, `description` and `paletteLabel` (`ui-metadata.ts`: the panel kinds, the Settings
 *    sections and the slot items the launcher, the palette and Settings list);
 * 2. an empty state's `title` and `text` (`PanelParts.empty`: what a panel says when it has nothing to draw);
 * 3. a note, a notice, a hint or a subtitle line (`.class(styles.note).children(…)` and its siblings).
 *
 * The tells are the ones a machine id leaves in prose: a backtick, an operation or setting id with a dot in it
 * (`artifacts.put`, `plugins.builtin.web-app.config.sessionMaxDays`), and a config key. Identifiers beside the copy are
 * not read: an `id`, a data attribute, a command key, and the placeholder a person types an id into (`shell.run or
 * shell_run` in the policies form) all stay what they are.
 */
export const copy = treeRule({
  id: 'copy',
  // The shell's own copy modules, and every plugin; a generated module is not written by a person, so it has no copy to fix.
  reads: path => /^(?:plugins\/[^/]+\/src|apps\/web\/src\/web\/(?:views|shell))\/.*\.ts$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: file => {
    const found = copyOf(file).flatMap(({ line, text, where }) => {
      const tells = tellsOf(text)
      if (tells.length === 0) return []
      const named = tells.map(({ example, tell }) => (example === undefined ? tell : `${tell} ${example}`)).join(', ')
      return [`${file.path}:${line} (${where}) says ${named}: ${text}`]
    })
    return found.length === 0 ? undefined : found
  },
})
