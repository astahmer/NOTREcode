import { LegacyConfig } from '@notrecode/runtime'
import { Schema } from 'effect'
import type { Pack, PackPlugin, PresetSource } from './contracts.ts'

/**
 * The plugins the presets switch. Every one is a built-in this test runtime and the `notre` CLI both serve, so a preset is
 * plannable everywhere: `models`, `tools`, `memory`, `instructions` and `workspace` are capability entries only the CLI
 * catalog carries, and naming one here would make the preset fail to plan in a runtime without it.
 */
const coding: ReadonlyArray<PackPlugin> = [{ id: 'agent-loop' }]

const threading: ReadonlyArray<PackPlugin> = [{ id: 'threads' }, { id: 'runs' }, { id: 'inbox' }]

/**
 * Two recipes about how a person works, not what their installation has. Both are switches and config on plugins this
 * runtime ships, so each previews and applies like any other preset.
 */
const reviewFirst: ReadonlyArray<PackPlugin> = [
  ...coding,
  // Every run ends in review until a human decides.
  { id: 'reviews', config: { mode: 'human' } },
  // ...and a turn that stops with a failing declared check keeps going once with what failed.
  { id: 'project-checks', config: { afterTurn: 'verify' } },
]

const offline: ReadonlyArray<PackPlugin> = [
  // Nothing that would reach the network on its own: no web fetch or search (its Brave, Tavily, Exa, SearXNG and
  // DuckDuckGo providers live inside this plugin), and none of the transports that dial another machine.
  { id: 'web-tools', enabled: false },
  { id: 'carrier-lan', enabled: false },
  { id: 'carrier-iroh', enabled: false },
  { id: 'federation-discovery', enabled: false },
  { id: 'relay', enabled: false },
]

/** One named recipe: a pack document, with one sentence and a stable version. */
export interface Preset {
  readonly name: string
  readonly version: string
  readonly description: string
  /** Where it is declared: this build's own, or a file in the installation or the trusted project. */
  readonly source: PresetSource
  readonly pack: Pack
}

const preset = (options: {
  readonly name: Preset['name']
  readonly version: string
  readonly description: string
  readonly plugins: ReadonlyArray<PackPlugin>
}): Preset => ({
  name: options.name,
  version: options.version,
  description: options.description,
  source: 'builtin',
  pack: { name: options.name, description: options.description, plugins: [...options.plugins] },
})

/**
 * The named presets (candidates from `.tmp/plans/discover.md`, lead-owned contents): each is a pack document, so the
 * user previews its exact items, applies it in one reload and undoes it from the installation record. `everything` is
 * not listed: it is `coding-default` plus `multiplayer-server`, which `packs.list` already names, and one preset that
 * switched every plugin would also switch those the user deliberately left off.
 *
 * A preset only names plugins, their switches and their config: applying one never carries a removal.
 */
const builtinPresets: ReadonlyArray<Preset> = [
  preset({
    name: 'essentials',
    version: '1.0.0',
    description: 'The smallest recipe: the agent loop, with no optional plugin switched on.',
    plugins: [{ id: 'agent-loop' }],
  }),
  preset({
    name: 'daily',
    version: '1.0.0',
    description: 'Day-to-day coding: the agent loop, as essentials leaves it; add a model account, tools and a workspace with `notre setup`.',
    plugins: coding,
  }),
  preset({
    name: 'team',
    version: '1.0.0',
    description: 'A shared installation: the agent loop, plus threads, durable runs and the attention inbox.',
    plugins: [...coding, ...threading],
  }),
  preset({
    name: 'review-first',
    version: '1.0.0',
    description:
      'Nothing lands unreviewed: every run ends in a review a human decides, and a turn that stops on a failing project check keeps going once with what failed.',
    plugins: reviewFirst,
  }),
  preset({
    name: 'offline',
    version: '1.0.0',
    description: 'No network: web fetch and search and the transports that dial another machine are off.',
    plugins: offline,
  }),
]

/** The named presets, as lookups: a preset by name, its plugin ids, and whether a name is one (`coding-default` is a pack, not a preset). */
export class Presets {
  static readonly all = builtinPresets
  static readonly byName = (name: string): Preset | undefined => builtinPresets.find(each => each.name === name)
  static readonly pluginsOf = (name: string): ReadonlyArray<string> => Presets.byName(name)?.pack.plugins.map(plugin => plugin.id) ?? []
  static readonly has = (name: string): boolean => Presets.byName(name) !== undefined
}

/**
 * Why a preset may not be called `everything`: it is the pack `packs.list` already names (`coding-default` plus
 * `multiplayer-server`), and one recipe switching every plugin would also switch back the ones a person turned off.
 */
const everythingRefusal =
  'everything is the built-in pack that switches every plugin, so a preset named everything would switch back the ones a person turned off; rename the preset'

/**
 * One preset a person declared: an id, one sentence, the version of their own recipe, and the plugins it switches
 * (`true` on, `false` off). It names no source, no lock entry and no removal — a preset of your own switches what this
 * installation already has, so it plans everywhere and never fetches anything.
 */
export const UserPreset = Schema.Struct({
  id: Schema.String.check(
    Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/, { message: 'a preset id is lower-case letters, digits and "-", starting with a letter or a digit (my-setup)' }),
    Schema.makeFilter(id => id !== 'everything' || everythingRefusal),
  ),
  sentence: Schema.NonEmptyString,
  /** Default `1.0.0`: it names the recipe's own revision, and applying it changes nothing about the switches. */
  version: Schema.optionalKey(Schema.NonEmptyString),
  plugins: Schema.Record(Schema.String, Schema.Boolean),
})
export type UserPreset = typeof UserPreset.Type

/** What a profile file holds: `<home>/presets.json`, or `<project>/.notrecode/presets.json` in a trusted project. */
export const PresetDocument = Schema.Struct({ presets: Schema.Array(UserPreset) })
export type PresetDocument = typeof PresetDocument.Type

/**
 * A declared preset as the engine plans it: the same shape the built-ins have, its switches sorted by id so the same
 * document always previews in the same order.
 */
export const presetOfUser = (options: { readonly declared: UserPreset; readonly source: PresetSource }): Preset => ({
  name: options.declared.id,
  version: options.declared.version ?? '1.0.0',
  description: options.declared.sentence,
  source: options.source,
  pack: {
    name: options.declared.id,
    description: options.declared.sentence,
    plugins: Object.entries(LegacyConfig.currentIds(options.declared.plugins))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, enabled]) => ({ id, enabled })),
  },
})
