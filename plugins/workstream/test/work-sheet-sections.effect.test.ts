// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Layer } from 'effect'
import type { BoardView } from '../src/contracts.ts'
import { WorkstreamHeadline } from '../src/headline.ts'
import { Work } from '../src/ui/work.ts'

/** The open item's sheet on a real DOM: what a press lands on when a section arrives above the one the person aims at. */

const at = Date.UTC(2026, 11, 7, 12, 0, 0)
const root = '/dev/notrecode'
const key = `${root}:tm000003`
const text = 'Minimap in the editor'

const board: BoardView = {
  projects: [{ root, name: 'notrecode', repository: null, error: null, commits: 'current' }],
  threads: [],
  rows: [
    {
      id: 'tm000003',
      key,
      text,
      stage: 'queued',
      stageText: 'Queued',
      mark: 'idle',
      project: root,
      kind: 'item',
      state: 'open',
      workstream: { id: 'ws000001', title: 'Files panel' },
      plan: { id: 'pn000001', title: 'Highlighting' },
      threads: [],
      commits: [],
      writtenAt: null,
      attention: null,
      questions: [],
      waitingQuestions: [],
      next: null,
      command: null,
      stalled: null,
      queue: null,
      path: 'plans/work/files.md',
      line: 3,
      ...WorkstreamHeadline.of(text),
    },
  ],
  groups: [],
  changelog: [],
  counts: { queued: 1, inProgress: 0, built: 0, landed: 0, closed: 0, needsYou: 0 },
  since: at,
}

const history = {
  entries: [
    {
      id: 'op:1',
      at,
      project: root,
      item: 'tm000003',
      title: text,
      field: 'text',
      before: 'Minimap',
      after: text,
      actor: { kind: 'human', id: 'local', name: 'local', onBehalfOf: null },
      source: 'operation',
      operation: 'workstream.link',
      commit: null,
      channel: 'web',
      thread: null,
    },
  ],
}

/** The first node matching `selector` once `ready` says so of it (`null`: the node is gone). */
const until = (element: Element, selector: string, ready: (node: Element | null) => boolean) =>
  Effect.callback<Element | null>(resume => {
    const done = () => {
      const node = element.querySelector(selector)
      if (!ready(node)) return false
      resume(Effect.succeed(node))
      return true
    }
    if (done()) return
    const observer = new MutationObserver(() => {
      if (done()) observer.disconnect()
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe("the sections of an item's sheet", () => {
  it.effect('a press aimed at Details still folds Details when Activity arrives above it', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const historyRead = yield* Deferred.make<void>()
      const { client } = yield* SceneKernel.make({
        scene: 'work-sheet-sections',
        fixtures: [
          { operation: 'workstream.board', reply: { ok: true, output: board } },
          { operation: 'workstream.history', reply: { ok: true, output: history } },
        ],
      })
      const island = Component.provide([
        Layer.succeed(
          KernelClient,
          KernelClient.of({
            ...client,
            // The history answers only when the test says so: the sheet is open and pressed on before its Activity exists.
            invoke: (operation, input) =>
              operation.id === 'workstream.history'
                ? Effect.andThen(Deferred.await(historyRead), client.invoke(operation, input))
                : client.invoke(operation, input),
          }),
        ),
        Layer.succeed(IslandParams, { item: key }),
      ])(Work)
      yield* BrowserHost.mountEffect(island, {}, element, { head: false })

      const toggle = yield* until(element, '[data-work-section-toggle="details"]', node => node !== null)
      assert.isTrue(toggle instanceof HTMLElement)
      if (!(toggle instanceof HTMLElement)) return
      assert.isNull(element.querySelector('[data-work-section-toggle="activity"]'))
      toggle.click()
      yield* until(element, '[data-work-details]', node => node !== null)

      yield* Deferred.succeed(historyRead, undefined)
      yield* until(element, '[data-work-section-toggle="activity"]', node => node !== null)

      // The very button the person aimed at is still the one of Details, so the press folds Details and leaves Activity.
      assert.strictEqual(toggle.getAttribute('data-work-section-toggle'), 'details')
      toggle.click()
      yield* until(element, '[data-work-details]', node => node === null)
      assert.strictEqual(element.querySelector('[data-work-section-toggle="activity"]')?.getAttribute('aria-expanded'), 'true')
    }).pipe(Effect.scoped),
  )
})
