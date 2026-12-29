import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { InstructionDocument, InstructionEntry, instructionsList, instructionsResolve } from '../contracts.ts'
import { Effect, Match, Schema } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { runtimeInfo } from '@notrecode/web-plugin/runtime-info'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The Instructions panel (`plans/work/ui-parity.md` §4.11): the AGENTS.md, CLAUDE.md and rule files that apply to this
 * project, in the order they load, each with its scope, why it applied and its size. `instructions.list` also reports the
 * files that did not load, so an `@path` the trust gate refused shows its refusal and the one command that trusts it
 * instead of content the harness never read, and Enter reads a document the gate let in. The operations want the
 * directory to resolve, which only `runtime.info` reports, so the island reads that one field and decodes it here. An
 * Effect UI island (`effect-ui/island.ts`) opened as the Instructions panel.
 */

/** The one field of `runtime.info` this panel reads: the project the installation runs for, when there is one. */
const RuntimeInfoProject = Schema.Struct({ project: Schema.NullOr(Schema.String) })

export const InstructionsMessage = UiSchema.TaggedEnum({
  Loaded: {
    project: Schema.NullOr(Schema.String),
    workspaceRoot: Schema.String,
    documents: Schema.Array(InstructionDocument),
    /** Every file considered, in resolve order, with the ones that did not load and why (`instructions.list`). */
    entries: Schema.optionalKey(Schema.Array(InstructionEntry)),
  },
  ClickedReload: {},
  /** Read one document: the row whose text is there to read. */
  Opened: { path: Schema.String },
  Closed: {},
  Failed: { message: Schema.String },
})

/**
 * `runtime.info` for the project, then `instructions.resolve` and `instructions.list` in it: the files that apply with
 * their content, and every file considered, refusals included.
 */
export class LoadInfo extends Command.Service<LoadInfo>()('instructions-island/LoadInfo', {
  args: {},
  success: InstructionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const raw = yield* runtimeInfo(client)
          const { project } = yield* Schema.decodeUnknownEffect(RuntimeInfoProject)(raw)
          if (project === null) return InstructionsMessage.Loaded({ project: null, workspaceRoot: '', documents: [] })
          const resolved = yield* client.invoke(instructionsResolve, { cwd: project })
          const listed = yield* client.invoke(instructionsList, { cwd: project })

          return InstructionsMessage.Loaded({
            project,
            workspaceRoot: resolved.workspaceRoot,
            documents: resolved.documents,
            entries: listed.entries,
          })
        }).pipe(Effect.match({ onSuccess: loaded => loaded, onFailure: error => InstructionsMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

const pillBase = { paddingBlock: 0, $raw: { paddingInline: '7px' }, borderRadius: 'xs', fontSize: '2xs', fontWeight: 'medium' } as const

const pills = {
  global: css.class(pillBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  project: css.class(pillBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  directory: css.class(pillBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
}

const styles = {
  header: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  order: css.class({ flex: 'none', width: '20px', color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  path: css.class({ fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere' }),
  /** The path a reader can open: a button that reads as the path, underlined, not as a box around it. */
  pathButton: css.class({
    justifyContent: 'flex-start',
    padding: 0,
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
    fontWeight: 'normal',
    textAlign: 'start',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    textDecoration: 'underline',
    textDecorationColor: 'border',
    _hover: { textDecorationColor: 'fg' },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  /** What the trust gate said, and the command that lifts it: the section's one thing a reader must be able to copy. */
  refusal: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingInline: 1,
    paddingBlock: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'warning',
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
  }),
  problem: css.class({ margin: 0, color: 'warning-ink', fontSize: 'sm' }),
  commandLine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 }),
  command: css.class({
    paddingInline: 0.75,
    paddingBlock: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  reader: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  content: css.class({
    margin: 0,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    fontFamily: 'mono',
    fontSize: 'xs',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

const InstructionsModel = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  workspaceRoot: Schema.String,
  documents: Schema.Array(InstructionDocument),
  /** `null` until a list answered: the rows then come from the documents alone, as a resolve-only call reports them. */
  entries: Schema.NullOr(Schema.Array(InstructionEntry)),
  /** The path being read, or `''` for the list. */
  reading: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type InstructionsModel = typeof InstructionsModel.Type
type DocumentRow = typeof InstructionDocument.Type

/** One row: a document a reader can open, or a file that did not load and why. */
interface Row {
  readonly path: string
  readonly scope: DocumentRow['scope']
  readonly reason: DocumentRow['reason']
  readonly bytes: number | null
  readonly applyTo: DocumentRow['applyTo']
  readonly matched: DocumentRow['matched']
  readonly content: string | null
  readonly refusal: { readonly problem: string; readonly recovery: string } | null
}

const InstructionsDef = Html.component({ name: 'Instructions', model: InstructionsModel, message: InstructionsMessage, events: IslandEvents })

/** A size a person reads: a rule file is small, so bytes matter more than a rounded kilobyte. */
const sizeText = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} kB`)

const contentBytes = (content: string): number => new TextEncoder().encode(content).length

/**
 * The rows in load order. `instructions.list` reports every file considered, so its order carries the refusals too, next
 * to the document that referenced them; `applyTo` rules that matched nothing are not rows — they are not files that apply
 * here. Without a list, the resolved documents are the rows; with one, those it does not name follow it.
 */
const rowsOf = (model: InstructionsModel): ReadonlyArray<Row> => {
  const entries = model.entries ?? []
  const listed = entries.flatMap((entry): ReadonlyArray<Row> => {
    if (entry.status._tag === 'NotApplicable') return []
    const content = model.documents.find(document => document.path === entry.path)?.content ?? null
    return [
      {
        path: entry.path,
        scope: entry.scope,
        reason: entry.reason,
        bytes: entry.bytes ?? (content === null ? null : contentBytes(content)),
        applyTo: entry.applyTo,
        matched: entry.matched,
        content,
        refusal: entry.status._tag === 'Skipped' ? { problem: entry.status.problem, recovery: entry.status.recovery } : null,
      },
    ]
  })
  // The list reports files only: a document a plugin added applies here all the same, so it is a row after them.
  const added = model.documents.filter(document => !listed.some(row => row.path === document.path))
  return [
    ...listed,
    ...added.map(document => ({
      path: document.path,
      scope: document.scope,
      reason: document.reason,
      bytes: contentBytes(document.content),
      applyTo: document.applyTo,
      matched: document.matched,
      content: document.content,
      refusal: null,
    })),
  ]
}

/** How many of the rows an agent reads here: a refused file is a row, and not one of them. */
const appliedText = (rows: ReadonlyArray<Row>): string => {
  const applied = rows.filter(row => row.refusal === null).length
  return applied === 1 ? '1 file applies here' : `${applied} files apply here`
}

/** Why the document was considered, in the words a reader can act on. */
const reasonText = (row: { readonly reason: DocumentRow['reason'] }): string =>
  Match.valueTags(row.reason, {
    GlobalRoot: global => `from the global root ${global.root}`,
    Ancestor: ancestor => `in the workspace at ${ancestor.directory}`,
    Nested: nested => `in ${nested.directory}, for ${nested.touched}`,
    Imported: imported => `imported by ${imported.by} (depth ${imported.depth})`,
    NativeGlobal: native => `${native.harness}'s global rules, for ${native.model}`,
    Contributed: contributed => `added by the ${contributed.plugin} plugin`,
  })

/** The `applyTo` rule that selected a document, when it had one; otherwise the patterns it carries. */
const matchText = (row: { readonly applyTo: DocumentRow['applyTo']; readonly matched: DocumentRow['matched'] }): string | null => {
  if (row.applyTo === undefined) return null
  if (row.matched === undefined) return `applies to ${row.applyTo.join(', ')}`
  return `applies to ${row.matched.pattern} (${row.matched.path})`
}

/** The plugin option a recovery tells the reader to set, when it names both the option and its value. */
const namedOption = /plugin option ([A-Za-z][A-Za-z0-9]*): '([^']+)'/u

/**
 * The one command that lifts a refusal: `plugins.configure` with the plugin option the operation's own recovery names,
 * so the section never tells a reader to edit a JSON file. A recovery that names no value (a depth limit, a missing
 * home) has no single command, and the section keeps its words instead.
 */
const trustCommand = (recovery: string): string | null => {
  const option = namedOption.exec(recovery)
  return option === null ? null : `notre plugins configure instructions '{"${option[1]}":"${option[2]}"}'`
}

const refusalView = InstructionsDef.fragment((h, refusal: { readonly problem: string; readonly recovery: string }) => {
  const command = trustCommand(refusal.recovery)
  return h.div
    .attr('data-instruction-refusal', '')
    .class(styles.refusal)
    .children(
      h.p.attr('data-instruction-problem', '').class(styles.problem).children(refusal.problem),
      h.p.class(styles.reason).children(refusal.recovery),
      command === null
        ? []
        : h.div
            .class(styles.commandLine)
            .children(
              h.span.class(styles.reason).children('Trust it with'),
              h.code.attr('data-instruction-command', '').class(styles.command).children(command),
            ),
    )
})

const documentRowView = InstructionsDef.fragment((h, row: Row, index: number) => {
  const match = matchText(row)
  return h.li
    .attr('data-instruction', String(index + 1))
    .attr('data-instruction-path', row.path)
    .attr('data-instruction-refused', row.refusal === null ? undefined : '')
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span.class(styles.order).children(`${index + 1}.`),
        row.content === null
          ? h.span.class(styles.path).children(row.path)
          : Button(h, { props: { type: 'button' }, onPress: InstructionsMessage.Opened({ path: row.path }) })
              .attr('data-action', 'read')
              .class(styles.pathButton)
              .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? InstructionsMessage.Opened({ path: row.path }) : undefined), {
                preventDefault: true,
              })
              .children(row.path),
        h.span.class(pills[row.scope]).attr('data-instruction-scope', row.scope).children(row.scope),
        row.bytes === null ? [] : h.span.class(styles.facts).children(sizeText(row.bytes)),
      ),
      h.p.class(styles.reason).children(reasonText(row)),
      match === null ? [] : h.p.class(styles.reason).children(match),
      row.refusal === null ? [] : refusalView(h, row.refusal),
    )
})

const readerView = InstructionsDef.fragment((h, row: Row) => {
  const match = matchText(row)
  return h.section
    .attr('data-instruction-reader', row.path)
    .class(styles.reader)
    .children(
      h.div.class(styles.head).children(
        Button(h, { props: { type: 'button' }, onPress: InstructionsMessage.Closed() })
          .attr('data-action', 'close-reader')
          .class(buttonClasses.secondarySm)
          .children('Back to the files'),
        h.span.class(styles.path).children(row.path),
        h.span.class(pills[row.scope]).attr('data-instruction-scope', row.scope).children(row.scope),
        row.bytes === null ? [] : h.span.class(styles.facts).children(sizeText(row.bytes)),
      ),
      h.p.class(styles.reason).children(reasonText(row)),
      match === null ? [] : h.p.class(styles.reason).children(match),
      h.pre
        .attr('data-instruction-content', '')
        .class(styles.content)
        .children(row.content ?? ''),
    )
})

export const InstructionsNoDeps = InstructionsDef.make({
  init: $ =>
    $.set({ received: false, project: null, workspaceRoot: '', documents: [], entries: null, reading: '', error: '', busy: false }).run(LoadInfo.make()),
  update: {
    Loaded: ($, { project, workspaceRoot, documents, entries }) =>
      $.evolve({ received: true, project, workspaceRoot, documents, entries: entries ?? null, reading: '', busy: false, error: '' }),
    ClickedReload: $ => $.evolve({ busy: true, error: '', reading: '' }).run(LoadInfo.make()),
    Opened: ($, { path }) => $.evolve({ reading: path }),
    Closed: $ => $.evolve({ reading: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const rows = rowsOf(model)
    const reading = model.reading === '' ? undefined : rows.find(row => row.path === model.reading)
    const none = model.project !== null && rows.length === 0 && model.error === ''
    return h.section
      .attr('id', 'instructions-panel')
      .attr('data-panel-page', '')
      .attr('aria-label', 'Instructions')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Instructions' }),
        model.error === ''
          ? h.p.attr('id', 'instructions-error')
          : h.p.attrs({ id: 'instructions-error', role: 'alert' }).class(inlineError).children(model.error),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading instructions', marker: 'data-instructions-loading' })
            : []
          : model.project === null
            ? h.p.attr('data-instructions-empty', '').class(settingsNote).children('No project open: instruction files belong to a directory.')
            : [],
        model.project === null
          ? []
          : h.div
              .attr('data-instructions-header', '')
              .class(styles.header)
              .children(
                h.p
                  .attr('data-workspace-root', model.workspaceRoot)
                  .class(styles.facts)
                  .children(rows.length === 0 ? model.workspaceRoot : `${model.workspaceRoot} · ${appliedText(rows)}.`),
                h.div.class(styles.actions).children(
                  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: InstructionsMessage.ClickedReload() })
                    .attr('data-action', 'reload')
                    .class(buttonClasses.secondarySm)
                    .children('Check again'),
                ),
              ),
        none ? h.p.attr('data-instructions-empty', '').class(settingsNote).children('No instruction file applies here.') : [],
        reading === undefined ? [] : readerView(h, reading),
        reading !== undefined || rows.length === 0
          ? []
          : h.ul
              .attr('data-instruction-list', '')
              .class(styles.list)
              .children(...rows.map((row, index) => documentRowView(h, row, index))),
      )
  },
})

/** What the section tells the shell: nothing, an island's one event is its panels' (`effect-ui/island.ts`). */
export const InstructionsEvents = IslandEvents

/** Instructions on Effect UI: its Command reads all three operations through the page's connection. */
export const Instructions = InstructionsNoDeps.pipe(Component.provide([LoadInfo.layer]))

export default { component: Instructions, events: InstructionsEvents } satisfies IslandModule
