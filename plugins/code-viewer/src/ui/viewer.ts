import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CodeView, type CodeEvent, defaultHighlightMax, isNarrowWidth, readHighlightMax } from '@notrecode/web-plugin/code-view'
import { classes, inlineError } from '@notrecode/web-plugin/design'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { slotSource } from '@notrecode/web-plugin/page-sources'
import { readThreadTitles, titleOfThread } from '@notrecode/web-plugin/thread-titles'
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { CodeSource, SourceSide, vcsResolveSource, vcsSourceTrust } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, Match, Option, Queue, Schema, Stream } from 'effect'
import { ViewerRequest, viewerWatch } from '../contracts.ts'
import { filterFiles, parseFilter, withoutToken } from '../filter.ts'
import { decodeSourceText, describeSource, encodeSource } from '../source-param.ts'
import { treeOrder, treeRows } from '../tree.ts'
import { DefinitionAnswer, flattenOutline, HoverAnswer, OutlineAnswer, referenceSnippet, ReferencesAnswer, SheetRow } from './navigation.ts'

/**
 * The code viewer panel (research/code-viewer-2026-12-20.md, slice 3): one source — a thread's changes, a revision,
 * a range, a pull request or a file at a revision — as GitHub's "Files changed" reads it: a filterable file tree beside
 * the file, its base and head side by side (`@codemirror/merge`) or unified, coloured by the page's one highlighter.
 * Narrower than 700 px it is always unified, the tree is a drawer and a bottom bar holds the keys a thumb needs.
 *
 * Keys, scoped to the panel: `j`/`k` the next and previous file, `n`/`N` the next and previous change, `]`/`[` the next
 * and previous symbol, `gd` definition, `gr` references, `K` hover, `o` outline, `t` the filter, `v` viewed, `u` the
 * next unviewed file, `s` split or unified, `/` search, `c` a line comment (the annotations plugin's draft, sent with the
 * thread's next message), `?` the keys, Alt+← back. `gd` and a picked location push the
 * place on the panel's history (and the address bar's), so Back returns.
 *
 * The data is the workspace's `vcs.resolveSource` and `vcs.file`, and code-intel's `code.*` navigation called by id, so
 * the panel opens without code-intel (navigation then says which plugin it needs). The panel registers itself with
 * `viewer.watch` while it is drawn, which is how `viewer.open` and `viewer.goto` from an agent or the CLI reach it.
 */

const Resolved = vcsResolveSource.output
type Resolved = typeof Resolved.Type

const Place = Schema.Struct({ path: Schema.String, side: SourceSide, line: Schema.Int, col: Schema.Int })
type Place = typeof Place.Type

const FileTexts = Schema.Struct({
  path: Schema.String,
  base: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  binary: Schema.Boolean,
  truncated: Schema.Boolean,
})
type FileTexts = typeof FileTexts.Type

const SheetKind = Schema.Literals(['hover', 'definition', 'references', 'outline', 'help', 'review'])
type SheetKind = typeof SheetKind.Type

const PhoneBarItem = Schema.Literals(['files', 'outline', 'previous', 'next', 'definition', 'references', 'review'])
type PhoneBarItem = typeof PhoneBarItem.Type
const PhoneBar = Schema.Array(PhoneBarItem).check(Schema.isMinLength(1), Schema.isMaxLength(6))
const defaultPhoneBar: ReadonlyArray<PhoneBarItem> = ['files', 'previous', 'next', 'definition', 'references']
/** The row height the phone head passes to the code view: code and diff rows read at one height. */
const phoneRowHeight = 24

/** The card over the code: a hover, a list of places, the outline or the keys; one at a time, like VS Code's peek. */
const Sheet = Schema.Struct({
  kind: SheetKind,
  loading: Schema.Boolean,
  rows: Schema.Array(SheetRow),
  markdown: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** The answer may point at other dependency versions: marked partial instead of precise. */
  partial: Schema.Boolean,
  /** What the list's own filter keeps (references and the outline). */
  filter: Schema.String,
  /** A hover on the symbol's own definition: Go to definition has nowhere to go and says so. */
  atDefinition: Schema.Boolean,
})
type Sheet = typeof Sheet.Type

const Layout = Schema.Literals(['split', 'unified'])

/** The link parameters (`p.code-viewer.<name>`): a link opens a viewer on a source and a place in it. */
export const urlParams = PluginUrl.declare({
  source: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  side: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.String),
})

/** This panel's shareable state, its own per panel (`p.code-viewer.<panel>.<name>`): the filter and the place. */
export const viewerUrl = PanelUrl.make({
  plugin: 'code-viewer',
  fields: { q: Schema.String, file: Schema.String, at: Schema.String },
  defaults: { q: '', file: '', at: '' },
})

/**
 * The panel frame's narrow state, measured from the first paint whether or not a file is drawn yet: 0 px (a frame not
 * laid out) reads wide, and one measurement serves loading, empty, error and populated states alike.
 */
export const FrameNarrow = Mount.makeStream('ViewerFrameNarrow', { args: {} }, (host: HTMLElement) =>
  Stream.callback<boolean>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const measure = () => Queue.offerUnsafe(queue, isNarrowWidth(host.clientWidth))
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
        observer?.observe(host)
        measure()
        return observer
      }),
      observer => Effect.sync(() => observer?.disconnect()),
    ),
  ).pipe(Stream.changes),
)

const narrowMount = () => FrameNarrow({}).pipe(Mount.map(narrow => ViewerMessage.Narrowed({ narrow })))

export const ViewerMessage = UiSchema.TaggedEnum({
  /** The panel's params named a source (and maybe a place in it). */
  Located: { sourceText: Schema.String, path: Schema.String, side: SourceSide, line: Schema.Int },
  /** The params named no source the viewer can read: the empty state, with the next step. */
  Refused: { hint: Schema.String },
  /** The resolved source, the words its head and tab title read, and the project's name under the title. */
  Resolved: { resolved: Resolved, title: Schema.String, project: Schema.String },
  /** The source could not be read; `recovery` is the next step, which names the workspace plugin when it is off. */
  Failed: { message: Schema.String, recovery: Schema.String },
  Read: { file: FileTexts },
  FileFailed: { path: Schema.String, message: Schema.String },
  ReadUrl: { q: Schema.String, file: Schema.String, at: Schema.String },
  /** The panel's watch started under this id. */
  Attached: { panel: Schema.String },
  /** The layout panel this view is drawn in (`IslandInstance`), so Close runs `tab.close` on it. */
  InstanceRead: { instance: Schema.String },
  /** `viewer.open` or `viewer.goto` sent this panel a request. */
  Requested: { request: ViewerRequest },
  Filtered: { text: Schema.String },
  RemovedChip: { raw: Schema.String },
  SelectedFile: { path: Schema.String },
  ToggledDir: { path: Schema.String },
  ToggledTree: {},
  MovedFile: { delta: Schema.Int },
  MovedChunk: { delta: Schema.Int },
  SteppedSymbol: { delta: Schema.Int },
  SetLayout: { layout: Layout },
  ToggledLayout: {},
  ToggledViewed: {},
  NextUnviewed: {},
  /** A click in the code; `x` and `y` are where its word sits in the code area, which the hover card is anchored at. */
  Placed: {
    side: SourceSide,
    line: Schema.Int,
    col: Schema.Int,
    x: Schema.optionalKey(Schema.Number),
    y: Schema.optionalKey(Schema.Number),
    /** The click landed on a name: a card can open for it. */
    word: Schema.optionalKey(Schema.Boolean),
    /** Cmd or Ctrl was held: go to the definition at once. */
    jump: Schema.optionalKey(Schema.Boolean),
  },
  Narrowed: { narrow: Schema.Boolean },
  PressedG: {},
  Asked: { kind: SheetKind },
  Answered: { kind: SheetKind, sheet: Sheet, shown: Schema.String, side: SourceSide },
  ClosedSheet: {},
  CloseViewer: {},
  /** The references' or the outline's own filter. */
  SheetFiltered: { text: Schema.String },
  /** The filter menu or the header's overflow menu opened or closed. */
  ToggledMenu: { menu: Schema.Literals(['filter', 'more']), open: Schema.Boolean },
  PickedMenu: { value: Schema.String },
  PressedCopy: {},
  CopiedPath: { copied: Schema.Boolean },
  /** The error state's revision field. */
  RevisionTyped: { text: Schema.String },
  OpenedRevision: {},
  Fetched: {},
  FetchDone: { message: Schema.String },
  OpenedHistory: {},
  Picked: { path: Schema.String, line: Schema.Int, col: Schema.Int },
  Back: {},
  OpenedSearch: {},
  FocusedFilter: {},
  Focused: {},
  Trust: {},
  Trusted: {},
  TrustFailed: { message: Schema.String },
  /** The `code-viewer.highlightMaxBytes`, `phoneBar` and `phoneTapCard` settings, read once. */
  ReadHighlightMax: { max: Schema.Int, phoneBar: Schema.optionalKey(PhoneBar), phoneTapCard: Schema.optionalKey(Schema.Boolean) },
  /** An item of `viewer.review` asks its host for something (opens a panel, runs a command). */
  SlotAsked: { event: IslandEvents },
  /** `c` or the code's own `c`: a comment on that line. 0 means the place the cursor is at. */
  Commenting: { side: SourceSide, line: Schema.Int },
  CommentTyped: { text: Schema.String },
  CommentSent: {},
  Commented: {},
  CommentFailed: { message: Schema.String },
  ClosedComment: {},
})
export type ViewerMessage = typeof ViewerMessage.Type

const Model = Schema.Struct({
  sourceText: Schema.String,
  source: Schema.NullOr(CodeSource),
  /** The id `viewer.open` names this panel by; empty until its watch starts. */
  panel: Schema.String,
  /** The layout panel this view is drawn in (`IslandInstance`), for Close; empty outside a layout. */
  instance: Schema.String,
  resolved: Schema.NullOr(Resolved),
  title: Schema.String,
  /** The project's name the phone head shows under the title; empty when unknown. */
  project: Schema.String,
  path: Schema.String,
  side: SourceSide,
  /** 0: no line asked for. */
  line: Schema.Int,
  col: Schema.Int,
  file: Schema.NullOr(FileTexts),
  loading: Schema.Boolean,
  fileLoading: Schema.Boolean,
  refused: Schema.String,
  error: Schema.String,
  /** The next step under `error`. */
  recovery: Schema.String,
  fileError: Schema.String,
  filter: Schema.String,
  layout: Layout,
  /** The code area is under 700 px: unified is forced and the tree is a drawer. */
  narrow: Schema.Boolean,
  viewed: Schema.Array(Schema.String),
  folded: Schema.Array(Schema.String),
  treeOpen: Schema.Boolean,
  /** Nobody named or picked a file yet, and there are several: a narrow viewer starts on the whole tree, not on one of them. */
  treeFirst: Schema.Boolean,
  sheet: Schema.NullOr(Sheet),
  /** Where the last click's word sits in the code area: the hover card opens under it. */
  anchor: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  menu: Schema.NullOr(Schema.Literals(['filter', 'more'])),
  copied: Schema.Boolean,
  /** The error state's revision field and its Fetch's outcome. */
  revisionDraft: Schema.String,
  fetching: Schema.Boolean,
  fetchNote: Schema.String,
  /** The current file's outline, for `]` and `[`; read on first use. */
  symbols: Schema.NullOr(Schema.Array(SheetRow)),
  /** A symbol step waiting on the outline. */
  stepping: Schema.Int,
  history: Schema.Array(Place),
  /** `g` was pressed: the next `d` or `r` completes it. */
  pendingG: Schema.Boolean,
  reveal: Schema.Int,
  chunk: Schema.Struct({ count: Schema.Int, delta: Schema.Int }),
  search: Schema.Int,
  trusting: Schema.Boolean,
  trustError: Schema.String,
  highlightMax: Schema.Int,
  /** The keys of the phone bar (`code-viewer.phoneBar`), in order. */
  phoneBar: Schema.Array(PhoneBarItem),
  /** A tap on a name on a phone opens its card (`code-viewer.phoneTapCard`). */
  phoneTapCard: Schema.Boolean,
  /** The phone tap hint was seen this session: never stored. */
  hintSeen: Schema.Boolean,
  /** The line comment being written: the annotations plugin's draft once sent. */
  comment: Schema.NullOr(
    Schema.Struct({ side: SourceSide, line: Schema.Int, text: Schema.String, sending: Schema.Boolean, error: Schema.String, sent: Schema.Boolean }),
  ),
})
type Model = typeof Model.Type

const sideOf = (text: string | undefined): 'base' | 'head' => (text === 'base' ? 'base' : 'head')
const lineOf = (text: string | undefined) => {
  const line = Number(text)
  return Number.isInteger(line) && line > 0 ? line : 0
}

const refusal =
  'Open a viewer from a thread’s menu (Open changes in viewer), or run notre viewer open rev:main with a thread’s changes, a revision, range or pull request.'

/** The panel's params: the source to show and maybe a place in it. */
export class ReadParams extends Command.Service<ReadParams>()('code-viewer/ReadParams', { args: {}, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.sync(() => {
          const text = params.source ?? ''
          return Option.match(decodeSourceText(text), {
            onNone: () => ViewerMessage.Refused({ hint: text === '' ? refusal : `The viewer cannot read the source ${text}. ${refusal}` }),
            onSome: source =>
              ViewerMessage.Located({ sourceText: encodeSource(source), path: params.path ?? '', side: sideOf(params.side), line: lineOf(params.line) }),
          })
        })
    }),
  )
}

/** The layout panel this view is drawn in (`IslandInstance`), so Close runs `tab.close` on it; `''` outside a layout. */
export const ReadPanel = Command.make('code-viewer/ReadPanel', { args: {} }, () =>
  Effect.serviceOption(IslandInstance).pipe(
    Effect.map(found => ViewerMessage.InstanceRead({ instance: Option.match(found, { onNone: () => '', onSome: instance => instance.id }) })),
  ),
)

/** The operation is unregistered, or not exposed to this page: the plugin that serves it is off. */
const OffFailure = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('UnknownOperation') }),
  Schema.Struct({ _tag: Schema.Literals(['OperationDenied', 'UnknownOperation']) }),
])

/** Which next step a failed source read names: turning the workspace plugin back on, or checking the source. */
export class ViewerRecovery {
  static readonly pluginOff = Schema.is(OffFailure)
}

const workspaceOffRecovery = 'The viewer reads code through the workspace plugin, which is off: notre plugins enable workspace.'
const sourceRecovery = 'Check the source names a revision, range or pull request of this repository.'

const ThreadProject = Schema.Struct({ project: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const ProjectNames = Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })) })

/** `vcs.resolveSource`: the pinned base and head and the files between them. */
export class LoadSource extends Command.Service<LoadSource>()('code-viewer/LoadSource', {
  args: { source: CodeSource },
  success: ViewerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source }: { readonly source: CodeSource }) =>
        client.invoke(vcsResolveSource, { source }).pipe(
          Effect.flatMap(resolved => {
            const thread = 'thread' in source ? source.thread : undefined
            const title =
              source._tag === 'ChangeSet'
                ? readThreadTitles(client, [source.thread]).pipe(Effect.map(titles => titleOfThread(titles, source.thread)))
                : Effect.succeed('')
            const projectPath =
              thread === undefined
                ? Effect.succeed(resolved.root)
                : client.invokeById('threads.get', { thread }, { readOnly: true }).pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(ThreadProject)),
                    Effect.map(({ project }) => project ?? ''),
                    Effect.option,
                    Effect.map(Option.getOrElse(() => '')),
                  )
            const project = projectPath.pipe(
              Effect.flatMap(path => {
                if (path === '') return Effect.succeed('')
                const folder =
                  path
                    .split('/')
                    .filter(segment => segment !== '')
                    .at(-1) ?? ''
                return client.invokeById('projects.list', { images: false }, { readOnly: true }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ProjectNames)),
                  Effect.map(({ projects }) => projects.find(entry => entry.path === path)?.name ?? folder),
                  Effect.option,
                  Effect.map(Option.getOrElse(() => folder)),
                )
              }),
            )
            return Effect.all({ title, project }, { concurrency: 2 }).pipe(
              Effect.map(({ title, project }) => ViewerMessage.Resolved({ resolved, title: describeSource(source, title), project })),
            )
          }),
          Effect.match({
            onSuccess: answered => answered,
            onFailure: error =>
              ViewerMessage.Failed({ message: describeError(error), recovery: ViewerRecovery.pluginOff(error) ? workspaceOffRecovery : sourceRecovery }),
          }),
        )
    }),
  )
}

const FileAnswer = Schema.Struct({ text: Schema.String, binary: Schema.Boolean, truncated: Schema.Boolean })

const FileArgs = {
  root: Schema.String,
  path: Schema.String,
  basePath: Schema.NullOr(Schema.String),
  baseRevision: Schema.NullOr(Schema.String),
  headRevision: Schema.NullOr(Schema.String),
}

/** `vcs.file` at the base and the head: one side missing (an added file's base) reads as null. */
export class LoadFile extends Command.Service<LoadFile>()('code-viewer/LoadFile', { args: FileArgs, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = (root: string, revision: string | null, path: string | null) =>
        revision === null || path === null
          ? Effect.succeed(null)
          : client.invokeById('vcs.file', { root, revision, path }, { readOnly: true }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(FileAnswer)))

      return (input: Schema.Struct<typeof FileArgs>['Type']) =>
        Effect.all(
          [read(input.root, input.baseRevision, input.basePath).pipe(Effect.result), read(input.root, input.headRevision, input.path).pipe(Effect.result)],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([base, head]) => {
            const baseText = base._tag === 'Success' ? base.success : null
            const headText = head._tag === 'Success' ? head.success : null
            if (baseText === null && headText === null) {
              const failed = head._tag === 'Failure' ? head.failure : base._tag === 'Failure' ? base.failure : 'This file is on neither side.'
              return ViewerMessage.FileFailed({ path: input.path, message: describeError(failed) })
            }
            return ViewerMessage.Read({
              file: {
                path: input.path,
                base: baseText?.text ?? null,
                head: headText?.text ?? null,
                binary: (baseText?.binary ?? false) || (headText?.binary ?? false),
                truncated: (baseText?.truncated ?? false) || (headText?.truncated ?? false),
              },
            })
          }),
        )
    }),
  )
}

const NavigateArgs = {
  kind: SheetKind,
  source: CodeSource,
  side: SourceSide,
  /** The path in the side's commit: a renamed file's base side is its old path. */
  path: Schema.String,
  /** The head path the panel shows, which the answer carries back so a late one never lands on another file. */
  shown: Schema.String,
  line: Schema.Int,
  col: Schema.Int,
  /** The word at the place, which a reference's snippet marks. */
  word: Schema.String,
  /** The file's lines at the side, for the outline's function-valued constants. */
  text: Schema.String,
}

const emptySheet = (kind: SheetKind): Sheet => ({
  kind,
  loading: false,
  rows: [],
  markdown: null,
  note: null,
  hint: null,
  error: null,
  partial: false,
  filter: '',
  atDefinition: false,
})

/** What the sheet says when a navigation read fails: a plugin that is off is a plain note with its switch, not an error. */
export const failedSheet = (kind: SheetKind, error: unknown): Sheet => ({
  ...emptySheet(kind),
  ...(ViewerRecovery.pluginOff(error) ? { note: 'Definitions and references are off.' } : { error: describeError(error) }),
  hint: 'Code navigation comes from the code-intel plugin: notre plugins enable code-intel.',
})

const row = (fields: Pick<SheetRow, 'path' | 'line' | 'col' | 'text' | 'external'> & Partial<SheetRow>): SheetRow => ({
  depth: 0,
  kind: '',
  matchFrom: 0,
  matchTo: 0,
  ...fields,
})

/** code-intel's `code.*` at a place, called by id: without code-intel the card says which plugin answers it. */
export class Navigate extends Command.Service<Navigate>()('code-viewer/Navigate', { args: NavigateArgs, success: ViewerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: Schema.Struct<typeof NavigateArgs>['Type']) => {
        const at = { source: input.source, side: input.side, path: input.path, line: Math.max(input.line, 1), col: Math.max(input.col, 1) }
        const call = (id: string, body: Schema.Json) => client.invokeById(id, body, { readOnly: true })
        const sheet: Effect.Effect<Sheet, unknown> = (() => {
          switch (input.kind) {
            case 'hover':
              // The definition is asked beside the hover, so a card on the definition itself says it is there.
              return Effect.all(
                [
                  call('code.hover', at).pipe(Effect.flatMap(Schema.decodeUnknownEffect(HoverAnswer))),
                  call('code.definition', at).pipe(Effect.flatMap(Schema.decodeUnknownEffect(DefinitionAnswer)), Effect.option),
                ],
                { concurrency: 2 },
              ).pipe(
                Effect.map(([answer, definition]) => ({
                  ...emptySheet('hover'),
                  markdown: answer.markdown,
                  note: answer.note,
                  hint: answer.hint,
                  partial: answer.partial ?? false,
                  atDefinition: Option.match(definition, {
                    onNone: () => false,
                    onSome: found => found.locations.length > 0 && found.locations.every(each => each.path === input.path && each.line === at.line),
                  }),
                })),
              )
            case 'definition':
              return call('code.definition', at).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(DefinitionAnswer)),
                Effect.map(answer => ({
                  ...emptySheet('definition'),
                  rows: answer.locations.map(each =>
                    row({ path: each.path, line: each.line, col: each.col, text: `${each.path}:${each.line}`, external: each.external }),
                  ),
                  note: answer.note,
                  hint: answer.hint,
                  partial: answer.partial ?? false,
                })),
              )
            case 'references':
              // The definition is asked beside the references, so its row leads the list (VS Code's peek, GitHub's panel).
              return Effect.all(
                [
                  call('code.references', at).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReferencesAnswer))),
                  call('code.definition', at).pipe(Effect.flatMap(Schema.decodeUnknownEffect(DefinitionAnswer)), Effect.option),
                ],
                { concurrency: 2 },
              ).pipe(
                Effect.map(([answer, definition]) => {
                  const defined = Option.match(definition, { onNone: () => [], onSome: found => found.locations })
                  const isDefinition = (path: string, line: number) => defined.some(each => each.path === path && each.line === line)
                  const rows = answer.files.flatMap(file =>
                    file.references.map(each => {
                      const snippet = referenceSnippet(each.preview, input.word, each.col)
                      return row({
                        path: file.path,
                        line: each.line,
                        col: each.col,
                        text: snippet.text,
                        external: file.external,
                        kind: isDefinition(file.path, each.line) ? 'definition' : '',
                        matchFrom: snippet.from,
                        matchTo: snippet.to,
                      })
                    }),
                  )
                  const first = rows.find(each => each.kind === 'definition')?.path
                  return {
                    ...emptySheet('references'),
                    rows: first === undefined ? rows : [...rows.filter(each => each.path === first), ...rows.filter(each => each.path !== first)],
                    note: answer.truncated ? `The first ${answer.total} references.` : answer.note,
                    hint: answer.hint,
                    partial: answer.partial ?? false,
                  }
                }),
              )
            case 'outline':
              return call('code.outline', { source: input.source, side: input.side, path: input.path }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(OutlineAnswer)),
                Effect.map(answer => {
                  const lines = input.text.split('\n')
                  return {
                    ...emptySheet('outline'),
                    rows: flattenOutline(input.path, answer.symbols, line => lines[line - 1] ?? ''),
                    note: answer.note,
                    hint: answer.hint,
                  }
                }),
              )
            case 'help':
              return Effect.succeed(emptySheet('help'))
            case 'review':
              return Effect.succeed(emptySheet('review'))
          }
        })()
        return sheet.pipe(
          Effect.match({
            onSuccess: answered => ViewerMessage.Answered({ kind: input.kind, sheet: answered, shown: input.shown, side: input.side }),
            onFailure: error =>
              ViewerMessage.Answered({
                kind: input.kind,
                shown: input.shown,
                side: input.side,
                sheet: failedSheet(input.kind, error),
              }),
          }),
        )
      }
    }),
  )
}

/** `vcs.source.trust`: the person trusts a fork's head, so language servers may run on it. Human only: a press here. */
export class Trust extends Command.Service<Trust>()('code-viewer/Trust', { args: { source: CodeSource }, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source }: { readonly source: CodeSource }) =>
        client.invoke(vcsSourceTrust, { source, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => ViewerMessage.Trusted(),
            onFailure: error => ViewerMessage.TrustFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The file bar's copy button: the path onto the clipboard. */
export class CopyPath extends Command.Service<CopyPath>()('code-viewer/CopyPath', { args: { path: Schema.String }, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ path }: { readonly path: string }) => copyText(path).pipe(Effect.map(copied => ViewerMessage.CopiedPath({ copied })))),
  )
}

/**
 * `vcs.fetch`, called by id: the error state's Fetch, for a revision the remote has and this clone does not yet. A
 * press here, so it runs only when the person asked.
 */
export class FetchRemote extends Command.Service<FetchRemote>()('code-viewer/FetchRemote', { args: { source: CodeSource }, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ source }: { readonly source: CodeSource }) =>
        client
          .invokeById('vcs.fetch', {
            ...(source.root === undefined ? {} : { root: source.root }),
            ...(source.thread === undefined ? {} : { thread: source.thread }),
          })
          .pipe(
            Effect.match({
              onSuccess: () => ViewerMessage.FetchDone({ message: '' }),
              onFailure: error => ViewerMessage.FetchDone({ message: describeError(error) }),
            }),
          )
    }),
  )
}

const CommentArgs = {
  threadId: Schema.String,
  path: Schema.String,
  side: SourceSide,
  line: Schema.Int,
  text: Schema.String,
  comment: Schema.String,
  revision: Schema.String,
}

/**
 * `annotations.add`, called by id: the line becomes a draft comment of the source's thread, sent with its next message,
 * anchored at the revision it was read at so a rewrite moves it. Without the annotations plugin it says which to enable.
 */
export class AddComment extends Command.Service<AddComment>()('code-viewer/AddComment', { args: CommentArgs, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: Schema.Struct<typeof CommentArgs>['Type']) =>
        client
          .invokeById('annotations.add', {
            threadId: input.threadId,
            text: input.text === '' ? ' ' : input.text,
            comment: input.comment,
            path: input.path,
            startLine: input.line,
            side: input.side === 'base' ? 'old' : 'new',
            ...(input.revision === '' ? {} : { revision: input.revision }),
          })
          .pipe(
            Effect.match({
              onSuccess: () => ViewerMessage.Commented(),
              onFailure: error =>
                ViewerMessage.CommentFailed({
                  message: `${describeError(error)} Line comments come from the annotations plugin: notre plugins enable annotations.`,
                }),
            }),
          )
    }),
  )
}

const ViewerConfig = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })

/** The `code-viewer.phoneBar` and `code-viewer.phoneTapCard` settings; out of reach reads as the defaults. */
const readPhoneOptions = Effect.gen(function* () {
  const client = yield* KernelClient
  return yield* client.invokeById('config.get', { plugin: 'code-viewer' }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ViewerConfig)),
    Effect.map(read => {
      const value = (key: string) => read.settings.find(setting => setting.key === `code-viewer.${key}`)?.value
      return {
        phoneBar: Option.getOrElse(Schema.decodeUnknownOption(PhoneBar)(value('phoneBar')), () => defaultPhoneBar),
        phoneTapCard: value('phoneTapCard') === true,
      }
    }),
    Effect.orElseSucceed(() => ({ phoneBar: defaultPhoneBar, phoneTapCard: false })),
  )
})

/** The `code-viewer.highlightMaxBytes`, `phoneBar` and `phoneTapCard` settings. */
export class LoadHighlightMax extends Command.Service<LoadHighlightMax>()('code-viewer/LoadHighlightMax', { args: {}, success: ViewerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all({
          max: readHighlightMax.pipe(Effect.provideService(KernelClient, client)),
          options: readPhoneOptions.pipe(Effect.provideService(KernelClient, client)),
        }).pipe(Effect.map(({ max, options }) => ViewerMessage.ReadHighlightMax({ max, ...options })))
    }),
  )
}

const threadOf = (source: CodeSource | null) => (source === null ? undefined : source.thread)

/** The text of a line of the file at a side, for the comment's quote; '' past the end. */
const lineText = (file: FileTexts | null, side: 'base' | 'head', line: number) =>
  ((side === 'base' ? file?.base : file?.head) ?? '').split('\n')[line - 1] ?? ''

/** Tells two browser tabs' panels apart: the layout's `p12` repeats across tabs, the page token does not. */
const pageToken = (() => {
  const bytes = new Uint8Array(4)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
})()
let unnamed = 0

/** This panel's `viewer.watch`: it counts as open while this runs, and hears `viewer.open` and `viewer.goto`. */
const watchPanel = ([sourceText]: readonly [string]) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const instance = yield* Effect.serviceOption(IslandInstance)
      const panel = `${Option.match(instance, { onNone: () => `viewer${++unnamed}`, onSome: found => found.id })}@${pageToken}`
      const client = yield* KernelClient
      const location = Option.getOrNull(Option.map(decodeSourceText(sourceText), source => ({ source })))

      return Stream.concat(
        Stream.succeed(ViewerMessage.Attached({ panel })),
        client.stream(viewerWatch, { panel, location }).pipe(
          Stream.map(request => ViewerMessage.Requested({ request })),
          // Without the plugin's server side (a guest, an older server) the panel still reads; nothing reaches it.
          Stream.catch(() => Stream.empty),
        ),
      )
    }),
  )

const ViewerDef = Html.component({ name: 'CodeViewer', model: Model, message: ViewerMessage, events: IslandEvents })

export const FilterField = Html.ref('CodeViewerFilter', 'input')
const focusFilter = HtmlCommand.focus(FilterField, () => ViewerMessage.Focused())

const fileOf = (model: Model, path: string) => model.resolved?.files.find(file => file.path === path)

/** The files the filter keeps, in tree order: what the tree draws and `j`/`k` step through. */
const shownPaths = (model: Model) => {
  if (model.resolved === null) return []
  const viewed = new Set(model.viewed)
  const kept = filterFiles(model.resolved.files, parseFilter(model.filter), path => viewed.has(path))
  return treeOrder(kept.map(file => file.path))
}

/** The Command that reads a file's two sides at the source's pinned revisions. */
const loadFile = (resolved: Resolved, path: string) => {
  const file = resolved.files.find(each => each.path === path)
  const status = file?.status ?? 'modified'
  return LoadFile.make({
    root: resolved.root,
    path,
    basePath: status === 'added' ? null : (file?.oldPath ?? path),
    baseRevision: status === 'added' ? null : (resolved.base?.commitId ?? null),
    headRevision: status === 'deleted' ? null : resolved.head.commitId,
  })
}

/** The filter token the filter menu's "Hide deleted" adds. */
const hideDeleted = '-status:deleted'

/** The identifier around a 1-based column of a line, which a reference's snippet marks. */
const wordAt = (text: string, line: number, col: number) => {
  const lineText = text.split('\n')[line - 1] ?? ''
  const at = Math.max(col - 1, 0)
  const before = /[\w$]*$/u.exec(lineText.slice(0, at))?.[0] ?? ''
  const after = /^[\w$]*/u.exec(lineText.slice(at))?.[0] ?? ''
  return before + after
}

const atPlace = (model: Model): Place => ({ path: model.path, side: model.side, line: model.line, col: model.col })

/** How many places Back keeps: an agent steering a long-lived panel with `viewer.goto` never grows it without end. */
const historyLimit = 100

/** The panel's history with the place it leaves on top, the oldest dropped past `historyLimit`. */
const pushed = (model: Model) => [...model.history, atPlace(model)].slice(-historyLimit)

/** The path one side's commit holds the shown file at: a renamed or copied file's base side is its old path. */
const sidePath = (model: Model, side: SourceSide, path: string) => (side === 'base' ? (fileOf(model, path)?.oldPath ?? path) : path)

/** What asking for a card changes: the help card at once, or a loading card and the language-server call it waits on. */
interface Asking {
  readonly patch: Partial<Model>
  readonly command?: ReturnType<typeof Navigate.make>
}

const asking = (model: Model, kind: SheetKind): Asking => {
  if (kind === 'help') return { patch: { sheet: emptySheet('help') } }
  if (model.source === null || model.path === '') return { patch: {} }
  const text = (model.side === 'base' ? model.file?.base : model.file?.head) ?? ''
  return {
    patch: { sheet: { ...emptySheet(kind), loading: true } },
    command: Navigate.make({
      kind,
      source: model.source,
      side: model.side,
      path: sidePath(model, model.side, model.path),
      shown: model.path,
      line: model.line,
      col: model.col,
      word: wordAt(text, model.line, model.col),
      text: kind === 'outline' ? text : '',
    }),
  }
}

/** The head path the tree lists for a path a side's commit answered: a base-side answer at a renamed file's old path is that file. */
const headPath = (model: Model, side: SourceSide, path: string) =>
  side === 'base' ? (model.resolved?.files.find(file => file.oldPath === path)?.path ?? path) : path
const atText = (place: { readonly side: 'base' | 'head'; readonly line: number }) => (place.line > 0 ? `${place.side}:${place.line}` : '')

/** The panel's keys; `g` waits for its second key. */
const panelKey = (input: { readonly key: string; readonly alt: boolean; readonly pendingG: boolean }): ViewerMessage | undefined => {
  if (input.alt) return input.key === 'ArrowLeft' ? ViewerMessage.Back() : undefined
  if (input.pendingG) {
    if (input.key === 'd') return ViewerMessage.Asked({ kind: 'definition' })
    if (input.key === 'r') return ViewerMessage.Asked({ kind: 'references' })
  }
  switch (input.key) {
    case 'j':
      return ViewerMessage.MovedFile({ delta: 1 })
    case 'k':
      return ViewerMessage.MovedFile({ delta: -1 })
    case 'n':
      return ViewerMessage.MovedChunk({ delta: 1 })
    case 'N':
      return ViewerMessage.MovedChunk({ delta: -1 })
    case ']':
      return ViewerMessage.SteppedSymbol({ delta: 1 })
    case '[':
      return ViewerMessage.SteppedSymbol({ delta: -1 })
    case 'g':
      return ViewerMessage.PressedG()
    case 'K':
      return ViewerMessage.Asked({ kind: 'hover' })
    case 'o':
      return ViewerMessage.Asked({ kind: 'outline' })
    case 't':
      return ViewerMessage.FocusedFilter()
    case 'v':
      return ViewerMessage.ToggledViewed()
    case 'u':
      return ViewerMessage.NextUnviewed()
    case 's':
      return ViewerMessage.ToggledLayout()
    case '/':
      return ViewerMessage.OpenedSearch()
    case 'c':
      return ViewerMessage.Commenting({ side: 'head', line: 0 })
    case '?':
      return ViewerMessage.Asked({ kind: 'help' })
    case 'Escape':
      return ViewerMessage.ClosedSheet()
    default:
      return undefined
  }
}

const keyHelp: ReadonlyArray<readonly [string, string]> = [
  ['j / k', 'Next / previous file'],
  ['n / N', 'Next / previous change'],
  ['] / [', 'Next / previous symbol'],
  ['g d', 'Go to definition'],
  ['g r', 'References'],
  ['K', 'Hover'],
  ['Click a name', 'Its card'],
  ['Ctrl / ⌘ click', 'Go to definition'],
  ['o', 'Outline'],
  ['t', 'Filter files'],
  ['v', 'Viewed'],
  ['u', 'Next unviewed file'],
  ['s', 'Split or unified'],
  ['/', 'Search in the file'],
  ['c', 'Comment on the line'],
  ['Alt ←', 'Back'],
  ['?', 'These keys'],
]

const codeMessage = (event: CodeEvent): ViewerMessage =>
  Match.valueTags(event, {
    Placed: ({ side, line, col, x, y, word, jump }) =>
      ViewerMessage.Placed({
        side,
        line,
        col,
        ...(x === undefined || y === undefined ? {} : { x, y }),
        ...(word === undefined ? {} : { word }),
        ...(jump === undefined ? {} : { jump }),
      }),
    Narrow: ({ narrow }) => ViewerMessage.Narrowed({ narrow }),
    Comment: ({ side, line }) => ViewerMessage.Commenting({ side, line }),
  })

const filterHint = 'Filter: status:a lang:ts path:src is:unviewed changed:only generated:hide'

const fileBarBase = {
  position: 'relative',
  zIndex: 1,
  display: 'flex',
  alignItems: 'center',
  gap: 0.5,
  flex: 'none',
  minHeight: '32px',
  paddingInline: 1,
  borderBottomWidth: '1px',
  borderBottomStyle: 'solid',
  borderBottomColor: 'border',
  backgroundColor: 'bg-raised',
  fontSize: 'xs',
} as const

/** The tree's own look; each place it stands in (column, drawer, page) is one class over it, so no two widths compete. */
const treeBase = {
  display: 'flex',
  flexDirection: 'column',
  width: '280px',
  flex: 'none',
  minHeight: 0,
  borderRightWidth: '1px',
  borderRightStyle: 'solid',
  borderRightColor: 'border',
  backgroundColor: 'bg',
} as const

const checkBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  minHeight: '32px',
  paddingInlineStart: '4px',
  paddingInlineEnd: '4px',
  color: 'fg',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  phone: { minHeight: 'tap' },
} as const

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, boxSizing: 'border-box', backgroundColor: 'bg', color: 'fg' }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'nowrap',
    gap: 1,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    fontSize: 'sm',
  }),
  title: css.class({ fontWeight: 'semibold', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** On a phone the title and its project share one flexible column, cut before the buttons ever are. */
  phoneTitle: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }),
  project: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  sides: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', phone: { display: 'none' } }),
  spacer: css.class({ flex: '1 1 auto' }),
  banner: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'sm',
  }),
  body: css.class({ position: 'relative', display: 'flex', flex: '1 1 auto', minHeight: 0 }),
  tree: css.class(treeBase),
  /** The tree as a drawer over the code: a narrow panel or a phone. */
  drawer: css.class(treeBase, { position: 'absolute', insetBlock: 0, insetInlineStart: 0, zIndex: 2, width: 'min(320px, 88%)', boxShadow: 'popover' }),
  /** The tree as the whole body of a narrow viewer, before a file is picked. */
  treePage: css.class(treeBase, { position: 'absolute', inset: 0, zIndex: 2, width: '100%', borderRightWidth: 0 }),
  /** Behind the drawer: dims the code and closes the drawer on a tap. */
  scrim: css.class({
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    borderWidth: 0,
    padding: 0,
    // The shell's own drawer veil (the phone sidebar's): one backdrop token, no colour of its own.
    backgroundColor: 'backdrop',
    cursor: 'pointer',
  }),
  drawerHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingInlineStart: '12px', fontSize: 'sm', fontWeight: 'semibold' }),
  iconButton: css.class({ minWidth: '32px', minHeight: '32px', phone: { minWidth: 'tap', minHeight: 'tap' } }),
  filterRow: css.class({ position: 'relative', display: 'flex', alignItems: 'center', gap: 0.5, marginInlineEnd: '8px' }),
  invalid: css.class({ margin: 0, paddingInline: 1, paddingBottom: 0.5, color: 'danger-ink', fontSize: 'xs' }),
  filter: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    margin: 1,
    marginInlineEnd: 0,
    minHeight: '32px',
    paddingInlineStart: '28px',
    paddingInlineEnd: '8px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    // One ring: the border steps aside while the focus outline draws.
    _focus: { outlineStyle: 'none' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px', borderColor: 'transparent' },
    phone: { minHeight: 'tap' },
  }),
  /** The magnifier inside the filter field, as Linear's and VS Code's search boxes draw it. */
  filterIcon: css.class({ position: 'absolute', insetInlineStart: '16px', color: 'fg-subtle', pointerEvents: 'none' }),
  /** The filter button's dot while a filter is on (Linear's filter). */
  filterDot: css.class({
    position: 'absolute',
    top: '5px',
    insetInlineEnd: '5px',
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    pointerEvents: 'none',
  }),
  filterTrigger: css.class({ position: 'relative' }),
  chipIcon: css.class({ width: '12px', height: '12px', color: 'fg-muted' }),
  clear: css.class({ phone: { minHeight: 'tap' } }),
  treeIcon: css.class({ width: '14px', height: '14px', flex: 'none', color: 'fg-subtle' }),
  crumbText: css.class({ phone: { display: 'none' } }),
  chips: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, paddingInline: 1, paddingBottom: 0.5 }),
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '22px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap' },
  }),
  invalidChip: css.class({ backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  rows: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', margin: 0, padding: 0, paddingBottom: 2, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '26px',
    paddingInlineEnd: '8px',
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: 'tap', paddingBlock: 0 },
    // Indent guides: one hairline per level, VS Code's tree.
    $raw: {
      backgroundImage: 'repeating-linear-gradient(to right, transparent 0 5px, var(--notre-color-border) 5px 6px, transparent 6px 12px)',
      backgroundSize: 'calc(var(--tree-depth, 0) * 12px) 100%',
      backgroundRepeat: 'no-repeat',
      backgroundPositionX: '8px',
    },
    // The row owns its selected look: a second class setting the same background loses to atomic class order.
    '&[aria-current="true"]': {
      backgroundColor: 'accent-subtle',
      fontWeight: 'semibold',
      $raw: { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
    },
    hoverable: {
      '&[aria-current="true"]:hover': {
        backgroundColor: 'accent-subtle',
        fontWeight: 'semibold',
      },
    },
  }),
  rowName: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowViewed: css.class({ color: 'fg-subtle' }),
  status: css.class({ fontFamily: 'mono', fontSize: 'xs', width: '12px', flex: 'none', textAlign: 'center' }),
  added: css.class({ color: 'success-ink' }),
  deleted: css.class({ color: 'danger-ink' }),
  modified: css.class({ color: 'warning-ink' }),
  count: css.class({ flex: 'none', whiteSpace: 'nowrap', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  main: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0 }),
  /** The open file's header, opaque over the code like GitHub's sticky file header. */
  fileBar: css.class(fileBarBase),
  /** The phone head's file row: the path and place start 16 px in; Viewed ends 16 px from the right. */
  fileBarPhone: css.class(fileBarBase, { paddingInline: 2 }),
  filePath: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'mono',
    direction: 'rtl',
    textAlign: 'left',
  }),
  /** The open file's path on a phone: a muted folder cut at its start beside the bright file name, 14 px mono. */
  phoneFilePath: css.class({
    display: 'flex',
    alignItems: 'baseline',
    width: '100%',
    minWidth: 0,
    overflow: 'hidden',
    fontFamily: 'mono',
    fontSize: 'base',
    whiteSpace: 'nowrap',
  }),
  pathFolder: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    direction: 'rtl',
    textAlign: 'left',
    color: 'fg-muted',
  }),
  pathName: css.class({ flex: '0 0 auto', color: 'fg', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  pathArrow: css.class({ flex: 'none', color: 'fg-muted', whiteSpace: 'nowrap' }),
  /** The open file's path and its place in the list, stacked on a phone so the path keeps its width. */
  fileText: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }),
  filePlace: css.class({
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    fontVariantNumeric: 'tabular-nums',
  }),
  progress: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', phone: { display: 'none' } }),
  check: css.class(checkBase),
  checkPhone: css.class(checkBase, { paddingInlineEnd: '0px' }),
  crumb: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    fontFamily: 'mono',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    phone: { minWidth: 'tap', minHeight: 'tap', justifyContent: 'center' },
  }),
  codeWrap: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }),
  code: css.class({
    position: 'relative',
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'auto',
    fontFamily: 'mono',
    fontSize: 'xs',
    backgroundColor: 'bg-code',
  }),
  note: css.class({ margin: 0, padding: 1.5, color: 'fg-muted', fontSize: 'sm' }),
  /** What every card over the code shares; where it sits is its kind's own class. */
  sheet: css.class({ position: 'absolute', zIndex: 3, display: 'flex', flexDirection: 'column', backgroundColor: 'bg-raised' }),
  /** The keys and a definition list: a card at the top right; a bottom sheet on a phone. */
  float: css.class({
    insetInlineEnd: '8px',
    insetBlockStart: '8px',
    width: 'min(440px, calc(100% - 16px))',
    maxHeight: '60%',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    boxShadow: 'popover',
    phone: { insetInlineStart: 0, insetInlineEnd: 0, insetBlockStart: 'auto', insetBlockEnd: 0, width: '100%', maxHeight: '70%' },
  }),
  /** The hover card, under the word it is about (VS Code's hover); a bottom sheet on a phone. */
  hover: css.class({
    width: 'max-content',
    minWidth: '240px',
    maxWidth: 'min(560px, calc(100% - 16px))',
    maxHeight: '50%',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    boxShadow: 'popover',
    phone: { insetInlineStart: 0, insetBlockEnd: 0, width: '100%', maxWidth: '100%', maxHeight: '70%' },
  }),
  /** The hover's first line: the signature, its precision badge and the close button, with no band above it. */
  hoverHead: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 0.5,
    paddingInlineStart: '12px',
    paddingInlineEnd: '4px',
    minHeight: 0,
  }),
  hoverBody: css.class({ flex: '1', minWidth: 0, overflowY: 'auto', fontSize: 'sm' }),
  hoverAside: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flex: 'none' }),
  /** References and a definition list, docked along the bottom of the code (VS Code's references panel). */
  dock: css.class({
    insetInlineStart: 0,
    insetInlineEnd: 0,
    insetBlockEnd: 0,
    maxHeight: '45%',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { maxHeight: '70%', boxShadow: 'popover' },
  }),
  /** The outline beside the code, a column of its own (VS Code's outline view). */
  outline: css.class({
    display: 'flex',
    flexDirection: 'column',
    width: '260px',
    flex: 'none',
    minHeight: 0,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    backgroundColor: 'bg',
  }),
  handle: css.class({
    display: 'none',
    phone: { display: 'block', alignSelf: 'center', width: '36px', height: '4px', marginTop: 0.75, borderRadius: 'sm', backgroundColor: 'border' },
  }),
  sheetHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingBlock: 0.5, paddingInline: 1.5, fontSize: 'sm', fontWeight: 'semibold' }),
  sheetBody: css.class({ overflowY: 'auto', paddingInline: 1.5, paddingBottom: 1, fontSize: 'sm' }),
  sheetFilter: css.class({
    marginInline: 1.5,
    marginBottom: 0.5,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
  // A hover's signature reads as code, not as a framed block: one container level, so the fence's frame and bar drop
  // (VS Code's and GitHub's hovers).
  markdown: css.class({
    minWidth: 0,
    overflowX: 'auto',
    fontSize: 'sm',
    '& [data-markdown-code]': { borderWidth: 0, backgroundColor: 'transparent', marginBlock: 0 },
    '& [data-markdown-code] > :first-child': { display: 'none' },
    '& [data-markdown-code] pre': { paddingInline: 0, paddingBlock: 0, backgroundColor: 'transparent', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
    '& [data-markdown-code] code': { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
    '& > :first-child': { marginTop: 0 },
    '& > :last-child': { marginBottom: 0 },
  }),
  badge: css.class({ paddingInline: 0.75, borderRadius: 'sm', backgroundColor: 'bg-muted', color: 'fg-muted', fontSize: 'xs', fontWeight: 'normal' }),
  partialBadge: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  /** Where the reader already is: a line of text above the actions, since there is nowhere to go. */
  sheetHere: css.class({ flexBasis: '100%', color: 'fg-muted', fontSize: 'sm' }),
  sheetActions: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { '& > button': { flexGrow: 1 } },
  }),
  group: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingTop: 1,
    paddingBottom: 0.25,
    paddingInline: 1,
    fontFamily: 'mono',
    fontSize: 'xs',
    fontWeight: 'semibold',
    color: 'fg',
  }),
  lineNumber: css.class({
    width: '4ch',
    flex: 'none',
    color: 'fg-subtle',
    fontFamily: 'mono',
    fontSize: 'xs',
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
  }),
  snippet: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'pre',
    fontFamily: 'mono',
    fontSize: 'xs',
    // A phone wraps a long line onto a second one instead of cutting it.
    phone: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', display: '-webkit-box', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } },
  }),
  /** A reference row: one height, 48 px on a phone, the snippet free to take two lines there. */
  refRow: css.class({ alignItems: 'baseline', paddingBlock: 0.25, phone: { minHeight: '48px', alignItems: 'center' } }),
  definitionRow: css.class({ $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } }),
  definitionNumber: css.class({ color: 'accent-ink', fontWeight: 'semibold' }),
  visuallyHidden: css.class({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }),
  match: css.class({ backgroundColor: 'warning-subtle', color: 'fg', borderRadius: 'xs' }),
  kindIcon: css.class({ width: '14px', height: '14px', flex: 'none' }),
  kindFunction: css.class({ color: 'agent-4' }),
  kindType: css.class({ color: 'info-ink' }),
  kindClass: css.class({ color: 'warning-ink' }),
  kindValue: css.class({ color: 'accent-ink' }),
  /** The error state: the message centred in the panel, under the bar that stays. */
  failure: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    flex: '1 1 auto',
    padding: 3,
    textAlign: 'center',
    // The block sits at a third of the height, where the eye lands, not at the centre.
    '&::before': { content: '""', flex: '1 1 0' },
    '&::after': { content: '""', flex: '2 1 0' },
  }),
  failureRow: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 1 }),
  failureTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  // A command reads on its own line, so it can be copied whole.
  failureText: css.class({
    margin: 0,
    maxWidth: '520px',
    color: 'fg-muted',
    fontSize: 'sm',
    '& code': { display: 'block', width: 'fit-content', marginInline: 'auto', marginBlock: 0.5 },
  }),
  failureActions: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, marginTop: 1 }),
  revisionInput: css.class({
    minHeight: '32px',
    width: '240px',
    maxWidth: '100%',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontFamily: 'mono',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
  kbd: css.class({
    fontFamily: 'mono',
    fontSize: 'xs',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    color: 'fg-muted',
  }),
  commentForm: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  commentLabel: css.class({ fontSize: 'xs', color: 'fg-muted', fontFamily: 'mono' }),
  commentInput: css.class({
    minHeight: '44px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    resize: 'vertical',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  commentActions: css.class({ display: 'flex', gap: 1 }),
  commentButton: css.class({ phone: { minHeight: 'tap' } }),
  keyRow: css.class({ display: 'flex', justifyContent: 'space-between', gap: 2, paddingBlock: 0.25 }),
  /** The phone tap hint under the bar, until a first card opened this session. */
  tapHint: css.class({
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'info-subtle',
    color: 'info-ink',
    fontSize: 'xs',
  }),
  /** The same hint on a phone with a bottom bar: right above it, in the code column. */
  tapHintBar: css.class({
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'center',
  }),
  /** The thumb's keys on a phone: 44 px targets along the bottom (Working Copy's and GitHub mobile's bar). */
  bottomBar: css.class({
    display: 'none',
    phone: {
      display: 'grid',
      gridTemplateColumns: 'repeat(var(--bar-n), 1fr)',
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      backgroundColor: 'bg-raised',
    },
  }),
  barButton: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 0.25,
    minHeight: '52px',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _disabled: { color: 'fg-subtle', cursor: 'not-allowed' },
    '&[aria-pressed="true"]': { color: 'accent-ink', $raw: { boxShadow: 'inset 0 2px 0 var(--notre-color-accent)' } },
  }),
}

const statusLetter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C' } as const
const statusClass = { added: styles.added, modified: styles.modified, deleted: styles.deleted, renamed: styles.modified, copied: styles.added } as const

const sheetTitle = {
  hover: 'Hover card',
  definition: 'Definition',
  references: 'References',
  outline: 'Outline',
  help: 'Keys',
  review: 'Review',
} as const satisfies Record<SheetKind, string>

/** The model on a new file: its place reset, its outline unread. */
const onFile = (model: Model, path: string, place: { readonly side?: 'base' | 'head'; readonly line?: number; readonly col?: number } = {}) => ({
  path,
  side: place.side ?? model.side,
  line: place.line ?? 0,
  col: place.col ?? 0,
  symbols: path === model.path ? model.symbols : null,
  anchor: null,
  copied: false,
  treeFirst: false,
  fileError: '',
  fileLoading: model.resolved !== null && (path !== model.file?.path || model.file === null),
  reveal: model.reveal + 1,
})

export const CodeViewerNoDeps = ViewerDef.make({
  init: $ =>
    $.set({
      sourceText: '',
      source: null,
      panel: '',
      instance: '',
      resolved: null,
      title: '',
      project: '',
      path: '',
      side: 'head',
      line: 0,
      col: 0,
      file: null,
      loading: true,
      fileLoading: false,
      refused: '',
      error: '',
      recovery: '',
      fileError: '',
      filter: '',
      layout: 'split',
      narrow: false,
      viewed: [],
      folded: [],
      treeOpen: false,
      treeFirst: false,
      sheet: null,
      anchor: null,
      menu: null,
      copied: false,
      revisionDraft: '',
      fetching: false,
      fetchNote: '',
      symbols: null,
      stepping: 0,
      history: [],
      pendingG: false,
      reveal: 0,
      chunk: { count: 0, delta: 1 },
      search: 0,
      trusting: false,
      trustError: '',
      highlightMax: defaultHighlightMax,
      phoneBar: defaultPhoneBar,
      phoneTapCard: false,
      hintSeen: false,
      comment: null,
    }).run(
      viewerUrl.load(values => ViewerMessage.ReadUrl(values)),
      ReadParams.make(),
      ReadPanel.make(),
      LoadHighlightMax.make(),
    ),
  update: {
    Located: ($, { sourceText, path, side, line }) =>
      Option.match(decodeSourceText(sourceText), {
        onNone: () => $.evolve({ loading: false, refused: refusal }),
        onSome: source =>
          $.evolve({
            sourceText,
            source,
            loading: true,
            error: '',
            refused: '',
            path: $.model.path === '' ? path : $.model.path,
            side: $.model.path === '' ? side : $.model.side,
            line: $.model.line === 0 ? line : $.model.line,
          }).run(LoadSource.make({ source })),
      }),
    Refused: ($, { hint }) => $.evolve({ loading: false, refused: hint }),
    Resolved: ($, { resolved, title, project }) => {
      const order = treeOrder(resolved.files.map(file => file.path))
      const viewed = new Set($.model.viewed)
      const file = resolved.source._tag === 'File' ? resolved.source.path : $.model.path
      const path = file !== '' ? file : (order.find(each => !viewed.has(each)) ?? order[0] ?? '')
      // A second read of the same source (a trusted head, a fetch) keeps the tree up while nobody picked a file.
      const treeFirst = resolved.files.length > 1 && (file === '' || $.model.treeFirst)
      const next = $.evolve({ resolved, title, project, loading: false, error: '', path, file: null, fileLoading: path !== '', treeFirst }).emit(
        IslandEvents.TitleChanged({ title }),
      )
      return path === '' ? next : next.run(loadFile(resolved, path))
    },
    Failed: ($, { message, recovery }) => $.evolve({ loading: false, error: message, recovery }),
    Read: ($, { file }) => (file.path === $.model.path ? $.evolve({ file, fileLoading: false, fileError: '', reveal: $.model.reveal + 1 }) : $),
    FileFailed: ($, { path, message }) => (path === $.model.path ? $.evolve({ fileLoading: false, fileError: message, file: null }) : $),
    ReadUrl: ($, { q, file, at }) => {
      const [side, line] = at.split(':')
      const moved = file !== '' && file !== $.model.path
      const next = $.evolve({
        filter: q,
        ...(file === '' ? {} : { path: file, treeFirst: false }),
        ...(at === '' ? {} : { side: sideOf(side), line: lineOf(line), reveal: $.model.reveal + 1 }),
      })
      return moved && $.model.resolved !== null ? next.evolve({ fileLoading: true, symbols: null }).run(loadFile($.model.resolved, file)) : next
    },
    Attached: ($, { panel }) => $.evolve({ panel }),
    InstanceRead: ($, { instance }) => $.evolve({ instance }),
    Requested: ($, { request }) => {
      if (request._tag === 'Goto') {
        const place = { side: request.side, line: request.line ?? 0, col: request.col ?? 0 }
        const moved = $.evolve({ history: pushed($.model), ...onFile($.model, request.path, place) })
        return request.path !== $.model.path && $.model.resolved !== null ? moved.run(loadFile($.model.resolved, request.path)) : moved
      }
      const location = request.location
      const sourceText = encodeSource(location.source)
      const place = { path: location.path ?? '', side: location.side ?? 'head', line: location.line ?? 0, col: location.col ?? 0 }
      if (sourceText !== $.model.sourceText)
        return $.evolve({
          sourceText,
          source: location.source,
          resolved: null,
          file: null,
          loading: true,
          error: '',
          history: [],
          treeFirst: false,
          ...place,
        }).run(LoadSource.make({ source: location.source }))
      if (place.path === '' || $.model.resolved === null) return $.evolve({ line: place.line, side: place.side, reveal: $.model.reveal + 1 })
      const moved = $.evolve({ history: pushed($.model), ...onFile($.model, place.path, place) })
      return place.path !== $.model.path ? moved.run(loadFile($.model.resolved, place.path)) : moved
    },
    Filtered: ($, { text }) => $.evolve({ filter: text }).run(viewerUrl.save({ q: text })),
    RemovedChip: ($, { raw }) => {
      const text = withoutToken($.model.filter, raw)
      return $.evolve({ filter: text }).run(viewerUrl.save({ q: text }))
    },
    SelectedFile: ($, { path }) => {
      if ($.model.resolved === null) return $
      const next = $.evolve({ ...onFile($.model, path), treeOpen: false, sheet: null })
      return (path === $.model.path && $.model.file !== null ? next : next.run(loadFile($.model.resolved, path))).run(viewerUrl.save({ file: path, at: '' }))
    },
    ToggledDir: ($, { path }) => $.evolve({ folded: $.model.folded.includes(path) ? $.model.folded.filter(each => each !== path) : [...$.model.folded, path] }),
    ToggledTree: $ => $.evolve({ treeOpen: !($.model.treeOpen || $.model.treeFirst), treeFirst: false }),
    MovedFile: ($, { delta }) => {
      const paths = shownPaths($.model)
      if (paths.length === 0 || $.model.resolved === null) return $
      const at = paths.indexOf($.model.path)
      const path = paths[at === -1 ? 0 : (at + delta + paths.length) % paths.length] ?? $.model.path
      return $.evolve(onFile($.model, path)).run(loadFile($.model.resolved, path), viewerUrl.save({ file: path, at: '' }))
    },
    MovedChunk: ($, { delta }) => $.evolve({ chunk: { count: $.model.chunk.count + 1, delta }, pendingG: false }),
    SteppedSymbol: ($, { delta }) => {
      if ($.model.source === null || $.model.path === '') return $
      const symbols = $.model.symbols
      if (symbols === null)
        return $.evolve({ stepping: delta }).run(
          Navigate.make({
            kind: 'outline',
            source: $.model.source,
            side: $.model.side,
            path: sidePath($.model, $.model.side, $.model.path),
            shown: $.model.path,
            line: 1,
            col: 1,
            word: '',
            text: ($.model.side === 'base' ? $.model.file?.base : $.model.file?.head) ?? '',
          }),
        )
      const line = $.model.line
      const target = delta > 0 ? symbols.find(each => each.line > line) : symbols.findLast(each => each.line < line)
      return target === undefined ? $ : $.evolve({ line: target.line, col: target.col, reveal: $.model.reveal + 1 })
    },
    SetLayout: ($, { layout }) => $.evolve({ layout, menu: null }),
    ToggledLayout: $ => $.evolve({ layout: $.model.layout === 'split' ? 'unified' : 'split' }),
    ToggledViewed: $ =>
      $.model.path === ''
        ? $
        : $.evolve({
            viewed: $.model.viewed.includes($.model.path) ? $.model.viewed.filter(each => each !== $.model.path) : [...$.model.viewed, $.model.path],
          }),
    NextUnviewed: $ => {
      const paths = shownPaths($.model)
      const at = paths.indexOf($.model.path)
      const rotated = [...paths.slice(at + 1), ...paths.slice(0, at + 1)]
      const path = rotated.find(each => !$.model.viewed.includes(each) && each !== $.model.path)
      return path === undefined || $.model.resolved === null
        ? $
        : $.evolve(onFile($.model, path)).run(loadFile($.model.resolved, path), viewerUrl.save({ file: path, at: '' }))
    },
    Placed: ($, { side, line, col, x, y, word, jump }) => {
      const placed = $.evolve({ side, line, col, pendingG: false, ...(x === undefined || y === undefined ? {} : { anchor: { x, y } }) })
      // Cmd/Ctrl-click jumps to the definition (VS Code); a plain click on a name opens its card with Go to definition and
      // Find references (GitHub's code view). A phone keeps its bottom bar unless phoneTapCard turns the card on; the
      // first card the tap opens clears the hint that taught it.
      const kind = jump === true ? 'definition' : word === true && (!$.model.narrow || $.model.phoneTapCard) ? 'hover' : undefined
      if (kind === undefined) return placed
      const shown = kind === 'hover' && placed.model.narrow ? placed.evolve({ hintSeen: true }) : placed
      const asked = asking(shown.model, kind)
      const next = shown.evolve({ menu: null, ...asked.patch })
      return asked.command === undefined ? next : next.run(asked.command)
    },
    Narrowed: ($, { narrow }) => (narrow === $.model.narrow ? $ : $.evolve({ narrow })),
    PressedG: $ => $.evolve({ pendingG: true }),
    Asked: ($, { kind }) => {
      if (kind === 'review') return $.evolve({ sheet: emptySheet('review'), pendingG: false, menu: null })
      const asked = asking($.model, kind)
      const next = $.evolve({ pendingG: false, menu: null, ...asked.patch })
      return asked.command === undefined ? next : next.run(asked.command)
    },
    Answered: ($, { kind, sheet: asked, shown, side }) => {
      // An outline asked on another file (the person moved on before it came back) is no outline of this one.
      const current = shown === $.model.path
      // A base-side answer names base-tree paths: the tree and `loadFile` know a file by its head path.
      const sheet =
        side === 'base' ? { ...asked, rows: asked.rows.map(each => (each.external ? each : { ...each, path: headPath($.model, side, each.path) })) } : asked
      if (kind === 'outline' && $.model.stepping !== 0) {
        if (!current) return $.evolve({ stepping: 0 })
        const delta = $.model.stepping
        const line = $.model.line
        const target = delta > 0 ? sheet.rows.find(each => each.line > line) : sheet.rows.findLast(each => each.line < line)
        return $.evolve({
          symbols: sheet.rows,
          stepping: 0,
          ...(target === undefined ? {} : { line: target.line, col: target.col, reveal: $.model.reveal + 1 }),
        })
      }
      // A definition with one place goes there at once (VS Code's F12); a list opens the card to pick from.
      const [only] = sheet.rows
      if (kind === 'definition' && sheet.rows.length === 1 && only !== undefined && !only.external && sheet.error === null && $.model.resolved !== null) {
        const place = { side, line: only.line, col: only.col }
        const moved = $.evolve({ history: pushed($.model), ...onFile($.model, only.path, place), sheet: null }).run(
          viewerUrl.save({ file: only.path, at: atText(place) }, 'push'),
        )
        return only.path === $.model.path ? moved : moved.run(loadFile($.model.resolved, only.path))
      }
      return $.evolve({ sheet, ...(kind === 'outline' && current ? { symbols: sheet.rows } : {}) })
    },
    ClosedSheet: $ => $.evolve({ sheet: null, pendingG: false }),
    CloseViewer: $ => ($.model.instance === '' ? $ : $.emit(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: $.model.instance } }))),
    SheetFiltered: ($, { text }) => ($.model.sheet === null ? $ : $.evolve({ sheet: { ...$.model.sheet, filter: text } })),
    ToggledMenu: ($, { menu, open }) => $.evolve({ menu: open ? menu : $.model.menu === menu ? null : $.model.menu }),
    PickedMenu: ($, { value }) => {
      const closed = $.evolve({ menu: null })
      const refilter = (text: string) => closed.evolve({ filter: text }).run(viewerUrl.save({ q: text }))
      if (value === 'clear') return refilter('')
      if (value === 'hide-deleted') {
        const has = parseFilter($.model.filter).tokens.some(token => token.raw === hideDeleted)
        return refilter(has ? withoutToken($.model.filter, hideDeleted) : `${$.model.filter} ${hideDeleted}`.trim())
      }
      if (value.startsWith('lang:')) {
        const has = parseFilter($.model.filter).tokens.some(token => token.raw === value)
        return refilter(has ? withoutToken($.model.filter, value) : `${$.model.filter} ${value}`.trim())
      }
      return closed
    },
    PressedCopy: $ => ($.model.path === '' ? $ : $.run(CopyPath.make({ path: $.model.path }))),
    CopiedPath: ($, { copied }) => $.evolve({ copied }),
    RevisionTyped: ($, { text }) => $.evolve({ revisionDraft: text }),
    OpenedRevision: $ => {
      const at = $.model.source
      const typed = $.model.revisionDraft.trim()
      if (at === null || typed === '') return $
      return Option.match(
        Schema.decodeUnknownOption(CodeSource)({
          _tag: 'Revision',
          ...(at.root === undefined ? {} : { root: at.root }),
          ...(at.thread === undefined ? {} : { thread: at.thread }),
          revision: typed,
        }),
        {
          onNone: () => $.evolve({ fetchNote: `${typed} is not a revision name: type a bookmark, a change or commit id.` }),
          onSome: source =>
            $.evolve({ source, sourceText: encodeSource(source), loading: true, error: '', fetchNote: '', revisionDraft: '' }).run(LoadSource.make({ source })),
        },
      )
    },
    Fetched: $ => ($.model.source === null ? $ : $.evolve({ fetching: true, fetchNote: '' }).run(FetchRemote.make({ source: $.model.source }))),
    FetchDone: ($, { message }) =>
      message !== '' || $.model.source === null
        ? $.evolve({ fetching: false, fetchNote: message })
        : $.evolve({ fetching: false, fetchNote: '', loading: true, error: '' }).run(LoadSource.make({ source: $.model.source })),
    OpenedHistory: $ => {
      const thread = threadOf($.model.source)
      // Through `page.panel.open`, not a raw layout open: the shell returns to the VCS panel already open instead of adding one.
      return $.emit(
        IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'vcs-history', params: thread === undefined ? {} : { threadId: thread } } }),
      )
    },
    Picked: ($, { path, line, col }) => {
      if ($.model.resolved === null) return $
      const place = { side: $.model.side, line, col }
      const moved = $.evolve({ history: pushed($.model), ...onFile($.model, path, place), sheet: null })
      const saved = moved.run(viewerUrl.save({ file: path, at: atText(place) }, 'push'))
      return path === $.model.path ? saved : saved.run(loadFile($.model.resolved, path))
    },
    Back: $ => {
      const last = $.model.history.at(-1)
      if (last === undefined || $.model.resolved === null) return $
      const moved = $.evolve({ history: $.model.history.slice(0, -1), ...onFile($.model, last.path, last) })
      return last.path === $.model.path ? moved : moved.run(loadFile($.model.resolved, last.path))
    },
    OpenedSearch: $ => $.evolve({ search: $.model.search + 1 }),
    FocusedFilter: $ => $.evolve({ treeOpen: true }).run(focusFilter),
    Focused: $ => $,
    Trust: $ => ($.model.source === null ? $ : $.evolve({ trusting: true, trustError: '' }).run(Trust.make({ source: $.model.source }))),
    Trusted: $ => ($.model.source === null ? $ : $.evolve({ trusting: false }).run(LoadSource.make({ source: $.model.source }))),
    TrustFailed: ($, { message }) => $.evolve({ trusting: false, trustError: message }),
    ReadHighlightMax: ($, { max, phoneBar, phoneTapCard }) =>
      $.evolve({
        highlightMax: max,
        ...(phoneBar === undefined ? {} : { phoneBar }),
        ...(phoneTapCard === undefined ? {} : { phoneTapCard }),
      }),
    SlotAsked: ($, { event }) => $.emit(event),
    Commenting: ($, { side, line }) => {
      if ($.model.path === '' || $.model.file === null) return $
      // The panel's `c` names no line: the place the cursor is at, else the first line.
      const at = line > 0 ? { side, line } : { side: $.model.side, line: Math.max($.model.line, 1) }
      return $.evolve({ comment: { ...at, text: '', sending: false, error: '', sent: false }, pendingG: false })
    },
    CommentTyped: ($, { text }) => ($.model.comment === null ? $ : $.evolve({ comment: { ...$.model.comment, text, sent: false } })),
    CommentSent: $ => {
      const comment = $.model.comment
      const resolved = $.model.resolved
      if (comment === null || resolved === null || comment.text.trim() === '') return $
      const threadId = threadOf($.model.source)
      if (threadId === undefined)
        return $.evolve({ comment: { ...comment, error: 'A line comment belongs to a thread: open the viewer from a thread to comment.' } })
      const revision = comment.side === 'base' ? (resolved.base?.changeId ?? '') : resolved.head.changeId
      return $.evolve({ comment: { ...comment, sending: true, error: '' } }).run(
        AddComment.make({
          threadId,
          path: $.model.path,
          side: comment.side,
          line: comment.line,
          text: lineText($.model.file, comment.side, comment.line),
          comment: comment.text.trim(),
          revision,
        }),
      )
    },
    Commented: $ => ($.model.comment === null ? $ : $.evolve({ comment: { ...$.model.comment, text: '', sending: false, sent: true } })),
    CommentFailed: ($, { message }) => ($.model.comment === null ? $ : $.evolve({ comment: { ...$.model.comment, sending: false, error: message } })),
    ClosedComment: $ => $.evolve({ comment: null }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('viewerUrl', viewerUrl.changes.pipe(Stream.map(values => ViewerMessage.ReadUrl(values)))),
    model.sourceText === '' ? false : Subscription.make('watch', [model.sourceText] as const, watchPanel),
  ],
  view: (h, model) => {
    const root = { 'data-code-viewer': '' }
    if (model.refused !== '')
      return h.section
        .attrs(root)
        .onMount(narrowMount())
        .class(styles.panel)
        .children(PanelParts.empty(h, { icon: iconMasks.code, title: 'Nothing to show yet', text: model.refused, marker: 'data-code-viewer-empty' }))
    if (model.error !== '') return failureView(h, model)
    const resolved = model.resolved
    if (resolved === null || model.loading)
      return h.section
        .attrs(root)
        .attr('aria-busy', 'true')
        .onMount(narrowMount())
        .class(styles.panel)
        .children(PanelParts.loading(h, { label: 'Reading the source', rows: 4, marker: 'data-code-viewer-loading' }))
    const parsed = parseFilter(model.filter)
    const viewedSet = new Set(model.viewed)
    const kept = filterFiles(resolved.files, parsed, path => viewedSet.has(path))
    const rows = treeRows(
      kept.map(file => file.path),
      model.folded,
    )
    const drawer = model.narrow
    const treePage = drawer && model.treeFirst && resolved.files.length > 1
    const treeShown = !drawer || model.treeOpen || treePage
    const current = fileOf(model, model.path)
    const outlineColumn = model.sheet?.kind === 'outline' && !model.narrow
    const viewedCount = resolved.files.filter(file => viewedSet.has(file.path)).length
    const crumb = model.history.at(-1)
    const thread = threadOf(model.source)
    const hasReview = thread !== undefined && slotSource().ordered('viewer.review', { threadId: thread, source: model.sourceText }).length > 0
    const bar = model.phoneBar.flatMap(id => {
      const button = barButtonOf(h, model, id, hasReview)
      return button === undefined ? [] : [button]
    })
    const phoneHead = model.narrow && model.phoneBar.length > 0
    const listed = shownPaths(model)
    const listedAt = listed.indexOf(model.path)
    const place = [listedAt >= 0 ? `File ${listedAt + 1} of ${listed.length}` : '', placeCounts(current)].filter(part => part !== '').join(', ')
    const filesLabel =
      kept.length < resolved.files.length
        ? `${kept.length} of ${TextKit.plural({ count: resolved.files.length, one: 'file' })}`
        : TextKit.plural({ count: resolved.files.length, one: 'file' })
    const tapHint =
      model.phoneTapCard && model.narrow && !model.hintSeen
        ? h.p
            .attr('data-code-viewer-tap-hint', '')
            .class(phoneHead ? styles.tapHintBar : styles.tapHint)
            .children('Touch a name for its definition and references')
        : []
    const fileStep = (direction: 'previous' | 'next') =>
      h.button
        .attr('type', 'button')
        .attr(direction === 'previous' ? 'data-code-viewer-file-previous' : 'data-code-viewer-file-next', '')
        .attr('aria-label', direction === 'previous' ? 'Previous file' : 'Next file')
        .attr('aria-keyshortcuts', direction === 'previous' ? 'k' : 'j')
        .class(classes(buttonClasses.ghostXs, styles.iconButton))
        .on('click', () => ViewerMessage.MovedFile({ delta: direction === 'previous' ? -1 : 1 }))
        .children(h.span.class(direction === 'previous' ? iconMasks.arrowLeft : iconMasks.arrowRight).attr('aria-hidden', 'true'))
    const backButton = () =>
      crumb === undefined
        ? []
        : [
            h.button
              .attr('type', 'button')
              .attr('data-code-viewer-crumb', '')
              .attr('aria-label', `Back to ${crumb.path}:${crumb.line}`)
              .attr('aria-keyshortcuts', 'Alt+ArrowLeft')
              .class(classes(buttonClasses.ghostXs, styles.crumb))
              .on('click', () => ViewerMessage.Back())
              .children(
                h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true'),
                // A phone keeps the arrow alone: the file bar's path already names where the reader is.
                h.span.class(styles.crumbText).children(`from ${crumb.path.split('/').at(-1) ?? crumb.path}${crumb.line > 0 ? `:${crumb.line}` : ''}`),
              ),
          ]
    const treeButton = () =>
      h.button
        .attr('type', 'button')
        .attr('data-code-viewer-tree-toggle', '')
        .attr('aria-expanded', String(treeShown))
        .attr('data-tip', 'Files (t)')
        .class(buttonClasses.ghostSm)
        .on('click', () => ViewerMessage.ToggledTree())
        .children(filesLabel)
    const filePathLabel = () =>
      h.span
        .attr('data-code-viewer-file-path', '')
        .attr('data-tip', model.path)
        .class(styles.filePath)
        .children(h.bdi.children(current?.oldPath === null || current === undefined ? model.path : `${current.oldPath} → ${model.path}`))
    /** On a phone the folder reads muted and cuts at its start; the file name stays whole and bright. */
    const phonePathLabel = () => {
      const oldPath = current?.oldPath ?? null
      const parts = (path: string) => {
        const slash = path.lastIndexOf('/')
        return { folder: slash < 0 ? '' : path.slice(0, slash + 1), name: path.slice(slash + 1) }
      }
      const pieces = (path: string, key: string) => {
        const { folder, name } = parts(path)
        return [
          ...(folder === ''
            ? []
            : [h.span.key(`${key}:folder`).attr('data-code-viewer-path-folder', '').class(styles.pathFolder).children(h.bdi.children(folder))]),
          ...(name === '' ? [] : [h.span.key(`${key}:name`).attr('data-code-viewer-path-name', '').class(styles.pathName).children(name)]),
        ]
      }
      return h.span
        .attr('data-code-viewer-file-path', '')
        .attr('data-tip', model.path)
        .class(styles.phoneFilePath)
        .children(
          ...(oldPath === null ? [] : [...pieces(oldPath, 'old'), h.span.key('arrow').class(styles.pathArrow).children('→')]),
          ...pieces(model.path, 'new'),
        )
    }
    const copyButton = () =>
      h.button
        .attr('type', 'button')
        .attr('data-code-viewer-copy-path', '')
        .attr('aria-label', model.copied ? 'Path copied' : 'Copy path')
        .class(classes(buttonClasses.ghostXs, styles.iconButton))
        .on('click', () => ViewerMessage.PressedCopy())
        .children(h.span.class(model.copied ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true'))
    const viewedBox = () =>
      h.label
        .attr('data-code-viewer-viewed', '')
        .attr('aria-keyshortcuts', 'v')
        .class(phoneHead ? styles.checkPhone : styles.check)
        .children(
          h.input
            .attr('type', 'checkbox')
            .attr('data-code-viewer-viewed-box', '')
            .checked(viewedSet.has(model.path))
            .on('change', () => ViewerMessage.ToggledViewed()),
          'Viewed',
        )
    return h.section
      .attrs(root)
      .onMount(narrowMount())
      .attr('data-code-viewer-panel', model.panel)
      .attr('data-code-view-frame', '')
      .attr('data-code-viewer-path', model.path)
      .attr('data-code-viewer-side', model.side)
      .attr('data-code-viewer-line', String(model.line))
      .attr('data-code-viewer-back', String(model.history.length))
      .attr('data-layout', model.narrow ? 'unified' : model.layout)
      .attr('aria-label', `Code viewer: ${model.title}`)
      .on('keydown', ({ key, alt, editable }) => (editable ? undefined : panelKey({ key, alt, pendingG: model.pendingG })), { preventDefault: true })
      .class(styles.panel)
      .children(
        h.div.class(styles.bar).children(
          phoneHead
            ? [
                ...(model.instance === ''
                  ? []
                  : [
                      h.button
                        .attr('type', 'button')
                        .attr('data-code-viewer-close', '')
                        .attr('aria-label', 'Close viewer')
                        .class(classes(buttonClasses.ghostSm, styles.iconButton))
                        .on('click', () => ViewerMessage.CloseViewer())
                        .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                    ]),
                h.div
                  .class(styles.phoneTitle)
                  .children(
                    h.span.attr('data-code-viewer-title', '').class(styles.title).children(model.title),
                    model.project === '' ? [] : h.span.attr('data-code-viewer-project', '').class(styles.project).children(model.project),
                  ),
                ...(model.phoneBar.includes('files') ? [] : [treeButton()]),
                moreMenu(h, model, true),
              ]
            : [
                // Back to the repository's history the source came from (GitHub's pull request files keep the pull request one tap away).
                h.button
                  .attr('type', 'button')
                  .attr('data-code-viewer-vcs', '')
                  .attr('aria-label', 'Open the VCS graph')
                  .attr('data-tip', 'VCS graph')
                  .class(classes(buttonClasses.ghostSm, styles.iconButton))
                  .on('click', () => ViewerMessage.OpenedHistory())
                  .children(h.span.class(iconMasks.graph).attr('aria-hidden', 'true')),
                treeButton(),
                h.span.attr('data-code-viewer-title', '').class(styles.title).children(model.title),
                h.span.class(styles.sides).children(resolved.base === null ? resolved.head.label : `${resolved.base.label} → ${resolved.head.label}`),
                h.span.class(styles.spacer),
                // A phone or a narrow panel is always unified: the switch would do nothing there, so it is not drawn.
                ...(model.narrow
                  ? []
                  : [
                      PanelParts.segmented(h, {
                        label: 'Layout',
                        value: model.layout,
                        options: [
                          { value: 'split', label: 'Split', tip: 'Base and head side by side (s)' },
                          { value: 'unified', label: 'Unified', tip: 'One column (s)' },
                        ],
                        onPick: layout => ViewerMessage.SetLayout({ layout }),
                        marker: 'data-code-viewer-layout',
                      }),
                    ]),
                moreMenu(h, model),
              ],
        ),
        phoneHead ? [] : tapHint,
        resolved.trusted
          ? []
          : h.p
              .attr('data-code-viewer-trust', '')
              .attr('role', 'status')
              .class(styles.banner)
              .children(
                h.span.children(
                  resolved.pullRequest === null
                    ? 'Only a fetched pull request holds this revision: no language server runs on its code until you trust it.'
                    : `This pull request comes from a fork: no language server runs on its code until you trust it (${resolved.pullRequest.author}).`,
                ),
                h.button
                  .attr('type', 'button')
                  .attr('data-code-viewer-trust-button', '')
                  .attr('disabled', model.trusting ? '' : undefined)
                  .class(buttonClasses.secondarySm)
                  .on('click', () => ViewerMessage.Trust())
                  .children(model.trusting ? 'Trusting…' : 'Trust this head'),
                model.trustError === '' ? [] : h.span.attr('role', 'alert').children(model.trustError),
              ),
        resolved.truncated ? h.p.class(styles.note).children('A large source: only its first files are listed.') : [],
        h.div.class(styles.body).children(
          drawer && model.treeOpen && !treePage
            ? h.button
                .key('scrim')
                .attr('type', 'button')
                .attr('data-code-viewer-scrim', '')
                .attr('aria-label', 'Close files')
                .attr('tabindex', '-1')
                .class(styles.scrim)
                .on('click', () => ViewerMessage.ToggledTree())
            : [],
          resolved.files.length > 0 && treeShown
            ? h.nav
                .key('tree')
                .attr('data-code-viewer-tree', '')
                .attr('aria-label', 'Files')
                .class(treePage ? styles.treePage : drawer ? styles.drawer : styles.tree)
                .children(
                  drawer
                    ? h.div.class(styles.drawerHead).children(
                        h.span.class(styles.spacer).children('Files'),
                        h.button
                          .attr('type', 'button')
                          .attr('data-code-viewer-tree-close', '')
                          .attr('aria-label', 'Close files')
                          .class(classes(buttonClasses.ghostSm, styles.iconButton))
                          .on('click', () => ViewerMessage.ToggledTree())
                          .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                      )
                    : [],
                  h.div.class(styles.filterRow).children(
                    h.span.class(classes(iconMasks.search, styles.filterIcon)).attr('aria-hidden', 'true'),
                    h.input
                      .attr('type', 'search')
                      .attr('data-code-viewer-filter', '')
                      .attr('placeholder', 'Filter files')
                      .attr('aria-label', filterHint)
                      .attr('aria-keyshortcuts', 't')
                      .attr('autocomplete', 'off')
                      .ref(FilterField)
                      .class(styles.filter)
                      .value(model.filter)
                      .on('input', ({ value }) => ViewerMessage.Filtered({ text: value }))
                      .on('keydown', ({ key }) => (key === 'Escape' ? ViewerMessage.Filtered({ text: '' }) : undefined)),
                    filterMenu(h, model, resolved.files),
                  ),
                  // What the filter keeps, each token a chip that removes it, and the way back to every file.
                  parsed.tokens.length + parsed.invalid.length === 0
                    ? []
                    : h.div
                        .attr('data-code-viewer-filter-chips', '')
                        .class(styles.chips)
                        .children(
                          ...parsed.tokens.map(token =>
                            h.button
                              .attr('type', 'button')
                              .attr('data-code-viewer-chip', token.raw)
                              .attr('aria-label', `Remove ${token.raw}`)
                              .class(styles.chip)
                              .on('click', () => ViewerMessage.RemovedChip({ raw: token.raw }))
                              .children(token.raw, h.span.class(classes(iconMasks.close, styles.chipIcon)).attr('aria-hidden', 'true')),
                          ),
                          h.button
                            .attr('type', 'button')
                            .attr('data-code-viewer-filter-clear', '')
                            .class(classes(buttonClasses.ghostXs, styles.clear))
                            .on('click', () => ViewerMessage.Filtered({ text: '' }))
                            .children('Clear filters'),
                        ),
                  // The text is the filter; only what it cannot read is spelled out under it.
                  parsed.invalid.length === 0
                    ? []
                    : h.p
                        .attr('data-code-viewer-filter-invalid', '')
                        .attr('role', 'alert')
                        .class(styles.invalid)
                        .children(parsed.invalid.map(bad => `${bad.raw}: ${bad.reason}.`).join(' ')),
                  rows.length === 0
                    ? h.p.attr('data-code-viewer-no-match', '').class(styles.note).children('No file matches.')
                    : h.ul.class(styles.rows).children(
                        ...rows.map(row => {
                          const file = row.kind === 'file' ? fileOf(model, row.path) : undefined
                          return h.li.key(`${row.kind}:${row.path}`).children(
                            h.button
                              .attr('type', 'button')
                              .attr(row.kind === 'dir' ? 'data-code-viewer-dir' : 'data-code-viewer-file', row.path)
                              .attr('aria-current', row.path === model.path ? 'true' : 'false')
                              .attr(
                                row.kind === 'dir' ? 'aria-expanded' : 'data-viewed',
                                row.kind === 'dir' ? String(!model.folded.includes(row.path)) : String(viewedSet.has(row.path)),
                              )
                              .style({ paddingInlineStart: `${8 + row.depth * 12}px`, '--tree-depth': String(row.depth) })
                              .class(classes(styles.row, viewedSet.has(row.path) && styles.rowViewed))
                              .on('click', () =>
                                row.kind === 'dir' ? ViewerMessage.ToggledDir({ path: row.path }) : ViewerMessage.SelectedFile({ path: row.path }),
                              )
                              .children(
                                file === undefined
                                  ? [
                                      h.span
                                        .class(classes(model.folded.includes(row.path) ? iconMasks.chevron : iconMasks.chevronDown, styles.treeIcon))
                                        .attr('aria-hidden', 'true'),
                                      h.span.class(classes(iconMasks.folder, styles.treeIcon)).attr('aria-hidden', 'true'),
                                    ]
                                  : h.span
                                      .class(classes(styles.status, statusClass[file.status]))
                                      .attr('aria-label', file.status)
                                      .children(statusLetter[file.status]),
                                h.span.class(styles.rowName).children(row.kind === 'dir' ? `${row.name}/` : row.name),
                                h.span.class(styles.count).children(row.kind === 'dir' ? String(row.count) : fileCount(file)),
                              ),
                          )
                        }),
                      ),
                )
            : [],
          h.div
            .key('main')
            // Under the whole tree the file is only being read: nothing in it can be focused.
            .attr('inert', treePage ? '' : undefined)
            .class(styles.main)
            .children(
              h.div
                .attr('data-code-viewer-file-bar', '')
                .class(phoneHead ? styles.fileBarPhone : styles.fileBar)
                .children(
                  phoneHead
                    ? [
                        ...backButton(),
                        ...(listedAt > 0 && !model.phoneBar.includes('previous') ? [fileStep('previous')] : []),
                        ...(listedAt >= 0 && listedAt < listed.length - 1 && !model.phoneBar.includes('next') ? [fileStep('next')] : []),
                        h.div
                          .class(styles.fileText)
                          .children(
                            phonePathLabel(),
                            place === '' ? [] : h.span.attr('data-code-viewer-file-place', '').class(styles.filePlace).children(place),
                          ),
                        viewedBox(),
                      ]
                    : [
                        ...backButton(),
                        fileStep('previous'),
                        fileStep('next'),
                        // Cut from the left, so the file name stays when the path is long (VS Code's breadcrumbs).
                        filePathLabel(),
                        copyButton(),
                        h.span.attr('data-code-viewer-progress', '').class(styles.progress).children(`${viewedCount} / ${resolved.files.length} viewed`),
                        viewedBox(),
                      ],
                ),
              h.div
                .class(styles.codeWrap)
                .children(fileBody(h, model, phoneHead), model.sheet === null || outlineColumn ? [] : sheetView(h, model, model.sheet)),
              model.comment === null ? [] : commentView(h, model.comment),
            ),
          outlineColumn && model.sheet !== null ? outlineView(h, model, model.sheet) : [],
        ),
        phoneHead && !treePage ? tapHint : [],
        // The keys act on the open file, so they wait for one to be picked.
        treePage
          ? []
          : h.nav
              .attr('data-code-viewer-bottom-bar', '')
              .attr('data-panel-bottom-bar', '')
              .attr('aria-label', 'Viewer keys')
              .style({ '--bar-n': String(bar.length) })
              .class(styles.bottomBar)
              .children(bar),
      )
  },
})

/** The open file: its error, a note when there is nothing to read as text, or the code mount. */
const fileBody = (h: Html.H<ViewerMessage>, model: Model, phoneHead: boolean) => {
  if (model.fileError !== '') return h.p.attr('role', 'alert').attr('data-code-viewer-file-error', '').class(inlineError).children(model.fileError)
  if (model.resolved?.files.length === 0) return h.p.attr('data-code-viewer-no-changed', '').class(styles.note).children('No changed file.')
  if (model.path === '') return h.p.class(styles.note).children('No file to show.')
  if (model.file === null || model.fileLoading) return PanelParts.loading(h, { label: 'Reading the file', rows: 6, marker: 'data-code-viewer-file-loading' })
  if (model.file.binary) return h.p.attr('data-code-viewer-binary', '').class(styles.note).children('A binary file: nothing to read as text.')
  if (model.file.truncated) return h.p.attr('data-code-viewer-truncated', '').class(styles.note).children('Over 1 MB: too large to show here.')
  return h.div
    .key(`code:${model.path}`)
    .attr('data-code-viewer-code', model.path)
    .class(styles.code)
    .onMount(
      CodeView({
        path: model.path,
        base: model.file.base,
        head: model.file.head,
        layout: model.layout,
        side: model.side,
        line: model.line,
        reveal: model.reveal,
        chunk: model.chunk,
        search: model.search,
        collapse: true,
        marks: [],
        spot: { side: model.side, line: model.line, col: model.col },
        highlightMax: model.highlightMax,
        narrow: model.narrow,
        ...(phoneHead ? { rowHeight: phoneRowHeight } : {}),
        ...(phoneHead && model.resolved?.source._tag === 'File' ? { plain: true } : {}),
      }).pipe(Mount.map(codeMessage)),
    )
}

const CommentField = Html.ref('CodeViewerComment', 'textarea')

/** The line comment's form under the code: Enter with Cmd or Ctrl adds it, Escape closes it. */
const commentView = (h: Html.H<ViewerMessage>, comment: NonNullable<Model['comment']>) =>
  h.form
    .attr('data-code-viewer-comment', `${comment.side}:${comment.line}`)
    .attr('aria-label', `Comment on line ${comment.line}`)
    .class(styles.commentForm)
    .on('submit', () => ViewerMessage.CommentSent(), { preventDefault: true })
    .children(
      h.label
        .attr('for', 'code-viewer-comment')
        .class(styles.commentLabel)
        .children(`Comment on ${comment.side === 'base' ? 'base' : 'head'} line ${comment.line}`),
      h.textarea
        .attr('id', 'code-viewer-comment')
        .attr('rows', '2')
        .attr('autofocus', '')
        .attr('placeholder', 'Sent to the thread with its next message')
        .ref(CommentField)
        .class(styles.commentInput)
        .value(comment.text)
        .on('input', ({ value }) => ViewerMessage.CommentTyped({ text: value }))
        .on('keydown', ({ key, meta, ctrl }) =>
          key === 'Escape' ? ViewerMessage.ClosedComment() : key === 'Enter' && (meta || ctrl) ? ViewerMessage.CommentSent() : undefined,
        ),
      comment.error === '' ? [] : h.p.attr('role', 'alert').class(inlineError).children(comment.error),
      comment.sent ? h.p.attr('role', 'status').attr('data-code-viewer-comment-sent', '').class(styles.note).children('Added as a draft of the thread.') : [],
      h.div.class(styles.commentActions).children(
        h.button
          .attr('type', 'submit')
          .attr('data-code-viewer-comment-add', '')
          .attr('disabled', comment.sending || comment.text.trim() === '' ? '' : undefined)
          .class(classes(buttonClasses.primarySm, styles.commentButton))
          .children(comment.sending ? 'Adding…' : 'Add comment'),
        h.button
          .attr('type', 'button')
          .attr('data-code-viewer-comment-close', '')
          .class(classes(buttonClasses.ghostSm, styles.commentButton))
          .on('click', () => ViewerMessage.ClosedComment())
          .children('Close'),
      ),
    )

/** A file row's size: its +/− counts, or "renamed" for a rename that changed no line; an unknown count is left out. */
const fileCount = (file: { readonly status: string; readonly additions: number | null; readonly deletions: number | null } | undefined) => {
  if (file === undefined || file.additions === null) return ''
  if (file.status === 'renamed' && file.additions === 0 && file.deletions === 0) return 'renamed'
  return `+${file.additions}${file.deletions === null ? '' : ` −${file.deletions}`}`
}

/** The open file's counts on the phone file row: only the counts that are known, and no minus for none removed. */
const placeCounts = (file: { readonly status: string; readonly additions: number | null; readonly deletions: number | null } | undefined) => {
  if (file === undefined) return ''
  if (file.status === 'renamed' && file.additions === 0 && file.deletions === 0) return 'renamed'
  return [...(file.additions === null ? [] : [`+${file.additions}`]), ...(file.deletions === null || file.deletions === 0 ? [] : [`−${file.deletions}`])].join(
    ' ',
  )
}

const barButton = (
  h: Html.H<ViewerMessage>,
  item: {
    readonly id: string
    readonly label: string
    readonly icon: string
    readonly message: ViewerMessage
    readonly disabled?: boolean
    readonly active?: boolean
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('data-code-viewer-bar', item.id)
    .attr('disabled', item.disabled === true ? '' : undefined)
    .attr('aria-pressed', item.active === undefined ? undefined : String(item.active))
    .class(styles.barButton)
    .on('click', () => item.message)
    .children(h.span.class(item.icon).attr('aria-hidden', 'true'), h.span.children(item.label))

/** One key of the phone bar: the same button whether the phone bar or the default lists it. */
const barButtonOf = (h: Html.H<ViewerMessage>, model: Model, id: PhoneBarItem, hasReview: boolean): View.Content<ViewerMessage> | undefined => {
  switch (id) {
    case 'files':
      return barButton(h, { id: 'files', label: 'Files', icon: iconMasks.folder, message: ViewerMessage.ToggledTree(), active: model.treeOpen })
    case 'outline':
      return barButton(h, {
        id: 'outline',
        label: 'Outline',
        icon: iconMasks.layers,
        message: ViewerMessage.Asked({ kind: 'outline' }),
        active: model.sheet?.kind === 'outline',
      })
    case 'previous':
      return barButton(h, { id: 'previous', label: 'Prev', icon: iconMasks.arrowUp, message: ViewerMessage.MovedChunk({ delta: -1 }) })
    case 'next':
      return barButton(h, { id: 'next', label: 'Next', icon: iconMasks.arrowDown, message: ViewerMessage.MovedChunk({ delta: 1 }) })
    case 'definition':
      // Definition and references need a place in the code: until a tap picks one they read as unavailable.
      return barButton(h, {
        id: 'definition',
        label: 'Definition',
        icon: iconMasks.target,
        message: ViewerMessage.Asked({ kind: 'definition' }),
        disabled: model.col === 0,
        active: model.sheet?.kind === 'definition',
      })
    case 'references':
      return barButton(h, {
        id: 'references',
        label: 'Refs',
        icon: iconMasks.list,
        message: ViewerMessage.Asked({ kind: 'references' }),
        disabled: model.col === 0,
        active: model.sheet?.kind === 'references',
      })
    case 'review':
      return hasReview
        ? barButton(h, {
            id: 'review',
            label: 'Review',
            icon: iconMasks.review,
            message: ViewerMessage.Asked({ kind: 'review' }),
            active: model.sheet?.kind === 'review',
          })
        : undefined
  }
}

const menuEvents = (menu: 'filter' | 'more', picked: (value: string) => ViewerMessage | undefined) => ({
  Picked: ({ value }: { readonly value: string }) => picked(value),
  Highlighted: () => undefined,
  RequestedQuery: () => undefined,
  Settled: () => undefined,
  RequestedOpen: () => ViewerMessage.ToggledMenu({ menu, open: true }),
  RequestedClose: () => ViewerMessage.ToggledMenu({ menu, open: false }),
})

/** The extensions of the source's files with their counts, most first: the filter menu's rows. */
const extensionCounts = (files: ReadonlyArray<{ readonly path: string }>) => {
  const counts = new Map<string, number>()
  for (const file of files) {
    const name = file.path.split('/').at(-1) ?? ''
    const dot = name.lastIndexOf('.')
    if (dot > 0) counts.set(name.slice(dot + 1).toLowerCase(), (counts.get(name.slice(dot + 1).toLowerCase()) ?? 0) + 1)
  }
  return [...counts].sort(([left, a], [right, b]) => b - a || left.localeCompare(right))
}

/** The filter's menu (GitHub's file filter): a file type with its count, hide deleted files, clear. Each writes the text. */
const filterMenu = (h: Html.H<ViewerMessage>, model: Model, files: ReadonlyArray<{ readonly path: string; readonly status: string }>) => {
  const tokens = new Set(parseFilter(model.filter).tokens.map(token => token.raw))
  const deleted = files.filter(file => file.status === 'deleted').length
  const items = [
    ...extensionCounts(files).map(([extension, count]) => ({
      value: `lang:${extension}`,
      label: `${tokens.has(`lang:${extension}`) ? '✓ ' : ''}.${extension}`,
      count: String(count),
    })),
    ...(deleted === 0 ? [] : [{ value: 'hide-deleted', label: `${tokens.has(hideDeleted) ? '✓ ' : ''}Hide deleted files`, count: String(deleted) }]),
    { value: 'clear', label: 'Clear filters', count: '' },
  ]
  return Menu(h, {
    key: 'code-viewer-filter-menu',
    props: {
      open: model.menu === 'filter',
      id: 'code-viewer-filter-menu',
      items: items.map(({ value, label }) => ({ value, label })),
      side: 'bottom',
      align: 'end',
    },
    onEmit: menuEvents('filter', value => ViewerMessage.PickedMenu({ value })),
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-code-viewer-filter-menu', '')
          .attr('data-active', String(tokens.size > 0))
          .attr('aria-label', tokens.size > 0 ? 'Filter options, a filter is on' : 'Filter options')
          .class(classes(buttonClasses.ghostSm, styles.iconButton, styles.filterTrigger))
          .children(
            h.span.class(iconMasks.filter).attr('aria-hidden', 'true'),
            tokens.size > 0 ? h.span.class(styles.filterDot).attr('aria-hidden', 'true') : [],
          ),
        menu
          .positioner(h.div.class(headerChip.positioner))
          .children(
            menu
              .popup(h.div.class(headerChip.popup))
              .children(
                ...items.map(item => [
                  ...(item.value === 'clear' ? [h.div.class(headerChip.separator)] : []),
                  menu
                    .item({ element: h.div, value: item.value })
                    .class(headerChip.entry)
                    .attr('data-code-viewer-filter-option', item.value)
                    .children(h.span.class(styles.spacer).children(item.label), h.span.class(styles.count).children(item.count)),
                ]),
              ),
          ),
      ),
  })
}

/** The header's overflow: the outline and the keys; on a phone the VCS graph and copy path stay reachable here. */
const moreMenu = (h: Html.H<ViewerMessage>, model: Model, phone = false) => {
  const items = [
    ...(phone ? [{ value: 'history', label: 'VCS graph' }] : []),
    ...(phone && model.path !== '' ? [{ value: 'copy', label: 'Copy path' }] : []),
    { value: 'outline', label: 'Outline (o)' },
    { value: 'help', label: 'Keys (?)' },
  ]
  const picked = (value: string): ViewerMessage | undefined => {
    if (value === 'history') return ViewerMessage.OpenedHistory()
    if (value === 'copy') return ViewerMessage.PressedCopy()
    if (value === 'outline' || value === 'help') return ViewerMessage.Asked({ kind: value })
    return undefined
  }
  return Menu(h, {
    key: 'code-viewer-more-menu',
    props: { open: model.menu === 'more', id: 'code-viewer-more-menu', items, side: 'bottom', align: 'end' },
    onEmit: menuEvents('more', picked),
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-code-viewer-more', '')
          .attr('aria-label', 'More')
          .class(classes(buttonClasses.ghostSm, styles.iconButton))
          .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
        menu
          .positioner(h.div.class(headerChip.positioner))
          .children(
            menu
              .popup(h.div.class(headerChip.popup))
              .children(
                ...items.map(item =>
                  menu
                    .item({ element: h.div, value: item.value })
                    .class(headerChip.entry)
                    .attr('data-code-viewer-more-action', item.value)
                    .children(item.label),
                ),
              ),
          ),
      ),
  })
}

/** An error's absolute folders read as the repository's name: the path says nothing a person acts on. */
const withoutFolders = (text: string) => text.replace(/(?:\/[\w.@+-]+){2,}\/([\w.@+-]+)/gu, '$1')

/** The error bar's title: the repository the source was asked of, when the link names one. */
const repositoryTitle = (source: CodeSource | null) => {
  const root = source !== null && 'root' in source ? source.root : undefined
  const name = root?.split('/').findLast(part => part !== '')
  return name === undefined ? 'Code viewer' : `Code viewer · ${name}`
}

/** "Revision `nope` not found" when the error names a missing revision; else what the source is. */
const failureTitle = (message: string) => {
  const missing = /revision `([^`]+)`|`([^`]+)` (?:is not|does not)|(?:no such revision|unknown revision|no revision)[: ]+`?([^`\s]+)`?/iu.exec(message)
  const name = missing?.[1] ?? missing?.[2] ?? missing?.[3]
  return name === undefined ? 'The source could not be read' : `Revision \`${name}\` not found`
}

/**
 * The source could not be read: the bar stays, the message is centred under it with the next steps (GitHub's
 * "commit not found"): open the history, fetch the remotes, or type another revision.
 */
const failureView = (h: Html.H<ViewerMessage>, model: Model) => {
  // A described error carries its own next step after " — ": that step replaces the generic one, so the screen says
  // each thing once.
  const [message = '', ownStep] = withoutFolders(model.error).split(' — ', 2)
  const recovery = ownStep ?? withoutFolders(model.recovery)
  return h.section
    .attr('data-code-viewer', '')
    .attr('data-code-view-frame', '')
    .onMount(narrowMount())
    .class(styles.panel)
    .children(
      h.div.class(styles.bar).children(
        h.span
          .attr('data-code-viewer-title', '')
          .class(styles.title)
          // The bar names the repository, not the revision that failed: the title below says what went wrong.
          .children(repositoryTitle(model.source)),
      ),
      h.div
        .attr('role', 'alert')
        .attr('data-code-viewer-error', '')
        .class(styles.failure)
        .children(
          h.p
            .attr('data-panel-error-message', '')
            .class(styles.failureTitle)
            .children(PanelParts.inlineCode(h, failureTitle(message))),
          h.p.class(styles.failureText).children(PanelParts.inlineCode(h, message)),
          recovery === '' || message.includes(recovery)
            ? []
            : h.p.attr('data-panel-error-recovery', '').class(styles.failureText).children(PanelParts.inlineCode(h, recovery)),
          model.source === null
            ? []
            : h.form
                .attr('data-code-viewer-error-actions', '')
                .class(styles.failureActions)
                .on('submit', () => ViewerMessage.OpenedRevision(), { preventDefault: true })
                .children(
                  // History first (most readers pick the revision there), Fetch second, then typing one by hand.
                  h.div.class(styles.failureRow).children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-code-viewer-open-history', '')
                      .class(buttonClasses.primarySm)
                      .on('click', () => ViewerMessage.OpenedHistory())
                      .children('Open History'),
                    h.button
                      .attr('type', 'button')
                      .attr('data-code-viewer-fetch', '')
                      .attr('disabled', model.fetching ? '' : undefined)
                      .class(buttonClasses.secondarySm)
                      .on('click', () => ViewerMessage.Fetched())
                      .children(model.fetching ? 'Fetching…' : 'Fetch'),
                  ),
                  h.div.class(styles.failureRow).children(
                    h.input
                      .attr('type', 'text')
                      .attr('data-code-viewer-revision', '')
                      .attr('aria-label', 'Revision to open')
                      .attr('placeholder', 'Revision or commit id')
                      .attr('autocomplete', 'off')
                      .class(styles.revisionInput)
                      .value(model.revisionDraft)
                      .on('input', ({ value }) => ViewerMessage.RevisionTyped({ text: value })),
                    h.button
                      .attr('type', 'submit')
                      .attr('data-code-viewer-open-revision', '')
                      .attr('disabled', model.revisionDraft.trim() === '' ? '' : undefined)
                      .class(buttonClasses.secondarySm)
                      .children('Open'),
                  ),
                ),
          model.fetchNote === ''
            ? []
            : h.p
                .attr('role', 'status')
                .class(styles.failureText)
                .children(PanelParts.inlineCode(h, withoutFolders(model.fetchNote))),
        ),
    )
}

/** A symbol kind's letter and colour, VS Code's outline icons in type. */
/** A symbol kind's icon and colour, VS Code's outline icons; the kind's name is its tooltip. */
const kindIcon = (kind: string): readonly [string, string] => {
  switch (kind) {
    case 'function':
    case 'method':
    case 'constructor':
      return [iconMasks.bolt, styles.kindFunction]
    case 'class':
    case 'struct':
      return [iconMasks.layers, styles.kindClass]
    case 'interface':
    case 'typeParameter':
      return [iconMasks.ruler, styles.kindType]
    case 'enum':
    case 'enumMember':
      return [iconMasks.list, styles.kindClass]
    case 'module':
    case 'namespace':
    case 'package':
      return [iconMasks.package, styles.kindType]
    case 'property':
    case 'field':
      return [iconMasks.key, styles.kindValue]
    default:
      return [iconMasks.compass, styles.kindValue]
  }
}

/** The symbol the cursor is in: the last one starting at or above its line. */
const currentSymbol = (rows: ReadonlyArray<SheetRow>, line: number) => rows.findLast(row => row.line <= line)

const closeButton = (h: Html.H<ViewerMessage>, label: string) =>
  h.button
    .attr('type', 'button')
    .attr('data-code-viewer-sheet-close', '')
    .attr('aria-label', label)
    .class(classes(buttonClasses.ghostXs, styles.iconButton))
    .on('click', () => ViewerMessage.ClosedSheet())
    .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true'))

const sheetFilter = (h: Html.H<ViewerMessage>, sheet: Sheet, placeholder: string) =>
  h.input
    .attr('type', 'search')
    .attr('data-code-viewer-sheet-filter', '')
    .attr('placeholder', placeholder)
    .attr('aria-label', placeholder)
    .attr('autocomplete', 'off')
    .class(styles.sheetFilter)
    .value(sheet.filter)
    .on('input', ({ value }) => ViewerMessage.SheetFiltered({ text: value }))
    .on('keydown', ({ key }) => (key === 'Escape' ? ViewerMessage.ClosedSheet() : undefined))

const keeps = (sheet: Sheet, row: SheetRow) => sheet.filter === '' || `${row.path} ${row.text}`.toLowerCase().includes(sheet.filter.toLowerCase())

/** The outline's rows: kind icon, name, line; the symbol the cursor is in is marked. */
const outlineRows = (h: Html.H<ViewerMessage>, model: Model, sheet: Sheet) => {
  const shown = sheet.rows.filter(row => keeps(sheet, row))
  const at = currentSymbol(sheet.rows, model.line)
  return h.ul.class(styles.rows).children(
    ...shown.map(row => {
      const [icon, tone] = kindIcon(row.kind)
      return h.li.key(`${row.line}:${row.col}:${row.text}`).children(
        h.button
          .attr('type', 'button')
          .attr('data-code-viewer-place', `${row.path}:${row.line}`)
          .attr('data-code-viewer-symbol-kind', row.kind)
          .attr('aria-current', row === at ? 'true' : 'false')
          .style({ paddingInlineStart: `${8 + row.depth * 12}px` })
          .class(styles.row)
          .on('click', () => ViewerMessage.Picked({ path: row.path, line: row.line, col: row.col }))
          .children(
            h.span
              .attr('role', 'img')
              .attr('aria-label', row.kind)
              .attr('data-tip', row.kind)
              .class(classes(icon, styles.kindIcon, tone)),
            h.span.class(styles.rowName).children(row.text),
            h.span.class(styles.count).children(String(row.line)),
          ),
      )
    }),
  )
}

const sheetNotes = (h: Html.H<ViewerMessage>, sheet: Sheet) => [
  sheet.error === null ? null : h.p.attr('role', 'alert').class(inlineError).children(sheet.error),
  sheet.rows.length === 0 && sheet.markdown === null && sheet.error === null
    ? h.p.class(styles.note).children(sheet.note ?? 'Nothing here.')
    : sheet.note === null
      ? null
      : h.p.class(styles.note).children(sheet.note),
  sheet.hint === null ? null : h.p.attr('data-code-viewer-hint', '').class(styles.note).children(PanelParts.inlineCode(h, sheet.hint)),
]

/** The outline beside the code on a wide panel: a column with its filter and count. */
const outlineView = (h: Html.H<ViewerMessage>, model: Model, sheet: Sheet) => {
  const shown = sheet.rows.filter(row => keeps(sheet, row)).length
  return h.aside
    .key('outline')
    .attr('data-code-viewer-sheet', 'outline')
    .attr('aria-label', 'Outline')
    .class(styles.outline)
    .children(
      h.div
        .class(styles.sheetHead)
        .children(h.span.class(styles.spacer).children(sheet.loading ? 'Outline' : `Outline · ${shown}`), closeButton(h, 'Close outline')),
      sheet.loading ? [] : sheetFilter(h, sheet, 'Find symbols'),
      sheet.loading
        ? PanelParts.loading(h, { label: 'Asking for the outline', rows: 4, marker: 'data-code-viewer-sheet-loading' })
        : [outlineRows(h, model, sheet), ...sheetNotes(h, sheet)],
    )
}

/** A reference's line with its match marked. */
const snippetView = (h: Html.H<ViewerMessage>, row: SheetRow) =>
  h.span
    .class(styles.snippet)
    .children(
      row.matchTo > row.matchFrom
        ? [row.text.slice(0, row.matchFrom), h.mark.class(styles.match).children(row.text.slice(row.matchFrom, row.matchTo)), row.text.slice(row.matchTo)]
        : row.text,
    )

/** References grouped by file with their counts, the definition's file first; each row its line and snippet. */
const referenceRows = (h: Html.H<ViewerMessage>, sheet: Sheet) => {
  const shown = sheet.rows.filter(row => keeps(sheet, row))
  const files = [...new Set(shown.map(row => row.path))]
  return h.ul.class(styles.rows).children(
    ...files.map(path => {
      const own = shown.filter(row => row.path === path)
      return h.li.key(path).children(
        h.div
          .attr('data-code-viewer-ref-file', path)
          .class(styles.group)
          .children(h.span.class(styles.rowName).children(path), h.span.class(styles.count).children(String(own.length))),
        h.ul.class(styles.rows).children(
          ...own.map(row =>
            h.li.key(`${row.line}:${row.col}`).children(
              h.button
                .attr('type', 'button')
                .attr('data-code-viewer-place', `${row.path}:${row.line}`)
                .attr('data-code-viewer-definition', row.kind === 'definition' ? '' : undefined)
                .attr('disabled', row.external ? '' : undefined)
                .attr('data-tip', row.kind === 'definition' ? 'The definition' : undefined)
                .class(classes(styles.row, styles.refRow, row.kind === 'definition' && styles.definitionRow))
                .on('click', () => ViewerMessage.Picked({ path: row.path, line: row.line, col: row.col }))
                .children(
                  // The definition is marked in the number's column, so the code keeps its width.
                  h.span
                    .class(classes(styles.lineNumber, row.kind === 'definition' && styles.definitionNumber))
                    .children(
                      row.kind === 'definition' ? [h.span.class(styles.visuallyHidden).children('definition, line '), String(row.line)] : String(row.line),
                    ),
                  snippetView(h, row),
                ),
            ),
          ),
        ),
      )
    }),
  )
}

/** A sheet's list: references grouped by file, the outline's symbols, or the definitions as plain places. */
const sheetRows = (h: Html.H<ViewerMessage>, model: Model, sheet: Sheet) => {
  if (sheet.rows.length === 0) return null
  switch (sheet.kind) {
    case 'references':
      return referenceRows(h, sheet)
    case 'outline':
      return outlineRows(h, model, sheet)
    default:
      return h.ul.class(styles.rows).children(
        ...sheet.rows.map(row =>
          h.li.children(
            h.button
              .attr('type', 'button')
              .attr('data-code-viewer-place', `${row.path}:${row.line}`)
              .attr('disabled', row.external ? '' : undefined)
              .class(styles.row)
              .on('click', () => ViewerMessage.Picked({ path: row.path, line: row.line, col: row.col }))
              .children(h.span.class(styles.rowName).children(row.text), h.span.class(styles.count).children(String(row.line))),
          ),
        ),
      )
  }
}

/** What a card's body draws: the keys, the review's items, or the loading state and the list. */
const sheetBodyView = (h: Html.H<ViewerMessage>, model: Model, sheet: Sheet) => {
  switch (sheet.kind) {
    case 'review':
      return slotItems(h, {
        slot: 'viewer.review',
        params: { threadId: threadOf(model.source) ?? '', source: model.sourceText },
        key: model.panel === '' ? model.sourceText : model.panel,
        onEmit: event => ViewerMessage.SlotAsked({ event }),
      })
    case 'help':
      return keyHelp.map(([keys, what]) => h.div.class(styles.keyRow).children(h.span.children(what), h.kbd.class(styles.kbd).children(keys)))
    default:
      return sheet.loading
        ? PanelParts.loading(h, {
            label: `Asking for the ${sheetTitle[sheet.kind].toLowerCase()}`,
            rows: 2,
            marker: 'data-code-viewer-sheet-loading',
          })
        : [sheetRows(h, model, sheet), ...sheetNotes(h, sheet)]
  }
}

const sheetView = (h: Html.H<ViewerMessage>, model: Model, sheet: Sheet) => {
  const hover = sheet.kind === 'hover'
  const docked = sheet.kind === 'references' || sheet.kind === 'outline'
  const anchor = model.anchor
  const title =
    sheet.kind === 'references' && !sheet.loading
      ? `References · ${sheet.rows.length}`
      : sheet.kind === 'outline' && !sheet.loading
        ? `Outline · ${sheet.rows.length}`
        : sheetTitle[sheet.kind]
  const placed = hover && anchor !== null && !model.narrow
  return h.div
    .attr('data-code-viewer-sheet', sheet.kind)
    .attr('role', 'dialog')
    .attr('aria-label', sheetTitle[sheet.kind])
    .style(placed ? { left: `max(8px, min(${Math.round(anchor.x)}px, calc(100% - 568px)))`, top: `${Math.round(anchor.y) + 4}px` } : {})
    .class(classes(styles.sheet, hover ? styles.hover : docked ? styles.dock : styles.float))
    .children(
      h.span.attr('aria-hidden', 'true').class(styles.handle),
      // The hover card has no title: the signature is its first line, its badge beside it (VS Code, GitHub).
      hover
        ? h.div
            .class(styles.hoverHead)
            .children(
              h.div
                .class(styles.hoverBody)
                .children(
                  sheet.loading
                    ? PanelParts.loading(h, { label: 'Asking for the hover card', rows: 2, marker: 'data-code-viewer-sheet-loading' })
                    : [
                        sheet.markdown === null
                          ? null
                          : h.div.attr('data-code-viewer-hover-body', '').class(styles.markdown).children(markdownNodes(h, sheet.markdown)),
                        ...sheetNotes(h, sheet),
                      ],
                ),
              h.div.class(styles.hoverAside).children(sheet.loading || sheet.markdown === null ? [] : precisionBadge(h, sheet), closeButton(h, 'Close')),
            )
        : [],
      hover ? [] : h.div.class(styles.sheetHead).children(h.span.class(styles.spacer).children(title), closeButton(h, 'Close')),
      docked && !sheet.loading && sheet.rows.length > 0 ? sheetFilter(h, sheet, sheet.kind === 'outline' ? 'Find symbols' : 'Filter references') : [],
      hover ? [] : h.div.class(styles.sheetBody).children(sheetBodyView(h, model, sheet)),
      hover && !sheet.loading && sheet.markdown !== null
        ? h.div.class(styles.sheetActions).children(
            sheet.atDefinition
              ? h.span.attr('data-code-viewer-hover-definition', 'here').class(styles.sheetHere).children('You are at the definition')
              : h.button
                  .attr('type', 'button')
                  .attr('data-code-viewer-hover-definition', '')
                  .attr('aria-keyshortcuts', 'g d')
                  .class(buttonClasses.secondarySm)
                  .on('click', () => ViewerMessage.Asked({ kind: 'definition' }))
                  .children('Go to definition'),
            h.button
              .attr('type', 'button')
              .attr('data-code-viewer-hover-references', '')
              .attr('aria-keyshortcuts', 'g r')
              .class(buttonClasses.secondarySm)
              .on('click', () => ViewerMessage.Asked({ kind: 'references' }))
              .children('Find references'),
          )
        : [],
    )
}

/** Precise (the language server at this commit) or partial (other dependency versions may answer). */
const precisionBadge = (h: Html.H<ViewerMessage>, sheet: Sheet) =>
  h.span
    .attr('data-code-viewer-precision', sheet.partial ? 'partial' : 'precise')
    .attr(
      'data-tip',
      sheet.partial ? 'The dependencies here may differ from the commit’s: the answer may be approximate.' : 'From the language server, at this commit.',
    )
    .class(classes(styles.badge, sheet.partial && styles.partialBadge))
    .children(sheet.partial ? 'Partial' : 'Precise')

/** The panel with its Commands provided: what the page draws. */
export const CodeViewer = CodeViewerNoDeps.pipe(
  Component.provide(
    [
      ReadParams.layer,
      LoadSource.layer,
      LoadFile.layer,
      Navigate.layer,
      Trust.layer,
      AddComment.layer,
      LoadHighlightMax.layer,
      CopyPath.layer,
      FetchRemote.layer,
    ],
    {
      local: true,
    },
  ),
)

export default { component: CodeViewer, events: IslandEvents, urlParams } satisfies IslandModule
