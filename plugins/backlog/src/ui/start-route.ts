import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { css } from '@notrecode/design/css'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { FallbackChains, modelsFallbacksGet, modelsRouteGet } from '@notrecode/models/picker-contracts'
import { AccountView } from '@notrecode/models/picker-rows'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { IslandEvents } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { Button } from '@effect/ui-kit'
import { Effect, Schema } from 'effect'

/**
 * What a backlog item's Start agent runs on, asked before anything runs (owner, 2026-12-15: "I really need to know and
 * control what will run"): the composer's own model picker, for no thread, and a line naming the model, the account,
 * the effort and the models a failure would move to. It starts on the route this browser last started an item on, else
 * the model it last picked for a new thread, else the installation's Use for new threads route; with none of them,
 * nothing is picked and Start waits for a pick.
 */

/** The storage key of the route this browser last started a backlog item on. */
const lastStartRouteKey = 'notrecode.backlog.startRoute'

/** A pick as the picker reports it (`picker.applied`): the runtime, the model, who pays and the effort, `''` when unsaid. */
const StartPick = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
})
type StartPick = typeof StartPick.Type

const noPick: StartPick = { agent: '', model: '', effort: '', account: '', accountName: '' }

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StartPick))
const decodePick = Schema.decodeUnknownOption(StartPick)
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(AccountView))
const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)

const readLastStart = (): StartPick | null => {
  const stored = decodeStored(globalThis.localStorage?.getItem(lastStartRouteKey) ?? '')
  return stored._tag === 'Some' && stored.value.model !== '' ? stored.value : null
}

export const StartRouteMessage = UiSchema.TaggedEnum({
  Loaded: { prefill: StartPick, chains: FallbackChains },
  /** The picker kept a pick (`picker.applied`). */
  Picked: { pick: StartPick },
  /** Anything else the picker asks of the page (a Settings section, Use for new threads saved). */
  PickerAsked: { event: IslandEvents },
  Confirmed: {},
  Cancelled: {},
})
type StartRouteMessage = typeof StartRouteMessage.Type

export const StartRouteEvents = UiSchema.TaggedEnum({
  /** Start on this route. */
  Chose: { route: ThreadModelRoute },
  Cancelled: {},
  /** What the picker asks of the page, passed on. */
  PageAsked: { event: IslandEvents },
})

/** The route to start from and the fallback chains the line names. */
export class LoadStartChoices extends Command.Service<LoadStartChoices>()('backlog-start/LoadStartChoices', {
  args: {},
  success: StartRouteMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all(
          [
            client.invoke(modelsFallbacksGet, {}).pipe(Effect.orElseSucceed((): FallbackChains => [])),
            client.invoke(modelsRouteGet, { target: { _tag: 'Installation' } }).pipe(Effect.orElseSucceed(() => null)),
            Effect.flatMap(client.invokeById('accounts.list', {}), decodeAccounts).pipe(Effect.orElseSucceed((): ReadonlyArray<AccountView> => [])),
          ],
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.map(([chains, installation, accounts]) => {
            const named = (account: string | null) => accounts.find(view => view.account.id === account)?.account.displayName ?? ''
            const fromInstallation: StartPick | null =
              installation === null
                ? null
                : {
                    agent: '',
                    model: installation.model,
                    effort: installation.effort ?? '',
                    account: installation.account ?? '',
                    accountName: named(installation.account),
                  }
            const prefill = readLastStart() ?? composerSeat.newThread.current() ?? fromInstallation ?? noPick
            return StartRouteMessage.Loaded({ prefill, chains })
          }),
        )
    }),
  )
}

/** Keeps the pick a start ran on, so this browser's next Start agent begins from it. */
export const RememberStartRoute = Command.make('backlog-start/RememberStartRoute', { args: { pick: StartPick } }, ({ pick }) =>
  Effect.sync(() => {
    globalThis.localStorage?.setItem(lastStartRouteKey, JSON.stringify(pick))
    return Component.noop
  }),
)

const StartRouteModel = Schema.Struct({
  loaded: Schema.Boolean,
  pick: StartPick,
  chains: FallbackChains,
})
type StartRouteModel = typeof StartRouteModel.Type

/** The route the pick names, or null while no model is picked. */
const routeOf = (pick: StartPick): ThreadModelRoute | null => {
  if (pick.model === '') return null
  const effort = decodeEffort(pick.effort)
  return { model: pick.model, account: pick.account === '' ? null : pick.account, effort: effort._tag === 'Some' ? effort.value : null }
}

/** What the line says runs: the model, who pays, the effort, then the models a retryable failure moves to. */
const runsLine = (model: StartRouteModel) => {
  const pick = model.pick
  if (pick.model === '') return 'Pick a model to start.'
  const fallbacks = model.chains.find(chain => chain[0] === pick.model)?.slice(1) ?? []
  const payer = pick.accountName || pick.account
  return `Runs ${pick.model}${payer === '' ? '' : ` on ${payer}`}${pick.effort === '' ? '' : ` at ${pick.effort} effort`}${fallbacks.length === 0 ? '' : `, then ${fallbacks.join(' → ')}`}.`
}

const styles = {
  panel: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  line: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 1 }),
  spacer: css.class({ flex: 1 }),
}

const StartRouteDef = Html.component({
  name: 'BacklogStartRoute',
  /** The item it starts, so two sheets keep their own ids. */
  props: Schema.Struct({ item: Schema.String }),
  model: StartRouteModel,
  message: StartRouteMessage,
  events: StartRouteEvents,
})

export const StartRouteNoDeps = StartRouteDef.make({
  init: $ => $.set({ loaded: false, pick: noPick, chains: [] }).run(LoadStartChoices.make()),
  update: {
    Loaded: ($, { prefill, chains }) => $.evolve({ loaded: true, pick: prefill, chains }),
    Picked: ($, { pick }) => $.evolve({ pick }),
    PickerAsked: ($, { event }) => $.emit(StartRouteEvents.PageAsked({ event })),
    Confirmed: $ => {
      const route = routeOf($.model.pick)
      return route === null ? $ : $.run(RememberStartRoute.make({ pick: $.model.pick })).emit(StartRouteEvents.Chose({ route }))
    },
    Cancelled: $ => $.emit(StartRouteEvents.Cancelled()),
  },
  view: (h, model) => {
    const id = (part: string) => `backlog-start-${part}-${h.props.item}`
    const anchor = id('route')
    // The picker starts on the prefill, so it waits for it; its picks reach this panel, never the focused thread.
    const picker = model.loaded
      ? [
          ModelPicker(h, {
            key: `picker-${h.props.item}`,
            props: { target: { anchor, ...model.pick } },
            onEmit: event => {
              if (event._tag !== 'RunCommand' || event.command !== 'picker.applied') return StartRouteMessage.PickerAsked({ event })
              const pick = decodePick(event.input)
              return pick._tag === 'Some' ? StartRouteMessage.Picked({ pick: pick.value }) : undefined
            },
          }),
        ]
      : []
    return h.div
      .attr('id', anchor)
      .class(styles.panel)
      .attr('aria-label', 'Start agent on')
      .children(
        h.p
          .attr('id', id('runs'))
          .class(styles.line)
          .children(model.loaded ? runsLine(model) : 'Loading…'),
        h.div.class(styles.actions).children(
          ...picker,
          h.span.class(styles.spacer).children(),
          Button(h, { props: { type: 'button' }, onPress: StartRouteMessage.Cancelled() })
            .attr('id', id('cancel'))
            .class(buttonClasses.ghostSm)
            .children('Cancel'),
          Button(h, { props: { type: 'button', disabled: routeOf(model.pick) === null }, onPress: StartRouteMessage.Confirmed() })
            .attr('id', id('confirm'))
            .class(buttonClasses.primarySm)
            .children('Start'),
        ),
      )
  },
})

export const StartRoute = StartRouteNoDeps.pipe(Component.provide([LoadStartChoices.layer], { local: true }))
