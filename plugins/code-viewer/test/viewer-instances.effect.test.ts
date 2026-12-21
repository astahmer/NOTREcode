// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { vcsResolveSource } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, Layer, Schedule, Schema, Stream } from 'effect'
import { viewerOpen } from '../src/contracts.ts'
import { codeViewerPlugin } from '../src/index.ts'
import { CodeViewer } from '../src/ui/viewer.ts'

/**
 * Two viewer panels on one change set, as the dock layout hosts them (AGENTS.md, writing plugins rule 7): each gets its
 * own panel id and params, registers itself with `viewer.watch` under its own id, and keeps its own filter (in its own
 * `p.code-viewer.<panel>.q` address-bar name) and layout. Changing one leaves the other as it was.
 *
 * The kernel is real: the code viewer's server side and one workspace-shaped plugin answering `vcs.resolveSource` with
 * a fixed change set. `vcs.file` has no implementation here, so the panels stop at the file's error and CodeMirror,
 * which happy-dom cannot lay out, never loads.
 */

const source = { _tag: 'ChangeSet', thread: 'th_viewer' } as const

const changeSet: typeof vcsResolveSource.output.Type = {
  root: '/repo',
  vcs: 'jj',
  source,
  base: { changeId: 'kq', commitId: 'base0001', label: 'main', author: '' },
  head: { changeId: 'oz', commitId: 'head0001', label: '@', author: '' },
  files: [
    { path: 'src/server.ts', status: 'modified', additions: 6, deletions: 2, oldPath: null, binary: false },
    { path: 'src/routes/health.ts', status: 'added', additions: 14, deletions: 0, oldPath: null, binary: false },
    { path: 'README.md', status: 'modified', additions: 2, deletions: 0, oldPath: null, binary: false },
  ],
  truncated: false,
  origin: 'local',
  trusted: true,
  pullRequest: null,
}

const fixedRepository = definePlugin({
  id: 'fixed-repository',
  version: '0.0.0',
  operations: [vcsResolveSource],
  setup: Effect.succeed([contribute(vcsResolveSource).impl({ name: 'fixed', strength: 'default', run: () => Effect.succeed(changeSet) })]),
})

const connection = (kernel: KernelShape) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) => kernel.invoke(operation, input),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** A panel body as the layout provides it: its params and its panel id. */
const panelBody = (instance: string) =>
  CodeViewer.pipe(
    Component.provide([
      Layer.succeed(IslandParams, IslandParams.of({ source: 'changeset:th_viewer' })),
      Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live: () => true })),
    ]),
  )

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const twoPanels = () => {
  const left = panelBody('p8')
  const right = panelBody('p9')
  return Html.component({ name: 'TwoViewerPanels', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p8').children(left(h, { key: 'p8', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p9').children(right(h, { key: 'p9', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

/** Resolves once `predicate` holds: the panels' Commands and watches answer on their own fibers. */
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

/** Resolves once the address bar holds `name=value`: the URL write is debounced and mutates no element to observe. */
const addressHolds = (name: string, value: string) =>
  Effect.sync(() => new URLSearchParams(globalThis.location.search).get(name) === value).pipe(
    Effect.repeat({ until: holds => holds, schedule: Schedule.spaced('10 millis') }),
  )

const inPanel = (element: Element, panel: string, selector: string) => element.querySelector(`[data-panel="${panel}"] ${selector}`)
const filesIn = (element: Element, panel: string) =>
  [...element.querySelectorAll(`[data-panel="${panel}"] [data-code-viewer-file]`)].map(each => each.getAttribute('data-code-viewer-file'))
const panelIdOf = (element: Element, panel: string) => inPanel(element, panel, '[data-code-viewer-panel]')?.getAttribute('data-code-viewer-panel') ?? ''

describe('two viewer panels on one page', () => {
  it.live('each registers under its own id and keeps its own filter and layout', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* makeKernel([codeViewerPlugin({ openWait: '1 second' }), fixedRepository], {})
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(twoPanels(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connection(kernel)))
      yield* settled(element, () => filesIn(element, 'p8').length === 3 && filesIn(element, 'p9').length === 3)
      yield* settled(element, () => panelIdOf(element, 'p8') !== '' && panelIdOf(element, 'p9') !== '')

      const left = panelIdOf(element, 'p8')
      const right = panelIdOf(element, 'p9')
      assert.match(left, /^p8@/u)
      assert.match(right, /^p9@/u)
      const asked = yield* Effect.flip(kernel.invoke(viewerOpen, { source }))
      assert.strictEqual(asked._tag, 'ViewerPanelAmbiguous', 'two open panels: viewer.open names both instead of guessing')
      assert.deepStrictEqual(asked._tag === 'ViewerPanelAmbiguous' ? [...asked.panels].sort() : [], [left, right].sort())

      const filter = inPanel(element, 'p8', '[data-code-viewer-filter]')
      assert.instanceOf(filter, HTMLInputElement)
      filter.value = 'status:added'
      filter.dispatchEvent(new Event('input', { bubbles: true }))
      yield* settled(element, () => filesIn(element, 'p8').length === 1)
      assert.deepStrictEqual(filesIn(element, 'p8'), ['src/routes/health.ts'])
      assert.strictEqual(filesIn(element, 'p9').length, 3, 'the other panel keeps every file')
      yield* addressHolds('p.code-viewer.p8.q', 'status:added')
      assert.isNull(new URLSearchParams(globalThis.location.search).get('p.code-viewer.p9.q'), 'the filter is written under the first panel only')

      const unified = inPanel(element, 'p9', 'button[data-code-viewer-layout="unified"]')
      assert.instanceOf(unified, HTMLElement)
      unified.click()
      yield* settled(element, () => inPanel(element, 'p9', '[data-code-viewer-panel]')?.getAttribute('data-layout') === 'unified')
      assert.strictEqual(inPanel(element, 'p8', '[data-code-viewer-panel]')?.getAttribute('data-layout'), 'split')
    }).pipe(Effect.scoped),
  )
})
