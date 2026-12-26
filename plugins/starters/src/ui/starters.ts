import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { startersList, StarterTask } from '../contracts.ts'

/**
 * An empty thread's three starter tasks (VISION §2.14), above its composer card (`thread.composer`, before
 * `core:composer`). The item's `when` keeps it to a new thread whose first-run card is gone, so the empty page asks one
 * thing at a time (§2.13). Picking a task writes its prompt into the composer through `page.composer.type` and never
 * sends. A plugin that answers no task, or fails, draws nothing: a missing suggestion is not a failure.
 */

export const StartersMessage = UiSchema.TaggedEnum({
  Loaded: { tasks: Schema.Array(StarterTask) },
  Failed: {},
  Picked: { id: Schema.String },
})

export class LoadStarters extends Command.Service<LoadStarters>()('starters/Load', { args: {}, success: StartersMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The folder picked for this thread; `''` is the server's own.
      const project = (yield* IslandParams)['project'] ?? ''

      return () =>
        client.invoke(startersList, project === '' ? {} : { project }).pipe(
          Effect.match({
            onSuccess: answer => StartersMessage.Loaded({ tasks: answer.tasks }),
            onFailure: () => StartersMessage.Failed(),
          }),
        )
    }),
  )
}

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, marginBottom: 1 }),
  row: css.class({
    display: 'block',
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1.25,
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, border-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px' },
  }),
}

const Model = Schema.Struct({ tasks: Schema.Array(StarterTask), loaded: Schema.Boolean })

const Def = Html.component({ name: 'StarterTasks', model: Model, message: StartersMessage, events: IslandEvents })

export const StartersNoDeps = Def.make({
  init: $ => $.set({ tasks: [], loaded: false }).run(LoadStarters.make()),
  update: {
    Loaded: ($, { tasks }) => $.evolve({ tasks, loaded: true }),
    Failed: $ => $.evolve({ tasks: [], loaded: true }),
    Picked: ($, { id }) => {
      const task = $.model.tasks.find(row => row.id === id)
      return task === undefined ? $ : $.emit(IslandEvents.RunCommand({ command: 'composer.type', input: { text: task.prompt } }))
    },
  },
  view: (h, model) =>
    model.tasks.length === 0
      ? h.span
          .attr('data-part', 'starters')
          .attr('data-starters', model.loaded ? 'none' : 'loading')
          .attr('hidden', '')
      : h.div
          .class(styles.list)
          .attr('data-part', 'starters')
          .attr('aria-label', 'Starter tasks')
          .children(
            ...model.tasks.map(task =>
              h.button
                .key(task.id)
                .attr('type', 'button')
                .class(styles.row)
                .attr('data-starter', task.id)
                .attr('data-tip', task.prompt)
                .on('click', StartersMessage.Picked({ id: task.id }))
                .children(task.title),
            ),
          ),
})

export const Starters = StartersNoDeps.pipe(Component.provide([LoadStarters.layer], { local: true }))

export default { component: Starters, events: IslandEvents } satisfies IslandModule
