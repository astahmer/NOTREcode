import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { CatalogRefresh, ModelInfo, ModelLimits, ModelRecommendation, modelsCatalogRefresh, modelsLimits, modelsList, modelsRecommend } from '../contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The Models section (`plans/work/ui-parity.md` §4.10, `plans/work/ui-parity.md` W4): `models.recommend` names the model a
 * turn would use and why, `models.list` names every model an installed provider offers with its price, whether an
 * account pays for it and the context window the catalog knows, and `models.limits` answers one model from the
 * catalog. `models.catalog.refresh` is the section's one write: it re-reads the model catalog so the limits and prices
 * come from the newest document, and it never picks a model — the model a thread runs on stays a person's decision
 * (`notre config set agent-loop.modelRoute '{"model":"<id>","account":null,"effort":null}'`). An Effect UI island (`effect-ui/island.ts`) opened as a Settings tab.
 */

export const ModelsMessage = UiSchema.TaggedEnum({
  Loaded: { models: Schema.Array(ModelInfo) },
  LoadedRecommend: { recommendation: ModelRecommendation },
  LoadedLimits: { model: Schema.String, limits: Schema.NullOr(ModelLimits) },
  ClickedReload: {},
  /** An account or a model setting was written anywhere: the list and the recommendation read again. */
  Changed: {},
  ClickedRecommend: {},
  ClickedLimits: { model: Schema.String },
  ClickedRefreshCatalog: {},
  /** The empty state's Add account: opens the AI accounts panel, where the add-account flow lives. */
  ClickedAddAccount: {},
  /** The catalog answered: what it carried, and where the rows went (the SQLite database, or memory only). */
  RefreshedCatalog: { refresh: CatalogRefresh },
  /** Each read refuses on its own: a failed `models.recommend` says nothing about the model list. */
  FailedList: { message: Schema.String },
  FailedRecommend: { message: Schema.String },
  FailedLimits: { message: Schema.String },
  FailedRefreshCatalog: { message: Schema.String },
})

/** `models.list`: every model the installed providers offer, with price, availability and the catalog's context window. */
export class LoadModels extends Command.Service<LoadModels>()('models-island/LoadModels', {
  args: {},
  success: ModelsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(modelsList, {}).pipe(
          Effect.match({
            onSuccess: models => ModelsMessage.Loaded({ models }),
            onFailure: error => ModelsMessage.FailedList({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `models.recommend`: the cheapest model an account pays for, else the fallback, with the reason and whether a turn can answer. */
export class LoadRecommend extends Command.Service<LoadRecommend>()('models-island/LoadRecommend', {
  args: {},
  success: ModelsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(modelsRecommend, {}).pipe(
          Effect.match({
            onSuccess: recommendation => ModelsMessage.LoadedRecommend({ recommendation }),
            onFailure: error => ModelsMessage.FailedRecommend({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `models.limits`: one model's context window and maximum output as the catalog knows them; `null` when it does not. */
export class LoadLimits extends Command.Service<LoadLimits>()('models-island/LoadLimits', {
  args: { model: Schema.String },
  success: ModelsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ model }: { readonly model: string }) =>
        client.invoke(modelsLimits, { model }).pipe(
          Effect.match({
            onSuccess: limits => ModelsMessage.LoadedLimits({ model, limits }),
            onFailure: error => ModelsMessage.FailedLimits({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `models.catalog.refresh`: read the model catalog again and remember every limit and price it lists. The section's one
 * write, and it writes the catalog, never a model choice: a fresh document leaves the model a thread runs on alone.
 */
export class RefreshCatalog extends Command.Service<RefreshCatalog>()('models-island/RefreshCatalog', {
  args: {},
  success: ModelsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(modelsCatalogRefresh, {}).pipe(
          Effect.match({
            onSuccess: refresh => ModelsMessage.RefreshedCatalog({ refresh }),
            onFailure: error => ModelsMessage.FailedRefreshCatalog({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  recommend: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
  }),
  recommended: css.class({ margin: 0, fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  reason: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  heading: css.class({ margin: 0, fontWeight: 'medium', fontSize: 'md' }),
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 1.5, justifyContent: 'space-between' }),
  id: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  badges: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  badge: css.class({
    paddingBlock: 0,
    $raw: { paddingInline: '7px' },
    borderRadius: 'xs',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: '2xs',
    fontWeight: 'medium',
  }),
  limits: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  loading: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
}

const ModelsModel = Schema.Struct({
  models: Schema.Array(ModelInfo),
  /** The recommendation the last read answered; `null` until `models.recommend` answers. */
  recommendation: Schema.NullOr(ModelRecommendation),
  /** The one model whose limits were asked for, and the catalog's answer; `null` before the first ask. */
  limits: Schema.NullOr(Schema.Struct({ model: Schema.String, limits: Schema.NullOr(ModelLimits) })),
  /** The first `models.list` has not answered: the list is unknown, so the view says it is reading, not that it is empty. */
  loading: Schema.Boolean,
  /** One flag per read, so a slow `models.list` never disables the recommendation and a failure never clears another read. */
  busyList: Schema.Boolean,
  busyRecommend: Schema.Boolean,
  busyLimits: Schema.Boolean,
  /** The catalog refresh in flight: it touches no list row, so its own flag keeps the other buttons live. */
  busyCatalog: Schema.Boolean,
  /** What the last refresh carried, as a sentence; empty until one answers. */
  catalogNotice: Schema.String,
  /** The catalog refresh's refusal, and only its own. */
  catalogError: Schema.String,
  /** The list's refusal, and only the list's. */
  listError: Schema.String,
  recommendError: Schema.String,
  limitsError: Schema.String,
})

type ModelsModel = typeof ModelsModel.Type
type ModelRow = typeof ModelInfo.Type

const ModelsDef = Html.component({ name: 'Models', model: ModelsModel, message: ModelsMessage, events: IslandEvents })

/** Micro-dollars per million tokens in the unit people read (`$3.00`), never a raw count. */
const perMillion = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`

const priceText = (row: ModelRow): string =>
  row.price === null ? 'price unknown' : `${perMillion(row.price.inputPerMillion)}/M in · ${perMillion(row.price.outputPerMillion)}/M out`

const limitsText = (limits: ModelLimits): string =>
  `${limits.contextWindow} tokens in · ${limits.maxOutputTokens === null ? 'no output limit listed' : `${limits.maxOutputTokens} tokens out`}`

/** One model: its id and provider, whether an account pays for it, its price, and the catalog's limits on request. */
const modelRow = ModelsDef.fragment((h, model: ModelsModel, row: ModelRow) =>
  h.li
    .key(row.id)
    .class(styles.row)
    .attr('data-model', row.id)
    .attr('data-model-available', String(row.available))
    .children(
      h.div
        .class(styles.head)
        .children(h.span.class(styles.id).children(row.id), h.span.class(styles.facts).children(`${row.provider} · ${row.available ? 'ready' : 'no account'}`)),
      h.div
        .class(styles.badges)
        .children(
          h.span.attr('data-model-price', '').class(styles.facts).children(priceText(row)),
          row.vision === true ? h.span.attr('data-model-vision', '').class(styles.badge).children('vision') : [],
          row.contextWindow === undefined ? [] : h.span.class(styles.facts).children(`${row.contextWindow} tokens`),
        ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busyLimits }, onPress: ModelsMessage.ClickedLimits({ model: row.id }) })
          .attr('data-model-action', 'limits')
          .class(buttonClasses.secondarySm)
          .children('Check limits'),
      ),
      model.limits === null || model.limits.model !== row.id
        ? []
        : h.p
            .attr('data-model-limits', row.id)
            .class(styles.limits)
            .children(model.limits.limits === null ? 'The model catalog does not know this model.' : limitsText(model.limits.limits)),
    ),
)

/** Nothing can answer until an account exists (a live install never offers the offline demo): say so and go add one. */
const noAccountView = ModelsDef.fragment(h =>
  h.div
    .attr('data-models-no-account', '')
    .class(styles.recommend)
    .children(
      h.p.class(styles.recommended).children('No AI account connected'),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: ModelsMessage.ClickedAddAccount() })
          .attr('data-action', 'add-account')
          .class(buttonClasses.primarySm)
          .children('Add account'),
      ),
    ),
)

/** What a turn would run on now, why, and whether anything can answer at all. */
const recommendView = ModelsDef.fragment((h, recommendation: ModelRecommendation, recommended: string) =>
  h.div
    .attr('data-models-recommend', recommended)
    .class(styles.recommend)
    .children(
      h.p
        .class(styles.recommended)
        .children(recommendation.fallback ? `Recommended: ${recommended} — a fallback: it answers without a provider.` : `Recommended: ${recommended}`),
      h.p.class(styles.reason).children(recommendation.reason),
      recommendation.usable ? [] : h.p.attr('data-models-unusable', '').class(styles.reason).children('Nothing can answer a turn yet.'),
    ),
)

/** One read's refusal in its own place: an alert when it has something to say, an empty slot otherwise. */
const errorView = ModelsDef.fragment((h, id: string, message: string) =>
  message === '' ? h.p.attr('id', id) : h.p.attr('id', id).attr('role', 'alert').class(inlineError).children(message),
)

/**
 * The rows, or the state that stands in for them: a read in flight, a failed read, and an empty list are three states,
 * and only the last one claims there is nothing.
 */
const listView = ModelsDef.fragment((h, model: ModelsModel) => {
  if (model.models.length > 0)
    return h.ul
      .attr('data-model-list', '')
      .class(styles.list)
      .children(...model.models.map(row => modelRow(h, model, row)))
  if (model.listError !== '') return []
  if (model.loading) return h.p.attr('data-models-loading', '').attr('role', 'status').class(styles.loading).children('Reading the models…')
  if (model.recommendation?.recommended === null) return []
  return h.p.attr('data-models-empty', '').class(settingsNote).children('No model offered yet: connect an account in Settings › Accounts.')
})

export const ModelsNoDeps = ModelsDef.make({
  // Both reads are in flight at mount, so each says it is busy from the start and the panel is busy until they settle.
  init: $ =>
    $.set({
      models: [],
      recommendation: null,
      limits: null,
      loading: true,
      busyList: true,
      busyRecommend: true,
      busyLimits: false,
      busyCatalog: false,
      catalogNotice: '',
      catalogError: '',
      listError: '',
      recommendError: '',
      limitsError: '',
    }).run(LoadModels.make(), LoadRecommend.make()),
  update: {
    Loaded: ($, { models }) => $.evolve({ models, loading: false, busyList: false, listError: '' }),
    LoadedRecommend: ($, { recommendation }) => $.evolve({ recommendation, busyRecommend: false, recommendError: '' }),
    LoadedLimits: ($, { model, limits }) => $.evolve({ limits: { model, limits }, busyLimits: false, limitsError: '' }),
    ClickedReload: $ => $.evolve({ busyList: true, loading: true, listError: '' }).run(LoadModels.make()),
    Changed: $ => $.run(LoadModels.make(), LoadRecommend.make()),
    // A read again, never a write: the recommendation is what a setup would use, not a choice this section makes.
    ClickedRecommend: $ => $.evolve({ busyRecommend: true, recommendError: '' }).run(LoadRecommend.make()),
    ClickedLimits: ($, { model }) => $.evolve({ busyLimits: true, limits: null, limitsError: '' }).run(LoadLimits.make({ model })),
    ClickedRefreshCatalog: $ => $.evolve({ busyCatalog: true, catalogNotice: '', catalogError: '' }).run(RefreshCatalog.make()),
    ClickedAddAccount: $ => $.emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    // The catalog answered: the notice names what it carried, and the list reads again so the rows show its limits.
    RefreshedCatalog: ($, { refresh }) =>
      $.evolve({
        busyCatalog: false,
        catalogError: '',
        catalogNotice: `Catalog read: ${refresh.models} models, ${refresh.skipped} skipped.`,
        busyList: true,
        listError: '',
      }).run(LoadModels.make()),
    FailedList: ($, { message }) => $.evolve({ busyList: false, loading: false, listError: message }),
    FailedRecommend: ($, { message }) => $.evolve({ busyRecommend: false, recommendError: message }),
    FailedLimits: ($, { message }) => $.evolve({ busyLimits: false, limitsError: message }),
    FailedRefreshCatalog: ($, { message }) => $.evolve({ busyCatalog: false, catalogError: message }),
  },
  // Enabling an account pays for its models, a setting moves the default: both show here as soon as they are saved.
  subscriptions: () => [
    Subscription.make(
      'changes',
      changeSignals({ watch: ['accounts.watch'], reloads: true, settings: key => key.startsWith('models.') || key.startsWith('agent-loop.') }).pipe(
        Stream.map(() => ModelsMessage.Changed()),
      ),
    ),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'models-panel')
      .attr('aria-busy', String(model.busyList || model.busyRecommend || model.busyLimits || model.busyCatalog))
      .class(classes(settingsPanel, phoneTargets))
      .children(
        errorView(h, 'models-error', model.listError),
        model.recommendation === null
          ? []
          : model.recommendation.recommended === null
            ? noAccountView(h)
            : recommendView(h, model.recommendation, model.recommendation.recommended),
        errorView(h, 'models-recommend-error', model.recommendError),
        h.p.class(styles.heading).children('Models an installed provider offers'),
        errorView(h, 'models-limits-error', model.limitsError),
        errorView(h, 'models-catalog-error', model.catalogError),
        model.catalogNotice === '' ? [] : h.p.attr('id', 'models-catalog-notice').attr('role', 'status').class(settingsNote).children(model.catalogNotice),
        listView(h, model),
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: model.busyList }, onPress: ModelsMessage.ClickedReload() })
            .attr('data-action', 'reload')
            .class(buttonClasses.secondarySm)
            .children('Read again'),
          Button(h, { props: { type: 'button', disabled: model.busyRecommend }, onPress: ModelsMessage.ClickedRecommend() })
            .attr('data-action', 'recommend')
            .class(buttonClasses.secondarySm)
            .children('Recommend again'),
          Button(h, { props: { type: 'button', disabled: model.busyCatalog }, onPress: ModelsMessage.ClickedRefreshCatalog() })
            .attr('data-action', 'refresh-catalog')
            .class(buttonClasses.secondarySm)
            .children('Refresh catalog'),
        ),
        h.p
          .attr('data-models-hint', '')
          .class(settingsNote)
          .children('This section reads models and refreshes the catalog; a thread runs on the model picked in its composer.'),
      ),
})

/** Models on Effect UI: the section with its three read Commands, its refresh, and the one upward event. */
export const Models = ModelsNoDeps.pipe(Component.provide([LoadModels.layer, LoadRecommend.layer, LoadLimits.layer, RefreshCatalog.layer]))

export const ModelsEvents = IslandEvents

export default { component: Models, events: ModelsEvents } satisfies IslandModule
