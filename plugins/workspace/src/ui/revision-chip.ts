import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { PreviewCard } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { codeSpan } from '@notrecode/web-plugin/markdown-blocks'
import { Effect, Schema } from 'effect'
import { VcsKind, VcsRevision, vcsLog, vcsShow } from '../vcs-contracts.ts'
import { RevisionRow } from './revision-rows.ts'

/**
 * DSH's revision reference (owner round 5, r5-img1): a message that names `jj:<change id>` shows the revision's first
 * description line as a chip. Resting on it opens "Revision graph": its commit and change ids and the revisions around
 * it, drawn with the History panel's own rows, the named one highlighted. A click opens the Version control panel on it.
 * A slot item of `markdown.inline:jj`: the timeline hands it the token's value and the thread (`IslandParams`), and
 * every read is `vcs.show` / `vcs.log` against that thread's workspace. A ref no revision answers stays its raw text.
 */

const Found = Schema.Struct({ root: Schema.String, vcs: VcsKind, changeId: Schema.String, commitId: Schema.String, title: Schema.String })
type Found = typeof Found.Type

export const Message = UiSchema.TaggedEnum({
  /** The token's value, thread and scheme as the timeline handed them: `jj`, `commit`, or `code` for plain inline code. */
  Params: { ref: Schema.String, thread: Schema.String, scheme: Schema.String },
  Resolved: { found: Found },
  Missing: {},
  RequestedOpen: {},
  RequestedClose: {},
  GraphLoaded: { rows: Schema.Array(VcsRevision) },
  GraphFailed: { message: Schema.String },
  Clicked: {},
})

/** What the slot hands this chip: `value`, the text after `jj:`, and the thread whose workspace answers it. */
export class ReadParams extends Command.Service<ReadParams>()('revision-chip/ReadParams', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(
      IslandParams,
      params => () => Effect.succeed(Message.Params({ ref: params['value'] ?? '', thread: params['threadId'] ?? '', scheme: params['scheme'] ?? 'jj' })),
    ),
  )
}

/**
 * Refs the thread's repository answered "no such revision" for, across every chip on the page: a message that repeats a
 * thread id prefix as inline code would otherwise ask `vcs.show` again on each draw. The oldest leave first.
 */
const misses = new Set<string>()
const missKey = (ref: string, thread: string) => `${thread}\u0000${ref}`
const rememberMiss = (key: string) => {
  misses.add(key)
  if (misses.size > 500) misses.delete(misses.values().next().value ?? key)
}

/** The thread workspace's revision for `ref` (`vcs.show`); any refusal reads as "not found", which is what the chip says. */
export class Resolve extends Command.Service<Resolve>()('revision-chip/Resolve', {
  args: { ref: Schema.String, thread: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ref, thread }) =>
        ref === '' || misses.has(missKey(ref, thread))
          ? Effect.succeed(Message.Missing())
          : client.invoke(vcsShow, thread === '' ? { revision: ref } : { thread, revision: ref }).pipe(
              Effect.map(shown =>
                Message.Resolved({
                  found: {
                    root: shown.root,
                    vcs: shown.vcs,
                    changeId: shown.changeId,
                    commitId: shown.commitId,
                    title: shown.description.split('\n')[0] ?? '',
                  },
                }),
              ),
              Effect.tapError(error => (error._tag === 'VcsRevisionNotFound' ? Effect.sync(() => rememberMiss(missKey(ref, thread))) : Effect.void)),
              Effect.orElseSucceed(() => Message.Missing()),
            )
    }),
  )
}

/** A few revisions around the named one (`vcs.log`), laid out by the same graph the History panel draws. */
export class LoadGraph extends Command.Service<LoadGraph>()('revision-chip/LoadGraph', {
  args: { root: Schema.String, vcs: VcsKind, changeId: Schema.String, commitId: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, vcs, changeId, commitId }) =>
        client.invoke(vcsLog, { root, revset: vcs === 'jj' ? `(ancestors(${changeId}, 5) | descendants(${changeId}, 3)) ~ root()` : commitId, limit: 16 }).pipe(
          Effect.map(log => Message.GraphLoaded({ rows: log.revisions })),
          Effect.catch(error => Effect.succeed(Message.GraphFailed({ message: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    maxWidth: 'min(42ch, 100%)',
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    color: 'accent-ink',
    fontFamily: 'mono',
    fontSize: 'code',
    verticalAlign: 'bottom',
    textDecoration: 'none',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline', textUnderlineOffset: '2px' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    '&[data-revision-chip="missing"], &[data-revision-chip="loading"]': { color: 'fg-muted', cursor: 'default' },
    '&[data-revision-chip="missing"]': { cursor: 'pointer' },
  }),
  icon: css.class({ flex: 'none', width: '12px', height: '12px' }),
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    width: 'min(560px, 92vw)',
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    fontSize: 'sm',
  }),
  title: css.class({ margin: 0, fontWeight: 'medium' }),
  ids: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1.5, margin: 0, marginBottom: 0.5, color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  rows: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'stretch',
    gap: 1,
    minHeight: '24px',
    paddingInline: 0.75,
    borderRadius: 'sm',
    fontSize: 'xs',
    '&[aria-current="true"]': { backgroundColor: 'bg-active' },
  }),
  rowBody: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: '1 1 auto', minWidth: 0 }),
  shortId: css.class({
    flex: 'none',
    color: 'fg-muted',
    '[aria-current="true"] &': { color: 'fg', fontWeight: 'semibold' },
  }),
  note: css.class({ margin: 0, color: 'fg-muted' }),
}

const Model = Schema.Struct({
  ref: Schema.String,
  thread: Schema.String,
  /** How it was written: `code` stays that code until a revision answers it; `jj` and `commit` keep their prefix until then. */
  scheme: Schema.String,
  found: Schema.NullOr(Found),
  /** `vcs.show` answered no revision for `ref`. */
  missing: Schema.Boolean,
  open: Schema.Boolean,
  /** The graph around the revision, read with the card's first open; null until then. */
  rows: Schema.NullOr(Schema.Array(VcsRevision)),
  graphProblem: Schema.String,
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'RevisionChip', model: Model, message: Message, events: IslandEvents })

/** A commit node between two stubs: the revision mark DSH's chip leads with. */
const icon = <M>() => {
  const svg = new Html.Element<M, never, Html.EventsOf<'svg'>, SVGSVGElement, 'svg'>('svg')
  const path = new Html.Element<M, never, Html.EventsOf<'path'>, SVGPathElement, 'path'>('path')
  const circle = new Html.Element<M, never, Html.EventsOf<'circle'>, SVGCircleElement, 'circle'>('circle')
  return svg
    .attr('viewBox', '0 0 16 16')
    .attr('fill', 'none')
    .attr('stroke', 'currentColor')
    .attr('stroke-width', '1.5')
    .attr('aria-hidden', 'true')
    .class(styles.icon)
    .children(circle.attr('cx', '8').attr('cy', '8').attr('r', '3'), path.attr('d', 'M1 8h4 M11 8h4').attr('stroke-linecap', 'round'))
}

/** The graph's rows, the named revision marked `aria-current`. */
const graphRows = <M>(h: Html.H<M>, found: Found, rows: ReadonlyArray<VcsRevision>) =>
  h.ul
    .class(styles.rows)
    .attr('data-revision-graph', String(rows.length))
    .children(
      ...rows.map(revision =>
        h.li
          .key(revision.commitId)
          .class(styles.row)
          .attr('data-vcs-revision', revision.changeId)
          .attr('aria-current', revision.commitId === found.commitId ? 'true' : undefined)
          .children(
            RevisionRow.graph(h, revision),
            h.span
              .class(styles.rowBody)
              .children(
                h.span.class(classes(styles.shortId, idText)).attr('data-short-id', '').children(revision.shortId),
                RevisionRow.badges(h, revision),
                RevisionRow.summary(h, revision),
              ),
          ),
      ),
    )

const cardBody = <M>(h: Html.H<M>, model: Model) => {
  const found = model.found
  if (found === null)
    return [
      h.p.class(styles.title).children(`Revision graph · ${model.ref}`),
      h.p.class(styles.note).attr('data-revision-missing', '').children(`No revision ${model.ref} in this thread's repository.`),
    ]
  const graph = () => {
    if (model.graphProblem !== '') return h.p.class(styles.note).attr('role', 'alert').children(model.graphProblem)
    return model.rows === null ? h.p.class(styles.note).attr('aria-busy', 'true').children('Reading the graph…') : graphRows(h, found, model.rows)
  }
  return [
    h.p.class(styles.title).children(`Revision graph · ${found.commitId.slice(0, 9)}`),
    h.p
      .class(styles.ids)
      .children(
        h.span.class(idText).children(`Commit ID: ${found.commitId.slice(0, 8)}`),
        h.span.class(idText).children(`Change ID: ${found.changeId.slice(0, 12)}`),
      ),
    graph(),
  ]
}

export const RevisionChipNoDeps = Def.make({
  init: $ => $.set({ ref: '', thread: '', scheme: 'jj', found: null, missing: false, open: false, rows: null, graphProblem: '' }).run(ReadParams.make()),
  update: {
    Params: ($, { ref, thread, scheme }) => $.evolve({ ref, thread, scheme }).run(Resolve.make({ ref, thread })),
    Resolved: ($, { found }) => $.evolve({ found, missing: false }),
    Missing: $ => $.evolve({ missing: true }),
    RequestedOpen: $ => {
      const found = $.model.found
      const opened = $.evolve({ open: true })
      if (found === null || $.model.rows !== null) return opened
      return opened.run(LoadGraph.make({ root: found.root, vcs: found.vcs, changeId: found.changeId, commitId: found.commitId }))
    },
    RequestedClose: $ => $.evolve({ open: false }),
    GraphLoaded: ($, { rows }) => $.evolve({ rows, graphProblem: '' }),
    GraphFailed: ($, { message }) => $.evolve({ graphProblem: message }),
    // The Version control panel on this revision, beside the thread: the shell opens it.
    Clicked: $ =>
      $.evolve({ open: false }).emit(
        IslandEvents.OpenPanel({ kind: 'vcs-history', params: { threadId: $.model.thread, revision: $.model.found?.changeId ?? $.model.ref } }),
      ),
  },
  view: (h, model) => {
    const found = model.found
    if (found === null && model.scheme === 'code')
      return h.code
        .class(codeSpan)
        .attr('data-revision-chip', model.missing ? 'missing' : 'loading')
        .children(model.ref)
    if (found === null && !model.missing) return h.span.class(styles.chip).attr('data-revision-chip', 'loading').children(`${model.scheme}:${model.ref}`)
    const label = found === null ? `${model.scheme}:${model.ref}` : found.title === '' ? found.changeId.slice(0, 12) : found.title
    return PreviewCard(h, {
      key: 'revision-card',
      props: { open: model.open, side: 'top', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: { RequestedOpen: () => Message.RequestedOpen(), RequestedClose: () => Message.RequestedClose(), Settled: () => undefined },
      view: card =>
        h.span.children(
          card
            .trigger({ element: h.a })
            .attr('role', 'link')
            .attr('tabindex', '0')
            .attr('data-revision-chip', found === null ? 'missing' : found.changeId)
            .attr('aria-label', found === null ? `Revision ${model.ref}, not found` : `Revision ${found.changeId.slice(0, 12)}: ${label}`)
            .class(styles.chip)
            .on('click', Message.Clicked())
            .on('keydown', ({ key }) => (key === 'Enter' ? Message.Clicked() : undefined))
            .children(icon<typeof Message.Type>(), h.span.class(truncate).children(label)),
          card.portal(h.div)?.children(
            card.positioner(h.div.class(styles.positioner)).children(
              card
                .popup(h.div.class(styles.popup))
                .attr('data-revision-card', model.ref)
                .children(...cardBody(h, model)),
            ),
          ),
        ),
    })
  },
})

/** The chip on Effect UI: its reads take this instance's token and thread (`local`), never a sibling chip's. */
export const RevisionChip = RevisionChipNoDeps.pipe(Component.provide([ReadParams.layer, Resolve.layer, LoadGraph.layer], { local: true }))

export default { component: RevisionChip, events: IslandEvents } satisfies IslandModule
