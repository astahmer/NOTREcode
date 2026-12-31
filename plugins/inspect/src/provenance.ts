import { Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { configResolve, type ResolvedSource } from '@notrecode/runtime-contracts/config-resolve'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Option, Schema } from 'effect'
import { dockRegion, HideFailed, type ItemProvenance, type RegionProvenance } from './contracts.ts'

type SlotItem = Extract<UiContribution, { readonly _tag: 'SlotItem' }>
type PanelKind = Extract<UiContribution, { readonly _tag: 'PanelKind' }>

/** `web.regions`: per region, the item ids hidden and the ones drawn first (the `web` built-in's Schema). */
const RegionLayout = Schema.Record(
  Schema.String,
  Schema.Struct({
    hidden: Schema.optionalKey(Schema.Array(Schema.String)),
    order: Schema.optionalKey(Schema.Array(Schema.String)),
    shown: Schema.optionalKey(Schema.Array(Schema.String)),
    destinations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    views: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
)
type RegionLayout = typeof RegionLayout.Type
const decodeRegions = Schema.decodeUnknownOption(RegionLayout)

const regionsKey = 'web.regions'

/** One setting with the layer it came from; none when this kernel has no `config.resolve` or the key is unknown. */
const resolved = Effect.fn('setting resolve')(function* (key: string) {
  const kernel = yield* Kernel
  const known = yield* Effect.option(kernel.operation(configResolve.id))
  if (Option.isNone(known)) return Option.none<{ readonly value: Schema.Json; readonly source: ResolvedSource }>()
  return yield* kernel.invoke(configResolve, { key }).pipe(
    Effect.map(setting => Option.some({ value: setting.value, source: setting.source })),
    Effect.orElseSucceed(() => Option.none()),
  )
})

const loadsOf = (item: SlotItem | PanelKind): string => {
  const source = item.source
  if (source._tag === 'Island') return `island ${source.module}`
  if (source._tag === 'Command') return `command ${source.command}`
  return `${source._tag.toLowerCase()} ${source.path}`
}

/** Every plugin item of one region, with where it came from. */
export const regionProvenance = Effect.fn('region provenance')(function* (input: { readonly regionId: string; readonly itemId?: string | undefined }) {
  const kernel = yield* Kernel
  const dock = input.regionId === dockRegion
  const entries = yield* kernel
    .invoke(uiContributions, dock ? {} : { slot: input.regionId })
    .pipe(Effect.orElseSucceed((): ReadonlyArray<UiContribution> => []))
  const items = entries.filter(
    (entry): entry is SlotItem | PanelKind =>
      (dock ? entry._tag === 'PanelKind' : entry._tag === 'SlotItem' && entry.slot === input.regionId) &&
      (input.itemId === undefined || entry.id === input.itemId),
  )
  const generation = yield* kernel.generation
  const steps = yield* kernel.explain(uiContributions).pipe(
    Effect.map(plan => plan.steps),
    Effect.orElseSucceed(() => []),
  )
  const regions = yield* resolved(regionsKey)
  const layout = Option.flatMap(regions, setting => decodeRegions(setting.value)).pipe(Option.getOrElse((): RegionLayout => ({})))[input.regionId]
  const enabledBy = new Map(
    yield* Effect.forEach(
      new Set(items.map(item => item.plugin)),
      plugin =>
        Effect.map(resolved(`${plugin}.enabled`), (setting): readonly [string, ResolvedSource | null] => [
          plugin,
          Option.getOrNull(Option.map(setting, found => found.source)),
        ]),
      { concurrency: 'unbounded' },
    ),
  )

  const described = items.map((item): ItemProvenance => {
    const loaded = generation.plugins.find(plugin => plugin.id === item.plugin)
    const step = steps.find(candidate => candidate.plugin === item.plugin && candidate.contribution.startsWith(`${item.plugin}/ui-${item.plugin}`))
    return {
      itemId: item.id,
      title: item.title ?? null,
      loads: loadsOf(item),
      rank: item._tag === 'SlotItem' ? (item.rank ?? null) : null,
      plugin: {
        id: item.plugin,
        on: loaded !== undefined,
        version: loaded?.version ?? null,
        hash: loaded?.hash ?? null,
        enabledBy: enabledBy.get(item.plugin) ?? null,
      },
      producedBy: { operation: uiContributions.id, contribution: step?.contribution ?? null, phase: step?.phase ?? null },
      layout: {
        hidden: (layout?.hidden ?? []).includes(item.id),
        first: (layout?.order ?? []).includes(item.id),
        layer: Option.getOrNull(Option.map(regions, setting => setting.source)),
      },
    }
  })
  return { regionId: input.regionId, items: described } satisfies RegionProvenance
})

/**
 * Hides one region item (or shows it again) in `web.regions` at the installation layer, keeping every other region's
 * arrangement as it was. `config.set` lives in the config plugin, which this plugin cannot import (it depends on the
 * runtime that ships this one), so it is called by id with the encoded value.
 */
export const hideItem = Effect.fn('region item hide')(function* (input: { readonly regionId: string; readonly itemId: string; readonly hidden: boolean }) {
  const kernel = yield* Kernel
  const current = Option.flatMap(yield* resolved(regionsKey), setting => decodeRegions(setting.value)).pipe(Option.getOrElse((): RegionLayout => ({})))
  const region = current[input.regionId] ?? {}
  const others = (region.hidden ?? []).filter(id => id !== input.itemId)
  const hidden = input.hidden ? [...others, input.itemId] : others
  const next: RegionLayout = { ...current, [input.regionId]: { ...region, hidden } }
  yield* Participants.asPartOf('inspect')(kernel.invokeEncoded('config.set', { key: regionsKey, value: Schema.encodeSync(RegionLayout)(next) })).pipe(
    Effect.mapError(
      error =>
        new HideFailed({
          message: `Could not write ${regionsKey}: ${error._tag}`,
          hint: `Hide it from Settings › Page regions, or run \`notre config set ${regionsKey}\`.`,
        }),
    ),
  )

  return { regionId: input.regionId, hidden }
})
