import { type CallExpression, type Node, type ObjectExpression, Visitor } from 'oxc-parser'
import { PageUrl } from '../../apps/web/src/web/url-state.ts'
import { lineReader, parseOnce } from '../tree-rules/parse.ts'

/**
 * A view's shareable filter, sort and search belong in the address bar (`apps/web/src/web/url-state.ts`), so a link
 * carries them and a reload, Back and Forward land on the same view. This check reads every view module of the web app
 * and fails on the three ways that rule gets broken without anyone noticing:
 *
 * 1. A module whose Model declares a filter, sort or search field keeps it to itself: it never reads or writes `PageUrl`.
 *    A field that must stay out of the URL (a popover's own search) is listed in `outsideTheUrl` with its reason.
 * 2. A module writes or reads a parameter name `url-state.ts` does not declare, so the link it writes opens
 *    nothing anywhere else.
 * 3. A panel asks for its list before it reads its address (`PanelUrl.load` after another Command in one `run`). Commands
 *    start in the order they are listed, so an answer that is already there would be drawn first, and what a person
 *    presses on it would be undone by the address read that follows.
 *
 * `node --run tree:check` runs it over the tree as the rule `url-state` (`tooling/tree-rules`).
 */

/** One view module, as the check reads it: its repository-relative path and its text. */
export interface ViewFile {
  readonly path: string
  readonly text: string
}

/** What the check found, with the line that says it. */
interface Finding {
  readonly path: string
  readonly line: number
  readonly rule: 'unshared-choice' | 'unknown-parameter' | 'late-address-read'
  /** The Model field or the URL parameter the finding names. */
  readonly name: string
  /** What to do about it, in the words of a person reading the check's output. */
  readonly hint: string
}

/** The Model field names a link has to carry: a filter, a sort, a search, or a window over one of them. */
const shareable = new Set(['filter', 'filters', 'sort', 'sortBy', 'query', 'q', 'search', 'kindsFilter', 'since', 'level', 'range'])

/**
 * A shareable field that stays out of the URL on purpose, by module path, with the reason. A module is exempt as a whole:
 * the field's home is a popover or a derived copy, and the exemption says which.
 */
const outsideTheUrl: ReadonlyMap<string, string> = new Map([
  ['apps/web/src/web/views/palette.ts', "the command palette's query is a popover: it is gone when it closes"],
  ['apps/web/src/web/views/palette-component.ts', 'the palette island draws that same popover query from `palette.ts`'],
  ['plugins/thread-titles/src/ui/title-model.ts', 'the fallback menu query filters a pending pick and clears when the selection is saved'],
  ['plugins/prompt-stash/src/ui/history.ts', 'the search of the prompt history popover: it is gone when the popover closes'],
  ['plugins/models/src/ui/picker.ts', "the agent and model picker's query is a popover over a pending choice"],
  ['packages/web-plugin/src/thread-picker.ts', "the thread picker's query is a dialog over one pending choice; it is gone when the dialog closes"],
  [
    'packages/web-plugin/src/id-picker-component.ts',
    "the id picker's query is a popover over a pending setting value; it is cleared when the picker opens or a pick closes it",
  ],
  ['packages/web-plugin/src/combo-field.ts', "a combobox's query is its own popover over a pending pick; it goes when the list closes"],
  ['packages/web-plugin/src/effect-ui-kit.kit.ts', "the kit page's sample combobox: demo state, not a view a person shares"],
  [
    'packages/web-plugin/src/settings-sections-part.ts',
    "the shape of the Settings part's Model only: `plugins/config/src/ui/settings-sections-part.ts` fills it and keeps its query in the URL (`configQ`)",
  ],
  [
    'plugins/threads/src/ui/start-bar-component.ts',
    "the start bar's query filters its own where-to-start popover; it is cleared when the popover opens or closes",
  ],
  [
    'apps/web/src/web/views/quick-actions-control.ts',
    "the quick actions setting's Add query is a combobox popover over a pending pick; it goes when the list closes",
  ],
  ['apps/web/src/web/views/shortcuts-component.ts', "the shortcuts sheet's search is a help overlay, closed with it"],
  [
    'apps/web/src/web/views/sync-inspector.ts',
    'the dev-only sync inspector keeps a transient debugging filter over the transport cache; it is gone when the panel closes',
  ],
  [
    'plugins/policies/src/ui/policies.ts',
    "the tester's operation picker is a popover over a pending choice; its search is cleared when it opens or a pick closes it",
  ],
  [
    'plugins/config/src/ui/settings-sections-component.ts',
    "the Settings list's own filter narrows this column only (VS Code's settings filter); the page's Settings search (`configQ`) stays in the URL",
  ],
  ['plugins/inbox/src/ui/bell.ts', "the bell's filter belongs to its drawer, a popover gone when it closes"],
  ['plugins/launcher/src/ui/launcher.ts', "Choose a view's search is a picker over a pending choice: the pick replaces the tab and the query with it"],
  ['plugins/threads/src/ui/project-picker.ts', "the project picker's query is a combobox popover over a pending folder choice"],
  [
    'plugins/threads/src/ui/thread-replay.ts',
    "the replay's actor and file filter narrows the scrubber's own marker strip over a recording, and the replay clears it when it closes",
  ],
  [
    'plugins/threads/src/ui/thread-view-part.ts',
    "the find bar's query is a control over the loaded thread, opened by the find key and gone when the bar closes: it is not one of the thread's filters",
  ],
  [
    'plugins/chat-bridge/src/ui/channels.ts',
    "Add channels' query is a combobox popover over a pending pick; it is cleared when the popover opens, closes or adds",
  ],
  [
    'plugins/mcp/src/ui/servers.ts',
    "one component is both Settings › MCP servers and the composer's /mcp-servers popover: its search filters that popover's few servers and goes with it",
  ],
  ['plugins/secret-stores/src/ui/secret-picker.ts', "the secret field's query is a combobox popover over a pending alias pick; it goes when the list closes"],
  [
    'plugins/pr-cockpit/src/ui/pull-request-labels/labels-state.ts',
    "the label picker's query filters labels inside its own popover, not the list of pull requests",
  ],
  [
    'plugins/secret-stores/src/ui/secrets.ts',
    'Settings › Secrets is a section of the Settings page, not a panel: it has no panel instance to name URL keys under, and `settingsQ` already opens the section',
  ],
  [
    'plugins/config/src/ui/keybindings.ts',
    'Settings › Keybindings is a section of the Settings page, not a panel: it has no panel instance to name URL keys under, and `configQ` already narrows the Settings page',
  ],
])

/** The hint a module that keeps a shareable choice to itself gets. */
const unsharedHint =
  'a page view reads it with `PageUrl.read().<key>` and writes it with `PageUrl.write({ <key>: … })`, declaring the key in `apps/web/src/web/url-state.ts`; a plugin view declares it with `PanelUrl.make` from `@notrecode/web-plugin/url-state` (`api.urlState.make` in a module) and reads and writes it there; a field that must stay out of the URL goes in `outsideTheUrl` here with its reason'

/** The hint a module naming a parameter `url-state.ts` does not declare gets. */
const unknownHint = 'declare the parameter in `apps/web/src/web/url-state.ts`: `PageUrlState`, the decode and the initial state are its one home'

/** The hint a panel that reads its address after another Command gets. */
const lateHint = 'list the address read first: `$.set(model).run(url.load(…), LoadList.make())`; Commands start in the order they are listed'

/** The last name of a member chain's property, `write` in `PageUrl.write`, or nothing for a computed access. */
const memberName = (node: Node): string | undefined =>
  node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined

/** The object a call was given first, when it was given an object literal. */
const objectArgument = (call: CallExpression): ObjectExpression | undefined => {
  const first = call.arguments[0]
  return first !== undefined && first.type === 'ObjectExpression' ? first : undefined
}

/** The name of a property's key, `filter` in `filter: ThreadFilter`, or nothing for a computed or spread key. */
const propertyName = (property: Extract<Node, { readonly type: 'Property' | 'SpreadElement' }>): string | undefined => {
  if (property.type === 'SpreadElement' || property.computed) return undefined
  const key = property.key
  if (key.type === 'Identifier') return key.name
  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined
}

/** Whether a value is a `Schema.Struct(…)`/`UiSchema.Struct(…)` call: a Model's fields live in its first object. A `let` without a value has none. */
const isStructCall = (node: Node | null): node is CallExpression => node !== null && node.type === 'CallExpression' && memberName(node.callee) === 'Struct'

/** Whether an expression is `PageUrl.<method>(…)` for one of the methods that reads or writes the address bar. */
const pageUrlMethod = (node: CallExpression): string | undefined =>
  node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'PageUrl'
    ? node.callee.property.type === 'Identifier' && !node.callee.computed
      ? node.callee.property.name
      : undefined
    : undefined

/** The `PanelUrl` a Command reads the address of, `kitUrl` in `kitUrl.load(…)`. */
const addressRead = (node: Node | undefined): string | undefined =>
  node?.type === 'CallExpression' &&
  memberName(node.callee) === 'load' &&
  node.callee.type === 'MemberExpression' &&
  node.callee.object.type === 'Identifier' &&
  /url$/iu.test(node.callee.object.name)
    ? node.callee.object.name
    : undefined

/** Whether a module declares a plugin panel's URL state (`PanelUrl.make`, or `api.urlState.make` in a module). */
const declaresPanelUrl = (text: string): boolean => /\b(?:PanelUrl|urlState)\s*\.\s*make\s*\(/u.test(text)

/** The repository paths a module imports relatively (`./list-url.ts` from `plugins/threads/src/ui/thread-list.ts`). */
const relativeImports = (file: ViewFile): ReadonlyArray<string> => {
  const directory = file.path.split('/').slice(0, -1)
  return [...file.text.matchAll(/from\s+'(\.{1,2}\/[^']+)'/gu)].map(match => {
    const parts = [...directory]
    for (const part of (match[1] ?? '').split('/'))
      if (part === '..') parts.pop()
      else if (part !== '.') parts.push(part)
    return parts.join('/')
  })
}

/** What one module says about the address bar, read from it alone. */
interface ViewFacts {
  /** It declares a panel's URL state, so the modules that import it write the URL through it. */
  readonly seam: boolean
  readonly writesUrl: boolean
  readonly imports: ReadonlyArray<string>
  /** The shareable fields its Models declare. */
  readonly choices: ReadonlyArray<Named>
  /** The page parameters it reads or writes. */
  readonly parameters: ReadonlyArray<Named>
  /** The address reads it lists after another Command. */
  readonly late: ReadonlyArray<Named>
}

interface Named {
  readonly name: string
  readonly line: number
}

const scan = (file: ViewFile): ViewFacts => {
  const seam = declaresPanelUrl(file.text)
  if (!file.text.includes('Schema') && !file.text.includes('PageUrl')) return { seam, writesUrl: false, imports: [], choices: [], parameters: [], late: [] }
  const at = lineReader(file.text)
  const models: Array<ObjectExpression> = []
  const parameters: Array<Named> = []
  const late: Array<Named> = []

  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type !== 'Identifier' || !/(?:Model|State)$/u.test(node.id.name)) return
      if (isStructCall(node.init)) models.push(...(objectArgument(node.init) === undefined ? [] : [objectArgument(node.init)!]))
    },
    Property(node) {
      const name = propertyName(node)
      if (name !== 'model') return
      if (isStructCall(node.value)) models.push(...(objectArgument(node.value) === undefined ? [] : [objectArgument(node.value)!]))
    },
    CallExpression(node) {
      if (memberName(node.callee) === 'run')
        for (const command of node.arguments.slice(1)) {
          const name = addressRead(command)
          if (name !== undefined) late.push({ name, line: at(command.start) })
        }
      const method = pageUrlMethod(node)
      if (method !== 'write' && method !== 'patch') return
      for (const property of objectArgument(node)?.properties ?? []) {
        const name = propertyName(property)
        if (name !== undefined) parameters.push({ name, line: at(property.start) })
      }
    },
    MemberExpression(node) {
      if (node.computed || node.property.type !== 'Identifier') return
      if (node.object.type !== 'CallExpression' || pageUrlMethod(node.object) !== 'read') return
      parameters.push({ name: node.property.name, line: at(node.start) })
    },
  }).visit(parseOnce(file.path, file.text).program)

  const choices = models.flatMap(model =>
    model.properties.flatMap(property => {
      const name = propertyName(property)
      return name === undefined || !shareable.has(name) ? [] : [{ name, line: at(property.start) }]
    }),
  )
  return { seam, writesUrl: /\bPageUrl\s*\.\s*(?:read|write)\b/u.test(file.text), imports: relativeImports(file), choices, parameters, late }
}

/** The findings over every view module: the choices one keeps to itself, and the parameters the page does not know. */
const judge = (options: { readonly views: ReadonlyMap<string, ViewFacts>; readonly keys: ReadonlyArray<string> }): ReadonlyArray<Finding> => {
  const declared = new Set(options.keys)
  const seams = new Set([...options.views].filter(([, facts]) => facts.seam).map(([path]) => path))
  return [...options.views].flatMap(([path, facts]) => {
    const unknown = facts.parameters
      .filter(({ name }) => !declared.has(name))
      .map((named): Finding => ({ path, rule: 'unknown-parameter', ...named, hint: unknownHint }))
    const shared = facts.writesUrl || facts.seam || outsideTheUrl.has(path) || facts.imports.some(imported => seams.has(imported))
    const unshared = shared ? [] : facts.choices.map((named): Finding => ({ path, rule: 'unshared-choice', ...named, hint: unsharedHint }))
    const late = facts.late.map((named): Finding => ({ path, rule: 'late-address-read', ...named, hint: lateHint }))
    return [...unknown, ...unshared, ...late].toSorted((left, right) => left.line - right.line)
  })
}

/** Reading view state out of the address bar, and judging what a view module does with it. Pure: the caller hands it the sources. */
export class UrlStateCheck {
  /** The module paths a shareable field may stay out of the URL in, with the reason each one gives. */
  static readonly outsideTheUrl = outsideTheUrl
  /** The parameter names `url-state.ts` declares. */
  static readonly keys: ReadonlyArray<string> = Object.keys(PageUrl.initial)
  static readonly scan = scan
  static readonly judge = judge

  /** One finding as a line a person reads: the file, the line, what it names, and what to do. */
  static describe(finding: Finding): string {
    return `${finding.path}:${finding.line} ${finding.rule} \`${finding.name}\` — ${finding.hint}`
  }
}
