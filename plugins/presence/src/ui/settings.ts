import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Schema } from 'effect'
import { Agents } from '../agents.ts'
import { AgentsChoice, presenceSetVisibility, presenceVisibility } from '../contracts.ts'

/**
 * Settings › Presence (M21): how agents show to this person. Grouped folds two agents or more into one "N agents running"
 * row of Here now, All lists each, Hidden has the server leave them out of every presence view of this reader (the
 * header's stack, the rows' faces, Here now, the reading marks) except one waiting for an approval. The choice is the
 * reader's own, stored with "Hide where I am" by `presence.setVisibility`; Here now's ⋯ menu writes the same one.
 */

export const PresenceSettingsMessage = UiSchema.TaggedEnum({
  /** The server's answer, read or written: the choice that holds. */
  Loaded: { agents: AgentsChoice },
  Picked: { agents: Schema.String },
  Failed: { message: Schema.String, agents: AgentsChoice },
})
export type PresenceSettingsMessage = typeof PresenceSettingsMessage.Type

/** `presence.visibility`: the choice the reader holds now. */
export class LoadAgents extends Command.Service<LoadAgents>()('presence-settings/Load', {
  args: {},
  success: PresenceSettingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(presenceVisibility, {}).pipe(
          Effect.match({
            onSuccess: answer => PresenceSettingsMessage.Loaded({ agents: answer.agents }),
            onFailure: error =>
              PresenceSettingsMessage.Failed({ message: `Your presence settings could not be read (${describeError(error)}).`, agents: 'grouped' }),
          }),
        )
    }),
  )
}

/** `presence.setVisibility` with the agents choice alone: "where I am" keeps its value. */
export class SaveAgents extends Command.Service<SaveAgents>()('presence-settings/Save', {
  args: { agents: AgentsChoice, previous: AgentsChoice },
  success: PresenceSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ agents, previous }) =>
        client.invoke(presenceSetVisibility, { agents }).pipe(
          Effect.match({
            onSuccess: answer => PresenceSettingsMessage.Loaded({ agents: answer.agents }),
            onFailure: error => PresenceSettingsMessage.Failed({ message: `The agents choice was not saved (${describeError(error)}).`, agents: previous }),
          }),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }),
  label: css.class({ color: 'fg', fontSize: 'sm', fontWeight: 'medium' }),
}

const Model = Schema.Struct({ agents: AgentsChoice, error: Schema.String })

const Definition = Html.component({ name: 'PresenceSettings', model: Model, message: PresenceSettingsMessage, events: IslandEvents })

export const PresenceSettingsNoDeps = Definition.make({
  init: $ => $.set({ agents: 'grouped', error: '' }).run(LoadAgents.make()),
  update: {
    Loaded: ($, { agents }) => $.evolve({ agents, error: '' }),
    Picked: ($, { agents }) => {
      const picked = Agents.choices.find(choice => choice.value === agents)
      if (picked === undefined || picked.value === $.model.agents) return $
      return $.evolve({ agents: picked.value, error: '' }).run(SaveAgents.make({ agents: picked.value, previous: $.model.agents }))
    },
    Failed: ($, { message, agents }) => $.evolve({ agents, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('data-presence-settings', 'section')
      .attr('aria-label', 'Presence')
      .class(styles.section)
      .children(
        h.div.class(styles.row).children(
          h.span.class(styles.label).attr('aria-hidden', 'true').children('Agents'),
          PanelParts.segmented(h, {
            label: 'Agents',
            value: model.agents,
            options: Agents.choices,
            marker: 'data-presence-agents',
            onPick: agents => PresenceSettingsMessage.Picked({ agents }),
          }),
        ),
        h.p.class(settingsNote).attr('data-presence-settings', 'help').children(Agents.help),
        model.error === '' ? [] : h.p.class(inlineError).attr('role', 'alert').attr('data-presence-settings', 'error').children(model.error),
      ),
})

export const PresenceSettings = PresenceSettingsNoDeps.pipe(Component.provide([LoadAgents.layer, SaveAgents.layer], { local: true }))

export default { component: PresenceSettings, events: IslandEvents } satisfies IslandModule
