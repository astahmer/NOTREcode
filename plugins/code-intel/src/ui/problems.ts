import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Diagnostic } from '@notrecode/tools-core/contracts'
import { IslandEvents, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { FocusedThread, focusedThread } from '@notrecode/web-plugin/focused-thread'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Layer, Schema, Stream } from 'effect'
import { Unchecked, codeDiagnostics } from '../contracts.ts'

/** The panel's shareable view state: its search over the messages and paths (`p.code-intel.q`). */
export const problemsUrl = PanelUrl.make({ plugin: 'code-intel', fields: { q: Schema.String }, defaults: { q: '' } })

/**
 * The Problems panel (work order N6; redesigned in owner round 28 after VS Code's Problems panel and Linear's grouped
 * lists): the diagnostics `code.diagnostics` reads in the files a thread
 * changed, as VS Code draws them — a count per severity that doubles as its filter, a text filter, one collapsible group
 * per file (name, folder, count) and one line per problem (severity glyph, message, `Ln, Col`), a press on which opens
 * the file at that line through the opener a plugin declares for its path (`PathOpener`, the one a linked path in an
 * answer runs: the editor with `host-open`, a file viewer that claims it above).
 *
 * Which thread: the panel's own `threadId` (the palette and `page.panel.open` fill it from the focused thread, and the
 * kind is offered only while a thread is focused), else the page's focused thread, followed as it changes — a Problems
 * tab kept in a side rail shows the thread in view, as VS Code's shows the open workspace. With neither, it says there is
 * no thread in view; it never reads an installation-wide list it does not have.
 *
 * Which files: every file a writing tool call of that thread named, read from `messages.list`, which every installation
 * has. A file a shell command changed is not in that list: `notre code diagnostics <file…>` reads one by name.
 *
 * Never a typecheck: one `code.diagnostics` call per read, which waits a bounded time for each language server.
 */

/** A thread's messages, read for the one thing this panel needs: the tool calls that name a file. */
const ThreadToolCalls = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      parts: Schema.Array(
        Schema.Struct({
          _tag: Schema.String,
          tool: Schema.optionalKey(Schema.String),
          input: Schema.optionalKey(Schema.Json),
        }),
      ),
    }),
  ),
  /** The cursor of the next older page: a thread longer than one page still names files this read does not see. */
  next: Schema.NullOr(Schema.Number),
})

/** One page of a thread's messages, newest first: `messages.list` answers at most 500. */
const messagesLimit = 500

/** Tools that only read, whose `path` is not a change. `reviews`' tool-call fallback skips the same set. */
const readOnlyTools = new Set(['fs.read', 'fs.glob', 'fs.grep', 'workspace.root'])

/** The files an agent patch writes: the `*** Add/Update/Delete File:` and `*** Move to:` headers. */
const patchPaths = (patch: string): ReadonlyArray<string> =>
  patch.split('\n').flatMap(line => {
    const found = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(line.trim())
    return found?.[1] === undefined ? [] : [found[1].trim()]
  })

/** The paths one tool call names: `path`, `paths` and an agent patch's file headers, all workspace-relative. */
const writtenPaths = (tool: string, input: Schema.Json | undefined): ReadonlyArray<string> => {
  if (readOnlyTools.has(tool) || typeof input !== 'object' || input === null || Array.isArray(input)) return []
  const named: Array<string> = []
  for (const [key, value] of Object.entries(input)) {
    const values = Array.isArray(value) ? value : [value]
    for (const item of values) {
      if (typeof item !== 'string') continue
      if (key === 'path' || key === 'paths') named.push(item)
      if (key === 'patch') named.push(...patchPaths(item))
    }
  }
  return named
}

/** Every file the thread's tool calls wrote, in the order they were written, each one once. */
const filesOf = (
  messages: ReadonlyArray<{
    readonly parts: ReadonlyArray<{ readonly _tag: string; readonly tool?: string | undefined; readonly input?: Schema.Json | undefined }>
  }>,
): ReadonlyArray<string> => {
  const paths = new Set<string>()
  for (const message of messages)
    for (const part of message.parts)
      if (part._tag === 'ToolCall' && part.tool !== undefined) for (const path of writtenPaths(part.tool, part.input)) paths.add(path)
  return [...paths]
}

/** The severity filters, VS Code's three: errors, warnings, and everything quieter (info and hints). */
const Level = Schema.Literals(['error', 'warning', 'info'])
type Level = typeof Level.Type

export const ProblemsMessage = UiSchema.TaggedEnum({
  /**
   * The files this read will check: the thread it read (`''`: no thread in view), whether that thread is the panel's own
   * (`pinned`) or the focused one, and why there is nothing to check when `files` is empty.
   */
  Listed: {
    threadId: Schema.String,
    pinned: Schema.Boolean,
    files: Schema.Array(Schema.String),
  },
  /** What `code.diagnostics` answered: the diagnostics, the files a server answered for, and the ones none did. */
  Checked: {
    diagnostics: Schema.Array(Diagnostic),
    checked: Schema.Array(Schema.String),
    unchecked: Schema.Array(Unchecked),
    truncated: Schema.Boolean,
  },
  /** The page's focused thread changed: a panel that follows it reads the new one. */
  FollowedThread: { threadId: Schema.String },
  ClickedRefresh: {},
  TypedQuery: { value: Schema.String },
  /** The search the address bar carries (`p.code-intel.q`): a link opens the panel on the same rows. */
  ReadUrl: { q: Schema.String },
  ToggledLevel: { level: Level },
  ToggledFile: { file: Schema.String },
  /** A problem pressed: the page runs the opener a plugin declares for its file (`PathOpener`), at its line. */
  OpenedProblem: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  Failed: { message: Schema.String },
})

/** The newest page of tool calls: asked for once, until the thread's own message events drop it (`InvalidateMessages`). */
const messagesOnce = { keep: true } as const

/**
 * The files to check. `follow: false` reads the panel's own thread, else the page's focused one; `follow: true` reads
 * `threadId` as given (the focused thread it was told about, or the one it already shows).
 */
export class ListFiles extends Command.Service<ListFiles>()('problems-island/ListFiles', {
  args: { threadId: Schema.String, follow: Schema.Boolean },
  success: ProblemsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const focused = yield* FocusedThread

      const owned = params['threadId'] ?? ''
      return ({ threadId, follow }: { readonly threadId: string; readonly follow: boolean }) =>
        Effect.gen(function* () {
          const pinned = owned !== ''
          const thread = pinned ? owned : follow ? threadId : focused.current()
          if (thread === '') return ProblemsMessage.Listed({ threadId: '', pinned, files: [] })
          const page = yield* client
            .invokeById('messages.list', { thread, order: 'desc', limit: messagesLimit }, messagesOnce)
            .pipe(Effect.flatMap(value => Schema.decodeUnknownEffect(ThreadToolCalls)(value)))

          return ProblemsMessage.Listed({ threadId: thread, pinned, files: [...filesOf(page.messages)] })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => ProblemsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `code.diagnostics`: one bounded read per file, never a typecheck, and never a page-side wait on a server that is down. */
export class CheckFiles extends Command.Service<CheckFiles>()('problems-island/CheckFiles', {
  args: { paths: Schema.Array(Schema.String) },
  success: ProblemsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ paths }: { readonly paths: ReadonlyArray<string> }) =>
        client.invoke(codeDiagnostics, { paths: [...paths] }).pipe(
          Effect.match({
            onSuccess: answer =>
              ProblemsMessage.Checked({
                diagnostics: [...answer.diagnostics],
                checked: [...answer.checked],
                unchecked: [...answer.unchecked],
                truncated: answer.truncated,
              }),
            onFailure: error => ProblemsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The 16 px severity glyphs VS Code draws (codicons `error`, `warning`, `info`), as the page's mask glyphs. */
const glyph = {
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const levelGlyphs = {
  error: css.class(glyph, {
    color: 'danger-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='m15 9-6 6'/%3E%3Cpath d='m9 9 6 6'/%3E%3C/svg%3E")`,
  }),
  warning: css.class(glyph, {
    color: 'warning-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'/%3E%3Cpath d='M12 9v4'/%3E%3Cpath d='M12 17h.01'/%3E%3C/svg%3E")`,
  }),
  info: css.class(glyph, {
    color: 'info-ink',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M12 16v-4'/%3E%3Cpath d='M12 8h.01'/%3E%3C/svg%3E")`,
  }),
}

const levelWords = { error: 'Errors', warning: 'Warnings', info: 'Infos' } as const satisfies Record<Level, string>

/** VS Code's tree density: 28 px lines on a desktop (its 22 plus room for a pointer), 44 on a phone. */
const line = {
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  width: '100%',
  minWidth: 0,
  minHeight: '28px',
  paddingBlock: 0.5,
  paddingInline: 1.5,
  border: 'none',
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  fontSize: 'sm',
  textAlign: 'start',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  phone: { minHeight: '44px' },
} as const

const styles = {
  /** A severity filter that is off fades its glyph, as VS Code's unchecked Show Errors does. */
  level: css.class({ fontVariantNumeric: 'tabular-nums', '&[aria-pressed="false"] > span:first-child': { opacity: 0.4 } }),
  searchBox: css.class({ display: 'flex', flex: '1 1 240px', minWidth: 0, maxWidth: '420px', '& > input': { maxWidth: 'none' } }),
  tree: css.class({ paddingBlock: 0.5 }),
  file: css.class(line, { fontWeight: 'medium', cursor: 'pointer' }),
  chevron: css.class({
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  name: css.class({ flex: 'none', maxWidth: '60%' }),
  folder: css.class({ flex: '1 1 0', minWidth: 0, color: 'fg-subtle', fontWeight: 'normal' }),
  count: css.class({
    flex: 'none',
    minWidth: '20px',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  problem: css.class(line, { paddingInlineStart: '36px', cursor: 'pointer', '&:disabled': { cursor: 'default', _hover: { backgroundColor: 'transparent' } } }),
  message: css.class({ flex: '1 1 0', minWidth: 0 }),
  position: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  unchecked: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
}

const ProblemsModel = Schema.Struct({
  /** The thread the page had focused at the last read. */
  followed: Schema.String,
  /** The thread whose change set was read; `''` when no thread is in view. */
  threadId: Schema.String,
  /** The thread is the panel's own param; else the panel follows the page's focused thread. */
  pinned: Schema.Boolean,
  /** The files this panel last asked about: what Refresh asks about again. */
  files: Schema.Array(Schema.String),
  diagnostics: Schema.Array(Diagnostic),
  /** Files a language server answered for, even when it found nothing. */
  checked: Schema.Array(Schema.String),
  /** Files no server answered for, and why: never silently clean. */
  unchecked: Schema.Array(Unchecked),
  truncated: Schema.Boolean,
  /** No read answered yet: nothing is claimed, the skeleton draws. */
  loaded: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  query: Schema.String,
  /** Severities filtered out (VS Code's Show Errors / Warnings / Infos). */
  hidden: Schema.Array(Level),
  /** Files whose group is folded. */
  collapsed: Schema.Array(Schema.String),
})

type ProblemsModel = typeof ProblemsModel.Type
type ProblemRow = typeof Diagnostic.Type

const ProblemsDef = Html.component({ name: 'Problems', model: ProblemsModel, message: ProblemsMessage, events: IslandEvents })

const levelOf = (severity: ProblemRow['severity']): Level => (severity === 'hint' ? 'info' : severity)

/**
 * Diagnostics grouped by file, in the order `code.diagnostics` answered them: errors first, so the file the reader has to
 * fix before the others is the one drawn first, and inside a file line then column.
 */
const byFile = (diagnostics: ReadonlyArray<ProblemRow>): ReadonlyArray<{ readonly file: string; readonly rows: ReadonlyArray<ProblemRow> }> => {
  const order: Array<string> = []
  const groups = new Map<string, Array<ProblemRow>>()
  for (const diagnostic of diagnostics) {
    const known = groups.get(diagnostic.file)
    if (known === undefined) {
      order.push(diagnostic.file)
      groups.set(diagnostic.file, [diagnostic])
    } else known.push(diagnostic)
  }
  return order.map(file => ({ file, rows: groups.get(file) ?? [] }))
}

/** The rows the filters keep: a shown severity, and the query in the message or the path (VS Code's filter box). */
const visible = (model: Pick<ProblemsModel, 'diagnostics' | 'hidden' | 'query'>): ReadonlyArray<ProblemRow> => {
  const query = model.query.trim().toLowerCase()
  return model.diagnostics.filter(
    row =>
      !model.hidden.includes(levelOf(row.severity)) && (query === '' || row.message.toLowerCase().includes(query) || row.file.toLowerCase().includes(query)),
  )
}

const countOf = (diagnostics: ReadonlyArray<ProblemRow>, level: Level) => diagnostics.filter(row => levelOf(row.severity) === level).length

const splitPath = (file: string) => {
  const cut = file.lastIndexOf('/')
  return cut < 0 ? { name: file, folder: '' } : { name: file.slice(cut + 1), folder: file.slice(0, cut) }
}

const toggled = <A>(list: ReadonlyArray<A>, item: A): Array<A> => (list.includes(item) ? list.filter(each => each !== item) : [...list, item])

/** One file's group: a folding line (name, folder, count), then one line per problem. */
const groupView = ProblemsDef.fragment((h, model: ProblemsModel, group: { readonly file: string; readonly rows: ReadonlyArray<ProblemRow> }) => {
  const open = !model.collapsed.includes(group.file)
  const { name, folder } = splitPath(group.file)
  return h.li
    .key(group.file)
    .attr('data-problems-file', group.file)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-problems-file-path', group.file)
        .attr('aria-expanded', String(open))
        .attr('data-tip', group.file)
        .class(styles.file)
        .on('click', ProblemsMessage.ToggledFile({ file: group.file }))
        .children(
          h.span.attr('aria-hidden', 'true').class(`${iconMasks.chevronDown} ${styles.chevron}`),
          h.span.class(`${styles.name} ${truncate}`).children(name),
          h.span.class(`${styles.folder} ${truncate}`).children(folder),
          h.span.attr('data-problems-file-count', String(group.rows.length)).class(styles.count).children(String(group.rows.length)),
        ),
      open
        ? h.ul
            .attr('data-problems-file-rows', group.file)
            .class(styles.rows)
            .children(
              ...group.rows.map(row => {
                const opening = pagePathOpeners.opening({ path: group.file, line: row.line, threadId: model.threadId })
                return h.li
                  .key(`${String(row.line)}:${String(row.col)}:${row.message}`)
                  .attr('data-problem', `${group.file}:${String(row.line)}:${String(row.col)}`)
                  .attr('data-problem-severity', row.severity)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('disabled', opening === undefined ? '' : undefined)
                      .attr('data-tip', opening === undefined ? row.message : `${opening.title}: ${group.file}:${String(row.line)}`)
                      .class(styles.problem)
                      .on('click', () =>
                        opening === undefined
                          ? undefined
                          : ProblemsMessage.OpenedProblem({ command: opening.command.replace(/^page\./u, ''), input: opening.input }),
                      )
                      .children(
                        h.span.attr('aria-hidden', 'true').class(levelGlyphs[levelOf(row.severity)]),
                        h.span.class(srOnly).children(`${row.severity}:`),
                        h.span.attr('data-problem-message', '').class(`${styles.message} ${truncate}`).children(row.message),
                        h.span
                          .attr('data-problem-position', '')
                          .class(styles.position)
                          .children(`Ln ${String(row.line)}, Col ${String(row.col)}`),
                      ),
                  )
              }),
            )
        : [],
    )
})

/** The body under the toolbar: the four states, then the tree. */
const bodyView = ProblemsDef.fragment((h, model: ProblemsModel) => {
  if (model.error !== '')
    return PanelParts.error(h, {
      id: 'problems-error',
      message: model.error,
      recovery: 'Check that the server is reachable, then retry.',
      action: { label: 'Retry', onPress: ProblemsMessage.ClickedRefresh() },
    })
  if (!model.loaded) return PanelParts.loading(h, { label: 'Reading problems', marker: 'data-problems-loading' })
  if (model.threadId === '')
    return PanelParts.empty(h, {
      marker: 'data-problems-no-thread',
      icon: panelIcons.list,
      title: 'No thread in view',
      text: 'Open a thread to see the problems in the files it changed.',
    })
  if (model.files.length === 0)
    return PanelParts.empty(h, {
      marker: 'data-problems-no-files',
      icon: panelIcons.list,
      title: 'No changed files yet',
      text: 'This thread has not written a file.',
    })
  if (model.busy && model.diagnostics.length === 0) return PanelParts.loading(h, { label: 'Checking files', marker: 'data-problems-loading' })
  if (model.diagnostics.length === 0)
    return PanelParts.empty(h, {
      marker: 'data-problems-empty',
      icon: panelIcons.check,
      title: model.checked.length === 0 ? 'No language server answered' : 'No problems',
      text:
        model.checked.length === 0
          ? 'Install a language server for these files, or configure code-intel.servers, then Refresh.'
          : `${String(model.checked.length)} of ${String(model.files.length)} changed files checked.`,
    })
  const groups = byFile(visible(model))
  if (groups.length === 0)
    return PanelParts.empty(h, {
      marker: 'data-problems-filtered',
      icon: panelIcons.search,
      title: 'No problems match the filters',
    })
  return h.ul
    .attr('id', 'problems-list')
    .attr('data-problems-list', '')
    .class(`${panelClasses.list} ${styles.tree}`)
    .children(...groups.map(group => groupView(h, model, group)))
})

export const ProblemsNoDeps = ProblemsDef.make({
  init: $ =>
    $.set({
      followed: focusedThread.current(),
      threadId: '',
      pinned: false,
      files: [],
      diagnostics: [],
      checked: [],
      unchecked: [],
      truncated: false,
      loaded: false,
      busy: true,
      error: '',
      query: '',
      hidden: [],
      collapsed: [],
    }).run(
      problemsUrl.load(values => ProblemsMessage.ReadUrl(values)),
      ListFiles.make({ threadId: '', follow: false }),
    ),
  update: {
    // A fresh list replaces what the panel showed, and asks `code.diagnostics` about it at once: one press, one read.
    Listed: ($, { threadId, pinned, files }) => {
      const settled = $.evolve({
        threadId,
        pinned,
        files: [...files],
        diagnostics: threadId === $.model.threadId ? $.model.diagnostics : [],
        checked: [],
        unchecked: [],
        truncated: false,
        loaded: true,
        error: '',
        busy: files.length > 0,
        collapsed: threadId === $.model.threadId ? $.model.collapsed : [],
      })
      return files.length === 0 ? settled.evolve({ diagnostics: [] }) : settled.run(CheckFiles.make({ paths: [...files] }))
    },
    Checked: ($, { diagnostics, checked, unchecked, truncated }) =>
      $.evolve({ diagnostics: [...diagnostics], checked: [...checked], unchecked: [...unchecked], truncated, error: '', busy: false }),
    FollowedThread: ($, { threadId }) =>
      $.model.pinned || threadId === $.model.followed
        ? $
        : $.evolve({ followed: threadId, busy: true, error: '' }).run(ListFiles.make({ threadId, follow: true })),
    ClickedRefresh: $ =>
      $.evolve({ busy: true, error: '' }).run(ListFiles.make({ threadId: $.model.threadId, follow: !$.model.pinned && $.model.threadId !== '' })),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(problemsUrl.save({ q: value })),
    ReadUrl: ($, { q }) => $.evolve({ query: q }),
    ToggledLevel: ($, { level }) => $.evolve({ hidden: toggled($.model.hidden, level) }),
    ToggledFile: ($, { file }) => $.evolve({ collapsed: toggled($.model.collapsed, file) }),
    OpenedProblem: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
    Failed: ($, { message }) => $.evolve({ busy: false, loaded: true, error: message }),
  },
  view: (h, model) => {
    const shown = visible(model)
    const levels: ReadonlyArray<Level> = ['error', 'warning', 'info']
    return h.section
      .attr('id', 'problems-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Problems',
          count: model.loaded && !model.busy && model.threadId !== '' ? shown.length : undefined,
          subtitle: model.threadId === '' || model.files.length === 0 ? '' : `${String(model.files.length)} changed files`,
          actions:
            model.threadId === ''
              ? []
              : [
                  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ProblemsMessage.ClickedRefresh() })
                    .attr('data-problems-action', 'refresh')
                    .class(buttonClasses.secondarySm)
                    .children(model.busy && model.loaded ? 'Checking…' : 'Refresh'),
                ],
        }),
        model.diagnostics.length === 0
          ? []
          : h.div.class(panelClasses.toolbar).children(
              h.label.class(styles.searchBox).children(
                h.span.class(srOnly).children('Filter problems'),
                h.input
                  .attr('data-problems-search', '')
                  .attr('type', 'search')
                  .attr('autocomplete', 'off')
                  .attr('placeholder', 'Filter by message or path')
                  .class(panelClasses.search)
                  .value(model.query)
                  .on('input', ({ value }) => ProblemsMessage.TypedQuery({ value })),
              ),
              h.div
                .attr('role', 'group')
                .attr('aria-label', 'Severity')
                .class(panelClasses.segmented)
                .children(
                  levels.map(level =>
                    h.button
                      .key(level)
                      .attr('type', 'button')
                      .attr('data-problems-level', level)
                      .attr('aria-pressed', String(!model.hidden.includes(level)))
                      .attr('aria-label', `${levelWords[level]}: ${String(countOf(model.diagnostics, level))}`)
                      .class(`${panelClasses.segment} ${styles.level}`)
                      .on('click', ProblemsMessage.ToggledLevel({ level }))
                      .children(h.span.attr('aria-hidden', 'true').class(levelGlyphs[level]), h.span.children(String(countOf(model.diagnostics, level)))),
                  ),
                ),
            ),
        bodyView(h, model),
        model.truncated
          ? h.p
              .attr('id', 'problems-truncated')
              .attr('data-problems-truncated', '')
              .class(panelClasses.note)
              .children('More problems than one read keeps, errors first: fix these, then Refresh for the rest.')
          : [],
        model.unchecked.length === 0
          ? []
          : h.div.class(panelClasses.section).children(
              h.h2.class(panelClasses.sectionTitle).children('Not checked'),
              h.ul
                .attr('id', 'problems-unchecked')
                .attr('data-problems-unchecked-list', '')
                .class(styles.unchecked)
                .children(
                  ...model.unchecked.map(entry => h.li.key(entry.file).attr('data-problems-unchecked', entry.file).children(`${entry.file} — ${entry.reason}`)),
                ),
            ),
      )
  },
  subscriptions: () => [
    Subscription.make(
      'problemsFocusedThread',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes.pipe(Stream.map(threadId => ProblemsMessage.FollowedThread({ threadId })))))),
    ),
    Subscription.make('problemsUrl', problemsUrl.changes.pipe(Stream.map(values => ProblemsMessage.ReadUrl(values)))),
  ],
})

/** How the panel reads a thread and its answer: the files it wrote, the groups by file, the rows the filters keep. */
export class ProblemRows {
  static readonly filesOf = filesOf
  static readonly byFile = byFile
  static readonly visible = visible
}

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const ProblemsEvents = IslandEvents

/** The URL parameters this view owns: the thread whose change set it checks, so a link to it is shareable. */
export const urlParams = PluginUrl.declare({ threadId: Schema.optionalKey(Schema.String) })

/** The Problems panel on Effect UI: its reads run through the page's own connection. */
export const Problems = ProblemsNoDeps.pipe(
  Component.provide([ListFiles.layer.pipe(Layer.provide(FocusedThread.layer)), CheckFiles.layer, FocusedThread.layer], { local: true }),
)

export default { component: Problems, events: ProblemsEvents, urlParams } satisfies IslandModule
