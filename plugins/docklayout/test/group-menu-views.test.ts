// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { documentVersion, emptyLayout, Layouts } from '../src/layout/index.ts'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage } from '../src/ui/model.ts'
import { FocusSelector, LoadLayout, LoadPresets } from '../src/ui/update.ts'
import { LayoutMenus, RailPopoversChunk } from '../src/ui/view.ts'
import { emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * Owner 2026-12-18: the group menu listed every registered kind as a "New …" row, screens long, its few actions lost.
 * It now offers the views the new tab and the rail + offer (`PanelOffers`), under one search field, as VS Code's quick
 * open and the rail + do: the picker itself, a view needing a named value and a thread view that is no work surface stay
 * out, and a work surface shows only while a thread is focused. New thread leads, as on the launcher.
 */
const registryWith = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  registry.registerKind({ id: 'new-tab', title: 'New tab', newTab: true })
  registry.registerKind({ id: 'plugin-detail', title: 'Plugin', needs: ['plugin'] })
  registry.registerKind({ id: 'files', title: 'Files', params: ['threadId'], workSurface: true })
  registry.registerKind({ id: 'thread-usage', title: 'Thread usage', params: ['threadId'] })
  registry.registerKind({ id: 'inbox', title: 'Inbox' })
  registry.registerKind({ id: 'usage', title: 'Usage' })
  registry.registerKind({ id: 'plans', title: 'Plans', description: 'Jobs and the steps users answer.', keywords: 'pause resume' })
  return registry
}

const layout = Layouts.openPanel(emptyLayout, { kind: 'thread', params: { threadId: 't1' }, title: 'A thread' })
const kind = (id: string) => Locator.attr('data-wb-open-kind', id)

const opened = (focusedThreadId?: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(RailPopoversChunk.fetch)
    const { Host } = layoutHost({ registry: registryWith(), defaultDocument: emptyDocument }, { focusedThreadId })
    const s = yield* HtmlScene.make(Host, {})

    return s
      .resolve(LoadLayout, LayoutMessage.Restored({ document: { version: documentVersion, layout, states: {} }, notice: '' }))
      .click(Locator.attr('data-wb-menu', 'g1'))
      .mounted(LayoutMenus.place)
      .mounted(RailPopoversChunk.mount, LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
      .resolve(LoadPresets, LayoutMessage.LoadedPresets({ presets: [] }))
  })

describe('the group menu’s views', () => {
  it.effect('leads with New thread, then offers only the views a menu of views offers, a work surface only on a focused thread', () =>
    Effect.gen(function* () {
      const bare = yield* opened()
      bare
        .expect(kind('counter'))
        .toExist()
        .expect(kind('new-tab'))
        .toBeAbsent()
        .expect(kind('plugin-detail'))
        .toBeAbsent()
        .expect(kind('thread'))
        .toHaveText('New thread')
        .expect(kind('thread-usage'))
        .toBeAbsent()
        .expect(kind('files'))
        .toBeAbsent()
      const focused = yield* opened('t1')
      focused.expect(kind('files')).toHaveText('Thread files')
    }),
  )

  it.effect('narrows the views to the search, the group’s actions kept, and Enter opens the first match', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(Locator.attr('data-wb-menu-search', 'g1'), 'coun')
        .expect(kind('counter'))
        .toExist()
        .expect(kind('notes'))
        .toBeAbsent()
        .expect(Locator.attr('data-wb-action', 'splitRight'))
        .toExist()
        .type(Locator.attr('data-wb-menu-search', 'g1'), 'us')
        .expect(kind('usage'))
        .toExist()
        .expect(kind('plans'))
        .toBeAbsent()
        .type(Locator.attr('data-wb-menu-search', 'g1'), 'paus')
        .expect(kind('plans'))
        .toExist()
        .type(Locator.attr('data-wb-menu-search', 'g1'), 'zzz')
        .expect(Locator.attr('data-wb-menu-empty', 'g1'))
        .toExist()
        .type(Locator.attr('data-wb-menu-search', 'g1'), 'inb')
        .keydown(Locator.attr('data-wb-menu-search', 'g1'), 'Enter')
        .resolve(FocusSelector, LayoutMessage.FocusedElement())
        .expect(Locator.attr('data-tip', 'Inbox'))
        .toExist()
    }),
  )
})
