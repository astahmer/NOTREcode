// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import opener from '../src/ui/opener.ts'
import { viewerOpenEvent } from '../src/ui-metadata.ts'

/**
 * "Open in viewer" from a menu or the palette (`page.codeviewer.open`, a page event) opens the viewer in the page that
 * asked, through that page's opener: never in another page or device the server would route `viewer.open` to. The
 * kernel connection answers nothing, so only the page event can open a panel here.
 */

const silent = KernelClient.of({
  participant: { id: 'local', kind: 'human' },
  invoke: () => Effect.die('unused'),
  invokeById: () => Effect.die('unused'),
  stream: () => Stream.never,
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const pageWith = (emitted: Array<unknown>) =>
  Html.component({ name: 'OpenerPage', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        opener.component(h, {
          key: 'opener',
          props: {},
          onEmit: event => {
            emitted.push(event)
            return HostMessage.Emitted()
          },
        }),
      ),
  })

const openedCount = (element: Element) => Number(element.querySelector('[data-part="code-viewer-opener"]')?.getAttribute('data-opened') ?? '-1')

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('the page opener', () => {
  it.live('opens the viewer in this page for page.codeviewer.open, by source or short text', () =>
    Effect.gen(function* () {
      const emitted: Array<unknown> = []
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(pageWith(emitted), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, silent))
      yield* settled(element, () => openedCount(element) === 0)

      document.dispatchEvent(
        new CustomEvent(viewerOpenEvent, { detail: { source: { _tag: 'Revision', root: '/repo', revision: 'feature/discounts' }, path: 'src/tax.ts' } }),
      )
      yield* settled(element, () => openedCount(element) === 1)
      document.dispatchEvent(new CustomEvent(viewerOpenEvent, { detail: { sourceText: 'range:main..feature;root=/repo', line: 4 } }))
      yield* settled(element, () => openedCount(element) === 2)
      document.dispatchEvent(new CustomEvent(viewerOpenEvent, { detail: { sourceText: 'not a source' } }))

      assert.deepStrictEqual(
        emitted.map(event => JSON.parse(JSON.stringify(event))),
        [
          { _tag: 'OpenPanel', kind: 'viewer', params: { source: 'rev:feature/discounts;root=/repo', path: 'src/tax.ts' } },
          { _tag: 'OpenPanel', kind: 'viewer', params: { source: 'range:main..feature;root=/repo', line: '4' } },
        ],
      )
    }),
  )
})
