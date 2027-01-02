import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Option, Schema, Stream } from 'effect'

/**
 * t3code's thread details card (`apps/web/src/components/chat/ThreadDetails*` at `4ecc20bc`, MIT; reimplemented, no code
 * copied): where the thread runs, its checkout, Open in editor, the project's first run action, then its branch and its
 * changes against the base with lines added and removed. Each figure is an existing read (`machine.where`,
 * `projectScripts.list`, `workspaces.changes`, `workspaces.status`); a read a server lacks leaves its row out. Every press
 * is a page command or a panel open, so the card holds no logic of its own.
 *
 * On the New page no thread exists yet, so the card reads the project picked for it (`project`; `''` is the server's own)
 * through the same reads' project form and `workspaces.projectChanges`, which answers at once with the last known figures
 * or not known yet: the card says which, with their age, and reads again while they are not known.
 */

const Where = Schema.Struct({ machine: Schema.NullOr(Schema.String), folder: Schema.String, name: Schema.String, editor: Schema.NullOr(Schema.String) })
const Scripts = Schema.Struct({ scripts: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) })
const Changes = Schema.Struct({ workspace: Schema.String, base: Schema.String, branch: Schema.NullOr(Schema.String) })
const ProjectChanges = Schema.Struct({
  state: Schema.Literals(['known', 'unknown']),
  checkedAt: Schema.NullOr(Schema.Int),
  changes: Schema.NullOr(Schema.Struct({ branch: Schema.NullOr(Schema.String), base: Schema.String, added: Schema.Int, removed: Schema.Int })),
})
const Info = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const Status = Schema.Struct({
  revisions: Schema.Array(Schema.Struct({ stats: Schema.optionalKey(Schema.Struct({ additions: Schema.Int, deletions: Schema.Int })) })),
})

export const DetailsFacts = Schema.Struct({
  where: Schema.NullOr(Where),
  script: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
  changes: Schema.NullOr(Schema.Struct({ branch: Schema.String, base: Schema.String, added: Schema.Int, removed: Schema.Int })),
  /** The project folder a New page's card read (`''` for a thread's card, or when the server names none). */
  project: Schema.String,
  /** A project's figures are not known yet: the read goes on behind, and the card asks again. */
  pending: Schema.Boolean,
  /** How long ago a project's figures were read, in whole minutes; null for a thread's card or figures not known yet. */
  ageMinutes: Schema.NullOr(Schema.Int),
})
export type DetailsFacts = typeof DetailsFacts.Type

export const DetailsMessage = UiSchema.TaggedEnum({
  Started: { threadId: Schema.String, project: Schema.String },
  Loaded: { facts: DetailsFacts },
  Changed: {},
  OpenedEditor: {},
  RanScript: {},
  OpenedChanges: {},
})

/** The lines a workspace's revisions added and removed against its base: the sum of each revision's own. */
export const lineCounts = (status: typeof Status.Type): { readonly added: number; readonly removed: number } =>
  status.revisions.reduce(
    (sum, revision) => ({ added: sum.added + (revision.stats?.additions ?? 0), removed: sum.removed + (revision.stats?.deletions ?? 0) }),
    { added: 0, removed: 0 },
  )

/** What a read sends the server: the thread it asks about, or nothing. */
type ReadInput = Readonly<Record<string, string>>

export class StartDetails extends Command.Service<StartDetails>()('notret3-details/Start', { args: {}, success: DetailsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const threadId = params['threadId'] ?? ''
      const project = params['project'] ?? ''

      return () => Effect.succeed(DetailsMessage.Started({ threadId, project }))
    }),
  )
}

/** What a New page's card shows before its reads answer, and when the server names no project. */
export const noFacts: DetailsFacts = { where: null, script: null, changes: null, project: '', pending: false, ageMinutes: null }

/**
 * The reads, side by side; each one a server cannot answer is `null`, and its row stays away. A thread's card reads the
 * thread; a New page's card (`threadId` `''`) reads the project, the server's own one when `project` is `''`.
 */
export class LoadDetails extends Command.Service<LoadDetails>()('notret3-details/Load', {
  args: { threadId: Schema.String, project: Schema.String },
  success: DetailsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = <S extends Schema.Top & { readonly DecodingServices: never }>(operation: string, input: ReadInput, schema: S) =>
        client.invokeById(operation, input, { readOnly: true }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.option)

      const loadProject = Effect.fn(function* (picked: string) {
        const project =
          picked !== '' ? picked : Option.getOrNull(Option.flatMap(yield* read('runtime.info', {}, Info), info => Option.fromNullishOr(info.project)))
        if (project === null) return DetailsMessage.Loaded({ facts: noFacts })
        const [where, scripts, figures] = yield* Effect.all(
          [
            read('machine.where', { project }, Where),
            read('projectScripts.list', { project }, Scripts),
            read('workspaces.projectChanges', { project }, ProjectChanges),
          ],
          { concurrency: 'unbounded' },
        )
        const now = yield* Clock.currentTimeMillis
        const known = Option.filter(figures, answer => answer.state === 'known')
        const found = Option.flatMap(known, answer => Option.fromNullishOr(answer.changes))
        const checkedAt = Option.flatMap(known, answer => Option.fromNullishOr(answer.checkedAt))

        return DetailsMessage.Loaded({
          facts: {
            where: Option.getOrNull(where),
            script: Option.getOrNull(Option.flatMap(scripts, list => Option.fromNullishOr(list.scripts[0]))),
            changes: Option.getOrNull(Option.map(found, figure => ({ ...figure, branch: figure.branch ?? project.split('/').at(-1) ?? project }))),
            project,
            pending: Option.exists(figures, answer => answer.state === 'unknown'),
            ageMinutes: Option.getOrNull(Option.map(checkedAt, at => Math.max(0, Math.floor((now - at) / 60_000)))),
          },
        })
      })

      return ({ threadId, project }) =>
        threadId === ''
          ? loadProject(project)
          : Effect.all(
              [
                read('machine.where', { thread: threadId }, Where),
                read('projectScripts.list', {}, Scripts),
                read('workspaces.changes', { thread: threadId }, Changes),
                read('workspaces.status', { thread: threadId }, Status),
              ],
              { concurrency: 'unbounded' },
            ).pipe(
              Effect.map(([where, scripts, changes, status]) =>
                DetailsMessage.Loaded({
                  facts: {
                    where: Option.getOrNull(where),
                    script: Option.getOrNull(Option.flatMap(scripts, list => Option.fromNullishOr(list.scripts[0]))),
                    changes: Option.getOrNull(
                      Option.map(changes, found => ({
                        branch: found.branch ?? found.workspace,
                        base: found.base,
                        ...Option.match(status, { onNone: () => ({ added: 0, removed: 0 }), onSome: lineCounts }),
                      })),
                    ),
                    project: '',
                    pending: false,
                    ageMinutes: null,
                  },
                }),
              ),
            )
    }),
  )
}

/** `asked`: how many answers in a row said not known yet; the card stops asking at `askedAtMost`. */
const Model = Schema.Struct({ threadId: Schema.String, project: Schema.String, facts: DetailsFacts, asked: Schema.Int })

/** How often a New page's card asks again while its project's figures are not known yet, and while its tab is shown. */
const pendingRetry = '2 seconds'

/** After this many not-known-yet answers (30 s) git or jj counts as not answering: the card says so and stops asking. */
export const askedAtMost = 15

/** Whether the card still waits on a project's figures and asks again. */
const stillAsking = (model: typeof Model.Type) => model.threadId === '' && model.facts.pending && model.asked < askedAtMost

/** The age a project's figures carry, in the card's words. */
export const ageOf = (minutes: number): string =>
  minutes < 1 ? 'just now' : minutes < 60 ? `${String(minutes)} min ago` : `${String(Math.floor(minutes / 60))} h ago`

/** A row is a button when it opens something and a plain line when it only reads: either way no face of its own. */
const rowReset = { border: 0, backgroundColor: 'transparent', font: 'inherit' } as const

const styles = {
  // t3code's card: 8 px in, 32 px rows of 13 px medium text, the glyph 11 px into its row and 10 px before the words.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    paddingBlock: 1,
    paddingInline: 1,
    color: 'fg',
    fontWeight: 'medium',
    $raw: { fontSize: '13px', lineHeight: '19.5px' },
  }),
  row: css.class(rowReset, {
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    height: '32px',
    $raw: { gap: '10px', paddingInline: '11px' },
    borderRadius: 'md',
    color: 'fg',
    textAlign: 'left',
    '&:is(button)': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    '&:disabled': { color: 'fg-muted', cursor: 'default', _hover: { backgroundColor: 'transparent' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  muted: css.class({ color: 'fg-muted' }),
  icon: css.class({ flex: 'none', width: '16px', height: '16px', color: 'fg-muted' }),
  chevron: css.class({ flex: 'none', width: '14px', height: '14px', marginLeft: 'auto', color: 'fg-muted' }),
  label: css.class({ flex: '1', minWidth: 0 }),
  divider: css.class({ height: '1px', marginInline: -1, $raw: { marginTop: '10px', marginBottom: '9px' }, backgroundColor: 'border' }),
  // t3code's totals: `font-mono tabular-nums`, 8 px apart (`gap-2`), a zero in the muted colour.
  figure: css.class({ fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  added: css.class({ marginLeft: 'auto' }),
  removed: css.class({ $raw: { marginLeft: '-2px' } }),
  addedInk: css.class({ color: 'success-ink' }),
  removedInk: css.class({ color: 'danger-ink' }),
}

/** What the checkout row says: a thread's own workspace, or the project's folder as it is. */
const checkoutOf = (name: string) => (name.endsWith('own workspace') ? 'Own workspace' : 'Local checkout')

const Def = Html.component({ name: 'Notret3ThreadDetails', model: Model, message: DetailsMessage, events: IslandEvents })

export const ThreadDetailsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', project: '', facts: noFacts, asked: 0 }).run(StartDetails.make()),
  subscriptions: ({ model }) => [
    model.threadId !== '' &&
      Subscription.make('notret3-details-changes', changeSignals({ watch: ['threads.watch'], reloads: true }).pipe(Stream.map(() => DetailsMessage.Changed()))),
    // Ends when the figures are known, when git or jj failed (the read answers nothing: no row), after `askedAtMost`, and
    // with the card; a hidden tab asks nothing until it is shown again.
    stillAsking(model) && Subscription.make('notret3-details-pending', PageVisibility.rereads(pendingRetry).pipe(Stream.map(() => DetailsMessage.Changed()))),
  ],
  update: {
    Started: ($, { threadId, project }) => $.evolve({ threadId, project }).run(LoadDetails.make({ threadId, project })),
    Loaded: ($, { facts }) => $.evolve({ facts, asked: facts.pending ? $.model.asked + 1 : 0 }),
    Changed: $ => $.run(LoadDetails.make({ threadId: $.model.threadId, project: $.model.project })),
    OpenedEditor: $ => {
      const { threadId, facts } = $.model
      if (threadId !== '') return $.emit(IslandEvents.RunCommand({ command: 'hostopen.open', input: {} }))
      return facts.project === '' ? $ : $.emit(IslandEvents.RunCommand({ command: 'hostopen.project', input: { project: facts.project } }))
    },
    RanScript: $ => {
      const { threadId, facts } = $.model
      if (facts.script === null) return $
      if (threadId !== '') return $.emit(IslandEvents.RunCommand({ command: 'projectscripts.run', input: { id: facts.script.id } }))
      return facts.project === ''
        ? $
        : $.emit(IslandEvents.RunCommand({ command: 'projectscripts.project', input: { id: facts.script.id, project: facts.project } }))
    },
    // A project has no thread's review to open: its changes row is a figure there, not a button.
    OpenedChanges: $ => ($.model.threadId === '' ? $ : $.emit(IslandEvents.OpenPanel({ kind: 'review', params: { thread: $.model.threadId } }))),
  },
  view: (h, model) => {
    const icon = (name: keyof typeof iconMasks) => h.span.class(classes(iconMasks[name], styles.icon)).attr('aria-hidden', 'true')
    const chevron = () => h.span.class(classes(iconMasks.chevronDown, styles.chevron)).attr('aria-hidden', 'true')
    const { where, script, changes, pending, ageMinutes } = model.facts
    const onProject = model.threadId === ''
    // The New page draws the card only once its project answered something: an empty box there would read as broken.
    if (onProject && where === null && script === null && changes === null && !pending) return h.div.attr('data-part', 'notret3-details').attr('hidden', '')
    const changesRow = (figures: NonNullable<DetailsFacts['changes']>) => {
      const parts = [
        icon('diff'),
        h.span.children('Changes'),
        h.span.class(styles.muted).children(`vs ${figures.base}`),
        h.span.class(classes(styles.figure, styles.added, figures.added === 0 ? styles.muted : styles.addedInk)).children(`+${String(figures.added)}`),
        h.span.class(classes(styles.figure, styles.removed, figures.removed === 0 ? styles.muted : styles.removedInk)).children(`-${String(figures.removed)}`),
      ]
      if (!onProject)
        return h.button
          .attr('type', 'button')
          .class(styles.row)
          .attr('data-details-row', 'changes')
          .on('click', DetailsMessage.OpenedChanges())
          .children(...parts)
      return h.div
        .class(styles.row)
        .attr('data-details-row', 'changes')
        .attr('data-tip', ageMinutes === null ? undefined : `Read ${ageOf(ageMinutes)}`)
        .children(...parts)
    }
    return h.div
      .class(styles.card)
      .attr('data-part', 'notret3-details')
      .children(
        h.div
          .class(styles.row)
          .attr('data-details-row', 'host')
          .children(icon('server'), h.span.class(classes(styles.label, truncate)).children(where?.machine ?? 'This machine')),
        ...(where === null
          ? []
          : [
              h.div
                .class(styles.row)
                .attr('data-details-row', 'checkout')
                .attr('data-tip', where.folder)
                .children(icon('folder'), h.span.class(classes(styles.label, truncate)).children(checkoutOf(where.name))),
              h.button
                .attr('type', 'button')
                .class(styles.row)
                .attr('data-details-row', 'editor')
                .attr('disabled', where.editor === null ? '' : undefined)
                .on('click', DetailsMessage.OpenedEditor())
                .children(icon('externalLink'), h.span.class(classes(styles.label, truncate, styles.muted)).children('Open in editor'), chevron()),
            ]),
        ...(script === null
          ? []
          : [
              h.button
                .attr('type', 'button')
                .class(styles.row)
                .attr('data-details-row', 'script')
                .on('click', DetailsMessage.RanScript())
                .children(icon('play'), h.span.class(classes(styles.label, truncate)).children(script.name), chevron()),
            ]),
        ...(changes === null && pending
          ? [
              h.div.class(styles.divider).attr('aria-hidden', 'true'),
              h.div
                .class(styles.row)
                .attr('data-details-row', 'changes')
                .children(
                  icon('diff'),
                  h.span.children('Changes'),
                  h.span
                    .class(classes(styles.label, truncate, styles.muted))
                    .children(model.asked < askedAtMost ? 'not known yet' : 'not known: git or jj did not answer'),
                ),
            ]
          : []),
        ...(changes === null
          ? []
          : [
              h.div.class(styles.divider).attr('aria-hidden', 'true'),
              h.div
                .class(styles.row)
                .attr('data-details-row', 'branch')
                .children(
                  h.span.class(classes(iconMasks.branch, styles.icon)).attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.label, truncate)).children(changes.branch),
                  chevron(),
                ),
              changesRow(changes),
            ]),
      )
  },
})

// The thread reader belongs to one drawn card (`local`: per instance, with that card's `IslandParams`): shared, the first
// card's thread (none, on a new thread's page) would stay every later card's.
export const ThreadDetails = ThreadDetailsNoDeps.pipe(Component.provide([StartDetails.layer, LoadDetails.layer], { local: true }))

export default { component: ThreadDetails, events: IslandEvents } satisfies IslandModule
