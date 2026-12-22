// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { BrowserHost } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { notreuiSavedList, notreuiSavedSave } from '../src/contracts.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import saved, { AskRemove, LoadSaved, RemoveSaved, SavedMessage, SavedNoDeps, savedUrl } from '../src/ui/saved.ts'
import { temporaryDatabase } from '@notrecode/kernel-test/database'

/** A fresh SQLite file per test; scoped to the test that created it. */
const database = temporaryDatabase('notreui.db')

/**
 * The Saved cards panel on a real kernel with the NOTREui plugin over SQLite: the empty state, import (refused when the
 * paste draws nothing), search, and a saved card opened read-only. Delete's confirmation is a page dialog, so its two
 * answers are told as a story.
 */

const clientOf = (kernel: KernelShape) =>
  KernelClient.of({
    participant: human('alice').participant,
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

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(Effect.timeout('3 seconds'))

const mount = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    yield* BrowserHost.mountEffect(saved.component, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, clientOf(kernel)))
    yield* settled(element, () => element.querySelector('[data-notreui-saved-panel]')?.getAttribute('aria-busy') === 'false')

    return element
  })

const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

const action = (element: Element, name: string, within: ParentNode = element): HTMLButtonElement => {
  const found = within.querySelector<HTMLButtonElement>(`[data-notreui-saved-action="${name}"]`)
  if (found === null) throw new Error(`no ${name} action`)
  return found
}

const titles = (element: Element) => [...element.querySelectorAll('[data-notreui-saved] p:first-child')].map(node => node.textContent)

const deploy = 'root = Card("Deploy strategy", [Actions([Button("Canary"), Button("Rolling")])])'

describe('the notreui saved cards panel', () => {
  it.live('starts empty, refuses a paste that draws nothing, and imports a program pasted in its comment', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin()])
      const element = yield* mount(kernel)
      assert.include(element.textContent, 'No saved cards yet')

      action(element, 'import').click()
      yield* settled(element, () => element.querySelector('[data-notreui-import-text]') !== null)
      const field = element.querySelector<HTMLTextAreaElement>('[data-notreui-import-text]')!
      type(field, 'x = 1')
      yield* settled(element, () => !action(element, 'import-save').disabled)
      action(element, 'import-save').click()
      yield* settled(element, () => element.querySelector('[data-notreui-import] [role="alert"]') !== null)
      assert.include(element.querySelector('[data-notreui-import] [role="alert"]')?.textContent, "That program doesn't look valid")
      assert.deepStrictEqual((yield* kernel.invoke(notreuiSavedList, {})).cards, [], 'nothing is saved')

      type(field, `<!--notreui\n${deploy}\n-->`)
      yield* settled(element, () => element.querySelector('[data-notreui-import-preview]') !== null)
      action(element, 'import-save').click()
      yield* settled(element, () => element.querySelector('[data-notreui-saved]') !== null)
      assert.deepStrictEqual(titles(element), ['Deploy strategy'])
      const stored = (yield* kernel.invoke(notreuiSavedList, {})).cards
      assert.deepStrictEqual(
        stored.map(card => ({ title: card.title, source: card.source, threadId: card.threadId })),
        [{ title: 'Deploy strategy', source: deploy, threadId: null }],
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live("imports a program pasted in upstream rune-betterui's comment", () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin()])
      const element = yield* mount(kernel)
      action(element, 'import').click()
      yield* settled(element, () => element.querySelector('[data-notreui-import-text]') !== null)
      type(element.querySelector<HTMLTextAreaElement>('[data-notreui-import-text]')!, `<!--betterui\n${deploy}\n-->`)
      yield* settled(element, () => element.querySelector('[data-notreui-import-preview]') !== null)
      action(element, 'import-save').click()
      yield* settled(element, () => element.querySelector('[data-notreui-saved]') !== null)
      assert.deepStrictEqual(
        (yield* kernel.invoke(notreuiSavedList, {})).cards.map(card => card.source),
        [deploy],
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('searches on the server and opens a card read-only', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin()])
      yield* kernel.invoke(notreuiSavedSave, { source: deploy, threadId: 't1' })
      yield* kernel.invoke(notreuiSavedSave, { source: 'root = Card("Weekly revenue", [Text("Up 5%")])', threadId: 't2' })
      const element = yield* mount(kernel)
      assert.deepStrictEqual(titles(element), ['Weekly revenue', 'Deploy strategy'])

      type(element.querySelector<HTMLInputElement>('[data-notreui-saved-search]')!, 'deploy')
      yield* settled(element, () => titles(element).length === 1)
      assert.deepStrictEqual(titles(element), ['Deploy strategy'])

      type(element.querySelector<HTMLInputElement>('[data-notreui-saved-search]')!, 'nothing like it')
      yield* settled(element, () => titles(element).length === 0 && (element.textContent ?? '').includes('No saved card matches'))

      type(element.querySelector<HTMLInputElement>('[data-notreui-saved-search]')!, 'deploy')
      yield* settled(element, () => titles(element).length === 1)
      action(element, 'open', element.querySelector('[data-notreui-saved]')!).click()
      yield* settled(document.body, () => document.querySelector('[data-notreui-saved-open] button') !== null)
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-notreui-saved-open] button')]
      assert.isAbove(buttons.length, 0)
      assert.isTrue(
        buttons.every(button => button.disabled),
        'a saved card opens locked',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('Delete asks first: yes removes the card, no keeps it', () =>
    Effect.gen(function* () {
      const card = { id: 'sv-1', title: 'Deploy strategy', source: deploy, vars: {}, threadId: 't1', createdAt: 0 }
      const s = yield* Story.make(SavedNoDeps, {})
      s.resolve(savedUrl.reading, savedUrl.defaults)
      s.resolve(LoadSaved, SavedMessage.Loaded({ cards: [card] }))
      s.send(SavedMessage.RemoveAsked({ id: 'sv-1' }))
      s.resolve(AskRemove, SavedMessage.RemoveCancelled())
      assert.deepStrictEqual(s.pending, [], 'a no runs nothing')
      assert.deepStrictEqual(
        s.model.cards.map(row => row.id),
        ['sv-1'],
      )

      s.send(SavedMessage.RemoveAsked({ id: 'sv-1' }))
      s.resolve(AskRemove, SavedMessage.RemoveConfirmed({ id: 'sv-1' }))
      s.resolve(RemoveSaved, SavedMessage.Removed({ id: 'sv-1' }))
      assert.deepStrictEqual(s.model.cards, [])
      assert.strictEqual(s.model.notice, 'Deleted.')
    }),
  )
})
