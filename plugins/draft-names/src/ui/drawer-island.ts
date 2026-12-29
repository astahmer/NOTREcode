import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { composerEditorTag } from '@notrecode/web-plugin/composer'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { Effect, Schema, Stream } from 'effect'
import type { DraftNameMode } from './draft-name-index.ts'
import type { DraftField } from './draft-drawer.ts'

/** `ready` turns on once the slot's params arrived: until then the host draws nothing that binds. */
const Model = Schema.Struct({ ready: Schema.Boolean, threadId: Schema.String, project: Schema.String, host: Schema.String })

/** The draft's thread, folder and host, from the slot's params. */
const DrawerMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String, project: Schema.String, host: Schema.String },
})

/** Reads the slot's params once: the draft this drawer belongs to. */
class Configure extends Command.Service<Configure>()('draft-names/Configure', { args: {}, success: DrawerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(DrawerMessage.Configured({ threadId: params.threadId ?? '', project: params.project ?? '', host: params.host ?? '' }))
    }),
  )
}

const isField = (node: Element): node is Element & DraftField => node.localName === composerEditorTag && 'draftRange' in node && 'composing' in node

/**
 * The drawer binds the composer's editor of its own card: the card's one editor, once a person focuses or types in it.
 * The drawer code loads on that first use only, so a composer nobody types in never loads it.
 */
const drawerMount = (mode: DraftNameMode) =>
  Mount.makeStream('DraftNamesDrawer', { args: {} }, (element: Element) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!(element instanceof HTMLElement)) return Stream.empty
        const editors = [...(element.closest('[data-part="composer-card"]')?.querySelectorAll(composerEditorTag) ?? [])]
        const field = editors.length === 1 && editors[0] instanceof Element && isField(editors[0]) ? editors[0] : undefined
        if (!field) return Stream.empty
        if (document.activeElement !== field) {
          yield* Stream.runHead(Stream.merge(Stream.fromEventListener(field, 'focus'), Stream.fromEventListener(field, 'input')))
        }
        const widget = yield* pageCode(() => import('./draft-drawer.ts'))

        return widget.bindDrawer(element, field, mode)
      }),
    ),
  )

/**
 * The island of one `ask` mode. The host is drawn only once its params arrived, and keyed on them: a new thread, folder or
 * host is a new host, so the drawer always binds the draft it belongs to, even when the field was focused before.
 */
export const drawerIsland = (mode: DraftNameMode) => {
  const Drawer = drawerMount(mode)
  const component = Html.component({ name: 'DraftNamesDrawer', model: Model, message: DrawerMessage, events: IslandEvents }).make({
    init: $ => $.set({ ready: false, threadId: '', project: '', host: '' }).run(Configure.make()),
    update: {
      Configured: ($, { threadId, project, host }) => $.evolve({ ready: true, threadId, project, host }),
    },
    view: (h, model) =>
      model.ready
        ? h.div
            .key(JSON.stringify([model.threadId, model.project, model.host]))
            .attr('data-part', 'draft-names-host')
            .attr('data-mode', mode)
            .attr('data-thread', model.threadId)
            .attr('data-project', model.project)
            .attr('data-host', model.host)
            .onMount(Drawer({}).pipe(Mount.map(() => Component.noop)))
        : h.div.key('waiting').attr('data-part', 'draft-names-host').attr('data-mode', mode).attr('hidden', ''),
  })
  return { component: component.pipe(Component.provide([Configure.layer], { local: true })), events: IslandEvents } satisfies IslandModule
}
