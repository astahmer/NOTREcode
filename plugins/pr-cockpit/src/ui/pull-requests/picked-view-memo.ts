import { processState } from '@notrecode/kernel/process-state'
import { writePullRequestListParams } from './pull-request-list-params.ts'
import type { PullRequestListParams } from './pull-request-list-params.ts'

/**
 * The layout mounts the panel's body again on new params (`IslandEvents.ParamsChanged`); only the island's module outlives that.
 * The panels of a page share the module, so each finds its picked view by the settings it mounts with.
 */

const REMEMBERED_AT_MOST = 20

const pickedViewIds = processState({
  key: '@notrecode/pr-cockpit/picked-view-memo#pickedViewIds',
  make: () => new Map<string, string>(),
})

const settingsKey = (params: PullRequestListParams): string => JSON.stringify(writePullRequestListParams(params))

export const rememberPickedView = (params: PullRequestListParams, id: string): void => {
  const key = settingsKey(params)
  pickedViewIds.delete(key)
  pickedViewIds.set(key, id)
  for (const oldest of [...pickedViewIds.keys()].slice(0, -REMEMBERED_AT_MOST)) {
    pickedViewIds.delete(oldest)
  }
}

export const recallPickedView = (params: PullRequestListParams): string | null => pickedViewIds.get(settingsKey(params)) ?? null
