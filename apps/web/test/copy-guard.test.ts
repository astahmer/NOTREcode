import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type Argument, type ArrayExpressionElement, type CallExpression, parseSync, Visitor } from 'oxc-parser'

/**
 * The copy ratchet (the web design port, WW3): what a ported pane says to the person reading it, in words that belong
 * to them. The rules are the tells the reference PR fixed by hand — a label that calls the server a Host, a label that
 * names an internal module or id, a shouted label, and a raw caught error rendered where a described one belongs.
 *
 * The guard reads only *static labels* — the text a module renders, never an id, an authored value (a thread title, a
 * question body) or protocol text (a command id, a tool name). Its scope is every view and shell module, found by walking
 * `src/web/views` and `src/web/shell`, so a module that lands tomorrow is counted from its first label with no edit here.
 *
 * The recorded debt is finite and only goes down: fix the label and lower its row in the same change, and a finding
 * added on top fails.
 */
type CopyRule = 'host-server' | 'internal-scaffolding' | 'all-caps' | 'raw-error'

/** Uppercase in every language: a label written in one of these is a label, not a shouted one. */
const acronyms = new Set([
  'AI',
  'API',
  'CLI',
  'CPU',
  'CSV',
  'DNS',
  'HTTP',
  'HTTPS',
  'ID',
  'JSON',
  'JWT',
  'LAN',
  'MCP',
  'OS',
  'PDF',
  'PR',
  'RAM',
  'SDK',
  'SQL',
  'SSH',
  'TLS',
  'TUI',
  'UI',
  'URI',
  'URL',
  'UUID',
  'UX',
  'YAML',
])

/** The attributes that carry a label: the words a person reads about the thing next to them. */
const labelAttributes = new Set(['aria-label', 'title', 'data-tip', 'placeholder', 'alt'])

/** The builder a call continues, `children` in `h.p.children`: nothing for a computed access. */
const builderName = (node: CallExpression['callee']): string | undefined =>
  node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined

/**
 * The text of a static expression: a string whatever its quotes, or a template with no substitution. What a module
 * computes — a model field, an id, a title a person authored — is not a label, and is read as none.
 */
const staticText = (node: Argument | ArrayExpressionElement | undefined): string | undefined => {
  if (node === undefined || node === null) return undefined
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type !== 'TemplateLiteral' || node.expressions.length > 0) return undefined
  return node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join('')
}

/**
 * What one module renders, read from its parsed tree: the static labels it shows, and the expression each `children`
 * call was handed.
 *
 * The labels sit in the positions a label sits in, and only those: the text handed to `children`, a label or hint
 * attribute, a one-element array (an element's whole text), and the value half of a `[state, words]` pair (the status
 * words a header and a thread row share). Anything else — a `key`, an `Id`, a `DataAttribute`, a value read off the
 * model, a builder chain a comment only mentions — is an id, an authored string or protocol text, and carries no label.
 *
 * Reading the tree is what makes a label the label it renders however it is spelled: double quotes, a template without
 * a substitution and a call spread across lines all read the same, and a comment reads as nothing at all.
 */
const copyOf = (text: string) => {
  const labels: Array<string> = []
  const rendered: Array<string> = []
  new Visitor({
    CallExpression(node) {
      const builder = builderName(node.callee)
      const first = node.arguments[0]
      const last = node.arguments[node.arguments.length - 1]
      if (builder === 'children' && first !== undefined && last !== undefined) rendered.push(text.slice(first.start, last.end))
      if (builder === 'children' && node.arguments.length === 1) {
        const label = staticText(first)
        if (label !== undefined) labels.push(label)
      }
      if (builder === 'attr' && labelAttributes.has(staticText(first) ?? '')) {
        const label = staticText(node.arguments[1])
        if (label !== undefined) labels.push(label)
      }
    },
    ArrayExpression(node) {
      const pair = node.elements.length === 2 ? staticText(node.elements[1]) : undefined
      const label = node.elements.length === 1 ? staticText(node.elements[0]) : pair
      if (label !== undefined) labels.push(label)
    },
  }).visit(parseSync('copy-guard.ts', text).program)
  return { labels, rendered }
}

/** The static labels one module shows. */
const labelsOf = (text: string): ReadonlyArray<string> => copyOf(text).labels

/** A label that calls the machine a Host: the person's word for it is the server, and `host.id` is the contract's. */
const callsItAHost = /\bHosts?\b/u

/**
 * A label that names the harness instead of the thing: a package specifier (`@notrecode/inbox`), a command or operation
 * id (`notification-inbox/Load`), or a bare module name (`thread-panel`, `setting_styles`). A dotted contract path
 * (`host.id`) is not one: it is not a label at all.
 */
const internalScaffolding = /@[a-z0-9][\w.-]*\/|\/[A-Z]\w+|^[a-z][\w$]*(?:-[a-z][\w$]*)+$|^[a-z][\w$]*(?:_[a-z][\w$]*)+$/u

const words = (label: string): string => label.replace(/[^\p{L}]+/gu, ' ').trim()

/**
 * A placeholder that names an environment variable (`ANTHROPIC_API_KEY`): a person types a variable name, not a label,
 * so the capitals are the name's and not shouted copy.
 */
const envVarName = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u

/** A label shouted in full: every letter a capital, and not an acronym or a variable name that is written that way anyway. */
const isShouted = (label: string): boolean => {
  const letters = words(label).replaceAll(' ', '')
  return (
    letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase() && !acronyms.has(letters) && !envVarName.test(label.trim())
  )
}

/** A rendered expression interpolating the caught error itself, instead of what `describeError` says about it. */
const rawError = /\$\{[^}]*[eE]rror\b[^}]*\}|String\(\s*\w*[eE]rror\b|\w*[eE]rror\s*\.\s*message\b/u

/** What one label breaks, in rule order: the recovery is to say it in the person's words. */
const rulesForLabel = (label: string): ReadonlyArray<CopyRule> => {
  const broken: Array<CopyRule> = []
  if (callsItAHost.test(label)) broken.push('host-server')
  if (internalScaffolding.test(label.trim())) broken.push('internal-scaffolding')
  if (isShouted(label)) broken.push('all-caps')
  return broken
}

/** One surface's debt, every rule counted, so a rule that stops matching is visible against its row. */
const noDebt = () => ({ 'host-server': 0, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 0 })

const copyDebtOfText = (text: string) => {
  const { labels, rendered } = copyOf(text)
  const debt = noDebt()
  for (const label of labels) for (const rule of rulesForLabel(label)) debt[rule] += 1
  for (const expression of rendered) if (rawError.test(expression)) debt['raw-error'] += 1
  return debt
}

/**
 * The debt of the surfaces in `files`, one row per surface whether the file exists yet or not: a surface this batch
 * creates is counted as clean from the day it lands, so its first finding fails without editing this guard.
 */
const copyDebtOf = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>, surfaces: ReadonlyArray<string>) =>
  Object.fromEntries(surfaces.map(surface => [surface, copyDebtOfText(files.find(candidate => candidate.path === surface)?.text ?? '')]))

/**
 * Every module a pane renders from: a view, a view's island, a part of the shell. Walked rather than listed, so a module
 * added by the next batch is counted from its first label with no edit here — and a module that is renamed or deleted
 * leaves a baseline row that no longer names a surface, which fails.
 */
const copyRoots: ReadonlyArray<string> = [
  'src/web/views',
  'src/web/shell',
  // The page's own views, moved into the plugins they show (`plans/work/web-ui-ownership-audit.md` B1): still panes.
  '../../plugins/budgets/src/ui',
  '../../plugins/checkpoints/src/ui',
  '../../plugins/code-viewer/src/ui',
  '../../plugins/config/src/ui',
  '../../plugins/instructions/src/ui',
  '../../plugins/invites/src/ui',
  '../../plugins/mcp/src/ui',
  '../../plugins/members/src/ui',
  '../../plugins/memory/src/ui',
  '../../plugins/models/src/ui',
  '../../plugins/observability/src/ui',
  '../../plugins/portals/src/ui',
  '../../plugins/reviews/src/ui',
  '../../plugins/self-improve/src/ui',
  '../../plugins/sessions/src/ui',
  '../../plugins/side-chat/src/ui',
  '../../plugins/skills/src/ui',
  '../../plugins/team/src/ui',
  '../../plugins/tools-core/src/ui',
  '../../plugins/triggers/src/ui',
  '../../plugins/web-auth/src/ui',
]

/** A generated module is not written by a person, so it carries no copy to fix. */
const generated = '.gen.ts'

/**
 * Measured on the tree this guard widened against, per module: only a module with debt has a row, and every module the
 * walk reaches without one must have none. A row goes down when the label is fixed and never up.
 */
const copyBaseline = {
  // A setting's example value, not a label: `your-name` is what a person types into the field.
  '../../plugins/config/src/ui/profiles.ts': { ...noDebt(), 'internal-scaffolding': 1 },
  // `ALIAS` names the credential reference a person writes (`secret:ALIAS`) in a placeholder.
} satisfies Record<string, ReturnType<typeof noDebt>>

/** A surface's measured row, or none: every module without a row must have no debt. */
const baselineRow = (surface: string) => Object.entries(copyBaseline).find(([key]) => key === surface)?.[1] ?? noDebt()

describe('the copy a pane shows the person', () => {
  it('flags a Host label, an internal name and a shouted one, and leaves ids, contract paths and acronyms alone', () => {
    // The fixture pair the rule exists for: the UI's words versus the contract's identifier.
    assert.deepStrictEqual(rulesForLabel('Host not found'), ['host-server'])
    assert.deepStrictEqual(rulesForLabel('host.id'), [])
    assert.deepStrictEqual(rulesForLabel('notification-inbox/Load'), ['internal-scaffolding'])
    assert.deepStrictEqual(rulesForLabel('@notrecode/inbox'), ['internal-scaffolding'])
    assert.deepStrictEqual(rulesForLabel('thread-panel'), ['internal-scaffolding'])
    assert.deepStrictEqual(rulesForLabel('NEEDS ATTENTION'), ['all-caps'])
    assert.deepStrictEqual(rulesForLabel('MCP servers'), [])
    // A placeholder that names a variable is a name, not shouted copy; a bare word in capitals still is.
    assert.deepStrictEqual(rulesForLabel('ANTHROPIC_API_KEY'), [])
    assert.deepStrictEqual(rulesForLabel('ALIAS'), ['all-caps'])
    assert.deepStrictEqual(rulesForLabel('Needs approval'), [])
    assert.deepStrictEqual(rulesForLabel('No unread notifications.'), [])
  })

  it('reads the labels a module renders, not the ids, the authored content or the protocol text it also carries', () => {
    const module = `h.li
      .key(item.id)
      .class(styles.row)
      .children(
        h.strong.children(item.title),
        h.p.attr('id', scopedId('thread-title')).children('No unread notifications.'),
        h.span.attr('aria-label', 'Needs approval').children(item.body),
      )`
    assert.deepStrictEqual(labelsOf(module), ['No unread notifications.', 'Needs approval'])
  })

  it('reads a label in double quotes or in a template without a substitution, as it reads one in single quotes', () => {
    // One label, three spellings: the guard reads the text a module renders, never the quotes around it.
    const children = [`h.p.children('Host not found')`, `h.p.children("Host not found")`, 'h.p.children(`Host not found`)']
    for (const module of children) assert.deepStrictEqual(labelsOf(module), ['Host not found'])
    // A label attribute is the same label whichever way its value is quoted, and an apostrophe in a double-quoted
    // label is the person's text rather than an escape.
    const attributes = [
      `h.span.attr('aria-label', 'notification-inbox/Load')`,
      `h.span.attr('aria-label', "notification-inbox/Load")`,
      'h.span.attr("aria-label", `notification-inbox/Load`)',
    ]
    for (const module of attributes) assert.deepStrictEqual(labelsOf(module), ['notification-inbox/Load'])
    assert.deepStrictEqual(labelsOf(`h.img.attr('alt', "The workspace's first thread")`), ["The workspace's first thread"])
    // The rule a label breaks is the rule, not the spelling's.
    assert.deepStrictEqual(copyDebtOfText(`h.p.children("Host not found")`), copyDebtOfText(`h.p.children('Host not found')`))
    assert.deepStrictEqual(copyDebtOfText('h.span.attr(`title`, `thread-panel`)'), copyDebtOfText(`h.span.attr('title', 'thread-panel')`))
  })

  it('parses the static builders, and leaves comments, ids, command keys and authored values uncounted', () => {
    // A builder chain inside a comment renders nothing: the person never reads it.
    assert.deepStrictEqual(labelsOf(`// h.p.children('Host not found')\nh.p.children('Notifications')`), ['Notifications'])
    // An id, a class, a command key and an authored value are not copy, whatever they say.
    assert.deepStrictEqual(labelsOf(`h.li.key(item.id).attr('id', scopedId('thread-title')).attr('data-command', 'thread-panel').children(item.title)`), [])
    assert.deepStrictEqual(labelsOf('h.p.children(`Could not save: ${model.error}`)'), [])
    // A status pair keeps the words a person reads in its second half, and a one-element array holds a label, in every
    // spelling: both are read from the array the code builds, not from a quote the regex expects.
    assert.deepStrictEqual(labelsOf(`const status = ['connected', "Host not connected"]`), ['Host not connected'])
    assert.deepStrictEqual(labelsOf('const only = ["Host not found"]'), ['Host not found'])
    assert.deepStrictEqual(labelsOf(`const dynamic = [kind, \`\${item.title}\`]`), [])
  })

  it('counts a raw caught error where a described one belongs, and not a formatted model field', () => {
    const raw = `h.p.attr('role', 'alert').children(\`Could not save: \${String(error)}\`)`
    const described = `h.p.attr('role', 'alert').children(model.error)`
    assert.deepStrictEqual(copyDebtOfText(raw), { 'host-server': 0, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 1 })
    assert.deepStrictEqual(copyDebtOfText(described), { 'host-server': 0, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 0 })
    // A count formatted in the words, or a key built inside the call, interpolates no caught error.
    const counted = `h.div.children(h.p.children(\`Extend by \${String(days)} days\`), h.button.key(\`limit-\${String(seconds)}\`).children('Go'))`
    assert.deepStrictEqual(copyDebtOfText(counted), { 'host-server': 0, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 0 })
  })

  it('counts a finding added on top of a surface, so a new one can never pass as measured debt', () => {
    const surfaces = ['src/web/views/thread-list.ts']
    const before = `h.h2.class(settingsNote).children('Notifications')`
    const after = `h.h2.class(settingsNote).children('Notifications'), h.p.children('Host not found')`
    assert.deepStrictEqual(copyDebtOf([{ path: surfaces[0] ?? '', text: before }], surfaces), {
      'src/web/views/thread-list.ts': { 'host-server': 0, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 0 },
    })
    assert.deepStrictEqual(copyDebtOf([{ path: surfaces[0] ?? '', text: after }], surfaces), {
      'src/web/views/thread-list.ts': { 'host-server': 1, 'internal-scaffolding': 0, 'all-caps': 0, 'raw-error': 0 },
    })
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('every view and shell module holds at its measured copy debt', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..')
        const surfaces: Array<string> = []
        for (const directory of copyRoots) {
          for (const name of (yield* fs.readDirectory(path.join(root, directory), { recursive: true })).sort()) {
            if (name.endsWith('.ts') && !name.endsWith(generated)) surfaces.push(path.join(directory, name))
          }
        }
        const files: Array<{ path: string; text: string }> = []
        for (const surface of surfaces) files.push({ path: surface, text: yield* fs.readFileString(path.join(root, surface)) })
        assert.deepStrictEqual(
          Object.keys(copyBaseline).filter(surface => !surfaces.includes(surface)),
          [],
          'a baseline row names a module the walk no longer reaches: rename its row with the module, or drop it with the module',
        )
        assert.deepStrictEqual(
          copyDebtOf(files, surfaces),
          Object.fromEntries(surfaces.map(surface => [surface, baselineRow(surface)])),
          'a pane labels in the harness’s words: say what the person is looking at (server, not Host), name no module or id, drop the shouting, and render a described error — or lower its row here when the debt goes away',
        )
      }),
    )
  })
})
