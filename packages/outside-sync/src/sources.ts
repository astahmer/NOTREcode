import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Effect, Schema } from 'effect'

const ModelId = Schema.NonEmptyString.annotate({ [settingKindKey]: 'model' })

/**
 * One tracker. `kind` selects the `backlog.tracker.*` implementation (built in: `github` through the `gh` CLI, `linear`
 * through its GraphQL API); a plugin adds another kind with an impl matched on it.
 */
export const TrackerSource = Schema.Struct({
  id: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  kind: Schema.NonEmptyString,
  /** github: `owner/repo`. */
  repo: Schema.optionalKey(Schema.NonEmptyString),
  /** linear: the team key (`ENG`). */
  team: Schema.optionalKey(Schema.NonEmptyString),
  /** `secret:ALIAS` of the API token (linear). github uses the `gh` login. */
  token: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_.-]+$/u)).annotate({ [settingKindKey]: 'secret' })),
  /** Executable for CLI trackers (`gh`); an absolute path avoids PATH lookups. */
  command: Schema.optionalKey(Schema.NonEmptyString),
  /** Arguments put before every call of `command` (a wrapper script, a profile flag). */
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  /** API endpoint override (linear: a self-hosted proxy, or a fake in tests). */
  endpoint: Schema.optionalKey(Schema.NonEmptyString),
  /** Only issues carrying every label. */
  labels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Create items for open issues the board does not have. Default true. */
  importNew: Schema.optionalKey(Schema.Boolean),
  /** Send status (close/reopen) and comments to the tracker. Off unless `true`: other people may read what is sent there. */
  push: Schema.optionalKey(Schema.Boolean),
  /** Start an isolated run for a ready issue that carries `label`, or whose comment by one of `authors` contains `mention`. Off unless set: it spends tokens on outside input. */
  autoStart: Schema.optionalKey(
    Schema.Struct({
      project: Schema.NonEmptyString,
      label: Schema.optionalKey(Schema.NonEmptyString),
      mention: Schema.optionalKey(Schema.Struct({ text: Schema.NonEmptyString, authors: Schema.NonEmptyArray(Schema.NonEmptyString) })),
      agent: Schema.optionalKey(Schema.NonEmptyString),
      model: Schema.optionalKey(ModelId),
      maxActive: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
      budgetMicros: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
})
export type TrackerSource = typeof TrackerSource.Type

/** Discovery never opts a consumer into sending data to another consumer's tracker. */
export const trackerSources = defineOperation({
  id: 'outside-sync.sources',
  kind: 'query',
  description: 'Registered trackers and which consumers sync each one.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ source: TrackerSource, backlog: Schema.Boolean, workstream: Schema.Boolean })),
})

/** Both consumers may declare the same instance. Keep the board's import settings when it does. */
export const registerTrackerSources = (name: string, consumer: 'backlog' | 'workstream', sources: readonly TrackerSource[]) =>
  contribute(trackerSources).finalize({
    name,
    map: rows => {
      const byId = new Map(rows.map(row => [row.source.id, row] as const))
      for (const source of sources) {
        const previous = byId.get(source.id)
        byId.set(source.id, {
          source: previous?.backlog === true ? previous.source : source,
          backlog: consumer === 'backlog' || previous?.backlog === true,
          workstream: consumer === 'workstream' || previous?.workstream === true,
        })
      }
      return Effect.succeed([...byId.values()])
    },
  })
