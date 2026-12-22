import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { type CallExpression, type Expression, type MemberExpression, type ObjectExpression, parseSync, type Property, Visitor } from 'oxc-parser'
import { PageUrl } from '../../apps/web/src/web/url-state.ts'

/**
 * A view's shareable filter, sort and search belong in the address bar (`apps/web/src/web/url-state.ts`), so a link
 * carries them and a reload, Back and Forward land on the same view. This check reads every view module of the web app
 * and fails on the two ways that rule gets broken without anyone noticing:
 *
 * 1. A module whose Model declares a filter, sort or search field keeps it to itself: it never reads or writes `PageUrl`.
 *    A field that must stay out of the URL (a popover's own search) is listed in `outsideTheUrl` with its reason.
 * 2. A module writes or reads a parameter name `url-state.ts` does not declare, so the link it writes opens
 *    nothing anywhere else.
 *
 * It is pure apart from reading the files, and it takes the text it judges, so the test that runs it needs no runtime.
 * `node tooling/url-state-check/main.ts` is the command; the unit suite runs the same cases.
 */

/** One view module, as the check reads it: its repository-relative path and its text. */
export interface ViewFile {
  readonly path: string
  readonly text: string
}

/** What the check found, with the line that says it. */
export interface Finding {
  readonly path: string
  readonly line: number
  readonly rule: 'unshared-choice' | 'unknown-parameter'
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
  ['plugins/models/src/ui/picker.ts', "the agent and model picker's query is a popover over a pending choice"],
  ['plugins/threads/src/ui/queue-thread-picker.ts', "the Move to thread picker's query is a dialog over one queued message; it is gone when the dialog closes"],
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
    'plugins/secret-stores/src/ui/secrets.ts',
    'Settings › Secrets is a section of the Settings page, not a panel: it has no panel instance to name URL keys under, and `settingsQ` already opens the section',
  ],
])

/** The hint a module that keeps a shareable choice to itself gets. */
const unsharedHint =
  'a page view reads it with `PageUrl.read().<key>` and writes it with `PageUrl.write({ <key>: … })`, declaring the key in `apps/web/src/web/url-state.ts`; a plugin view declares it with `PanelUrl.make` from `@notrecode/web-plugin/url-state` (`api.urlState.make` in a module) and reads and writes it there; a field that must stay out of the URL goes in `outsideTheUrl` here with its reason'

/** The hint a module naming a parameter `url-state.ts` does not declare gets. */
const unknownHint = 'declare the parameter in `apps/web/src/web/url-state.ts`: `PageUrlState`, the decode and the initial state are its one home'

const lineStarts = (text: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1)
  return starts
}

const lineAt = (starts: ReadonlyArray<number>, offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

/** The last name of a member chain's property, `write` in `PageUrl.write`, or nothing for a computed access. */
const memberName = (node: Expression | MemberExpression | Property['key'] | undefined): string | undefined =>
  node !== undefined && node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined

/** The object a call was given first, when it was given an object literal. */
const objectArgument = (call: CallExpression): ObjectExpression | undefined => {
  const first = call.arguments[0]
  return first !== undefined && first.type === 'ObjectExpression' ? first : undefined
}

/** The name of a property's key, `filter` in `filter: ThreadFilter`, or nothing for a computed or spread key. */
const propertyName = (property: Property | ObjectExpression['properties'][number]): string | undefined => {
  if (property.type === 'SpreadElement' || property.computed) return undefined
  const key = property.key
  if (key.type === 'Identifier') return key.name
  return key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined
}

/** Whether a call is a `Schema.Struct(…)`/`UiSchema.Struct(…)`: a Model's fields live in its first object. */
const isStructCall = (node: Expression | undefined): node is CallExpression =>
  node !== undefined && node.type === 'CallExpression' && memberName(node.callee) === 'Struct'

/** Whether an expression is `PageUrl.<method>(…)` for one of the methods that reads or writes the address bar. */
const pageUrlMethod = (node: CallExpression): string | undefined =>
  node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'PageUrl'
    ? node.callee.property.type === 'Identifier' && !node.callee.computed
      ? node.callee.property.name
      : undefined
    : undefined

/** Reading view state out of the address bar, and judging what a view module does with it. Pure: the test hands it the sources. */
export class UrlStateCheck {
  /** The module paths a shareable field may stay out of the URL in, with the reason each one gives. */
  static readonly outsideTheUrl = outsideTheUrl

  /** The findings of a set of view modules, given the parameter names `url-state.ts` declares. */
  static findings(options: { readonly files: ReadonlyArray<ViewFile>; readonly keys: ReadonlyArray<string> }): ReadonlyArray<Finding> {
    const declared = new Set(options.keys)
    const seams = new Set(options.files.filter(file => declaresPanelUrl(file.text)).map(file => file.path))
    return options.files.flatMap(file => findingsIn(file, declared, seams))
  }

  /**
   * Every view module of a checkout, sorted by path: the page's views, the views plugins share (`packages/web-plugin/src`) and
   * every plugin's UI (`plugins/<plugin>/src/ui`), what the command judges and the test proves is clean.
   */
  static read(options: { readonly root: string }) {
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const plugins = yield* fs.readDirectory(path.join(options.root, 'plugins'))
      const directories = ['apps/web/src/web/views', 'packages/web-plugin/src', ...plugins.toSorted().map(plugin => `plugins/${plugin}/src/ui`)]
      const files: Array<ViewFile> = []
      for (const directory of directories) {
        const absolute = path.join(options.root, directory)
        if (!(yield* fs.exists(absolute))) continue
        const entries = yield* fs.readDirectory(absolute, { recursive: true })
        for (const entry of entries.filter(name => name.endsWith('.ts') && !name.endsWith('.gen.ts')).toSorted())
          files.push({ path: path.join(directory, entry), text: yield* fs.readFileString(path.join(absolute, entry)) })
      }

      return files
    })
  }

  /** One finding as a line a person reads: the file, the line, what it names, and what to do. */
  static describe(finding: Finding): string {
    return `${finding.path}:${finding.line} ${finding.rule} \`${finding.name}\` — ${finding.hint}`
  }
}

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

/** The findings of one module: the choices it keeps to itself, and the parameters it names that the page does not know. */
const findingsIn = (file: ViewFile, declared: ReadonlySet<string>, seams: ReadonlySet<string>): ReadonlyArray<Finding> => {
  if (!file.text.includes('Schema') && !file.text.includes('PageUrl')) return []
  const found: Array<Finding> = []
  const starts = lineStarts(file.text)
  const at = (offset: number) => lineAt(starts, offset)
  const exempt = outsideTheUrl.get(file.path)
  const writesUrl = /\bPageUrl\s*\.\s*(?:read|write)\b/u.test(file.text) || seams.has(file.path) || relativeImports(file).some(imported => seams.has(imported))
  const models: Array<ObjectExpression> = []
  const parameters: Array<{ readonly name: string; readonly line: number }> = []

  new Visitor({
    VariableDeclarator(node) {
      if (node.id.type !== 'Identifier' || !/(?:Model|State)$/u.test(node.id.name)) return
      if (isStructCall(node.init)) models.push(...(objectArgument(node.init) === undefined ? [] : [objectArgument(node.init)!]))
    },
    Property(node) {
      const name = propertyName(node)
      if (name !== 'model') return
      const value = 'value' in node ? node.value : undefined
      if (isStructCall(value)) models.push(...(objectArgument(value) === undefined ? [] : [objectArgument(value)!]))
    },
    CallExpression(node) {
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
  }).visit(parseSync(file.path, file.text, { lang: 'ts' }).program)

  for (const parameter of parameters)
    if (!declared.has(parameter.name)) found.push({ path: file.path, line: parameter.line, rule: 'unknown-parameter', name: parameter.name, hint: unknownHint })

  for (const model of models)
    for (const property of model.properties) {
      const name = propertyName(property)
      if (name === undefined || !shareable.has(name)) continue
      if (writesUrl || exempt !== undefined) continue
      found.push({ path: file.path, line: at(property.start), rule: 'unshared-choice', name, hint: unsharedHint })
    }

  return found.toSorted((left, right) => left.line - right.line)
}

class ViewStateFindings extends Schema.TaggedError<ViewStateFindings>()('ViewStateFindings', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const root = args.find(argument => !argument.startsWith('--')) ?? path.resolve(import.meta.dirname, '../..')
  const files = yield* UrlStateCheck.read({ root })
  const findings = UrlStateCheck.findings({ files, keys: Object.keys(PageUrl.initial) })
  for (const finding of findings) yield* Console.log(UrlStateCheck.describe(finding))
  if (findings.length === 0) return yield* Console.log(`${files.length} view modules keep their shareable choices in the URL.`)
  return yield* new ViewStateFindings({
    message: `${findings.length} view module(s) break the URL-state rule`,
    hint: 'fix the findings listed above, or add the module to `outsideTheUrl` in tooling/url-state-check/main.ts with the reason its choice stays out of the URL',
  })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
