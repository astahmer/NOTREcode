import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Option, Schema, Stream } from 'effect'

/**
 * t3code's thread details card (`apps/web/src/components/chat/ThreadDetails*` at `4ecc20bc`, MIT; reimplemented, no code
 * copied): where the thread runs, its checkout, Open in editor, the project's first run action, then its branch and its
 * changes against the base with lines added and removed. Each figure is an existing read (`machine.where`,
 * `projectScripts.list`, `workspaces.changes`, `workspaces.status`); a read a server lacks leaves its row out. Every press
 * is a page command or a panel open, so the card holds no logic of its own.
 */

const Where = Schema.Struct({ machine: Schema.NullOr(Schema.String), folder: Schema.String, name: Schema.String, editor: Schema.NullOr(Schema.String) })
const Scripts = Schema.Struct({ scripts: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) })
const Changes = Schema.Struct({ workspace: Schema.String, base: Schema.String, branch: Schema.NullOr(Schema.String) })
const Status = Schema.Struct({
  revisions: Schema.Array(Schema.Struct({ stats: Schema.optionalKey(Schema.Struct({ additions: Schema.Int, deletions: Schema.Int })) })),
})

export const DetailsFacts = Schema.Struct({
  where: Schema.NullOr(Where),
  script: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
  changes: Schema.NullOr(Schema.Struct({ branch: Schema.String, base: Schema.String, added: Schema.Int, removed: Schema.Int })),
})
export type DetailsFacts = typeof DetailsFacts.Type

export const DetailsMessage = UiSchema.TaggedEnum({
  Started: { threadId: Schema.String },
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
      const threadId = (yield* IslandParams)['threadId'] ?? ''

      return () => Effect.succeed(DetailsMessage.Started({ threadId }))
    }),
  )
}

/** The four reads, side by side; each one a server cannot answer is `null`, and its row stays away. */
export class LoadDetails extends Command.Service<LoadDetails>()('notret3-details/Load', {
  args: { threadId: Schema.String },
  success: DetailsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = <S extends Schema.Top & { readonly DecodingServices: never }>(operation: string, input: ReadInput, schema: S) =>
        client.invokeById(operation, input, { readOnly: true }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.option)

      return ({ threadId }) =>
        Effect.all(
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
              },
            }),
          ),
        )
    }),
  )
}

const Model = Schema.Struct({ threadId: Schema.String, facts: DetailsFacts })

const styles = {
  // t3code's card: 8 px in, 32 px rows of 13 px medium text, the glyph 11 px into its row and 10 px before the words.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    paddingBlock: 1,
    paddingInline: 1,
    color: 'fg',
    fontSize: '13px',
    fontWeight: 'medium',
    lineHeight: '19.5px',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    minWidth: 0,
    height: '32px',
    paddingInline: '11px',
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    '&:is(button)': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    '&:disabled': { color: 'fg-muted', cursor: 'default', _hover: { backgroundColor: 'transparent' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  muted: css.class({ color: 'fg-muted' }),
  icon: css.class({ flex: 'none', width: '16px', height: '16px', color: 'fg-muted' }),
  chevron: css.class({ flex: 'none', width: '14px', height: '14px', marginLeft: 'auto', color: 'fg-muted' }),
  label: css.class({ flex: '1', minWidth: 0 }),
  divider: css.class({ height: '1px', marginTop: '10px', marginBottom: '9px', marginInline: -1, backgroundColor: 'border' }),
  added: css.class({ marginLeft: 'auto', color: 'success-ink', fontVariantNumeric: 'tabular-nums' }),
  removed: css.class({ color: 'danger-ink', fontVariantNumeric: 'tabular-nums' }),
}

/** What the checkout row says: a thread's own workspace, or the project's folder as it is. */
const checkoutOf = (name: string) => (name.endsWith('own workspace') ? 'Own workspace' : 'Local checkout')

const Def = Html.component({ name: 'Notret3ThreadDetails', model: Model, message: DetailsMessage, events: IslandEvents })

export const ThreadDetailsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', facts: { where: null, script: null, changes: null } }).run(StartDetails.make()),
  subscriptions: ({ model }) => [
    model.threadId !== '' &&
      Subscription.make('notret3-details-changes', changeSignals({ watch: ['threads.watch'], reloads: true }).pipe(Stream.map(() => DetailsMessage.Changed()))),
  ],
  update: {
    Started: ($, { threadId }) => (threadId === '' ? $ : $.evolve({ threadId }).run(LoadDetails.make({ threadId }))),
    Loaded: ($, { facts }) => $.evolve({ facts }),
    Changed: $ => ($.model.threadId === '' ? $ : $.run(LoadDetails.make({ threadId: $.model.threadId }))),
    OpenedEditor: $ => $.emit(IslandEvents.RunCommand({ command: 'hostopen.open', input: {} })),
    RanScript: $ => {
      const script = $.model.facts.script
      return script === null ? $ : $.emit(IslandEvents.RunCommand({ command: 'projectscripts.run', input: { id: script.id } }))
    },
    OpenedChanges: $ => $.emit(IslandEvents.OpenPanel({ kind: 'review', params: { thread: $.model.threadId } })),
  },
  view: (h, model) => {
    const icon = (name: keyof typeof iconMasks) => h.span.class(classes(iconMasks[name], styles.icon)).attr('aria-hidden', 'true')
    const chevron = () => h.span.class(classes(iconMasks.chevronDown, styles.chevron)).attr('aria-hidden', 'true')
    const { where, script, changes } = model.facts
    return h.div
      .class(styles.card)
      .attr('data-part', 'notret3-details')
      .children(
        h.div
          .class(styles.row)
          .attr('data-details-row', 'host')
          .children(icon('database'), h.span.class(classes(styles.label, truncate)).children(where?.machine ?? 'This machine')),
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
                .children(icon('link'), h.span.class(classes(styles.label, truncate, styles.muted)).children('Open in editor'), chevron()),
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
              h.button
                .attr('type', 'button')
                .class(styles.row)
                .attr('data-details-row', 'changes')
                .on('click', DetailsMessage.OpenedChanges())
                .children(
                  icon('diff'),
                  h.span.children('Changes'),
                  h.span.class(styles.muted).children(`vs ${changes.base}`),
                  h.span.class(styles.added).children(`+${String(changes.added)}`),
                  h.span.class(styles.removed).children(`-${String(changes.removed)}`),
                ),
            ]),
      )
  },
})

// The thread reader belongs to one drawn card (`local`: per instance, with that card's `IslandParams`): shared, the first
// card's thread (none, on a new thread's page) would stay every later card's.
export const ThreadDetails = ThreadDetailsNoDeps.pipe(Component.provide([StartDetails.layer, LoadDetails.layer], { local: true }))

export default { component: ThreadDetails, events: IslandEvents } satisfies IslandModule
