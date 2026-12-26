import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { AccountView } from '@notrecode/ai-accounts/contracts'
import { PickedRoute, PickerPick, pickerPickOf, routeOfPickerPick } from '@notrecode/models/picker-contracts'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { Effect, Option, Schema } from 'effect'

const TitleModelParams = Schema.Struct({
  id: Schema.String,
  setting: Schema.String,
  label: Schema.String,
  route: Schema.NullOr(PickedRoute),
})
type TitleModelParams = typeof TitleModelParams.Type

const decodeRoute = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NullOr(PickedRoute)))
const AccountViews = Schema.Array(AccountView)

export const TitleModelMessage = UiSchema.TaggedEnum({
  ParamsRead: { params: TitleModelParams },
  AccountsRead: { names: Schema.NullOr(Schema.Record(Schema.String, Schema.String)) },
  Picked: { pick: PickerPick },
  /** Anything else the picker asks of the page (a Settings section it opens). */
  PickerAsked: { event: IslandEvents },
})

const readParams = (values: Readonly<Record<string, string>>): TitleModelParams => ({
  id: values['id'] ?? '',
  setting: values['setting'] ?? '',
  label: values['label'] ?? '',
  route: Option.getOrUndefined(decodeRoute(values['value'] ?? 'null')) ?? null,
})

/** Reads the field's params (`IslandParams`) once, as the control mounts. */
export class LoadTitleModelParams extends Command.Service<LoadTitleModelParams>()('title-model/LoadTitleModelParams', {
  args: {},
  success: TitleModelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const values = Option.getOrElse(yield* Effect.serviceOption(IslandParams), (): Readonly<Record<string, string>> => ({}))
      const params = readParams(values)

      return () => Effect.succeed(TitleModelMessage.ParamsRead({ params }))
    }),
  )
}

/** Reads the accounts' display names, so a chosen account shows its name; a failed read leaves the account id standing. */
export class LoadTitleAccounts extends Command.Service<LoadTitleAccounts>()('title-model/LoadTitleAccounts', {
  args: {},
  success: TitleModelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('accounts.list', {}, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(AccountViews)),
          Effect.map(views =>
            TitleModelMessage.AccountsRead({
              names: Object.fromEntries(views.map(view => [view.account.id, view.account.displayName])),
            }),
          ),
          Effect.catch(() => Effect.succeed(TitleModelMessage.AccountsRead({ names: null }))),
        )
    }),
  )
}

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, minWidth: 0, width: '100%' }),
  missing: css.class({
    margin: 0,
    maxWidth: '72ch',
    color: 'warning-ink',
    fontSize: 'xs',
    lineHeight: 'normal',
    overflowWrap: 'anywhere',
  }),
}

const TitleModelModel = Schema.Struct({
  params: Schema.NullOr(TitleModelParams),
  accounts: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
})
type TitleModelModel = typeof TitleModelModel.Type

const TitleModelDef = Html.component({
  name: 'TitleModelControl',
  model: TitleModelModel,
  message: TitleModelMessage,
  events: IslandEvents,
})

export const TitleModelControlNoDeps = TitleModelDef.make({
  init: $ => $.set({ params: null, accounts: null }).run(LoadTitleModelParams.make({}), LoadTitleAccounts.make({})),
  update: {
    ParamsRead: ($, { params }) => $.evolve({ params }),
    AccountsRead: ($, { names }) => $.evolve({ accounts: names }),
    Picked: ($, { pick }) => {
      const params = $.model.params
      if (params === null) return $.evolve({})
      const route = routeOfPickerPick(pick)
      if (route === undefined) return $.evolve({})
      return $.evolve({ params: { ...params, route } }).emit(
        IslandEvents.SettingChanged({ value: { model: route.model, account: route.account, effort: route.effort } }),
      )
    },
    PickerAsked: ($, { event }) => $.emit(event),
  },
  view: (h, model) => {
    const params = model.params
    if (params === null) return h.span
    const route = params.route
    const accountId = route?.account ?? ''
    const accountName = accountId === '' ? '' : (model.accounts?.[accountId] ?? accountId)
    const missingAccount = accountId !== '' && model.accounts !== null && model.accounts[accountId] === undefined
    const anchor = `title-model-${params.id === '' ? params.setting : params.id}`
    return h.div
      .attr('data-title-model-control', params.setting)
      .attr('data-title-model-state', route === null ? 'none' : 'set')
      .attr('data-title-model-route', route === null ? undefined : JSON.stringify({ model: route.model, account: route.account, effort: route.effort }))
      .class(classes(styles.root, phoneTargets))
      .children(
        ModelPicker(h, {
          key: `title-model-picker-${params.id}`,
          props: {
            target: {
              anchor,
              agent: '',
              model: route?.model ?? '',
              effort: route?.effort ?? '',
              account: accountId,
              accountName,
            },
            fullRoute: true,
            setting: true,
            ...(route === null ? { emptyLabel: 'No title model chosen' } : {}),
          },
          onEmit: event => {
            const pick = pickerPickOf(event)
            return pick === undefined ? TitleModelMessage.PickerAsked({ event }) : TitleModelMessage.Picked({ pick })
          },
        }),
        ...(missingAccount
          ? [
              h.p
                .class(styles.missing)
                .attr('data-title-model-account-missing', '')
                .attr('role', 'status')
                .children(`Account ${accountId} is no longer connected: pick another account or model.`),
            ]
          : []),
      )
  },
})

/** The params reader belongs to one drawn field (`local`: per instance, with that field's `IslandParams`). */
export const TitleModelControl = TitleModelControlNoDeps.pipe(
  Component.provide([LoadTitleModelParams.layer], { local: true }),
  Component.provide([LoadTitleAccounts.layer]),
)

export default { component: TitleModelControl, events: IslandEvents } satisfies IslandModule
