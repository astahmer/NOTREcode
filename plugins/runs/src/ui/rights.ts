import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Layer, Schema } from 'effect'
import { AllowedChange, approvalsAllowed, approvalsTakeBack, StandingAnswer } from '../rights-contracts.ts'
import { longValue, shortFirst } from './long-value.ts'

/**
 * The Rights and changes panel: what agents may do because a person said yes. After GitHub's Authorized apps and Google's
 * third-party access page: one row per thing allowed (who asked, where, when, what it changed) with the one way back at
 * its end. Changes to agents' rights first, then the "Allow for this thread" answers that still hold.
 */

const What = Schema.Literals(['change', 'answer'])
type What = typeof What.Type

export const RightsMessage = UiSchema.TaggedEnum({
  Loaded: { changes: Schema.Array(AllowedChange), standing: Schema.Array(StandingAnswer) },
  Failed: { message: Schema.String },
  ClickedRefresh: {},
  ClickedOpen: { thread: Schema.String },
  ClickedTakeBack: { id: Schema.String, what: What, title: Schema.String },
  CancelledTakeBack: {},
  ConfirmedTakeBack: { id: Schema.String },
  TakenBack: { what: What, title: Schema.String },
})

/** `approvals.allowed`: everything a person allowed agents. */
export class LoadRights extends Command.Service<LoadRights>()('runs-island/LoadRights', { args: {}, success: RightsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(approvalsAllowed, {}).pipe(
          Effect.match({
            onSuccess: answer => RightsMessage.Loaded(answer),
            onFailure: error => RightsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Take back asks first: it changes what agents may do from their next call on. */
export class AskTakeBack extends Command.Service<AskTakeBack>()('runs-island/AskTakeBack', {
  args: { id: Schema.String, what: What, title: Schema.String },
  success: RightsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, what, title }: { readonly id: string; readonly what: What; readonly title: string }) =>
        askPerson<typeof RightsMessage.Type>(dialogs, {
          plugin: 'runs',
          title: what === 'change' ? 'Take this change back?' : 'Ask again next time?',
          body: what === 'change' ? `“${title}”: what held before applies again.` : `${title} asks you again the next time this thread calls it.`,
          confirmLabel: 'Take back',
          tone: 'danger',
          yes: RightsMessage.ConfirmedTakeBack({ id }),
          no: RightsMessage.CancelledTakeBack(),
          busy: message => RightsMessage.Failed({ message }),
        })
    }),
  )
}

/** `approvals.takeBack`, after a person's yes. */
export class TakeBack extends Command.Service<TakeBack>()('runs-island/TakeBack', { args: { id: Schema.String }, success: RightsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(approvalsTakeBack, { id }).pipe(
          Effect.match({
            onSuccess: ({ takenBack, title }) => RightsMessage.TakenBack({ what: takenBack, title }),
            onFailure: error => RightsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  rows: css.class({
    display: 'grid',
    gridTemplateColumns: 'fit-content(11rem) minmax(0, 1fr)',
    columnGap: 2,
    rowGap: 0.25,
    margin: 0,
    fontSize: 'sm',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  label: css.class({ color: 'fg-muted', phone: { fontSize: 'xs' } }),
  more: css.class({ color: 'fg-muted', cursor: 'pointer', fontSize: 'xs', phone: { paddingBlock: 1.75 } }),
  moreRows: css.class({ marginTop: 0.5 }),
  // The way back sits on the title's line, at the row's end, wherever the title wraps.
  head: css.class({ alignItems: 'flex-start', flexWrap: 'nowrap' }),
  // One short action: it stays beside the title on a phone instead of taking a row of its own.
  page: css.class({ phone: { '& [data-panel-header]': { flexWrap: 'nowrap' } } }),
  name: css.class({ color: 'fg', fontWeight: 'medium' }),
  value: css.class({ margin: 0, minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  before: css.class({ color: 'fg-muted' }),
  back: css.class({ opacity: 0.6 }),
  thread: css.class({
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    textDecorationLine: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    // A 44 px target around a link in a sentence, without pushing its line apart.
    phone: {
      position: 'relative',
      '&::after': { content: '""', position: 'absolute', insetInline: 0, insetBlock: '-14px' },
    },
  }),
}

const RightsModel = Schema.Struct({
  changes: Schema.Array(AllowedChange),
  standing: Schema.Array(StandingAnswer),
  /** `false` until an answer arrived: a panel still asking knows nothing yet, which is not "nothing allowed". */
  answered: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})
type RightsModel = typeof RightsModel.Type

const RightsDef = Html.component({ name: 'Rights', model: RightsModel, message: RightsMessage, events: IslandEvents })

/** A caller's id says its kind first (`agent:default`): an agent's name alone ("default") does not read as one. */
const askerOf = (caller: string) => ({ said: caller.startsWith('agent:') ? 'Asked by agent ' : 'Asked by ', name: caller.slice(caller.indexOf(':') + 1) })

/** Who asked, in which thread (one press away) and how long ago. */
const factsView = RightsDef.fragment(
  (h, facts: { readonly id: string; readonly said: string; readonly name: string; readonly at: number; readonly thread: AllowedChange['thread'] }) => {
    const age = compactAge(facts.at, WallClock.currentTimeMillis())
    return h.p
      .attr('data-rights-facts', facts.id)
      .class(panelClasses.note)
      .children(
        facts.said,
        h.span.class(styles.name).children(facts.name),
        ...(facts.thread === null
          ? []
          : [
              ' in ',
              Button(h, { props: { type: 'button' }, onPress: RightsMessage.ClickedOpen({ thread: facts.thread.id }) })
                .attr('data-rights-thread', facts.thread.id)
                .class(styles.thread)
                .children(facts.thread.title ?? `thread ${facts.thread.id.slice(0, 8)}`),
            ]),
        ` · ${age === 'now' ? 'just now' : `${age} ago`}`,
      )
  },
)

const takeBackView = RightsDef.fragment((h, model: RightsModel, row: { readonly id: string; readonly what: What; readonly title: string }) =>
  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: RightsMessage.ClickedTakeBack(row) })
    .attr('data-rights-take-back', row.id)
    .attr('aria-label', `Take back: ${row.title}`)
    .class(classes(buttonClasses.danger, phoneTargets))
    .children('Take back'),
)

const rowsView = RightsDef.fragment((h, rows: AllowedChange['rows']) =>
  h.dl
    .class(styles.rows)
    .children(
      ...rows.flatMap(row => [
        h.dt.class(styles.label).children(row.label),
        h.dd
          .class(styles.value)
          .children(h.span.class(styles.before).children(longValue(h, { text: row.now, max: 120 }), ' → '), longValue(h, { text: row.after, max: 120 })),
      ]),
    ),
)

/** The first rows say what the change was; one more row is shown rather than hidden behind a line as tall. */
const partsOf = (all: AllowedChange['rows']) => {
  const rows = shortFirst({ rows: all, max: 120 })
  return rows.length <= 3 ? { shown: rows, rest: [] } : { shown: rows.slice(0, 2), rest: rows.slice(2) }
}

const changeView = RightsDef.fragment((h, model: RightsModel, change: AllowedChange) =>
  h.li
    .key(change.id)
    .attr('data-rights-change', change.id)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .children(
      h.div
        .class(classes(panelClasses.rowHead, styles.head))
        .children(
          h.div
            .class(classes(panelClasses.rowMain, change.takenBackAt === null ? '' : styles.back))
            .children(
              h.p.class(panelClasses.rowTitle).children(change.title),
              factsView(h, { id: change.id, ...askerOf(change.askedBy), at: change.at, thread: change.thread }),
            ),
          change.canTakeBack
            ? takeBackView(h, model, { id: change.id, what: 'change', title: change.title })
            : change.takenBackAt !== null && h.span.attr('data-rights-taken-back', change.id).class(panelClasses.chip).children('Taken back'),
        ),
      h.div.class(change.takenBackAt === null ? '' : styles.back).children(
        rowsView(h, partsOf(change.rows).shown),
        ...(partsOf(change.rows).rest.length === 0
          ? []
          : [
              h.details.attr('data-rights-more', change.id).children(
                h.summary.class(styles.more).children(
                  `${partsOf(change.rows).rest.length} more: ${partsOf(change.rows)
                    .rest.map(row => row.label)
                    .join(', ')}`,
                ),
                h.div.class(styles.moreRows).children(rowsView(h, partsOf(change.rows).rest)),
              ),
            ]),
      ),
      change.canTakeBack || change.takenBackAt !== null
        ? []
        : h.p.attr('data-rights-kept', change.id).class(panelClasses.note).children('What it replaced was not kept: change it by hand.'),
    ),
)

const answerView = RightsDef.fragment((h, model: RightsModel, answer: StandingAnswer) =>
  h.li
    .key(answer.id)
    .attr('data-rights-answer', answer.id)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .children(
      h.div.class(classes(panelClasses.rowHead, styles.head)).children(
        h.div.class(panelClasses.rowMain).children(
          h.p.class(panelClasses.rowTitle).children(answer.call),
          factsView(h, {
            id: answer.id,
            said: answer.agent === null ? 'Allowed' : 'Allowed for ',
            name: answer.agent ?? '',
            at: answer.at,
            thread: answer.thread,
          }),
        ),
        takeBackView(h, model, { id: answer.id, what: 'answer', title: answer.call }),
      ),
    ),
)

export const RightsNoDeps = RightsDef.make({
  init: $ => $.set({ changes: [], standing: [], answered: false, notice: '', error: '', busy: true }).run(LoadRights.make()),
  update: {
    Loaded: ($, { changes, standing }) => $.evolve({ changes, standing, answered: true, busy: false, error: '' }),
    // A refresh that fails keeps the last good read.
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ClickedRefresh: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LoadRights.make()),
    ClickedOpen: ($, { thread }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread } })),
    ClickedTakeBack: ($, row) => $.evolve({ notice: '', error: '' }).run(AskTakeBack.make({ id: row.id, what: row.what, title: row.title })),
    CancelledTakeBack: $ => $.evolve({}),
    ConfirmedTakeBack: ($, { id }) => $.evolve({ busy: true }).run(TakeBack.make({ id })),
    TakenBack: ($, { what, title }) =>
      $.evolve({ notice: what === 'change' ? `Taken back: “${title}”.` : `Taken back: ${title} asks you again next time.` }).run(LoadRights.make()),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'rights-panel')
      .attr('data-rights-panel', '')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(classes(panelClasses.pageLane, styles.page))
      .children(
        PanelParts.header(h, {
          title: 'Rights and changes',
          subtitle: 'What agents may do because you said yes. Only you can take it back.',
          actions: [
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: RightsMessage.ClickedRefresh() })
              .attr('data-rights-refresh', '')
              .class(classes(buttonClasses.secondarySm, phoneTargets))
              .children('Refresh'),
          ],
        }),
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'rights-error' }),
        model.notice === '' ? [] : h.p.attr('data-rights-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.answered && model.changes.length === 0 && model.standing.length === 0
          ? h.div.attr('data-rights-empty', '').children(
              PanelParts.empty(h, {
                icon: panelIcons.check,
                title: 'Nothing allowed yet',
                text: 'When an agent asks to change what it may do and you say yes, it is listed here.',
              }),
            )
          : [],
        model.changes.length === 0
          ? []
          : h.section
              .key('changes')
              .class(styles.section)
              .children(
                h.h2.class(panelClasses.sectionTitle).children('Changes you allowed'),
                h.ul.class(panelClasses.list).children(...model.changes.map(change => changeView(h, model, change))),
              ),
        model.standing.length === 0
          ? []
          : h.section
              .key('standing')
              .class(styles.section)
              .children(
                h.h2.class(panelClasses.sectionTitle).children('Runs without asking in one thread'),
                h.ul.class(panelClasses.list).children(...model.standing.map(answer => answerView(h, model, answer))),
              ),
      ),
})

export const Rights = RightsNoDeps.pipe(Component.provide([LoadRights.layer, TakeBack.layer, AskTakeBack.layer.pipe(Layer.provide(PageDialog.layer))]))

export default { component: Rights, events: IslandEvents } satisfies IslandModule
