import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { forkStatus } from '../contracts.ts'
import { statusChip } from '@notrecode/web-plugin/status-chip'

/**
 * The status bar's `Upstream · N` (owner round 26), the fork variant of the `Update · N` chip: drawn only while a sync is
 * due (a release, a security fix or enough user-visible changes upstream, `fork.status`), naming why in its tip; a press
 * opens Settings › Fork. One read at mount; it never fetches and never polls.
 */

export const ForkChipMessage = UiSchema.TaggedEnum({
  Loaded: { behind: Schema.Int, due: Schema.Boolean, why: Schema.String },
  Clicked: {},
})

export class LoadDue extends Command.Service<LoadDue>()('fork-chip/Load', { args: {}, success: ForkChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(forkStatus, {}).pipe(
          Effect.match({
            onSuccess: status => ForkChipMessage.Loaded({ behind: status.behind, due: status.due, why: status.reasons.map(reason => reason.text).join(' · ') }),
            onFailure: () => ForkChipMessage.Loaded({ behind: 0, due: false, why: '' }),
          }),
        )
    }),
  )
}

const styles = {
  // lucide `git-fork`, filled by the text colour.
  icon: css.class({
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='18' r='3'/%3E%3Ccircle cx='6' cy='6' r='3'/%3E%3Ccircle cx='18' cy='6' r='3'/%3E%3Cpath d='M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9'/%3E%3Cpath d='M12 12v3'/%3E%3C/svg%3E")`,
  }),
}

const ForkChipModel = Schema.Struct({ behind: Schema.Int, due: Schema.Boolean, why: Schema.String })
type ForkChipModel = typeof ForkChipModel.Type

const ForkChipDef = Html.component({ name: 'ForkChip', model: ForkChipModel, message: ForkChipMessage, events: IslandEvents })

export const ForkChipNoDeps = ForkChipDef.make({
  init: $ => $.set({ behind: 0, due: false, why: '' }).run(LoadDue.make()),
  update: {
    Loaded: ($, loaded) => $.evolve({ behind: loaded.behind, due: loaded.due, why: loaded.why }),
    Clicked: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:fork-sync' } })),
  },
  view: (h, model: ForkChipModel) =>
    !model.due
      ? h.span([])
      : h.button
          .attr('type', 'button')
          .attr('id', 'fork-sync-chip')
          .attr('data-fork-sync', 'chip')
          .attr('aria-label', `Sync the fork: ${model.why}`)
          .attr('data-tip', model.why)
          .attr('data-tip-side', 'top')
          .class(statusChip.chip)
          .on('click', ForkChipMessage.Clicked())
          .children(h.span.class(statusChip.icon, styles.icon).attr('aria-hidden', 'true'), `Upstream · ${model.behind}`),
})

export const ForkChip = ForkChipNoDeps.pipe(Component.provide([LoadDue.layer]))

export default { component: ForkChip, events: IslandEvents } satisfies IslandModule
