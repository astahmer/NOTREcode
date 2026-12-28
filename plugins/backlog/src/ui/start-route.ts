import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { css } from '@notrecode/design/css'
import { FallbackChains, modelsFallbacksGet, modelsRouteGet, PickerPick, pickerPickOf, routeOfPickerPick } from '@notrecode/models/picker-contracts'
import { AccountView } from '@notrecode/models/picker-rows'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { ProjectPicker, projectName } from '@notrecode/threads/project-picker'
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

const noPick: PickerPick = { agent: '', model: '', effort: '', account: '', accountName: '' }

/** A pick, and the account it may name that nobody picked (`''` for none): the default's, set by an agent or a file. */
const StartPick = Schema.Struct({ pick: PickerPick, unpicked: Schema.String })
type StartPick = typeof StartPick.Type

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StartPick))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(AccountView))

const readLastStart = (): StartPick | null => {
  const stored = decodeStored(globalThis.localStorage?.getItem(lastStartRouteKey) ?? '')
  return stored._tag === 'Some' && stored.value.pick.model !== '' ? stored.value : null
}

export const StartRouteMessage = UiSchema.TaggedEnum({
  Loaded: { prefill: PickerPick, unpicked: Schema.String, chains: FallbackChains },
  /** The picker kept a pick (`picker.applied`). */
  Picked: { pick: PickerPick },
  /** Anything else the picker asks of the page (a Settings section, Use for new threads saved). */
  PickerAsked: { event: IslandEvents },
  /** The project picker named the project the one thread runs in: passed on as `ProjectChose`. */
  ProjectPicked: { project: Schema.String },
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
  /** The project the one thread for several picked items runs in (`''` clears it). */
  ProjectChose: { project: Schema.String },
})

/** How a start from the board's bar makes its threads, as `backlog.startSelection` takes it. */
const PickedMode = Schema.Literals(['each', 'one'])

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
            const fromInstallation: PickerPick | null =
              installation === null
                ? null
                : {
                    agent: '',
                    model: installation.model,
                    effort: installation.effort ?? '',
                    account: installation.account ?? '',
                    accountName: named(installation.account),
                  }
            const last = readLastStart()
            if (last !== null) return StartRouteMessage.Loaded({ prefill: last.pick, unpicked: last.unpicked, chains })
            const seat = composerSeat.newThread.current()
            if (seat !== null) return StartRouteMessage.Loaded({ prefill: seat, unpicked: '', chains })
            const unpicked = installation?.pickedBy === 'person' ? '' : (installation?.account ?? '')
            return StartRouteMessage.Loaded({ prefill: fromInstallation ?? noPick, unpicked, chains })
          }),
        )
    }),
  )
}

/** Keeps the pick a start ran on, so this browser's next Start agent begins from it. */
export const RememberStartRoute = Command.make('backlog-start/RememberStartRoute', { args: StartPick.fields }, start =>
  Effect.sync(() => {
    globalThis.localStorage?.setItem(lastStartRouteKey, JSON.stringify(start))
    return Component.noop
  }),
)

const StartRouteModel = Schema.Struct({
  loaded: Schema.Boolean,
  ...StartPick.fields,
  chains: FallbackChains,
})
type StartRouteModel = typeof StartRouteModel.Type

/** The route the pick names, or null while no model is picked: its account is the person's, unless nobody picked it. */
const routeOf = ({ pick, unpicked }: StartPick): ThreadModelRoute | null => {
  const route = routeOfPickerPick(pick)
  return route === undefined ? null : pick.account === '' || pick.account === unpicked ? route : { ...route, pickedBy: 'person' }
}

/** What the line says runs: the model, who pays, the effort, then the models a retryable failure moves to. */
const runsLine = (model: StartRouteModel) => {
  const pick = model.pick
  if (pick.model === '') return 'Pick a model to start.'
  const fallbacks = model.chains.find(chain => chain[0] === pick.model)?.slice(1) ?? []
  const payer = pick.accountName || pick.account
  return `Runs ${pick.model}${payer === '' ? '' : ` on ${payer}`}${pick.effort === '' ? '' : ` at ${pick.effort} effort`}${fallbacks.length === 0 ? '' : `, then ${fallbacks.join(' → ')}`}.`
}

/** The panel's box, without its border: a sheet that already draws one leaves it out (AGENTS.md). */
const panelBox = { display: 'flex', flexDirection: 'column', gap: 1, padding: 1.5, borderRadius: 'md' } as const

const styles = {
  /** One item's own start panel stands alone, so it draws the box. */
  panel: css.class({ ...panelBox, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border' }),
  /** The picks sheet draws the box: a border here would be a box in a box. */
  unframed: css.class(panelBox),
  line: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  spacer: css.class({ flex: 1 }),
}

/**
 * What a start names before anything runs: the item it starts, and, for a Start from the board's bar, how many items it
 * picked, which mode, the project the one thread runs in, and whether the picked items disagree, so the sheet shows its
 * project picker.
 */
const StartRouteProps = Schema.Struct({
  item: Schema.String,
  /** How many items the Start came from: absent for a single item's own Start agent. */
  picked: Schema.optionalKey(Schema.Number),
  mode: Schema.optionalKey(PickedMode),
  /** The picked items are in different projects: the sheet shows the picker, and Start waits until one is named. */
  disagree: Schema.optionalKey(Schema.Boolean),
  project: Schema.optionalKey(Schema.String),
  /** Whether this panel draws its own border: a sheet around it already draws one, and a box in a box is no box. */
  framed: Schema.optionalKey(Schema.Boolean),
})

/** How many threads this start makes, in the person's words, before anything runs. */
const threadsLine = (count: number, mode: 'each' | 'one') =>
  mode === 'one'
    ? `Starts one thread for ${count} ${count === 1 ? 'item' : 'items'}.`
    : `Starts ${count} ${count === 1 ? 'thread' : 'threads'}, one for each item.`

/**
 * The project the one thread for several items runs in, in the picker's own words: its name, never the whole path, or the
 * page's folder when the items name none.
 */
const projectLine = (project: string) => (project === '' ? 'Runs in the folder this page is in.' : `Runs in ${projectName(project).name}.`)

const StartRouteDef = Html.component({
  name: 'BacklogStartRoute',
  /** The item it starts, so two sheets keep their own ids. */
  props: StartRouteProps,
  model: StartRouteModel,
  message: StartRouteMessage,
  events: StartRouteEvents,
})

export const StartRouteNoDeps = StartRouteDef.make({
  init: $ => $.set({ loaded: false, pick: noPick, unpicked: '', chains: [] }).run(LoadStartChoices.make()),
  update: {
    Loaded: ($, { prefill, unpicked, chains }) => $.evolve({ loaded: true, pick: prefill, unpicked, chains }),
    // Once another account was picked, coming back to the default's is a pick like any other.
    Picked: ($, { pick }) => $.evolve({ pick, unpicked: pick.account === $.model.unpicked ? pick.account : '' }),
    PickerAsked: ($, { event }) => $.emit(StartRouteEvents.PageAsked({ event })),
    ProjectPicked: ($, { project }) => $.emit(StartRouteEvents.ProjectChose({ project })),
    Confirmed: $ => {
      const route = routeOf($.model)
      // No thread starts in a project nobody named: the button says so and stays disabled, this is the guard behind it.
      if (route === null) return $
      return $.run(RememberStartRoute.make({ pick: $.model.pick, unpicked: $.model.unpicked })).emit(StartRouteEvents.Chose({ route }))
    },
    Cancelled: $ => $.emit(StartRouteEvents.Cancelled()),
  },
  view: (h, model) => {
    const picked = h.props.picked
    const mode = h.props.mode ?? 'each'
    const project = h.props.project ?? ''
    const disagree = h.props.disagree === true && mode === 'one'
    // No thread starts in a project nobody named: the picker is there and Start waits for it.
    const asksProject = disagree && project === ''
    const id = (part: string) => `backlog-start-${part}-${h.props.item}`
    const anchor = id('route')
    // The picker starts on the prefill, so it waits for it; its picks reach this panel, never the focused thread.
    const picker = model.loaded
      ? [
          ModelPicker(h, {
            key: `picker-${h.props.item}`,
            props: { target: { anchor, ...model.pick } },
            onEmit: event => {
              const pick = pickerPickOf(event)
              return pick === undefined ? StartRouteMessage.PickerAsked({ event }) : StartRouteMessage.Picked({ pick })
            },
          }),
        ]
      : []
    return h.div
      .attr('id', anchor)
      .class(h.props.framed === false ? styles.unframed : styles.panel)
      .attr('aria-label', picked === undefined ? 'Start agent on' : 'Start agent on the picked items')
      .children(
        h.p
          .attr('id', id('runs'))
          .class(styles.line)
          .children(model.loaded ? runsLine(model) : 'Loading…'),
        ...(picked === undefined
          ? []
          : [
              h.p
                .attr('id', id('threads'))
                .class(styles.line)
                .children(h.span.key('threads').children(threadsLine(picked, mode))),
            ]),
        ...(asksProject
          ? [
              h.p
                .attr('id', id('project'))
                .class(styles.line)
                .attr('role', 'status')
                .children(h.span.key('project-asked').children('These items are in different projects: pick the project the one thread runs in.')),
            ]
          : picked !== undefined && mode === 'one' && !disagree
            ? [
                // The picker just below already says the project when the picks disagree: the line would repeat it.
                h.p
                  .attr('id', id('project'))
                  .class(styles.line)
                  // The picker's own hint, not the browser's: the path the name leaves out (one tooltip system, AGENTS.md).
                  .attr('data-tip', project)
                  .attr('data-tip-side', 'top')
                  .children(h.span.key('project-named').children(projectLine(project))),
              ]
            : []),
        // The picker stays while the picks disagree, also once answered: the person reads the project back and changes it.
        ...(disagree
          ? [
              h.span.key('project-picker').children(
                ProjectPicker(h, {
                  key: 'start-project',
                  props: { id: id('project-chip'), mode: 'choose', project, threadId: '' },
                  onEmit: event => (event._tag === 'Chose' ? StartRouteMessage.ProjectPicked({ project: event.project }) : undefined),
                }),
              ),
            ]
          : []),
        h.div.class(styles.actions).children(
          ...picker,
          h.span.class(styles.spacer).children(),
          Button(h, { props: { type: 'button' }, onPress: StartRouteMessage.Cancelled() })
            .attr('id', id('cancel'))
            .class(buttonClasses.ghostSm)
            .children('Cancel'),
          Button(h, { props: { type: 'button', disabled: routeOf(model) === null || asksProject }, onPress: StartRouteMessage.Confirmed() })
            .attr('id', id('confirm'))
            .class(buttonClasses.primarySm)
            .children('Start'),
        ),
      )
  },
})

export const StartRoute = StartRouteNoDeps.pipe(Component.provide([LoadStartChoices.layer], { local: true }))
