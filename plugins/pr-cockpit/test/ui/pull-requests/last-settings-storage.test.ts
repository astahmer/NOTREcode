import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { vi } from 'vitest'
import { useBrowserPage } from '../../support/ui/browser-page.ts'
import { tryToKeepLastSettings, LAST_SETTINGS_STORAGE_KEY as key, readLastSettingsOrDefaults } from '../../../src/ui/pull-requests/last-settings-storage.ts'
import { defaultPullRequestListParams, writeProjectsParam } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { PullRequestListParams } from '../../../src/ui/pull-requests/pull-request-list-params.ts'

const mergedSearch: PullRequestListParams = {
  ...defaultPullRequestListParams,
  state: 'merged',
  projects: writeProjectsParam(['/work/site', '/work/app']),
  sort: 'newest',
  search: 'login',
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('last settings storage', () => {
  it.effect('gives back the settings kept last, sort and search included, whichever panel kept them', () =>
    Effect.gen(function* () {
      useBrowserPage()
      yield* tryToKeepLastSettings({ ...mergedSearch, state: 'closed' })
      yield* tryToKeepLastSettings(mergedSearch)
      expect(yield* readLastSettingsOrDefaults).toEqual(mergedSearch)
      yield* tryToKeepLastSettings(defaultPullRequestListParams)
      expect(yield* readLastSettingsOrDefaults).toEqual(defaultPullRequestListParams)
    }),
  )

  it.effect('gives the default settings when none are kept, or the text kept is unreadable', () =>
    Effect.gen(function* () {
      const held = useBrowserPage()
      expect(yield* readLastSettingsOrDefaults).toEqual(defaultPullRequestListParams)
      for (const unreadable of ['{', '[]', '{"state":3}']) {
        held.set(key, unreadable)
        expect(yield* readLastSettingsOrDefaults).toEqual(defaultPullRequestListParams)
      }
    }),
  )

  it.effect('loses only the value that is no longer valid', () =>
    Effect.gen(function* () {
      useBrowserPage().set(key, JSON.stringify({ state: 'archived', projects: mergedSearch.projects, sort: 'newest', search: 'login' }))
      expect(yield* readLastSettingsOrDefaults).toEqual({ ...mergedSearch, state: 'open' })
    }),
  )

  it.effect('reads the one project kept before several could be as a list of one', () =>
    Effect.gen(function* () {
      useBrowserPage().set(key, JSON.stringify({ project: '/work/app', sort: 'newest' }))
      expect(yield* readLastSettingsOrDefaults).toEqual({ ...defaultPullRequestListParams, projects: writeProjectsParam(['/work/app']), sort: 'newest' })
    }),
  )

  it.effect('says nothing of a browser that refuses its storage', () =>
    Effect.gen(function* () {
      useBrowserPage(() => true)
      yield* tryToKeepLastSettings(mergedSearch)
      expect(yield* readLastSettingsOrDefaults).toEqual(defaultPullRequestListParams)
      vi.unstubAllGlobals()
      yield* tryToKeepLastSettings(mergedSearch)
      expect(yield* readLastSettingsOrDefaults).toEqual(defaultPullRequestListParams)
    }),
  )
})
