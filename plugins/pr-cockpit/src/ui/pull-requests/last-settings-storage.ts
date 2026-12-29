import { Effect, Option, Schema } from 'effect'
import { withBrowserStorage } from '../browser-storage/browser-storage.ts'
import { defaultPullRequestListParams, readPullRequestListParams, writePullRequestListParams } from './pull-request-list-params.ts'
import type { PullRequestListParams } from './pull-request-list-params.ts'

export const LAST_SETTINGS_STORAGE_KEY = 'pr-cockpit:pull-request-list-settings:v1'

const decodeLastSettings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

export const readLastSettingsOrDefaults: Effect.Effect<PullRequestListParams> = withBrowserStorage(storage =>
  Option.match(decodeLastSettings(storage.getItem(LAST_SETTINGS_STORAGE_KEY)), {
    onNone: () => defaultPullRequestListParams,
    onSome: readPullRequestListParams,
  }),
).pipe(Effect.orElseSucceed(() => defaultPullRequestListParams))

export const tryToKeepLastSettings = (params: PullRequestListParams): Effect.Effect<void> =>
  withBrowserStorage(storage => storage.setItem(LAST_SETTINGS_STORAGE_KEY, JSON.stringify(writePullRequestListParams(params)))).pipe(Effect.ignore)
