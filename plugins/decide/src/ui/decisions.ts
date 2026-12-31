import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { ModelInfo, ModelRecommendation, modelsList, modelsRecommend } from '@notrecode/models/contracts'
import { DecisionCaller, decisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Option, Schema, Stream } from 'effect'

/**
 * The Decisions panel: the judge `decide.ask` answers with, and every place that asks it. The judge model is a picker
 * over the models this installation can call (`models.recommend`'s choices that `models.list` calls available), with
 * the cheapest as Default; the callers are `decide.callers`, searchable as Raycast filters its list, each with the
 * operation that asks, the question, whether it is on and a jump to the setting that switches it. The plugin's own form
 * (`decide.gates`, Jev) is Settings › Decide.
 */

const judgeModelKey = 'decide.model'

/** What the section reads of `config.get`: the judge model and whether Jev answers first. */
const DecideSettings = Schema.Struct({
  settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })),
})

const JevSwitch = Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) })

/** The page's shareable state: its search over the callers (`p.decide.q`). */
export const decisionsUrl = PanelUrl.make({ plugin: 'decide', fields: { q: Schema.String }, defaults: { q: '' } })

export const DecisionsMessage = UiSchema.TaggedEnum({
  /** The page's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String },
  Loaded: {
    callers: Schema.Array(DecisionCaller),
    models: Schema.Array(Schema.String),
    recommended: Schema.NullOr(Schema.String),
    judge: Schema.NullOr(Schema.String),
    jev: Schema.Boolean,
  },
  Failed: { message: Schema.String },
  Searched: { value: Schema.String },
  /** The picker's choice; `''` is Default, which takes `decide.model` back out. */
  PickedModel: { value: Schema.String },
  Saved: {},
  /** A caller's Setting: Settings searches for that key, so the one setting it names is on show. */
  OpenedSetting: { key: Schema.String },
})
export type DecisionsMessage = typeof DecisionsMessage.Type

/** The available model ids, `models.recommend`'s order first (cheapest first), with no offline or scripted fallback. */
const callable = (list: ReadonlyArray<ModelInfo>, recommendation: ModelRecommendation | undefined): ReadonlyArray<string> => {
  const available = new Set(list.filter(model => model.available).map(model => model.id))
  const ordered = (recommendation?.choices ?? []).filter(id => available.has(id))
  return [...ordered, ...[...available].filter(id => !ordered.includes(id))]
}

/** `decide.callers`, the models a judge can use and the judge's own settings, read together. */
export class LoadDecisions extends Command.Service<LoadDecisions>()('decisions/Load', { args: {}, success: DecisionsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const callers = yield* client.invoke(decisionCallers, {})
          // Models and settings may be off or out of reach: the callers still draw, the picker offers Default only.
          const list = yield* client.invoke(modelsList, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<ModelInfo> => []))
          const recommendation = yield* client.invoke(modelsRecommend, {}).pipe(Effect.option)
          const read = yield* client.invokeById('config.get', { plugin: 'decide' }, { readOnly: true }).pipe(Effect.option)

          const settings = Option.getOrElse(
            Option.flatMap(read, value => Schema.decodeUnknownOption(DecideSettings)(value)),
            () => ({ settings: [] }),
          ).settings
          const valueOf = (key: string) => settings.find(setting => setting.key === key)?.value ?? null
          const judge = valueOf(judgeModelKey)
          const jev = Schema.decodeUnknownOption(JevSwitch)(valueOf('decide.jev'))
          return DecisionsMessage.Loaded({
            callers: [...callers],
            models: [...callable(list, Option.getOrUndefined(recommendation))],
            recommended: Option.getOrNull(Option.map(recommendation, value => (value.fallback ? null : value.recommended))),
            judge: typeof judge === 'string' ? judge : null,
            jev: Option.match(jev, { onNone: () => false, onSome: value => value.enabled === true }),
          })
        }).pipe(Effect.catch(error => Effect.succeed(DecisionsMessage.Failed({ message: `The judge's callers could not be read (${describeError(error)}).` }))))
    }),
  )
}

/** `config.set decide.model`, or `config.unset` for Default: the same write `notre config set decide.model <id>` makes. */
export class SetJudgeModel extends Command.Service<SetJudgeModel>()('decisions/SetJudgeModel', { args: { model: Schema.String }, success: DecisionsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ model }) =>
        (model === '' ? client.invokeById('config.unset', { key: judgeModelKey }) : client.invokeById('config.set', { key: judgeModelKey, value: model })).pipe(
          Effect.as(DecisionsMessage.Saved()),
          Effect.catch(error => Effect.succeed(DecisionsMessage.Failed({ message: `The judge model was not saved (${describeError(error)}).` }))),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 3 }),
  block: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  heading: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  count: css.class({ color: 'fg-muted', fontWeight: 'normal' }),
  // Linear's and VS Code's settings row: the name and its one line on the left, the control on the right; a phone stacks them.
  row: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 2,
    paddingBlock: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  rowText: css.class({ flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  label: css.class({ fontSize: 'sm', fontWeight: 'medium' }),
  control: css.class({ flex: '0 1 280px', minWidth: 0 }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  caller: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    minHeight: '44px',
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  callerText: css.class({ flex: '1 1 0px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  question: css.class({ fontSize: 'sm', overflowWrap: 'anywhere' }),
  meta: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, fontSize: '2xs', color: 'fg-muted' }),
  code: css.class({ fontFamily: 'mono', fontSize: '2xs', overflowWrap: 'anywhere' }),
  // A quiet status word, not a pill: on is the accent's ink, off is muted.
  state: css.class({ flex: 'none', fontSize: '2xs', fontWeight: 'medium', color: 'fg-muted', '&[data-on="true"]': { color: 'accent-ink' } }),
  link: css.class({
    flex: 'none',
    minHeight: '32px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
}

const DecisionsModel = Schema.Struct({
  callers: Schema.Array(DecisionCaller),
  models: Schema.Array(Schema.String),
  recommended: Schema.NullOr(Schema.String),
  judge: Schema.NullOr(Schema.String),
  jev: Schema.Boolean,
  query: Schema.String,
  error: Schema.String,
  loaded: Schema.Boolean,
})
type DecisionsModel = typeof DecisionsModel.Type

/** The callers whose question, plugin, operation or setting holds every word of the search. */
const matching = (callers: ReadonlyArray<DecisionCaller>, query: string) => {
  const words = query
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')
  return callers.filter(caller => {
    const haystack = `${caller.question} ${caller.plugin} ${caller.id} ${caller.operation ?? ''} ${caller.setting ?? ''}`.toLowerCase()
    return words.every(word => haystack.includes(word))
  })
}

/** Who answers: the judge turn with its model, Jev first when it is on. */
const answeredBy = (model: DecisionsModel) => {
  const turn = `a model turn (decide/judge-turn) with ${model.judge ?? model.recommended ?? 'no callable model yet'}`
  return model.jev ? `Jev classifies first; when it abstains, ${turn}.` : `Answered by ${turn}.`
}

const DecisionsDef = Html.component({ name: 'DecisionsSettings', model: DecisionsModel, message: DecisionsMessage, events: IslandEvents })

export const DecisionsNoDeps = DecisionsDef.make({
  init: $ =>
    $.set({ callers: [], models: [], recommended: null, judge: null, jev: false, query: '', error: '', loaded: false }).run(
      decisionsUrl.load(values => DecisionsMessage.ReadUrl(values)),
      LoadDecisions.make(),
    ),
  update: {
    Loaded: ($, loaded) =>
      $.evolve({
        callers: [...loaded.callers],
        models: [...loaded.models],
        recommended: loaded.recommended,
        judge: loaded.judge,
        jev: loaded.jev,
        error: '',
        loaded: true,
      }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    ReadUrl: ($, { q }) => $.evolve({ query: q }),
    Searched: ($, { value }) => $.evolve({ query: value }).run(decisionsUrl.save({ q: value })),
    PickedModel: ($, { value }) => $.evolve({ judge: value === '' ? null : value, error: '' }).run(SetJudgeModel.make({ model: value })),
    Saved: $ => $.run(LoadDecisions.make()),
    OpenedSetting: ($, { key }) => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: key } })),
  },
  subscriptions: () => [Subscription.make('decisionsUrl', decisionsUrl.changes.pipe(Stream.map(values => DecisionsMessage.ReadUrl(values))))],
  view: (h, model) => {
    const shown = matching(model.callers, model.query)
    const active = model.callers.filter(caller => caller.active).length
    const options = [
      { value: '', label: model.recommended === null ? 'Default' : `Default (${model.recommended})` },
      ...[...new Set([...(model.judge === null ? [] : [model.judge]), ...model.models])].map(id => ({ value: id, label: id })),
    ]
    const caller = (entry: DecisionCaller) =>
      h.li
        .key(`${entry.plugin}/${entry.id}`)
        .class(styles.caller)
        .attr('data-decision-caller', `${entry.plugin}/${entry.id}`)
        .children(
          h.div
            .class(styles.callerText)
            .children(
              h.span.class(styles.question).children(entry.question),
              h.span
                .class(styles.meta)
                .children(
                  entry.plugin,
                  entry.operation === undefined
                    ? []
                    : h.code.class(styles.code).attr('data-tip', `notre ops describe ${entry.operation}`).children(entry.operation),
                ),
            ),
          h.span
            .class(styles.state)
            .attr('data-on', String(entry.active))
            .children(entry.active ? 'On' : 'Off'),
          entry.setting === undefined
            ? []
            : h.button
                .attr('type', 'button')
                .class(styles.link)
                .attr('data-decision-setting', entry.setting)
                .attr('aria-label', `Open the ${entry.setting} setting`)
                .on('click', () => DecisionsMessage.OpenedSetting({ key: entry.setting ?? '' }))
                .children('Setting'),
        )
    return h.section
      .attr('data-decisions-settings', 'section')
      .attr('data-panel-page', '')
      .attr('aria-label', 'Decisions')
      .class(classes(panelClasses.pageLane, styles.section))
      .children(
        PanelParts.header(h, { title: 'Decisions' }),
        model.error === '' ? [] : h.p.attr('role', 'alert').class(classes(settingsNote, inlineError)).children(model.error),
        h.div.class(styles.block).children(
          h.div.class(styles.row).children(
            h.div
              .class(styles.rowText)
              .children(
                h.label.class(styles.label).attr('for', 'decisions-judge-model').children('Judge model'),
                h.span.class(settingsNote).attr('data-decisions-answered-by', '').children(answeredBy(model)),
              ),
            h.div.class(styles.control).children(
              SelectField(h, {
                key: 'decisions-judge-model',
                props: { id: 'decisions-judge-model', label: 'Judge model', value: model.judge ?? '', placeholder: 'Default', wide: true, options },
                onEmit: event => DecisionsMessage.PickedModel({ value: event.value }),
              }),
            ),
          ),
        ),
        h.div.class(styles.block).children(
          h.h3
            .class(styles.heading)
            .attr('id', 'decisions-callers-title')
            .children('Who asks the judge', h.span.class(styles.count).attr('data-decisions-count', '').children(`${active} on · ${model.callers.length}`)),
          h.input
            .attr('type', 'search')
            .attr('id', 'decisions-callers-search')
            .attr('aria-label', 'Search the callers')
            .attr('placeholder', 'Search callers')
            .class(styles.search)
            .value(model.query)
            .on('input', ({ value }) => DecisionsMessage.Searched({ value })),
          !model.loaded
            ? h.p.class(settingsNote).children('Reading the callers…')
            : shown.length === 0
              ? h.p
                  .class(settingsNote)
                  .attr('data-decisions-empty', '')
                  .children(model.callers.length === 0 ? 'Nothing asks the judge yet.' : 'No caller matches.')
              : h.ul
                  .class(styles.list)
                  .attr('aria-labelledby', 'decisions-callers-title')
                  .children(...shown.map(caller)),
          h.p
            .class(settingsNote)
            .attr('data-decisions-add', '')
            .children('Put a judge in front of any operation with Judges in Settings › Decide; a plugin adds its own caller with DecisionCallers.declare.'),
        ),
      )
  },
})

/** The section on Effect UI: the reads and the one write go through the page's own connection. */
export const Decisions = DecisionsNoDeps.pipe(Component.provide([LoadDecisions.layer, SetJudgeModel.layer]))

export default { component: Decisions, events: IslandEvents } satisfies IslandModule
