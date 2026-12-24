import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { ThemePart } from '@notrecode/web-plugin/theme-part'
import { Effect, Schema } from 'effect'
import { OnboardingReport, type OnboardingStepStatus } from '../contracts.ts'
import { Onboarding } from './onboarding.ts'
import { SetupFirstVisit } from './setup-first-visit.ts'
import { setupNotice } from './setup-notice.ts'

/**
 * The first-run card (`shell.first-run`): the setup checklist on the empty new-thread page, or the host's missing step
 * on a page reached from another machine. The island reads `onboarding.status` itself and draws nothing once the
 * checklist is complete, so the shell renders the slot without knowing the checklist. It reports through
 * `IslandEvents.FirstRunChanged` what the starter tasks wait for (`thread.composer`'s `firstRun`) and whether the
 * person dismissed it, so a remount keeps it away.
 */

const FirstRunModel = Schema.Struct({
  report: Schema.NullOr(OnboardingReport),
  remote: Schema.Boolean,
  compact: Schema.Boolean,
  dismissed: Schema.Boolean,
  error: Schema.String,
})

export const FirstRunMessage = UiSchema.TaggedEnum({
  Loaded: {
    report: OnboardingReport,
    remote: Schema.Boolean,
    compact: Schema.Boolean,
    dismissed: Schema.Boolean,
  },
  Failed: { message: Schema.String },
  Dismissed: {},
})
type FirstRunMessage = typeof FirstRunMessage.Type

const blockingStep = (report: OnboardingReport): OnboardingStepStatus | null => report.steps.find(step => !step.optional && step.status === 'todo') ?? null

export class LoadFirstRun extends Command.Service<LoadFirstRun>()('onboarding-first-run/Load', {
  args: {},
  success: FirstRunMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const remote = params['remote'] === 'true'
      const compact = params['compact'] === 'true'
      const dismissed = params['dismissed'] === 'true'

      return () =>
        SetupFirstVisit.report(client).pipe(
          Effect.map(report => FirstRunMessage.Loaded({ report, remote, compact, dismissed })),
          Effect.catch(error => Effect.succeed(FirstRunMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const view = (h: Html.H<FirstRunMessage>, model: typeof FirstRunModel.Type) => {
  if (model.report === null || model.report.complete || model.dismissed) return h.span
  if (model.remote) {
    const step = blockingStep(model.report)
    if (step === null) return h.span
    return setupNotice(h, { title: step.title, hint: step.hint, command: step.command ?? 'notre setup' })
  }
  return Onboarding(h, {
    key: `onboarding:${model.compact ? 'line' : 'card'}`,
    props: { report: JSON.stringify(model.report), dismissed: false, compact: model.compact },
    onEmit: () => FirstRunMessage.Dismissed(),
  })
}

export const FirstRunNoDeps = Html.component({
  name: 'FirstRun',
  model: FirstRunModel,
  message: FirstRunMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ report: null, remote: false, compact: false, dismissed: false, error: '' }).run(LoadFirstRun.make()),
  update: {
    Loaded: ($, { report, remote, compact, dismissed }) => {
      const settled = $.model.dismissed || dismissed
      const open = !settled && blockingStep(report) !== null
      return $.evolve({ report, remote, compact, dismissed: settled, error: '' }).emit(IslandEvents.FirstRunChanged({ open, dismissed: settled }))
    },
    Failed: ($, { message }) => $.evolve({ error: message }),
    Dismissed: $ => $.evolve({ dismissed: true }).emit(IslandEvents.FirstRunChanged({ open: false, dismissed: true })),
  },
  view,
})

export default {
  component: FirstRunNoDeps.pipe(Component.provide([LoadFirstRun.layer, ThemePart.hostLayer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
