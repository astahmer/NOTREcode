import '../../support/no-network.ts'
import { Component, UiSchema } from '@effect/ui'
import { TestHost } from '@effect/ui/testing'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer, Schema } from 'effect'
import { vi } from 'vitest'
import { makePrCockpitKernel } from '../../support/ui/pr-cockpit-kernel.ts'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { tryToKeepLastSettings } from '../../../src/ui/pull-requests/last-settings-storage.ts'
import pullRequestListIsland from '../../../src/ui/pull-requests/pull-request-list-panel.ts'
import { defaultPullRequestListParams, writeProjectsParam, writePullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { PullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'

const mergedSearch: PullRequestListParams = {
  ...defaultPullRequestListParams,
  state: 'merged',
  projects: writeProjectsParam(['/work/site', '/work/app']),
  sort: 'newest',
  search: 'login',
}

const LayoutMessage = UiSchema.TaggedEnum({ HeardPanel: { event: IslandEvents } })

const Layout = Component.define({ name: 'Layout', model: Schema.Array(IslandEvents), message: LayoutMessage }).make({
  init: () => [],
  update: { HeardPanel: ($, { event }) => [...$.model, event] },
  view: h => pullRequestListIsland.component(h, { key: 'panel', onEmit: event => LayoutMessage.HeardPanel({ event }) }),
})

const openedWith = (params: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const kernel = yield* makePrCockpitKernel({ projects: [], origins: {}, forges: [] })
    const layout = yield* TestHost.mount(Layout, {}).pipe(Effect.provide(Layer.merge(kernel.layer, Layer.succeed(IslandParams, params))))
    yield* TestHost.settle

    const listedInputs = () =>
      kernel
        .calls()
        .filter(call => call.operation === 'prCockpit.pullRequests.list')
        .map(call => call.input)
    return { heardByLayout: () => layout.model(), listedInputs, calls: kernel.calls }
  })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the settings a pull request list opens with', () => {
  it.effect('hands the layout the last settings used when opened without any, and asks the server for nothing yet', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* tryToKeepLastSettings(mergedSearch)
      const { heardByLayout, calls } = yield* openedWith({})
      expect(heardByLayout()).toEqual([IslandEvents.ParamsChanged({ params: writePullRequestListParams(mergedSearch) })])
      expect(calls()).toEqual([])
    }).pipe(Effect.provide(TestHost.layer())),
  )

  it.effect('keeps the settings it was opened with over the last ones used', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* tryToKeepLastSettings(mergedSearch)
      const { heardByLayout, listedInputs } = yield* openedWith({ state: 'closed' })
      expect(heardByLayout()).toEqual([])
      expect(listedInputs()).toEqual([expect.objectContaining({ state: 'closed', search: '' })])
    }).pipe(Effect.provide(TestHost.layer())),
  )

  it.effect('keeps the one project of a panel opened before several could be ticked over the last settings used', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* tryToKeepLastSettings(mergedSearch)
      const { heardByLayout, listedInputs } = yield* openedWith({ project: '/work/old' })
      expect(heardByLayout()).toEqual([])
      expect(listedInputs()).toEqual([expect.objectContaining({ state: 'open', projects: ['/work/old'], search: '' })])
    }).pipe(Effect.provide(TestHost.layer())),
  )

  it.effect('never changes an open panel for the settings another one keeps, which the next opening starts from', () =>
    Effect.gen(function* () {
      useBrowserPage()
      const open = yield* openedWith({ state: 'all' })
      yield* tryToKeepLastSettings(mergedSearch)
      yield* TestHost.settle
      expect(open.heardByLayout()).toEqual([])
      expect(open.listedInputs()).toEqual([expect.objectContaining({ state: 'all', search: '' })])
      const next = yield* openedWith({})
      expect(next.heardByLayout()).toEqual([IslandEvents.ParamsChanged({ params: writePullRequestListParams(mergedSearch) })])
    }).pipe(Effect.provide(TestHost.layer())),
  )
})
