import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { ProjectPicker, ProjectPickerEvents } from './project-picker.ts'

/**
 * The first-run folder picker (`setup.project`): the new-thread page's picker in `choose` mode, on the folder the slot
 * hands over. A pick or an added folder answers `{ project }`; Clone a repository… answers `{ clone: { parent, source } }`,
 * and the card opens the clone dialog under the picker's trigger (`id`). The card names nothing of threads.
 */

const Picker = Schema.Struct({ id: Schema.String, project: Schema.String })

export const SetupProjectMessage = UiSchema.TaggedEnum({ Configured: { picker: Schema.NullOr(Picker) }, Picked: { event: ProjectPickerEvents } })

export class Configure extends Command.Service<Configure>()('setup-project/Configure', { args: {}, success: SetupProjectMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(SetupProjectMessage.Configured({ picker: { id: params['id'] ?? 'setup-project', project: params['project'] ?? '' } }))
    }),
  )
}

const answerOf = (event: typeof ProjectPickerEvents.Type) => {
  if (event._tag === 'Chose') return { project: event.project }
  if (event._tag === 'Added') return { project: event.path }
  return { clone: { parent: event.parent, source: event.source } }
}

export const SetupProjectNoDeps = Html.component({
  name: 'SetupProject',
  model: Schema.NullOr(Picker),
  message: SetupProjectMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set(null).run(Configure.make()),
  update: {
    Configured: ($, { picker }) => $.set(picker),
    Picked: ($, { event }) => $.emit(IslandEvents.Answered({ value: answerOf(event) })),
  },
  view: (h, picker) =>
    picker === null
      ? h.span
      : ProjectPicker(h, {
          key: `${picker.id}:${picker.project}`,
          props: { id: picker.id, mode: 'choose', project: picker.project, threadId: '' },
          onEmit: event => SetupProjectMessage.Picked({ event }),
        }),
})

export default {
  component: SetupProjectNoDeps.pipe(Component.provide([Configure.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
