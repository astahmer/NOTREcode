import { Command, Subscription, UiSchema } from '@effect/ui'
import { viewer } from '@notrecode/web-plugin/viewer'
import { type Context, Effect, Match, Schema, Stream } from 'effect'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { editable } from './key-sequence.ts'

/**
 * The shell's small children as parts of the Effect UI root (`plans/30-effect-ui.md` §6): the Foldkit wrappers
 * whose view is already an Effect UI component keep their Model and Message here, with the same tags, because the
 * page's commands and the ui-control snapshot read and send them. A wrapper with no state keeps an empty Model.
 */

export const EmptyModel = Schema.Struct({})

const Params = Schema.Record(Schema.String, Schema.Json)

export const ConfigMessage = UiSchema.TaggedEnum({ Load: {} })
/** An island asks the shell to open the panel it names. */
export const IslandHostMessage = UiSchema.TaggedEnum({
  OpenPanel: { kind: Schema.String, params: Params, background: Schema.optionalKey(Schema.Boolean) },
  Loaded: {},
})
export type IslandHostMessage = typeof IslandHostMessage.Type

/** The Settings dialog: whether it is open; its id is the dialog element's. */
export const SettingsDialogModel = Schema.Struct({ id: Schema.String, isOpen: Schema.Boolean })
export type SettingsDialogModel = typeof SettingsDialogModel.Type
export const SettingsDialogMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} })
export type SettingsDialogMessage = typeof SettingsDialogMessage.Type

/**
 * The `?` sheet: open or not, and the id of the control that had the focus when `?` opened it (`''` for a command), which
 * gets the focus back as the sheet closes. Its list and component load on the first open.
 */
export const ShortcutsModel = Schema.Struct({ open: Schema.Boolean, from: Schema.String })
export type ShortcutsModel = typeof ShortcutsModel.Type
export const ShortcutsMessage = UiSchema.TaggedEnum({ Toggled: { from: Schema.String }, Opened: {}, Closed: {} })
export type ShortcutsMessage = typeof ShortcutsMessage.Type

const shortcutsUpdate = (model: ShortcutsModel, message: ShortcutsMessage): ShortcutsModel => {
  return Match.valueTags(message, {
    Toggled: (message): ShortcutsModel => ({ open: !model.open, from: model.open ? model.from : message.from }),
    Opened: (): ShortcutsModel => ({ open: true, from: model.open ? model.from : '' }),
    Closed: (): ShortcutsModel => ({ ...model, open: false }),
  })
}

/** `?` anywhere outside a field, and Escape while the sheet is open (also from its own search field). */
const shortcutsSubscriptions = <M>(model: ShortcutsModel, wrap: (message: ShortcutsMessage) => M): ReadonlyArray<Subscription.Subscription<M>> => [
  Subscription.make('shortcuts-keys', model.open, open =>
    Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(
      Stream.flatMap(event => {
        if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey && !editable(event.target)) {
          event.preventDefault()
          return Stream.make(wrap(ShortcutsMessage.Toggled({ from: event.target instanceof HTMLElement ? event.target.id : '' })))
        }
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          return Stream.make(wrap(ShortcutsMessage.Closed()))
        }
        return Stream.empty
      }),
    ),
  ),
]

/**
 * The first required setup step the installation has not done: what the empty page names, with why and the one command
 * that does it. Optional steps never block a thread, so they never earn the empty page's prompt.
 */
const BlockingStep = Schema.Struct({ title: Schema.String, hint: Schema.String, command: Schema.NullOr(Schema.String) })

/** The first-run card: the checklist the page read, as JSON, and whether the card is on screen. */
export const OnboardingModel = Schema.Struct({
  /** Bumped with every report, so the card mounts again with fresh props. */
  placed: Schema.Int,
  report: Schema.String,
  /** Every step is done: the card draws nothing, so the page mounts none and never fetches its chunk. */
  complete: Schema.Boolean,
  dismissed: Schema.Boolean,
  /** A required step is missing and the prompt was not dismissed: the empty page keeps one prompt (VISION §2.13). */
  visible: Schema.Boolean,
  /** The step the empty page names; null once every required step is done. */
  blocking: Schema.NullOr(BlockingStep),
  error: Schema.String,
})
export type OnboardingModel = typeof OnboardingModel.Type
export const OnboardingMessage = UiSchema.TaggedEnum({
  /** `complete` decides the card, `report` is what the island reads; the answer crosses as JSON because its row types are the card's. */
  Loaded: { report: Schema.String, complete: Schema.Boolean, blocking: Schema.NullOr(BlockingStep) },
  Failed: { message: Schema.String },
  Refresh: {},
  Refreshed: {},
  Placed: {},
  Dismissed: {},
})
export type OnboardingMessage = typeof OnboardingMessage.Type

/**
 * A brand-new installation's first visit hands over to the setup page (`?setup`), replacing this entry so Back does not
 * come back to it; the check and its contracts load only while setup is incomplete on the host's own browser, and an
 * invitation's guest never gets it.
 */
const openSetupOnFirstVisit = (client: Context.Service.Shape<typeof KernelClient>, complete: boolean) =>
  complete || viewer.remote
    ? Effect.void
    : Effect.promise(() => import('@notrecode/plugin-manager/web/setup-first-visit')).pipe(
        Effect.flatMap(({ SetupFirstVisit }) => SetupFirstVisit.handOver(client, { complete, remote: viewer.remote, participant: viewer.participant })),
      )

/**
 * The checklist, called by contract. The contract module loads with the first status read, not with the page: it carries
 * the plugin-manager contracts (19 kB gz, over half the page's headroom), and the shell only needs the answer.
 */
class LoadOnboarding extends Command.Service<LoadOnboarding>()('LoadOnboarding', { args: {}, success: OnboardingMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.promise(() => import('@notrecode/plugin-manager/contracts')).pipe(
          Effect.flatMap(({ onboardingStatus }) => client.invoke(onboardingStatus, {})),
          Effect.tap(report => openSetupOnFirstVisit(client, report.complete)),
          Effect.match({
            onSuccess: report => {
              const step = report.steps.find(candidate => !candidate.optional && candidate.status === 'todo')
              return OnboardingMessage.Loaded({
                report: JSON.stringify(report),
                complete: report.complete,
                blocking: step === undefined ? null : { title: step.title, hint: step.hint, command: step.command },
              })
            },
            onFailure: error => OnboardingMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const onboardingUpdate = (model: OnboardingModel, message: OnboardingMessage): OnboardingModel => {
  return Match.valueTags(message, {
    Loaded: (message): OnboardingModel => ({
      ...model,
      report: message.report,
      complete: message.complete,
      blocking: message.blocking,
      visible: model.dismissed ? false : message.blocking !== null,
      placed: model.placed + 1,
    }),
    Failed: (message): OnboardingModel => ({ ...model, error: message.message }),
    Dismissed: (): OnboardingModel => ({ ...model, dismissed: true, visible: false }),
    Refresh: (): OnboardingModel => model,
    Refreshed: (): OnboardingModel => model,
    Placed: (): OnboardingModel => model,
  })
}

/**
 * What an island asked the page to look like (`IslandEvents.LookAsked`, the active profile's): the theme the shell's
 * theme part repaints with and the layout preset it applies once per owner and preset; `null` fields ask nothing.
 */
export const PageLook = Schema.Struct({ owner: Schema.String, theme: Schema.NullOr(Schema.String), layout: Schema.NullOr(Schema.String) })
export type PageLook = typeof PageLook.Type

export class ChromeParts {
  /** What the children's Commands need: the page's connection. */
  static readonly layer = LoadOnboarding.layer
  static readonly loadOnboarding = LoadOnboarding.make
  static readonly onboardingInitial: OnboardingModel = {
    placed: 0,
    report: 'null',
    complete: false,
    dismissed: false,
    visible: false,
    blocking: null,
    error: '',
  }
  static readonly lookInitial: PageLook = { owner: '', theme: null, layout: null }
  static readonly shortcutsUpdate = shortcutsUpdate
  static readonly shortcutsSubscriptions = shortcutsSubscriptions
  static readonly onboardingUpdate = onboardingUpdate
}
