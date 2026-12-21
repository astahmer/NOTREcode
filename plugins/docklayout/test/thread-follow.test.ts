// @vitest-environment happy-dom
import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { describe, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { Effect, Option, Schema } from 'effect'
import { documentVersion, emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { type Body, createRegistry } from '../src/ui/body.ts'
import { appeared, mounted } from './ui-host.ts'

/**
 * A view of one thread follows the focused thread or stays pinned to one (owner 2026-12-17, item 1). A view the rail `+`
 * added names no thread: it drew empty forever (Annotations showed "No annotations" whatever thread was focused). The
 * layout now hands it the focused thread as it draws, and says so when no thread is focused.
 */

const ThreadMessage = UiSchema.TaggedEnum({ Read: { threadId: Schema.String } })

class ReadThread extends Command.Service<ReadThread>()('test/ReadThread', { args: {}, success: ThreadMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(Effect.serviceOption(IslandParams), params => () => {
      const threadId = Option.match(params, { onNone: () => '', onSome: found => found['threadId'] ?? '' })
      return Effect.succeed(ThreadMessage.Read({ threadId }))
    }),
  )
}

/** A body that draws the thread its params name. */
const threadBody: Body<IslandParams> = {
  component: Html.component({ name: 'ThreadBody', model: Schema.String, message: ThreadMessage, events: IslandEvents })
    .make({
      init: $ => $.set('').run(ReadThread.make()),
      update: { Read: ($, { threadId }) => $.set(threadId) },
      view: (h, threadId) => h.p.attr('data-shows-thread', threadId).children(threadId),
    })
    .pipe(Component.provide([ReadThread.layer], { local: true })),
  events: IslandEvents,
}

const opened = (params: Record<string, string>) => {
  const registry = createRegistry<IslandParams>()
  registry.registerKind({ id: 'drafts', title: 'Drafts', params: ['threadId'], body: () => Promise.resolve(threadBody) })
  const layout = Layouts.openPanel(emptyLayout, { kind: 'drafts', params })
  return { registry, defaultDocument: (): LayoutDocument => ({ version: documentVersion, layout, states: {} }) }
}

describe('a view of one thread', () => {
  it.effect('with no thread of its own draws the focused thread', () =>
    Effect.gen(function* () {
      const element = yield* mounted(opened({}), undefined, { focusedThreadId: 't1' })
      yield* appeared(element, '[data-shows-thread="t1"]')
    }),
  )

  it.effect('pinned to a thread draws that thread whatever is focused', () =>
    Effect.gen(function* () {
      const element = yield* mounted(opened({ threadId: 't2' }), undefined, { focusedThreadId: 't1' })
      yield* appeared(element, '[data-shows-thread="t2"]')
    }),
  )

  it.effect('with no thread of its own and none focused says so instead of drawing an empty view', () =>
    Effect.gen(function* () {
      const element = yield* mounted(opened({}), undefined, { focusedThreadId: '' })
      yield* appeared(element, '[data-wb-panel-unbound="drafts"]', 'No thread is focused')
    }),
  )
})
